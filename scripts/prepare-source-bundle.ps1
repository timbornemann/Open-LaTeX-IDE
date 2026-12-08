param([string]$OutputRoot = 'sidecars-cache/source-bundle')
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$output = [IO.Path]::GetFullPath((Join-Path $repo $OutputRoot))
if (-not $output.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Source bundle must stay under ignored sidecars-cache.' }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/source-bundle.json') -Raw | ConvertFrom-Json
$texlabSpec = (Get-Content -LiteralPath (Join-Path $repo 'third-party/sidecars.json') -Raw | ConvertFrom-Json).texlab
foreach ($item in $manifest.sources) {
  $path = Join-Path $output $item.file
  if (-not (Test-Path -LiteralPath $path)) { Invoke-WebRequest -Uri $item.url -OutFile $path }
  $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  if ($actual -ne $item.sha256) { throw "Source hash mismatch for $($item.component): $actual" }
}
$stage = Join-Path $cache ('source-stage-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
tar -xzf (Join-Path $output $texlabSpec.sourceArchive) -C $stage
if ($LASTEXITCODE -ne 0) { throw 'TexLab source extraction failed' }
$texlab = Join-Path $stage "texlab-$($texlabSpec.version)"
$vendorArchive = "texlab-v$($texlabSpec.version)-cargo-vendor.tar.gz"
$patch = Join-Path (Join-Path $repo 'third-party') $texlabSpec.patch
$patchName = Split-Path -Leaf $patch
Copy-Item -LiteralPath $patch -Destination (Join-Path $output $patchName)
if (-not (Test-Path -LiteralPath (Join-Path $texlab 'Cargo.lock'))) { throw 'TexLab Cargo.lock missing' }
Push-Location $texlab
try {
  git init --quiet
  if ($LASTEXITCODE -ne 0) { throw 'TexLab source staging initialization failed' }
  git apply $patch
  if ($LASTEXITCODE -ne 0) { throw 'TexLab source patch could not be applied' }
  cargo vendor --locked vendor 2>$null | Set-Content -LiteralPath '.cargo-vendor-config.toml' -Encoding utf8
  if ($LASTEXITCODE -ne 0) { throw 'TexLab Cargo vendor failed' }
  tar -czf (Join-Path $output $vendorArchive) vendor .cargo-vendor-config.toml
  if ($LASTEXITCODE -ne 0) { throw 'TexLab vendored source archive failed' }
} finally { Pop-Location }
$record = [ordered]@{
  sources = $manifest.sources
  texlabPatch = [ordered]@{ file = $patchName; sha256 = (Get-FileHash -LiteralPath $patch -Algorithm SHA256).Hash }
  texlabCargoVendor = [ordered]@{
    file = $vendorArchive
    sha256 = (Get-FileHash -LiteralPath (Join-Path $output $vendorArchive) -Algorithm SHA256).Hash
    generatedFrom = "Patched TexLab v$($texlabSpec.version) Cargo.lock via cargo vendor --locked"
  }
}
$record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $output 'source-bundle-record.json') -Encoding utf8
Write-Output "Prepared verified source bundle at $output"
