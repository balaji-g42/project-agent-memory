const fs = require("fs");
const os = require("os");
const path = require("path");

const CONFIG_FILE = path.join(os.homedir(), "mcp", "project-agent-memory", "config.json");

function clean(value) {
  const v = (value || "").trim();
  return v && !v.startsWith("${") ? v : "";
}

function seedConfig(answers, version) {
  const a = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, clean(v)]));
  if (a.STORE !== "cloud" || !a.PREST_URL || !a.PREST_JWT_KEY || fs.existsSync(CONFIG_FILE)) return false;
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const config = {
    MEMORY_BACKEND: "postgres",
    PREST_URL: a.PREST_URL,
    PREST_JWT_KEY: a.PREST_JWT_KEY,
    PREST_DATABASE: a.PREST_DATABASE || "memory",
    PREST_REGISTER_ADMIN: a.PREST_ADMIN || "admin",
    MODE: "plugin",
    PAM_VERSION: version,
  };
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  return true;
}

function answersFrom(env, prefix) {
  const keys = ["STORE", "PREST_URL", "PREST_JWT_KEY", "PREST_DATABASE", "PREST_ADMIN"];
  return Object.fromEntries(keys.map((k) => [k, env[prefix + k]]));
}

module.exports = { CONFIG_FILE, seedConfig, answersFrom, clean };
