param(
    [string]$PickerPath = (Join-Path $PSScriptRoot '../vendor/json-save/SaveJson.exe')
)
$ErrorActionPreference = 'Stop'
$pickerPath = (Resolve-Path -LiteralPath $PickerPath).ProviderPath

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class GifPickerProbe
{
    private delegate bool Callback(IntPtr handle, IntPtr parameter);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr parameter);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr handle, StringBuilder name, int size);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr handle);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr handle, uint flags);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);

    public static IntPtr VisibleWindow(int processId, string className)
    {
        IntPtr result = IntPtr.Zero;
        EnumWindows(delegate(IntPtr handle, IntPtr parameter)
        {
            uint owner;
            GetWindowThreadProcessId(handle, out owner);
            if (owner != processId || !IsWindowVisible(handle)) return true;
            if (!string.IsNullOrEmpty(className))
            {
                var name = new StringBuilder(256);
                GetClassName(handle, name, name.Capacity);
                if (name.ToString() != className) return true;
            }
            result = handle;
            return false;
        }, IntPtr.Zero);
        return result;
    }
}
'@

function Start-TestWindow([string]$File, [string]$Arguments) {
    $start = [Diagnostics.ProcessStartInfo]::new($File, $Arguments)
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    [Diagnostics.Process]::Start($start)
}

function Wait-TestWindow($Child, [string]$ClassName = '') {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt 10000 -and -not $Child.HasExited) {
        $handle = [GifPickerProbe]::VisibleWindow($Child.Id, $ClassName)
        if ($handle -ne [IntPtr]::Zero) { return $handle }
        Start-Sleep -Milliseconds 50
    }
    throw "No visible test window of class '$ClassName' from PID $($Child.Id)"
}

$testRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../.test-data'))
$testDir = Join-Path $testRoot ('picker-owner-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $testDir | Out-Null
$fixtureSource = Join-Path $testDir 'Fixture.cs'
$fixture = Join-Path $testDir 'magpie.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
@'
using System;
using System.Windows.Forms;
internal static class PickerHostFixture
{
    [STAThread] private static void Main()
    {
        Application.Run(new Form { Text = "Model Lab picker test fixture" });
    }
}
'@ | Set-Content -LiteralPath $fixtureSource -Encoding UTF8
& $compiler /nologo /target:winexe /reference:System.Windows.Forms.dll "/out:$fixture" $fixtureSource
if ($LASTEXITCODE -ne 0) { throw 'Failed to compile the isolated window fixture' }

$parent = Start-TestWindow $fixture ''
try {
    $hostWindow = Wait-TestWindow $parent
    $unicodeName = 'native-picker-' + [char]0x6d4b + [char]0x8bd5
    $cases = @(
        @{ action = 'abnormal-exit'; file = 'magpie-picker.gif' }
        @{ action = 'cancel'; file = 'magpie-picker.gif' }
        @{ action = 'save'; file = "$unicodeName.gif" }
        @{ action = 'save'; file = "$unicodeName.json" }
    )
    foreach ($case in $cases) {
        $action = $case.action
        $selected = Join-Path $testDir $case.file
        $child = Start-TestWindow $pickerPath ('"{0}" {1}' -f $selected, $parent.Id)
        try {
            $dialog = Wait-TestWindow $child '#32770'
            $rootOwner = [GifPickerProbe]::GetAncestor($dialog, 3)
            $enabledWhileOpen = [GifPickerProbe]::IsWindowEnabled($hostWindow)
            if ($action -eq 'abnormal-exit') {
                # Exercise termination only against the helper created for this fixture.
                $child.Kill()
            } else {
                $posted = if ($action -eq 'save') {
                    [GifPickerProbe]::PostMessage($dialog, 0x0111, [IntPtr]1, [IntPtr]::Zero) # WM_COMMAND / IDOK
                } else { [GifPickerProbe]::PostMessage($dialog, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) } # WM_CLOSE
                if (-not $posted) { throw "Could not send $action to the test dialog" }
            }
            if (-not $child.WaitForExit(5000)) { throw "The picker did not exit after $action" }
            if (-not [GifPickerProbe]::IsWindowEnabled($hostWindow)) { throw "The host window stayed disabled after $action" }
            if ($rootOwner -ne $hostWindow) { throw 'The dialog must remain in the host window ownership chain' }
            if (-not $enabledWhileOpen) { throw 'The picker disabled a window in the host process' }
            if ($action -ne 'abnormal-exit') {
                $expected = if ($action -eq 'save') { $selected } else { '' }
                $returnedPath = $child.StandardOutput.ReadToEnd()
                if ($child.ExitCode -ne 0 -or $returnedPath -cne $expected) { throw "Wrong picker result for $action" }
            }
            [pscustomobject]@{ pass=$true; action=$action; extension=[IO.Path]::GetExtension($selected); enabledWhileOpen=$enabledWhileOpen; enabledAfterExit=$true; ownedByHost=$true }
        } finally {
            if (-not $child.HasExited) { $child.CloseMainWindow() | Out-Null; if (-not $child.WaitForExit(5000)) { $child.Kill(); $child.WaitForExit() } }
            $child.Dispose()
        }
    }
} finally {
    if (-not $parent.HasExited) { $parent.CloseMainWindow() | Out-Null; if (-not $parent.WaitForExit(5000)) { $parent.Kill(); $parent.WaitForExit() } }
    $parent.Dispose()
}
