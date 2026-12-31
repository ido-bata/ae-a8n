// Synthetic owned-job target for scripts/jobholder.mjs (#730 qualification).
//
// Compiled to `<fixture>\Support Files\AfterFX.exe` and launched through the
// real product path: the job holder's CreateProcessW carries no arguments,
// so the root mode comes from A8N_FIXTURE_MODE and children get theirs from
// argv. Every mode ends in an infinite sleep; the only outputs are ready
// marker files under A8N_FIXTURE_DIR (argv[1] wins for WMI-spawned escapees,
// which do not inherit our environment block).
//
// Modes (argv[0], or A8N_FIXTURE_MODE for the root):
//   tree     - spawn "child", which spawns "grandchild"; all sleep.
//   escape   - spawn the same in-job tree AND a Win32_Process.Create
//              escapee, which the WMI service parents outside the Job.
//   child    - spawn "grandchild", sleep.
//   grandchild / escapee - sleep only.

using System;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Threading;

public static class A8NJobTarget {
  static string Dir;
  static string Self;

  static void Ready(string mode) {
    Directory.CreateDirectory(Dir);
    File.WriteAllText(
      Path.Combine(Dir, mode + "-" + Process.GetCurrentProcess().Id + ".ready"),
      Process.GetCurrentProcess().Id.ToString());
  }

  static int SpawnInJob(string mode) {
    var psi = new ProcessStartInfo(Self, "\"" + mode + "\" \"" + Dir + "\"") {
      UseShellExecute = false,
    };
    return Process.Start(psi).Id;
  }

  static int SpawnEscapee() {
    using (var mc = new ManagementClass("Win32_Process")) {
      var ins = mc.GetMethodParameters("Create");
      ins["CommandLine"] = "\"" + Self + "\" \"escapee\" \"" + Dir + "\"";
      ins["CurrentDirectory"] = Dir;
      var outs = mc.InvokeMethod("Create", ins, null);
      return Convert.ToInt32(outs["ProcessId"]);
    }
  }

  public static int Main(string[] args) {
    Self = Process.GetCurrentProcess().MainModule.FileName;
    Dir = args.Length > 1 ? args[1]
        : Environment.GetEnvironmentVariable("A8N_FIXTURE_DIR") ?? ".";
    var mode = args.Length > 0 ? args[0]
        : Environment.GetEnvironmentVariable("A8N_FIXTURE_MODE") ?? "tree";
    Ready(mode);
    try {
      if (mode == "tree" || mode == "escape") {
        SpawnInJob("child");
      } else if (mode == "child") {
        SpawnInJob("grandchild");
      }
      if (mode == "escape") {
        SpawnEscapee();
      }
    } catch {
      // A failed spawn still leaves this process sleeping; the census
      // count simply never reaches the expected tree size.
    }
    Thread.Sleep(Timeout.Infinite);
    return 0;
  }
}
