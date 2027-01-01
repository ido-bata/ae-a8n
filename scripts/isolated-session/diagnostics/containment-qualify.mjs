#!/usr/bin/env node
// A login and a PGID watchdog do not contain the diagnostic itself.
process.exitCode = 1;
process.stderr.write("BLOCKED: containment qualification requires an independent non-escape boundary and bounded cleanup.\n");
