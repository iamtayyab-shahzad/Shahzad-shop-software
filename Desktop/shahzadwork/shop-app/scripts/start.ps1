# Daily start. Double-click the "Shop Manager" icon.
# - Starts the local program on this computer only (127.0.0.1:3000).
# - Opens the Settings page in the browser.
# - Keep the small window open while you work. Closing it stops the program.
# If the program is already running, it only opens the browser page.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$port = 3000
$url = "http://127.0.0.1:$port/"

function Test-Running {
  try {
    $r = Invoke-WebRequest -Uri ($url + 'api/status') -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

if (Test-Running) {
  Start-Process $url
  exit 0
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Host 'Node.js is not installed. Run scripts\setup.ps1 first, or install Node.js from https://nodejs.org' -ForegroundColor Red
  Read-Host 'Press Enter to close'
  exit 1
}

$host.UI.RawUI.WindowTitle = 'Shop Manager (keep this window open)'
Write-Host 'Shop Manager is starting...'
Push-Location $root
try {
  # Open the browser once the server answers.
  $job = Start-Job -ScriptBlock {
    param($u)
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 250
      try {
        Invoke-WebRequest -Uri ($u + 'api/status') -UseBasicParsing -TimeoutSec 2 | Out-Null
        Start-Process $u
        return
      } catch { }
    }
  } -ArgumentList $url

  & node server/index.js
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'The program stopped with an error. Tell your supplier and show them this window.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
  }
} finally {
  Pop-Location
  Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
}
