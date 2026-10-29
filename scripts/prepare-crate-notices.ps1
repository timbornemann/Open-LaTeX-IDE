$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/crate-upstream-notices.json') -Raw | ConvertFrom-Json
$cache = Join-Path $repo 'sidecars-cache/crate-notices'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
foreach ($item in $manifest.notices) {
  if ($item.name -notmatch '^[a-zA-Z0-9_-]+$' -or $item.version -notmatch '^[a-zA-Z0-9.+-]+$' -or $item.file -notmatch '^[a-zA-Z0-9._-]+$' -or $item.sha256 -notmatch '^[A-Fa-f0-9]{64}$') { throw 'Invalid pinned crate notice entry' }
  if (-not $item.url.StartsWith('https://', [StringComparison]::Ordinal)) { throw 'Crate notice URL must use HTTPS' }
  $archive = Join-Path $cache ($item.sha256 + '.txt')
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) { Invoke-WebRequest -Uri $item.url -OutFile $archive }
  $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
  if ($actual -ne $item.sha256) { throw "Crate notice hash mismatch for $($item.name)@$($item.version): $actual" }
  $destination = Join-Path $repo ("third-party/notices/cargo/$($item.name)-$($item.version)")
  New-Item -ItemType Directory -Path $destination -Force | Out-Null
  Copy-Item -LiteralPath $archive -Destination (Join-Path $destination $item.file) -Force
}
Write-Output "Verified $($manifest.notices.Count) exact-version upstream crate notices"
