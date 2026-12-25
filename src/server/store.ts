import { EventEmitter } from "node:events";
import { registerPrestQuery } from "../backends/postgres.js";
import { execRead, execWrite } from "../backends/prest.js";
import type { Grant, Role } from "./auth.js";
import { emptyState, type KarmaState } from "./karma.js";
import config from "../config.js";
import type { SecretRule } from "../secretRules.js";

const LOCATION = "auth";

const SETUP: Array<[string, string]> = [
    ["setup_users", `CREATE TABLE IF NOT EXISTS pam_users (
        name TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        email TEXT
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
    )`],
    ["setup_karma", `CREATE TABLE IF NOT EXISTS pam_karma (
        user_name TEXT PRIMARY KEY REFERENCES pam_users(name) ON DELETE CASCADE,
        state JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`],
    ["setup_audit", `CREATE TABLE IF NOT EXISTS pam_audit (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail JSONB NOT NULL DEFAULT '{}'::jsonb
    )`],
    ["setup_settings", `CREATE TABLE IF NOT EXISTS pam_settings (
        key TEXT PRIMARY KEY,
        value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`],
    ["setup_requests", `CREATE TABLE IF NOT EXISTS pam_requests (
        id BIGSERIAL PRIMARY KEY,
        at TIMESTAMPTZ NOT NULL DEFAULT now(),
        user_name TEXT NOT NULL REFERENCES pam_users(name) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('password', 'ban-lift', 'un-kick', 'ban', 'wrong-ban')),
        message TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
        resolved_by TEXT,
        resolved_at TIMESTAMPTZ
    )`],
    ["setup_requests_open",`CREATE UNIQUE INDEX IF NOT EXISTS pam_requests_one_open ON pam_requests (user_name, kind) WHERE status = 'open'`]
];

const WRITES: Array<[string, string]> = [
    ["add_user", `INSERT INTO pam_users (name) VALUES ({{sqlVal "user"}}) ON CONFLICT (name) DO NOTHING`],
    ["set_role", `INSERT INTO pam_roles (user_name, project, role) VALUES ({{sqlVal "user"}}, {{sqlVal "project"}}, {{sqlVal "role"}})
        ON CONFLICT (user_name, project) DO UPDATE SET role = EXCLUDED.role`],
    ["add_token", `INSERT INTO pam_tokens (jti, user_name) VALUES ({{sqlVal "jti"}}, {{sqlVal "user"}})`],
    ["revoke_token", `UPDATE pam_tokens SET revoked_at = now() WHERE jti = {{sqlVal "jti"}} AND revoked_at IS NULL`],
    ["revoke_user_tokens", `UPDATE pam_tokens SET revoked_at = now() WHERE user_name = {{sqlVal "user"}} AND revoked_at IS NULL`],
    ["delete_roles", `DELETE FROM pam_roles WHERE user_name = {{sqlVal "user"}}`],
    ["delete_user", `DELETE FROM pam_users WHERE name = {{sqlVal "user"}}`],
    ["bind_email", `UPDATE pam_users SET email = {{sqlVal "email"}} WHERE name = {{sqlVal "user"}} AND email IS NULL`],
    ["clear_email", `UPDATE pam_users SET email = NULL WHERE name = {{sqlVal "user"}}`],
    ["audit_add", `INSERT INTO pam_audit (actor, action, target, detail) VALUES ({{sqlVal "actor"}}, {{sqlVal "action"}}, {{sqlVal "target"}}, {{sqlVal "detail"}}::jsonb)`],
    ["karma_put", `INSERT INTO pam_karma (user_name, state) VALUES ({{sqlVal "user"}}, {{sqlVal "state"}}::jsonb)
        ON CONFLICT (user_name) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`],
    ["setting_put", `INSERT INTO pam_settings (key, value) VALUES ({{sqlVal "key"}}, {{sqlVal "value"}}::jsonb)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`],
    ["setting_delete", `DELETE FROM pam_settings WHERE key = {{sqlVal "key"}}`],
    ["request_add", `INSERT INTO pam_requests (user_name, kind, message) SELECT name, {{sqlVal "kind"}}, {{sqlVal "message"}} FROM pam_users WHERE lower(name) = lower({{sqlVal "user"}})
        ON CONFLICT (user_name, kind) WHERE status = 'open' DO UPDATE SET message = EXCLUDED.message, at = now()`],
    ["request_resolve", `UPDATE pam_requests SET status = {{sqlVal "status"}}, resolved_by = {{sqlVal "actor"}}, resolved_at = now() WHERE id = {{sqlVal "id"}}::bigint AND status = 'open'`]
];

const LIST_REQUESTS = `SELECT id, at, user_name, kind, message, status, resolved_by, resolved_at FROM pam_requests ORDER BY (status = 'open') DESC, id DESC LIMIT 200`;
const REQUEST_GET = `SELECT id, user_name, kind, status FROM pam_requests WHERE id = {{sqlVal "id"}}::bigint`;

const TOKEN_GRANTS = `SELECT r.project, r.role FROM pam_tokens t
    JOIN pam_roles r ON r.user_name = t.user_name
    WHERE t.jti = {{sqlVal "jti"}} AND t.user_name = {{sqlVal "user"}} AND t.revoked_at IS NULL`;

const USER_GRANTS = `SELECT project, role FROM pam_roles WHERE user_name = {{sqlVal "user"}}`;

const USER_EMAIL = `SELECT email FROM pam_users WHERE name = {{sqlVal "user"}}`;

const EMAIL_COLUMN = `SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'pam_users' AND column_name = 'email'`;

const LIST_USERS = `SELECT u.name, u.created_at, u.email,
    COALESCE((SELECT json_agg(json_build_object('project', r.project, 'role', r.role) ORDER BY r.project) FROM pam_roles r WHERE r.user_name = u.name), '[]'::json) AS roles,
    COALESCE((SELECT json_agg(json_build_object('jti', t.jti, 'created_at', t.created_at, 'revoked_at', t.revoked_at) ORDER BY t.created_at DESC) FROM pam_tokens t WHERE t.user_name = u.name), '[]'::json) AS tokens,
    (SELECT k.state FROM pam_karma k WHERE k.user_name = u.name) AS karma
    FROM pam_users u ORDER BY u.name`;

const LIST_PROJECTS = `SELECT substr(name, 13) AS project FROM memory_collections WHERE left(name, 12) = 'memory_bank_' ORDER BY 1`;

const LIST_AUDIT = `SELECT id, at, actor, action, target, detail FROM pam_audit WHERE {{sqlVal "user"}} = '' OR target = {{sqlVal "user"}} ORDER BY id DESC LIMIT 200`;

const MEM_COLUMNS = `SELECT id, payload->>'type' AS type, left(payload->>'content', 400) AS content, payload->>'timestamp' AS ts, payload->>'visibility' AS visibility FROM memory_points`;
const MEM_NODES = `${MEM_COLUMNS} WHERE collection = {{sqlVal "collection"}} AND payload->>'type' NOT IN ('knowledgeLink', 'projectSettings') AND payload->>'content' NOT LIKE 'Initial placeholder for %' AND ({{sqlVal "type"}} = '' OR payload->>'type' = {{sqlVal "type"}}) AND id > {{sqlVal "after"}} ORDER BY id LIMIT 500`;
const MEM_BY_IDS = `${MEM_COLUMNS.replace("left(payload->>'content', 400)", "payload->>'content'")} WHERE collection = {{sqlVal "collection"}} AND id = ANY(string_to_array({{sqlVal "ids"}}, ','))`;
const MEM_LINKS = `SELECT id, payload->'metadata'->>'sourceId' AS source, payload->'metadata'->>'targetId' AS target, payload->'metadata'->>'linkType' AS relation FROM memory_points WHERE collection = {{sqlVal "collection"}} AND payload->>'type' = 'knowledgeLink' LIMIT 5000`;
const MEM_TYPES = `SELECT payload->>'type' AS type, count(*) AS n FROM memory_points WHERE collection = {{sqlVal "collection"}} AND payload->>'type' NOT IN ('knowledgeLink', 'projectSettings') AND payload->>'content' NOT LIKE 'Initial placeholder for %' GROUP BY 1 ORDER BY 1`;
const CODE_COLUMNS = `SELECT payload->'metadata'->>'node_id' AS id, payload->'metadata'->>'label' AS label, payload->'metadata'->>'source_file' AS file, payload->'metadata'->>'source_location' AS location, payload->'metadata'->'out' AS out, payload->'metadata'->'in' AS "in" FROM memory_points`;
const CODE_NODES = `${CODE_COLUMNS} WHERE collection = {{sqlVal "collection"}} AND payload->>'type' = 'codeNode' AND payload->'metadata'->>'node_id' > {{sqlVal "after"}} ORDER BY 1 LIMIT 500`;
const CODE_BY_IDS = `${CODE_COLUMNS} WHERE collection = {{sqlVal "collection"}} AND payload->>'type' = 'codeNode' AND payload->'metadata'->>'node_id' = ANY(string_to_array({{sqlVal "ids"}}, chr(10)))`;
const CODE_COUNT = `SELECT count(*) AS n FROM memory_points WHERE collection = {{sqlVal "collection"}} AND payload->>'type' = 'codeNode'`;
const LIST_CODE_PROJECTS = `SELECT substr(name, 12) AS project FROM memory_collections WHERE left(name, 11) = 'code_graph_' ORDER BY 1`;

const SETTING_GET = `SELECT value FROM pam_settings WHERE key = {{sqlVal "key"}}`;

const SECRET_RULES = `SELECT value FROM pam_settings WHERE left(key, 12) = 'secret_rule:' ORDER BY key`;

const KARMA_GET = `SELECT state FROM pam_karma WHERE user_name = {{sqlVal "user"}}`;

const TOKEN_STATE = `SELECT jti, user_name, revoked_at FROM pam_tokens WHERE jti = {{sqlVal "jti"}}`;

export async function ensureAuthSchema(): Promise<void> {
    for (const [name, sql] of SETUP) {
        await registerPrestQuery(LOCATION, name, "SELECT 1", sql);
        await execWrite(LOCATION, name, {});
    }
    for (const [name, sql] of WRITES) await registerPrestQuery(LOCATION, name, "SELECT 1", sql);
    await registerPrestQuery(LOCATION, "token_grants", TOKEN_GRANTS);
    await registerPrestQuery(LOCATION, "token_state", TOKEN_STATE);
    await registerPrestQuery(LOCATION, "karma_get", KARMA_GET);
    await registerPrestQuery(LOCATION, "setting_get", SETTING_GET);
    await registerPrestQuery(LOCATION, "secret_rules", SECRET_RULES);
    await registerPrestQuery(LOCATION, "user_grants", USER_GRANTS);
    await registerPrestQuery(LOCATION, "list_users", LIST_USERS);
    await registerPrestQuery(LOCATION, "user_email", USER_EMAIL);
    await registerPrestQuery(LOCATION, "email_column", EMAIL_COLUMN);
    await registerPrestQuery(LOCATION, "list_projects", LIST_PROJECTS);
    await registerPrestQuery(LOCATION, "list_audit", LIST_AUDIT);
    await registerPrestQuery(LOCATION, "list_requests", LIST_REQUESTS);
    await registerPrestQuery(LOCATION, "request_get", REQUEST_GET);
    for (const [name, sql] of Object.entries({ mem_nodes: MEM_NODES, mem_by_ids: MEM_BY_IDS, mem_links: MEM_LINKS, mem_types: MEM_TYPES, code_nodes: CODE_NODES, code_by_ids: CODE_BY_IDS, code_count: CODE_COUNT, list_code_projects: LIST_CODE_PROJECTS })) {
        await registerPrestQuery(LOCATION, name, sql);
    }
}

const json = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;

export async function hasEmailColumn(): Promise<boolean> {
    try {
        return Number((await execRead(LOCATION, "email_column", {}))[0]?.n) > 0;
    } catch {
        return false;
    }
}

export async function bindEmail(user: string, email: string): Promise<{ email: string | null; bound: boolean }> {
    const [before] = await execRead(LOCATION, "user_email", { user });
    if (before?.email) return { email: String(before.email), bound: false };
    await execWrite(LOCATION, "bind_email", { user, email });
    const [after] = await execRead(LOCATION, "user_email", { user });
    return { email: after?.email ? String(after.email) : null, bound: after?.email === email };
}

export async function clearEmail(user: string): Promise<void> {
    await execWrite(LOCATION, "clear_email", { user });
}

export async function listUsers(): Promise<Array<{ name: string; created_at: string; email: string | null; roles: Grant[]; tokens: Array<{ jti: string; created_at: string; revoked_at: string | null }>; karma: KarmaState }>> {
    const rows = await execRead(LOCATION, "list_users", {});
    return rows.map(row => ({
        name: String(row.name),
        created_at: String(row.created_at),
        email: row.email ? String(row.email) : null,
        roles: json(row.roles) ?? [],
        tokens: json(row.tokens) ?? [],
        karma: karmaState(String(row.name), json(row.karma))
    }));
}

export async function listProjectNames(): Promise<string[]> {
    return (await execRead(LOCATION, "list_projects", {})).map(row => String(row.project));
}

export async function listAudit(user = ""): Promise<Array<Record<string, any>>> {
    return (await execRead(LOCATION, "list_audit", { user })).map(row => ({ ...row, detail: json(row.detail) ?? {} }));
}

export async function getSetting(key: string): Promise<Record<string, unknown>> {
    return json((await execRead(LOCATION, "setting_get", { key }))[0]?.value) ?? {};
}

export async function putSetting(key: string, value: Record<string, unknown>): Promise<void> {
    await execWrite(LOCATION, "setting_put", { key, value: JSON.stringify(value) });
}

export async function listSecretRules(): Promise<SecretRule[]> {
    return (await execRead(LOCATION, "secret_rules", {})).map(row => json(row.value) as SecretRule);
}

export async function putSecretRule(rule: SecretRule): Promise<void> {
    await putSetting(`secret_rule:${rule.id}`, rule);
}

export async function deleteSecretRule(id: string): Promise<void> {
    await execWrite(LOCATION, "setting_delete", { key: `secret_rule:${id}` });
}

export async function audit(actor: string, action: string, target: string, detail: Record<string, unknown> = {}): Promise<void> {
    await execWrite(LOCATION, "audit_add", { actor, action, target, detail: JSON.stringify(detail) });
}

export type RequestKind = "password" | "ban-lift" | "un-kick" | "ban" | "wrong-ban";

export const requestEvents = new EventEmitter().setMaxListeners(0);

export async function addRequest(user: string, kind: RequestKind, message: string): Promise<void> {
    await execWrite(LOCATION, "request_add", { user, kind, message });
    requestEvents.emit("request", { user, kind });
}

export async function listRequests(): Promise<Array<Record<string, any>>> {
    return execRead(LOCATION, "list_requests", {});
}

export async function getRequest(id: string): Promise<Record<string, any> | undefined> {
    return (await execRead(LOCATION, "request_get", { id }))[0];
}

export async function resolveRequest(id: string, status: "done" | "dismissed", actor: string): Promise<void> {
    await execWrite(LOCATION, "request_resolve", { id, status, actor });
}

export async function setRoles(user: string, grants: Grant[]): Promise<void> {
    await execWrite(LOCATION, "delete_roles", { user });
    for (const g of grants) await execWrite(LOCATION, "set_role", { user, project: g.project, role: g.role });
}

export async function addToken(user: string, jti: string): Promise<void> {
    await execWrite(LOCATION, "add_token", { jti, user });
}

export async function revokeUserTokens(user: string): Promise<void> {
    await execWrite(LOCATION, "revoke_user_tokens", { user });
}

export async function deleteUser(user: string): Promise<void> {
    await execWrite(LOCATION, "delete_user", { user });
}

export async function addUser(user: string, grants: Grant[], jti: string): Promise<void> {
    await execWrite(LOCATION, "add_user", { user });
    for (const g of grants) await execWrite(LOCATION, "set_role", { user, project: g.project, role: g.role });
    await execWrite(LOCATION, "add_token", { jti, user });
    await saveKarma(user, emptyState());
}

export async function ensureUser(user: string, grants: Grant[]): Promise<void> {
    await execWrite(LOCATION, "add_user", { user });
    for (const g of grants) await execWrite(LOCATION, "set_role", { user, project: g.project, role: g.role });
}

export async function userGrants(user: string): Promise<Grant[]> {
    const rows = await execRead(LOCATION, "user_grants", { user });
    return rows.map(row => ({ project: String(row.project), role: row.role as Role }));
}

export async function kickUser(user: string): Promise<void> {
    await execWrite(LOCATION, "revoke_user_tokens", { user });
    await execWrite(LOCATION, "delete_roles", { user });
    await saveKarma(user, { ...emptyState(), kicked: true });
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

/** The admin can be limited and flagged, never banned or kicked; an old ban or kick is dropped on read. */
function karmaState(user: string, saved: unknown): KarmaState {
    const state = { ...emptyState(), ...(saved as Partial<KarmaState> ?? {}) };
    if (user.toLowerCase() !== config.PAM_ADMIN_USER.toLowerCase()) return { ...state, neverBan: false };
    return { ...state, bansServed: 0, banUntil: null, banSerious: false, kicked: false, banReason: undefined, neverBan: true };
}

export async function loadKarma(user: string): Promise<KarmaState> {
    const [row] = await execRead(LOCATION, "karma_get", { user });
    return karmaState(user, json(row?.state));
}

// shortcut: read-modify-write without a lock, concurrent calls by one user can drop an update; move to SQL increments if that matters.
export async function saveKarma(user: string, state: KarmaState): Promise<void> {
    await execWrite(LOCATION, "karma_put", { user, state: JSON.stringify(state) });
}

export async function graphRead(query: string, params: Record<string, string>): Promise<Array<Record<string, any>>> {
    return (await execRead(LOCATION, query, params)).map(row => ({ ...row, ...(row.out !== undefined ? { out: json(row.out) ?? [], in: json(row.in) ?? [] } : {}) }));
}
