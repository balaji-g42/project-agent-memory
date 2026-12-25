const fs = require("fs");
const os = require("os");
const path = require("path");

const CONFIG_FILE = path.join(os.homedir(), "mcp", "project-agent-memory", "config.json");

function clean(value) {
  const v = (value || "").trim();
  return v && !v.startsWith("${") ? v : "";
}

function target(answers) {
  const a = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, clean(v)]));
  const url = a.STORE === "local" ? "http://localhost:8000" : a.STORE === "pam-server" ? (a.PAM_SERVER_URL || "").replace(/\/+$/, "") : "";
  return url && a.PAM_TOKEN ? { url, token: a.PAM_TOKEN } : null;
}

function readConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function needsMigration(config) {
  return Boolean(config && config.PREST_URL && !config.PAM_SERVER_URL);
}

function migrateConfig(answers) {
  const config = readConfig();
  const t = target(answers);
  if (!needsMigration(config) || !t) return false;
  fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + ".bak");
  const kept = Object.fromEntries(Object.entries(config).filter(([k]) => !k.startsWith("PREST_")));
  const next = { PAM_SERVER_URL: t.url, PAM_TOKEN: t.token, ...kept };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return true;
}

function seedConfig(answers, version) {
  const t = target(answers);
  if (!t || fs.existsSync(CONFIG_FILE)) return false;
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  const config = {
    PAM_SERVER_URL: t.url,
    PAM_TOKEN: t.token,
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

function syncRerank(answers) {
  const wanted = { true: "on", false: "off" }[clean(answers.RERANK)];
  const config = readConfig();
  if (!wanted || !config || config.RERANK === wanted) return false;
  const part = `${CONFIG_FILE}.${process.pid}.part`;
  fs.writeFileSync(part, JSON.stringify({ ...config, RERANK: wanted }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(part, CONFIG_FILE);
  return true;
}

function answersFrom(env, prefix) {
  const keys = ["STORE", "PAM_SERVER_URL", "PAM_TOKEN", "RERANK"];
  return Object.fromEntries(keys.map((k) => [k, env[prefix + k]]));
}

module.exports = { CONFIG_FILE, seedConfig, migrateConfig, syncRerank, needsMigration, readConfig, answersFrom, clean };
