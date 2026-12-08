param([ValidateSet('x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu')][string]$Target = 'x86_64-pc-windows-msvc')
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
  $inventory = Get-Content -LiteralPath 'third-party/inventory.generated.json' -Raw | ConvertFrom-Json
  $metadata = & cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1 --locked --filter-platform $Target | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) { throw "Could not resolve Cargo dependencies for $Target" }
  $reachable = @{}; foreach ($node in $metadata.resolve.nodes) { $reachable[$node.id] = $true }
  $errors = New-Object 'System.Collections.Generic.List[string]'
  $platform = if ($Target -eq 'x86_64-unknown-linux-gnu') { 'linuxX64' } else { 'windowsX64' }
  $texlab = $inventory.sidecars | Where-Object { $_.platform -eq $platform -and $_.name -eq 'TexLab' }
  if (-not $texlab.patch -or -not (Test-Path -LiteralPath $texlab.patch -PathType Leaf) -or
      (Get-FileHash -LiteralPath $texlab.patch -Algorithm SHA256).Hash -ne $texlab.patchSha256) {
    $errors.Add("Missing or changed TexLab source patch for $Target")
  }
  foreach ($item in $inventory.javascript) {
    if (-not $item.license -or -not $item.notices.Count) { $errors.Add("Missing JavaScript license/notice: $($item.name)@$($item.version)"); continue }
    foreach ($notice in $item.notices) { if (-not (Test-Path -LiteralPath $notice -PathType Leaf)) { $errors.Add("Missing notice file: $notice") } }
  }
  foreach ($package in $metadata.packages | Where-Object { $_.source -like 'registry+*' -and $reachable.ContainsKey($_.id) }) {
    $item = $inventory.rust | Where-Object { $_.name -eq $package.name -and $_.version -eq $package.version } | Select-Object -First 1
    if (-not $item -or -not $item.notices.Count) { $errors.Add("Missing crate notice for $($Target): $($package.name)@$($package.version)"); continue }
    foreach ($notice in $item.notices) { if (-not (Test-Path -LiteralPath $notice -PathType Leaf)) { $errors.Add("Missing notice file: $notice") } }
  }
  if ($Target -eq 'x86_64-unknown-linux-gnu') {
    if ($errors.Count) { $errors | ForEach-Object { Write-Error $_ -ErrorAction Continue }; throw "Linux dependency notice check failed with $($errors.Count) unresolved items" }
    Write-Output 'Linux JavaScript and Cargo notices verified'
    return
  }
  $jarRecord = Get-Content -LiteralPath 'third-party/ltex-bundled-files.generated.json' -Raw | ConvertFrom-Json
  & (Join-Path $PSScriptRoot 'verify-license-texts.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'record-ltex-maven-sources.ps1') -Verify | Out-Null
  & (Join-Path $PSScriptRoot 'generate-ltex-license-audit.ps1') -Verify | Out-Null
  & (Join-Path $PSScriptRoot 'verify-german-dict-source.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'verify-gaelic-dict-source.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'verify-romance-dict-sources.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'verify-ukrainian-dict-source.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'verify-belarusian-dict-source.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'verify-crimean-dict-partial-source.ps1') | Out-Null
  & (Join-Path $PSScriptRoot 'prepare-ltex-curated-runtime.ps1') -VerifyOnly | Out-Null
  $jarAudit = Get-Content -LiteralPath 'third-party/ltex-license-audit.generated.json' -Raw | ConvertFrom-Json
  $curated = Get-Content -LiteralPath 'third-party/ltex-curated-runtime.json' -Raw | ConvertFrom-Json
  $excludedJars = @($curated.excluded | ForEach-Object path)
  $sourceRecord = if (Test-Path -LiteralPath 'sidecars-cache/source-bundle/source-bundle-record.json' -PathType Leaf) { Get-Content -LiteralPath 'sidecars-cache/source-bundle/source-bundle-record.json' -Raw | ConvertFrom-Json } else { $null }
  $byPath = @{}; foreach ($jar in $jarRecord | Where-Object type -eq 'jar_binary') { $byPath[$jar.path] = $jar }
  if ($jarAudit.Count -ne $byPath.Count) { $errors.Add("JAR audit count $($jarAudit.Count) does not match runtime $($byPath.Count)") }
  foreach ($audit in $jarAudit | Where-Object { $_.jarPath -notin $excludedJars }) {
    $jar = $byPath[$audit.jarPath]
    if (-not $jar -or $jar.sha256 -ne $audit.jarSha256) { $errors.Add("JAR identity/hash differs from audit: $($audit.jarPath)"); continue }
    foreach ($reason in $audit.unresolved) { $errors.Add("$($audit.jarPath): $reason") }
    foreach ($path in @($audit.noticePaths) + @($audit.licenseTextPaths)) {
      if ($path -like 'jdk-*/legal/*') { if (-not @($jarRecord | Where-Object path -eq $path).Count) { $errors.Add("JDK legal file absent from runtime record: $path") } }
      elseif (-not (Test-Path -LiteralPath $path -PathType Leaf)) { $errors.Add("Missing JAR license/notice file: $path") }
    }
    if ($audit.source.kind -eq 'pinned-maven-source-jar') {
      $path = $audit.source.file
      if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $audit.source.sha256) { $errors.Add("Missing/changed corresponding source: $($audit.jarPath)") }
    } elseif ($audit.source.kind -eq 'metadata-only-jar') {
      $path = $audit.source.file
      if (-not (Test-Path -LiteralPath $path -PathType Leaf) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $audit.source.sha256) { $errors.Add("Missing/changed metadata-only JAR: $($audit.jarPath)") }
      else {
        $zip = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $path).Path)
        try { if (@($zip.Entries | Where-Object { $_.FullName -notlike 'META-INF/*' -and $_.FullName -ne 'META-INF/' }).Count) { $errors.Add("Metadata-only JAR contains non-metadata files: $($audit.jarPath)") } }
        finally { $zip.Dispose() }
      }
    } elseif ($audit.source.kind -eq 'pinned-upstream-archive') {
      $source = @($sourceRecord.sources | Where-Object { $_.component.StartsWith($audit.source.component) }) | Select-Object -First 1
      if (-not $source -or -not (Test-Path -LiteralPath (Join-Path 'sidecars-cache/source-bundle' $source.file) -PathType Leaf) -or (Get-FileHash -LiteralPath (Join-Path 'sidecars-cache/source-bundle' $source.file) -Algorithm SHA256).Hash -ne $source.sha256) { $errors.Add("Missing/changed upstream source archive: $($audit.jarPath)") }
    } else { $errors.Add("No corresponding source record: $($audit.jarPath)") }
  }
  if (-not $sourceRecord) { $errors.Add('Verified source-bundle-record.json is missing') }
  if ($errors.Count) { $errors | ForEach-Object { Write-Error $_ -ErrorAction Continue }; throw "Release candidate license gate failed with $($errors.Count) unresolved items" }
  Write-Output 'Windows release candidate license inventory passed'
} finally { Pop-Location }
