# Requires rustc with the wasm32-unknown-unknown standard library. No crates.
param([string]$Compiler = 'rustc', [switch]$Check)
$ErrorActionPreference = 'Stop'
$plugin = Join-Path (Split-Path -Parent $PSScriptRoot) 'plugins/opensky'
$source = Join-Path $plugin 'media.rs'
$destination = Join-Path $plugin 'media.wasm'
$temporary = Join-Path ([IO.Path]::GetTempPath()) ("opensky-" + [guid]::NewGuid().ToString('N') + ".wasm")
try {
  # Rust panic locations can otherwise embed a local checkout path.
  & $Compiler --remap-path-prefix "$plugin=opensky" --edition=2021 --target wasm32-unknown-unknown --crate-type cdylib -C opt-level=s -C panic=abort -C strip=symbols -C codegen-units=1 $source -o $temporary
  if ($LASTEXITCODE -ne 0) { throw "Rust media build failed." }
  if (!$Check) { Copy-Item -LiteralPath $temporary -Destination $destination }
  if ((Get-FileHash -LiteralPath $destination).Hash -ne (Get-FileHash -LiteralPath $temporary).Hash) {throw "Rust media artifact is out of date."}
  Write-Output ("Verified media.wasm " + (Get-FileHash -LiteralPath $destination).Hash)
} finally {
  if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary }
}
