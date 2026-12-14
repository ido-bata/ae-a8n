# Independent deadline watchdog + Job Object containment for ae-a8n
# worker jobs on Windows (#20, debug-execution hard-timeout contract — C02).
#
# Pre-execution containment boundary: the worker launches this script
# BEFORE the target exists. A separate launcher (job-launcher.ps1)
# creates the target with CREATE_SUSPENDED and writes a spawn record
# {pid, at}; this script creates a named Job Object with
# KILL_ON_JOB_CLOSE and no breakaway, assigns the still-suspended pid,
# confirms membership via BasicProcessIdList, writes the "assigned"
# ready marker (which releases the launcher's ResumeThread), and only
# then arms T/D measured from the recorded spawn instant `at`.
#
# No workload instruction can execute before job membership and the
# independent deadline are established — the assign-after-spawn window
# is closed by construction.
#
#   - descendants of an assigned process join the job automatically;
#     breakaway is not permitted, so detached escapes cannot leave
#   - at T: TerminateJobObject (every member, immediately)
#   - at grace after T: TerminateJobObject again (idempotent)
#   - --kill-file <path>: worker-requested immediate termination
#   - at D: QueryInformationJobObject BasicProcessIdList -> residual
#   - KILL_ON_JOB_CLOSE: if this watchdog dies, its job handle closes
#     and the kernel terminates every member — watchdog death is a
#     fail-safe, not an escape
#
# Verdict JSON uses the same schema as scripts/watchdog.mjs with
# target = { "job": "<name>" } and echoes --nonce when given.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File job-watchdog.ps1 `
#     --spawn-file <path> --name <jobName> --t <ms> --d <ms> `
#     [--grace <ms>] [--spawn-wait <ms>] [--nonce <string>] `
#     --verdict <path> --done <path> --ready <path> [--kill-file <path>]
#
# Exit codes: 0 verdict written, 2 bad arguments / job creation refused.
# Requires Windows PowerShell 5.1+ or pwsh 7; Win32 calls are P/Invoke.

$ErrorActionPreference = "Stop"

# --- argument parsing (before any Win32 use so refusal stays testable) ---
$options = @{}
$raw = $args
for ($i = 0; $i -lt $raw.Count; $i += 2) {
  $key = [string]$raw[$i]
  if ($key -notmatch '^--[a-z-]+$' -or ($i + 1) -ge $raw.Count) {
    [Console]::Error.WriteLine("unexpected argument near '$key'")
    exit 2
  }
  $options[$key.Substring(2)] = [string]$raw[$i + 1]
}
foreach ($required in @("spawn-file", "name", "t", "d", "verdict", "done", "ready")) {
  if (-not $options.ContainsKey($required)) {
    [Console]::Error.WriteLine("missing required argument --$required")
    exit 2
  }
}
$tMs = 0
$dMs = 0
$graceMs = 5000
$spawnWaitMs = 10000
if (-not [int]::TryParse($options["t"], [ref]$tMs) -or $tMs -le 0) {
  [Console]::Error.WriteLine("--t needs a positive number of milliseconds")
  exit 2
}
if (-not [int]::TryParse($options["d"], [ref]$dMs) -or $dMs -le 0) {
  [Console]::Error.WriteLine("--d needs a positive number of milliseconds")
  exit 2
}
if ($options.ContainsKey("grace") -and
    (-not [int]::TryParse($options["grace"], [ref]$graceMs) -or $graceMs -lt 0)) {
  [Console]::Error.WriteLine("--grace needs a non-negative number of milliseconds")
  exit 2
}
if ($options.ContainsKey("spawn-wait") -and
    (-not [int]::TryParse($options["spawn-wait"], [ref]$spawnWaitMs) -or $spawnWaitMs -le 0)) {
  [Console]::Error.WriteLine("--spawn-wait needs a positive number of milliseconds")
  exit 2
}
if ($dMs -lt $tMs) {
  [Console]::Error.WriteLine("requires T <= D, got T=$tMs D=$dMs")
  exit 2
}
$spawnFile = $options["spawn-file"]
$jobName = $options["name"]
if ($jobName -notmatch '^[A-Za-z0-9._-]+$') {
  [Console]::Error.WriteLine("--name must match [A-Za-z0-9._-]+")
  exit 2
}
$verdictPath = $options["verdict"]
$donePath = $options["done"]
$readyPath = $options["ready"]
$killFilePath = $options["kill-file"]
$nonce = $options["nonce"]

function Write-Ready([string]$state, [string]$detail) {
  $payload = @{ state = $state; detail = $detail; at = (Get-Date).ToString("o") } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($readyPath, $payload)
}

function Write-Verdict([string]$outcome, [string]$residual, $firedAt, [double]$verifiedAt) {
  $payload = @{
    outcome      = $outcome
    target       = @{ job = $jobName }
    firedAt      = $firedAt
    verifiedAt   = $verifiedAt
    residual     = $residual
    platform     = "win32"
    watchdogPid  = $PID
  }
  if ($nonce) { $payload["nonce"] = $nonce }
  $json = $payload | ConvertTo-Json -Depth 4
  [System.IO.File]::WriteAllText($verdictPath, $json)
}

function Write-SpawnTimeout {
  Write-Verdict "spawn-timeout" "unknown" $null ([double]0)
}

# --- Win32 Job Object via P/Invoke (lazy: after arg checks) ---
$src = @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[StructLayout(LayoutKind.Sequential)]
public struct IO_COUNTERS {
  public ulong ReadOperationCount;
  public ulong WriteOperationCount;
  public ulong OtherOperationCount;
  public ulong ReadTransferCount;
  public ulong WriteTransferCount;
  public ulong OtherTransferCount;
}

[StructLayout(LayoutKind.Sequential)]
public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
  public long PerProcessUserTimeLimit;
  public long PerJobUserTimeLimit;
  public uint LimitFlags;
  public UIntPtr MinimumWorkingSetSize;
  public UIntPtr MaximumWorkingSetSize;
  public uint ActiveProcessLimit;
  public UIntPtr Affinity;
  public uint PriorityClass;
  public uint SchedulingClass;
}

[StructLayout(LayoutKind.Sequential)]
public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
  public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
  public IO_COUNTERS IoInfo;
  public UIntPtr ProcessMemoryLimit;
  public UIntPtr JobMemoryLimit;
  public UIntPtr PeakProcessMemoryUsed;
  public UIntPtr PeakJobMemoryUsed;
}

public static class JobApi {
  public const int JobObjectExtendedLimitInformation = 9;
  public const int JobObjectBasicProcessIdList = 3;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
  public const uint PROCESS_SET_QUOTA = 0x0100;
  public const uint PROCESS_TERMINATE = 0x0001;
  public const uint PROCESS_QUERY_INFORMATION = 0x0400;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public static int LastError() { return Marshal.GetLastWin32Error(); }

  public static bool ConfigureKillOnClose(IntPtr hJob) {
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    return SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info,
      (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
  }

  private static IntPtr QueryPidList(IntPtr hJob, out int count) {
    uint needed = 0;
    QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, IntPtr.Zero, 0, out needed);
    if (needed < 16) { needed = 4096; }
    IntPtr buf = Marshal.AllocHGlobal((int)needed);
    try {
      uint ret;
      if (!QueryInformationJobObject(hJob, JobObjectBasicProcessIdList, buf, needed, out ret)) {
        Marshal.FreeHGlobal(buf);
        count = -1;
        return IntPtr.Zero;
      }
      count = Marshal.ReadInt32(buf, 4);
      return buf;
    } catch {
      Marshal.FreeHGlobal(buf);
      count = -1;
      return IntPtr.Zero;
    }
  }

  // Returns member pid count, or -1 when the query fails.
  public static int CountProcesses(IntPtr hJob) {
    int count;
    IntPtr buf = QueryPidList(hJob, out count);
    if (buf != IntPtr.Zero) { Marshal.FreeHGlobal(buf); }
    return count;
  }

  // Confirms `pid` is a member of the job (assignment proof).
  public static bool ContainsPid(IntPtr hJob, int pid) {
    int count;
    IntPtr buf = QueryPidList(hJob, out count);
    if (buf == IntPtr.Zero) { return false; }
    try {
      int ptrSize = IntPtr.Size;
      for (int i = 0; i < count; i++) {
        long member = Marshal.ReadIntPtr(buf, 8 + i * ptrSize).ToInt64();
        if (member == pid) { return true; }
      }
      return false;
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }
}
"@

Add-Type -TypeDefinition $src -Language CSharp

$hJob = [JobApi]::CreateJobObjectW([IntPtr]::Zero, $jobName)
if ($hJob -eq [IntPtr]::Zero) {
  Write-Ready "refused" "CreateJobObjectW failed: $([JobApi]::LastError())"
  exit 2
}

if (-not [JobApi]::ConfigureKillOnClose($hJob)) {
  Write-Ready "refused" "SetInformationJobObject failed: $([JobApi]::LastError())"
  [JobApi]::CloseHandle($hJob) | Out-Null
  exit 2
}

Write-Ready "job-created" "waiting for spawn record"

# --- wait for the launcher's spawn record ---
$spawnDeadline = [DateTime]::UtcNow.AddMilliseconds($spawnWaitMs)
$record = $null
while ([DateTime]::UtcNow -lt $spawnDeadline) {
  if (Test-Path -LiteralPath $spawnFile) {
    try {
      $record = Get-Content -LiteralPath $spawnFile -Raw | ConvertFrom-Json
    } catch {
      $record = $null
    }
    if ($null -ne $record -and $record.pid -and $record.at) { break }
    $record = $null
  }
  Start-Sleep -Milliseconds 50
}
if ($null -eq $record) {
  Write-SpawnTimeout
  [JobApi]::CloseHandle($hJob) | Out-Null
  exit 0
}
$targetPid = [int]$record.pid
$spawnAtMs = [double]$record.at

# --- assign the still-suspended target, then confirm membership ---
$access = [JobApi]::PROCESS_SET_QUOTA -bor [JobApi]::PROCESS_TERMINATE -bor [JobApi]::PROCESS_QUERY_INFORMATION
$hProc = [JobApi]::OpenProcess($access, $false, [uint32]$targetPid)
if ($hProc -eq [IntPtr]::Zero) {
  Write-Ready "refused" "OpenProcess($targetPid) failed: $([JobApi]::LastError())"
  [JobApi]::CloseHandle($hJob) | Out-Null
  exit 2
}
$assigned = [JobApi]::AssignProcessToJobObject($hJob, $hProc)
[JobApi]::CloseHandle($hProc) | Out-Null
if (-not $assigned) {
  Write-Ready "refused" "AssignProcessToJobObject failed: $([JobApi]::LastError())"
  [JobApi]::CloseHandle($hJob) | Out-Null
  exit 2
}
if (-not [JobApi]::ContainsPid($hJob, $targetPid)) {
  Write-Ready "refused" "membership unconfirmed for pid $targetPid"
  [JobApi]::CloseHandle($hJob) | Out-Null
  exit 2
}
Write-Ready "assigned" "pid=$targetPid job=$jobName"

# --- deadline enforcement: T/D measured from the recorded spawn instant ---
$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$remainingT = [Math]::Max(1, ($spawnAtMs + $tMs) - $nowMs)
$remainingD = [Math]::Max($remainingT + 1, ($spawnAtMs + $dMs) - $nowMs)

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$firedAt = $null
$graceKillAt = $null
$settled = $false

while (-not $settled) {
  $elapsed = $sw.Elapsed.TotalMilliseconds

  if ($null -ne $killFilePath -and (Test-Path -LiteralPath $killFilePath)) {
    [JobApi]::TerminateJobObject($hJob, 137) | Out-Null
  }

  if ($null -eq $firedAt -and $elapsed -ge $remainingT) {
    $firedAt = $elapsed
    [JobApi]::TerminateJobObject($hJob, 137) | Out-Null
    $graceKillAt = $elapsed + $graceMs
  }
  if ($null -ne $graceKillAt -and $elapsed -ge $graceKillAt) {
    [JobApi]::TerminateJobObject($hJob, 137) | Out-Null
    $graceKillAt = $null
  }

  $doneSeen = (Test-Path -LiteralPath $donePath)
  if ($doneSeen -or $elapsed -ge $remainingD) {
    Start-Sleep -Milliseconds 300
    $count = [JobApi]::CountProcesses($hJob)
    $residual = $(if ($count -lt 0) { "unknown" } elseif ($count -eq 0) { "zero" } else { "present" })
    if ($elapsed -gt ($remainingD + 1000) -and -not $doneSeen) {
      Write-Verdict "deadline-violation" $residual $firedAt $sw.Elapsed.TotalMilliseconds
    } elseif ($null -ne $firedAt) {
      if ($residual -eq "zero") { Write-Verdict "timeout-terminated" $residual $firedAt $sw.Elapsed.TotalMilliseconds }
      else { Write-Verdict "cleanup-pending" $residual $firedAt $sw.Elapsed.TotalMilliseconds }
    } else {
      if ($residual -eq "zero") { Write-Verdict "completed" $residual $null $sw.Elapsed.TotalMilliseconds }
      else { Write-Verdict "cleanup-pending" $residual $null $sw.Elapsed.TotalMilliseconds }
    }
    $settled = $true
    break
  }

  Start-Sleep -Milliseconds 200
}
exit 0
