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
 *  1. creates a Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
 *  2. starts AfterFX.exe with `CreateProcessW` in `CREATE_SUSPENDED`
 *     state and an explicit environment block carrying
 *     `AE_A8N_RECEIVER_CHANNEL` — the plug-in's channel root,
 *  3. assigns the suspended process to the job BEFORE its first
 *     instruction runs, so no child can ever exist outside the job
 *     (job members' children join the job; breakaway is not allowed),
 *  4. resumes the main thread, prints `A8N_PID=<pid>` for the caller's
 *     census attribution, then waits on the process handle.
 *
 * Job lifetime IS the reclaim contract: the job object dies when its
 * last handle closes, and `KILL_ON_JOB_CLOSE` then terminates every
 * remaining member — the AE tree, not just the main pid. The holder
 * keeps the only handle and exits when AE exits, so a normal quit also
 * reaps stragglers. If the holder itself dies (crash, kill), the same
 * close fires — a dead holder can never leave an owned AE behind.
 * Terminating the owned pid therefore only has to kill the main
 * process: the holder's wait returns, it exits, the job closes, and
 * the tree is reaped by the OS.
 *
 * The script travels as `-EncodedCommand` (Base64 UTF-16LE): the
 * command line has a ~32k char limit and quoting a here-string through
 * `cmd`/Node would be fragile. Parameters ride the holder's own
 * environment instead — nothing is interpolated into the script text.
 */

/** Environment variables the holder script reads (set on the spawn). */
export const JOB_HOLDER_ENV_EXE = "A8N_JOB_AE_EXE";
export const JOB_HOLDER_ENV_CHANNEL_DIR = "A8N_JOB_CHANNEL_DIR";

/** Line the holder prints once the suspended process is assigned+resumed. */
export const JOB_HOLDER_PID_PREFIX = "A8N_PID=";
/** Line the holder prints instead of a pid when setup fails. */
export const JOB_HOLDER_ERROR_PREFIX = "A8N_ERROR=";

const JOB_HOLDER_PS1 = String.raw`$ErrorActionPreference = 'Stop'
$code = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class A8NJobHolder {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
  const int JobObjectExtendedLimitInformation = 9;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint INFINITE = 0xFFFFFFFF;

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr hJob, int cls, IntPtr info, uint len);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta,
    bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOW si, out PROCESS_INFORMATION pi);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint code);

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFOW {
    public uint cb;
    public IntPtr lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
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

  public static int Run(string exe, string channelDir) {
    IntPtr job = IntPtr.Zero, envPtr = IntPtr.Zero, infoPtr = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      job = CreateJobObjectW(IntPtr.Zero, null);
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

      var si = new STARTUPINFOW();
      si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOW));
      // -noerr suppresses After Effects' own startup error UI — the
      // Repair Options modal ("faulty plugins, scripts, extensions, or
      // corrupt preferences… Continue / Start Safe Mode / …") that an
      // unclean-exit relaunch raises before the plug-in loads. The owned
      // instance is unattended and always starts a fresh untitled
      // project, so suppressing it loses nothing — the same role
      // -noerr plays in the macOS open --args launch (#744).
      if (!CreateProcessW(exe, "\"" + exe + "\" -noerr", IntPtr.Zero, IntPtr.Zero, false,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, envPtr, null, ref si, out pi))
        throw new Exception("CreateProcessW: " + LastError());

      if (!AssignProcessToJobObject(job, pi.hProcess)) {
        string err = LastError();
        TerminateProcess(pi.hProcess, 1);
        throw new Exception("AssignProcessToJobObject: " + err);
      }
      ResumeThread(pi.hThread);
      CloseHandle(pi.hThread);
      pi.hThread = IntPtr.Zero;

      Console.Out.WriteLine("A8N_PID=" + pi.dwProcessId);
      Console.Out.Flush();

      WaitForSingleObject(pi.hProcess, INFINITE);
      return 0;
    } catch (Exception ex) {
      Console.Out.WriteLine("A8N_ERROR=" + ex.Message);
      Console.Out.Flush();
      return 1;
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
      if (infoPtr != IntPtr.Zero) Marshal.FreeHGlobal(infoPtr);
      if (job != IntPtr.Zero) CloseHandle(job);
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
 * The `-EncodedCommand` payload for `powershell.exe`. UTF-16LE Base64 is
 * the only encoding Windows PowerShell accepts for this flag; the
 * caller passes the executable and channel root through the holder's
 * environment (`JOB_HOLDER_ENV_*`), never through the script text.
 */
export function windowsJobHolderEncodedCommand(): string {
  return Buffer.from(JOB_HOLDER_PS1, "utf16le").toString("base64");
}
