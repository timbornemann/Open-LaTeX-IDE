$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/source-bundle.json') -Raw | ConvertFrom-Json
$source = $manifest.sources | Where-Object { $_.component -eq 'Belarusian GrammarDB LanguageTool dictionary 1.0.2' } | Select-Object -First 1
if (-not $source -or $source.sourceCommit -ne '4db9594304f2d7e8802e9f23e3ebad84f3b33167') { throw 'Belarusian dictionary source pin missing or changed' }
$archive = Join-Path $cache ('source-bundle/' + $source.file)
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $source.sha256) { throw 'Belarusian dictionary source archive missing or changed' }
$runtime = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$jarRecord = $runtime | Where-Object { $_.path -eq 'lib/linguistics.grammardb.spell.languagetool-1.0.2.jar' } | Select-Object -First 1
$jar = Join-Path $cache 'prepared/LTeX--LS/ltex-ls-plus-18.7.0/lib/linguistics.grammardb.spell.languagetool-1.0.2.jar'
if (-not $jarRecord -or -not (Test-Path -LiteralPath $jar -PathType Leaf) -or (Get-FileHash -LiteralPath $jar -Algorithm SHA256).Hash -ne $jarRecord.sha256) { throw 'Belarusian dictionary JAR missing or changed' }
$prefix = 'GrammarDB-' + $source.sourceCommit + '/'
$entries = @(tar -tzf $archive)
if ($LASTEXITCODE -ne 0 -or -not $entries.Count) { throw 'Belarusian source archive cannot be listed' }
foreach ($entry in $entries) {
  if (-not $entry.StartsWith($prefix, [StringComparison]::Ordinal) -or $entry -match '(^|/)\.\.(/|$)|\\|:') { throw "Unsafe Belarusian source archive entry: $entry" }
}
$stage = [IO.Path]::GetFullPath((Join-Path $cache ('belarusian-source-verify-' + [Guid]::NewGuid().ToString('N'))))
if (-not $stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source verification stage escaped cache' }
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  tar -xzf $archive -C $stage
  if ($LASTEXITCODE -ne 0) { throw 'Belarusian source extraction failed' }
  $root = Join-Path $stage $prefix
  $pomPath = Join-Path $root 'spell-languagetool/pom.xml'
  $pom = [IO.File]::ReadAllText($pomPath).Replace("`r`n", "`n")
  if ($pom -notmatch '<version>1\.0\.1</version>') { throw 'Source POM does not identify the immediate pre-release version' }
  $released = [IO.File]::ReadAllText((Join-Path $cache 'source-bundle/ltex-maven/lib-linguistics.grammardb.spell.languagetool-1.0.2.jar.pom')).Replace("`r`n", "`n")
  $expected = [regex]::new('<version>1\.0\.1</version>').Replace($pom, '<version>1.0.2</version>', 1)
  if ($expected -cne $released) { throw 'Maven POM differs from pinned source beyond the release version bump' }
  $zip = [IO.Compression.ZipFile]::OpenRead($jar)
  try {
    $entry = $zip.GetEntry('org/languagetool/resource/be/hunspell/be_BY.info')
    if (-not $entry) { throw 'Belarusian JAR metadata resource missing' }
    $stream = $entry.Open()
    try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) } finally { $stream.Dispose() }
    if ($hash -ne (Get-FileHash -LiteralPath (Join-Path $root 'spell-languagetool/be_BY.info') -Algorithm SHA256).Hash) { throw 'Belarusian metadata bytes differ from source' }
  } finally { $zip.Dispose() }
  Write-Output 'Verified Belarusian source POM differs only by 1.0.2 release bump and shipped metadata bytes match; binary dictionary is generated from GrammarDB data'
} finally {
  if ($stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
