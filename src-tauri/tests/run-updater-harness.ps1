param()

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$target = Join-Path $repo 'src-tauri/target'
$run = Join-Path $target ("updater-harness-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
$key = Join-Path $run 'test.key'
$payload = Join-Path $run 'update.bin'
[System.IO.File]::WriteAllBytes($payload, [System.Text.Encoding]::UTF8.GetBytes('isolated updater package bytes'))
$expectedHash = '869EB3C73E3DC6227ACAE4336BF14F10DB0A1696D550FE56793251A4C640D4EC'
$actualHash = (Get-FileHash -LiteralPath $payload -Algorithm SHA256).Hash
if ($actualHash -ne $expectedHash) { throw "Updater test payload hash mismatch: $actualHash" }

Push-Location $repo
try {
  $generated = & pnpm exec tauri signer generate --ci -w $key -p 'isolated-test-password' 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Tauri test signing key generation failed: $generated" }
  $signed = & pnpm exec tauri signer sign -f $key -p 'isolated-test-password' --app-version '0.1.1' $payload 2>&1
  if ($LASTEXITCODE -ne 0) { throw "Tauri test payload signing failed: $signed" }

  $env:OLI_UPDATER_TEST = '1'
  $env:OLI_TEST_PUBKEY = (Get-Content -LiteralPath "$key.pub" -Raw).Trim()
  $env:OLI_TEST_SIGNATURE = (Get-Content -LiteralPath "$payload.sig" -Raw).Trim()
  $cargoTarget = if ($env:CARGO_TARGET_DIR) {
    [System.IO.Path]::GetFullPath($env:CARGO_TARGET_DIR, $repo)
  } else {
    $target
  }
  & cargo build --locked --manifest-path src-tauri/Cargo.toml --target-dir $cargoTarget --example updater_harness
  if ($LASTEXITCODE -ne 0) { throw 'Updater plugin harness build failed' }

  $exe = Join-Path $cargoTarget 'debug/examples/updater_harness.exe'
  $stdout = Join-Path $run 'stdout.txt'
  $stderr = Join-Path $run 'stderr.txt'
  $process = Start-Process -FilePath $exe -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  if (-not $process.WaitForExit(60000)) {
    $process.Kill()
    throw 'Real updater plugin harness timed out'
  }
  $output = Get-Content -LiteralPath $stdout -Raw
  if ($process.ExitCode -ne 0 -or $output -notmatch 'REAL_UPDATER_VALID_DOWNLOAD; REAL_UPDATER_SIGNATURE_REJECTED; REQUESTS_CONTENT_FREE; REAL_UPDATER_VERSION_MISMATCH_REJECTED') {
    $errorText = Get-Content -LiteralPath $stderr -Raw
    throw "Real updater plugin harness failed (exit $($process.ExitCode)): $output $errorText"
  }
  Write-Output "Updater payload SHA256 $actualHash"
  Write-Output $output.Trim()
  Write-Output "Harness evidence: $run"
} finally {
  Pop-Location
}
