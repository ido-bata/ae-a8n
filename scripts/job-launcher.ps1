# Suspended-create launcher for ae-a8n debug-execution boundary on Windows
# (#20, debug-execution hard-timeout contract — C02).
#
# Creates the target process with CREATE_SUSPENDED, writes the spawn
# record {pid, at} the Job Object watchdog waits for, then blocks until
# the watchdog confirms job assignment (its "assigned" ready marker)
# before calling ResumeThread. No workload instruction can execute
# before containment membership and the independent deadline exist.
#
# The launcher then waits on the target and exits with the target's
# exit code, so the worker's normal child-exit handling is unchanged.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File job-launcher.ps1 `
#     --exe <path> --spawn-file <path> --assigned-file <path> `
#     [--ready-timeout <ms>] -- <target argv...>
#
# Exit codes: target's exit code on normal completion; 2 bad arguments;
# 3 spawn record written but assignment never confirmed (target killed).

$ErrorActionPreference = "Stop"

# --- argument parsing: flags before "--", target argv after ---
$dashDash = -1
for ($i = 0; $i -lt $args.Count; $i++) {
  if ($args[$i] -eq "--") { $dashDash = $i; break }
}
if ($dashDash -lt 0) {
  [Console]::Error.WriteLine("missing '--' separator before target argv")
  exit 2
}
$flagArgs = @($args[0..($dashDash - 1)])
$targetArgv = @($args[($dashDash + 1)..($args.Count - 1)])

$options = @{}
for ($i = 0; $i -lt $flagArgs.Count; $i += 2) {
  $key = [string]$flagArgs[$i]
  if ($key -notmatch '^--[a-z-]+$' -or ($i + 1) -ge $flagArgs.Count) {
    [Console]::Error.WriteLine("unexpected argument near '$key'")
    exit 2
  }
  $options[$key.Substring(2)] = [string]$flagArgs[$i + 1]
}
foreach ($required in @("exe", "spawn-file", "assigned-file")) {
  if (-not $options.ContainsKey($required)) {
    [Console]::Error.WriteLine("missing required argument --$required")
    exit 2
  }
}
if ($targetArgv.Count -eq 0) {
  [Console]::Error.WriteLine("no target argv after '--'")
  exit 2
}
$exe = $options["exe"]
$spawnFile = $options["spawn-file"]
$assignedFile = $options["assigned-file"]
$readyTimeoutMs = 30000
if ($options.ContainsKey("ready-timeout") -and
    (-not [int]::TryParse($options["ready-timeout"], [ref]$readyTimeoutMs) -or $readyTimeoutMs -le 0)) {
  [Console]::Error.WriteLine("--ready-timeout needs a positive number of milliseconds")
  exit 2
}

function Quote-Arg([string]$a) {
  if ($a.Length -gt 0 -and $a -notmatch '[\s"]') { return $a }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  foreach ($ch in $a.ToCharArray()) {
    if ($ch -eq '\') { $backslashes++; continue }
    if ($ch -eq '"') {
      [void]$sb.Append('\', ($backslashes * 2 + 1))
      [void]$sb.Append('"')
      $backslashes = 0
      continue
    }
    if ($backslashes -gt 0) { [void]$sb.Append('\', $backslashes); $backslashes = 0 }
    [void]$sb.Append($ch)
  }
  if ($backslashes -gt 0) { [void]$sb.Append('\', ($backslashes * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

$commandLine = (@(@($exe) + $targetArgv | ForEach-Object { Quote-Arg $_ }) -join ' ')

$src = @"
using System;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct STARTUPINFOW {
  public uint cb;
  public string lpReserved;
  public string lpDesktop;
  public string lpTitle;
  public uint dwX;
  public uint dwY;
  public uint dwXSize;
  public uint dwYSize;
  public uint dwXCountChars;
  public uint dwYCountChars;
  public uint dwFillAttribute;
  public uint dwFlags;
  public ushort wShowWindow;
  public ushort cbReserved2;
  public IntPtr lpReserved2;
  public IntPtr hStdInput;
  public IntPtr hStdOutput;
  public IntPtr hStdError;
}

[StructLayout(LayoutKind.Sequential)]
public struct PROCESS_INFORMATION {
  public IntPtr hProcess;
  public IntPtr hThread;
  public uint dwProcessId;
  public uint dwThreadId;
}

public static class ProcApi {
  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  public const uint INFINITE = 0xFFFFFFFF;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessW(
    string lpApplicationName,
    string lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFOW lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public static int LastError() { return Marshal.GetLastWin32Error(); }
}
"@

Add-Type -TypeDefinition $src -Language CSharp

$si = New-Object STARTUPINFOW
$si.cb = [System.Runtime.InteropServices.Marshal]::SizeOf($si)
$pi = New-Object PROCESS_INFORMATION

# lpApplicationName must carry the exe explicitly: with a null app
# name, command-line exe resolution fails with ERROR_PATH_NOT_FOUND on
# real Windows hosts even for valid absolute paths.
$created = [ProcApi]::CreateProcessW(
  $exe,
  $commandLine,
  [IntPtr]::Zero,
  [IntPtr]::Zero,
  $false,
  ([ProcApi]::CREATE_SUSPENDED -bor [ProcApi]::CREATE_UNICODE_ENVIRONMENT),
  [IntPtr]::Zero,
  (Get-Location).Path,
  [ref]$si,
  [ref]$pi)
if (-not $created) {
  [Console]::Error.WriteLine("CreateProcessW failed: $([ProcApi]::LastError())")
  exit 2
}

# Publish the spawn record the watchdog is waiting for. `at` is the wall
# clock spawn instant; T/D are measured from it.
$record = @{
  pid = [int]$pi.dwProcessId
  at  = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
} | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText($spawnFile, $record)

# Wait for the watchdog's assignment confirmation before the first
# instruction runs. Timeout -> kill the suspended target and refuse.
$deadline = [DateTime]::UtcNow.AddMilliseconds($readyTimeoutMs)
$confirmed = $false
while ([DateTime]::UtcNow -lt $deadline) {
  if (Test-Path -LiteralPath $assignedFile) {
    try {
      $ready = Get-Content -LiteralPath $assignedFile -Raw | ConvertFrom-Json
      if ($ready.state -eq "assigned") { $confirmed = $true; break }
      if ($ready.state -eq "refused") { break }
    } catch {
      # partial write; retry
    }
  }
  Start-Sleep -Milliseconds 50
}
if (-not $confirmed) {
  [ProcApi]::TerminateProcess($pi.hProcess, 1) | Out-Null
  [ProcApi]::CloseHandle($pi.hThread) | Out-Null
  [ProcApi]::CloseHandle($pi.hProcess) | Out-Null
  [Console]::Error.WriteLine("job assignment was not confirmed; target terminated")
  exit 3
}

[ProcApi]::ResumeThread($pi.hThread) | Out-Null
[ProcApi]::CloseHandle($pi.hThread) | Out-Null

[ProcApi]::WaitForSingleObject($pi.hProcess, [ProcApi]::INFINITE) | Out-Null
$exitCode = 0
[ProcApi]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode) | Out-Null
[ProcApi]::CloseHandle($pi.hProcess) | Out-Null
exit ([int]$exitCode)
