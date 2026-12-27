$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

if ($args.Count -ne 2) { exit 2 }
$name = [string]$args[0]
$parentId = 0
if (-not [int]::TryParse([string]$args[1], [ref]$parentId)) { exit 2 }
$extension = [IO.Path]::GetExtension($name).ToLowerInvariant()
if ($extension -notin @('.json', '.gif') -or $name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*\.(json|gif)$') { exit 2 }

$owner = $null
try {
  $parent = Get-Process -Id $parentId -ErrorAction SilentlyContinue
  if ($parent -and $parent.MainWindowHandle -ne [IntPtr]::Zero) { $owner = [Windows.Forms.NativeWindow]::FromHandle($parent.MainWindowHandle) }
  if (-not $owner) {
    $ownerProcess = Get-Process -Name 'magpie' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
    if ($ownerProcess) { $owner = [Windows.Forms.NativeWindow]::FromHandle($ownerProcess.MainWindowHandle) }
  }
  $dialog = [Windows.Forms.SaveFileDialog]::new()
  try {
    $label = if ($extension -eq '.gif') { 'GIF' } else { 'JSON' }
    $dialog.Title = 'Save ' + $label
    $dialog.Filter = $label + ' files (*' + $extension + ')|*' + $extension
    $dialog.FileName = $name
    $dialog.DefaultExt = $extension.Substring(1)
    $dialog.AddExtension = $true
    $dialog.OverwritePrompt = $true
    $dialog.CheckPathExists = $true
    $dialog.RestoreDirectory = $true
    $result = if ($owner) { $dialog.ShowDialog($owner) } else { $dialog.ShowDialog() }
    if ($result -ne [Windows.Forms.DialogResult]::OK) { exit 0 }
    $bytes = [Text.Encoding]::UTF8.GetBytes($dialog.FileName)
    $output = [Console]::OpenStandardOutput()
    $output.Write($bytes, 0, $bytes.Length)
    $output.Flush()
    exit 0
  } finally {
    $dialog.Dispose()
  }
} catch {
  exit 2
}
