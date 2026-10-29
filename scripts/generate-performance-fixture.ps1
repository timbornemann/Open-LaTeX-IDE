param(
  [string]$OutputRoot = 'sidecars-cache/performance-fixture',
  [int]$FileCount = 5000,
  [int]$BibliographyCount = 10000,
  [int]$PageCount = 1000,
  [string]$PdfLatex = ''
)
$ErrorActionPreference = 'Stop'
if ($FileCount -lt 1 -or $BibliographyCount -lt 1 -or $PageCount -lt 1) { throw 'All counts must be positive.' }
$repo = Split-Path -Parent $PSScriptRoot
$cache = [IO.Path]::GetFullPath((Join-Path $repo 'sidecars-cache'))
$output = [IO.Path]::GetFullPath((Join-Path $repo $OutputRoot))
if (-not $output.StartsWith($cache.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Output must stay under ignored sidecars-cache.' }
New-Item -ItemType Directory -Path $output -Force | Out-Null
$chapters = Join-Path $output 'chapters'
New-Item -ItemType Directory -Path $chapters -Force | Out-Null
for ($i = 1; $i -le $FileCount; $i++) {
  $name = 'chapter-{0:D5}.tex' -f $i
  [IO.File]::WriteAllText((Join-Path $chapters $name), ("\section{{Section $i}}`nGenerated deterministic text for file $i.`n"), [Text.UTF8Encoding]::new($false))
}
$bib = [IO.StreamWriter]::new((Join-Path $output 'references.bib'), $false, [Text.UTF8Encoding]::new($false))
try {
  for ($i = 1; $i -le $BibliographyCount; $i++) { $bib.WriteLine("@book{entry$i,author={Example, Alex},title={Reference $i},year={2020},publisher={Fixture Press}}") }
} finally { $bib.Dispose() }
$main = [IO.StreamWriter]::new((Join-Path $output 'main.tex'), $false, [Text.UTF8Encoding]::new($false))
try {
  $main.WriteLine('\documentclass{book}')
  $main.WriteLine('\begin{document}')
  for ($i = 1; $i -le $FileCount; $i++) { $main.WriteLine('\input{chapters/chapter-' + ('{0:D5}' -f $i) + '}') }
  $main.WriteLine('\nocite{*}')
  $main.WriteLine('\bibliographystyle{plain}')
  $main.WriteLine('\bibliography{references}')
  $main.WriteLine('\end{document}')
} finally { $main.Dispose() }
$tex = [IO.StreamWriter]::new((Join-Path $output 'pages.tex'), $false, [Text.UTF8Encoding]::new($false))
try {
  $tex.WriteLine('\documentclass{article}')
  $tex.WriteLine('\begin{document}')
  for ($i = 1; $i -le $PageCount; $i++) { $tex.WriteLine("Page $i."); if ($i -lt $PageCount) { $tex.WriteLine('\newpage') } }
  $tex.WriteLine('\end{document}')
} finally { $tex.Dispose() }
if ($PdfLatex) {
  $pdf = [IO.Path]::GetFullPath($PdfLatex)
  if (-not (Test-Path -LiteralPath $pdf -PathType Leaf)) { throw "pdflatex executable missing: $pdf" }
  $env:PATH = ([IO.Path]::GetDirectoryName($pdf)) + [IO.Path]::PathSeparator + $env:PATH
  $pdfOutput = & $pdf -interaction=nonstopmode -halt-on-error -no-shell-escape "-output-directory=$output" (Join-Path $output 'pages.tex') 2>&1
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $output 'pages.pdf'))) { throw "PDF fixture compilation failed: $pdfOutput" }
}
Write-Output "Generated connected book with $FileCount files and $BibliographyCount BibTeX entries, plus $PageCount page viewer source in $output"
