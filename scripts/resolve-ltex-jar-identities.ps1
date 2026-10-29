$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$base = Join-Path $repo 'sidecars-cache/prepared/LTeX--LS/ltex-ls-plus-18.7.0'
$record = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$cache = Join-Path $repo 'sidecars-cache/identity-check'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
$groups = @{
  'annotations' = @('org.jetbrains', 'com.intellij'); 'fastutil-core' = @('it.unimi.dsi');
  'hamcrest-core' = @('org.hamcrest'); 'jna' = @('net.java.dev.jna'); 'jna-platform' = @('net.java.dev.jna');
  'jsonic' = @('net.arnx'); 'jspecify' = @('org.jspecify'); 'junit' = @('junit');
  'kotlin-stdlib' = @('org.jetbrains.kotlin'); 'linguistics.grammardb.spell.languagetool' = @('io.github.belarus');
  'lucene-backward-codecs' = @('org.apache.lucene'); 'lucene-core' = @('org.apache.lucene'); 'lucene-gosen' = @('com.github.lucene-gosen');
  'morfologik-crh-lt' = @('org.qirimca.nlp'); 'morfologik-fsa' = @('org.carrot2'); 'morfologik-fsa-builders' = @('org.carrot2');
  'morfologik-speller' = @('org.carrot2'); 'morfologik-stemming' = @('org.carrot2'); 'morfologik-ukrainian-lt' = @('ua.net.nlp');
  'org.eclipse.lsp4j' = @('org.eclipse.lsp4j'); 'org.eclipse.lsp4j.jsonrpc' = @('org.eclipse.lsp4j');
  'perfmark-api' = @('io.perfmark'); 'picocli' = @('info.picocli'); 'protobuf-java' = @('com.google.protobuf');
}
$matches = foreach ($jar in $record | Where-Object { $_.type -eq 'jar_binary' -and -not $_.version -and $_.path -notlike 'jdk-*' }) {
  $name = [IO.Path]::GetFileNameWithoutExtension($jar.path)
  $parts = [regex]::Match($name, '^(.*?)-(\d.*)$')
  if (-not $parts.Success) { Write-Warning "Cannot parse JAR filename: $name"; continue }
  $artifact = $parts.Groups[1].Value; $version = $parts.Groups[2].Value
  $classifier = ''
  if ($artifact -eq 'lucene-gosen' -and $version -eq '6.2.1-ipadic') { $version = '6.2.1'; $classifier = '-ipadic' }
  $candidateGroups = if ($groups.ContainsKey($artifact)) { $groups[$artifact] }
    elseif ($artifact -like 'grpc-*') { @('io.grpc') }
    elseif ($artifact -like 'micrometer-*') { @('io.micrometer') }
    elseif ($artifact -like 'opentelemetry-*') { @('io.opentelemetry') }
    elseif ($artifact -like 'resilience4j-*') { @('io.github.resilience4j') }
    else { @() }
  $matched = $false
  foreach ($group in $candidateGroups) {
    $url = 'https://repo.maven.apache.org/maven2/' + $group.Replace('.', '/') + "/$artifact/$version/$artifact-$version$classifier.jar"
    $download = Join-Path $cache (($group + '-' + $name) -replace '[^A-Za-z0-9._-]', '-')
    if (-not (Test-Path -LiteralPath $download -PathType Leaf)) { try { Invoke-WebRequest -Uri $url -OutFile $download -TimeoutSec 20 } catch { continue } }
    if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $jar.sha256) { continue }
    $matched = $true
    [ordered]@{ jarPath = $jar.path; component = "$group`:$artifact"; version = $version; classifier = $classifier; binaryUrl = $url; sha256 = $jar.sha256; source = 'https://repo.maven.apache.org/maven2/' + $group.Replace('.', '/') + "/$artifact/$version/" }
    break
  }
  if (-not $matched) { Write-Warning "No byte-identical Maven JAR found: $($jar.path)" }
}
$matches | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $repo 'third-party/ltex-jar-identities.generated.json') -Encoding utf8
Write-Output "Verified $($matches.Count) previously unidentified JAR identities by byte-identical Maven artifacts"
