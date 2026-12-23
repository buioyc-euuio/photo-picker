# Windows helper for server.js. ASCII only: Windows PowerShell reads files without a BOM as ANSI.
# stdin: Base64(UTF-8 JSON). -Mode files: opens the photo picker, prints Base64(UTF-8, one path per line).
# -Mode trash: sends the given files to the Recycle Bin.
param([Parameter(Mandatory = $true)][ValidateSet('files', 'trash')][string]$Mode)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
$req = $utf8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json

if ($Mode -eq 'files') {
  Add-Type -AssemblyName System.Windows.Forms
  $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
  $dlg = New-Object System.Windows.Forms.OpenFileDialog
  $dlg.Title = $req.title
  $dlg.Multiselect = $true
  $dlg.Filter = $req.filter
  if ($req.initial) { $dlg.InitialDirectory = $req.initial }
  if ($dlg.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write([Convert]::ToBase64String($utf8.GetBytes(($dlg.FileNames -join "`n")))) }
  exit 0
}

# Windows silently deletes for good when a drive has no Recycle Bin, when the bin is switched off,
# or when a file is larger than the bin. Refuse all three before touching anything.
$limit = [double]::MaxValue
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume'
if (Test-Path $key) {
  foreach ($v in Get-ChildItem $key) {
    $p = Get-ItemProperty $v.PSPath
    if ($p.NukeOnDelete -eq 1) { throw 'RECYCLE_BIN_OFF' }
    if ($p.MaxCapacity -gt 0) { $limit = [Math]::Min($limit, [double]$p.MaxCapacity * 1MB) }
  }
}
foreach ($f in $req.files) {
  $drive = New-Object System.IO.DriveInfo ([System.IO.Path]::GetPathRoot($f))
  if ($drive.DriveType -ne 'Fixed') { throw 'NO_RECYCLE_BIN' }
  if ((Get-Item -LiteralPath $f).Length -gt $limit) { throw 'TOO_LARGE_FOR_BIN' }
}
Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($f in $req.files) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($f, 'OnlyErrorDialogs', 'SendToRecycleBin') }
