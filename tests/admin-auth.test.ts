import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn, type ChildProcess } from 'child_process';
import { createHmac } from 'crypto';
import { homedir } from 'os';
import path from 'path';

const live = process.env.MEMORY_BACKEND === 'postgres' && process.env.PREST_URL && process.env.PAM_AUTH_DATABASE_URL ? describe : describe.skip;

function totp(secret: string, at = Date.now()): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
    const key = Buffer.from(bits.match(/.{8}/g)!.map(b => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
    const mac = createHmac('sha1', key).update(counter).digest();
    const o = mac[mac.length - 1] & 15;
    return String((mac.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

live('admin sign-in with Better Auth', () => {
    const PORT = 18789;
    const BASE = `http://localhost:${PORT}`;
    const ADMIN = `t-admin-${Date.now()}`;
    const bin = path.resolve('dist', 'server', 'index.js');
    let child: ChildProcess;
    let temp = '';
    const jar = new Map<string, string>();

    const request = async (route: string, body?: unknown, useJar = true) => {
        const res = await fetch(`${BASE}${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                Origin: BASE,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(useJar && jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {})
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (useJar) for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(';');
            const at = pair.indexOf('=');
            const value = pair.slice(at + 1);
            if (value) jar.set(pair.slice(0, at), value); else jar.delete(pair.slice(0, at));
        }
        return { status: res.status, text: await res.text() };
    };

    beforeAll(async () => {
        child = spawn('node', [bin], {
            env: {
                ...process.env,
                PORT: String(PORT),
                PAM_SERVER_KEY: 'k'.repeat(40),
                PAM_ADMIN_USER: ADMIN,
                PAM_PUBLIC_URL: BASE,
                ONNX_MODEL_CACHE_DIR: process.env.ONNX_MODEL_CACHE_DIR ?? path.join(homedir(), 'mcp', 'project-agent-memory', 'models')
            },
            stdio: ['ignore', 'ignore', 'pipe']
        });
        let log = '';
        await new Promise<void>((resolve, reject) => {
            child.stderr!.on('data', chunk => {
                log += chunk;
                temp ||= /Temporary password[^\n]*\n\s*\n\s*(\S+)/.exec(log)?.[1] ?? '';
                if (log.includes('listening')) resolve();
            });
            child.on('exit', code => reject(new Error(`pam-server exited ${code}: ${log}`)));
        });
    }, 120000);

    afterAll(() => {
        child?.kill();
    });

    it('prints a temp password, forces a new password, enrols TOTP, then needs password and code', async () => {
        expect(temp).toMatch(/^\S{20,}$/);
        expect(JSON.parse((await request('/ui/api/console/me')).text)).toEqual({ reason: 'not signed in' });
        expect((await request('/api/auth/sign-up/email', { email: 'x@y.z', password: 'p'.repeat(12), name: 'x' }, false)).status).toBe(400);
        expect((await request('/api/auth/sign-in/username', { username: ADMIN, password: 'wrong-password-1' }, false)).status).toBe(401);

        expect((await request('/api/auth/sign-in/username', { username: ADMIN, password: temp })).status).toBe(200);
        expect(JSON.parse((await request('/ui/api/console/me')).text)).toEqual({ reason: 'set a new password first' });
        expect((await request('/ui/api/me')).status).toBe(403);

        const real = 'A-new-admin-password-1';
        expect((await request('/ui/api/console/password', { currentPassword: temp, newPassword: 'a-new-admin-password-1' })).status).toBe(400);
        expect((await request('/ui/api/console/password', { currentPassword: temp, newPassword: real })).status).toBe(200);
        expect((await request('/api/auth/sign-in/username', { username: ADMIN, password: temp }, false)).status).toBe(401);
        expect(JSON.parse((await request('/ui/api/console/me')).text)).toEqual({ reason: 'enrol TOTP first' });

        const enabled = await request('/api/auth/two-factor/enable', { password: real });
        expect(enabled.status).toBe(200);
        const secret = new URL(JSON.parse(enabled.text).totpURI).searchParams.get('secret')!;
        expect((await request('/api/auth/two-factor/verify-totp', { code: totp(secret) })).status).toBe(200);
        const me = await request('/ui/api/console/me');
        expect(me.status).toBe(200);
        expect(JSON.parse(me.text).user).toBe(ADMIN);

        const mapped = await request('/ui/api/me');
        expect(mapped.status).toBe(200);
        expect(JSON.parse(mapped.text)).toMatchObject({ user: ADMIN, projects: expect.arrayContaining([{ project: '*', role: 'admin' }]) });

        expect((await request('/api/auth/sign-out', {})).status).toBe(200);
        jar.clear();
        const signin = await request('/api/auth/sign-in/username', { username: ADMIN, password: real });
        expect(signin.status).toBe(200);
        expect(JSON.parse(signin.text).twoFactorRedirect).toBe(true);
        expect(JSON.parse((await request('/ui/api/console/me')).text)).toEqual({ reason: 'not signed in' });
        expect((await request('/api/auth/two-factor/verify-totp', { code: totp(secret, Date.now() + 120000) })).status).toBe(401);
        expect((await request('/api/auth/two-factor/verify-totp', { code: totp(secret) })).status).toBe(200);
        expect(JSON.parse((await request('/ui/api/console/me')).text).user).toBe(ADMIN);
    }, 60000);

    it('lets the console admin clear a bound email so the next call binds a new one', async () => {
        const name = `t-mail-${Date.now()}`;
        const added = await request('/ui/api/console/admin/users', { name, grants: [{ project: 'pam-test-mail', role: 'r' }] });
        expect(added.status).toBe(200);
        const { token } = JSON.parse(added.text);
        const call = async (email: string) => (await fetch(`${BASE}/call`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-PAM-Email': email },
            body: JSON.stringify({ tool: 'memory_admin', args: { project_name: 'pam-test-mail', op: 'list_projects' } })
        })).status;
        expect(await call('old@example.com')).toBe(200);
        expect(await call('new@example.com')).toBe(401);
        const listed = JSON.parse((await request('/ui/api/console/admin/users')).text).users.find((u: any) => u.name === name);
        expect(listed.email).toBe('old@example.com');
        expect((await request('/ui/api/console/admin/email/clear', { name })).status).toBe(200);
        expect((await request('/ui/api/console/admin/email/clear', { name })).status).toBe(409);
        expect(await call('new@example.com')).toBe(200);
        expect(await call('old@example.com')).toBe(401);
        await request('/ui/api/console/admin/delete', { name });
    }, 60000);
});
