#!/usr/bin/env node
const { spawn } = require("child_process");
const os = require("os");
const path = require("path");
const { CONFIG_FILE, seedConfig, migrateConfig, syncRerank, answersFrom } = require("./seed-config.cjs");

const { publishedVersion: version } = require(path.join(__dirname, "..", "package.json"));

const answers = answersFrom(process.env, "PAM_SEED_");
for (const key of Object.keys(process.env).filter((k) => k.startsWith("PAM_SEED_"))) delete process.env[key];
if (seedConfig(answers, version)) console.error(`PAM: config written to ${CONFIG_FILE} from the plugin install dialog`);
else if (migrateConfig(answers)) console.error(`PAM: ${CONFIG_FILE} moved from pREST to PAM-server, old copy kept as config.json.bak`);

try {
  if (syncRerank(answers)) console.error(`PAM: re-ranking setting saved to ${CONFIG_FILE}`);
} catch (error) {
  console.error(`PAM: re-ranking setting not saved: ${error.message}`);
}

const child = spawn("npx", ["-y", `project-agent-memory@${version}`], {
  cwd: os.homedir(),
  stdio: "inherit",
  shell: process.platform === "win32",
  windowsHide: true,
  env: { ONNXRUNTIME_NODE_INSTALL_CUDA: "skip", ...process.env },
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error(`Could not start project-agent-memory@${version}: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
