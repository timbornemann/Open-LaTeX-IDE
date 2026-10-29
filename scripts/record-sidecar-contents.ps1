$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$base = Join-Path $repo 'sidecars-cache/prepared/LTeX--LS/ltex-ls-plus-18.7.0'
if (-not (Test-Path -LiteralPath (Join-Path $base 'ACKNOWLEDGMENTS.md'))) { throw 'Prepare verified LTeX+ sidecar first.' }
$files = Get-ChildItem -LiteralPath $base -Recurse -File | Where-Object {
  $_.Extension -eq '.jar' -or $_.FullName -match '[\\/]legal[\\/]' -or $_.Name -in @('LICENSE.md', 'ACKNOWLEDGMENTS.md')
}
$noticeRoot = Join-Path $repo 'third-party/notices/ltex-jars'
New-Item -ItemType Directory -Path $noticeRoot -Force | Out-Null
$identities = @{}
$identityPath = Join-Path $repo 'third-party/ltex-jar-identities.generated.json'
if (Test-Path -LiteralPath $identityPath -PathType Leaf) {
  foreach ($identity in (Get-Content -LiteralPath $identityPath -Raw | ConvertFrom-Json)) { $identities[$identity.jarPath] = $identity }
}
$items = foreach ($file in $files) {
  $relative = [IO.Path]::GetRelativePath($base, $file.FullName) -replace '\\', '/'
  $internalNotices = @()
  if ($file.Extension -eq '.jar') {
    $type = 'jar_binary'; $component = $file.BaseName; $version = $null
    $license = 'See bundled ACKNOWLEDGMENTS.md; exact per-JAR license mapping unresolved'
    $source = $null
    $zip = [IO.Compression.ZipFile]::OpenRead($file.FullName)
    try {
      foreach ($entry in $zip.Entries) {
        if ($entry.FullName -match '^META-INF/maven/([^/]+)/([^/]+)/pom\.properties$') {
          $reader = New-Object IO.StreamReader($entry.Open())
          try { $properties = $reader.ReadToEnd() } finally { $reader.Dispose() }
          $group = [regex]::Match($properties, '(?m)^groupId=(.+)$').Groups[1].Value.Trim()
          $artifact = [regex]::Match($properties, '(?m)^artifactId=(.+)$').Groups[1].Value.Trim()
          $release = [regex]::Match($properties, '(?m)^version=(.+)$').Groups[1].Value.Trim()
          # Shaded JARs carry dependency pom.properties too. Only the outer
          # artifact/version is authoritative for the runtime file identity.
          if ($group -and $artifact -and $release -and $file.BaseName -eq "$artifact-$release") {
            $component = "$group`:$artifact"; $version = $release
            $source = 'https://repo.maven.apache.org/maven2/' + $group.Replace('.', '/') + "/$artifact/$release/"
          }
        }
        if ($entry.FullName -match '(^|/)(LICENSE|LICENCE|COPYING|NOTICE)([.-][^/]*)?$' -and $entry.Length -gt 0 -and $entry.Length -le 1048576) {
          $safeJar = ($file.BaseName -replace '[^A-Za-z0-9._-]', '-')
          $safeEntry = ($entry.FullName -replace '[^A-Za-z0-9._-]', '-')
          $directory = Join-Path $noticeRoot $safeJar
          New-Item -ItemType Directory -Path $directory -Force | Out-Null
          $destination = Join-Path $directory $safeEntry
          $stream = $entry.Open(); $target = [IO.File]::Create($destination)
          try { $stream.CopyTo($target) } finally { $target.Dispose(); $stream.Dispose() }
          $internalNotices += [ordered]@{ archivePath = $entry.FullName; recordPath = ('third-party/notices/ltex-jars/' + $safeJar + '/' + $safeEntry); sha256 = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash }
        }
      }
    } finally { $zip.Dispose() }
    if ($identities.ContainsKey($relative)) {
      $identity = $identities[$relative]
      if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne $identity.sha256) { throw "JAR identity record does not match runtime: $relative" }
      $component = $identity.component; $version = $identity.version; $source = $identity.source
    } elseif ($relative -match '^jdk-21\.0\.10\+7/lib/jrt-fs\.jar$') {
      $component = 'Eclipse Temurin/OpenJDK'; $version = '21.0.10+7'; $source = 'https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.10%2B7'
    }
    if ($internalNotices.Count) { $license = 'Bundled JAR internal notices and LTeX+ ACKNOWLEDGMENTS.md; exact license mapping requires review' }
  } elseif ($relative -match '^jdk-21\.0\.10\+7/legal/') {
    $type = 'jdk_legal_notice'; $component = 'Eclipse Temurin/OpenJDK'; $version = '21.0.10+7'
    $license = 'See notice file and JDK legal tree'
    $source = 'https://github.com/adoptium/temurin21-binaries/releases/tag/jdk-21.0.10%2B7'
  } else {
    $type = 'upstream_notice'; $component = 'LTeX+ LS'; $version = '18.7.0'
    $license = 'MPL-2.0 and listed third-party notices'
    $source = 'https://github.com/ltex-plus/ltex-ls-plus/tree/18.7.0'
  }
  [ordered]@{ path = $relative; type = $type; component = $component; version = $version; licenseEvidence = $license; source = $source; internalNotices = $internalNotices; sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash; bytes = $file.Length }
}
$items | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Encoding utf8
Write-Output "Recorded $($items.Count) LTeX+ JAR and legal/notice files"
