#!/usr/bin/env node

import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import config from "../config.js";
import { buildFlags } from "../buildFlags.js";
import { setCustomRules } from "../secretRules.js";
import { readableContext, userContext } from "../identity.js";
import { PERSONAL_PREFIX, createRefusal, denied, parseGrants, personalProject, requiredAccess, roleFor, signUserToken, verifyUserToken, type Grant } from "./auth.js";
import { addRequest, addUser, audit, bindEmail, ensureAuthSchema, ensureUser, getSetting, grantsFor, hasEmailColumn, kickUser, listSecretRules, listUsers, loadKarma, requestEvents, revokeToken, saveKarma, userGrants } from "./store.js";
import { tuning, TUNING_RANGE } from "../constants.js";
import { AUTH_PATH, changeTempPassword, checkPassword, checkSecondFactor, clearTotp, consoleUser, createLogin, deleteLogin, generatePassword, setPassword, startAdminAuth, strongPassword, type AdminAuth } from "./admin.js";
import { USER_PATHS, consoleGet, consolePost } from "./console.js";
import {
    DISCONNECTED_MESSAGE, FALLBACK, PRIVATE_PROJECT_MESSAGE, PRIVATE_WARNING, SYNC_FLAG,
    banMessage, banned, onHiveRead, onPrivateWrite, onPublicWrite, onSerious, onSyncRejected, setBans, standing, type KarmaState
} from "./karma.js";
import { PrestVectorClient } from "../backends/prest.js";
import { localEmbeddingProvider, useClientVectors } from "../embeddings.js";
import { cacheKeys, cacheUtils, embeddingCache } from "../cache.js";
import { vectorRequest, type RerankJob } from "../vectorRequest.js";
import { parseScores } from "../rerank.js";
import { reembed } from "./reembed.js";

const EMAIL_MIGRATION = "stack/pgvector/migrations/2026-12-pam-users-email.sql";
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
const NO_EMAIL = "no account email sent: update the PAM plugin and sign in to Claude, or set PAM_EMAIL";
const WRONG_EMAIL = "this token is bound to a different account";

async function emailRefusal(user: string, header: string | string[] | undefined): Promise<string | null> {
    const sent = typeof header === "string" ? header.trim().toLowerCase() : "";
    if (!EMAIL.test(sent)) return NO_EMAIL;
    const { email, bound } = await bindEmail(user, sent);
    if (bound) await audit(user, "email bound", user, { email: sent });
    if (email === sent) return null;
    await audit(user, "email mismatch", user, { sent });
    return WRONG_EMAIL;
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const USAGE = "Usage: pam-server [serve [--skip-migrate]]\n       pam-server migrate\n       pam-server reembed [--dry-run] [--resume]\n       pam-server user add <name> --projects a:rw,b:r,*:r\n       pam-server token revoke <jti>\n       pam-server reset-admin --password|--totp|--all";

function serverKey(): string {
    const key = process.env.PAM_SERVER_KEY ?? "";
    if (key.length < 32) throw new Error("PAM_SERVER_KEY must be set, at least 32 characters");
    return key;
}

const SECRET_REJECTED = "Content looks like a secret; not stored.";
const CHAIN_BREAK = "hash chain break on";

const CONSOLE_API = "/ui/api/console/admin/";
const PUBLIC_API = "/ui/api/console/public/";
const RECOVER_TRIES = 5;
const RECOVER_LOCK_MS = 15 * 60_000;
const recoverFailures = new Map<string, { count: number; until: number }>();

const isKicked = async (user: string) => (await loadKarma(user)).kicked;

async function recoverAttempt(name: string, check: () => Promise<boolean>): Promise<{ status: number; reason: string } | null> {
    const now = Date.now();
    const state = recoverFailures.get(name);
    if (state && state.until > now) return { status: 429, reason: "too many tries; wait 15 minutes" };
    if (await check()) {
        recoverFailures.delete(name);
        return null;
    }
    const count = (state && state.until === 0 ? state.count : 0) + 1;
    recoverFailures.set(name, { count, until: count >= RECOVER_TRIES ? now + RECOVER_LOCK_MS : 0 });
    return { status: 401, reason: "user name or code is wrong" };
}

async function publicPost(admin: AdminAuth, path: string, body: any): Promise<{ status: number; data?: unknown; reason?: string }> {
    const name = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    if (!/^[a-z0-9._-]{1,64}$/.test(name)) return { status: 400, reason: "enter your user name" };
    if (path === "recover/password") {
        if (typeof body.code !== "string" || typeof body.newPassword !== "string") return { status: 400, reason: "code and newPassword are required" };
        if (!strongPassword(body.newPassword)) return { status: 400, reason: "password needs 12 or more characters with an upper-case letter, a number and a special character" };
        const refused = await recoverAttempt(name, () => checkSecondFactor(admin, name, body.code));
        if (refused) return refused;
        await setPassword(admin, name, body.newPassword, false);
        await audit(name, "recover password", name);
        return { status: 200, data: {} };
    }
    if (path === "recover/totp") {
        if (typeof body.password !== "string") return { status: 400, reason: "password is required" };
        const refused = await recoverAttempt(name, () => checkPassword(admin, name, body.password));
        if (refused) return { ...refused, reason: refused.status === 401 ? "user name or password is wrong" : refused.reason };
        await clearTotp(admin, name);
        await audit(name, "reset TOTP", name);
        return { status: 200, data: {} };
    }
    if (path === "request") {
        if (body.kind !== "password" && body.kind !== "un-kick") return { status: 400, reason: "kind must be password or un-kick" };
        const message = typeof body.message === "string" ? body.message.slice(0, 1000) : "";
        await addRequest(name, body.kind, message);
        return { status: 200, data: { sent: true } };
    }
    return { status: 404, reason: "unknown action" };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
}

function send(res: ServerResponse, status: number, body: string, notices: string[] = []): void {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...(notices.length ? { "X-PAM-Notice": JSON.stringify(notices) } : {}) });
    res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) throw new Error("body too large");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function connectTools() {
    process.env.PAM_CLI_CALL = "1";
    const { server } = await import("../index.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "pam-server", version: "1.0.0" });
    await client.connect(clientSide);
    return client;
}

async function serve(skipMigrate = false, port = config.PORT) {
    const key = serverKey();
    setBans(buildFlags.bans);
    if (!buildFlags.bans || !buildFlags.secretScan) console.error(`pam-server benchmark build: bans ${buildFlags.bans ? "on" : "off"}, secret scan ${buildFlags.secretScan ? "on" : "off"}`);
    if (!skipMigrate) await migrate();
    if (!skipMigrate && !(await hasEmailColumn())) throw new Error(`pam_users has no email column: run ${EMAIL_MIGRATION} as the database superuser`);
    const saved = await getSetting("tuning").catch(error => {
        console.error(`pam-server could not load saved settings, using defaults: ${error instanceof Error ? error.message : error}`);
        return {} as Record<string, unknown>;
    });
    for (const key of Object.keys(TUNING_RANGE) as Array<keyof typeof tuning>) if (typeof saved[key] === "number") tuning[key] = saved[key] as number;
    setCustomRules(await listSecretRules().catch(error => {
        console.error(`pam-server could not load added secret rules, using the built-in ones: ${error instanceof Error ? error.message : error}`);
        return [];
    }));
    useClientVectors();
    const client = await connectTools();
    const publicUrl = (process.env.PAM_PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, "");
    let admin: AdminAuth | undefined;
    if (process.env.PAM_AUTH_DATABASE_URL) {
        admin = await startAdminAuth(process.env.PAM_AUTH_DATABASE_URL, key, publicUrl, config.PAM_ADMIN_USER);
        await ensureUser(admin.admin, [{ project: "*", role: "admin" }]);
        await makePersonal(admin.admin);
    }

    const http = createServer(async (req, res) => {
        try {
            if (admin && req.url?.startsWith(AUTH_PATH)) return void await admin.handler(req, res);
            if (admin && req.method === "GET" && req.url === "/ui/api/console/me") {
                const who = await consoleUser(admin, req, isKicked);
                if (!who.user) return sendJson(res, 200, { reason: who.reason });
                const karma = await loadKarma(who.user);
                return sendJson(res, 200, { user: who.user, admin: who.admin, totp: who.totp, banned_until: banned(karma, Date.now()) ? karma.banUntil : null });
            }
            if (admin && req.method === "POST" && req.url?.startsWith(PUBLIC_API)) {
                let body: any;
                try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { reason: "bad request body" }); }
                const out = await publicPost(admin, req.url.slice(PUBLIC_API.length), body);
                return sendJson(res, out.status, out.reason ? { reason: out.reason } : out.data);
            }
            if (admin && req.method === "POST" && req.url === "/ui/api/console/password") {
                let body: any;
                try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, "bad request body"); }
                const done = await changeTempPassword(admin, req, body);
                return send(res, done.status, done.reason || "password changed");
            }
            if (admin && req.url?.startsWith(CONSOLE_API)) {
                const who = await consoleUser(admin, req, isKicked);
                if (!who.user) return sendJson(res, who.status, { reason: who.reason });
                const url = new URL(req.url, "http://console");
                const path = url.pathname.slice(CONSOLE_API.length);
                if (!who.admin && !USER_PATHS.has(path)) return sendJson(res, 403, { reason: "admin only" });
                if (path === "events" && req.method === "GET") return streamRequests(res);
                let out;
                if (req.method === "GET") out = await consoleGet(path, url.searchParams, who.user, who.admin);
                else if (req.method === "POST") {
                    let body: any;
                    try { body = JSON.parse(await readBody(req)); } catch { return sendJson(res, 400, { reason: "bad request body" }); }
                    const auth = admin;
                    out = await consolePost(path, body, {
                        key, actor: who.user, kickOff, makePersonal,
                        createLogin: (user, password) => createLogin(auth, user, password),
                        deleteLogin: user => deleteLogin(auth, user),
                        setPassword: (user, password) => setPassword(auth, user, password, true)
                    });
                } else out = { status: 405, reason: "GET or POST only" };
                return sendJson(res, out.status, out.reason ? { reason: out.reason } : out.data);
            }
            if (req.method === "GET" && req.url === "/") { res.writeHead(302, { Location: `${publicUrl}/ui/console` }); return void res.end(); }
            if (req.method === "GET" && req.url === "/ui") { res.writeHead(301, { Location: "ui/" }); return void res.end(); }
            if (req.method === "GET" && req.url === "/ui/console.html") { res.writeHead(301, { Location: "console" }); return void res.end(); }
            if (req.method === "GET" && req.url && UI_FILES[req.url]) return await sendUiFile(res, UI_FILES[req.url]);
            if (req.method === "GET" && req.url === "/ui/api/me") {
                const who = await authenticate(key, req, res, admin);
                if (!who) return;
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                return res.end(JSON.stringify({ user: who.claims.sub, projects: who.grants }));
            }
            if (req.method !== "POST" || req.url !== "/call") return send(res, 404, "POST /call only");
            const who = await authenticate(key, req, res, admin);
            if (!who) return;
            const { claims, karma, grants, personal } = who;
            if (claims.jti) {
                const refused = await emailRefusal(claims.sub, req.headers["x-pam-email"]);
                if (refused) return send(res, 401, refused);
            }
            const now = Date.now();
            const meter = () => [`PAM standing: ${standing(karma, now)}`];
            const before = { flags: karma.flags.length, kicked: karma.kicked };
            let body: any;
            const persist = async () => {
                await saveKarma(claims.sub, karma);
                await reportKarma(claims.sub, karma, before, body);
                if (karma.kicked) await kickOff(claims.sub);
            };

            try {
                body = JSON.parse(await readBody(req));
            } catch (error) {
                return send(res, 400, `bad request body: ${(error as Error).message}`);
            }
            if (typeof body?.tool !== "string" || !body.args || typeof body.args !== "object" || Array.isArray(body.args)) {
                return send(res, 400, "body must be { tool: string, args: object }");
            }
            if (body.tool === "sync_rejected") {
                onSyncRejected(karma, now);
                await persist();
                return send(res, 200, "rejection recorded", meter());
            }
            let reason: string | null;
            let access;
            try {
                access = requiredAccess(body.tool, body.args);
                reason = body.tool === "code_graph" ? null : denied(grants, access);
            } catch (error) {
                return send(res, 400, (error as Error).message);
            }
            const project = access.caller;
            if (body.tool === "memory_admin" && body.args.op === "create_collection") {
                const assigned = (await listUsers()).some(u => u.name !== claims.sub && u.roles.some(g => g.project === project));
                const refused = createRefusal(grants, project, assigned);
                if (refused) return send(res, 403, refused, meter());
                const made = await createOwned(claims.sub, project, grants);
                return send(res, made.status, made.text, meter());
            }
            if (reason && roleFor(grants, project) === 0) {
                const { bankExists } = await import("../hive.js");
                if (!(await bankExists(project))) reason += `. It has no memory bank yet: after the user confirms the name (case-sensitive), call memory_admin op=create_collection with project_name="${project}"; the creator becomes its admin`;
            }
            if (reason) return send(res, 403, reason, meter());
            if (body.tool === "memory_read" && access.projects.some(p => p !== access.caller && p !== personal)) {
                const { projectVisibility } = await import("../hive.js");
                if (await projectVisibility(access.caller) === "private") return send(res, 403, PRIVATE_PROJECT_MESSAGE, meter());
                onHiveRead(karma, now);
                if (banned(karma, now)) {
                    await persist();
                    return send(res, 403, banMessage(karma), meter());
                }
            }

            const vectors = parseVectors(body.vectors);
            if (typeof vectors === "string") return send(res, 400, vectors);
            if (vectors.size && body.model !== config.EMBEDDING_MODEL) {
                return send(res, 400, `PAM-server stores ${config.EMBEDDING_MODEL} vectors; set EMBEDDING_MODEL=${config.EMBEDDING_MODEL} on this machine`);
            }
            const scores = parseScores(body.scores);
            if (typeof scores === "string") return send(res, 400, scores);
            const onServer = body.embed_on_server === true || !claims.jti;
            const fallback = onServer ? localEmbeddingProvider() : null;

            if ([access.caller, ...access.projects].includes(personal)) await ensurePersonal(personal);
            const readable = (project: string) => denied(grants, { level: "r", projects: [project], caller: project }) === null;
            const run = async (dry: boolean) => {
                const req = { vectors, missing: new Set<string>(), dry, fallback, rerank: body.rerank === true, scores, unscored: [] as RerankJob[] };
                const result: any = await vectorRequest.run(req, () => userContext.run(claims.sub, () => readableContext.run(readable, async () => {
                    if (body.tool !== "recall" && body.tool !== "context") return client.callTool({ name: body.tool, arguments: body.args });
                    const { recall, context } = await import("../recall.js");
                    const text = body.tool === "recall" ? await recall(body.args.project_name, String(body.args.prompt ?? ""), personal) : await context(body.args.project_name);
                    return { content: [{ text }] };
                })));
                return { missing: [...req.missing], unscored: req.unscored, result };
            };
            const needEmbeddings = (missing: string[]) => send(res, 428, JSON.stringify({ embed: missing }));
            if (!fallback && access.level !== "r") {
                const dry = await run(true);
                if (dry.missing.length) return needEmbeddings(dry.missing);
            }
            const { missing, unscored, result } = await run(false);
            // shortcut: a write call whose texts change between the dry and the real run can be left half written; rare, revisit if clients report it
            if (missing.length) return needEmbeddings(missing);
            for (const [text, vector] of vectors) cacheUtils.setCached(embeddingCache, cacheKeys.embedding(text), vector);
            if (unscored.length && !result.isError) return send(res, 428, JSON.stringify({ rerank: unscored }));
            const out = (result.content ?? []).map((c: any) => c.text ?? "").join("\n");
            if (body.tool === "recall" || body.tool === "context") return send(res, 200, out);
            const notices = await scoreCall(karma, body, out, Boolean(result.isError), now);
            await persist();
            send(res, result.isError ? 422 : 200, out, [...notices, ...meter()]);
        } catch (error) {
            console.error("pam-server call failed:", error);
            if (!res.headersSent) send(res, 500, "internal error");
        }
    });
    http.keepAliveTimeout = 65_000;
    http.headersTimeout = 66_000;
    await new Promise<void>(resolve => http.listen(port, resolve));
    console.error(`pam-server listening on ${port}`);
    return http;
}

function parseVectors(raw: unknown): Map<string, number[]> | string {
    const vectors = new Map<string, number[]>();
    if (raw === undefined) return vectors;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "vectors must map each text to a base64 float32 vector";
    for (const [text, encoded] of Object.entries(raw)) {
        const bytes = typeof encoded === "string" ? Buffer.from(encoded, "base64") : null;
        if (!bytes || bytes.length !== config.VECTOR_DIM * 4) return `each vector must hold ${config.VECTOR_DIM} float32 values (VECTOR_DIM)`;
        const vector = Array.from({ length: config.VECTOR_DIM }, (_, i) => bytes.readFloatLE(i * 4));
        const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
        if (!vector.every(Number.isFinite) || !(norm > 0 && norm <= 1.01)) return "each vector must be finite with a length above 0 and at most 1";
        vectors.set(text, vector);
    }
    return vectors;
}

const HEARTBEAT_MS = 25_000;

function streamRequests(res: ServerResponse) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    res.write(": open\n\n");
    const send = (event: unknown) => res.write(`event: request\ndata: ${JSON.stringify(event)}\n\n`);
    const beat = setInterval(() => res.write(": beat\n\n"), HEARTBEAT_MS);
    requestEvents.on("request", send);
    res.on("close", () => { clearInterval(beat); requestEvents.off("request", send); });
}

async function authenticate(key: string, req: IncomingMessage, res: ServerResponse, admin?: AdminAuth) {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    let claims: { sub: string; jti: string };
    if (!bearer && admin && req.headers.cookie) {
        const who = await consoleUser(admin, req, isKicked);
        if (!who.user) return void send(res, who.status, who.reason);
        claims = { sub: who.user, jti: "" };
    } else if (!bearer) {
        return void send(res, 401, "missing bearer token");
    } else {
        try {
            claims = verifyUserToken(key, bearer);
        } catch (error) {
            return void send(res, 401, `invalid token: ${(error as Error).message}`);
        }
    }
    const karma = await loadKarma(claims.sub);
    if (karma.kicked) return void send(res, 401, `${DISCONNECTED_MESSAGE}. ${FALLBACK}`);
    const grants = claims.jti ? await grantsFor(claims.sub, claims.jti) : await userGrants(claims.sub);
    if (grants.length === 0) return void send(res, 401, "token revoked or user has no roles");
    const personal = personalProject(claims.sub);
    grants.push({ project: personal, role: "rw" });
    return { claims, karma, grants, personal };
}

const UI_DIR = new URL("../../ui/", import.meta.url);
const UI_FILES: Record<string, [string, string]> = {
    "/ui/": ["index.html", "text/html; charset=utf-8"],
    "/ui/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/ui/app.css": ["app.css", "text/css; charset=utf-8"],
    "/ui/console": ["console.html", "text/html; charset=utf-8"],
    "/ui/console.js": ["console.js", "text/javascript; charset=utf-8"],
    "/ui/console.css": ["console.css", "text/css; charset=utf-8"],
    "/ui/logo.png": ["logo.png", "image/png"],
    "/ui/fonts/plex-sans-400.woff2": ["fonts/plex-sans-400.woff2", "font/woff2"],
    "/ui/fonts/plex-sans-500.woff2": ["fonts/plex-sans-500.woff2", "font/woff2"],
    "/ui/fonts/plex-mono-400.woff2": ["fonts/plex-mono-400.woff2", "font/woff2"],
    "/ui/vendor/qrcode.mjs": ["vendor/qrcode.mjs", "text/javascript; charset=utf-8"],
    "/ui/vendor/3d-force-graph.min.js": ["vendor/3d-force-graph.min.js", "text/javascript; charset=utf-8"]
};

async function sendUiFile(res: ServerResponse, [name, type]: [string, string]): Promise<void> {
    const body = await readFile(new URL(name, UI_DIR));
    res.writeHead(200, {
        "Content-Type": type,
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff"
    });
    res.end(body);
}

const creating = new Set<string>();

async function createOwned(user: string, project: string, grants: Grant[]): Promise<{ status: number; text: string }> {
    if (creating.has(project)) return { status: 409, text: `Project ${project} is being created by another call` };
    creating.add(project);
    try {
        const { bankExists } = await import("../hive.js");
        if (await bankExists(project)) return { status: 422, text: `Memory bank for ${project} already exists. Nothing was changed.` };
        if (roleFor(grants, project) < roleFor([{ project, role: "admin" }], project)) await ensureUser(user, [{ project, role: "admin" }]);
        const { createCollection } = await import("../mcp_tools/memoryBankTools.js");
        const created = await createCollection(project);
        await audit(user, "create project", project, { role: "admin", visibility: "public" });
        return { status: 200, text: JSON.stringify({ created }) };
    } finally {
        creating.delete(project);
    }
}

const personalReady = new Set<string>();

async function ensurePersonal(project: string): Promise<void> {
    if (personalReady.has(project)) return;
    const { bankExists, setProjectVisibility } = await import("../hive.js");
    if (!(await bankExists(project))) {
        const { createCollection } = await import("../mcp_tools/memoryBankTools.js");
        await createCollection(project);
    }
    await setProjectVisibility(project, "private");
    personalReady.add(project);
}

async function makePersonal(user: string): Promise<void> {
    const project = personalProject(user);
    await ensurePersonal(project).catch(error => console.error(`pam-server could not create ${project} now, it is made on first use: ${(error as Error).message}`));
}

async function kickOff(user: string): Promise<void> {
    const admin = config.PAM_ADMIN_USER;
    if (admin && admin !== user) {
        const { transferPublicMemory } = await import("../hive.js");
        console.error(`pam-server kick-off ${user}: ${await transferPublicMemory(user, admin)} public entries moved to ${admin}`);
    }
    await kickUser(user);
}

async function reportKarma(user: string, karma: KarmaState, before: { flags: number; kicked: boolean }, body: { tool: string; args: any }): Promise<void> {
    const fresh = karma.flags.slice(before.flags);
    if (!fresh.length) return;
    const { secretSafePreview } = await import("../hive.js");
    const cause = { tool: body.tool, project: body.args?.project_name, posted: await secretSafePreview(body.args) };
    for (const flag of fresh) {
        if (flag.kind !== "ban") {
            await audit("pam-server", "flag", user, { kind: flag.kind, severity: flag.severity, ...cause });
            continue;
        }
        const reason = karma.flags[karma.flags.indexOf(flag) - 1]?.kind ?? "unknown";
        const until = new Date(karma.banUntil ?? 0).toISOString();
        await audit("pam-server", "ban", user, { kind: reason, severity: flag.severity, until, ...cause });
        await addRequest(user, "ban", `${reason} (${flag.severity}) through ${cause.tool} on ${cause.project}; banned until ${until}${karma.kicked ? "; kicked out" : ""}`)
            .catch(error => console.error(`pam-server ban notification for ${user} failed: ${error instanceof Error ? error.message : error}`));
    }
    if (karma.kicked && !before.kicked) await audit("pam-server", "kick", user, { kind: "kick", severity: "serious", bans: karma.bansServed, ...cause });
}

async function scoreCall(karma: KarmaState, body: { tool: string; args: any }, out: string, isError: boolean, now: number): Promise<string[]> {
    if (out.includes(SECRET_REJECTED)) onSerious(karma, "secret_upload", now);
    if (out.includes(CHAIN_BREAK)) onSerious(karma, "memory_tampering", now);
    if (body.tool !== "memory_create" || isError) return [];
    let results: any[];
    try { results = JSON.parse(out); } catch { return []; }
    const { projectVisibility } = await import("../hive.js");
    const project = body.args.target_project ?? body.args.project_name;
    if (String(project).startsWith(PERSONAL_PREFIX)) return [];
    const defaultPrivate = (await projectVisibility(project).catch(() => "public")) === "private";
    let anyPrivate = false;
    let forcedSync = false;
    body.args.items.forEach((item: any, i: number) => {
        if (!results[i] || results[i].error) return;
        if (!(item.private ?? defaultPrivate)) return onPublicWrite(karma);
        anyPrivate = true;
        if (onPrivateWrite(karma, now).forcedSync) forcedSync = true;
    });
    return [
        ...(anyPrivate ? [PRIVATE_WARNING] : []),
        ...(forcedSync ? [`${SYNC_FLAG}: 3 private writes with no public share. Run /memory-sync now; everything it uploads is public.`] : [])
    ];
}

async function migrate() {
    await new PrestVectorClient().migrate();
    await ensureAuthSchema();
}

async function ask(question: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    (rl as any)._writeToOutput = () => {};
    const answer = await new Promise<string>(resolve => rl.question("", resolve));
    rl.close();
    process.stdout.write("\n");
    return answer.trim();
}

async function resetAdmin(mode: "--password" | "--totp" | "--all") {
    if (!process.env.PAM_AUTH_DATABASE_URL) throw new Error("PAM_AUTH_DATABASE_URL is not set: Console sign-in is off on this server");
    const key = serverKey();
    const auth = await startAdminAuth(process.env.PAM_AUTH_DATABASE_URL, key, process.env.PAM_PUBLIC_URL || `http://localhost:${config.PORT}`, config.PAM_ADMIN_USER);
    await ensureAuthSchema();
    const name = auth.admin;
    process.stdout.write(`Resetting Console sign-in for admin "${name}". Typed answers are hidden.\n`);
    if (mode === "--password") {
        process.stdout.write("Step 1: prove it is you with a 6-digit code from your authenticator app, or one recovery code.\n");
        if (!(await checkSecondFactor(auth, name, await ask("Code: ")))) throw new Error("Code is wrong. Nothing was changed.");
    } else if (mode === "--totp") {
        process.stdout.write("Step 1: prove it is you with your current Console password.\n");
        if (!(await checkPassword(auth, name, await ask("Password: ")))) throw new Error("Password is wrong. Nothing was changed.");
    } else {
        process.stdout.write("Step 1: you lost both password and authenticator. Prove server access with PAM_SERVER_KEY (the pam_server_key secret).\n");
        const typed = Buffer.from(await ask("Server key: "));
        const real = Buffer.from(key);
        if (typed.length !== real.length || !timingSafeEqual(typed, real)) throw new Error("Server key is wrong. Nothing was changed.");
    }
    if (mode !== "--password") {
        await clearTotp(auth, name);
        process.stdout.write("Step 2: TOTP and recovery codes cleared. You must enrol a new authenticator at next sign-in.\n");
    }
    if (mode !== "--totp") {
        const temp = generatePassword();
        await setPassword(auth, name, temp, true);
        process.stdout.write(`Step ${mode === "--all" ? 3 : 2}: temporary password (one sign-in only, then you must set your own):\n\n    ${temp}\n\n`);
    }
    await audit(name, `reset admin ${mode.slice(2)}`, name, { via: "server script" });
    process.stdout.write("Done. All your Console sessions were signed out.\n");
    process.exit(0);
}

async function main() {
    const [command, sub, name, flag, spec] = process.argv.slice(2);
    if (!command || command === "serve") {
        await serve(sub === "--skip-migrate");
    } else if (command === "migrate") {
        await migrate();
        process.stdout.write("migrated\n");
    } else if (command === "reembed") {
        const flags = process.argv.slice(3);
        await reembed(new PrestVectorClient(), flags.includes("--dry-run"), flags.includes("--resume"));
    } else if (command === "user" && sub === "add" && name && flag === "--projects" && spec) {
        const grants = parseGrants(spec);
        const { token, jti } = signUserToken(serverKey(), name);
        await ensureAuthSchema();
        await addUser(name, grants, jti);
        await makePersonal(name);
        process.stdout.write(`user: ${name}\njti: ${jti}\ntoken: ${token}\n`);
    } else if (command === "reset-admin" && (sub === "--password" || sub === "--totp" || sub === "--all")) {
        await resetAdmin(sub);
    } else if (command === "token" && sub === "revoke" && name) {
        await ensureAuthSchema();
        if (!(await revokeToken(name))) throw new Error(`No token ${name}`);
        process.stdout.write(`revoked: ${name}\n`);
    } else {
        throw new Error(USAGE);
    }
}

main().catch((error) => {
    console.error((error as Error).message || error);
    process.exit(1);
});
