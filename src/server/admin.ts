import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { betterAuth } from "better-auth";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { twoFactor, username } from "better-auth/plugins";
import pg from "pg";

export const AUTH_PATH = "/api/auth/";

function createAuth(databaseUrl: string, serverKey: string, baseURL: string) {
    return betterAuth({
        appName: "PAM",
        baseURL: new URL(baseURL).origin,
        basePath: "/api/auth",
        secret: createHmac("sha256", serverKey).update("better-auth").digest("base64url"),
        database: new pg.Pool({ connectionString: databaseUrl, max: 5 }),
        emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12 },
        user: { additionalFields: { mustChangePassword: { type: "boolean", required: false, defaultValue: false, input: false } } },
        plugins: [username({ usernameValidator: name => /^[a-z0-9._-]+$/i.test(name) }), twoFactor({ issuer: "PAM" })]
    });
}

type Auth = ReturnType<typeof createAuth>;
export type AdminAuth = { auth: Auth; admin: string; handler: (req: IncomingMessage, res: ServerResponse) => unknown };

export async function startAdminAuth(databaseUrl: string, serverKey: string, baseURL: string, admin: string): Promise<AdminAuth> {
    const auth = createAuth(databaseUrl, serverKey, baseURL);
    await (await getMigrations(auth.options)).runMigrations();
    const ctx = await auth.$context;
    const name = admin.toLowerCase();
    const found = await ctx.adapter.findOne<{ id: string }>({ model: "user", where: [{ field: "username", value: name }] });
    if (!found) {
        const temp = randomBytes(18).toString("base64url");
        const user = await ctx.internalAdapter.createUser({ email: `${name}@pam.local`, name, username: name, displayUsername: admin, emailVerified: true, mustChangePassword: true }, { method: "admin" });
        await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: await ctx.password.hash(temp) });
        console.error(`\n*************************************************************\nPAM admin "${name}" created. Temporary password (one sign-in only):\n\n    ${temp}\n\nSign in at ${baseURL}/ui/console, then set a new password and TOTP.\n*************************************************************\n`);
    }
    return { auth, admin: name, handler: toNodeHandler(auth) };
}

export async function sessionUser(a: AdminAuth, req: IncomingMessage) {
    const session = await a.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    return session?.user as any;
}

export async function consoleUser(a: AdminAuth, req: IncomingMessage, kicked: (user: string) => Promise<boolean>): Promise<{ user?: string; admin?: boolean; totp?: boolean; status: number; reason: string }> {
    const user = await sessionUser(a, req);
    if (!user) return { status: 401, reason: "not signed in" };
    const admin = user.username === a.admin;
    const name: string = admin ? user.username : user.displayUsername || user.username;
    if (!admin && await kicked(name)) return { status: 403, reason: "access removed" };
    if (user.mustChangePassword) return { status: 403, reason: "set a new password first" };
    if (admin && !user.twoFactorEnabled) return { status: 403, reason: "enrol TOTP first" };
    return { user: name, admin, totp: Boolean(user.twoFactorEnabled), status: 200, reason: "" };
}

export const generatePassword = () => `${randomBytes(15).toString("base64url")}-A1`;

async function findLogin(a: AdminAuth, name: string) {
    const ctx = await a.auth.$context;
    const user = await ctx.adapter.findOne<{ id: string; twoFactorEnabled?: boolean }>({ model: "user", where: [{ field: "username", value: name.toLowerCase() }] });
    return { ctx, user };
}

export async function createLogin(a: AdminAuth, name: string, password: string): Promise<void> {
    const ctx = await a.auth.$context;
    const user = await ctx.internalAdapter.createUser({ email: `${name.toLowerCase()}@pam.local`, name, username: name.toLowerCase(), displayUsername: name, emailVerified: true, mustChangePassword: true }, { method: "admin" });
    await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: await ctx.password.hash(password) });
}

export async function deleteLogin(a: AdminAuth, name: string): Promise<void> {
    const { ctx, user } = await findLogin(a, name);
    if (user) await ctx.internalAdapter.deleteUser(user.id);
}

export async function hasLogin(a: AdminAuth, name: string): Promise<boolean> {
    return Boolean((await findLogin(a, name)).user);
}

export async function setPassword(a: AdminAuth, name: string, password: string, mustChange: boolean): Promise<boolean> {
    const { ctx, user } = await findLogin(a, name);
    if (!user) return false;
    await ctx.internalAdapter.updatePassword(user.id, await ctx.password.hash(password));
    await ctx.internalAdapter.updateUser(user.id, { mustChangePassword: mustChange });
    await ctx.internalAdapter.deleteUserSessions(user.id);
    return true;
}

export async function clearTotp(a: AdminAuth, name: string): Promise<boolean> {
    const { ctx, user } = await findLogin(a, name);
    if (!user) return false;
    await ctx.adapter.deleteMany({ model: "twoFactor", where: [{ field: "userId", value: user.id }] });
    await ctx.internalAdapter.updateUser(user.id, { twoFactorEnabled: false });
    await ctx.internalAdapter.deleteUserSessions(user.id);
    return true;
}

export async function checkPassword(a: AdminAuth, name: string, password: string): Promise<boolean> {
    const { ctx, user } = await findLogin(a, name);
    const account = user && (await ctx.internalAdapter.findAccounts(user.id)).find(x => x.providerId === "credential");
    if (!account?.password) return false;
    return ctx.password.verify({ hash: account.password, password });
}

function totpMatches(secret: string, code: string): boolean {
    const step = Math.floor(Date.now() / 30_000);
    for (let i = -1; i <= 1; i++) {
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step + i));
        const mac = createHmac("sha1", secret).update(counter).digest();
        const at = mac[mac.length - 1] & 15;
        const value = ((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
        if (value.length === code.length && timingSafeEqual(Buffer.from(value), Buffer.from(code))) return true;
    }
    return false;
}

export async function checkSecondFactor(a: AdminAuth, name: string, code: string): Promise<boolean> {
    const { ctx, user } = await findLogin(a, name);
    if (!user?.twoFactorEnabled) return false;
    const row = await ctx.adapter.findOne<{ id: string; secret: string; backupCodes: string }>({ model: "twoFactor", where: [{ field: "userId", value: user.id }] });
    if (!row) return false;
    const clean = code.trim();
    if (/^\d{6}$/.test(clean)) return totpMatches(await symmetricDecrypt({ key: ctx.secretConfig, data: row.secret }), clean);
    const codes: string[] = JSON.parse(await symmetricDecrypt({ key: ctx.secretConfig, data: row.backupCodes }));
    if (!codes.includes(clean)) return false;
    const left = await symmetricEncrypt({ key: ctx.secretConfig, data: JSON.stringify(codes.filter(c => c !== clean)) });
    await ctx.adapter.update({ model: "twoFactor", where: [{ field: "id", value: row.id }], update: { backupCodes: left } });
    return true;
}

export const strongPassword = (p: string) => p.length >= 12 && /[A-Z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9]/.test(p);

export async function changeTempPassword(a: AdminAuth, req: IncomingMessage, body: { currentPassword?: string; newPassword?: string }): Promise<{ status: number; reason: string }> {
    const user = await sessionUser(a, req);
    if (!user) return { status: 401, reason: "not signed in" };
    if (typeof body?.currentPassword !== "string" || typeof body?.newPassword !== "string") return { status: 400, reason: "currentPassword and newPassword are required" };
    if (!strongPassword(body.newPassword)) return { status: 400, reason: "password needs 12 or more characters with an upper-case letter, a number and a special character" };
    try {
        await a.auth.api.changePassword({ headers: fromNodeHeaders(req.headers), body: { currentPassword: body.currentPassword, newPassword: body.newPassword } });
    } catch (error) {
        return { status: 400, reason: (error as Error).message };
    }
    await (await a.auth.$context).internalAdapter.updateUser(user.id, { mustChangePassword: false });
    return { status: 200, reason: "" };
}
