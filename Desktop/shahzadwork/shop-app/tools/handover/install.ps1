# Installs or updates Shop Manager. Records in the data folder are never touched.
param(
  [string]$InstallDir = 'C:\ShopManager',
  [string]$ShortcutFolder = [Environment]::GetFolderPath('Desktop')
)
$ErrorActionPreference = 'Stop'
function Say($t, $c = 'White') { Write-Host $t -ForegroundColor $c }

try {
  Say 'Installing Shop Manager...' Cyan
  if (-not [Environment]::Is64BitOperatingSystem) { throw 'This computer has 32-bit Windows. Shop Manager needs 64-bit Windows 10 or 11.' }
  if ([Environment]::OSVersion.Version.Major -lt 10) { throw 'This Windows is too old. Shop Manager needs Windows 10 or 11.' }

  $source = Join-Path $PSScriptRoot 'ShopManager.exe'
  if (-not (Test-Path -LiteralPath $source)) { throw 'ShopManager.exe is missing from the "files" folder. Copy the whole folder from the USB again.' }

  $exe = Join-Path $InstallDir 'ShopManager.exe'
  $update = Test-Path -LiteralPath $exe

  # Close the old copy if it is open (only the one in this folder).
  Get-Process -Name 'ShopManager' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | ForEach-Object {
    $_ | Stop-Process -Force
    $_.WaitForExit(10000) | Out-Null
  }

  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
  Copy-Item -LiteralPath $source -Destination $exe -Force
  Unblock-File -LiteralPath $exe
  Start-Sleep -Seconds 2
  if (-not (Test-Path -LiteralPath $exe) -or
      (Get-FileHash -LiteralPath $exe).Hash -ne (Get-FileHash -LiteralPath $source).Hash) {
    throw "The program file was not copied correctly, or the antivirus removed it. Allow the folder $InstallDir in the antivirus, then run INSTALL again."
  }

  $link = Join-Path $ShortcutFolder 'Shop Manager.lnk'
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
  $s.TargetPath = $exe
  $s.WorkingDirectory = $InstallDir
  $s.Description = 'Open Shop Manager'
  $s.IconLocation = "$exe,0"
  $s.WindowStyle = 7
  $s.Save()

  Say 'Starting the program to check it...' Cyan
  Invoke-Item -LiteralPath $link
  $status = $null
  for ($i = 0; $i -lt 60 -and -not $status; $i++) {
    Start-Sleep -Seconds 1
    $p = Get-Process -Name 'ShopManager' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe } | Select-Object -First 1
    if (-not $p) { continue }
    $c = Get-NetTCPConnection -State Listen -OwningProcess $p.Id -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c) { continue }
    try { $status = Invoke-RestMethod -Uri "http://127.0.0.1:$($c.LocalPort)/api/status" -TimeoutSec 5 } catch { }
  }
  if (-not $status) { throw "The program did not start. Windows or the antivirus may be blocking $exe ." }

  Say ''
  if ($update) { Say 'UPDATED. The old records are still there.' Green } else { Say 'INSTALLED. The "Shop Manager" icon is on the Desktop.' Green }
  if (@('valid', 'expiring') -contains $status.license.state) {
    Say "License: OK ($($status.license.shop))" Green
  } else {
    Say ''
    Say "Computer code:  $($status.machineCode)" Yellow
    Say 'Send this code to your software provider to get the license key.'
    Say 'Then open Settings in the program, paste the key and press "Save license key".'
  }
  exit 0
} catch {
  Say ''
  Say "NOT INSTALLED: $($_.Exception.Message)" Red
  exit 1
}
