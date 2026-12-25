import { personalProject, roleFor, signUserToken, type Grant, type Role } from "./auth.js";
import { activeFlags, banByAdmin, emptyState, standing, banned, BASE_BAN_MS, EXPIRY, FORCED_SYNC_LIMIT, HIGHEST_KARMA, HIGH_KARMA, KICK_AFTER_BANS, PRIVATE_LIMIT } from "./karma.js";
import { buildFlags } from "../buildFlags.js";
import { tuning, TUNING_RANGE, type Tuning } from "../constants.js";
import { addRequest, addToken, addUser, audit, clearEmail, deleteSecretRule, deleteUser, getRequest, graphRead, listAudit, listProjectNames, listRequests, listSecretRules, listUsers, loadKarma, putSecretRule, resolveRequest, revokeToken, revokeUserTokens, saveKarma, setRoles, putSetting, userGrants } from "./store.js";
import { generatePassword } from "./admin.js";
import { builtInRuleCount, checkRule, customRules, isBuiltInRule, MAX_CUSTOM_RULES, MAX_RULE_FILE_CHARS, parseRuleFile, setCustomRules, type SecretRule } from "../secretRules.js";

export type ConsoleContext = {
    key: string;
    actor: string;
    kickOff: (user: string) => Promise<void>;
    makePersonal: (user: string) => Promise<void>;
    createLogin?: (user: string, password: string) => Promise<void>;
    deleteLogin?: (user: string) => Promise<void>;
    setPassword?: (user: string, password: string) => Promise<boolean>;
};

export const USER_PATHS = new Set(["me", "graph/projects", "graph/memory", "graph/memory/nodes", "graph/code", "graph/code/nodes", "me/token", "me/token/copy", "me/request", "me/audit"]);
const MESSAGE_LIMIT = 1000;
const MAX_BAN_HOURS = 8760;

function pickPassword(body: any): string | { error: string } {
    if (body?.generate === true) return generatePassword();
    if (typeof body?.password !== "string" || body.password.length < 12) return { error: "type a password of 12 or more characters, or choose generate" };
    return body.password;
}
export type ConsoleResult = { status: number; data?: unknown; reason?: string };

const NAME = /^[a-z0-9._-]{1,64}$/i;
const ROLES = new Set<Role>(["r", "rw", "admin"]);

function parseGrantList(value: unknown): Grant[] | string {
    if (!Array.isArray(value) || value.length === 0) return "choose at least one project and role";
    const grants: Grant[] = [];
    for (const item of value) {
        const project = typeof item?.project === "string" ? item.project.trim() : "";
        if (!project || project.length > 200) return "every role needs a project";
        if (!ROLES.has(item?.role)) return `role for ${project} must be r, rw or admin`;
        if (grants.some(g => g.project === project)) return `${project} is listed twice`;
        grants.push({ project, role: item.role });
    }
    return grants;
}

async function findUser(name: unknown) {
    if (typeof name !== "string") return undefined;
    return (await listUsers()).find(u => u.name === name);
}

const MAX_IDS = 200;

async function readableBy(actor: string, admin: boolean): Promise<(project: string) => boolean> {
    if (admin) return () => true;
    const grants = await userGrants(actor);
    grants.push({ project: personalProject(actor), role: "rw" });
    return project => roleFor(grants, project) > 0;
}

export async function consoleGet(path: string, query: URLSearchParams = new URLSearchParams(), actor = "", admin = false): Promise<ConsoleResult> {
    const project = query.get("project") ?? "";
    if (path === "me") return { status: 200, data: { tokens: (await findUser(actor))?.tokens ?? [] } };
    if (path === "graph/projects") {
        const [memory, code, readable] = await Promise.all([listProjectNames(), graphRead("list_code_projects", {}), readableBy(actor, admin)]);
        return { status: 200, data: { memory: memory.filter(readable), code: code.map(r => String(r.project)).filter(readable) } };
    }
    if (path.startsWith("graph/") && !project) return { status: 400, reason: "choose a project" };
    if (path.startsWith("graph/") && !(await readableBy(actor, admin))(project)) return { status: 403, reason: `you have no role on ${project}` };
    const ids = (query.get("ids") ?? "").split("\n").filter(Boolean);
    if (ids.length > MAX_IDS) return { status: 400, reason: `ask for at most ${MAX_IDS} nodes at a time` };
    const memory = `memory_bank_${project}`;
    const code = `code_graph_${project}`;
    if (path === "graph/memory") {
        const after = query.get("after") ?? "";
        const [nodes, links, types] = await Promise.all([
            graphRead("mem_nodes", { collection: memory, type: query.get("type") ?? "", after }),
            after ? Promise.resolve(undefined) : graphRead("mem_links", { collection: memory }),
            after ? Promise.resolve(undefined) : graphRead("mem_types", { collection: memory })
        ]);
        return { status: 200, data: { nodes, links, types, next: nodes.length === 500 ? nodes[nodes.length - 1].id : null } };
    }
    if (path === "graph/memory/nodes") return { status: 200, data: { nodes: await graphRead("mem_by_ids", { collection: memory, ids: ids.join(",") }) } };
    if (path === "graph/code") {
        const after = query.get("after") ?? "";
        const [nodes, count] = await Promise.all([
            graphRead("code_nodes", { collection: code, after }),
            after ? Promise.resolve(undefined) : graphRead("code_count", { collection: code })
        ]);
        return { status: 200, data: { nodes, total: count ? Number(count[0]?.n ?? 0) : undefined, next: nodes.length === 500 ? nodes[nodes.length - 1].id : null } };
    }
    if (path === "graph/code/nodes") return { status: 200, data: { nodes: await graphRead("code_by_ids", { collection: code, ids: ids.join("\n") }) } };
    if (path === "users") {
        const now = Date.now();
        const users = (await listUsers()).map(u => ({
            name: u.name,
            created_at: u.created_at,
            email: u.email,
            roles: u.roles,
            tokens: u.tokens,
            karma: u.karma.karma,
            standing: standing(u.karma, now),
            banned_until: banned(u.karma, now) ? u.karma.banUntil : null,
            bans: u.karma.bansServed,
            kicked: u.karma.kicked,
            flags: activeFlags(u.karma, now),
            sync_pending: u.karma.syncPending,
            never_ban: Boolean(u.karma.neverBan)
        }));
        return { status: 200, data: { users } };
    }
    if (path === "projects") return { status: 200, data: { projects: await listProjectNames() } };
    if (path === "audit") return { status: 200, data: { rows: await listAudit(query.get("user") ?? "") } };
    if (path === "me/audit") return { status: 200, data: { rows: await listAudit(actor) } };
    if (path === "requests") return { status: 200, data: { rows: await listRequests() } };
    if (path === "secret-rules") return { status: 200, data: { builtIn: builtInRuleCount, rules: customRules() } };
    if (path === "settings") return {
        status: 200,
        data: {
            tuning,
            range: TUNING_RANGE,
            fixed: {
                bans: buildFlags.bans,
                secretScan: buildFlags.secretScan,
                firstBanHours: BASE_BAN_MS / 3_600_000,
                kickAfterBans: KICK_AFTER_BANS,
                privateWriteLimit: PRIVATE_LIMIT,
                forcedSyncLimit: FORCED_SYNC_LIMIT,
                highKarma: HIGH_KARMA,
                highestKarma: HIGHEST_KARMA,
                minorFlagDays: EXPIRY.minor / 86_400_000,
                seriousFlagDays: EXPIRY.serious / 86_400_000
            }
        }
    };
    return { status: 404, reason: "unknown console page" };
}

async function addSecretRules(input: { rule?: unknown; file?: unknown }, actor: string): Promise<ConsoleResult> {
    const single = input.file === undefined;
    let raw: any[] = [input.rule];
    let ignoredAllowlist = false;
    if (!single) {
        if (typeof input.file !== "string" || input.file.length > MAX_RULE_FILE_CHARS) return { status: 400, reason: "choose a gitleaks file of up to 1 MB" };
        try { ({ rules: raw, ignoredAllowlist } = parseRuleFile(input.file)); } catch (error) { return { status: 400, reason: (error as Error).message }; }
    }
    const known = new Set(customRules().map(r => r.id));
    const ready = new Map<string, SecretRule>();
    const skipped: Array<{ id: string; reason: string }> = [];
    let builtIn = 0;
    for (const item of raw) {
        const id = String(item?.id ?? "unnamed").slice(0, 100);
        if (isBuiltInRule(id)) {
            if (single) return { status: 409, reason: `${id} is already built in; choose another name` };
            builtIn++;
            continue;
        }
        if (single && known.has(id)) return { status: 409, reason: `${id} already exists; remove it first` };
        try { ready.set(id, checkRule(item)); } catch (error) {
            if (single) return { status: 400, reason: (error as Error).message };
            skipped.push({ id, reason: (error as Error).message });
        }
        // each check can take 300 ms, so let other requests in between
        await new Promise(resolve => setImmediate(resolve));
    }
    const added = [...ready.keys()].filter(id => !known.has(id));
    if (known.size + added.length > MAX_CUSTOM_RULES) return { status: 400, reason: `the server keeps at most ${MAX_CUSTOM_RULES} added rules` };
    for (const rule of ready.values()) await putSecretRule(rule);
    if (ready.size) {
        setCustomRules(await listSecretRules());
        await audit(actor, "add secret rules", "server", { count: ready.size, rules: [...ready.keys()].slice(0, 20) });
    }
    return { status: 200, data: { added: added.length, updated: ready.size - added.length, builtIn, skipped, ignoredAllowlist } };
}

export async function consolePost(path: string, body: any, ctx: ConsoleContext): Promise<ConsoleResult> {
    const name = body?.name;
    if (path === "users") {
        if (typeof name !== "string" || !NAME.test(name)) return { status: 400, reason: "user name may use letters, numbers, dot, dash and underscore, up to 64 characters" };
        if (await findUser(name)) return { status: 409, reason: `${name} already exists` };
        const grants = parseGrantList(body.grants);
        if (typeof grants === "string") return { status: 400, reason: grants };
        const password = ctx.createLogin ? pickPassword(body) : undefined;
        if (typeof password === "object") return { status: 400, reason: password.error };
        const { token, jti } = signUserToken(ctx.key, name);
        await addUser(name, grants, jti);
        await ctx.makePersonal(name);
        if (password) await ctx.createLogin!(name, password);
        await audit(ctx.actor, "add user", name, { grants, password: password ? (body.generate ? "generated" : "typed") : "none" });
        return { status: 200, data: { token, password } };
    }
    if (path === "me/request") {
        const message = typeof body?.message === "string" ? body.message.slice(0, MESSAGE_LIMIT) : "";
        if (body?.kind === "wrong-ban") {
            const ban = (await listAudit(ctx.actor)).find(r => String(r.id) === String(body.id) && r.action === "ban" && r.actor === "pam-server");
            if (!ban) return { status: 404, reason: "no such ban on your account" };
            const d = ban.detail;
            await addRequest(ctx.actor, "wrong-ban", `Ban #${ban.id}: ${d.kind} (${d.severity}) through ${d.tool} on ${d.project}, until ${d.until}. ${message}`.trim());
            await audit(ctx.actor, "report wrong ban", ctx.actor, { id: ban.id });
            return { status: 200, data: {} };
        }
        if (!banned(await loadKarma(ctx.actor), Date.now())) return { status: 409, reason: "you are not banned" };
        await addRequest(ctx.actor, "ban-lift", message);
        await audit(ctx.actor, "request ban lift", ctx.actor);
        return { status: 200, data: {} };
    }
    if (path === "requests/resolve") {
        const request = typeof body?.id === "string" || typeof body?.id === "number" ? await getRequest(String(body.id)) : undefined;
        if (!request) return { status: 404, reason: "no such request" };
        if (request.status !== "open") return { status: 409, reason: "request is already closed" };
        if (body.status !== "done" && body.status !== "dismissed") return { status: 400, reason: "status must be done or dismissed" };
        await resolveRequest(String(request.id), body.status, ctx.actor);
        await audit(ctx.actor, `request ${body.status}`, String(request.user_name), { id: request.id, kind: request.kind });
        return { status: 200, data: {} };
    }
    if (path === "token/revoke") {
        const user = (await listUsers()).find(u => u.tokens.some(t => t.jti === body?.jti));
        if (!user) return { status: 404, reason: "no such token" };
        await revokeToken(body.jti);
        await audit(ctx.actor, "revoke token", user.name, { jti: body.jti });
        return { status: 200, data: {} };
    }
    if (path === "settings") {
        const next: Tuning = { ...tuning };
        for (const [key, value] of Object.entries(body?.tuning ?? {})) {
            const range = TUNING_RANGE[key as keyof Tuning];
            if (!range) return { status: 400, reason: `unknown setting ${key}` };
            if (typeof value !== "number" || !Number.isFinite(value) || value < range.min || value > range.max || (range.whole && !Number.isInteger(value))) {
                return { status: 400, reason: `${key} must be a ${range.whole ? "whole number" : "number"} from ${range.min} to ${range.max}` };
            }
            next[key as keyof Tuning] = value;
        }
        if (next.hiveDefaultLimit > next.hiveMaxLimit) return { status: 400, reason: "results per project can't be more than the most results per project" };
        await putSetting("tuning", next);
        await audit(ctx.actor, "change settings", "server", { from: { ...tuning }, to: next });
        Object.assign(tuning, next);
        return { status: 200, data: { tuning } };
    }
    if (path === "secret-rules" || path === "secret-rules/upload") return addSecretRules(path === "secret-rules" ? { rule: body?.rule } : { file: body?.file }, ctx.actor);
    if (path === "secret-rules/remove") {
        if (!customRules().some(r => r.id === body?.id)) return { status: 404, reason: "no such rule" };
        await deleteSecretRule(body.id);
        setCustomRules(await listSecretRules());
        await audit(ctx.actor, "remove secret rule", "server", { rules: [body.id] });
        return { status: 200, data: {} };
    }
    if (path === "me/token/copy") {
        const me = (await listUsers()).find(u => u.name === ctx.actor);
        const active = me?.tokens.find(t => !t.revoked_at);
        if (!active) return { status: 404, reason: "you have no active key; create one first" };
        await audit(ctx.actor, "copy own key", ctx.actor, { jti: active.jti });
        return { status: 200, data: { token: signUserToken(ctx.key, ctx.actor, active.jti).token } };
    }
    if (path === "me/token") {
        await revokeUserTokens(ctx.actor);
        const { token, jti } = signUserToken(ctx.key, ctx.actor);
        await addToken(ctx.actor, jti);
        await audit(ctx.actor, "rotate own key", ctx.actor, { jti });
        return { status: 200, data: { token, name: ctx.actor } };
    }
    const user = await findUser(name);
    if (!user) return { status: 404, reason: "no such user" };
    if (path === "email/clear") {
        if (!user.email) return { status: 409, reason: `${user.name} has no email bound` };
        await clearEmail(user.name);
        await audit(ctx.actor, "clear email", user.name, { email: user.email });
        return { status: 200, data: {} };
    }
    if (path === "standing/reset") {
        if (user.karma.kicked) return { status: 409, reason: `${user.name} is kicked; let them back in instead` };
        const from = standing(user.karma, Date.now());
        await saveKarma(user.name, { ...emptyState(), karma: user.karma.karma });
        await audit(ctx.actor, "reset standing", user.name, { standing: from, until: user.karma.banUntil });
        return { status: 200, data: {} };
    }
    if (user.name === ctx.actor) return { status: 400, reason: "the console admin can't be changed here" };
    if (path === "roles") {
        if (user.karma.kicked) return { status: 409, reason: `${user.name} is kicked; un-kick first` };
        const grants = parseGrantList(body.grants);
        if (typeof grants === "string") return { status: 400, reason: grants };
        await setRoles(user.name, grants);
        await audit(ctx.actor, "edit roles", user.name, { from: user.roles, to: grants });
        return { status: 200, data: {} };
    }
    if (path === "token/reissue") {
        if (user.karma.kicked) return { status: 409, reason: `${user.name} is kicked; un-kick first` };
        await revokeUserTokens(user.name);
        const { token, jti } = signUserToken(ctx.key, user.name);
        await addToken(user.name, jti);
        await audit(ctx.actor, "reissue token", user.name, { jti });
        return { status: 200, data: { token } };
    }
    if (path === "password/reset") {
        if (!ctx.setPassword) return { status: 409, reason: "Console sign-in is off on this server" };
        const password = pickPassword(body);
        if (typeof password === "object") return { status: 400, reason: password.error };
        if (!(await ctx.setPassword(user.name, password)) && ctx.createLogin) await ctx.createLogin(user.name, password);
        await audit(ctx.actor, "reset password", user.name, { password: body.generate ? "generated" : "typed" });
        return { status: 200, data: { password } };
    }
    if (path === "ban") {
        const { hours } = body;
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
        if (user.karma.neverBan) return { status: 400, reason: "the admin can't be banned" };
        if (user.karma.kicked) return { status: 409, reason: `${user.name} is already kicked` };
        if (!Number.isInteger(hours) || hours < 1 || hours > MAX_BAN_HOURS) return { status: 400, reason: `hours must be a whole number from 1 to ${MAX_BAN_HOURS}` };
        if (!reason) return { status: 400, reason: "write a reason; the user sees it" };
        banByAdmin(user.karma, hours, reason, Date.now());
        await saveKarma(user.name, user.karma);
        await audit(ctx.actor, "ban", user.name, { reason, until: new Date(user.karma.banUntil!).toISOString() });
        return { status: 200, data: {} };
    }
    if (path === "kick") {
        if (user.karma.neverBan) return { status: 400, reason: "the admin can't be kicked" };
        if (user.karma.kicked) return { status: 409, reason: `${user.name} is already kicked` };
        await ctx.kickOff(user.name);
        await audit(ctx.actor, "kick", user.name);
        return { status: 200, data: {} };
    }
    if (path === "unkick") {
        if (!user.karma.kicked) return { status: 409, reason: `${user.name} is not kicked` };
        await saveKarma(user.name, emptyState());
        await audit(ctx.actor, "un-kick", user.name);
        return { status: 200, data: {} };
    }
    if (path === "delete") {
        if (!user.karma.kicked) await ctx.kickOff(user.name);
        await deleteUser(user.name);
        await ctx.deleteLogin?.(user.name);
        await audit(ctx.actor, "delete user", user.name, { roles: user.roles });
        return { status: 200, data: {} };
    }
    return { status: 404, reason: "unknown console action" };
}
