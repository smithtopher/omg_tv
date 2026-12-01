# WTFlicks server installer for Windows 10/11.
#
#   irm https://github.com/smithtopher/omg_tv/releases/latest/download/install.ps1 | iex
#
# Installs the server for the current user, installs ffmpeg with winget if needed, starts it now
# and at every sign-in (hidden, no window), allows it through the firewall on private networks,
# adds Start menu shortcuts (start, stop, setup page, watch), then opens the setup page.
# Re-run to update. To uninstall:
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
$Control = Join-Path $Dir 'control.vbs'
$Icon    = Join-Path $Dir 'wtflicks.ico'
$Menu    = Join-Path ([Environment]::GetFolderPath('Programs')) 'WTFlicks'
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
  Remove-Item $Exe, $Launcher, $Control, $Icon -Force -ErrorAction SilentlyContinue
  Remove-Item $Menu -Recurse -Force -ErrorAction SilentlyContinue
  Say "Done. Settings were kept in $env:APPDATA\WTFlicks (delete it to remove them too)."
  return
}

if (-not [Environment]::Is64BitOperatingSystem) { throw 'WTFlicks needs 64-bit Windows.' }
if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { Warn 'ARM64 Windows: using the x64 build (runs under emulation).' }

# ---- download -------------------------------------------------------------------------
$Asset = 'wtflicks-windows-x64.exe'
$Base = if ($Version -eq 'latest') { "https://github.com/$Repo/releases/latest/download" } else { "https://github.com/$Repo/releases/download/$Version" }
if ($env:WTFLICKS_URL) { $Base = $env:WTFLICKS_URL }   # mirror / testing
$Url = "$Base/$Asset"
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

# ---- Start menu: start / stop / setup page / watch ------------------------------------------
# control.vbs start|stop: no console window, a short message saying what happened.
@"
Set sh = CreateObject("WScript.Shell")
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
Function Running()
  Set Running = wmi.ExecQuery("SELECT * FROM Win32_Process WHERE Name='wtflicks.exe'")
End Function
Setup = "http://localhost:$Port"
If WScript.Arguments.Count > 0 Then Action = LCase(WScript.Arguments(0)) Else Action = "start"
Quiet = WScript.Arguments.Count > 1  ' "quiet": no message boxes (for tests)
Sub Tell(text, kind)
  If Not Quiet Then MsgBox text, kind, "WTFlicks"
End Sub
If Action = "stop" Then
  Set procs = Running()
  If procs.Count = 0 Then
    Tell "The WTFlicks server isn't running.", 64
  Else
    For Each p In procs : p.Terminate() : Next
    Tell "The WTFlicks server has stopped." & vbCrLf & vbCrLf & "It starts again when you sign in, or from Start WTFlicks server.", 64
  End If
Else
  If Running().Count > 0 Then
    Tell "The WTFlicks server is already running." & vbCrLf & vbCrLf & "Setup page: " & Setup, 64
  Else
    sh.Environment("PROCESS")("PORT") = "$Port"
    sh.Run """$Exe""", 0, False
    WScript.Sleep 3000
    If Running().Count > 0 Then
      Tell "The WTFlicks server is running." & vbCrLf & vbCrLf & "Setup page: " & Setup & vbCrLf & "Watch: " & Setup & "/watch", 64
    Else
      Tell "The WTFlicks server didn't start. Its log is in " & sh.ExpandEnvironmentStrings("%APPDATA%") & "\WTFlicks\server.log", 48
    End If
  End If
End If
"@ | Set-Content -Encoding ASCII $Control

try { Invoke-WebRequest -Uri "$Base/wtflicks.ico" -OutFile $Icon -UseBasicParsing } catch { $Icon = $null }
New-Item -ItemType Directory -Force -Path $Menu | Out-Null
$shell = New-Object -ComObject WScript.Shell
function Add-Shortcut($name, $arg, $desc) {
  $l = $shell.CreateShortcut((Join-Path $Menu "$name.lnk"))
  $l.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $l.Arguments = "`"$Control`" $arg"
  $l.WorkingDirectory = $Dir
  $l.Description = $desc
  if ($Icon) { $l.IconLocation = "$Icon,0" }
  $l.Save()
}
function Add-Link($name, $url) {
  $lines = @('[InternetShortcut]', "URL=$url")
  if ($Icon) { $lines += "IconFile=$Icon", 'IconIndex=0' }
  $lines | Set-Content -Encoding ASCII (Join-Path $Menu "$name.url")
}
Add-Shortcut 'Start WTFlicks server' 'start' 'Start the WTFlicks server'
Add-Shortcut 'Stop WTFlicks server' 'stop' 'Stop the WTFlicks server'
Add-Link 'WTFlicks setup' "http://localhost:$Port"
Add-Link 'Watch WTFlicks' "http://localhost:$Port/watch"
Say 'Added WTFlicks to the Start menu (start, stop, setup page, watch)'

# ---- done --------------------------------------------------------------------------------
Start-Sleep -Seconds 3
$ip = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.PrefixOrigin -in 'Dhcp', 'Manual' -and $_.IPAddress -notlike '169.254*' } | Select-Object -First 1).IPAddress
Say "Finish setup in a browser: http://$(if ($ip) { $ip } else { 'localhost' }):$Port"
try { Start-Process "http://localhost:$Port" } catch {}   # no browser (e.g. a server): just print the address
