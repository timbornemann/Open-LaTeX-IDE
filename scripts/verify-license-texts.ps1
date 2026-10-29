$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$items = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-standard-license-texts.json') -Raw | ConvertFrom-Json
foreach ($item in $items) {
  $path = Join-Path $repo $item.path
  if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $item.sha256) { throw "Missing or changed standard license text: $($item.id)" }
}
Write-Output "Verified $($items.Count) pinned standard license texts"
