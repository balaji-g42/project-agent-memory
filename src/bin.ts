#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const firstRun = process.argv.length === 2 && process.stdin.isTTY &&
    !fs.existsSync(path.join(os.homedir(), "mcp", "project-agent-memory", "config.json"));

if (process.argv[2] === "setup" || firstRun) {
    const { setup } = await import("./setup.js");
    setup(process.argv.slice(3)).catch((error) => {
        console.error(`\nSetup failed: ${(error as Error).message}`);
        process.exit(1);
    });
} else {
    await import("./index.js");
}
