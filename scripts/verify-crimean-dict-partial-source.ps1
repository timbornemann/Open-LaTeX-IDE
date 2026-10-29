$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/source-bundle.json') -Raw | ConvertFrom-Json
$source = $manifest.sources | Where-Object { $_.component -eq 'Crimean Tatar Morfologik LanguageTool dictionary 1.0.1 partial source' } | Select-Object -First 1
if (-not $source -or $source.sourceCommit -ne '3d20ddb8cb' -or $source.sourceCoverage -notlike 'partial:*') { throw 'Crimean dictionary partial-source pin missing or changed' }
$archive = Join-Path $repo ('sidecars-cache/source-bundle/' + $source.file)
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $source.sha256) { throw 'Crimean dictionary partial-source archive missing or changed' }
$jar = Join-Path $repo 'sidecars-cache/prepared/LTeX--LS/ltex-ls-plus-18.7.0/lib/morfologik-crh-lt-1.0.1.jar'
$record = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json | Where-Object { $_.path -eq 'lib/morfologik-crh-lt-1.0.1.jar' } | Select-Object -First 1
if (-not $record -or -not (Test-Path -LiteralPath $jar -PathType Leaf) -or (Get-FileHash -LiteralPath $jar -Algorithm SHA256).Hash -ne $record.sha256) { throw 'Crimean dictionary JAR missing or changed' }
$src = [IO.Compression.ZipFile]::OpenRead($archive)
$bin = [IO.Compression.ZipFile]::OpenRead($jar)
try {
  $prefix = 'languagetool-3d20ddb8cb/'
  foreach ($entry in $src.Entries) {
    if (-not $entry.FullName.StartsWith($prefix, [StringComparison]::Ordinal) -or $entry.FullName -match '(^|/)\.\.(/|$)|\\|:') { throw "Unsafe Crimean source archive entry: $($entry.FullName)" }
  }
  $base = $prefix + 'languagetool-language-modules/crh/src/main/resources/org/languagetool/resource/crh/dev/'
  $version = $src.GetEntry($base + 'VERSION')
  if (-not $version) { throw 'Crimean dictionary VERSION missing' }
  $reader = [IO.StreamReader]::new($version.Open())
  try { if ($reader.ReadToEnd().Trim() -ne '1.0.1') { throw 'Crimean source does not identify version 1.0.1' } } finally { $reader.Dispose() }
  $copying = $src.GetEntry($prefix + 'COPYING.txt')
  if (-not $copying) { throw 'Crimean source LGPL text missing' }
  $reader = [IO.StreamReader]::new($copying.Open())
  try { if ($reader.ReadToEnd() -notmatch 'LESSER GENERAL PUBLIC LICENSE\s+Version 2\.1') { throw 'Crimean source LGPL version differs' } } finally { $reader.Dispose() }
  $pom = $src.GetEntry($prefix + 'pom.xml')
  if (-not $pom) { throw 'Crimean source parent POM missing' }
  $reader = [IO.StreamReader]::new($pom.Open())
  try { if ($reader.ReadToEnd() -notmatch 'old-licenses/lgpl-2\.1\.txt') { throw 'Crimean source POM LGPL version differs' } } finally { $reader.Dispose() }
  $resourceRoot = $base + 'src/main/resources/'
  foreach ($name in @('org/languagetool/resource/crh/crimean_tatar.info', 'org/languagetool/resource/crh/crimean_tatar_synth.info', 'org/languagetool/resource/crh/hunspell/crh_UA.info')) {
    $a = $src.GetEntry($resourceRoot + $name)
    $b = $bin.GetEntry($name)
    if (-not $a -or -not $b) { throw "Crimean metadata missing: $name" }
    $aStream = $a.Open(); $bStream = $b.Open()
    try {
      $aHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($aStream))
      $bHash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bStream))
      if ($aHash -ne $bHash) { throw "Crimean metadata differs from source: $name" }
    } finally { $aStream.Dispose(); $bStream.Dispose() }
  }
  if ($src.GetEntry($base + 'pos_dict.txt')) { throw 'Crimean source coverage changed; review dictionary input and update audit' }
  Write-Output 'Verified Crimean versioned partial source, LGPL-2.1 code text, and three shipped metadata resources; generated dictionary input remains unavailable'
} finally { $src.Dispose(); $bin.Dispose() }
