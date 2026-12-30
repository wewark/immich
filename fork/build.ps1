param(
  [string]$BaseVersion = "4.0.1",
  [string]$ServerImage = "immich-server:arabic-local",
  [string]$MlImage = "immich-machine-learning:arabic-local",
  [switch]$SkipBuild,
  [switch]$SkipPull
)

$ErrorActionPreference = "Stop"
$forkDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $forkDir
Set-Location $repoRoot

function Invoke-Checked {
  param([string]$Label, [scriptblock]$Action)
  & $Action
  if ($LASTEXITCODE -ne 0) {
    throw "$Label failed with exit code $LASTEXITCODE"
  }
}

if (-not $SkipBuild) {
  Invoke-Checked "plugin-sdk build" { pnpm --filter @immich/plugin-sdk build }
  Invoke-Checked "server build" { pnpm --filter immich build }
  Invoke-Checked "web build" { pnpm --filter immich-web build }
}

$serverBase = "ghcr.io/immich-app/immich-server:v$BaseVersion"
$mlBase = "ghcr.io/immich-app/immich-machine-learning:v$BaseVersion-cuda"

if (-not $SkipPull) {
  Invoke-Checked "pull server base" { docker pull $serverBase }
  Invoke-Checked "pull ml base" { docker pull $mlBase }
}

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) "immich-fork-build"
$serverCtx = Join-Path $tempRoot "server"
$mlCtx = Join-Path $tempRoot "ml"

Remove-Item -Recurse -Force $tempRoot -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $serverCtx, $mlCtx | Out-Null

Copy-Item -Recurse (Join-Path $repoRoot "server\dist") (Join-Path $serverCtx "server-dist")
Copy-Item -Recurse (Join-Path $repoRoot "web\build") (Join-Path $serverCtx "www")
Copy-Item (Join-Path $forkDir "docker\Dockerfile.server") (Join-Path $serverCtx "Dockerfile")

Copy-Item (Join-Path $repoRoot "machine-learning\immich_ml\models\constants.py") (Join-Path $mlCtx "constants.py")
Copy-Item (Join-Path $repoRoot "machine-learning\immich_ml\models\ocr\recognition.py") (Join-Path $mlCtx "recognition.py")
Copy-Item (Join-Path $repoRoot "machine-learning\immich_ml\models\ocr\rtl.py") (Join-Path $mlCtx "rtl.py")
Copy-Item (Join-Path $forkDir "patches\immich_model_ocr_sources.py") (Join-Path $mlCtx "_sources.py")
Copy-Item (Join-Path $forkDir "docker\Dockerfile.ml") (Join-Path $mlCtx "Dockerfile")

Invoke-Checked "server image build" { docker build --build-arg "BASE_VERSION=$BaseVersion" -t $ServerImage $serverCtx }
Invoke-Checked "ml image build" { docker build --build-arg "BASE_VERSION=$BaseVersion" -t $MlImage $mlCtx }

Remove-Item -Recurse -Force $tempRoot -ErrorAction SilentlyContinue
Write-Host "Built $ServerImage and $MlImage from base v$BaseVersion"
