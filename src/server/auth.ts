import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { base64url } from "../backends/postgres.js";

export type Role = "r" | "rw" | "admin";
export type Grant = { project: string; role: Role };
export type Access = { level: Role; projects: string[]; caller: string };

const RANK: Record<Role, number> = { r: 1, rw: 2, admin: 3 };
const ADMIN_OPS = new Set(["delete_collection", "create_collection", "purge", "set_visibility"]);
const WRITE_OPS = new Set(["import", "restore"]);

function hmac(key: string, data: string): Buffer {
    return createHmac("sha256", key).update(data).digest();
}

export function signUserToken(key: string, user: string, jti: string = randomUUID()): { token: string; jti: string } {
    const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = base64url(JSON.stringify({ sub: user, jti }));
    return { token: `${header}.${payload}.${base64url(hmac(key, `${header}.${payload}`))}`, jti };
}

export function verifyUserToken(key: string, token: string): { sub: string; jti: string } {
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("malformed token");
    const [header, payload, signature] = parts;
    const expected = hmac(key, `${header}.${payload}`);
    const given = Buffer.from(signature, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("bad signature");
    if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "HS256") throw new Error("unsupported alg");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof claims.sub !== "string" || !claims.sub || typeof claims.jti !== "string" || !claims.jti) throw new Error("missing claims");
    return { sub: claims.sub, jti: claims.jti };
}

export function parseGrants(spec: string): Grant[] {
    return spec.split(",").filter(Boolean).map(item => {
        const at = item.lastIndexOf(":");
        const project = item.slice(0, at);
        const role = item.slice(at + 1) as Role;
        if (at <= 0 || !(role in RANK)) throw new Error(`Bad grant "${item}"; use project:r, project:rw or project:admin`);
        return { project, role };
    });
}

export function requiredAccess(tool: string, args: Record<string, any>): Access {
    const caller = args?.project_name;
    if (typeof caller !== "string" || !caller) throw new Error("project_name is required");
    const op = args.op;
    let level: Role;
    if (tool === "memory_read") level = "r";
    else if (tool === "memory_create" || tool === "memory_update" || tool === "memory_delete") level = "rw";
    else if (tool === "memory_context") level = args.product_context || args.active_context ? "rw" : "r";
    else if (tool === "memory_graph") level = op === "neighbors" ? "r" : "rw";
    else if (tool === "memory_admin") {
        level = ADMIN_OPS.has(op) ? "admin" : WRITE_OPS.has(op) ? "rw" : "r";
    }
    else if (tool === "code_graph") {
        if (op === "index" && !Array.isArray(args.nodes)) throw new Error("code_graph op=index reads the server's disk; run it on the client");
        level = op === "index" ? "rw" : "r";
    } else if (tool === "recall" || tool === "context") level = "r";
    else throw new Error(`Unknown tool ${tool}`);
    const target = args.target_project;
    const targets = (Array.isArray(target) ? target : target ? [target] : []).filter((t: unknown) => t !== caller);
    if (targets.some((t: unknown) => typeof t !== "string")) throw new Error("target_project must be a string");
    return { level, projects: targets.length ? targets : [caller], caller };
}

export const PERSONAL_PREFIX = "personal-";

export function personalProject(user: string): string {
    return `${PERSONAL_PREFIX}${user}`;
}

export function roleFor(grants: Grant[], project: string): number {
    const personal = project.startsWith(PERSONAL_PREFIX);
    return Math.max(0, ...grants.filter(g => g.project === project || (g.project === "*" && (!personal || g.role === "admin"))).map(g => RANK[g.role]));
}

export function createRefusal(grants: Grant[], project: string, assignedToOthers: boolean): string | null {
    if (project === "*" || project !== project.trim() || project.length > 200) return `"${project}" is not a valid project name`;
    if (project.startsWith(PERSONAL_PREFIX)) return `${PERSONAL_PREFIX}* names are reserved for personal memory`;
    const holds = grants.some(g => g.project === project) || roleFor(grants, project) >= RANK.admin;
    return assignedToOthers && !holds ? `project ${project} is already assigned to other users; ask the PAM-server admin for a role on it` : null;
}

export function denied(grants: Grant[], access: Access): string | null {
    if (roleFor(grants, access.caller) < RANK.r) return `no access to project ${access.caller}`;
    const missing = access.projects.filter(p => roleFor(grants, p) < RANK[access.level]);
    return missing.length ? `needs ${access.level} on ${missing.join(", ")}` : null;
}
