$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/source-bundle.json') -Raw | ConvertFrom-Json
$source = $manifest.sources | Where-Object { $_.component -eq 'German POS dictionary 1.2.4' } | Select-Object -First 1
if (-not $source -or $source.sourceCommit -ne 'b1d5862680bf218e34553c777942fac1bccb2858') { throw 'German dictionary source pin missing or changed' }
$archive = Join-Path $cache ('source-bundle/' + $source.file)
if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $source.sha256) { throw 'German dictionary source archive missing or changed' }
$runtime = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-bundled-files.generated.json') -Raw | ConvertFrom-Json
$jarRecord = $runtime | Where-Object { $_.path -eq 'lib/german-pos-dict-1.2.4.jar' } | Select-Object -First 1
$jar = Join-Path $cache 'prepared/LTeX--LS/ltex-ls-plus-18.7.0/lib/german-pos-dict-1.2.4.jar'
if (-not $jarRecord -or -not (Test-Path -LiteralPath $jar -PathType Leaf) -or (Get-FileHash -LiteralPath $jar -Algorithm SHA256).Hash -ne $jarRecord.sha256) { throw 'German dictionary runtime JAR missing or changed' }
$prefix = 'german-pos-dict-' + $source.sourceCommit + '/'
$entries = @(tar -tzf $archive)
if ($LASTEXITCODE -ne 0 -or -not $entries.Count) { throw 'German dictionary source archive cannot be listed' }
foreach ($entry in $entries) {
  if (-not $entry.StartsWith($prefix, [StringComparison]::Ordinal) -or $entry -match '(^|/)\.\.(/|$)|\\|:') { throw "Unsafe German dictionary archive entry: $entry" }
}
$stage = [IO.Path]::GetFullPath((Join-Path $cache ('german-source-verify-' + [Guid]::NewGuid().ToString('N'))))
if (-not $stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source verification stage escaped cache' }
New-Item -ItemType Directory -Path $stage | Out-Null
try {
  tar -xzf $archive -C $stage
  if ($LASTEXITCODE -ne 0) { throw 'German dictionary source extraction failed' }
  $root = Join-Path $stage $prefix
  $pom = [IO.File]::ReadAllText((Join-Path $root 'pom.xml'))
  if ($pom -notmatch '<version>1\.2\.4</version>') { throw 'Source POM does not identify version 1.2.4' }
  $zip = [IO.Compression.ZipFile]::OpenRead($jar)
  try {
    foreach ($name in @('german.dict', 'german_synth.dict', 'german.info', 'german_synth.info', 'german_tags.txt')) {
      $resource = 'org/languagetool/resource/de/' + $name
      $entry = $zip.GetEntry($resource)
      $file = Join-Path $root ('src/main/resources/' + $resource)
      if (-not $entry -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "German source resource missing: $name" }
      if ($name.EndsWith('.dict')) {
        $stream = $entry.Open()
        try { $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)) } finally { $stream.Dispose() }
        if ($hash -ne (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash) { throw "German dictionary bytes differ: $name" }
      } else {
        $reader = [IO.StreamReader]::new($entry.Open(), [Text.Encoding]::UTF8)
        try { $shipped = $reader.ReadToEnd() } finally { $reader.Dispose() }
        $original = [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8).Replace("`r`n", "`n")
        if ($shipped -cne $original) { throw "German dictionary text differs after line-ending normalization: $name" }
      }
    }
  } finally { $zip.Dispose() }
  Write-Output 'Verified German POS dictionary 1.2.4 JAR resources against pinned source commit'
} finally {
  if ($stage.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
