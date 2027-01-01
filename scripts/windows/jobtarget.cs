// Synthetic owned-job target for scripts/jobholder.mjs (#730 qualification).
//
// Compiled to `<fixture>\Support Files\AfterFX.exe` and launched through the
// real product path. The holder passes -noerr; the root mode comes from
// A8N_FIXTURE_MODE and children get theirs from argv. Root waits for a
// PID-specific go file after attribution before spawning its tree.
//
// Modes (argv[0], or A8N_FIXTURE_MODE for the root):
//   root     - spawn "child", which spawns "grandchild".
//   child    - spawn "grandchild".
//   grandchild / escapee - wait only.
// Every process exits within 90 seconds; escapees exit within 15 seconds.

using System;
using System.Diagnostics;
using System.IO;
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

  public static int Main(string[] args) {
    var elapsed = Stopwatch.StartNew();
    Self = Process.GetCurrentProcess().MainModule.FileName;
    Dir = args.Length > 1 ? args[1]
        : Environment.GetEnvironmentVariable("A8N_FIXTURE_DIR") ?? ".";
    bool root = args.Length == 0 || String.Equals(args[0], "-noerr", StringComparison.OrdinalIgnoreCase);
    var mode = !root ? args[0]
        : Environment.GetEnvironmentVariable("A8N_FIXTURE_MODE") ?? "tree";
    Ready(mode);
    try {
      if (root) {
        string go = Path.Combine(Dir, "go-" + Process.GetCurrentProcess().Id);
        while (!File.Exists(go) && elapsed.ElapsedMilliseconds < 30000) Thread.Sleep(100);
        if (!File.Exists(go)) return 1;
        SpawnInJob("child");
      } else if (mode == "child") {
        SpawnInJob("grandchild");
      }
    } catch {
      return 1;
    }
    long limit = mode == "escapee" ? 15000 : 89000;
    while (elapsed.ElapsedMilliseconds < limit) Thread.Sleep(100);
    return 0;
  }
}
