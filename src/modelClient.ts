import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import config, { CONFIG_FILE } from "./config.js";
import type { RerankJob, RerankScores } from "./vectorRequest.js";

const START_TIMEOUT_MS = 10_000;
const REQUEST_START_TIMEOUT_MS = 3000;
const POLL_MS = 100;
const START_ATTEMPTS = 3;
const HOLD_RETRY_MS = 30_000;
const RERANK_BUDGET_MS = 2500;
const RERANK_GRACE_MS = 500;
const DATA_DIR = dirname(CONFIG_FILE);
const LOG_FILE = join(DATA_DIR, "model-server.log");
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

export type RerankState = "off" | "downloading" | "ready" | `failed: ${string}`;
export interface ModelStatus { pid: number; rerank: RerankState }

const id = createHash("sha256")
    .update(JSON.stringify([homedir(), version, config.EMBEDDING_MODEL, config.ONNX_DTYPE, config.VECTOR_DIM, config.ONNX_MODEL_CACHE_DIR, config.RERANK]))
    .digest("hex").slice(0, 12);
export const MODEL_SOCKET = process.platform === "win32" ? `\\\\.\\pipe\\pam-models-${id}` : join(homedir(), "mcp", `pam-${id}.sock`);

const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

export function usesModelServer(): boolean {
    return config.RERANK === "on" || (config.EMBED_ON === "local" && config.EMBEDDING_PROVIDER.toLowerCase() === "onnx");
}

function send<T>(path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const req = request({ socketPath: MODEL_SOCKET, path, method: body === undefined ? "GET" : "POST", agent: false }, res => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", chunk => { text += chunk; });
            res.on("error", reject);
            res.on("end", () => {
                if (res.statusCode === 200) resolve(JSON.parse(text) as T);
                else reject(new Error(text));
            });
        });
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => req.destroy(new Error(`the local model server took over ${timeoutMs} ms`)), timeoutMs);
        req.on("close", () => clearTimeout(timer));
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
}

function isDown(error: unknown): boolean {
    return ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function lastLogLine(): string {
    try {
        return readFileSync(LOG_FILE, "utf8").trim().split(/\r?\n/).pop() ?? "";
    } catch {
        return "";
    }
}

async function start(timeoutMs = START_TIMEOUT_MS): Promise<ModelStatus> {
    mkdirSync(DATA_DIR, { recursive: true });
    const log = openSync(LOG_FILE, "w");
    let failed: string | undefined;
    try {
        const child = spawn(process.execPath, [fileURLToPath(new URL("./modelServer.js", import.meta.url))], {
            cwd: homedir(), detached: true, stdio: ["ignore", log, log], windowsHide: true
        });
        child.on("error", error => { failed = error.message; });
        child.on("exit", code => { if (code !== 0) failed = lastLogLine() || `exit code ${code}`; });
        child.unref();
    } finally {
        closeSync(log);
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleep(POLL_MS);
        try {
            return await send<ModelStatus>("/health", undefined, START_TIMEOUT_MS);
        } catch (error) {
            if (!isDown(error)) throw error;
        }
        if (failed) break;
    }
    throw new Error(`the local model server did not start: ${failed || lastLogLine() || "no answer"}`);
}

export async function modelServerStatus(): Promise<ModelStatus> {
    try {
        return await send<ModelStatus>("/health", undefined, START_TIMEOUT_MS);
    } catch (error) {
        if (!isDown(error)) throw error;
        return start();
    }
}

export async function startModelServer(): Promise<ModelStatus> {
    for (let attempt = 1; ; attempt++) {
        try {
            let status = await modelServerStatus();
            while (status.rerank === "downloading") {
                await sleep(1000);
                status = await modelServerStatus();
            }
            return status;
        } catch (error) {
            if (attempt === START_ATTEMPTS) throw error;
            await sleep(attempt * 2000);
        }
    }
}

async function ask<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
    try {
        return await send<T>(path, body, timeoutMs);
    } catch (error) {
        if (!isDown(error)) throw error;
        await start(REQUEST_START_TIMEOUT_MS);
        return send<T>(path, body, timeoutMs);
    }
}

export function embedOnModelServer(texts: string[]): Promise<number[][]> {
    return ask("/embed", { texts });
}

export function scoreJob(job: RerankJob, budgetMs = RERANK_BUDGET_MS): Promise<RerankScores> {
    return ask("/score", { job, budgetMs }, Math.max(budgetMs, 0) + RERANK_GRACE_MS);
}

function untilClosed(): Promise<void> {
    return new Promise(resolve => {
        const req = request({ socketPath: MODEL_SOCKET, path: "/hold", agent: false }, res => {
            res.on("close", resolve);
            res.on("error", () => {});
            res.resume();
        });
        req.on("socket", socket => socket.unref());
        req.on("error", () => resolve());
        req.end();
    });
}

export async function holdModelServer(): Promise<void> {
    for (let failures = 0; failures < START_ATTEMPTS;) {
        try {
            await modelServerStatus();
            failures = 0;
            await untilClosed();
        } catch (error) {
            failures++;
            console.error((error as Error).message);
        }
        await new Promise<void>(resolve => { setTimeout(resolve, HOLD_RETRY_MS).unref(); });
    }
}
