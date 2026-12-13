# Pryme PC Backup - setup for Windows (nothing to install: uses PowerShell + Robocopy built into Windows)
# Run in PowerShell on your PC, on home Wi-Fi:   irm http://<your server>/pc-backup.ps1 | iex
# Run it again any time to add folders.  Backups go to:  \\<server>\Pryme\Pryme-Vault\PC Backup\<PC name>\
$ErrorActionPreference = 'Stop'
$Server = '__PRYME_HOST__'
if ($Server -like '__*') { $Server = Read-Host 'Pryme server address (for example 192.168.1.11)' }
$Server = ($Server -replace '^https?://', '' -replace '[:/].*$', '').Trim()
$Share = "\\$Server\Pryme"
$Dest = "$Share\Pryme-Vault\PC Backup\$env:COMPUTERNAME"
$AppDir = Join-Path $env:APPDATA 'PrymeBackup'
$List = Join-Path $AppDir 'folders.txt'
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null

Write-Host ''
Write-Host '=== Pryme PC Backup setup ===' -ForegroundColor Green
Write-Host "Server: $Server"

# 1) Sign in to the server share once (same user/password as Windows File Sharing). Windows remembers it.
if (-not (Test-Path $Share)) {
  Write-Host ''
  Write-Host "Sign in to $Share" -ForegroundColor Yellow
  Write-Host 'User: pryme   Password: the Windows File Sharing (Samba) password you set on the server'
  cmdkey /add:$Server /user:pryme /pass | Out-Null
  if (-not (Test-Path $Share)) {
    Write-Host "Could not open $Share. Check the password, and that this PC is on the same Wi-Fi as the server." -ForegroundColor Red
    return
  }
}
Write-Host "Connected to $Share" -ForegroundColor Green

# 2) Folders to back up
$folders = New-Object System.Collections.Generic.List[string]
if (Test-Path $List) {
  foreach ($f in (Get-Content $List)) { if ($f -and -not $folders.Contains($f)) { $folders.Add($f) } }
  if ($folders.Count) {
    Write-Host ''
    Write-Host 'Folders already in your backup:'
    $folders | ForEach-Object { Write-Host "  - $_" }
    if ((Read-Host 'Start the list again from empty? (y/N)') -match '^[yY]') { $folders.Clear() }
  }
}
# Lightroom Classic: the catalog folder (catalog + Lightroom's own catalog backups). Preview caches are skipped later.
$lr = Join-Path ([Environment]::GetFolderPath('MyPictures')) 'Lightroom'
if ((Test-Path $lr) -and -not $folders.Contains($lr)) { $folders.Add($lr); Write-Host "Added Lightroom catalog folder: $lr" -ForegroundColor Cyan }

Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
Write-Host ''
Write-Host 'A window opens: pick a folder to back up (your Lightroom photo folders, Documents, ...).' -ForegroundColor Yellow
Write-Host 'It opens again after each folder. Press Cancel when you are done.'
while ($true) {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Pryme Backup: choose a folder to back up  (Cancel = done)'
  $d.ShowNewFolderButton = $false
  if ($d.ShowDialog($owner) -ne [System.Windows.Forms.DialogResult]::OK) { break }
  if (-not $folders.Contains($d.SelectedPath)) { $folders.Add($d.SelectedPath); Write-Host "  + $($d.SelectedPath)" -ForegroundColor Cyan }
}
$owner.Dispose()
if (-not $folders.Count) { Write-Host 'No folders chosen - nothing to back up.' -ForegroundColor Red; return }
Set-Content -Path $List -Value $folders -Encoding UTF8

# 3) The backup itself (runs from the desktop shortcut)
$run = @'
$Dest = '__DEST__'
$AppDir = Join-Path $env:APPDATA 'PrymeBackup'
$Log = Join-Path $AppDir 'last-backup.log'
$Host.UI.RawUI.WindowTitle = 'Pryme Backup'
Write-Host "Pryme Backup  ->  $Dest" -ForegroundColor Green
if (Get-Process -Name 'Lightroom' -ErrorAction SilentlyContinue) {
  Write-Host 'Lightroom is open. Close Lightroom so its catalog is backed up safely, then press Enter.' -ForegroundColor Yellow
  Read-Host | Out-Null
}
if (-not (Test-Path (Split-Path (Split-Path $Dest)))) {
  Write-Host 'Cannot reach the Pryme server. Is it on, and is this PC on home Wi-Fi?' -ForegroundColor Red
  Read-Host 'Press Enter to close'; exit 1
}
"Pryme Backup started $(Get-Date)" | Set-Content $Log
$used = @{}; $fail = 0; $done = 0
foreach ($src in (Get-Content (Join-Path $AppDir 'folders.txt'))) {
  if (-not $src) { continue }
  if (-not (Test-Path $src)) { Write-Host "Skipped (not found): $src" -ForegroundColor Yellow; continue }
  $name = Split-Path $src -Leaf
  if (-not $name -or $name -match ':') { $name = $src.Substring(0, 1) + '-drive' }
  if ($used.ContainsKey($name)) { $name = "$name ($($src.Substring(0, 1)))" }
  $used[$name] = 1
  Write-Host ''
  Write-Host ">> $src" -ForegroundColor Cyan
  # /E copy everything new or changed, never deletes on the server; /FFT fits network-share timestamps; Lightroom preview caches and lock files skipped
  robocopy "$src" (Join-Path $Dest $name) /E /FFT /DCOPY:T /MT:8 /R:1 /W:2 /NP /NDL /XJ `
    /XD '*Previews.lrdata' '$RECYCLE.BIN' 'System Volume Information' `
    /XF '*.lock' '*.lrcat-wal' '*.lrcat-shm' 'Thumbs.db' 'desktop.ini' /TEE /LOG+:"$Log"
  if ($LASTEXITCODE -ge 8) { $fail++; Write-Host "Problem backing up $src (see $Log)" -ForegroundColor Red } else { $done++ }
}
Write-Host ''
if ($fail) { Write-Host "Finished with problems: $done folder(s) OK, $fail with errors. Details: $Log" -ForegroundColor Red }
else { Write-Host "Backup finished: $done folder(s) are safe on your Pryme server." -ForegroundColor Green }
Read-Host 'Press Enter to close'
'@
$runFile = Join-Path $AppDir 'Pryme-Backup.ps1'
Set-Content -Path $runFile -Value $run.Replace('__DEST__', $Dest.Replace("'", "''")) -Encoding UTF8

# 4) Desktop shortcut
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Pryme Backup.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$s.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$runFile`""
$s.IconLocation = "$env:SystemRoot\System32\imageres.dll,1"
$s.Description = 'Back up your folders to the Pryme server'
$s.Save()

Write-Host ''
Write-Host 'Done! A "Pryme Backup" icon is on your desktop. Double-click it whenever you want to back up.' -ForegroundColor Green
Write-Host "Your files go to: $Dest"
if ((Read-Host 'Run the first backup now? (Y/n)') -notmatch '^[nN]') { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $runFile }
