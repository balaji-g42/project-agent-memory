#!/usr/bin/env node

import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import config from "../config.js";
import { buildFlags } from "../buildFlags.js";
import { readableContext, userContext } from "../identity.js";
import { PERSONAL_PREFIX, denied, parseGrants, personalProject, requiredAccess, roleFor, signUserToken, verifyUserToken, type Grant } from "./auth.js";
import { addUser, ensureAuthSchema, ensureUser, grantsFor, kickUser, loadKarma, revokeToken, saveKarma, userGrants } from "./store.js";
import { AUTH_PATH, adminUser, changeTempPassword, startAdminAuth, type AdminAuth } from "./admin.js";
import {
    DISCONNECTED_MESSAGE, FALLBACK, PRIVATE_PROJECT_MESSAGE, PRIVATE_WARNING, SYNC_FLAG,
    banMessage, banned, onHiveRead, onPrivateWrite, onPublicWrite, onSerious, onSyncRejected, setBans, standing, type KarmaState
} from "./karma.js";
import { PrestVectorClient } from "../backends/prest.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const USAGE = "Usage: pam-server [serve [--skip-migrate]]\n       pam-server migrate\n       pam-server user add <name> --projects a:rw,b:r,*:r\n       pam-server token revoke <jti>";

function serverKey(): string {
    const key = process.env.PAM_SERVER_KEY ?? "";
    if (key.length < 32) throw new Error("PAM_SERVER_KEY must be set, at least 32 characters");
    return key;
}

const SECRET_REJECTED = "Content looks like a secret; not stored.";
const CHAIN_BREAK = "hash chain break on";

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
    if (config.MEMORY_BACKEND !== "postgres") throw new Error("pam-server needs MEMORY_BACKEND=postgres");
    setBans(buildFlags.bans);
    if (!buildFlags.bans || !buildFlags.secretScan) console.error(`pam-server benchmark build: bans ${buildFlags.bans ? "on" : "off"}, secret scan ${buildFlags.secretScan ? "on" : "off"}`);
    if (!skipMigrate) await migrate();
    const client = await connectTools();
    let admin: AdminAuth | undefined;
    if (process.env.PAM_AUTH_DATABASE_URL) {
        admin = await startAdminAuth(process.env.PAM_AUTH_DATABASE_URL, key, process.env.PAM_PUBLIC_URL || `http://localhost:${port}`, config.PAM_ADMIN_USER || "admin");
        await ensureUser(admin.admin, [{ project: "*", role: "admin" }]);
    }

    const http = createServer(async (req, res) => {
        try {
            if (admin && req.url?.startsWith(AUTH_PATH)) return void await admin.handler(req, res);
            if (admin && req.method === "GET" && req.url === "/ui/api/admin/me") {
                const who = await adminUser(admin, req);
                if (!who.user) return send(res, who.status, who.reason);
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                return res.end(JSON.stringify({ user: who.user }));
            }
            if (admin && req.method === "POST" && req.url === "/ui/api/admin/password") {
                let body: any;
                try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, "bad request body"); }
                const done = await changeTempPassword(admin, req, body);
                return send(res, done.status, done.reason || "password changed");
            }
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
            const now = Date.now();
            const meter = () => [`PAM standing: ${standing(karma, now)}`];
            const persist = async () => {
                await saveKarma(claims.sub, karma);
                if (karma.kicked) await kickOff(claims.sub);
            };

            let body: any;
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
            if (reason) {
                if (illegalAccess(grants, [access.caller, ...access.projects])) {
                    onSerious(karma, "illegal_access", now);
                    await persist();
                }
                return send(res, 403, reason, meter());
            }
            if (body.tool === "memory_read" && access.projects.some(p => p !== access.caller && p !== personal)) {
                const { projectVisibility } = await import("../hive.js");
                if (await projectVisibility(access.caller) === "private") return send(res, 403, PRIVATE_PROJECT_MESSAGE, meter());
                onHiveRead(karma, now);
                if (banned(karma, now)) {
                    await persist();
                    return send(res, 403, banMessage(karma), meter());
                }
            }

            if ([access.caller, ...access.projects].includes(personal)) await ensurePersonal(personal);
            const readable = (project: string) => denied(grants, { level: "r", projects: [project], caller: project }) === null;
            if (body.tool === "recall" || body.tool === "context") {
                const { recall, context } = await import("../recall.js");
                const out = await userContext.run(claims.sub, () => readableContext.run(readable, () =>
                    body.tool === "recall" ? recall(body.args.project_name, String(body.args.prompt ?? ""), personal) : context(body.args.project_name)));
                return send(res, 200, out);
            }
            const result: any = await userContext.run(claims.sub, () =>
                readableContext.run(readable, () => client.callTool({ name: body.tool, arguments: body.args })));
            const out = (result.content ?? []).map((c: any) => c.text ?? "").join("\n");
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

async function authenticate(key: string, req: IncomingMessage, res: ServerResponse, admin?: AdminAuth) {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    let claims: { sub: string; jti: string };
    if (!bearer && admin && req.headers.cookie) {
        const who = await adminUser(admin, req);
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
    "/ui": ["index.html", "text/html; charset=utf-8"],
    "/ui/": ["index.html", "text/html; charset=utf-8"],
    "/ui/app.js": ["app.js", "text/javascript; charset=utf-8"],
    "/ui/app.css": ["app.css", "text/css; charset=utf-8"],
    "/ui/admin.html": ["admin.html", "text/html; charset=utf-8"],
    "/ui/admin.js": ["admin.js", "text/javascript; charset=utf-8"]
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

async function kickOff(user: string): Promise<void> {
    const admin = config.PAM_ADMIN_USER;
    if (admin && admin !== user) {
        const { transferPublicMemory } = await import("../hive.js");
        console.error(`pam-server kick-off ${user}: ${await transferPublicMemory(user, admin)} public entries moved to ${admin}`);
    }
    await kickUser(user);
}

function illegalAccess(grants: Grant[], projects: string[]): boolean {
    return projects.some(p => roleFor(grants, p) === 0);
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

async function main() {
    const [command, sub, name, flag, spec] = process.argv.slice(2);
    if (!command || command === "serve") {
        await serve(sub === "--skip-migrate");
    } else if (command === "migrate") {
        await migrate();
        process.stdout.write("migrated\n");
    } else if (command === "user" && sub === "add" && name && flag === "--projects" && spec) {
        const grants = parseGrants(spec);
        const { token, jti } = signUserToken(serverKey(), name);
        await ensureAuthSchema();
        await addUser(name, grants, jti);
        process.stdout.write(`user: ${name}\njti: ${jti}\ntoken: ${token}\n`);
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
