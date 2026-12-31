$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class FG {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
'@
$out = Join-Path $PSScriptRoot 'foreground-samples.csv'
"ts,hwnd,pid,process" | Out-File $out -Encoding utf8
$deadline = (Get-Date).AddSeconds([int]$args[0])
while ((Get-Date) -lt $deadline) {
  $h = [FG]::GetForegroundWindow()
  $procId = 0
  [void][FG]::GetWindowThreadProcessId($h, [ref]$procId)
  $name = ''
  if ($procId -gt 0) { $name = (Get-Process -Id $procId).ProcessName }
  "{0},{1},{2},{3}" -f (Get-Date -Format 'HH:mm:ss.fff'), $h, $procId, $name | Out-File $out -Append -Encoding utf8
  Start-Sleep -Milliseconds 400
}
