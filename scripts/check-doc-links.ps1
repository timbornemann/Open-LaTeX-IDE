$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
  $files = @(git -c core.quotePath=false ls-files --cached --others --exclude-standard -- '*.md')
  if ($LASTEXITCODE -ne 0) { throw 'Could not enumerate Markdown files' }
  $errors = New-Object 'System.Collections.Generic.List[string]'
  foreach ($file in $files) {
    $content = Get-Content -LiteralPath $file -Raw -Encoding utf8
    $links = [regex]::Matches($content, '!?(?:\[[^\]]*\]\((?<target><[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\)|^\s*\[[^\]]+\]:\s*(?<target><[^>]+>|\S+))', [Text.RegularExpressions.RegexOptions]::Multiline)
    foreach ($match in $links) {
      $target = $match.Groups['target'].Value.Trim('<', '>')
      if ($target -match '^(https?:|mailto:|data:|app:|codex:|file:|//)') { continue }
      $parts = $target.Split('#', 2)
      $relative = [Uri]::UnescapeDataString($parts[0])
      $path = if ($relative) { [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent (Join-Path $repo $file)) $relative)) } else { [IO.Path]::GetFullPath((Join-Path $repo $file)) }
      if (-not (Test-Path -LiteralPath $path)) { $errors.Add("${file}: missing $target"); continue }
      if ($parts.Count -lt 2 -or -not $parts[1] -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
      $anchor = [Uri]::UnescapeDataString($parts[1]).ToLowerInvariant()
      $slugs = @{}
      foreach ($line in Get-Content -LiteralPath $path -Encoding utf8) {
        if ($line -notmatch '^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$') { continue }
        $slug = $Matches[1].ToLowerInvariant() -replace '[^\p{L}\p{N}\s_-]', '' -replace '\s+', '-'
        $count = if ($slugs.ContainsKey($slug)) { $slugs[$slug] + 1 } else { 0 }
        $slugs[$slug] = $count
        if ($count -gt 0) { $slugs["$slug-$count"] = 0 }
      }
      if (-not $slugs.ContainsKey($anchor)) { $errors.Add("${file}: missing anchor $target") }
    }
  }
  if ($errors.Count) { $errors | ForEach-Object { Write-Error $_ }; exit 1 }
  Write-Output "Checked local links in $($files.Count) Markdown files"
} finally { Pop-Location }
