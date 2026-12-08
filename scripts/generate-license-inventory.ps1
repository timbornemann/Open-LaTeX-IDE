param([string]$Output = 'third-party/inventory.generated.json')
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location $repo
try {
  $pnpm = & pnpm licenses list --prod --json | ConvertFrom-Json -AsHashtable
  if ($LASTEXITCODE -ne 0) { throw 'pnpm license inventory failed' }
  $noticeRoot = Join-Path $repo 'third-party/notices/npm'
  New-Item -ItemType Directory -Path $noticeRoot -Force | Out-Null
  $javascript = foreach ($group in $pnpm.GetEnumerator()) {
    foreach ($item in $group.Value) {
      foreach ($version in $item.versions) {
        $safe = ($item.name + '@' + $version) -replace '[^A-Za-z0-9._-]', '-'
        $destination = Join-Path $noticeRoot $safe
        New-Item -ItemType Directory -Path $destination -Force | Out-Null
        $notices = @()
        $package = $item.paths | Select-Object -First 1
        foreach ($file in Get-ChildItem -LiteralPath $package -File | Where-Object Name -Match '^(LICENSE|LICENCE|COPYING|NOTICE)(\.|$)') {
          Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $destination $file.Name) -Force
          $notices += ('third-party/notices/npm/' + $safe + '/' + $file.Name)
        }
        if ($item.name -like '@napi-rs/canvas-*' -and $notices.Count -eq 0) {
          $parent = Join-Path $repo "node_modules/.pnpm/@napi-rs+canvas@$version/node_modules/@napi-rs/canvas/LICENSE"
          if (-not (Test-Path -LiteralPath $parent -PathType Leaf)) { throw 'Canvas platform binary has no package notice and parent license is unavailable' }
          Copy-Item -LiteralPath $parent -Destination (Join-Path $destination 'LICENSE.from-parent-package') -Force
          $notices += ('third-party/notices/npm/' + $safe + '/LICENSE.from-parent-package')
        }
        [ordered]@{ name = $item.name; version = $version; license = $item.license; homepage = $item.homepage; notices = $notices }
      }
    }
  }
  $rust = foreach ($manifest in @('src-tauri/Cargo.toml', 'crates/latex-services/Cargo.toml')) {
    $metadata = & cargo metadata --manifest-path $manifest --format-version 1 --locked | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw "Cargo license inventory failed: $manifest" }
    foreach ($package in $metadata.packages) {
      if ($package.source -like 'registry+*') {
        $safe = ($package.name + '@' + $package.version) -replace '[^A-Za-z0-9._-]', '-'
        $destination = Join-Path $repo ('third-party/notices/cargo/' + $safe)
        New-Item -ItemType Directory -Path $destination -Force | Out-Null
        $crateRoot = Split-Path -Parent $package.manifest_path
        $files = @(Get-ChildItem -LiteralPath $crateRoot -File | Where-Object Name -Match '^(LICENSE|LICENCE|COPYING|NOTICE|UNLICENSE)(\.|-|$)')
        if ($package.license_file) {
          $extra = Join-Path $crateRoot $package.license_file
          if (Test-Path -LiteralPath $extra -PathType Leaf) { $files += Get-Item -LiteralPath $extra }
        }
        $notices = @()
        foreach ($file in ($files | Sort-Object FullName -Unique)) {
          Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $destination $file.Name) -Force
          $notices += ('third-party/notices/cargo/' + $safe + '/' + $file.Name)
        }
        foreach ($file in Get-ChildItem -LiteralPath $destination -File | Where-Object Name -Like 'UPSTREAM-*') {
          $notices += ('third-party/notices/cargo/' + $safe + '/' + $file.Name)
        }
        [ordered]@{ name = $package.name; version = $package.version; license = $package.license; source = $package.source; notices = $notices }
      }
    }
  }
  $rust = @($rust | Group-Object -Property { "$($_['name'])@$($_['version'])" } | ForEach-Object { $_.Group[0] })
  $javascript = @($javascript | Group-Object -Property { "$($_['name'])@$($_['version'])" } | ForEach-Object { $_.Group[0] })
  $manifest = Get-Content -LiteralPath 'third-party/sidecars.json' -Raw | ConvertFrom-Json
  $sourceBundle = Get-Content -LiteralPath 'third-party/source-bundle.json' -Raw | ConvertFrom-Json
  $texlab = $manifest.texlab
  $texlabSource = $sourceBundle.sources | Where-Object file -eq $texlab.sourceArchive
  $texlabPatch = 'third-party/' + $texlab.patch
  $texlabPatchHash = (Get-FileHash -LiteralPath $texlabPatch -Algorithm SHA256).Hash
  $sidecars = @(foreach ($platform in @('windowsX64', 'linuxX64')) {
    [ordered]@{
      name = $texlab.name
      version = $texlab.version
      platform = $platform
      license = $texlab.license
      source = $texlab.source
      sourceArchive = $texlab.sourceArchive
      archiveSha256 = $texlabSource.sha256
      patch = $texlabPatch
      patchSha256 = $texlabPatchHash
    }
    foreach ($item in $manifest.$platform) {
      [ordered]@{ name = $item.name; version = $item.version; platform = $platform; license = $item.license; source = $item.source; archiveSha256 = $item.sha256 }
    }
  })
  $record = [ordered]@{ generatedFrom = @('pnpm-lock.yaml', 'src-tauri/Cargo.lock', 'crates/latex-services/Cargo.lock', 'third-party/sidecars.json', 'third-party/source-bundle.json'); javascript = $javascript; rust = $rust; sidecars = $sidecars }
  $record | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $Output -Encoding utf8
  Write-Output "Recorded $($javascript.Count) JS packages, $($rust.Count) Rust crates, $($sidecars.Count) sidecars in $Output"
} finally { Pop-Location }
