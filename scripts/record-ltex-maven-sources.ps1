param([switch]$Verify)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$runtime = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$recordPath = Join-Path $repo 'third-party/ltex-maven-sources.generated.json'
$cache = Join-Path $repo 'sidecars-cache/source-bundle/ltex-maven'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
$noticeRoot = Join-Path $repo 'third-party/notices/ltex-maven'
New-Item -ItemType Directory -Path $noticeRoot -Force | Out-Null
if ($Verify) {
  $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
  foreach ($item in $record) {
    foreach ($kind in @('pom', 'sources')) {
      $sha = $item."${kind}Sha256"
      if (-not $sha) { continue }
      $path = Join-Path $cache $item."${kind}File"
      if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $sha) { throw "Missing or changed Maven $kind for $($item.jarPath)" }
    }
    if ($item.licensePomSha256) {
      $path = Join-Path $cache $item.licensePomFile
      if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $item.licensePomSha256) { throw "Missing or changed parent license POM for $($item.jarPath)" }
    }
    foreach ($notice in $item.sourceNotices) {
      $path = Join-Path $repo $notice.recordPath
      if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $notice.sha256) { throw "Missing or changed source notice for $($item.jarPath)" }
    }
  }
  Write-Output "Verified $($record.Count) Maven source records"
  exit 0
}
$items = foreach ($jar in $runtime | Where-Object { $_.type -eq 'jar_binary' -and $_.version -and $_.source -like 'https://repo.maven.apache.org/maven2/*' }) {
  $artifact = $jar.component.Split(':')[-1]
  $safe = ($jar.path -replace '[^A-Za-z0-9._-]', '-')
  $pomFile = "$safe.pom"
  $sourceFile = "$safe-sources.jar"
  $pomUrl = "$($jar.source)$artifact-$($jar.version).pom"
  $sourceUrl = "$($jar.source)$artifact-$($jar.version)-sources.jar"
  $pomPath = Join-Path $cache $pomFile
  $sourcePath = Join-Path $cache $sourceFile
  if (-not (Test-Path -LiteralPath $pomPath -PathType Leaf)) {
    try { Invoke-WebRequest -Uri $pomUrl -OutFile $pomPath -TimeoutSec 15 } catch { Write-Warning "POM unavailable: $pomUrl" }
  }
  if (-not (Test-Path -LiteralPath $sourcePath -PathType Leaf)) {
    try { Invoke-WebRequest -Uri $sourceUrl -OutFile $sourcePath -TimeoutSec 15 } catch { Write-Warning "Source JAR unavailable: $sourceUrl" }
  }
  $licenses = @()
  $sourceNotices = @()
  if (Test-Path -LiteralPath $sourcePath -PathType Leaf) {
    $zip = [IO.Compression.ZipFile]::OpenRead($sourcePath)
    try {
      foreach ($entry in $zip.Entries) {
        if ($entry.FullName -notmatch '(^|/)(LICENSE|LICENCE|COPYING|NOTICE)([.-][^/]*)?$' -or $entry.Length -eq 0 -or $entry.Length -gt 1048576) { continue }
        $safeEntry = ($entry.FullName -replace '[^A-Za-z0-9._-]', '-')
        $directory = Join-Path $noticeRoot $safe
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
        $destination = Join-Path $directory $safeEntry
        $stream = $entry.Open(); $target = [IO.File]::Create($destination)
        try { $stream.CopyTo($target) } finally { $target.Dispose(); $stream.Dispose() }
        $sourceNotices += [ordered]@{ archivePath = $entry.FullName; recordPath = ('third-party/notices/ltex-maven/' + $safe + '/' + $safeEntry); sha256 = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash }
      }
    } finally { $zip.Dispose() }
  }
  $licensePomUrl = $null; $licensePomFile = $null; $licensePomSha256 = $null
  if (Test-Path -LiteralPath $pomPath -PathType Leaf) {
    [xml]$pom = Get-Content -LiteralPath $pomPath -Raw
    $licenses = @($pom.SelectNodes('/*[local-name()="project"]/*[local-name()="licenses"]/*[local-name()="license"]') | ForEach-Object { [ordered]@{ name = $_.SelectSingleNode('*[local-name()="name"]').InnerText; url = $_.SelectSingleNode('*[local-name()="url"]').InnerText } })
    for ($depth = 0; $depth -lt 4 -and -not $licenses.Count; $depth++) {
      $parent = $pom.SelectSingleNode('/*[local-name()="project"]/*[local-name()="parent"]')
      if (-not $parent) { break }
      $group = $parent.SelectSingleNode('*[local-name()="groupId"]')?.InnerText
      $parentArtifact = $parent.SelectSingleNode('*[local-name()="artifactId"]')?.InnerText
      $parentVersion = $parent.SelectSingleNode('*[local-name()="version"]')?.InnerText
      if (-not $group -or -not $parentArtifact -or -not $parentVersion -or $parentVersion.Contains('$')) { break }
      $parentUrl = 'https://repo.maven.apache.org/maven2/' + $group.Replace('.', '/') + "/$parentArtifact/$parentVersion/$parentArtifact-$parentVersion.pom"
      $parentFile = Join-Path $cache (($group + '-' + $parentArtifact + '-' + $parentVersion + '.pom') -replace '[^A-Za-z0-9._-]', '-')
      if (-not (Test-Path -LiteralPath $parentFile -PathType Leaf)) { try { Invoke-WebRequest -Uri $parentUrl -OutFile $parentFile -TimeoutSec 15 } catch { break } }
      [xml]$pom = Get-Content -LiteralPath $parentFile -Raw
      $licenses = @($pom.SelectNodes('/*[local-name()="project"]/*[local-name()="licenses"]/*[local-name()="license"]') | ForEach-Object { [ordered]@{ name = $_.SelectSingleNode('*[local-name()="name"]')?.InnerText; url = $_.SelectSingleNode('*[local-name()="url"]')?.InnerText } })
      if ($licenses.Count) { $licensePomUrl = $parentUrl; $licensePomFile = [IO.Path]::GetFileName($parentFile); $licensePomSha256 = (Get-FileHash -LiteralPath $parentFile -Algorithm SHA256).Hash }
    }
  }
  [ordered]@{ jarPath = $jar.path; component = $jar.component; version = $jar.version; pomUrl = $pomUrl; pomFile = $pomFile; pomSha256 = if (Test-Path -LiteralPath $pomPath -PathType Leaf) { (Get-FileHash -LiteralPath $pomPath -Algorithm SHA256).Hash } else { $null }; sourceUrl = $sourceUrl; sourcesFile = $sourceFile; sourcesSha256 = if (Test-Path -LiteralPath $sourcePath -PathType Leaf) { (Get-FileHash -LiteralPath $sourcePath -Algorithm SHA256).Hash } else { $null }; licensePomUrl = $licensePomUrl; licensePomFile = $licensePomFile; licensePomSha256 = $licensePomSha256; licenses = $licenses; sourceNotices = $sourceNotices }
}
$items | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $recordPath -Encoding utf8
Write-Output "Recorded $($items.Count) Maven source/POM records"
