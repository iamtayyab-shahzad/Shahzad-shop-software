# One-time setup for a Windows PC.
# What it does:
#   1. Checks that Node.js 22.13 or newer is installed.
#   2. Creates the data folder (the database and backups live there).
#   3. Optionally saves the backup folder (for example inside Google Drive).
#   4. Puts a "Shop Manager" icon on the Desktop (or in -ShortcutFolder).
#   5. Optionally runs the automatic tests (-RunTests).
#
# Run it from the shop-app folder:
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -BackupFolder "G:\My Drive\ShopBackups"

param(
  [string]$BackupFolder = '',
  [string]$ShortcutFolder = [Environment]::GetFolderPath('Desktop'),
  [switch]$RunTests
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Write-Step($text) { Write-Host ''; Write-Host "== $text" -ForegroundColor Cyan }
function Fail($text) { Write-Host "ERROR: $text" -ForegroundColor Red; exit 1 }

Write-Step 'Checking Node.js'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Fail 'Node.js is not installed. Install the "LTS" version from https://nodejs.org , then run this setup again.'
}
$nodeVersion = (& node -v).TrimStart('v')
$parts = $nodeVersion.Split('.')
$major = [int]$parts[0]
$minor = [int]$parts[1]
if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) {
  Fail "Node.js $nodeVersion is too old. Install the current LTS version from https://nodejs.org , then run this setup again."
}
Write-Host "Node.js $nodeVersion found." -ForegroundColor Green

Write-Step 'Creating the data folder'
$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dataDir 'backups') | Out-Null
Write-Host "Data folder: $dataDir"

if ($BackupFolder) {
  Write-Step 'Saving the backup folder'
  if (-not (Test-Path -LiteralPath $BackupFolder -PathType Container)) {
    Fail "The backup folder does not exist: $BackupFolder . Make sure Google Drive is running and create the folder first."
  }
  $settingsFile = Join-Path $dataDir 'settings.json'
  $settings = @{}
  if (Test-Path -LiteralPath $settingsFile) {
    $existing = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
    foreach ($p in $existing.PSObject.Properties) { $settings[$p.Name] = $p.Value }
  }
  $settings['backupFolder'] = $BackupFolder
  # Write UTF-8 WITHOUT a byte-order mark, so the Node.js program can read it.
  $json = $settings | ConvertTo-Json
  [System.IO.File]::WriteAllText($settingsFile, $json, (New-Object System.Text.UTF8Encoding $false))
  Write-Host "Backup folder saved: $BackupFolder" -ForegroundColor Green
}

if ($RunTests) {
  Write-Step 'Running the automatic tests'
  Push-Location $root
  try {
    & npm test
    if ($LASTEXITCODE -ne 0) { Fail 'Some tests failed. Do not use the program until this is fixed.' }
  } finally { Pop-Location }
  Write-Host 'All tests passed.' -ForegroundColor Green
}

Write-Step 'Creating the desktop icon'
$startScript = Join-Path $root 'scripts\start.ps1'
$shortcutPath = Join-Path $ShortcutFolder 'Shop Manager.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = (Get-Command powershell.exe).Source
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$startScript`""
$shortcut.WorkingDirectory = $root
$shortcut.Description = 'Open Shop Manager'
$shortcut.WindowStyle = 7   # start minimized: only the browser page should be seen
$shortcut.Save()
Write-Host "Icon created: $shortcutPath" -ForegroundColor Green

Write-Host ''
Write-Host 'Setup finished.' -ForegroundColor Green
Write-Host 'Next: double-click the "Shop Manager" icon, open Settings, and enter the license key.'
