#!/usr/bin/env node
import { closeDatabaseOnExit } from "./app";
import { runProgram } from "./cli/program";

closeDatabaseOnExit();
try {
  process.exitCode = await runProgram();
} catch {
  // Never serialize a raw exception or credential at the process boundary.
  console.error("Immich Album Downloader could not start. Check configuration and runtime.");
  process.exitCode = 1;
}
