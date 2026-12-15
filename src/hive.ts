import { client } from "./init.js";
import config from "./config.js";
import { buildFlags } from "./buildFlags.js";
import { cacheUtils } from "./cache.js";
import { canRead, currentUser, chainHash, withChain } from "./identity.js";
import {
    BANK_PREFIX,
    SCHEMA_VERSION,
    SESSION_ID,
    SETTINGS_TYPE,
    archiveName,
    bankName,
    settingsPointId
} from "./hiveConstants.js";

export type Visibility = "public" | "private";
type Clause = { key: string; match?: { value?: any; any?: any[] }; range?: { gte?: string; lte?: string } };
type HiveFilter = { must: Clause[]; must_not: Clause[] };

const PLACEHOLDER_PREFIX = "Initial placeholder for ";
const CATALOGUE_SCAN = 200;
const ARCHIVE_SCAN = 500;

const SECRET_PATTERNS: RegExp[] = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
    /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
    /\bAIza[0-9A-Za-z_-]{35}\b/,
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i,
    /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\b["']?\s*[:=]\s*["']?(?=\S*\d)\S{8,}/i
];

let scanner: Promise<typeof import("@visulima/secret-scanner") | null> | undefined;

export async function looksSecret(text: string): Promise<boolean> {
    if (SECRET_PATTERNS.some(pattern => pattern.test(text))) return true;
    scanner ??= import("@visulima/secret-scanner").catch(error => {
        console.error("Secret scanner unavailable, using built-in patterns only:", error instanceof Error ? error.message : error);
        return null;
    });
    const module = await scanner;
    return module ? (await module.scanString(text, "memory.txt", { redact: true })).length > 0 : false;
}

export async function assertNoSecret(...values: unknown[]): Promise<void> {
    if (!buildFlags.secretScan) return;
    for (const value of values) {
        const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
        if (await looksSecret(text)) throw new Error("Content looks like a secret; not stored. Keep secrets in a vault, not memory.");
    }
}

const SECRET_ANYWHERE = new RegExp(SECRET_PATTERNS.map(p => p.source).join("|"), "gi");

export async function secretSafePreview(value: unknown, max = 500): Promise<string> {
    const masked = JSON.stringify(value ?? "").replace(SECRET_ANYWHERE, m => `${m.slice(0, 4)}…`);
    return await looksSecret(masked) ? "content withheld: it looks like a secret" : masked.slice(0, max);
}

export function stripPrivate(text: string): string {
    const stripped = text.replace(/<private>[\s\S]*?<\/private>/gi, "");
    if (stripped !== text && !stripped.trim()) throw new Error("Content is empty after removing <private> spans; not stored.");
    return stripped;
}

export function assertNoBulkShrink(before: string, after: string, force?: boolean): void {
    if (force || after.length >= before.length / 2) return;
    const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const old = new Set(words(before));
    if (words(after).some(w => !old.has(w))) return;
    throw new Error(`Update cuts the entry from ${before.length} to ${after.length} characters and adds nothing new; pass force: true if that is intended.`);
}

export function visibilityFromFlag(isPrivate?: boolean): Visibility | undefined {
    if (isPrivate === undefined) return undefined;
    return isPrivate ? "private" : "public";
}

export function versionOf(payload: Record<string, any> | null | undefined): number {
    return typeof payload?.version === "number" ? payload.version : 1;
}

export function casFilter(payload: Record<string, any>): { must: Clause[] } {
    return typeof payload.version === "number"
        ? { must: [{ key: "version", match: { value: payload.version } }] }
        : { must: [{ key: "timestamp", match: { value: payload.timestamp } }] };
}

export function foreignFilter(project: string, defaultVisibility: Visibility, extraMust: Clause[] = []): HiveFilter {
    const must: Clause[] = [{ key: "project", match: { value: project } }, ...extraMust];
    const must_not: Clause[] = [
        { key: "type", match: { value: SETTINGS_TYPE } },
        { key: "type", match: { value: "knowledgeLink" } }
    ];
    if (defaultVisibility === "public") {
        must_not.push({ key: "visibility", match: { value: "private" } });
    } else {
        must.push({ key: "visibility", match: { value: "public" } });
    }
    return { must, must_not };
}

export function isVisibleToForeign(payload: Record<string, any> | null | undefined, defaultVisibility: Visibility): boolean {
    if (!payload) return false;
    if (payload.type === SETTINGS_TYPE || payload.type === "knowledgeLink") return false;
    if (String(payload.content ?? "").startsWith(PLACEHOLDER_PREFIX)) return false;
    return (payload.visibility ?? defaultVisibility) === "public";
}

export async function bankExists(project: string): Promise<boolean> {
    const { collections } = await client.getCollections();
    return collections.some((c: { name: string }) => c.name === bankName(project));
}

export async function projectVisibility(project: string): Promise<Visibility> {
    const [settings] = await client.retrieve(bankName(project), { ids: [settingsPointId(project)], with_payload: true });
    return settings?.payload?.visibility === "private" ? "private" : "public";
}

function settingsPoint(project: string, visibility: Visibility) {
    return {
        id: settingsPointId(project),
        vector: Array(config.VECTOR_DIM).fill(0),
        payload: {
            type: SETTINGS_TYPE,
            content: "Project settings",
            visibility,
            schema_version: SCHEMA_VERSION,
            timestamp: new Date().toISOString(),
            project
        }
    };
}

export async function ensureProjectSettings(project: string): Promise<boolean> {
    const existing = await client.retrieve(bankName(project), { ids: [settingsPointId(project)], with_payload: false });
    if (existing.length > 0) return false;
    await client.upsert(bankName(project), { wait: true, update_mode: "insert_only", points: [settingsPoint(project, "public")] });
    return true;
}

export async function setProjectVisibility(project: string, visibility: Visibility): Promise<Visibility> {
    if (!(await bankExists(project))) throw new Error(`Project ${project} has no memory bank`);
    await client.upsert(bankName(project), { wait: true, points: [settingsPoint(project, visibility)] });
    return visibility;
}

export async function ensureArchive(project: string): Promise<string> {
    const name = archiveName(project);
    const { collections } = await client.getCollections();
    if (!collections.some((c: { name: string }) => c.name === name)) {
        await client.createCollection(name, { vectors: { size: config.VECTOR_DIM as number, distance: "Cosine" } });
    }
    return name;
}

async function archiveExists(project: string): Promise<boolean> {
    const { collections } = await client.getCollections();
    return collections.some((c: { name: string }) => c.name === archiveName(project));
}

export function snapshotOf(payload: Record<string, any>) {
    return {
        content: payload.content,
        version: versionOf(payload),
        written_by: payload.written_by ?? null,
        written_by_session: payload.written_by_session ?? null,
        written_by_user: payload.written_by_user ?? null,
        timestamp: payload.timestamp
    };
}

export async function archiveDeleted(project: string, deletedBy: string, memoryId: string | number, vector: number[], payload: Record<string, any>): Promise<void> {
    const name = await ensureArchive(project);
    await client.upsert(name, {
        wait: true,
        points: [{
            id: memoryId,
            vector,
            payload: { ...payload, kind: "deleted", of: String(memoryId), deleted_by: deletedBy, deleted_by_session: SESSION_ID, deleted_by_user: currentUser(), archived_at: new Date().toISOString() }
        }]
    });
}

export function conflictMessage(memoryId: string, payload: Record<string, any>): string {
    const version = versionOf(payload);
    return `Conflict: ${memoryId} changed since you read it (now v${version}). Re-read, merge, and retry with expected_version=${version}. Current content: ${payload.content}`;
}

export async function listProjects(exclude: string): Promise<Array<Record<string, any>>> {
    const { collections } = await client.getCollections();
    const projects = collections
        .map((c: { name: string }) => c.name)
        .filter((name: string) => name.startsWith(BANK_PREFIX))
        .map((name: string) => name.slice(BANK_PREFIX.length))
        .filter((project: string) => project !== exclude && canRead(project));

    const rows = await Promise.all(projects.map(async (project: string): Promise<Record<string, any> | null> => {
        const visibility = await projectVisibility(project).catch(() => null);
        if (visibility === null) return null;
        const page = await client.scroll(bankName(project), {
            filter: foreignFilter(project, visibility),
            limit: CATALOGUE_SCAN,
            with_payload: true,
            with_vector: false
        });
        const visible = page.points.filter(p => isVisibleToForeign(p.payload, visibility));
        if (visible.length === 0) return null;
        const overview = visible.find(p => p.payload?.type === "productContext");
        let description = "";
        try {
            description = String(JSON.parse(String(overview?.payload?.content ?? "{}")).description ?? "");
        } catch {
            description = "";
        }
        return { project, description: description.slice(0, 160) };
    }));
    return rows.filter((row): row is Record<string, any> => row !== null).sort((a, b) => a.project.localeCompare(b.project));
}

export async function scrollAll(collection: string, filter: { must: Clause[] }, withPayload = true): Promise<Array<{ id: string | number; payload?: Record<string, any> }>> {
    const seen = new Map<string | number, { id: string | number; payload?: Record<string, any> }>();
    let offset: string | number | null | undefined;
    do {
        const page = await client.scroll(collection, { filter, limit: ARCHIVE_SCAN, offset: offset ?? undefined, with_payload: withPayload, with_vector: false });
        const before = seen.size;
        for (const p of page.points) seen.set(p.id, p);
        if (seen.size === before) break;
        offset = page.next_page_offset;
    } while (offset != null);
    return [...seen.values()];
}

export async function listArchive(project: string, limit = 50, filters: { author?: string; since?: string } = {}): Promise<Array<Record<string, any>>> {
    if (!(await archiveExists(project))) return [];
    const points = await scrollAll(archiveName(project), { must: [{ key: "kind", match: { value: "deleted" } }, ...(filters.author ? [{ key: "deleted_by_user", match: { value: filters.author } }] : [])] });
    return points
        .map(p => ({
            id: p.id,
            type: p.payload?.type,
            content: p.payload?.content,
            deleted_by: p.payload?.deleted_by,
            deleted_by_user: p.payload?.deleted_by_user,
            deleted_at: p.payload?.archived_at
        }))
        .filter(row => !filters.since || String(row.deleted_at) >= filters.since)
        .sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at)))
        .slice(0, limit);
}

export async function historyOf(project: string, memoryId: string, limit = 10): Promise<Array<Record<string, any>>> {
    if (!(await archiveExists(project))) return [];
    const points = await scrollAll(archiveName(project), { must: [{ key: "of", match: { value: memoryId } }, { key: "kind", match: { value: "superseded" } }] });
    return points
        .map(p => ({ version: versionOf(p.payload), content: p.payload?.content, written_by: p.payload?.written_by, written_by_session: p.payload?.written_by_session, written_by_user: p.payload?.written_by_user, timestamp: p.payload?.timestamp }))
        .sort((a, b) => b.version - a.version)
        .slice(0, limit);
}

export async function verifyChain(project: string, ids: string[]): Promise<Array<Record<string, any>>> {
    const hasArchive = await archiveExists(project);
    return Promise.all(ids.map(async id => {
        const [current] = await client.retrieve(bankName(project), { ids: [id], with_payload: true });
        const records: Array<Record<string, any>> = current?.payload ? [current.payload] : [];
        if (hasArchive) {
            const points = await scrollAll(archiveName(project), { must: [{ key: "of", match: { value: id } }, { key: "kind", match: { value: "superseded" } }] });
            records.push(...points.map(p => p.payload ?? {}));
        }
        if (records.length === 0) return { id, ok: false, error: "not found" };
        records.sort((a, b) => versionOf(a) - versionOf(b));
        const broken: number[] = [];
        let unhashed = 0;
        records.forEach((record, i) => {
            if (!record.hash) {
                unhashed++;
                return;
            }
            const before = records[i - 1];
            const linked = before && versionOf(before) === versionOf(record) - 1 ? (record.prev_hash ?? null) === (before.hash ?? null) : true;
            if (chainHash(record) !== record.hash || !linked) broken.push(versionOf(record));
        });
        return { id, ok: broken.length === 0, checked: records.length - unhashed, unhashed, ...(broken.length ? { broken } : {}) };
    }));
}

export async function restoreFromArchive(project: string, ids: string[]): Promise<Array<Record<string, any>>> {
    if (!(await archiveExists(project))) return ids.map(id => ({ id, restored: false, error: "not in archive" }));
    const archive = archiveName(project);
    const bank = bankName(project);
    return Promise.all(ids.map(async id => {
        const [record] = await client.retrieve(archive, { ids: [id], with_payload: true, with_vector: true });
        if (!record || record.payload?.kind !== "deleted") return { id, restored: false, error: "not in archive" };
        const [current] = await client.retrieve(bank, { ids: [id], with_payload: false });
        if (current) return { id, restored: false, error: "an entry with this id already exists" };
        const { kind: _k, of: _o, archived_at: _a, deleted_by: _d, deleted_by_session: _s, deleted_by_user: _u, ...payload } = record.payload;
        await client.upsert(bank, { wait: true, update_mode: "insert_only", points: [{ id, vector: record.vector as number[], payload }] });
        await client.delete(archive, { wait: true, points: [id] });
        return { id, restored: true };
    }));
}

export async function purgeArchive(project: string, ids: string[]): Promise<number> {
    if (currentUser() !== config.PAM_ADMIN_USER) throw new Error("Only the admin can purge archived entries.");
    if (!(await archiveExists(project))) return 0;
    const archive = archiveName(project);
    let purged = 0;
    for (const id of ids) {
        const found = (await scrollAll(archive, { must: [{ key: "of", match: { value: id } }] }, false)).map(p => p.id);
        if (found.length === 0) continue;
        await client.delete(archive, { wait: true, points: found });
        purged++;
    }
    return purged;
}

export async function upgradeProjects(options: { dryRun?: boolean; privateProjects?: string[] } = {}): Promise<Array<Record<string, any>>> {
    const { collections } = await client.getCollections();
    const projects = collections
        .map((c: { name: string }) => c.name)
        .filter((name: string) => name.startsWith(BANK_PREFIX))
        .map((name: string) => name.slice(BANK_PREFIX.length));
    const markPrivate = new Set(options.privateProjects ?? []);
    const report: Array<Record<string, any>> = [];
    for (const project of projects) {
        const existing = await client.retrieve(bankName(project), { ids: [settingsPointId(project)], with_payload: true });
        const current: Visibility | null = existing[0] ? (existing[0].payload?.visibility === "private" ? "private" : "public") : null;
        const target: Visibility = markPrivate.has(project) ? "private" : (current ?? "public");
        const change = current === null ? "create settings" : current !== target ? `visibility ${current} -> ${target}` : "none";
        if (!options.dryRun && change !== "none") {
            if (current === null) {
                await ensureProjectSettings(project);
                if (target === "private") await setProjectVisibility(project, "private");
            } else {
                await setProjectVisibility(project, target);
            }
        }
        report.push({ project, visibility: target, change });
    }
    return report;
}

export async function transferPublicMemory(fromUser: string, toUser: string): Promise<number> {
    const { collections } = await client.getCollections();
    let moved = 0;
    for (const name of collections.map((c: { name: string }) => c.name).filter((n: string) => n.startsWith(BANK_PREFIX))) {
        const visibility = await projectVisibility(name.slice(BANK_PREFIX.length));
        const owned = await scrollAll(name, { must: [{ key: "created_by_user", match: { value: fromUser } }] });
        for (const point of owned.filter(p => isVisibleToForeign(p.payload, visibility))) {
            const [current] = await client.retrieve(name, { ids: [point.id], with_payload: true, with_vector: true });
            if (!current?.payload) continue;
            const { previous: _superseded, ...base } = current.payload;
            const payload = withChain({
                ...base,
                timestamp: new Date().toISOString(),
                version: versionOf(current.payload) + 1,
                written_by_user: toUser,
                created_by_user: toUser
            }, current.payload);
            await client.upsert(name, { wait: true, points: [{ id: point.id, vector: current.vector as number[], payload }] });
            moved++;
        }
        if (owned.length) cacheUtils.invalidateProjectCache(name.slice(BANK_PREFIX.length));
    }
    return moved;
}
