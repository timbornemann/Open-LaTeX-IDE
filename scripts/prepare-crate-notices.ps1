$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/crate-upstream-notices.json') -Raw | ConvertFrom-Json
$cache = Join-Path $repo 'sidecars-cache/crate-notices'

function Assert-NoticeHash($Path, $Item) {
  $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
  if ($actual -ne $Item.sha256) { throw "Crate notice hash mismatch for $($Item.name)@$($Item.version): $actual" }
}

foreach ($item in $manifest.notices) {
  if ($item.name -notmatch '^[a-zA-Z0-9_-]+$' -or $item.version -notmatch '^[a-zA-Z0-9.+-]+$' -or $item.file -notmatch '^[a-zA-Z0-9._-]+$' -or $item.sha256 -notmatch '^[A-Fa-f0-9]{64}$') { throw 'Invalid pinned crate notice entry' }
  if (-not $item.url.StartsWith('https://', [StringComparison]::Ordinal)) { throw 'Crate notice URL must use HTTPS' }
  $destination = Join-Path $repo ("third-party/notices/cargo/$($item.name)-$($item.version)")
  $notice = Join-Path $destination $item.file
  if (Test-Path -LiteralPath $notice -PathType Leaf) {
    Assert-NoticeHash $notice $item
    continue
  }

  $archive = Join-Path $cache ($item.sha256 + '.txt')
  if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    $download = "$archive.$([Guid]::NewGuid()).tmp"
    try {
      Invoke-WebRequest -Uri $item.url -OutFile $download
      Assert-NoticeHash $download $item
      [IO.File]::Move($download, $archive, $true)
    } finally {
      if (Test-Path -LiteralPath $download -PathType Leaf) { Remove-Item -LiteralPath $download }
    }
  }
  Assert-NoticeHash $archive $item
  New-Item -ItemType Directory -Path $destination -Force | Out-Null
  Copy-Item -LiteralPath $archive -Destination $notice
}
Write-Output "Verified $($manifest.notices.Count) exact-version upstream crate notices"
