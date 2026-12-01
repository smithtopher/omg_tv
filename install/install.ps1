# WTFlicks server installer for Windows 10/11.
#
#   irm https://github.com/smithtopher/omg_tv/releases/latest/download/install.ps1 | iex
#
# Installs the server for the current user, installs ffmpeg with winget if needed, starts it now
# and at every sign-in (hidden, no window), allows it through the firewall on private networks,
# then opens the setup page. Re-run to update. To uninstall:
#
#   & ([scriptblock]::Create((irm https://github.com/smithtopher/omg_tv/releases/latest/download/install.ps1))) -Uninstall
param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo    = if ($env:WTFLICKS_REPO) { $env:WTFLICKS_REPO } else { 'smithtopher/omg_tv' }
$Version = if ($env:WTFLICKS_VERSION) { $env:WTFLICKS_VERSION } else { 'latest' }
$Port    = if ($env:PORT) { $env:PORT } else { '32500' }
$Dir     = Join-Path $env:LOCALAPPDATA 'WTFlicks'
$Exe     = Join-Path $Dir 'wtflicks.exe'
$Launcher = Join-Path $Dir 'start-hidden.vbs'
$Task    = 'WTFlicks server'

function Say($m)  { Write-Host "==> $m" -ForegroundColor Yellow }
function Warn($m) { Write-Host "!! $m" -ForegroundColor Red }

function Stop-Server {
  Get-Process -Name wtflicks -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
}

if ($Uninstall) {
  Say 'Removing WTFlicks server'
  Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
  Stop-Server
  Remove-Item $Exe, $Launcher -Force -ErrorAction SilentlyContinue
  Say "Done. Settings were kept in $env:APPDATA\WTFlicks (delete it to remove them too)."
  return
}

if (-not [Environment]::Is64BitOperatingSystem) { throw 'WTFlicks needs 64-bit Windows.' }
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { Warn 'ARM64 Windows: using the x64 build (runs under emulation).' }

# ---- download -------------------------------------------------------------------------
$Asset = 'wtflicks-windows-x64.exe'
$Url = if ($Version -eq 'latest') { "https://github.com/$Repo/releases/latest/download/$Asset" } else { "https://github.com/$Repo/releases/download/$Version/$Asset" }
Say "Downloading $Asset ($Version)"
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
$Tmp = Join-Path $env:TEMP "wtflicks-$([guid]::NewGuid()).exe"
Invoke-WebRequest -Uri $Url -OutFile $Tmp -UseBasicParsing
$ver = & $Tmp --version
if ($LASTEXITCODE -ne 0) { throw 'The downloaded file did not run.' }
Stop-Server
Move-Item -Force $Tmp $Exe
Say "Installed $ver to $Exe"

# ---- ffmpeg ----------------------------------------------------------------------------
function Find-FFmpeg {
  if (Get-Command ffmpeg -ErrorAction SilentlyContinue) { return $true }
  $links = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe'
  if (Test-Path $links) { return $true }
  $pk = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path $pk) { if (Get-ChildItem $pk -Recurse -Filter ffmpeg.exe -ErrorAction SilentlyContinue | Select-Object -First 1) { return $true } }
  return $false
}
if (Find-FFmpeg) { Say 'ffmpeg found' }
elseif (Get-Command winget -ErrorAction SilentlyContinue) {
  Say 'Installing ffmpeg with winget (needed to check and convert videos)'
  winget install --id Gyan.FFmpeg -e --silent --accept-source-agreements --accept-package-agreements | Out-Host
  if (-not (Find-FFmpeg)) { Warn 'ffmpeg install did not finish; the setup page will show how to install it.' }
} else {
  Warn 'winget is not available. Install ffmpeg from https://www.gyan.dev/ffmpeg/builds/ and put ffmpeg.exe next to wtflicks.exe.'
}

# ---- firewall (private networks only) --------------------------------------------------------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$rule = "New-NetFirewallRule -DisplayName 'WTFlicks server' -Direction Inbound -Program '$Exe' -Action Allow -Profile Private -ErrorAction SilentlyContinue | Out-Null; " +
        "New-NetFirewallRule -DisplayName 'WTFlicks discovery' -Direction Inbound -Protocol UDP -LocalPort 32515 -Program '$Exe' -Action Allow -Profile Private -ErrorAction SilentlyContinue | Out-Null"
if (-not (Get-NetFirewallRule -DisplayName 'WTFlicks server' -ErrorAction SilentlyContinue)) {
  Say 'Allowing WTFlicks through Windows Firewall on private networks (you may see an admin prompt)'
  try {
    if ($isAdmin) { Invoke-Expression $rule }
    else { Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $rule }
  } catch { Warn "Couldn't add the firewall rule; Windows will ask the first time the TV connects." }
}

# ---- start at sign-in, hidden ------------------------------------------------------------
# A tiny VBScript launcher runs the console program with no window.
@"
Set sh = CreateObject("WScript.Shell")
sh.Environment("PROCESS")("PORT") = "$Port"
sh.Run """$Exe""", 0, False
"@ | Set-Content -Encoding ASCII $Launcher
$action  = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$Launcher`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $Task -Action $action -Trigger $trigger -Settings $settings -Description 'Starts the WTFlicks server at sign-in' -Force | Out-Null
Start-ScheduledTask -TaskName $Task
Say 'Running now and at every sign-in'

# ---- done --------------------------------------------------------------------------------
Start-Sleep -Seconds 3
$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.PrefixOrigin -in 'Dhcp', 'Manual' -and $_.IPAddress -notlike '169.254*' } | Select-Object -First 1).IPAddress
Say "Finish setup in a browser: http://$(if ($ip) { $ip } else { 'localhost' }):$Port"
Start-Process "http://localhost:$Port"
