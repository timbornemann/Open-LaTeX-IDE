$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/source-bundle.json') -Raw | ConvertFrom-Json
$source = $manifest.sources | Where-Object { $_.component -eq 'Gaelic LanguageTool dictionaries 0.02' } | Select-Object -First 1
if (-not $source -or $source.sourceCommit -ne '2a127b3d079fb3824b89b60d21ae3db1cb348b28') { throw 'Gaelic dictionary source pin missing or changed' }
$archive = Join-Path $cache ('source-bundle/' + $source.file)
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $source.sha256) { throw 'Gaelic dictionary source archive missing or changed' }
$runtime = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$jarRecord = $runtime | Where-Object { $_.path -eq 'lib/languagetool-ga-dicts-0.02.jar' } | Select-Object -First 1
$jar = Join-Path $cache 'prepared/LTeX--LS/ltex-ls-plus-18.7.0/lib/languagetool-ga-dicts-0.02.jar'
if (-not $jarRecord -or -not (Test-Path -LiteralPath $jar -PathType Leaf) -or (Get-FileHash -LiteralPath $jar -Algorithm SHA256).Hash -ne $jarRecord.sha256) { throw 'Gaelic dictionary runtime JAR missing or changed' }
$prefix = 'languagetool-ga-dicts-' + $source.sourceCommit + '/'
$entries = @(tar -tzf $archive)
if ($LASTEXITCODE -ne 0 -or -not $entries.Count) { throw 'Gaelic dictionary source archive cannot be listed' }
foreach ($entry in $entries) {
  if (-not $entry.StartsWith($prefix, [StringComparison]::Ordinal) -or $entry -match '(^|/)\.\.(/|$)|\\|:') { throw "Unsafe Gaelic dictionary archive entry: $entry" }
}
$stage = [IO.Path]::GetFullPath((Join-Path $cache ('gaelic-source-verify-' + [Guid]::NewGuid().ToString('N'))))
if (-not $stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source verification stage escaped cache' }
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  tar -xzf $archive -C $stage
  if ($LASTEXITCODE -ne 0) { throw 'Gaelic dictionary source extraction failed' }
  $root = Join-Path $stage $prefix
  $pom = [IO.File]::ReadAllText((Join-Path $root 'pom.xml'))
  if ($pom -notmatch '<version>0\.02</version>') { throw 'Source POM does not identify version 0.02' }
  $zip = [IO.Compression.ZipFile]::OpenRead($jar)
  try {
    foreach ($name in @('hunspell/LICENSES-en.txt', 'hunspell/ga_IE.dict', 'hunspell/ga_IE.info', 'irish.dict', 'irish.info', 'irish_synth.dict', 'irish_synth.info')) {
      $resource = 'org/languagetool/resource/ga/' + $name
      $entry = $zip.GetEntry($resource)
      $file = Join-Path $root ('src/main/resources/' + $resource)
      if (-not $entry -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Gaelic source resource missing: $name" }
      $stream = $entry.Open()
      try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) } finally { $stream.Dispose() }
      if ($hash -ne (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash) { throw "Gaelic dictionary bytes differ: $name" }
    }
  } finally { $zip.Dispose() }
  Write-Output 'Verified seven Gaelic dictionary JAR resources against pinned source commit'
} finally {
  if ($stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
