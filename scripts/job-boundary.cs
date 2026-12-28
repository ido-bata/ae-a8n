// Windows PowerShell 5.1 / C# 5. The owner process is separate from both
// the controller and the fixed sleeper. No externally supplied handles.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class SyntheticJob
{
    const int T = 2000, D = 5000, ForceAt = T - 100;
    const uint KillOnJobClose = 0x2000;
    const uint CreateSuspended = 4, ExtendedStartupInfoPresent = 0x80000, CreateNoWindow = 0x08000000;
    const uint TerminationCode = 0x636;
    static readonly IntPtr JobList = new IntPtr(0x0002000d); // PROC_THREAD_ATTRIBUTE_JOB_LIST

    // Win64 ABI. All unspecified startup and limit fields must be zero.
    [StructLayout(LayoutKind.Explicit, Size = 112)]
    struct StartupInfoEx {
        [FieldOffset(0)] public int cb;
        [FieldOffset(104)] public IntPtr attributes;
    }
    [StructLayout(LayoutKind.Explicit, Size = 144)]
    struct ExtendedLimits {
        [FieldOffset(16)] public uint flags;
    }
    [StructLayout(LayoutKind.Explicit, Size = 48)]
    struct BasicAccounting {
        [FieldOffset(40)] public uint active;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }

    const string Kernel = "kernel32.dll";
    [DllImport(Kernel, SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport(Kernel)]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(Kernel, CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool CreateProcessW(string image, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory,
        ref StartupInfoEx startup, out ProcessInfo child);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetProcessTimes(IntPtr process, out long created, out long exited,
        out long kernel, out long user);
    [DllImport(Kernel, SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out BasicAccounting info,
        int size, out int returned);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport(Kernel, SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static void CreateSleeper(IntPtr job, ref ProcessInfo child) {
        string image = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
        var command = new StringBuilder("\"" + image +
            "\" -NoProfile -NonInteractive -Command \"[System.Threading.Thread]::Sleep(30000)\"");
        CreateMember(job, image, command, Environment.SystemDirectory, ref child);
    }

    static void CreateMember(IntPtr job, string image, StringBuilder command, string directory, ref ProcessInfo child) {
        IntPtr bytes = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
        Check(Marshal.GetLastWin32Error() == 122 && bytes.ToInt64() > 0); // ERROR_INSUFFICIENT_BUFFER
        IntPtr list = Marshal.AllocHGlobal(bytes);
        IntPtr value = IntPtr.Zero;
        bool initialized = false;
        try {
            value = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(value, job);
            initialized = InitializeProcThreadAttributeList(list, 1, 0, ref bytes);
            Check(initialized);
            Check(UpdateProcThreadAttribute(list, 0, JobList, value, new IntPtr(IntPtr.Size),
                IntPtr.Zero, IntPtr.Zero));
            var startup = new StartupInfoEx { cb = Marshal.SizeOf(typeof(StartupInfoEx)), attributes = list };
            // Assignment is part of creation, not a race against owner death.
            Check(CreateProcessW(image, command, IntPtr.Zero, IntPtr.Zero, false,
                CreateSuspended | ExtendedStartupInfoPresent | CreateNoWindow,
                IntPtr.Zero, directory, ref startup, out child));
        } finally {
            if (initialized) DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(value);
            Marshal.FreeHGlobal(list);
        }
    }

    public sealed class Evidence {
        public uint pid;
        public string startFileTime;
        public int tMs = T, dMs = D;
        public long resumedMs, forcedMs, zeroMs;
        public long frequency, armedTicks, resumedTicks, requestTicks, returnedTicks, zeroTicks;
        public bool terminated;
        public uint active;
#if MANAGED_FAKE_TEST
        public uint peak, exitCode, residualAtForce, helperPid;
        public long helperStart;
#endif
    }

    // This task owns the last Job handle. Even a stalled ResumeThread cannot
    // delay its force/census loop. It never reads controller or target output.
    static Evidence Enforce(IntPtr job, Stopwatch clock, ManualResetEvent armed) {
        try {
            long armedAt = clock.ElapsedTicks;
            armed.Set();
            long remaining;
            while ((remaining = ForceAt - clock.ElapsedMilliseconds) > 0) Thread.Sleep((int)remaining);
            long requested = clock.ElapsedTicks;
            bool terminated = TerminateJobObject(job, TerminationCode);
            long returnedAt = clock.ElapsedTicks;
            Check(terminated);
            BasicAccounting info;
            int size = Marshal.SizeOf(typeof(BasicAccounting)), returned;
            for (;;) {
                Check(QueryInformationJobObject(job, 1, out info, size, out returned));
                if (returned != size) throw new InvalidOperationException("Partial Job census");
                long observed = clock.ElapsedTicks;
                if (observed >= D * Stopwatch.Frequency / 1000) throw new TimeoutException("Job closure unknown by D");
                if (info.active == 0)
                    return new Evidence {
                        frequency = Stopwatch.Frequency, armedTicks = armedAt,
                        requestTicks = requested, returnedTicks = returnedAt, zeroTicks = observed,
                        terminated = terminated, forcedMs = requested * 1000 / Stopwatch.Frequency,
                        zeroMs = observed * 1000 / Stopwatch.Frequency, active = info.active
                    };
                Thread.Sleep(10);
            }
        } finally {
            Check(CloseHandle(job));
        }
    }

#if MANAGED_FAKE_TEST
    [DllImport(Kernel, SetLastError = true, EntryPoint = "QueryInformationJobObject")]
    static extern bool QueryMembers(IntPtr job, int kind, IntPtr info, int size, out int returned);

    static string Members(IntPtr job) {
        IntPtr buffer = Marshal.AllocHGlobal(520);
        try {
            int returned;
            Check(QueryMembers(job, 3, buffer, 520, out returned));
            int count = Marshal.ReadInt32(buffer, 4);
            if (count < 1 || count > 64 || Marshal.ReadInt32(buffer) != count)
                throw new InvalidOperationException("Incomplete membership");
            var identities = new string[count];
            for (int i = 0; i < count; i++) {
                int pid = Marshal.ReadInt32(buffer, 8 + 8 * i);
                using (var p = Process.GetProcessById(pid)) {
                    bool member;
                    Check(IsProcessInJob(p.Handle, job, out member));
                    if (!member) throw new InvalidOperationException("Lost member");
                    identities[i] = p.ProcessName + ":" + pid + ":" + p.StartTime.ToFileTimeUtc();
                }
            }
            Array.Sort(identities, StringComparer.Ordinal);
            return String.Join(",", identities);
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    // This process owns the only inner handle. The enclosing test Job
    // observes its descendants without keeping the inner Job alive.
    public static void LoseOwner(bool freeze) {
        var child = new ProcessInfo();
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero);
        try {
            var limits = new ExtendedLimits { flags = KillOnJobClose };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            CreateSleeper(job, ref child);
            bool member;
            Check(IsProcessInJob(child.process, job, out member));
            if (!member || ResumeThread(child.thread) != 1) throw new InvalidOperationException("No inner fixture");
            Thread.Sleep(500);
            uint code;
            Check(GetExitCodeProcess(child.process, out code));
            if (code != 259) throw new InvalidOperationException("Fixture ended early");
            File.WriteAllText("inner-ready", child.pid.ToString());
            if (freeze) Thread.Sleep(30000);
            Environment.Exit(41);
        } finally {
            CloseHandle(job);
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) CloseHandle(child.process);
        }
    }

    static uint Census(IntPtr job) {
        BasicAccounting info;
        int size = Marshal.SizeOf(typeof(BasicAccounting)), returned;
        Check(QueryInformationJobObject(job, 1, out info, size, out returned));
        if (returned != size) throw new InvalidOperationException("Incomplete accounting");
        return info.active;
    }

    static void ObserveAttempts(IntPtr job, IntPtr manager, string directory, Stopwatch clock, int stop) {
        string initial = Path.Combine(directory, "manager.ready");
        while (!File.Exists(initial)) {
            if (clock.ElapsedMilliseconds >= stop || Census(job) == 0) return;
            Thread.Sleep(5);
        }
        string baseline = Members(job);
        string[] members = baseline.Split(',');
        if (members.Length > 2 || (members.Length == 2 && !members[0].StartsWith("conhost:")) ||
            !members[members.Length - 1].StartsWith("node:" + File.ReadAllText(initial) + ":"))
            throw new InvalidOperationException("Unexpected baseline " + baseline);
        File.WriteAllText(initial + ".tmp", baseline);
        File.Move(initial + ".tmp", initial + ".receipt");
        foreach (string label in new [] { "A", "B", "C" }) {
            foreach (string phase in new [] { "audit", "qualify" }) {
                string path = Path.Combine(directory, label + "." + phase);
                while (!File.Exists(path)) {
                    if (clock.ElapsedMilliseconds >= stop || Census(job) == 0) return;
                    Thread.Sleep(5);
                }
                string scope = File.ReadAllText(path);
                uint code;
                long observed = clock.ElapsedMilliseconds;
                while (Census(job) != members.Length && clock.ElapsedMilliseconds < Math.Min(stop, observed + 500))
                    Thread.Sleep(5);
                Check(GetExitCodeProcess(manager, out code));
                if (code != 259 || Members(job) != baseline) throw new InvalidOperationException("Owned residual: " + Members(job));
                File.WriteAllText(path + ".tmp", scope + "|" + Stopwatch.GetTimestamp());
                File.Move(path + ".tmp", path + ".receipt");
            }
        }
    }

    // Test assembly only. The production sleeper entry never accepts a command.
    public static Evidence RunManagedFixture(string node, string directory) {
        string mode = Environment.GetEnvironmentVariable("FIXTURE_MODE");
        bool chain = mode == "chain";
        int stop = chain ? 41000 : 11500, deadline = chain ? 45000 : 15000;
        var clock = Stopwatch.StartNew();
        var child = new ProcessInfo();
        var helper = new ProcessInfo();
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero);
        try {
            var limits = new ExtendedLimits { flags = KillOnJobClose };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            if (mode == "loss" || mode == "freeze") {
                string shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
                CreateMember(job, shell, new StringBuilder("\"" + shell + "\" -NoProfile -NonInteractive -File inner.ps1"), directory, ref child);
            } else {
                CreateMember(job, node, new StringBuilder("\"" + node + "\" manager.mjs"), directory, ref child);
            }
            bool member;
            Check(IsProcessInJob(child.process, job, out member));
            if (!member) throw new InvalidOperationException("Uncontained manager");
            long created, exited, kernel, user;
            Check(GetProcessTimes(child.process, out created, out exited, out kernel, out user));
            var result = new Evidence { pid = child.pid, startFileTime = created.ToString(),
                tMs = stop + 500, dMs = deadline, frequency = Stopwatch.Frequency };
            if (Environment.GetEnvironmentVariable("FIXTURE_MODE") == "death") {
                CreateSleeper(job, ref helper);
                Check(IsProcessInJob(helper.process, job, out member));
                if (!member) throw new InvalidOperationException("Uncontained sibling");
                result.helperPid = helper.pid;
                Check(GetProcessTimes(helper.process, out result.helperStart, out exited, out kernel, out user));
            }
            using (var armed = new ManualResetEvent(false)) {
                var monitor = Task.Factory.StartNew(() => {
                    result.armedTicks = clock.ElapsedTicks;
                    armed.Set();
                    int size = Marshal.SizeOf(typeof(BasicAccounting)), returned;
                    for (;;) {
                        BasicAccounting info;
                        Check(QueryInformationJobObject(job, 1, out info, size, out returned));
                        if (returned != size || clock.ElapsedMilliseconds >= deadline)
                            throw new TimeoutException("Job closure unknown");
                        result.active = info.active;
                        result.peak = Math.Max(result.peak, info.active);
                        if (info.active == 0) { result.zeroTicks = clock.ElapsedTicks; return; }
                        if (!result.terminated && clock.ElapsedMilliseconds >= stop) {
                            result.residualAtForce = info.active;
                            result.requestTicks = clock.ElapsedTicks;
                            Check(TerminateJobObject(job, TerminationCode));
                            result.returnedTicks = clock.ElapsedTicks;
                            result.terminated = true;
                        }
                        Thread.Sleep(10);
                    }
                }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                if (!armed.WaitOne(1500) || clock.ElapsedMilliseconds >= 2000 || ResumeThread(child.thread) != 1)
                    throw new InvalidOperationException("Preparation deadline exceeded");
                if (helper.thread != IntPtr.Zero && ResumeThread(helper.thread) != 1)
                    throw new InvalidOperationException("Sibling launch failed");
                result.resumedTicks = clock.ElapsedTicks;
                if (chain) ObserveAttempts(job, child.process, directory, clock, stop);
                if (!monitor.Wait(Math.Max(0, deadline - (int)clock.ElapsedMilliseconds)))
                    throw new TimeoutException("Monitor did not finish");
                Check(GetExitCodeProcess(child.process, out result.exitCode));
                if (helper.process != IntPtr.Zero) {
                    uint code;
                    Check(GetExitCodeProcess(helper.process, out code));
                    if (code != TerminationCode) throw new InvalidOperationException("Sibling not forcibly stopped");
                }
                return result;
            }
        } finally {
            Check(CloseHandle(job));
            if (helper.thread != IntPtr.Zero) Check(CloseHandle(helper.thread));
            if (helper.process != IntPtr.Zero) Check(CloseHandle(helper.process));
            if (child.thread != IntPtr.Zero) Check(CloseHandle(child.thread));
            if (child.process != IntPtr.Zero) Check(CloseHandle(child.process));
        }
    }
#endif

    public static Evidence Run() {
        if (IntPtr.Size != 8 || Environment.OSVersion.Platform != PlatformID.Win32NT)
            throw new PlatformNotSupportedException();
        // NULL security attributes: non-inheritable. Unnamed, no breakaway flags.
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        Check(job != IntPtr.Zero);
        var child = new ProcessInfo();
        Task<Evidence> enforcer = null;
        try {
            var limits = new ExtendedLimits { flags = KillOnJobClose };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            var clock = Stopwatch.StartNew();
            CreateSleeper(job, ref child);
            bool member;
            Check(IsProcessInJob(child.process, job, out member));
            if (!member) throw new InvalidOperationException("Job membership not confirmed");
            long created, exited, kernel, user;
            Check(GetProcessTimes(child.process, out created, out exited, out kernel, out user));

            using (var armed = new ManualResetEvent(false)) {
                enforcer = Task.Factory.StartNew(() => Enforce(job, clock, armed),
                    CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
                if (!armed.WaitOne(ForceAt) || clock.ElapsedMilliseconds >= ForceAt || ResumeThread(child.thread) != 1)
                    throw new InvalidOperationException("Suspended launch refused");
            }
            long resumedTicks = clock.ElapsedTicks;
            long resumed = resumedTicks * 1000 / Stopwatch.Frequency;
            long budget = D - resumed;
            if (budget <= 0 || !enforcer.Wait((int)budget))
                throw new TimeoutException("Job closure not received by D");
            Evidence result = enforcer.Result;
            uint code;
            Check(GetExitCodeProcess(child.process, out code));
            if (code != TerminationCode || resumed >= T)
                throw new InvalidOperationException("Synthetic timeout not demonstrated");
            result.pid = child.pid;
            result.startFileTime = created.ToString();
            result.resumedMs = resumed;
            result.resumedTicks = resumedTicks;
            return result;
        } finally {
            // Last-handle close also kills the population on every failure.
            bool closed = enforcer != null || CloseHandle(job);
            if (child.thread != IntPtr.Zero) closed &= CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) closed &= CloseHandle(child.process);
            Check(closed);
        }
    }
}
