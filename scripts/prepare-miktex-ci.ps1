param(
  [string]$CacheRoot = 'sidecars-cache/ci-miktex',
  [switch]$SkipPerlDownload
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$allowed = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$root = [IO.Path]::GetFullPath((Join-Path $repo $CacheRoot))
if (-not $root.StartsWith($allowed + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
  throw "CI MiKTeX cache must be inside $allowed"
}
New-Item -ItemType Directory -Path $root -Force | Out-Null

function Get-PinnedFile([string]$Url, [string]$Path, [string]$Sha256) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    $temporary = "$Path.download"
    Invoke-WebRequest -Uri $Url -OutFile $temporary
    $downloadHash = (Get-FileHash -LiteralPath $temporary -Algorithm SHA256).Hash
    if ($downloadHash -ne $Sha256) {
      Remove-Item -LiteralPath $temporary -Force
      throw "Downloaded archive checksum mismatch: $Url (expected $Sha256, got $downloadHash)"
    }
    Move-Item -LiteralPath $temporary -Destination $Path
  }
  if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Sha256) {
    throw "Cached archive checksum mismatch: $Path"
  }
}

function Expand-ContainedZip([string]$Archive, [string]$Destination) {
  Add-Type -AssemblyName System.IO.Compression
  $zip = [IO.Compression.ZipFile]::OpenRead($Archive)
  try {
    foreach ($entry in $zip.Entries) {
      $entryPath = [IO.Path]::GetFullPath((Join-Path $Destination $entry.FullName))
      if (-not $entryPath.StartsWith($Destination + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Archive entry escapes staging directory: $($entry.FullName)"
      }
    }
  } finally { $zip.Dispose() }
  [IO.Compression.ZipFile]::ExtractToDirectory($Archive, $Destination, $true)
}

$setupZip = Join-Path $root 'miktexsetup-5.5.0+1763023-x64.zip'
Get-PinnedFile 'https://miktex.org/download/ctan/systems/win32/miktex/setup/windows-x64/miktexsetup-5.5.0+1763023-x64.zip' $setupZip '0571E90F6D94353089B4F189FD82A532F9FE559A388C7E7F1102B14B3C1AE27D'
$setupDir = Join-Path $root 'setup'
New-Item -ItemType Directory -Path $setupDir -Force | Out-Null
$setup = Join-Path $setupDir 'miktexsetup_standalone.exe'
if (-not (Test-Path -LiteralPath $setup)) { Expand-ContainedZip $setupZip $setupDir }
if ((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash -ne 'E47440F724D9BCB09C6B3872EDFED783B0D876AAFBA0D59EC322DFD0CE6EA408') { throw 'MiKTeX setup executable checksum mismatch.' }

if (-not $SkipPerlDownload) {
  $perlZip = Join-Path $root 'strawberry-perl-5.40.4.1-64bit-portable.zip'
  Get-PinnedFile 'https://github.com/StrawberryPerl/Perl-Dist-Strawberry/releases/download/SP_54041_64bit/strawberry-perl-5.40.4.1-64bit-portable.zip' $perlZip 'AA9052AC082C8A8A0F952823B3F4F0BF9C1D0F84BBE0B3DFE0AA94291D6B1045'
  $perlRoot = Join-Path $root 'perl-portable'
  if (-not (Test-Path -LiteralPath (Join-Path $perlRoot 'perl/bin/perl.exe'))) {
    New-Item -ItemType Directory -Path $perlRoot -Force | Out-Null
    Expand-ContainedZip $perlZip $perlRoot
  }
  $env:PATH = "$(Join-Path $perlRoot 'perl/site/bin');$(Join-Path $perlRoot 'perl/bin');$(Join-Path $perlRoot 'c/bin');$env:PATH"
}

$repository = Join-Path $root 'repository'
$portable = Join-Path $root 'portable'
$bin = Join-Path $portable 'texmfs/install/miktex/bin/x64'
New-Item -ItemType Directory -Path $repository -Force | Out-Null
if (-not (Test-Path -LiteralPath (Join-Path $bin 'miktex.exe'))) {
  & $setup --verbose "--local-package-repository=$repository" --package-set=basic download
  if ($LASTEXITCODE -ne 0) { throw "MiKTeX basic repository download failed: $LASTEXITCODE" }
  & $setup --verbose "--local-package-repository=$repository" "--portable=$portable" --use-registry=no --modify-path=no --package-set=basic install
  if ($LASTEXITCODE -ne 0) { throw "Portable MiKTeX installation failed: $LASTEXITCODE" }
}
if (-not (Test-Path -LiteralPath (Join-Path $bin 'miktex.exe'))) { throw "Portable MiKTeX executable missing: $bin" }
$miktex = Join-Path $bin 'miktex.exe'
$fixturePackages = @('latexmk','make4ht','latexindent','biber-windows-x64','makeindex','glossaries','nomencl','xetex','biblatex','koma-script','lipsum','luaxml','tex4ht','infwarerr')
$installed = @{}
& $miktex packages list --template '{id} {isInstalled}' | ForEach-Object {
  $fields = $_ -split ' ', 2
  if ($fields.Count -eq 2) { $installed[$fields[0]] = $fields[1] }
}
if ($LASTEXITCODE -ne 0) { throw 'MiKTeX package inventory failed.' }
foreach ($package in $fixturePackages) {
  if (-not $installed.ContainsKey($package)) { throw "MiKTeX repository lacks required fixture package: $package" }
  if ($installed[$package] -eq 'true') { continue }
  & $miktex packages install $package
  if ($LASTEXITCODE -ne 0) { throw "MiKTeX fixture package failed: $package ($LASTEXITCODE)" }
}
foreach ($name in @('pdflatex','xelatex','lualatex','latexmk','make4ht','synctex','latexindent','biber','makeindex','makeglossaries')) {
  if (-not (Test-Path -LiteralPath (Join-Path $bin "$name.exe")) -and -not (Test-Path -LiteralPath (Join-Path $bin "$name.bat"))) {
    throw "Required portable MiKTeX tool missing: $name"
  }
}
$initexmf = Join-Path $bin 'initexmf.exe'
& $initexmf '--set-config-value=[MPM]AutoInstall=1'
if ($LASTEXITCODE -ne 0) { throw 'Could not enable automatic package installation for isolated MiKTeX format preparation.' }
try {
  foreach ($format in @(@('pdflatex','pdftex'), @('xelatex','xetex'), @('lualatex','luahbtex'))) {
    & $miktex formats build $format[0] --engine $format[1]
    if ($LASTEXITCODE -ne 0) { throw "Isolated MiKTeX format preparation failed: $($format[0])" }
  }
  $preflight = Join-Path $root 'preflight'
  New-Item -ItemType Directory -Path $preflight -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $preflight 'biblatex.tex'), '\documentclass{article}\usepackage[backend=biber]{biblatex}\begin{document}Fixture\end{document}', [Text.Encoding]::UTF8)
  [IO.File]::WriteAllText((Join-Path $preflight 'assistants.tex'), '\documentclass{article}\usepackage{glossaries}\usepackage{nomencl}\usepackage{makeidx}\begin{document}Fixture\end{document}', [Text.Encoding]::UTF8)
  Push-Location $preflight
  try {
    foreach ($fixture in @('biblatex','assistants')) {
      & (Join-Path $bin 'pdflatex.exe') --enable-installer -no-shell-escape -interaction=nonstopmode -halt-on-error "$fixture.tex" | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Isolated MiKTeX dependency preflight failed: $fixture" }
    }
  } finally { Pop-Location }
} finally {
  & $initexmf '--set-config-value=[MPM]AutoInstall=0'
  if ($LASTEXITCODE -ne 0) { throw 'Could not disable automatic package installation in isolated MiKTeX.' }
}
Write-Output "Portable MiKTeX prepared: $bin"
Write-Output "For this PowerShell session, prepend $(Join-Path $root 'perl-portable/perl/bin') to PATH before run-service-integration.ps1."
