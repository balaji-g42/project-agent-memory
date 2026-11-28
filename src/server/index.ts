#!/usr/bin/env node

import "dotenv/config";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import config from "../config.js";
import { readableContext, userContext } from "../identity.js";
import { denied, parseGrants, requiredAccess, signUserToken, verifyUserToken } from "./auth.js";
import { addUser, ensureAuthSchema, grantsFor, revokeToken } from "./store.js";
import { PrestVectorClient } from "../backends/prest.js";

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const USAGE = "Usage: pam-server [serve]\n       pam-server migrate\n       pam-server user add <name> --projects a:rw,b:r,*:r\n       pam-server token revoke <jti>";

function serverKey(): string {
    const key = process.env.PAM_SERVER_KEY ?? "";
    if (key.length < 32) throw new Error("PAM_SERVER_KEY must be set, at least 32 characters");
    return key;
}

function send(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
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

async function serve(port = config.PORT) {
    const key = serverKey();
    if (config.MEMORY_BACKEND !== "postgres") throw new Error("pam-server needs MEMORY_BACKEND=postgres");
    await migrate();
    const client = await connectTools();

    const http = createServer(async (req, res) => {
        try {
            if (req.method !== "POST" || req.url !== "/call") return send(res, 404, "POST /call only");
            const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
            if (!bearer) return send(res, 401, "missing bearer token");
            let claims: { sub: string; jti: string };
            try {
                claims = verifyUserToken(key, bearer);
            } catch (error) {
                return send(res, 401, `invalid token: ${(error as Error).message}`);
            }
            const grants = await grantsFor(claims.sub, claims.jti);
            if (grants.length === 0) return send(res, 401, "token revoked or user has no roles");

            let body: any;
            try {
                body = JSON.parse(await readBody(req));
            } catch (error) {
                return send(res, 400, `bad request body: ${(error as Error).message}`);
            }
            if (typeof body?.tool !== "string" || !body.args || typeof body.args !== "object" || Array.isArray(body.args)) {
                return send(res, 400, "body must be { tool: string, args: object }");
            }
            let reason: string | null;
            try {
                const access = requiredAccess(body.tool, body.args);
                reason = body.tool === "code_graph" ? null : denied(grants, access);
            } catch (error) {
                return send(res, 400, (error as Error).message);
            }
            if (reason) return send(res, 403, reason);

            const readable = (project: string) => denied(grants, { level: "r", projects: [project], caller: project }) === null;
            if (body.tool === "recall" || body.tool === "context") {
                const { recall, context } = await import("../recall.js");
                const out = await userContext.run(claims.sub, () => readableContext.run(readable, () =>
                    body.tool === "recall" ? recall(body.args.project_name, String(body.args.prompt ?? "")) : context(body.args.project_name)));
                return send(res, 200, out);
            }
            const result: any = await userContext.run(claims.sub, () =>
                readableContext.run(readable, () => client.callTool({ name: body.tool, arguments: body.args })));
            const out = (result.content ?? []).map((c: any) => c.text ?? "").join("\n");
            send(res, result.isError ? 422 : 200, out);
        } catch (error) {
            console.error("pam-server call failed:", error);
            if (!res.headersSent) send(res, 500, "internal error");
        }
    });
    await new Promise<void>(resolve => http.listen(port, resolve));
    console.error(`pam-server listening on ${port}`);
    return http;
}

async function migrate() {
    await new PrestVectorClient().migrate();
    await ensureAuthSchema();
}

async function main() {
    const [command, sub, name, flag, spec] = process.argv.slice(2);
    if (!command || command === "serve") {
        await serve();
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
