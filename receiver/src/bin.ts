#!/usr/bin/env node
// The `needwing-receiver` executable: signals stop `run` cleanly (the host child is closed); a second one exits at once.

import { runCli } from "./cli.js";

const controller = new AbortController();
let interrupts = 0;
const onSignal = (): void => {
  interrupts += 1;
  if (interrupts > 1) process.exit(130);
  controller.abort();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

process.exitCode = await runCli(process.argv.slice(2), { signal: controller.signal });
