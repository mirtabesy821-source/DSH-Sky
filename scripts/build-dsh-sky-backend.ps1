# Windows x64 / Rust 1.89 or newer. Use -Offline with a populated Cargo cache.
param([switch]$Check, [switch]$Offline)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repo = Split-Path -Parent $PSScriptRoot
$plugin = Join-Path $repo 'plugins/dsh-sky'
$source = Join-Path $plugin 'backend'
$package = Join-Path $plugin 'dsh-sky.exe'
$target = if ($env:CARGO_TARGET_DIR) {
  $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($env:CARGO_TARGET_DIR)
} else { Join-Path $repo 'target/dsh-sky' }
$temporaryFlags = $false
Push-Location -LiteralPath $source
try {
  $options = @('--locked', '--target-dir', $target)
  if ($Offline) { $options += '--offline' }
  if (!$env:RUSTFLAGS -and !$env:CARGO_ENCODED_RUSTFLAGS) {
    # Keep user-specific registry paths out of release panic strings.
    $homePath = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME '.cargo' }
    $env:CARGO_ENCODED_RUSTFLAGS = "--remap-path-prefix=$homePath=cargo$([char]31)--remap-path-prefix=$source=backend"
    $temporaryFlags = $true
  }
  & cargo test @options
  if ($LASTEXITCODE -ne 0) { throw 'Rust backend tests failed.' }
  & cargo build --release @options
  if ($LASTEXITCODE -ne 0) { throw 'Rust backend build failed.' }
  $file = Join-Path $target 'release/dsh-sky.exe'
  $bytes = [IO.File]::ReadAllBytes($file)
  $pe = [BitConverter]::ToInt32($bytes,60)
  if ([BitConverter]::ToUInt32($bytes,$pe) -ne 0x4550 -or [BitConverter]::ToUInt16($bytes,$pe+4) -ne 0x8664) {
    throw 'Expected a Windows x64 executable.'
  }
  if (!$Check) { Copy-Item -LiteralPath $file -Destination $package -Force }
  $hash = (Get-FileHash -LiteralPath $file).Hash
  if ((Get-FileHash -LiteralPath $package).Hash -ne $hash) {
    throw 'The packaged backend differs. Compare with the same Rust toolchain and linker flags.'
  }
  Write-Output "Verified dsh-sky.exe $hash"
} finally {
  if ($temporaryFlags) { $env:CARGO_ENCODED_RUSTFLAGS = $null }
  Pop-Location
}
