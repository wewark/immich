<script lang="ts">
  import { locale } from '#lib/stores/preferences.store.ts';
  import type { QueueWithRun } from '#lib/types.ts';
  import type { QueueResponseDto } from '@immich/sdk';
  import { t } from 'svelte-i18n';

  type Props = {
    queue: QueueResponseDto;
    detailed?: boolean;
  };

  let { queue, detailed = false }: Props = $props();

  const run = $derived((queue as QueueWithRun).run);

  const formatDuration = (ms: number) => {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    if (minutes > 0) {
      return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
  };

  const rate = $derived.by(() => {
    if (!run || run.elapsedMs <= 0 || run.processed <= 0) {
      return null;
    }
    return run.processed / (run.elapsedMs / 1000);
  });

  const total = $derived(run?.total ?? 0);
  const processed = $derived(run?.processed ?? 0);
  const remaining = $derived(queue.statistics.waiting + queue.statistics.active + queue.statistics.delayed);
  const percent = $derived(total > 0 ? Math.min(100, (processed / total) * 100) : 0);
  const finished = $derived(total > 0 && remaining === 0 && processed >= total);
  const etaMs = $derived(rate && rate > 0 ? (remaining / rate) * 1000 : null);

  const percentLabel = $derived(percent.toLocaleString($locale, { maximumFractionDigits: 1 }));
  const rateLabel = $derived(
    rate === null ? '—' : rate.toLocaleString($locale, { maximumFractionDigits: 2, minimumFractionDigits: 1 }),
  );
  const etaLabel = $derived.by(() => {
    if (queue.isPaused) {
      return $t('paused');
    }
    if (etaMs === null) {
      return '—';
    }
    return formatDuration(etaMs);
  });
</script>

{#if run && run.total > 0}
  <div class="mt-3 w-full max-w-2xl">
    <div class="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span class="font-medium">
        {$t('queue_run_progress', {
          values: {
            processed: processed.toLocaleString($locale),
            total: total.toLocaleString($locale),
            percent: percentLabel,
          },
        })}
      </span>
      <span class="text-gray-600 dark:text-gray-300">
        {#if queue.isPaused}
          {$t('paused')}
        {:else if finished}
          {$t('queue_run_completed', { values: { elapsed: formatDuration(run.elapsedMs) } })}
        {:else}
          {$t('queue_run_remaining', { values: { count: remaining.toLocaleString($locale) } })}
        {/if}
      </span>
    </div>
    <div class="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-gray-300 dark:bg-gray-700">
      <div
        class="h-full rounded-full bg-immich-primary transition-[width] duration-500 dark:bg-immich-dark-primary"
        style:width={`${percent}%`}
      ></div>
    </div>
    <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600 dark:text-gray-300">
      <span>{$t('queue_run_rate', { values: { rate: rateLabel } })}</span>
      <span>{$t('queue_run_eta', { values: { eta: etaLabel } })}</span>
      <span>{$t('queue_run_elapsed', { values: { elapsed: formatDuration(run.elapsedMs) } })}</span>
      {#if detailed && run.failed > 0}
        <span class="text-red-500">
          {$t('queue_run_failed', { values: { count: run.failed.toLocaleString($locale) } })}
        </span>
      {/if}
    </div>
  </div>
{/if}
