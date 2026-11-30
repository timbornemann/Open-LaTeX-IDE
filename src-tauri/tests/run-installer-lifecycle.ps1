param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [switch]$CheckSingleInstance,
    [switch]$SkipApplicationLaunch
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$allowedInstallerRoot = [IO.Path]::GetFullPath((Join-Path $repo 'src-tauri/target')) + [IO.Path]::DirectorySeparatorChar
if (-not $installerPath.StartsWith($allowedInstallerRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The disposable installer must be built under this workspace target directory.'
}
if ((Split-Path -Leaf $installerPath) -notlike '*Installer QA*setup.exe') {
    throw 'This lifecycle check accepts only the disposable Installer QA package.'
}
$root = Join-Path $repo 'src-tauri/target/installer-lifecycle'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$run = Join-Path $root ([guid]::NewGuid().ToString('N'))
$install = Join-Path $run 'install'
$fixture = Join-Path $run 'fixture'
New-Item -ItemType Directory -Path $fixture -Force | Out-Null
Set-Content -LiteralPath (Join-Path $fixture 'main.tex') -Value '\documentclass{article}' -Encoding utf8

function QaRegistration {
    @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
        Get-ItemProperty | Where-Object { $_.DisplayName -eq 'Open LaTeX IDE Installer QA' })
}
if ((QaRegistration).Count -ne 0) { throw 'A disposable Installer QA registration already exists; refusing to alter it.' }

$process = Start-Process -FilePath $installerPath -ArgumentList @('/S', "/D=$install") -WindowStyle Hidden -PassThru
if (-not $process.WaitForExit(120000)) { throw 'NSIS install timed out.' }
if ($process.ExitCode -ne 0) { throw "NSIS install failed: $($process.ExitCode)" }
$exe = Join-Path $install 'open-latex-ide.exe'
$uninstaller = Join-Path $install 'uninstall.exe'
foreach ($required in @($exe, $uninstaller, (Join-Path $install 'sidecars/texlab.exe'), (Join-Path $install 'licenses/NOTICE'))) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Installed resource missing: $required" }
}
$manifest = Get-Content -LiteralPath (Join-Path $repo 'third-party/ltex-curated-runtime.json') -Raw -Encoding utf8 | ConvertFrom-Json
if (@($manifest.files).Count -ne 481 -or @($manifest.excluded).Count -ne 2) { throw 'Unexpected curated LTeX manifest shape.' }
$ltexRoot = [IO.Path]::GetFullPath((Join-Path $install 'sidecars/ltex'))
if (-not (Test-Path -LiteralPath $ltexRoot -PathType Container)) { throw 'Installed curated LTeX runtime missing.' }
$ltexPrefix = $ltexRoot.TrimEnd('\') + '\'
$seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($entry in $manifest.files) {
    $relative = [string]$entry.path
    if (-not $relative -or [IO.Path]::IsPathRooted($relative) -or $relative -match '[\\:]' -or @($relative.Split('/') | Where-Object { $_ -in @('', '.', '..') }).Count) {
        throw "Unsafe curated LTeX manifest path: $relative"
    }
    if (-not $seen.Add($relative)) { throw "Duplicate curated LTeX manifest path: $relative" }
    $file = [IO.Path]::GetFullPath((Join-Path $ltexRoot $relative))
    if (-not $file.StartsWith($ltexPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw "Installed LTeX file escaped runtime: $file" }
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Installed LTeX file missing: $relative" }
    $item = Get-Item -LiteralPath $file
    if ($item.Length -ne $entry.bytes -or (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $entry.sha256) { throw "Installed LTeX file changed: $relative" }
}
foreach ($file in Get-ChildItem -LiteralPath $ltexRoot -Recurse -File) {
    $relative = [IO.Path]::GetRelativePath($ltexRoot, $file.FullName).Replace('\', '/')
    if (-not $seen.Contains($relative)) { throw "Unexpected installed LTeX file: $relative" }
}
foreach ($entry in $manifest.excluded) {
    if (Test-Path -LiteralPath (Join-Path $ltexRoot $entry.path)) { throw "Excluded LTeX JAR was installed: $($entry.path)" }
}
if ((QaRegistration).Count -ne 1) { throw 'Expected one per-user Installer QA uninstall registration.' }

# An update from an older process can reach setup with a Java runtime file locked.
# Change only this disposable executable to detect any writes before the abort.
$javaDll = @($manifest.files | Where-Object path -Match '^jdk-[^/]+/bin/java\.dll$')
if ($javaDll.Count -ne 1) { throw 'Expected one bundled Java DLL to test the update guard.' }
$lockedPath = Join-Path $ltexRoot $javaDll[0].path
$executableHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
Set-Content -LiteralPath $exe -Value 'Installer QA update must stop before replacing this executable.' -Encoding utf8
$sentinelHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
$lock = [IO.File]::Open($lockedPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    $blockedUpdate = Start-Process -FilePath $installerPath -ArgumentList @('/S', '/UPDATE', "/D=$install") -WindowStyle Hidden -PassThru
    if (-not $blockedUpdate.WaitForExit(30000)) { throw 'The locked update did not stop in time.' }
    if ($blockedUpdate.ExitCode -ne 2 -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $sentinelHash) {
        throw 'The locked update did not abort before replacing the old executable.'
    }
} finally {
    $lock.Dispose()
}
$retryUpdate = Start-Process -FilePath $installerPath -ArgumentList @('/S', '/UPDATE', "/D=$install") -WindowStyle Hidden -PassThru
if (-not $retryUpdate.WaitForExit(120000)) { throw 'NSIS update retry timed out.' }
if ($retryUpdate.ExitCode -ne 0 -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $executableHash) {
    throw 'The update did not complete after releasing the Java DLL.'
}
if ((Get-FileHash -LiteralPath $lockedPath -Algorithm SHA256).Hash -ne $javaDll[0].sha256) {
    throw 'The Java DLL does not match the pinned runtime after the update.'
}

if (-not $SkipApplicationLaunch) {
    $app = Start-Process -FilePath $exe -ArgumentList @('--open', $fixture) -WindowStyle Hidden -PassThru
    Start-Sleep -Seconds 4
    $live = Get-Process -Id $app.Id -ErrorAction SilentlyContinue
    if (-not $live -or -not $live.Responding) { throw 'Installed application did not respond.' }
    if ($CheckSingleInstance) {
        $duplicate = Start-Process -FilePath $exe -ArgumentList @('--open', $fixture) -WindowStyle Hidden -PassThru
        if (-not $duplicate.WaitForExit(15000)) { throw 'Duplicate launch did not yield to the first process.' }
        if ($duplicate.ExitCode -ne 0) { throw "Duplicate launch failed: $($duplicate.ExitCode)" }
        if (-not (Get-Process -Id $app.Id -ErrorAction SilentlyContinue)) { throw 'Duplicate launch closed the owning process.' }
    }
    if (-not $live.CloseMainWindow()) { throw 'Installed application did not accept a normal close request.' }
    if (-not $app.WaitForExit(30000)) { throw 'Installed application did not close cleanly.' }
}

$remove = Start-Process -FilePath $uninstaller -ArgumentList '/S' -WindowStyle Hidden -PassThru
if (-not $remove.WaitForExit(120000)) { throw 'NSIS uninstaller timed out.' }
if ($remove.ExitCode -ne 0) { throw "NSIS uninstaller failed: $($remove.ExitCode)" }
$deadline = [DateTime]::UtcNow.AddSeconds(30)
while ([DateTime]::UtcNow -lt $deadline -and ((Test-Path -LiteralPath $exe) -or (QaRegistration).Count -ne 0)) {
    Start-Sleep -Milliseconds 500
}
if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $uninstaller) -or (QaRegistration).Count -ne 0) {
    throw 'Uninstall left the executable, uninstaller, or per-user registration.'
}
if ((Test-Path -LiteralPath $install) -and @(Get-ChildItem -LiteralPath $install -Recurse -File).Count -ne 0) {
    throw 'Uninstall left bundled application files.'
}
[pscustomobject]@{
    InstallerSha256 = (Get-FileHash -LiteralPath $installerPath -Algorithm SHA256).Hash
    RunDirectory = $run
    InstalledExecutableResponded = -not $SkipApplicationLaunch
    DuplicateLaunchReusedFirstProcess = (-not $SkipApplicationLaunch -and $CheckSingleInstance)
    CuratedLtexFilesVerified = 481
    LockedUpdateAbortedBeforeOverwrite = $true
    UpdateRetriedAfterUnlock = $true
    UninstallRemovedExecutableAndRegistration = $true
} | ConvertTo-Json -Depth 3
