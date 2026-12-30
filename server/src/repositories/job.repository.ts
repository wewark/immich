import { getQueueToken } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JobsOptions, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { setTimeout } from 'node:timers/promises';
import { JOBS_CLEAN_BATCH_SIZE } from 'src/constants.js';
import { JobConfig } from 'src/decorators.js';
import { QueueJobResponseDto, QueueJobSearchDto } from 'src/dtos/queue.dto.js';
import { ImmichWorker, JobName, JobStatus, MetadataKey, QueueCleanType, QueueJobStatus, QueueName } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { JobCounts, JobItem, JobOf } from 'src/types.js';
import { ImmichStartupError, getKeyByValue, getMethodNames } from 'src/utils/misc.js';

type JobMapItem = {
  jobName: JobName;
  queueName: QueueName;
  handler: (job: JobOf<any>) => Promise<JobStatus>;
  label: string;
};

export type QueueRunRecord = {
  startedAt: number;
  processed: number;
  failed: number;
  durationMs: number;
  pausedMs: number;
  pausedAt: number | null;
};

const WORKER_WATCH_INTERVAL_MS = 30_000;

const QUEUE_RUN_START_JOBS = new Set<JobName>([
  JobName.AssetDetectFacesQueueAll,
  JobName.AssetDetectDuplicatesQueueAll,
  JobName.AssetEncodeVideoQueueAll,
  JobName.AssetExtractMetadataQueueAll,
  JobName.AssetGenerateThumbnailsQueueAll,
  JobName.AssetUploadCleanupQueueAll,
  JobName.FacialRecognitionQueueAll,
  JobName.FileMigrationQueueAll,
  JobName.IntegrityMissingFilesQueueAll,
  JobName.IntegrityUntrackedFilesQueueAll,
  JobName.LibraryScanQueueAll,
  JobName.LibrarySyncFilesQueueAll,
  JobName.OcrQueueAll,
  JobName.SidecarQueueAll,
  JobName.SmartSearchQueueAll,
]);

const RECORD_QUEUE_RUN_JOB = `
if redis.call('exists', KEYS[1]) == 0 then
  return 0
end
redis.call('hincrby', KEYS[1], 'processed', 1)
redis.call('hincrby', KEYS[1], 'durationMs', tonumber(ARGV[1]))
if ARGV[2] == '1' then
  redis.call('hincrby', KEYS[1], 'failed', 1)
end
return 1`;

@Injectable()
export class JobRepository {
  private workers: Partial<Record<QueueName, Worker>> = {};
  private handlers: Partial<Record<JobName, JobMapItem>> = {};
  private workerWatcher?: ReturnType<typeof setInterval>;
  private microservicesPresent = true;
  private redis?: Redis;

  constructor(
    private moduleRef: ModuleRef,
    private configRepository: ConfigRepository,
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(JobRepository.name);
  }

  setup(services: (new (...args: any[]) => unknown)[]) {
    const reflector = this.moduleRef.get(Reflector, { strict: false });

    // discovery
    for (const Service of services) {
      const instance = this.moduleRef.get<any>(Service);
      for (const methodName of getMethodNames(instance)) {
        const handler = instance[methodName];
        const config = reflector.get<JobConfig>(MetadataKey.JobConfig, handler);
        if (!config) {
          continue;
        }

        const { name: jobName, queue: queueName } = config;
        const label = `${Service.name}.${handler.name}`;

        // one handler per job
        if (Object.hasOwn(this.handlers, jobName)) {
          const jobKey = getKeyByValue(JobName, jobName);
          const errorMessage = `Failed to add job handler for ${label}`;
          this.logger.error(
            `${errorMessage}. JobName.${jobKey} is already handled by ${this.handlers[jobName]!.label}.`,
          );
          throw new ImmichStartupError(errorMessage);
        }

        this.handlers[jobName] = {
          label,
          jobName,
          queueName,
          handler: handler.bind(instance),
        };

        this.logger.verbose(`Added job handler: ${jobName} => ${label}`);
      }
    }

    // no missing handlers
    for (const [jobKey, jobName] of Object.entries(JobName)) {
      const item = this.handlers[jobName];
      if (!item) {
        const errorMessage = `Failed to find job handler for Job.${jobKey} ("${jobName}")`;
        this.logger.error(
          `${errorMessage}. Make sure to add the @OnJob({ name: JobName.${jobKey}, queue: QueueName.XYZ }) decorator for the new job.`,
        );
        throw new ImmichStartupError(errorMessage);
      }
    }
  }

  startWorkers() {
    const { bull } = this.configRepository.getEnv();
    for (const queueName of Object.values(QueueName)) {
      this.logger.debug(`Starting worker for queue: ${queueName}`);
      this.workers[queueName] = new Worker(
        queueName,
        (job) => this.eventRepository.emit('JobRun', queueName, job as JobItem),
        { ...bull.config, concurrency: 1, name: ImmichWorker.Microservices },
      );
    }
  }

  watchWorkers() {
    this.workerWatcher ??= setInterval(() => void this.checkWorkers(), WORKER_WATCH_INTERVAL_MS);
  }

  teardown() {
    if (this.workerWatcher) {
      clearInterval(this.workerWatcher);
      this.workerWatcher = undefined;
    }

    this.redis?.disconnect();
    this.redis = undefined;
  }

  private async checkWorkers() {
    let isPresent: boolean;
    try {
      const suffix = `:w:${ImmichWorker.Microservices}`;
      const workers = await this.getQueue(QueueName.BackgroundTask).getWorkers();
      isPresent = workers.some((worker) => worker.rawname?.endsWith(suffix));
    } catch {
      return;
    }

    if (this.microservicesPresent !== isPresent) {
      if (isPresent) {
        this.logger.log('Microservices worker connected.');
      } else {
        this.logger.warn(
          'No microservices worker is connected. Background jobs will not be processed until one is running.',
        );
      }
    }
    this.microservicesPresent = isPresent;
  }

  async run({ name, data }: JobItem) {
    const item = this.handlers[name as JobName];
    if (!item) {
      this.logger.warn(`Skipping unknown job: "${name}"`);
      return JobStatus.Skipped;
    }

    const isRunStart = QUEUE_RUN_START_JOBS.has(name as JobName);
    if (isRunStart) {
      await this.startQueueRun(item.queueName);
    }

    const startedAt = Date.now();
    let failed = false;
    try {
      const status = await item.handler(data);
      failed = status === JobStatus.Failed;
      return status;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!isRunStart) {
        await this.recordQueueRunJob(item.queueName, Date.now() - startedAt, failed);
      }
    }
  }

  setConcurrency(queueName: QueueName, concurrency: number) {
    const worker = this.workers[queueName];
    if (!worker) {
      this.logger.warn(`Unable to set queue concurrency, worker not found: '${queueName}'`);
      return;
    }

    worker.concurrency = concurrency;
  }

  async isActive(name: QueueName): Promise<boolean> {
    const queue = this.getQueue(name);
    const count = await queue.getActiveCount();
    return count > 0;
  }

  async isPaused(name: QueueName): Promise<boolean> {
    return this.getQueue(name).isPaused();
  }

  async pause(name: QueueName) {
    await this.markQueueRunPaused(name);
    return this.getQueue(name).pause();
  }

  async resume(name: QueueName) {
    await this.markQueueRunResumed(name);
    return this.getQueue(name).resume();
  }

  empty(name: QueueName) {
    return this.getQueue(name).drain();
  }

  async clear(name: QueueName, type: QueueCleanType) {
    const queue = this.getQueue(name);
    let total = 0;
    let removed: string[];
    do {
      removed = await queue.clean(0, JOBS_CLEAN_BATCH_SIZE, type);
      total += removed.length;
    } while (removed.length === JOBS_CLEAN_BATCH_SIZE);

    return total;
  }

  getJobCounts(name: QueueName): Promise<JobCounts> {
    return this.getQueue(name).getJobCounts(
      'active',
      'completed',
      'failed',
      'delayed',
      'waiting',
    ) as unknown as Promise<JobCounts>;
  }

  async startQueueRun(queueName: QueueName): Promise<void> {
    try {
      const key = this.queueRunKey(queueName);
      const now = Date.now();
      await this.getRedis()
        .multi()
        .del(key)
        .hset(key, {
          startedAt: now,
          processed: 0,
          failed: 0,
          durationMs: 0,
          pausedMs: 0,
          pausedAt: '',
        })
        .exec();
    } catch (error) {
      this.logger.debug(`Unable to start queue run stats: ${this.errorMessage(error)}`);
    }
  }

  async recordQueueRunJob(queueName: QueueName, durationMs: number, failed: boolean): Promise<void> {
    try {
      const key = this.queueRunKey(queueName);
      await this.getRedis().eval(RECORD_QUEUE_RUN_JOB, 1, key, Math.max(0, Math.round(durationMs)), failed ? '1' : '0');
    } catch (error) {
      this.logger.debug(`Unable to record queue run stats: ${this.errorMessage(error)}`);
    }
  }

  async getQueueRun(queueName: QueueName): Promise<QueueRunRecord | null> {
    try {
      const data = await this.getRedis().hgetall(this.queueRunKey(queueName));
      if (!data.startedAt) {
        return null;
      }
      return {
        startedAt: Number(data.startedAt),
        processed: Number(data.processed ?? 0),
        failed: Number(data.failed ?? 0),
        durationMs: Number(data.durationMs ?? 0),
        pausedMs: Number(data.pausedMs ?? 0),
        pausedAt: data.pausedAt ? Number(data.pausedAt) : null,
      };
    } catch (error) {
      this.logger.debug(`Unable to read queue run stats: ${this.errorMessage(error)}`);
      return null;
    }
  }

  private getRedis() {
    this.redis ??= new Redis({ ...this.configRepository.getEnv().redis, lazyConnect: true });
    return this.redis;
  }

  private queueRunKey(queueName: QueueName) {
    return `immich:queue-run:${queueName}`;
  }

  private async markQueueRunPaused(queueName: QueueName) {
    try {
      const redis = this.getRedis();
      const key = this.queueRunKey(queueName);
      if ((await redis.exists(key)) === 0) {
        return;
      }
      if (await redis.hget(key, 'pausedAt')) {
        return;
      }
      await redis.hset(key, 'pausedAt', Date.now());
    } catch (error) {
      this.logger.debug(`Unable to mark queue run paused: ${this.errorMessage(error)}`);
    }
  }

  private async markQueueRunResumed(queueName: QueueName) {
    try {
      const redis = this.getRedis();
      const key = this.queueRunKey(queueName);
      const [pausedAt, pausedMs] = await redis.hmget(key, 'pausedAt', 'pausedMs');
      if (!pausedAt) {
        return;
      }
      const now = Date.now();
      const totalPausedMs = (Number(pausedMs) || 0) + Math.max(0, now - Number(pausedAt));
      await redis.hset(key, { pausedMs: totalPausedMs, pausedAt: '' });
    } catch (error) {
      this.logger.debug(`Unable to mark queue run resumed: ${this.errorMessage(error)}`);
    }
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  private getQueueName(name: JobName) {
    return (this.handlers[name] as JobMapItem).queueName;
  }

  async queueAll(items: JobItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const promises = [];
    const itemsByQueue = {} as Record<string, (JobItem & { data: any; options: JobsOptions | undefined })[]>;
    for (const item of items) {
      const queueName = this.getQueueName(item.name);
      const job = {
        name: item.name,
        data: item.data || {},
        options: this.getJobOptions(item) || undefined,
      } as JobItem & { data: any; options: JobsOptions | undefined };

      if (job.options?.jobId || job.options?.deduplication) {
        // need to use add() instead of addBulk() for jobId/deduplication to take effect
        promises.push(this.getQueue(queueName).add(item.name, item.data, job.options));
      } else {
        itemsByQueue[queueName] ||= [];
        itemsByQueue[queueName].push(job);
      }
    }

    for (const [queueName, jobs] of Object.entries(itemsByQueue)) {
      const queue = this.getQueue(queueName as QueueName);
      promises.push(queue.addBulk(jobs));
    }

    await Promise.all(promises);
  }

  async queue(item: JobItem): Promise<void> {
    return this.queueAll([item]);
  }

  async waitForQueueCompletion(...queues: QueueName[]): Promise<void> {
    const getPending = async () => {
      const results = await Promise.all(queues.map(async (name) => ({ pending: await this.isActive(name), name })));
      return results.filter(({ pending }) => pending).map(({ name }) => name);
    };

    let pending = await getPending();

    while (pending.length > 0) {
      this.logger.verbose(`Waiting for ${pending[0]} queue to stop...`);
      await setTimeout(1000);
      pending = await getPending();
    }
  }

  async searchJobs(name: QueueName, dto: QueueJobSearchDto): Promise<QueueJobResponseDto[]> {
    const jobs = await this.getQueue(name).getJobs(dto.status ?? Object.values(QueueJobStatus), 0, 1000);
    return jobs.map((job) => {
      const { id, name, timestamp, data } = job;
      return { id, name: name as JobName, timestamp, data };
    });
  }

  private getJobOptions(item: JobItem): JobsOptions | null {
    switch (item.name) {
      case JobName.NotifyAlbumUpdate: {
        return {
          jobId: `${item.data.id}/${item.data.recipientId}`,
          delay: item.data?.delay,
        };
      }
      case JobName.StorageTemplateMigrationSingle: {
        return { jobId: item.data.id };
      }
      case JobName.PersonGenerateThumbnail: {
        return { priority: 1 };
      }
      case JobName.FacialRecognitionQueueAll: {
        return { deduplication: { id: JobName.FacialRecognitionQueueAll } };
      }
      case JobName.VersionCheck: {
        return { deduplication: { id: JobName.VersionCheck } };
      }
      case JobName.DatabaseBackup: {
        return { deduplication: { id: JobName.DatabaseBackup } };
      }
      default: {
        return null;
      }
    }
  }

  private getQueue(queue: QueueName): Queue {
    return this.moduleRef.get<Queue>(getQueueToken(queue), { strict: false });
  }

  /** @deprecated */
  // todo: remove this when asset notifications no longer need it.
  public async removeJob(name: JobName, jobID: string): Promise<void> {
    const existingJob = await this.getQueue(this.getQueueName(name)).getJob(jobID);
    if (existingJob) {
      await existingJob.remove();
    }
  }
}
