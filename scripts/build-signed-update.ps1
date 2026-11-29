param(
  [Parameter(Mandatory)][ValidateSet('nsis', 'appimage')][string]$Bundle,
  [string]$Version
)
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($env:OLI_UPDATE_PUBKEY) -or [string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY)) {
  throw 'Configure the OLI_UPDATE_PUBKEY and TAURI_SIGNING_PRIVATE_KEY Actions secrets first.'
}

$env:OLI_UPDATE_PUBKEY = $env:OLI_UPDATE_PUBKEY.Trim()
$env:TAURI_SIGNING_PRIVATE_KEY = $env:TAURI_SIGNING_PRIVATE_KEY.Trim()
$config = @{ plugins = @{ updater = @{ pubkey = $env:OLI_UPDATE_PUBKEY; requireSignedVersion = $true } } }
if ($Version) { $config.version = $Version }

$configPath = Join-Path ([IO.Path]::GetTempPath()) ('oli-release-' + [Guid]::NewGuid().ToString('N') + '.json')
try {
  $config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
  pnpm exec tauri build --bundles $Bundle --ci --config src-tauri/tauri.release.conf.json --config $configPath '--' '--locked'
  if ($LASTEXITCODE -ne 0) { throw 'Signed Tauri build failed.' }
} finally {
  Remove-Item -LiteralPath $configPath -ErrorAction SilentlyContinue
}
