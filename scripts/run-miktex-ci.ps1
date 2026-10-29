$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
& (Join-Path $PSScriptRoot 'prepare-miktex-ci.ps1')
$cache = Join-Path $repo 'sidecars-cache/ci-miktex'
$perl = Join-Path $cache 'perl-portable'
$env:PATH = "$(Join-Path $perl 'perl/site/bin');$(Join-Path $perl 'perl/bin');$(Join-Path $perl 'c/bin');$env:PATH"
& (Join-Path $PSScriptRoot 'run-service-integration.ps1') -TexBin (Join-Path $cache 'portable/texmfs/install/miktex/bin/x64') -PrepareSidecars -IncludeMiktexPackagePolicy
if ($LASTEXITCODE -ne 0) { throw "MiKTeX CI integration failed: $LASTEXITCODE" }
