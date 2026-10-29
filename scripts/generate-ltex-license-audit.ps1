param([switch]$Verify)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$runtime = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$maven = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-maven-sources.generated.json') -Raw | ConvertFrom-Json
$texts = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-standard-license-texts.json') -Raw | ConvertFrom-Json
$output = Join-Path $repo 'third-party/ltex-license-audit.generated.json'
$byPath = @{}; foreach ($item in $maven) { $byPath[$item.jarPath] = $item }
$byId = @{}; foreach ($item in $texts) { $byId[$item.id] = $item }

function Resolve-LicenseId($license) {
  $name = [string]$license.name
  $url = [string]$license.url
  switch -Regex ($name) {
    '^Apache' { return @('Apache-2.0') }
    '^The Apache' { return @('Apache-2.0') }
    '^MIT' { return @('MIT') }
    '^BSD.2.Clause|^The BSD 2.Clause' { return @('BSD-2-Clause') }
    '^BSD.3.Clause' { return @('BSD-3-Clause') }
    '^New BSD License$' { return @('BSD-3-Clause') }
    '^EDL 1.0|^Eclipse Distribution License' { return @('EDL-1.0') }
    '^Unicode-3.0$' { return @('Unicode-3.0-ICU-77.1') }
    '^Eclipse Public License 1|^Eclipse Public License, Version 1' { return @('EPL-1.0') }
    '^Eclipse Public License, Version 2' { return @('EPL-2.0') }
    '^Creative Commons Attribution.ShareAlike|^CC.BY.SA.4' { return @('CC-BY-SA-4.0') }
    '^Public Domain, per Creative Commons CC0' { return @('CC0-1.0') }
    '^GNU GENERAL PUBLIC LICENSE Version 3' { return @('GPL-3.0-only') }
    '^GNU General Public License, Version 2' { return @('GPL-2.0-only') }
    '^LGPL-2.1-or-later' { return @('LGPL-2.1-only') }
    '^GNU Lesser General Public License, Version 2.1' { return @('LGPL-2.1-only') }
    '^GNU Lesser General Public License|^LGPL \(' {
      if ($url -match 'lgpl-2\.1') { return @('LGPL-2.1-only') }
      return @()
    }
    '^CDDL 1.1' { return @('CDDL-1.1') }
    '^GPL2 w/ CPE' { return @('GPL-2.0-only', 'Classpath-exception-2.0') }
    '^CDDL/GPLv2\+CE|^CDDL \+ GPLv2 with classpath exception|^CDDL\+GPL License' { return @('CDDL-1.1', 'GPL-2.0-only', 'Classpath-exception-2.0') }
    default { return @() }
  }
}

$items = foreach ($jar in $runtime | Where-Object type -eq 'jar_binary') {
  $reasons = [Collections.Generic.List[string]]::new()
  $m = $byPath[$jar.path]
  $licenseDeclarations = @()
  $licenseTexts = @()
  $source = $null
  if ($jar.path -like 'jdk-*') {
    $legal = @($runtime | Where-Object { $_.path -like 'jdk-*/legal/java.base/*' -and $_.type -ne 'jar_binary' } | ForEach-Object path)
    $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Eclipse Temurin/OpenJDK'; version = $jar.version }
    if (-not $legal.Count) { $reasons.Add('JDK java.base legal files missing') }
    $licenseTexts = $legal
  } elseif ($jar.component -like 'org.bsplines:*') {
    $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'LTeX+ LS'; version = '18.7.0' }
    $licenseDeclarations = @([ordered]@{ name = 'Mozilla Public License Version 2.0'; url = 'third-party/notices/ltex-plus-LICENSE.md' })
    $licenseTexts = @('third-party/notices/ltex-plus-LICENSE.md')
    if (-not $m) { $reasons.Add('Maven identity record missing') }
  } elseif (-not $m) {
    $reasons.Add('Maven source/POM record missing')
  } else {
    $licenseDeclarations = @($m.licenses)
    if (-not $m.pomSha256) { $reasons.Add('Pinned POM missing') }
    if ($m.sourcesSha256) {
      $source = [ordered]@{ kind = 'pinned-maven-source-jar'; url = $m.sourceUrl; sha256 = $m.sourcesSha256; file = ('sidecars-cache/source-bundle/ltex-maven/' + $m.sourcesFile) }
    } elseif ($m.component -in @('com.google.guava:listenablefuture', 'com.vladsch.flexmark:flexmark-util')) {
      $source = [ordered]@{ kind = 'metadata-only-jar'; file = ('sidecars-cache/prepared/LTeX--LS/ltex-ls-plus-18.7.0/' + $jar.path); sha256 = $jar.sha256; basis = 'Archive contains only META-INF metadata; verified by check-license-bundle.ps1' }
    } elseif ($m.component -like 'org.languagetool:*') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'LanguageTool'; version = '6.8' }
    } elseif ($m.component -eq 'de.danielnaber:german-pos-dict') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'German POS dictionary'; version = '1.2.4'; comparison = 'scripts/verify-german-dict-source.ps1' }
    } elseif ($m.component -eq 'io.github.jimregan:languagetool-ga-dicts') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Gaelic LanguageTool dictionaries'; version = '0.02'; comparison = 'scripts/verify-gaelic-dict-source.ps1' }
    } elseif ($m.component -eq 'org.softcatala:catalan-pos-dict') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Catalan POS dictionary'; version = '3.3'; comparison = 'scripts/verify-romance-dict-sources.ps1' }
    } elseif ($m.component -eq 'org.softcatala:spanish-pos-dict') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Spanish POS dictionary'; version = '2.5'; comparison = 'scripts/verify-romance-dict-sources.ps1' }
    } elseif ($m.component -eq 'ua.net.nlp:morfologik-ukrainian-lt') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Ukrainian Morfologik LanguageTool dictionaries'; version = '6.8.0'; comparison = 'scripts/verify-ukrainian-dict-source.ps1' }
    } elseif ($m.component -eq 'io.github.belarus:linguistics.grammardb.spell.languagetool') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'Belarusian GrammarDB LanguageTool dictionary'; version = '1.0.2'; comparison = 'scripts/verify-belarusian-dict-source.ps1' }
    } elseif ($m.component -eq 'org.qirimca.nlp:morfologik-crh-lt') {
      $reasons.Add('Corresponding dictionary input pos_dict.txt unavailable; pinned versioned repository contains build scripts and matching metadata only')
      $reasons.Add('Dictionary resource license terms are not established by parent source LGPL-2.1 notice')
    } elseif ($m.component -like 'org.bsplines:*') {
      $source = [ordered]@{ kind = 'pinned-upstream-archive'; record = 'third-party/source-bundle.json'; component = 'LTeX+ LS'; version = '18.7.0' }
    } else {
      $reasons.Add('Corresponding source archive not established')
    }
    if (-not $licenseDeclarations.Count -and $m.component -eq 'com.fasterxml.woodstox:woodstox-core' -and @($jar.internalNotices | Where-Object { $_.archivePath -eq 'META-INF/LICENSE' -and $_.sha256 -eq 'D2706A35658D83C27D7D5F357F5BA63877FD8694A3F6AEE48B87036A41118C8A' }).Count) {
      $licenseDeclarations = @([ordered]@{ name = 'Apache License, Version 2.0'; url = 'third-party/notices/ltex-jars/woodstox-core-7.2.0/META-INF-LICENSE' })
    }
    if (-not $licenseDeclarations.Count) { $reasons.Add('No license declaration in pinned POM chain or JAR notice') }
    foreach ($license in $licenseDeclarations) {
      $ids = switch ($m.component) {
        'org.json:json' { if ($license.name -eq 'Public Domain') { @('JSON-java-20240303-Public-Domain') } else { @(Resolve-LicenseId $license) } }
        'tech.units:indriya' { if ($license.name -eq 'BSD') { @('Indriya-1.3-BSD') } else { @(Resolve-LicenseId $license) } }
        'javax.measure:unit-api' { if ($license.name -eq 'BSD') { @('Unit-API-1.0-BSD') } else { @(Resolve-LicenseId $license) } }
        'tech.uom.lib:uom-lib-common' { if ($license.name -eq 'BSD') { @('UOM-Lib-1.1-BSD') } else { @(Resolve-LicenseId $license) } }
        'edu.washington.cs.knowitall:openregex' { if ($license.name -like 'LGPL (*') { @('OpenRegex-1.1.1-LGPL-3.0', 'GPL-3.0-only') } else { @(Resolve-LicenseId $license) } }
        'ua.net.nlp:morfologik-ukrainian-lt' { if ($license.name -eq 'GNU Lesser General Public License') { @('LGPL-2.1-only') } else { @(Resolve-LicenseId $license) } }
        'org.qirimca.nlp:morfologik-crh-lt' { if ($license.name -eq 'GNU Lesser General Public License') { @('LGPL-2.1-only') } else { @(Resolve-LicenseId $license) } }
        default { if ($m.component -like 'org.carrot2:morfologik-*' -and $license.name -eq 'BSD') { @('Morfologik-2.1.9-BSD') } else { @(Resolve-LicenseId $license) } }
      }
      if (-not $ids.Count) { $reasons.Add("License declaration needs exact text review: $($license.name) [$($license.url)]") }
      foreach ($id in $ids) {
        if (-not $byId.ContainsKey($id)) { $reasons.Add("Pinned license text missing: $id"); continue }
        $licenseTexts += $byId[$id].path
      }
    }
    $licenseTexts = @($licenseTexts | Sort-Object -Unique)
  }
  $notices = @($jar.internalNotices | ForEach-Object recordPath)
  if ($m) { $notices += @($m.sourceNotices | ForEach-Object recordPath) }
  $notices = @($notices | Where-Object { $_ } | Sort-Object -Unique)
  foreach ($path in @($notices) + @($licenseTexts)) {
    if ($path -like 'jdk-*/legal/*' -and @($runtime | Where-Object path -eq $path).Count) { continue }
    if (-not (Test-Path -LiteralPath (Join-Path $repo $path) -PathType Leaf)) { $reasons.Add("Evidence file missing: $path") }
  }
  [ordered]@{
    jarPath = $jar.path
    jarSha256 = $jar.sha256
    component = $jar.component
    version = $jar.version
    identitySource = $jar.source
    pomSha256 = if ($m) { $m.pomSha256 } else { $null }
    licensePomSha256 = if ($m) { $m.licensePomSha256 } else { $null }
    declarations = $licenseDeclarations
    licenseTextPaths = $licenseTexts
    noticePaths = $notices
    source = $source
    unresolved = @($reasons | Sort-Object -Unique)
  }
}
if ($items.Count -ne 172) { throw "Expected 172 bundled JARs; found $($items.Count)" }
if ($Verify) {
  if (-not (Test-Path -LiteralPath $output -PathType Leaf)) { throw 'LTeX license audit record missing' }
  $old = Get-Content -LiteralPath $output -Raw | ConvertFrom-Json
  $oldJson = ConvertTo-Json -InputObject $old -Depth 9 -Compress
  $newJson = ConvertTo-Json -InputObject $items -Depth 9 -Compress
  if ($oldJson -cne $newJson) { throw 'LTeX license audit differs from pinned inputs; regenerate and review it' }
  Write-Output "Verified $($items.Count) LTeX JAR audit records ($(@($items | Where-Object { $_.unresolved.Count }).Count) unresolved)"
} else {
  ConvertTo-Json -InputObject $items -Depth 9 | Set-Content -LiteralPath $output -Encoding utf8
  Write-Output "Recorded $($items.Count) LTeX JAR audits ($(@($items | Where-Object { $_.unresolved.Count }).Count) unresolved)"
}
