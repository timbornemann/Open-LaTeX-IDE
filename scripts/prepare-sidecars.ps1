param([string]$OutputRoot = 'sidecars-cache')
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required to prepare sidecars.' }
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/sidecars.json') -Raw | ConvertFrom-Json
$cache = Join-Path $repo $OutputRoot
$prepared = Join-Path $cache 'prepared'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
New-Item -ItemType Directory -Path $prepared -Force | Out-Null
function Assert-ContainedPath([string]$Path, [string]$Root) {
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
  $full = [IO.Path]::GetFullPath($Path)
  if (-not $full.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { throw "Path escapes sidecar cache: $full" }
  $cursor = $full
  while ($cursor -and ($cursor.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase) -or $cursor.TrimEnd('\') -eq $rootFull.TrimEnd('\'))) {
    if ((Test-Path -LiteralPath $cursor) -and (Get-Item -LiteralPath $cursor -Force).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw "Reparse point in sidecar cache: $cursor" }
    $cursor = [IO.Path]::GetDirectoryName($cursor)
  }
}
function Assert-ArchiveEntries([string]$ArchivePath, [string]$Destination) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
  try {
    foreach ($entry in $zip.Entries) {
      $relative = $entry.FullName.Replace('/', '\')
      if (-not $relative -or [IO.Path]::IsPathRooted($relative) -or $relative.Split('\') -contains '..' -or $relative.Contains(':')) { throw "Unsafe archive entry: $relative" }
      Assert-ContainedPath (Join-Path $Destination $relative) $Destination
    }
  } finally { $zip.Dispose() }
}
$texlab = Join-Path $prepared 'TexLab/texlab.exe'
Assert-ContainedPath $texlab $cache
python (Join-Path $PSScriptRoot 'prepare_texlab.py') windows $texlab
if ($LASTEXITCODE -ne 0) { throw 'TexLab preparation failed.' }
foreach ($item in $manifest.windowsX64) {
  $archive = Join-Path $cache $item.archive
  if (-not (Test-Path -LiteralPath $archive)) {
    Invoke-WebRequest -Uri $item.url -OutFile $archive
  }
  $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
  if ($actual -ne $item.sha256) { throw "SHA-256 mismatch for $($item.name): $actual" }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  function Assert-ArchiveContents([string]$ArchivePath, [string]$Destination) {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      $expected = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
      foreach ($entry in $zip.Entries) {
        $relative = $entry.FullName.Replace('/', '\')
        if ([IO.Path]::IsPathRooted($relative) -or $relative.Split('\') -contains '..') {
          throw "Unsafe archive entry: $relative"
        }
        if ($entry.FullName.EndsWith('/')) { continue }
        [void]$expected.Add($relative)
        $extracted = Join-Path $Destination $relative
        if (-not (Test-Path -LiteralPath $extracted -PathType Leaf)) { throw "Missing extracted file: $relative" }
        $sourceStream = $entry.Open()
        try { $sourceHash = [Convert]::ToHexString($sha.ComputeHash($sourceStream)) } finally { $sourceStream.Dispose() }
        $actualHash = (Get-FileHash -LiteralPath $extracted -Algorithm SHA256).Hash
        if ($sourceHash -ne $actualHash) { throw "Extracted file modified or incomplete: $relative" }
      }
      foreach ($file in Get-ChildItem -LiteralPath $Destination -Recurse -File) {
        $relative = [IO.Path]::GetRelativePath($Destination, $file.FullName)
        if (-not $expected.Contains($relative)) { throw "Unexpected file in sidecar runtime: $relative" }
      }
    } finally { $sha.Dispose(); $zip.Dispose() }
  }
  $destination = Join-Path $prepared ($item.name -replace '[^A-Za-z0-9.-]', '-')
  Assert-ContainedPath $destination $cache
  if (-not (Test-Path -LiteralPath $destination)) {
    $stage = Join-Path $prepared ('.staging-' + $PID + '-' + [Guid]::NewGuid().ToString('N'))
    Assert-ContainedPath $stage $cache
    Assert-ArchiveEntries $archive $stage
    New-Item -ItemType Directory -Path $stage | Out-Null
    Expand-Archive -LiteralPath $archive -DestinationPath $stage
    Assert-ArchiveContents $archive $stage
    Assert-ContainedPath $stage $cache
    Assert-ContainedPath $destination $cache
    Move-Item -LiteralPath $stage -Destination $destination
  }
  Assert-ArchiveContents $archive $destination
  if ($item.name -eq 'LTeX+ LS') {
    $base = Join-Path $destination "ltex-ls-plus-$($item.version)"
    foreach ($file in @('bin/ltex-ls-plus.bat', 'LICENSE.md', 'ACKNOWLEDGMENTS.md')) {
      if (-not (Test-Path -LiteralPath (Join-Path $base $file) -PathType Leaf)) { throw "LTeX+ required file missing: $file" }
    }
  }
  Write-Output "$($item.name) $($item.version) verified at $destination"
}
