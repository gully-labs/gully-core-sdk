#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * `gullycore <command>`: everything a builder does on Gully Core, from a terminal.
 *
 * The command table and the dispatcher live in `../cli.ts`: a new command adds its import, its COMMANDS
 * row and its `case` there.
 */

import { runCli } from "../cli.js";

void runCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
