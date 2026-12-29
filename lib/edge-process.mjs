import childProcess from 'node:child_process';
import { join, resolve } from 'node:path';

// Edge can replace its launcher process during startup. Identify this export's
// processes by their executable and unique profile, rather than a retired PID.
const stopProfile = String.raw`
$ErrorActionPreference = 'Stop'
$edgeProfilePath = $env:MAGPIE_MODEL_LAB_EDGE_PROFILE
$edgeExecutablePath = $env:MAGPIE_MODEL_LAB_EDGE_EXECUTABLE
$pattern = '(?i)(?:^|\s)(?:"--user-data-dir=(?<profile>[^"]+)"|--user-data-dir="(?<profile>[^"]+)"|--user-data-dir=(?<profile>\S+))(?=\s|$)'
$emptyChecks = 0
for ($attempt = 0; $attempt -lt 10; $attempt++) {
  $edgeProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" -Property ProcessId,CreationDate,ExecutablePath,CommandLine | Where-Object {
    if (-not [string]::Equals($_.ExecutablePath, $edgeExecutablePath, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    $argument = [regex]::Match($_.CommandLine, $pattern)
    $argument.Success -and [string]::Equals($argument.Groups['profile'].Value, $edgeProfilePath, [StringComparison]::OrdinalIgnoreCase)
  })
  $busy = $false
  foreach ($candidate in $edgeProcesses) {
    $edgeProcess = Get-Process -Id $candidate.ProcessId -ErrorAction SilentlyContinue
    if (-not $edgeProcess) { $busy = $true; continue }
    try {
      if ($edgeProcess.WaitForExit(0)) { continue }
      $busy = $true
      if ($edgeProcess.HasExited) { continue }
      if ([string]::Equals($edgeProcess.Path, $edgeExecutablePath, [StringComparison]::OrdinalIgnoreCase) -and
          [Math]::Abs(($edgeProcess.StartTime - $candidate.CreationDate).TotalSeconds) -lt 1) {
        Stop-Process -InputObject $edgeProcess -Force -ErrorAction SilentlyContinue
      }
    } finally { $edgeProcess.Dispose() }
  }
  if ($busy) { $emptyChecks = 0 }
  elseif (++$emptyChecks -ge 2) { exit 0 }
  Start-Sleep -Milliseconds 100
}
throw 'GIF browser profile is still in use'
`;

export async function stopEdgeProfile(executable, profile) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...process.env, MAGPIE_MODEL_LAB_EDGE_PROFILE: resolve(profile), MAGPIE_MODEL_LAB_EDGE_EXECUTABLE: resolve(executable) };
  for (const timeout of [7000, 3000]) {
    const error = await new Promise(done => {
      childProcess.execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', stopProfile], { windowsHide: true, timeout, env }, done);
    });
    if (!error) return;
    if (error.code !== 1 && !(error.killed && error.signal === 'SIGTERM')) break;
  }
  throw Object.assign(new Error('无法确认 GIF 渲染浏览器已退出，已保留临时目录'), { code: 'EDGE_CLEANUP' });
}
