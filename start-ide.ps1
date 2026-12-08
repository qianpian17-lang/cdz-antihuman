$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

if (-not (Test-Path "$Root\pc-ide\node_modules")) {
  Write-Host "Installing pc-ide dependencies..."
  Push-Location "$Root\pc-ide"
  npm install
  Pop-Location
}

$healthUrl = "http://127.0.0.1:9440/api/health"
$alreadyRunning = $false
try {
  $res = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
  if ($res.ok) { $alreadyRunning = $true }
} catch {
  $alreadyRunning = $false
}

$serverProc = $null
if (-not $alreadyRunning) {
  Write-Host "Starting DSH PC IDE Master Control Server..."
  $serverProc = Start-Process -FilePath "node" -ArgumentList "--no-warnings", "$Root\pc-ide\src\index.js" -WorkingDirectory $Root -PassThru

  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $res = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
      if ($res.ok) { $ready = $true; break }
    } catch {
      Start-Sleep -Milliseconds 400
    }
  }

  if (-not $ready) {
    Write-Error "PC IDE server failed to become healthy within timeout."
    exit 1
  }
} else {
  Write-Host "DSH PC IDE Server is already running on http://127.0.0.1:9440, opening window..."
}

$ideUrl = "http://127.0.0.1:9440"
$browserCandidates = @(
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Google\Chrome\Application\chrome.exe"
)
$browser = $browserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($browser) {
  Write-Host "Launching Standalone IDE Window via $browser"
  Start-Process -FilePath $browser -ArgumentList "--app=$ideUrl", "--window-size=1440,900"
} else {
  Write-Host "Opening IDE in default browser: $ideUrl"
  Start-Process $ideUrl
}

if ($serverProc) {
  Write-Host "PC IDE running (PID=$($serverProc.Id)). Close this window or press Ctrl+C to stop the server."
  Wait-Process -Id $serverProc.Id
}
