# Immich Arabic OCR fork

This branch is the long-lived local fork branch for Arabic + multi-model OCR. It is based on the upstream release tag `v4.0.1` (commit `276e3c4d6ad2090ae82fbd530a3cef6912ecae1a`) and keeps local build tooling separate from the upstream PR branches.

## Branches

- `fork/arabic-ocr` — maintained integration branch for local use (this branch).
- `feat/arabic-ocr` — untouched branch for upstream PR #34574.
- `feat/multimodel-ocr` — untouched branch for upstream PR #34593 (closed).
- `feat/multimodel-ocr-stacked` — local backup of the earlier stacked branch.

Do not force-push or rewrite the `feat/*` branches while the upstream PRs should remain valid.

## Included commits

1. `feat(ml): add Arabic PP-OCRv5 OCR model` — Arabic model entry, RTL normalization, tests, Arabic UI option.
2. `feat(server): support additional OCR models` — `additionalModelNames` config, server fan-out, merge logic, admin UI, OpenAPI/SDK.
3. `feat(server): cache OCR results per model` — `asset_ocr_model` table and per-model/per-options cache, skip unchanged models on rerun, missing-model selection.
4. `chore(fork): add local fork build tooling` — overlay Dockerfiles, patched `immich_model` OCR sources, and the Windows build script.

## Build requirements

- Docker Desktop with the upstream base images available or pullable:
  - `ghcr.io/immich-app/immich-server:v4.0.1`
  - `ghcr.io/immich-app/immich-machine-learning:v4.0.1-cuda`
- Node.js and pnpm matching `package.json`.
- Repo dependencies installed (`pnpm install --frozen-lockfile` for the server/web workspaces).
- On this Windows machine the server build uses local native-core/walkrs stubs because Rust/mise are not installed; those stubs are ignored by git and only needed for local compilation.

## Build and deploy

From the repo root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\fork\build.ps1
```

Options:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\fork\build.ps1 -SkipBuild   # reuse existing server/dist and web/build
powershell -NoProfile -ExecutionPolicy Bypass -File .\fork\build.ps1 -BaseVersion 4.0.1 -ServerImage immich-server:arabic-local -MlImage immich-machine-learning:arabic-local
```

The script builds:

- `immich-server:arabic-local` — upstream server runtime + patched `server/dist` and `web/build`.
- `immich-machine-learning:arabic-local` — upstream CUDA ML runtime + Arabic model constants/RTL normalization and the patched `immich_model` OCR source catalog (`fork/patches/immich_model_ocr_sources.py`).

Point the local compose override at those image tags and recreate the containers. The local app compose files live in `C:\Users\Khaled\Documents\Projects\immich-app` (outside this repo). Keep the existing `db_backup` dump and restore path before upgrades.

## Model artifact cache

The model files for `ARABIC__PP-OCRv5_mobile` live in the Docker volume `immich_model-cache` under:

```text
/cache/ocr/ARABIC__PP-OCRv5_mobile/v2/detection/
/cache/ocr/ARABIC__PP-OCRv5_mobile/v2/recognition/
```

Keep that volume/artifact backed up. The source catalog patch comes from the open `immich-app/ml-models#83` work; `fork/patches/immich_model_ocr_sources.py` is the local copy needed to rebuild the ML image without that PR being merged.

## Upgrade workflow

1. Fetch the desired upstream release tag.
2. Create a new branch from that tag, or rebase `fork/arabic-ocr` onto it.
3. Cherry-pick the three fork commits (resolve conflicts, regenerate OpenAPI/SDK/SQL snapshots if an upstream release changed those files).
4. Update `-BaseVersion` in `fork/build.ps1` if the base image tag changed.
5. Run the targeted server tests and rebuild/deploy.
6. Back up PostgreSQL before applying the new migration; verify `/cache` model files are still present.

## Runtime notes

- OCR settings (`maxResolution`, `minDetectionScore`, `minRecognitionScore`) are part of the per-model cache key. Changing them invalidates cached model results for all assets.
- On the RTX 5070 Ti Laptop 12GB, `maxResolution=1632` with `job.ocr.concurrency=4` filled VRAM and failed with a CUDA/CUBLAS allocation error. Use a lower concurrency (for example 2) or a lower resolution and monitor VRAM.
- The per-model cache table is `asset_ocr_model`.
