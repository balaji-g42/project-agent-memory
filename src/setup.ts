import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { claudeLoginEmail } from "./identity.js";

type Env = Record<string, string>;
type Opts = Record<string, string | boolean>;

const PKG_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));
const VERSION: string = PKG.publishedVersion || PKG.version;
const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, ".claude");
const CLAUDE_JSON = path.join(HOME, ".claude.json");
const SETTINGS = path.join(CLAUDE_DIR, "settings.json");
const CONFIG_DIR = path.join(HOME, "mcp", "project-agent-memory");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const HOOK_DEST = path.join(CLAUDE_DIR, "hooks", "pam-inject.cjs");
const STAMP = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

const SERVER_KEY = "mem";
const LEGACY_KEYS = ["memory-qdrant-mcp", "memory", "pam", SERVER_KEY];
const PLUGIN_ID = "pam@balaji-g42";
const MARKETPLACE = "balaji-g42/project-agent-memory";
const CHECK_PROJECT = "__pam_setup_check";
const BOOL_FLAGS = ["yes", "replace-memory", "modify"];
const VALUE_FLAGS = ["target", "prest-url", "prest-jwt-key", "prest-database", "prest-admin", "pam-server-url", "pam-token", "pam-email"];
const MODIFY_KEYS: Env = {
    "pam-server-url": "PAM_SERVER_URL",
    "pam-token": "PAM_TOKEN",
    "pam-email": "PAM_EMAIL",
    "prest-url": "PREST_URL",
    "prest-jwt-key": "PREST_JWT_KEY",
    "prest-database": "PREST_DATABASE",
    "prest-admin": "PREST_REGISTER_ADMIN"
};
const PLUGIN_OPTIONS: Env = {
    memory_backend: "MEMORY_BACKEND",
    qdrant_url: "QDRANT_URL",
    qdrant_api_key: "QDRANT_API_KEY",
    postgres_url: "POSTGRES_URL",
    postgres_password: "POSTGRES_PASSWORD"
};

let opts: Opts = {};
let rl: Interface | null = null;

function log(msg: string) {
    console.log(`  ${msg}`);
}

export function parseArgs(argv: string[]): Opts {
    const out: Opts = {};
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i].replace(/^--/, "");
        if (BOOL_FLAGS.includes(key)) out[key] = true;
        else if (VALUE_FLAGS.includes(key) && argv[i + 1] !== undefined) out[key] = argv[++i];
        else throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    }
    return out;
}

async function ask(question: string, def?: string): Promise<string> {
    if (opts.yes) {
        if (def === undefined) throw new Error(`--yes given, but "${question}" has no default. Pass it as a flag.`);
        return def;
    }
    rl ??= createInterface({ input: process.stdin, output: process.stdout });
    for (;;) {
        const answer = (await rl.question(`${question}${def ? ` [${def}]` : ""}: `)).trim();
        if (answer || def !== undefined) return answer || def!;
    }
}

async function askSecret(question: string): Promise<string> {
    if (opts.yes || !process.stdin.isTTY) return ask(question);
    rl?.close();
    rl = null;
    const stdin = process.stdin;
    for (;;) {
        process.stdout.write(`${question}: `);
        const value = await new Promise<string>((resolve, reject) => {
            let typed = "";
            const done = () => {
                stdin.off("data", onData);
                stdin.setRawMode(false);
                stdin.pause();
                process.stdout.write("\n");
            };
            const onData = (chunk: string) => {
                for (const ch of chunk) {
                    if (ch === "\r" || ch === "\n") {
                        done();
                        return resolve(typed.trim());
                    }
                    if (ch === "\u0003") {
                        done();
                        return reject(new Error("cancelled, nothing changed"));
                    }
                    if (ch === "\u007f" || ch === "\b") {
                        if (typed) {
                            typed = typed.slice(0, -1);
                            process.stdout.write("\b \b");
                        }
                    } else {
                        typed += ch;
                        process.stdout.write("*");
                    }
                }
            };
            stdin.setRawMode(true);
            stdin.setEncoding("utf8");
            stdin.on("data", onData);
            stdin.resume();
        });
        if (value) return value;
    }
}

const HELP: Env = {
    local: "Local - hive for this machine only, needs Docker",
    cloud: "Cloud - hive for all your machines, self-hostable pREST",
    replace: "replace (existing config detected)",
    cancel: "cancel and exit the setup"
};

export function pick(answer: string, options: string[]): string | undefined {
    const n = Number(answer);
    return Number.isInteger(n) && n >= 1 && n <= options.length ? options[n - 1] : undefined;
}

async function choose(question: string, options: string[], def: string, flag?: string): Promise<string> {
    const given = flag ? opts[flag] : undefined;
    if (typeof given === "string") {
        if (!options.includes(given)) throw new Error(`--${flag} must be one of: ${options.join(", ")}`);
        return given;
    }
    if (!opts.yes) {
        console.log(`\n  ${question}:`);
        options.forEach((o, i) => console.log(`    ${i + 1}) ${HELP[o] ?? o}`));
    }
    for (;;) {
        const value = pick(await ask(`  Choose 1-${options.length}`, String(options.indexOf(def) + 1)), options);
        if (value) return value;
    }
}

function step(n: number, title: string) {
    console.log(`\nStep ${n} of 4: ${title}`);
}

function has(cmd: string, args: string[]): boolean {
    return spawnSync(cmd, args, { stdio: "ignore", shell: process.platform === "win32" }).status === 0;
}

function preflight() {
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 18) throw new Error(`Node.js 18 or newer is needed, found ${process.versions.node}. Upgrade Node and rerun.`);
    log(`ok      Node.js ${process.versions.node}`);
    if (!has("claude", ["--version"])) throw new Error("claude CLI not found on PATH. PAM installs as a Claude Code plugin; install Claude Code and rerun.");
    log("ok      claude CLI");
    const docker = has("docker", ["info"]);
    log(docker ? "ok      Docker running" : "missing Docker - needed for a Local store. Start Docker, or pick Cloud");
    return { docker };
}

function flagOr(flag: string, question: string, def?: string): Promise<string> {
    const given = opts[flag];
    return typeof given === "string" ? Promise.resolve(given) : ask(question, def);
}

function readJson(file: string): any {
    if (!fs.existsSync(file)) return {};
    try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        throw new Error(`${file} is not valid JSON (${(error as Error).message}). Fix it first; nothing was changed.`);
    }
}

function backup(file: string) {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${STAMP}`);
}

function writeJson(file: string, data: unknown, secret = false) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", "utf8");
    if (secret && process.platform !== "win32") fs.chmodSync(file, 0o600);
}

function posix(p: string): string {
    return p.replace(/\\/g, "/");
}

function mask(value: string | undefined): string {
    return value ? `****${value.slice(-4)}` : "none";
}

function describe(env: Env): string {
    if (env.MODE === "vault") return `vault at ${env.VAULT_PATH}`;
    if (env.PAM_SERVER_URL) return `PAM-server at ${env.PAM_SERVER_URL} (token ${mask(env.PAM_TOKEN)})`;
    if ((env.MEMORY_BACKEND || "postgres").toLowerCase() === "postgres") {
        return `pgvector via pREST at ${env.PREST_URL} (JWT key ${mask(env.PREST_JWT_KEY)})`;
    }
    return `Qdrant at ${env.QDRANT_URL || "http://localhost:6333"} (API key ${mask(env.QDRANT_API_KEY)})`;
}

function run(cmd: string, args: string[], cwd?: string): number {
    const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
    return r.status ?? 1;
}

function findExisting() {
    const servers = readJson(CLAUDE_JSON).mcpServers || {};
    const legacy = LEGACY_KEYS.filter((k) => k in servers);
    const env: Env = {};
    for (const key of legacy) Object.assign(env, servers[key].env || {});

    const options = (readJson(SETTINGS).pluginConfigs || {})[PLUGIN_ID]?.options || {};
    for (const [option, key] of Object.entries(PLUGIN_OPTIONS)) {
        if (options[option] && !env[key]) env[key] = String(options[option]);
    }

    const hasFile = fs.existsSync(CONFIG_FILE);
    if (hasFile) Object.assign(env, readJson(CONFIG_FILE));
    const sources = [...legacy.map((k) => `~/.claude.json "${k}"`), ...(hasFile ? [CONFIG_FILE] : [])];
    return { legacy, env, sources };
}

function secretFile(file: string): string {
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
    const value = randomBytes(32).toString("base64url");
    fs.writeFileSync(file, value, { encoding: "utf8", mode: 0o600 });
    return value;
}

function startStack(backend: string): Env {
    if (spawnSync("docker", ["info"], { stdio: "ignore", shell: process.platform === "win32" }).status !== 0) {
        throw new Error("Docker is not running. Start it, or use --target cloud.");
    }
    const dir = path.join(CONFIG_DIR, "stack", backend);
    fs.mkdirSync(dir, { recursive: true });
    const compose = path.join(dir, "compose.yml");
    if (!fs.existsSync(compose)) fs.copyFileSync(path.join(PKG_ROOT, "stack", backend, "compose.yml"), compose);
    const init = path.join(PKG_ROOT, "stack", backend, "init");
    if (fs.existsSync(init)) fs.cpSync(init, path.join(dir, "init"), { recursive: true });

    fs.mkdirSync(path.join(dir, "secrets"), { recursive: true });
    secretFile(path.join(dir, "secrets", "postgres_password.txt"));
    secretFile(path.join(dir, "secrets", "pam_server_key.txt"));
    secretFile(path.join(dir, "secrets", "pam_auth_db_password.txt"));
    const env: Env = {
        MEMORY_BACKEND: "postgres",
        PREST_URL: "http://127.0.0.1:3000",
        PREST_JWT_KEY: secretFile(path.join(dir, "secrets", "prest_jwt_key.txt")),
        PREST_DATABASE: "memory",
        PREST_REGISTER_ADMIN: "admin"
    };
    if (run("docker", ["compose", "up", "-d"], dir) !== 0) throw new Error(`docker compose up failed in ${dir}`);
    log(`${backend} stack started from ${dir}`);
    return env;
}

async function chooseStore(docker: boolean): Promise<{ env: Env; local?: string }> {
    log("memories are stored in PostgreSQL with pgvector, behind pREST");
    const target = await choose("Where should the store run", ["local", "cloud", "pam-server"], docker ? "local" : "cloud", "target");
    if (target === "local") {
        if (!docker) throw new Error("Docker is not running. Start it, or use --target cloud.");
        return { env: {}, local: "pgvector" };
    }
    if (target === "pam-server") {
        const token = opts["pam-token"];
        const env: Env = {
            MEMORY_BACKEND: "postgres",
            PAM_SERVER_URL: await flagOr("pam-server-url", "  PAM-server URL"),
            PAM_TOKEN: typeof token === "string" ? token : await askSecret("  PAM-server token")
        };
        if (typeof opts["pam-email"] === "string" || !claudeLoginEmail()) env.PAM_EMAIL = await flagOr("pam-email", "  Your email (no Claude login found)");
        return { env };
    }
    const key = opts["prest-jwt-key"];
    return {
        env: {
            MEMORY_BACKEND: "postgres",
            PREST_URL: await flagOr("prest-url", "  pREST URL"),
            PREST_JWT_KEY: typeof key === "string" ? key : await askSecret("  pREST JWT key"),
            PREST_DATABASE: await flagOr("prest-database", "  pREST database", "memory"),
            PREST_REGISTER_ADMIN: await flagOr("prest-admin", "  pREST admin name", "admin")
        }
    };
}

function modifiedConfig(): { env: Env; changed: string[] } {
    if (!fs.existsSync(CONFIG_FILE)) throw new Error(`--modify needs an existing ${CONFIG_FILE}. Run setup without --modify.`);
    const changes: Env = {};
    for (const [flag, key] of Object.entries(MODIFY_KEYS)) {
        if (typeof opts[flag] === "string") changes[key] = opts[flag] as string;
    }
    const changed = Object.keys(changes);
    if (changed.length === 0) throw new Error(`--modify needs at least one of: ${Object.keys(MODIFY_KEYS).map((f) => `--${f}`).join(", ")}`);
    return { env: { ...readJson(CONFIG_FILE), ...changes }, changed };
}

function plan(env: Env, local: string | undefined, legacy: string[]): string[] {
    const lines = [local ? `store: local ${local} with Docker, files in ${path.join(CONFIG_DIR, "stack", local)}` : `store: ${describe(env)}`];
    lines.push(`write ${CONFIG_FILE} (old copy kept as .bak)`);
    lines.push(`run: claude plugin marketplace add ${MARKETPLACE}`, `run: claude plugin install ${PLUGIN_ID}`);
    if (legacy.length) lines.push(`remove old entries from ${CLAUDE_JSON}: ${legacy.join(", ")}`);
    lines.push(`add tool permission to ${SETTINGS} and remove old pam hooks there, if any`, "verify with a test read");
    return lines;
}

function writeConfig(env: Env): () => void {
    const existed = fs.existsSync(CONFIG_FILE);
    const original = existed ? fs.readFileSync(CONFIG_FILE) : null;
    backup(CONFIG_FILE);
    const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && String(v).trim() !== ""));
    writeJson(CONFIG_FILE, clean, true);
    log(`config written to ${CONFIG_FILE}`);
    return () => (original ? fs.writeFileSync(CONFIG_FILE, original) : fs.rmSync(CONFIG_FILE, { force: true }));
}

async function checkStore() {
    const { client, readVectorSize } = await import("./init.js");
    const config = (await import("./config.js")).default;
    const { PrestVectorClient } = await import("./backends/prest.js");
    if (config.PAM_SERVER_URL) {
        const { forward } = await import("./remote.js");
        const { text, isError } = await forward("code_graph", { project_name: CHECK_PROJECT, op: "stats" });
        if (isError) throw new Error(text);
        log("PAM-server reachable, token accepted");
        return null;
    }

    let collections: Array<{ name: string }> = [];
    for (let attempt = 1; ; attempt++) {
        try {
            if (client instanceof PrestVectorClient) await client.migrate();
            collections = (await client.getCollections()).collections;
            break;
        } catch (error) {
            if (attempt >= 30) throw new Error(`Store not reachable after 60 s: ${(error as Error).message}`);
            await new Promise((resolve) => setTimeout(resolve, 2000));
        }
    }
    log(`store reachable, ${collections.length} collections`);

    const mismatched: string[] = [];
    for (const { name } of collections.filter((c) => c.name.startsWith("memory_bank_") && !c.name.endsWith("_backup"))) {
        const size = readVectorSize((await client.getCollection(name)).config?.params);
        if (size !== undefined && size !== config.VECTOR_DIM) mismatched.push(`${name} (${size})`);
    }
    if (mismatched.length === 0) return client;

    console.log(`\n  These collections do not match VECTOR_DIM=${config.VECTOR_DIM}: ${mismatched.join(", ")}`);
    throw new Error(
        "Nothing was changed in the store. Set VECTOR_DIM and EMBEDDING_MODEL to the values that created these collections" +
            (config.MEMORY_BACKEND === "qdrant"
                ? `, or re-embed them with: npx -p project-agent-memory@${VERSION} project-agent-memory-cli migrate --all`
                : ".")
    );
}

export function mergeSettings() {
    const settings = readJson(SETTINGS);
    let changed = false;

    const hooks = settings.hooks || {};
    for (const event of Object.keys(hooks)) {
        const kept = (hooks[event] as any[]).filter((g: any) =>
            !(g.hooks || []).some((h: any) => String(h.command).includes(posix(HOOK_DEST))));
        if (kept.length === hooks[event].length) continue;
        changed = true;
        if (kept.length) hooks[event] = kept;
        else delete hooks[event];
    }
    if (fs.existsSync(HOOK_DEST)) {
        fs.rmSync(HOOK_DEST);
        log(`removed old hook ${HOOK_DEST} (the plugin ships its own)`);
    }

    const allow = "mcp__plugin_pam_mem__*";
    const perms = settings.permissions ??= {};
    const list: string[] = perms.allow ??= [];
    if (!list.includes(allow)) {
        list.push(allow);
        changed = true;
    }

    if (changed) {
        backup(SETTINGS);
        writeJson(SETTINGS, settings);
        log("settings.json updated (tool permission added, old pam hooks removed)");
    }
}

function register(legacy: string[]) {
    if (legacy.length > 0) {
        const data = readJson(CLAUDE_JSON);
        for (const key of legacy) delete data.mcpServers[key];
        backup(CLAUDE_JSON);
        writeJson(CLAUDE_JSON, data);
        log(`removed from ~/.claude.json: ${legacy.join(", ")}`);
    }
    const listed = spawnSync("claude", ["plugin", "list"], { encoding: "utf8", shell: process.platform === "win32" }).stdout || "";
    if (listed.includes(PLUGIN_ID)) {
        log(`${PLUGIN_ID} is already installed`);
    } else {
        if (run("claude", ["plugin", "marketplace", "add", MARKETPLACE]) !== 0) log("marketplace add failed - it may already be added");
        if (run("claude", ["plugin", "install", PLUGIN_ID]) !== 0) throw new Error(`claude plugin install ${PLUGIN_ID} failed`);
    }
    mergeSettings();
}

async function verify(client: { getCollections(): Promise<{ collections: Array<{ name: string }> }>; deleteCollection(name: string): Promise<unknown> } | null) {
    const r = spawnSync(process.execPath, [path.join(PKG_ROOT, "dist", "cli.js"), client ? "context" : "stats", CHECK_PROJECT], { encoding: "utf8" });
    for (const { name } of client ? (await client.getCollections()).collections : []) {
        if (name.endsWith(`_${CHECK_PROJECT}`)) await client?.deleteCollection(name);
    }
    if (r.status !== 0) throw new Error(`verify failed: ${(r.stderr || r.stdout).trim()}`);
    JSON.parse(r.stdout);
    log("verify passed: the CLI read config.json and reached the store");
}

export async function setup(argv: string[]) {
    opts = parseArgs(argv);
    console.log(`project-agent-memory ${VERSION} setup. Nothing is changed until you confirm in step 3.`);
    try {
        step(1, "Check this machine");
        const tools = preflight();

        step(2, "Storage");
        const existing = findExisting();
        let env: Env;
        let local: string | undefined;
        let lines: string[];

        if (opts.modify) {
            const modified = modifiedConfig();
            env = modified.env;
            lines = [`update ${CONFIG_FILE}: ${modified.changed.join(", ")} (old copy kept as .bak)`, `store: ${describe(env)}`, "verify with a test read"];
        } else {
            if (existing.sources.length > 0) {
                log(`found an existing setup: ${describe(existing.env)}`);
                log(`from: ${existing.sources.join(", ")}`);
                const answer = opts["replace-memory"] ? "replace" : await choose("Existing config detected", ["replace", "cancel"], "replace");
                if (answer === "cancel") {
                    log("cancelled, nothing changed");
                    return;
                }
            }
            ({ env, local } = await chooseStore(tools.docker));
            lines = plan(env, local, existing.legacy);
        }

        step(3, "Review");
        for (const line of lines) log(`- ${line}`);
        if ((await choose("Go ahead", ["yes", "no"], "yes")) === "no") {
            log("stopped, nothing changed");
            return;
        }

        step(4, "Install and verify");
        if (local) env = startStack(local);
        env.MODE = "plugin";
        env.PAM_VERSION = VERSION;

        const restore = writeConfig(env);
        let client;
        try {
            client = await checkStore();
        } catch (error) {
            restore();
            throw error;
        }
        if (!opts.modify) register(existing.legacy);
        await verify(client);
        console.log(`\nDone (${describe(env)}). Restart Claude Code to load it.`);
    } finally {
        rl?.close();
    }
}
