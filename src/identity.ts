import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

export function claudeLoginEmail(): string | undefined {
    try {
        const config = JSON.parse(readFileSync(join(homedir(), ".claude.json"), "utf8"));
        const email = config?.oauthAccount?.emailAddress;
        return typeof email === "string" && email ? email : undefined;
    } catch {
        return undefined;
    }
}

function gitEmail(): string | undefined {
    try {
        const email = execFileSync("git", ["config", "user.email"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
        return email || undefined;
    } catch {
        return undefined;
    }
}

export const USER_ID: string = claudeLoginEmail() || gitEmail() || userInfo().username;

export const userContext = new AsyncLocalStorage<string>();
export const readableContext = new AsyncLocalStorage<(project: string) => boolean>();

export function canRead(project: string): boolean {
    return readableContext.getStore()?.(project) ?? true;
}

export function currentUser(): string {
    return userContext.getStore() ?? USER_ID;
}

export const HASH_VERSION = 2;

function canonical(value: any): any {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
    }
    return value;
}

export function chainHash(payload: Record<string, any>): string {
    const fields = [payload.content, payload.version, payload.written_by_user ?? null, payload.timestamp, payload.prev_hash ?? null];
    if (payload.hash_v === 2) {
        fields.push(payload.type ?? null, payload.written_by ?? null, payload.visibility ?? null, canonical(payload.metadata ?? {}));
    }
    return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function withChain<T extends Record<string, any>>(payload: T, previous?: Record<string, any>): T & { prev_hash: string | null; hash_v: number; hash: string } {
    const prev_hash = previous ? (previous.hash ?? null) : null;
    const next = { ...payload, prev_hash, hash_v: HASH_VERSION };
    return { ...next, hash: chainHash(next) };
}
