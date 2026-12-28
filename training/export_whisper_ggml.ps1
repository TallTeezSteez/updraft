# Turn a merged Whisper fine-tune into the ggml file the app and the bench use, quantized to q5_0 like the stock one.
#
#   training\export_whisper_ggml.ps1 -Run w1
#   -> %USERPROFILE%\.updraft\whisper\ggml-large-v3-turbo-tuned-w1-q5_0.bin
#
# Needs whisper.cpp's source once (for convert-h5-to-ggml.py) and its quantize.exe. The script fetches the source into
# training\whisper.cpp if it isn't there, and uses the quantize tool next to the app's whisper-server if it exists.
param(
  [Parameter(Mandatory = $true)][string]$Run,
  [string]$Quant = "q5_0"
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
# A piece of ~\.updraft, or of ~\.wisper-clone if the app hasn't moved that piece yet. (~\.updraft being there
# proves nothing: it holds the release key; an empty new piece doesn't count. Same rule as src/main/folder-rule.ts.)
function Get-DotPiece([string]$Name) {
  $new = Join-Path (Join-Path $env:USERPROFILE ".updraft") $Name
  $old = Join-Path (Join-Path $env:USERPROFILE ".wisper-clone") $Name
  $newEmpty = (Test-Path $new) -and -not (Get-ChildItem $new -Force | Select-Object -First 1)
  if ((Test-Path $new) -and -not ($newEmpty -and (Test-Path $old))) { return $new }
  if (Test-Path $old) { return $old }
  return $new
}
$whisperDir = Get-DotPiece "whisper"
$runDir = Join-Path (Get-DotPiece "training") "runs\$Run"
$merged = Join-Path $runDir "whisper-merged"
if (-not (Test-Path $merged)) { throw "No merged model at $merged. Run finetune_whisper.py --run $Run first." }

# Pinned so the converter can't change under us. Bump both when updating whisper.cpp in the app.
$whisperCppRef = "v1.9.5"
$openaiRef = "v20250625"
$src = Join-Path $PSScriptRoot "whisper.cpp"
if (-not (Test-Path $src)) {
  Write-Host "Fetching whisper.cpp $whisperCppRef (for the converter)..."
  git clone --depth 1 --branch $whisperCppRef https://github.com/ggml-org/whisper.cpp $src
  if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
}
$openaiRepo = Join-Path $PSScriptRoot "whisper-openai"
if (-not (Test-Path $openaiRepo)) {
  git clone --depth 1 --branch $openaiRef https://github.com/openai/whisper $openaiRepo
  if ($LASTEXITCODE -ne 0) { throw "git clone failed" }
}

$outDir = $whisperDir
New-Item -ItemType Directory -Force $outDir | Out-Null
$tmp = Join-Path $runDir "ggml"
New-Item -ItemType Directory -Force $tmp | Out-Null

Write-Host "Converting to ggml (f16)..."
python (Join-Path $src "models\convert-h5-to-ggml.py") $merged $openaiRepo $tmp
if ($LASTEXITCODE -ne 0) { throw "convert-h5-to-ggml.py failed" }
$f16 = Get-ChildItem $tmp -Filter "ggml-model*.bin" | Select-Object -First 1
if (-not $f16) { throw "Converter wrote nothing in $tmp" }
$name = "ggml-large-v3-turbo-tuned-$Run"
$f16Out = Join-Path $outDir "$name-f16.bin"
Copy-Item $f16.FullName $f16Out -Force

$quantize = Get-ChildItem $whisperDir -Recurse -Filter "*quantize.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $quantize) { $quantize = Get-ChildItem (Join-Path $root "resources") -Recurse -Filter "*quantize.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($quantize) {
  $qOut = Join-Path $outDir "$name-$Quant.bin"
  & $quantize.FullName $f16Out $qOut $Quant
  if ($LASTEXITCODE -ne 0) { throw "quantize failed" }
  Write-Host "`nDone: $qOut"
  Write-Host "Bench it:  npm run bench -- --label tuned-$Run --model `"$qOut`" --runs 3"
} else {
  Write-Host "`nNo quantize.exe found; the f16 file works too (bigger, same speed on the GPU): $f16Out"
  Write-Host "Build quantize from $src (cmake) to get a $Quant file."
}
