import { signUserToken, type Grant, type Role } from "./auth.js";
import { emptyState, standing, banned, BASE_BAN_MS, EXPIRY, FORCED_SYNC_LIMIT, HIGHEST_KARMA, HIGH_KARMA, KICK_AFTER_BANS, PRIVATE_LIMIT } from "./karma.js";
import { buildFlags } from "../buildFlags.js";
import { tuning, TUNING_RANGE, type Tuning } from "../constants.js";
import { addToken, addUser, audit, clearEmail, deleteUser, graphRead, listAudit, listProjectNames, listUsers, revokeToken, revokeUserTokens, saveKarma, setRoles, putSetting } from "./store.js";

export type ConsoleContext = { key: string; actor: string; kickOff: (user: string) => Promise<void>; makePersonal: (user: string) => Promise<void> };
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

export async function consoleGet(path: string, query: URLSearchParams = new URLSearchParams()): Promise<ConsoleResult> {
    const project = query.get("project") ?? "";
    if (path === "graph/projects") {
        const [memory, code] = await Promise.all([listProjectNames(), graphRead("list_code_projects", {})]);
        return { status: 200, data: { memory, code: code.map(r => String(r.project)) } };
    }
    if (path.startsWith("graph/") && !project) return { status: 400, reason: "choose a project" };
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
            kicked: u.karma.kicked
        }));
        return { status: 200, data: { users } };
    }
    if (path === "projects") return { status: 200, data: { projects: await listProjectNames() } };
    if (path === "audit") return { status: 200, data: { rows: await listAudit() } };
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

export async function consolePost(path: string, body: any, ctx: ConsoleContext): Promise<ConsoleResult> {
    const name = body?.name;
    if (path === "users") {
        if (typeof name !== "string" || !NAME.test(name)) return { status: 400, reason: "user name may use letters, numbers, dot, dash and underscore, up to 64 characters" };
        if (await findUser(name)) return { status: 409, reason: `${name} already exists` };
        const grants = parseGrantList(body.grants);
        if (typeof grants === "string") return { status: 400, reason: grants };
        const { token, jti } = signUserToken(ctx.key, name);
        await addUser(name, grants, jti);
        await ctx.makePersonal(name);
        await audit(ctx.actor, "add user", name, { grants });
        return { status: 200, data: { token } };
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
    if (path === "kick") {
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
        await audit(ctx.actor, "delete user", user.name, { roles: user.roles });
        return { status: 200, data: {} };
    }
    return { status: 404, reason: "unknown console action" };
}
