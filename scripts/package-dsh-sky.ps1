# Build a portable plugin archive from a clean checkout with Node.js 24.
# Run scripts/test-dsh-sky.js separately to exercise the offline desktop controller.
param(
  [ValidateNotNullOrEmpty()]
  [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist')
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression

$root = Split-Path -Parent $PSScriptRoot
$plugin = Join-Path $root 'plugins/dsh-sky'
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $plugin 'package.json') |
  ConvertFrom-Json
$version = $manifest.version
if ($manifest.name -cne 'dsh-plugin-dsh-sky' -or $version -isnot [string] -or
    $version -cnotmatch '\A[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\z') {
  throw 'Invalid DSH-Sky plugin name or version.'
}

& node (Join-Path $PSScriptRoot 'build-dsh-sky.js') --check
if ($LASTEXITCODE -ne 0) { throw 'The generated client is out of date.' }

# An explicit list keeps local configuration and untracked files out of releases.
$files = @(
  'LICENSE', 'README.md', 'client.js', 'cordis.patch.yml', 'icon.svg',
  'locale/en.json', 'locale/zh.json',
  'control.mjs', 'control-mode.mjs', 'progress.mjs', 'gestures.mjs', 'observation.mjs', 'backend.mjs', 'cua-mcp.mjs', 'cua-window.mjs', 'dsh-sky.exe',
  'backend/Cargo.toml', 'backend/Cargo.lock', 'backend/src/main.rs', 'backend/src/task.rs',
  'backend/src/uia.rs', 'backend/src/handoff.rs',
  'THIRD-PARTY.txt', 'src/control-voice.js',
  'dialogue.mjs', 'src/unified.js', 'src/unified-audio.js',
  'palette.mjs', 'actions.mjs', 'engine.mjs', 'inference.mjs', 'pointer.mjs',
  'research.mjs', 'catalog.mjs', 'channel.mjs', 'supplier.mjs',
  'index.mjs', 'native.mjs', 'directwrite.mjs', 'status.mjs', 'package.json', 'wake.mjs', 'voice-consent.mjs', 'app-grants.mjs',
  'capture.mjs', 'overlay.mjs', 'vision.mjs', 'view-worker.mjs', 'src/view.js',
  'media.rs', 'media.wasm', 'src/media.js', 'src/realtime.js',
  'src/stream-speech.js', 'src/stream-audio.js',
  'src/preferences.js', 'src/preferences.css',
  'src/live.js', 'src/panel.css', 'src/panel.js', 'src/recorder.js',
  'src/session.js', 'src/turn.js', 'src/wake.js'
)
foreach ($item in $manifest.files) {
  if ($item -cnotin $files) { throw "Review new plugin file before packaging: $item" }
}

# CreateEntry preserves forward slashes on both Windows and Linux. Use a
# fixed order and timestamp so build time and local file dates are irrelevant.
$stamp = [DateTimeOffset]::new(2000, 1, 1, 0, 0, 0, [TimeSpan]::Zero)
$expected = @{}
$buffer = [IO.MemoryStream]::new()
try {
  $archive = [IO.Compression.ZipArchive]::new($buffer, 'Create', $true)
  try {
    foreach ($name in $files) {
      $base = if ($name -eq 'LICENSE') { $root } else { $plugin }
      $file = Get-Item -LiteralPath (Join-Path $base $name)
      if ($file.PSIsContainer -or $file.Length -eq 0 -or
          ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a nonempty regular file: $name"
      }
      $entryName = "dsh-sky/$name"
      $expected[$entryName] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
      $entry = $archive.CreateEntry($entryName)
      $entry.LastWriteTime = $stamp
      $entry.ExternalAttributes = 0
      $stream = $entry.Open()
      try {
        $bytes = [IO.File]::ReadAllBytes($file.FullName)
        $stream.Write($bytes, 0, $bytes.Length)
      } finally { $stream.Dispose() }
    }
  } finally { $archive.Dispose() }

  $buffer.Position = 0
  $check = [IO.Compression.ZipArchive]::new($buffer, 'Read', $true)
  try {
    if ($check.Entries.Count -ne $files.Count) { throw 'Incorrect ZIP file count.' }
    foreach ($name in $files) {
      $entry = $check.GetEntry("dsh-sky/$name")
      if (!$entry) { throw "Missing ZIP entry: $name" }
      $stream = $entry.Open()
      try { $hash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
      finally { $stream.Dispose() }
      if ($hash -cne $expected[$entry.FullName]) { throw "ZIP content mismatch: $name" }
    }
  } finally { $check.Dispose() }

  $buffer.Position = 0
  $digest = (Get-FileHash -InputStream $buffer -Algorithm SHA256).Hash.ToLowerInvariant()
  $directory = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
  [void][IO.Directory]::CreateDirectory($directory)
  $fileName = "DSH-Sky-Harness-$version.zip"
  $output = Join-Path $directory $fileName
  [IO.File]::WriteAllBytes($output, $buffer.ToArray())
} finally { $buffer.Dispose() }

if ((Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash -ne $digest) {
  throw "Written archive failed SHA-256 verification: $output"
}
[IO.File]::WriteAllText("$output.sha256", "$digest  $fileName`n", [Text.Encoding]::ASCII)
Write-Output "Verified $($files.Count) files in $output"
Write-Output "SHA-256 $digest"
