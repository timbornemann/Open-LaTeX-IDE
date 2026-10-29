param([switch]$VerifyOnly)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-curated-runtime.json') -Raw | ConvertFrom-Json
$upstream = (Get-Content -LiteralPath (Join-Path $repo 'third-party/sidecars.json') -Raw | ConvertFrom-Json).windowsX64 | Where-Object { $_.name -eq 'LTeX+ LS' } | Select-Object -First 1
if ($manifest.schemaVersion -ne 1 -or $manifest.version -ne '18.7.0' -or $manifest.root -ne 'ltex-ls-plus-18.7.0') { throw 'Curated runtime manifest version changed' }
if (-not $upstream -or $upstream.archive -ne $manifest.upstreamArchive -or $upstream.sha256 -ne $manifest.upstreamSha256) { throw 'Curated runtime upstream pin differs from sidecar manifest' }
$expectedOmissions = @('lib/language-crh-6.8.jar', 'lib/morfologik-crh-lt-1.0.1.jar')
if (@($manifest.excluded).Count -ne 2 -or @($manifest.excluded | Where-Object { $_.path -notin $expectedOmissions }).Count -or @($manifest.files).Count -ne 481) { throw 'Curated runtime exclusions or file count changed' }

function Assert-Contained([string]$Path, [string]$Root) {
  $full = [IO.Path]::GetFullPath($Path)
  $prefix = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw "Path escaped runtime cache: $full" }
  $cursor = $full
  while ($cursor.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    if ((Test-Path -LiteralPath $cursor) -and (Get-Item -LiteralPath $cursor -Force).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw "Reparse point in runtime cache: $cursor" }
    $cursor = [IO.Path]::GetDirectoryName($cursor)
  }
  return $full
}
function Assert-Relative([string]$Path) {
  if (-not $Path -or [IO.Path]::IsPathRooted($Path) -or $Path -match '[\\:]' -or @($Path.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count) { throw "Unsafe runtime manifest path: $Path" }
}
function Assert-Tree([string]$Root, [object[]]$Entries) {
  $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($item in Get-ChildItem -LiteralPath $Root -Recurse -Force) {
    if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw "Reparse point in runtime tree: $($item.FullName)" }
  }
  foreach ($entry in $Entries) {
    Assert-Relative $entry.path
    if (-not $seen.Add($entry.path)) { throw "Duplicate runtime manifest path: $($entry.path)" }
    $path = Assert-Contained (Join-Path $Root $entry.path) $Root
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Runtime file missing: $path" }
    $file = Get-Item -LiteralPath $path
    if ($file.Length -ne $entry.bytes -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $entry.sha256) { throw "Runtime file changed: $path" }
  }
  foreach ($file in Get-ChildItem -LiteralPath $Root -Recurse -File) {
    $relative = [IO.Path]::GetRelativePath($Root, $file.FullName).Replace('\', '/')
    if (-not $seen.Contains($relative)) { throw "Unexpected runtime file: $relative" }
  }
}

$archive = Assert-Contained (Join-Path $cache $manifest.upstreamArchive) $cache
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $manifest.upstreamSha256) { throw 'Pinned LTeX+ upstream archive missing or changed' }
$source = Assert-Contained (Join-Path $cache ('prepared/LTeX--LS/' + $manifest.root)) $cache
if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw 'Verified upstream LTeX+ extraction missing' }
$all = @($manifest.files) + @($manifest.excluded)
Assert-Tree $source $all
$destination = Assert-Contained (Join-Path $cache ('curated/LTeX--LS/' + $manifest.root)) $cache
if (-not $VerifyOnly -and -not (Test-Path -LiteralPath $destination)) {
  $stage = Assert-Contained (Join-Path $cache ('curated/LTeX--LS/.staging-' + [Guid]::NewGuid().ToString('N'))) $cache
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  foreach ($entry in $manifest.files) {
    $from = Assert-Contained (Join-Path $source $entry.path) $source
    $to = Assert-Contained (Join-Path $stage $entry.path) $stage
    New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
    Copy-Item -LiteralPath $from -Destination $to
  }
  Assert-Tree $stage @($manifest.files)
  $null = Assert-Contained $stage $cache
  $null = Assert-Contained $destination $cache
  Move-Item -LiteralPath $stage -Destination $destination
}
if (-not (Test-Path -LiteralPath $destination -PathType Container)) { throw 'Curated LTeX+ runtime missing; run prepare-ltex-curated-runtime.ps1' }
Assert-Tree $destination @($manifest.files)
foreach ($required in @('bin/ltex-ls-plus.bat', 'LICENSE.md', 'ACKNOWLEDGMENTS.md')) {
  if (-not (Test-Path -LiteralPath (Join-Path $destination $required) -PathType Leaf)) { throw "Curated LTeX+ required file missing: $required" }
}
Write-Output "Curated LTeX+ runtime verified: $destination (481 files, two excluded Crimean JARs)"
