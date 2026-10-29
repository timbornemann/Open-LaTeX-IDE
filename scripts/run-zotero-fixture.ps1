param([int]$Port = 23119)
$ErrorActionPreference = 'Stop'
if ($Port -lt 1 -or $Port -gt 65535) { throw 'Invalid port' }
$address = [Net.IPAddress]::Parse('127.0.0.1')
$listener = [Net.Sockets.TcpListener]::new($address, $Port)
$listener.Server.ExclusiveAddressUse = $true
try {
  # Start fails when Zotero or another fixture already owns this exact listener.
  $listener.Start(8)
} catch {
  $listener.Stop()
  throw "Refusing to replace an existing listener on 127.0.0.1:$Port. $($_.Exception.Message)"
}
Write-Output "Disposable Zotero fixture listening at 127.0.0.1:$Port. Stop with Ctrl+C."
$entries = @(
  [ordered]@{ key = 'ABCD1234'; data = [ordered]@{ title = 'Über die Ästhetik der Mathematik'; creators = @(@{ firstName = 'Anna'; lastName = 'Müller' }); date = '2024'; itemType = 'journalArticle' } },
  [ordered]@{ key = 'EFGH5678'; data = [ordered]@{ title = 'Quantum Notes'; creators = @(@{ firstName = 'Sam'; lastName = 'Ng' }); date = '2025'; itemType = 'book' } }
)
try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $client.ReceiveTimeout = 5000
      $client.SendTimeout = 5000
      $stream = $client.GetStream()
      $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::ASCII, $false, 1024, $true)
      $requestLine = $reader.ReadLine()
      if (-not $requestLine -or $requestLine.Length -gt 2048) { continue }
      $parts = $requestLine.Split(' ')
      if ($parts.Count -ne 3) { continue }
      $method = $parts[0]
      $path = $parts[1]
      Write-Output "$method $path"
      $headerBytes = $requestLine.Length
      for ($line = $reader.ReadLine(); $line; $line = $reader.ReadLine()) {
        $headerBytes += $line.Length
        if ($headerBytes -gt 16384) { break }
      }
      $status = '200 OK'
      $contentType = 'application/json; charset=utf-8'
      $body = ''
      if ($method -ne 'GET' -or $headerBytes -gt 16384) {
        $status = '405 Method Not Allowed'
        $body = '{}'
      } elseif ($path -match '^/api/users/0/items\?') {
        $uri = [Uri]::new("http://localhost:$Port$path")
        $query = [Web.HttpUtility]::ParseQueryString($uri.Query)
        if ($query['format'] -ne 'json') { $status = '404 Not Found'; $body = '{}' }
        else {
          $needle = [string]$query['q']
          $foundItems = @($entries | Where-Object { -not $needle -or ($_.data.title + ' ' + $_.data.creators[0].lastName) -like "*$needle*" })
          $start = 0; $limit = 30
          if ($query['start'] -match '^\d+$') { $start = [Math]::Min([int]$query['start'], $foundItems.Count) }
          if ($query['limit'] -match '^\d+$') { $limit = [Math]::Min([int]$query['limit'], 100) }
          $page = [Collections.Generic.List[object]]::new()
          for ($index = $start; $index -lt [Math]::Min($foundItems.Count, $start + $limit); $index++) { $page.Add($foundItems[$index]) }
          $body = ConvertTo-Json -InputObject @($page.ToArray()) -Depth 6 -Compress
        }
      } elseif ($path -match '^/api/users/0/items/(ABCD1234|EFGH5678)\?format=(bibtex|biblatex)$') {
        $contentType = 'text/plain; charset=utf-8'
        $body = if ($Matches[1] -eq 'ABCD1234') { "@article{mueller2024,`n  author = {Müller, Anna},`n  title = {Über die Ästhetik der Mathematik},`n  year = {2024},`n  journal = {Zeitschrift für Forschung}`n}`n" } else { "@book{ng2025,`n  author = {Ng, Sam},`n  title = {Quantum Notes},`n  year = {2025}`n}`n" }
      } else {
        $status = '404 Not Found'
        $body = '{}'
      }
      $bytes = [Text.Encoding]::UTF8.GetBytes($body)
      $headers = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $status`r`nContent-Type: $contentType`r`nContent-Length: $($bytes.Length)`r`nConnection: close`r`n`r`n")
      $stream.Write($headers, 0, $headers.Length)
      $stream.Write($bytes, 0, $bytes.Length)
      $stream.Flush()
    } catch {
      # A malformed or disconnected client must not stop the fixture.
    } finally {
      $client.Dispose()
    }
  }
} finally {
  $listener.Stop()
}
