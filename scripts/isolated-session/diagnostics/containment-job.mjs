#!/usr/bin/env node
// Keep the retired payload path inert even when invoked directly.
process.exitCode = 1;
process.stderr.write("BLOCKED: the containment workload has no qualified outer execution boundary.\n");
