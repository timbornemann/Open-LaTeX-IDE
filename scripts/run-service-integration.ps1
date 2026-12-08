param(
  [Parameter(Mandatory = $true)][string]$TexBin,
  [switch]$PrepareSidecars,
  [switch]$InstallTinyTexPackages,
  [switch]$IncludeMiktexPackagePolicy
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or newer is required.' }
$repo = Split-Path -Parent $PSScriptRoot
$bin = (Resolve-Path -LiteralPath $TexBin -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath $bin -PathType Container)) { throw "TeX binary directory missing: $bin" }
$program = { param($name) foreach ($extension in @('.exe', '.bat', '.cmd')) { $path = Join-Path $bin ($name + $extension); if (Test-Path -LiteralPath $path -PathType Leaf) { return $path } }; throw "Required TeX executable missing: $name in $bin" }
if ($PrepareSidecars) {
  & (Join-Path $PSScriptRoot 'prepare-sidecars.ps1')
  & (Join-Path $PSScriptRoot 'prepare-ltex-curated-runtime.ps1')
} else {
  & (Join-Path $PSScriptRoot 'prepare-ltex-curated-runtime.ps1') -VerifyOnly
}
$sidecars = Join-Path $repo 'sidecars-cache/prepared'
$texlab = Join-Path $sidecars 'TexLab/texlab.exe'
$ltex = Join-Path $repo 'sidecars-cache/curated/LTeX--LS/ltex-ls-plus-18.7.0/bin/ltex-ls-plus.bat'
if (-not (Test-Path -LiteralPath $texlab -PathType Leaf)) { throw 'Pinned TexLab sidecar missing; run scripts/prepare-sidecars.ps1 first.' }
if (-not (Test-Path -LiteralPath $ltex -PathType Leaf)) { throw 'Curated LTeX+ sidecar missing; run scripts/prepare-ltex-curated-runtime.ps1 first.' }
if ($InstallTinyTexPackages) {
  if (Test-Path -LiteralPath (Join-Path $bin 'miktex.exe')) { throw 'Package preparation flag is for disposable TinyTeX only.' }
  $cacheRoot = (Resolve-Path -LiteralPath (Join-Path $repo 'sidecars-cache') -ErrorAction Stop).Path.TrimEnd('\')
  $inFixtureCache = $bin.StartsWith(($cacheRoot + '\'), [StringComparison]::OrdinalIgnoreCase)
  $hostedWindowsCheckout = $env:GITHUB_ACTIONS -eq 'true' -and $env:RUNNER_ENVIRONMENT -eq 'github-hosted' -and $env:RUNNER_OS -eq 'Windows' -and -not [string]::IsNullOrWhiteSpace($env:GITHUB_WORKSPACE) -and [IO.Path]::GetFullPath($env:GITHUB_WORKSPACE).TrimEnd('\') -eq [IO.Path]::GetFullPath($repo).TrimEnd('\')
  if (-not ($inFixtureCache -or $hostedWindowsCheckout)) { throw 'Package preparation is allowed only in the ignored sidecars-cache fixture or a GitHub-hosted Windows CI checkout.' }
  $tlmgr = & $program 'tlmgr'
  & $tlmgr install latexmk make4ht synctex latexindent biber glossaries nomencl biblatex koma-script lipsum makeindex luaxml babel-german dvipng
  if ($LASTEXITCODE -ne 0) { throw "TinyTeX package preparation failed: $LASTEXITCODE" }
}
foreach ($name in @('pdflatex', 'xelatex', 'lualatex', 'latexmk', 'make4ht', 'synctex', 'latexindent', 'biber', 'makeindex', 'makeglossaries')) { $null = & $program $name }
$isMiktex = Test-Path -LiteralPath (Join-Path $bin 'miktex.exe') -PathType Leaf
if (-not $isMiktex) { $null = & $program 'dvipng' }
$env:OPEN_LATEX_REQUIRE_INTEGRATION = '1'
$env:OPEN_LATEX_TEST_TEX_BIN = $bin
$env:OPEN_LATEX_TEST_TEXLAB = $texlab
$env:OPEN_LATEX_TEST_LTEX_BIN = $ltex
Push-Location $repo
try {
  foreach ($test in @('required_external_tool_matrix', 'required_lsp_session_workflow', 'pinned_texlab_accepts_macro_labels_and_reports_an_unclosed_label', 'pinned_ltex_spells_prose_without_flagging_latex3_code')) {
    & cargo test --manifest-path crates/latex-services/Cargo.toml --locked --test service_tests $test -- --nocapture --test-threads=1
    if ($LASTEXITCODE -ne 0) { throw "Required service integration failed: $test" }
  }
  if (-not $isMiktex) {
    $env:OPEN_LATEX_REQUIRE_HTML_MATH_ASSETS = '1'
    & cargo test --manifest-path crates/latex-services/Cargo.toml --locked --test service_tests required_make4ht_math_assets_with_selected_helper -- --nocapture --test-threads=1
    if ($LASTEXITCODE -ne 0) { throw 'Required HTML math asset integration failed.' }
    Remove-Item Env:OPEN_LATEX_REQUIRE_HTML_MATH_ASSETS -ErrorAction SilentlyContinue
  }
  if ($IncludeMiktexPackagePolicy) {
    if (-not (Test-Path -LiteralPath (Join-Path $bin 'miktex.exe'))) { throw 'MiKTeX package policy requires an isolated MiKTeX binary directory.' }
    & cargo test --manifest-path crates/latex-services/Cargo.toml --locked --test service_tests required_miktex_package_policy -- --nocapture --test-threads=1
    if ($LASTEXITCODE -ne 0) { throw 'Required MiKTeX package policy failed.' }
  }
} finally { Pop-Location }
Write-Output "Required TeX and LSP integration passed with $bin"
