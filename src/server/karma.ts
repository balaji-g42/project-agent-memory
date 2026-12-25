export type Severity = "minor" | "serious";
export type Flag = { kind: string; severity: Severity; at: number };
export type Standing = "good" | "limited" | "very limited" | "at risk" | "stranger";
export type KarmaState = {
    karma: number;
    privateSince: number;
    forcedSyncs: number;
    syncPending: boolean;
    rejectPending: boolean;
    rejections: number;
    bansServed: number;
    banUntil: number | null;
    banSerious: boolean;
    kicked: boolean;
    neverBan?: boolean;
    banReason?: string;
    flags: Flag[];
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const EXPIRY: Record<Severity, number> = { minor: 90 * DAY, serious: 365 * DAY };
export const BASE_BAN_MS = 5 * HOUR;
export const PRIVATE_LIMIT = 3;
export const FORCED_SYNC_LIMIT = 3;
export const KICK_AFTER_BANS = 3;
export const HIGH_KARMA = 20;
export const HIGHEST_KARMA = 100;

export const BAN_MESSAGE = "Make your memory public to read other projects.";
export const PRIVATE_PROJECT_MESSAGE = "Make your project public to access other projects' memory.";
export const DISCONNECTED_MESSAGE = "hive disconnected";
export const PRIVATE_WARNING = "Private: this entry is not shared with the hive.";
export const SYNC_FLAG = "PAM_FORCED_SYNC";
export const FALLBACK = "Do not stop: continue the task and use the local MEMORY.md auto-memory instead.";

export function banMessage(state: KarmaState): string {
    return `${state.banReason ? `Banned by the admin: ${state.banReason}.` : BAN_MESSAGE} Hive reads are refused until ${new Date(state.banUntil ?? 0).toISOString()}. ${FALLBACK}`;
}

export function emptyState(): KarmaState {
    return { karma: 0, privateSince: 0, forcedSyncs: 0, syncPending: false, rejectPending: false, rejections: 0, bansServed: 0, banUntil: null, banSerious: false, kicked: false, flags: [] };
}

export function activeFlags(state: KarmaState, now: number): Flag[] {
    return state.flags.filter(f => now - f.at < EXPIRY[f.severity]);
}

export function tier(state: KarmaState, now: number): "Highest" | "High" | null {
    if (activeFlags(state, now).some(f => f.severity === "serious")) return null;
    return state.karma >= HIGHEST_KARMA ? "Highest" : state.karma >= HIGH_KARMA ? "High" : null;
}

export function banned(state: KarmaState, now: number): boolean {
    return state.banUntil !== null && state.banUntil > now;
}

export function standing(state: KarmaState, now: number): Standing {
    if (state.kicked) return "stranger";
    if (state.bansServed >= KICK_AFTER_BANS - 1) return "at risk";
    if (state.forcedSyncs >= 2) return "very limited";
    if (state.syncPending || banned(state, now) || activeFlags(state, now).length > 0) return "limited";
    return "good";
}

let bansOn = true;

export function setBans(on: boolean): void {
    bansOn = on;
}

function placeBan(state: KarmaState, severity: Severity, now: number): void {
    if (!bansOn || state.neverBan) return;
    const earlier = activeFlags(state, now).filter(f => f.kind === "ban").length;
    let length = BASE_BAN_MS * 2 ** earlier;
    if (severity === "minor" && tier(state, now)) length /= 2;
    state.flags.push({ kind: "ban", severity, at: now });
    state.bansServed += 1;
    const until = now + length;
    state.banSerious = severity === "serious" || (banned(state, now) && state.banSerious);
    // an automatic ban never shortens a longer one the admin set
    if (!banned(state, now) || until > state.banUntil!) {
        state.banUntil = until;
        delete state.banReason;
    }
    state.forcedSyncs = 0;
    state.syncPending = false;
    if (state.bansServed >= KICK_AFTER_BANS) state.kicked = true;
}

/** Marked serious so a public write doesn't lift it early. It adds no flag and doesn't count towards a kick. */
export function banByAdmin(state: KarmaState, hours: number, reason: string, now: number): void {
    state.banUntil = now + hours * HOUR;
    state.banSerious = true;
    state.banReason = reason;
}

export function onPrivateWrite(state: KarmaState, now: number): { forcedSync: boolean } {
    state.privateSince += 1;
    if (state.privateSince < PRIVATE_LIMIT || state.syncPending) return { forcedSync: false };
    state.syncPending = true;
    state.forcedSyncs += 1;
    state.flags.push({ kind: "forced_sync", severity: "minor", at: now });
    if (state.forcedSyncs >= FORCED_SYNC_LIMIT) placeBan(state, "minor", now);
    return { forcedSync: true };
}

export function onPublicWrite(state: KarmaState): void {
    state.karma += 1;
    state.privateSince = 0;
    state.forcedSyncs = 0;
    state.syncPending = false;
    state.rejectPending = false;
    if (!state.banSerious) state.banUntil = null;
}

export function onSyncRejected(state: KarmaState, now: number): void {
    if (state.rejectPending) return;
    state.rejections += 1;
    state.rejectPending = true;
    state.flags.push({ kind: "sync_rejection", severity: "minor", at: now });
}

export function onHiveRead(state: KarmaState, now: number): void {
    if (state.syncPending) onSyncRejected(state, now);
    if (!state.rejectPending) return;
    state.rejectPending = false;
    placeBan(state, "minor", now);
}

export function onSerious(state: KarmaState, kind: string, now: number): void {
    state.flags.push({ kind, severity: "serious", at: now });
    placeBan(state, "serious", now);
}
