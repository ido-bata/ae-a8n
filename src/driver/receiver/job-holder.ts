/**
 * Windows owned-instance job holder for the in-AE receiver route
 * (Issue #730).
 *
 * `open -n` has no Windows equivalent: AfterFX.exe is a single-instance
 * style GUI app and there is no sanctioned "second instance" launch.
 * The owned route therefore does not need a second AE at all in the
 * census sense — it needs a host this session provably owns and can
 * provably reclaim, including every child the host spawns.
 *
 * The holder is a PowerShell process that embeds a small C# helper
 * (`Add-Type`, .NET Framework — ships with Windows PowerShell 5.1, no
 * download). The helper:
 *
 *  1. creates a NAMED Job Object (`A8NJob-<guid>`) with
 *     `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
 *  2. starts AfterFX.exe with `CreateProcessW` in `CREATE_SUSPENDED`
 *     state and `PROC_THREAD_ATTRIBUTE_JOB_LIST` naming that job —
 *     membership is part of process CREATION, so there is no window in
 *     which a suspended, unowned AfterFX.exe exists (the pattern proven
 *     in scripts/job-boundary.cs),
 *  3. verifies `IsProcessInJob` before the first instruction runs —
 *     birth membership is proven, not assumed,
 *  4. resumes the main thread, then prints `A8N_PID`, `A8N_JOB` and
 *     `A8N_BIRTH` (the kernel creation FILETIME) so the caller binds
 *     pid + birth identity + job name — never a bare pid,
 *  5. waits on the process handle.
 *
 * Job lifetime IS the reclaim contract: the job object dies when its
 * last handle closes, and `KILL_ON_JOB_CLOSE` then terminates every
 * remaining member — the AE tree, not just the main pid. The holder
 * keeps the only handle and exits when AE exits, so a normal quit also
 * reaps stragglers. If the holder itself dies (crash, kill), the same
 * close fires — a dead holder can never leave an owned AE behind.
 * Because the job is NAMED, a later reclaimer can open the same job
 * object by name and `TerminateJobObject` it — an atomic tree kill
 * that cannot hit a recycled pid.
 *
 * The script travels as `-EncodedCommand` (Base64 UTF-16LE): the
 * command line has a ~32k char limit and quoting a here-string through
 * `cmd`/Node would be fragile. Parameters ride the holder's own
 * environment instead — nothing is interpolated into the script text.
 * `windowsJobControlEncodedCommand` is the matching one-shot control
 * channel: open the named job, re-verify member identity, terminate.
 */

/** Environment variables the holder script reads (set on the spawn). */
export const JOB_HOLDER_ENV_EXE = "A8N_JOB_AE_EXE";
export const JOB_HOLDER_ENV_CHANNEL_DIR = "A8N_JOB_CHANNEL_DIR";
export const JOB_HOLDER_ENV_OWNER_PID = "A8N_JOB_OWNER_PID";
export const JOB_HOLDER_ENV_WATCHDOG_PID = "A8N_JOB_WATCHDOG_PID";

/** Lines the holder prints once the suspended process is born+resumed. */
export const JOB_HOLDER_PID_PREFIX = "A8N_PID=";
export const JOB_HOLDER_JOB_PREFIX = "A8N_JOB=";
export const JOB_HOLDER_BIRTH_PREFIX = "A8N_BIRTH=";
/** Line the holder prints instead of a report when setup fails. */
export const JOB_HOLDER_ERROR_PREFIX = "A8N_ERROR=";
/** Outcome line the job-control helper prints. */
export const JOB_CONTROL_OUTCOME_PREFIX = "A8N_JOB_OUTCOME=";

/** Environment variables the job-control script reads. */
export const JOB_CONTROL_ENV_NAME = "A8N_JOBCTL_NAME";
export const JOB_CONTROL_ENV_PID = "A8N_JOBCTL_PID";
export const JOB_CONTROL_ENV_BIRTH = "A8N_JOBCTL_BIRTH";

export function validJobProof(name: string | undefined, birth: string | undefined): boolean {
  return name !== undefined && /^A8NJob-[0-9a-f]{32}$/.test(name) &&
    birth !== undefined && /^[1-9][0-9]{9,19}$/.test(birth);
}

const JOB_HOLDER_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class A8NJobHolder {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const int JobObjectExtendedLimitInformation = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  static readonly IntPtr JobListAttribute = new IntPtr(0x0002000d); // PROC_THREAD_ATTRIBUTE_JOB_LIST

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int cls, IntPtr info, uint len);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta,
    bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value,
    IntPtr size, IntPtr previous, IntPtr returned);

  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint code);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr hProcess, out long created, out long exited,
    out long kernel, out long user);

  // Win64 layout: STARTUPINFOW is 104 bytes; the attribute-list pointer
  // follows it at offset 104 (total 112). x86 layouts differ — the
  // qualified Windows route is x64 only.
  [StructLayout(LayoutKind.Explicit, Size = 112)]
  struct STARTUPINFOEX {
    [FieldOffset(0)] public uint cb;
    [FieldOffset(104)] public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  static string LastError() {
    return new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()).Message;
  }

  public static System.Threading.Mutex AcquireInstallLock(string exe) {
    string path = System.IO.Path.GetFullPath(exe).ToUpperInvariant();
    string hash;
    using (var sha = System.Security.Cryptography.SHA256.Create())
      hash = BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(path))).Replace("-", "");
    bool created;
    var mutex = new System.Threading.Mutex(true, @"Local\A8NInstall-" + hash, out created);
    if (!created) { mutex.Dispose(); throw new Exception("After Effects install is already owned"); }
    return mutex;
  }

  static void CheckInstall(string exe, int ownPid) {
    foreach (var p in System.Diagnostics.Process.GetProcessesByName("AfterFX")) using (p) {
      if (p.Id == ownPid) continue;
      string image = p.MainModule.FileName;
      if (String.IsNullOrEmpty(image) || String.Equals(System.IO.Path.GetFullPath(image), exe, StringComparison.OrdinalIgnoreCase))
        throw new Exception("conflicting After Effects install");
    }
  }

  public static int Run(string exe, string channelDir) {
    if (IntPtr.Size != 8) {
      Console.Out.WriteLine("A8N_ERROR=the owned-instance job holder requires 64-bit Windows");
      Console.Out.Flush();
      return 1;
    }
    IntPtr job = IntPtr.Zero, envPtr = IntPtr.Zero, infoPtr = IntPtr.Zero;
    IntPtr attrList = IntPtr.Zero, attrValue = IntPtr.Zero;
    bool attrInit = false;
    System.Threading.Mutex installLock = null;
    System.Diagnostics.Process owner = null, watchdog = null;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    string jobName = "A8NJob-" + Guid.NewGuid().ToString("N");
    try {
      owner = System.Diagnostics.Process.GetProcessById(int.Parse(Environment.GetEnvironmentVariable("A8N_JOB_OWNER_PID")));
      watchdog = System.Diagnostics.Process.GetProcessById(int.Parse(Environment.GetEnvironmentVariable("A8N_JOB_WATCHDOG_PID")));
      if (owner.Handle == IntPtr.Zero || watchdog.Handle == IntPtr.Zero) throw new Exception("supervisor handle unavailable");
      exe = System.IO.Path.GetFullPath(exe);
      installLock = AcquireInstallLock(exe);
      CheckInstall(exe, 0);
      job = CreateJobObjectW(IntPtr.Zero, jobName);
      if (job == IntPtr.Zero) throw new Exception("CreateJobObjectW: " + LastError());

      var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      int infoLen = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      infoPtr = Marshal.AllocHGlobal(infoLen);
      Marshal.StructureToPtr(info, infoPtr, false);
      if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, infoPtr, (uint)infoLen))
        throw new Exception("SetInformationJobObject: " + LastError());

      var vars = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) {
        string key = (string)e.Key;
        if (key.StartsWith("A8N_JOB_", StringComparison.OrdinalIgnoreCase)) continue;
        vars[key] = e.Value == null ? "" : e.Value.ToString();
      }
      vars["AE_A8N_RECEIVER_CHANNEL"] = channelDir;
      var sb = new StringBuilder();
      foreach (var kv in vars) { sb.Append(kv.Key); sb.Append('='); sb.Append(kv.Value); sb.Append('\0'); }
      sb.Append('\0');
      byte[] envBytes = Encoding.Unicode.GetBytes(sb.ToString());
      envPtr = Marshal.AllocHGlobal(envBytes.Length);
      Marshal.Copy(envBytes, 0, envPtr, envBytes.Length);

      // PROC_THREAD_ATTRIBUTE_JOB_LIST: the child is assigned to the
      // job BY CreateProcessW — no suspended-unowned window exists even
      // if this holder dies between creation and assignment.
      IntPtr attrSize = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
      if (attrSize.ToInt64() <= 0) throw new Exception("InitializeProcThreadAttributeList sizing: " + LastError());
      attrList = Marshal.AllocHGlobal(attrSize);
      attrValue = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(attrValue, job);
      attrInit = InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize);
      if (!attrInit) throw new Exception("InitializeProcThreadAttributeList: " + LastError());
      if (!UpdateProcThreadAttribute(attrList, 0, JobListAttribute, attrValue,
            new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
        throw new Exception("UpdateProcThreadAttribute(JOB_LIST): " + LastError());

      var si = new STARTUPINFOEX();
      si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.lpAttributeList = attrList;
      // -noerr suppresses After Effects' own startup error UI — the
      // Repair Options modal ("faulty plugins, scripts, extensions, or
      // corrupt preferences… Continue / Start Safe Mode / …") that an
      // unclean-exit relaunch raises before the plug-in loads. The owned
      // instance is unattended and always starts a fresh untitled
      // project, so suppressing it loses nothing — the same role
      // -noerr plays in the macOS open --args launch (#744).
      if (!CreateProcessW(exe, "\"" + exe + "\" -noerr", IntPtr.Zero, IntPtr.Zero, false,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            envPtr, null, ref si, out pi))
        throw new Exception("CreateProcessW: " + LastError());

      // Birth membership is proven before the first instruction runs.
      bool member;
      if (!IsProcessInJob(pi.hProcess, job, out member) || !member) {
        string err = LastError();
        TerminateProcess(pi.hProcess, 1);
        throw new Exception("IsProcessInJob (birth membership): " + err);
      }
      long created, exited, kernel, user;
      if (!GetProcessTimes(pi.hProcess, out created, out exited, out kernel, out user))
        throw new Exception("GetProcessTimes: " + LastError());

      CheckInstall(exe, (int)pi.dwProcessId);
      if (owner.HasExited || watchdog.HasExited) throw new Exception("supervisor exited");
      if (ResumeThread(pi.hThread) != 1) throw new Exception("ResumeThread: " + LastError());
      CloseHandle(pi.hThread);
      pi.hThread = IntPtr.Zero;

      Console.Out.WriteLine("A8N_PID=" + pi.dwProcessId);
      Console.Out.WriteLine("A8N_JOB=" + jobName);
      Console.Out.WriteLine("A8N_BIRTH=" + created);
      Console.Out.Flush();

      uint wait;
      while ((wait = WaitForSingleObject(pi.hProcess, 250)) == 258) {
        if (owner.HasExited || watchdog.HasExited) throw new Exception("supervisor exited");
      }
      if (wait != 0) throw new Exception("WaitForSingleObject: " + LastError());
      return 0;
    } catch (Exception ex) {
      Console.Out.WriteLine("A8N_ERROR=" + ex.Message);
      Console.Out.Flush();
      return 1;
    } finally {
      if (attrInit) DeleteProcThreadAttributeList(attrList);
      if (attrValue != IntPtr.Zero) Marshal.FreeHGlobal(attrValue);
      if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
      if (infoPtr != IntPtr.Zero) Marshal.FreeHGlobal(infoPtr);
      if (job != IntPtr.Zero) CloseHandle(job);
      if (installLock != null) { installLock.ReleaseMutex(); installLock.Dispose(); }
      if (owner != null) owner.Dispose();
      if (watchdog != null) watchdog.Dispose();
    }
  }
}
'@
try {
  Add-Type -TypeDefinition $code
  exit ([A8NJobHolder]::Run($env:A8N_JOB_AE_EXE, $env:A8N_JOB_CHANNEL_DIR))
} catch {
  [Console]::Out.WriteLine("A8N_ERROR=" + $_.Exception.Message)
  exit 1
}
`;

/**
 * One-shot job-control payload: opens the named job, re-verifies that
 * the reported pid is a live member whose kernel creation time matches
 * the birth FILETIME the holder printed, then `TerminateJobObject`s —
 * the whole owned tree dies atomically and a recycled pid can never be
 * the signal target. Prints `A8N_JOB_OUTCOME=<outcome>`.
 */
const JOB_CONTROL_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class A8NJobControl {
  const uint JOB_OBJECT_QUERY = 0x0004;
  const uint JOB_OBJECT_TERMINATE = 0x0008;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const int JobObjectBasicAccountingInformation = 1;
  const uint TERMINATE_CODE = 0x636;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr hJob, int cls, IntPtr info, int len, out int returned);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr hJob, uint code);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr hProcess, out long created, out long exited,
    out long kernel, out long user);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll")]
  static extern void Sleep(uint ms);

  static string LastError() {
    return new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()).Message;
  }

  static int ActiveCount(IntPtr job) {
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: TotalUserTime(8)+
    // TotalKernelTime(8)+ThisPeriodTotalUserTime(8)+
    // ThisPeriodTotalKernelTime(8)+TotalPageFaultCount(4)+
    // TotalProcesses(4)+ActiveProcesses(4)+TotalTerminatedProcesses(4)
    IntPtr buf = Marshal.AllocHGlobal(48);
    try {
      int returned;
      if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, buf, 48, out returned))
        throw new Exception("QueryInformationJobObject(accounting): " + LastError());
      return Marshal.ReadInt32(buf, 40);
    } finally { Marshal.FreeHGlobal(buf); }
  }

  static bool MemberIdentityMatches(IntPtr job, uint pid, long birthFileTime) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return false;
    try {
      bool member;
      long created, exited, kernel, user;
      return IsProcessInJob(h, job, out member) && member &&
        GetProcessTimes(h, out created, out exited, out kernel, out user) && created == birthFileTime;
    } finally { CloseHandle(h); }
  }

  public static int Run(string name, uint pid, string birthFileTime) {
    IntPtr job = IntPtr.Zero;
    try {
      job = OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, false, name);
      if (job == IntPtr.Zero) {
        if (Marshal.GetLastWin32Error() != 2) throw new Exception("OpenJobObjectW: " + LastError());
        // The job object is gone — its last handle closed, which under
        // KILL_ON_JOB_CLOSE already reaped every member.
        Console.Out.WriteLine("A8N_JOB_OUTCOME=already-gone");
        Console.Out.Flush();
        return 0;
      }
      if (ActiveCount(job) == 0) {
        Console.Out.WriteLine("A8N_JOB_OUTCOME=already-gone");
        Console.Out.Flush();
        return 0;
      }
      long birth = 0;
      bool hasBirth = birthFileTime.Length > 0 && Int64.TryParse(birthFileTime, out birth);
      if (!hasBirth || !MemberIdentityMatches(job, pid, birth)) {
        Console.Out.WriteLine("A8N_JOB_OUTCOME=identity-lost");
        Console.Out.Flush();
        return 0;
      }
      if (!TerminateJobObject(job, TERMINATE_CODE))
        throw new Exception("TerminateJobObject: " + LastError());
      // The kill is atomic; poll the accounting until the census is 0.
      var elapsed = System.Diagnostics.Stopwatch.StartNew();
      while (elapsed.ElapsedMilliseconds < 8000) {
        if (ActiveCount(job) == 0) {
          Console.Out.WriteLine("A8N_JOB_OUTCOME=terminated");
          Console.Out.Flush();
          return 0;
        }
        Sleep(100);
      }
      Console.Out.WriteLine("A8N_JOB_OUTCOME=still-running");
      Console.Out.Flush();
      return 0;
    } catch (Exception ex) {
      Console.Out.WriteLine("A8N_JOB_OUTCOME=error:" + ex.Message);
      Console.Out.Flush();
      return 1;
    } finally {
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }
}
'@
try {
  Add-Type -TypeDefinition $code
  $name = $env:A8N_JOBCTL_NAME
  $pidNum = [uint32]::Parse($env:A8N_JOBCTL_PID)
  $birth = $env:A8N_JOBCTL_BIRTH
  if ([string]::IsNullOrEmpty($birth)) { $birth = '' }
  exit ([A8NJobControl]::Run($name, $pidNum, $birth))
} catch {
  [Console]::Out.WriteLine("A8N_JOB_OUTCOME=error:" + $_.Exception.Message)
  exit 1
}
`;

/**
 * The `-EncodedCommand` payload for `powershell.exe`. UTF-16LE Base64 is
 * the only encoding Windows PowerShell accepts for this flag; the
 * caller passes the executable and channel root through the holder's
 * environment (`JOB_HOLDER_ENV_*`), never through the script text.
 */
export function windowsJobHolderEncodedCommand(): string {
  return Buffer.from(JOB_HOLDER_PS1, "utf16le").toString("base64");
}

/** The `-EncodedCommand` payload for the one-shot job-control helper. */
export function windowsJobControlEncodedCommand(): string {
  return Buffer.from(JOB_CONTROL_PS1, "utf16le").toString("base64");
}
