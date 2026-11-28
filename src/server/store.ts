import { registerPrestQuery } from "../backends/postgres.js";
import { execRead, execWrite } from "../backends/prest.js";
import type { Grant, Role } from "./auth.js";

const LOCATION = "auth";

const SETUP: Array<[string, string]> = [
    ["setup_users", `CREATE TABLE IF NOT EXISTS pam_users (
        name TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`],
    ["setup_roles", `CREATE TABLE IF NOT EXISTS pam_roles (
        user_name TEXT NOT NULL REFERENCES pam_users(name) ON DELETE CASCADE,
        project TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('r', 'rw', 'admin')),
        PRIMARY KEY (user_name, project)
    )`],
    ["setup_tokens", `CREATE TABLE IF NOT EXISTS pam_tokens (
        jti TEXT PRIMARY KEY,
        user_name TEXT NOT NULL REFERENCES pam_users(name) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        revoked_at TIMESTAMPTZ
    )`]
];

const WRITES: Array<[string, string]> = [
    ["add_user", `INSERT INTO pam_users (name) VALUES ({{sqlVal "user"}}) ON CONFLICT (name) DO NOTHING`],
    ["set_role", `INSERT INTO pam_roles (user_name, project, role) VALUES ({{sqlVal "user"}}, {{sqlVal "project"}}, {{sqlVal "role"}})
        ON CONFLICT (user_name, project) DO UPDATE SET role = EXCLUDED.role`],
    ["add_token", `INSERT INTO pam_tokens (jti, user_name) VALUES ({{sqlVal "jti"}}, {{sqlVal "user"}})`],
    ["revoke_token", `UPDATE pam_tokens SET revoked_at = now() WHERE jti = {{sqlVal "jti"}} AND revoked_at IS NULL`]
];

const TOKEN_GRANTS = `SELECT r.project, r.role FROM pam_tokens t
    JOIN pam_roles r ON r.user_name = t.user_name
    WHERE t.jti = {{sqlVal "jti"}} AND t.user_name = {{sqlVal "user"}} AND t.revoked_at IS NULL`;

const TOKEN_STATE = `SELECT jti, user_name, revoked_at FROM pam_tokens WHERE jti = {{sqlVal "jti"}}`;

export async function ensureAuthSchema(): Promise<void> {
    for (const [name, sql] of SETUP) {
        await registerPrestQuery(LOCATION, name, "SELECT 1", sql);
        await execWrite(LOCATION, name, {});
    }
    for (const [name, sql] of WRITES) await registerPrestQuery(LOCATION, name, "SELECT 1", sql);
    await registerPrestQuery(LOCATION, "token_grants", TOKEN_GRANTS);
    await registerPrestQuery(LOCATION, "token_state", TOKEN_STATE);
}

export async function addUser(user: string, grants: Grant[], jti: string): Promise<void> {
    await execWrite(LOCATION, "add_user", { user });
    for (const g of grants) await execWrite(LOCATION, "set_role", { user, project: g.project, role: g.role });
    await execWrite(LOCATION, "add_token", { jti, user });
}

export async function revokeToken(jti: string): Promise<boolean> {
    await execWrite(LOCATION, "revoke_token", { jti });
    const [row] = await execRead(LOCATION, "token_state", { jti });
    return Boolean(row?.revoked_at);
}

export async function grantsFor(user: string, jti: string): Promise<Grant[]> {
    const rows = await execRead(LOCATION, "token_grants", { jti, user });
    return rows.map(row => ({ project: String(row.project), role: row.role as Role }));
}
