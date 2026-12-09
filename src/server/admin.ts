import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { twoFactor, username } from "better-auth/plugins";
import pg from "pg";

export const AUTH_PATH = "/api/auth/";

function createAuth(databaseUrl: string, serverKey: string, baseURL: string) {
    return betterAuth({
        appName: "PAM",
        baseURL,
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

export async function adminUser(a: AdminAuth, req: IncomingMessage): Promise<{ user?: string; status: number; reason: string }> {
    const user = await sessionUser(a, req);
    if (!user) return { status: 401, reason: "not signed in" };
    if (user.username !== a.admin) return { status: 403, reason: "admin only" };
    if (user.mustChangePassword) return { status: 403, reason: "set a new password first" };
    if (!user.twoFactorEnabled) return { status: 403, reason: "enrol TOTP first" };
    return { user: user.username, status: 200, reason: "" };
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
