import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { describeWith } from './needs.js';
import { spawn, type ChildProcess } from 'child_process';
import { createHmac } from 'crypto';
import { homedir } from 'os';
import { mkdirSync } from 'fs';
import path from 'path';
import { loadKarma, saveKarma } from '../src/server/store.js';
import { emptyState } from '../src/server/karma.js';

const TEST_HOME = path.resolve('tmp', 'test-home');
mkdirSync(TEST_HOME, { recursive: true });

const live = describeWith(process.env.PREST_URL && process.env.PAM_AUTH_DATABASE_URL, 'PREST_URL and PAM_AUTH_DATABASE_URL');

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

    const request = async (route: string, body?: unknown, useJar = true, cookies = jar) => {
        const res = await fetch(`${BASE}${route}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                Origin: BASE,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                ...(useJar && cookies.size ? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {})
            },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        if (useJar) for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(';');
            const at = pair.indexOf('=');
            const value = pair.slice(at + 1);
            if (value) cookies.set(pair.slice(0, at), value); else cookies.delete(pair.slice(0, at));
        }
        return { status: res.status, text: await res.text() };
    };

    beforeAll(async () => {
        child = spawn('node', [bin], {
            env: {
                ...process.env,
                HOME: TEST_HOME,
                USERPROFILE: TEST_HOME,
                PORT: String(PORT),
                PAM_SERVER_KEY: 'k'.repeat(40),
                PAM_ADMIN_USER: ADMIN,
                PAM_PUBLIC_URL: `${BASE}/pam-server/`,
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

    it('sends the bare public URL to the Console under a sub-path', async () => {
        const res = await fetch(`${BASE}/`, { redirect: 'manual' });
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe(`${BASE}/pam-server/ui/console`);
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
        const added = await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-mail', role: 'r' }] });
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

    it('needs a typed password of 12+ characters or generate when adding a user', async () => {
        const name = `t-weak-${Date.now()}`;
        expect((await request('/ui/api/console/admin/users', { name, grants: [{ project: 'pam-test-user', role: 'r' }] })).status).toBe(400);
        expect((await request('/ui/api/console/admin/users', { name, password: 'short', grants: [{ project: 'pam-test-user', role: 'r' }] })).status).toBe(400);
        const added = await request('/ui/api/console/admin/users', { name, password: 'Typed-password-1', grants: [{ project: 'pam-test-user', role: 'r' }] });
        expect(added.status).toBe(200);
        expect(JSON.parse(added.text).password).toBe('Typed-password-1');
        await request('/ui/api/console/admin/delete', { name });
        expect((await request('/api/auth/sign-in/username', { username: name, password: 'Typed-password-1' }, false)).status).toBe(401);
    }, 60000);

    it('lets a user sign in, set a password, skip TOTP, and reach only user pages', async () => {
        const name = `t-user-${Date.now()}`;
        const mine = new Map<string, string>();
        const as = (route: string, body?: unknown) => request(route, body, true, mine);
        const added = await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'r' }] });
        expect(added.status).toBe(200);
        const first = JSON.parse(added.text).password;
        expect(first).toMatch(/^\S{12,}$/);

        expect((await as('/api/auth/sign-in/username', { username: name, password: first })).status).toBe(200);
        expect(JSON.parse((await as('/ui/api/console/me')).text)).toEqual({ reason: 'set a new password first' });
        const own = 'A-user-password-1';
        expect((await as('/ui/api/console/password', { currentPassword: first, newPassword: own })).status).toBe(200);
        expect(JSON.parse((await as('/ui/api/console/me')).text)).toMatchObject({ user: name, admin: false, totp: false, banned_until: null });

        expect((await as('/ui/api/console/admin/me')).status).toBe(200);
        const listed = await as('/ui/api/console/admin/graph/projects');
        expect(listed.status).toBe(200);
        const { memory, code } = JSON.parse(listed.text);
        for (const p of [...memory, ...code]) expect(['pam-test-user', `personal-${name}`]).toContain(p);
        const all = JSON.parse((await request('/ui/api/console/admin/graph/projects')).text);
        expect(all.code.length).toBeGreaterThanOrEqual(code.length);
        for (const kind of ['memory', 'code']) {
            expect((await as(`/ui/api/console/admin/graph/${kind}?project=pam-test-user`)).status).toBe(200);
            expect((await as(`/ui/api/console/admin/graph/${kind}?project=pam-not-granted`)).status).toBe(403);
            expect((await as(`/ui/api/console/admin/graph/${kind}/nodes?project=pam-not-granted&ids=x`)).status).toBe(403);
        }
        expect((await as('/ui/api/console/admin/me/token/copy', {})).status).toBe(200);
        for (const path of ['users', 'audit', 'requests', 'settings']) expect((await as(`/ui/api/console/admin/${path}`)).status).toBe(403);
        expect((await as('/ui/api/console/admin/kick', { name: ADMIN })).status).toBe(403);
        expect((await as('/ui/api/console/admin/me/request', { message: 'please' })).status).toBe(409);

        expect((await request('/ui/api/console/admin/kick', { name })).status).toBe(200);
        expect(JSON.parse((await as('/ui/api/console/me')).text)).toEqual({ reason: 'access removed' });
        expect((await as('/ui/api/console/admin/me')).status).toBe(403);
        expect((await request('/ui/api/console/admin/unkick', { name })).status).toBe(200);
        expect((await as('/ui/api/console/admin/me')).status).toBe(200);

        await request('/ui/api/console/admin/delete', { name });
        expect((await request('/api/auth/sign-in/username', { username: name, password: own }, false)).status).toBe(401);
    }, 60000);

    it('recovers a password with a TOTP or backup code and TOTP with the password', async () => {
        const name = `t-rec-${Date.now()}`;
        const mine = new Map<string, string>();
        const as = (route: string, body?: unknown) => request(route, body, true, mine);
        const first = JSON.parse((await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'r' }] })).text).password;
        await as('/api/auth/sign-in/username', { username: name, password: first });
        const own = 'A-user-password-1';
        await as('/ui/api/console/password', { currentPassword: first, newPassword: own });
        const enabled = JSON.parse((await as('/api/auth/two-factor/enable', { password: own })).text);
        const secret = new URL(enabled.totpURI).searchParams.get('secret')!;
        expect((await as('/api/auth/two-factor/verify-totp', { code: totp(secret) })).status).toBe(200);
        expect(JSON.parse((await as('/ui/api/console/me')).text).totp).toBe(true);

        const pub = (path: string, body: unknown) => request(`/ui/api/console/public/${path}`, body, false);
        expect((await pub('recover/password', { username: name, code: totp(secret), newPassword: 'weak' })).status).toBe(400);
        expect((await pub('recover/password', { username: name, code: '000000', newPassword: 'B-user-password-2' })).status).toBe(401);
        expect((await pub('recover/password', { username: name, code: totp(secret), newPassword: 'B-user-password-2' })).status).toBe(200);
        expect((await request('/api/auth/sign-in/username', { username: name, password: 'B-user-password-2' }, false)).status).toBe(200);

        const backup = enabled.backupCodes[0];
        expect((await pub('recover/password', { username: name, code: backup, newPassword: 'C-user-password-3' })).status).toBe(200);
        expect((await pub('recover/password', { username: name, code: backup, newPassword: 'D-user-password-4' })).status).toBe(401);

        expect((await pub('recover/totp', { username: name, password: 'wrong-password' })).status).toBe(401);
        expect((await pub('recover/totp', { username: name, password: 'C-user-password-3' })).status).toBe(200);
        const signin = await request('/api/auth/sign-in/username', { username: name, password: 'C-user-password-3' }, false);
        expect(JSON.parse(signin.text).twoFactorRedirect).toBeUndefined();

        await request('/ui/api/console/admin/delete', { name });
    }, 60000);

    it('takes sign-in page requests without telling who exists and lets the admin resolve them', async () => {
        const name = `t-req-${Date.now()}`;
        await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'r' }] });
        const pub = (body: unknown) => request('/ui/api/console/public/request', body, false);
        expect((await pub({ username: name, kind: 'ban-lift', message: 'x' })).status).toBe(400);
        expect(JSON.parse((await pub({ username: `nobody-${Date.now()}`, kind: 'password', message: 'x' })).text)).toEqual({ sent: true });
        expect((await pub({ username: name.toUpperCase(), kind: 'password', message: 'lost it' })).status).toBe(200);
        expect((await pub({ username: name, kind: 'password', message: 'still lost' })).status).toBe(200);

        const open = JSON.parse((await request('/ui/api/console/admin/requests')).text).rows.filter((r: any) => r.user_name === name && r.status === 'open');
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ kind: 'password', message: 'still lost' });

        const reset = await request('/ui/api/console/admin/password/reset', { name, generate: true });
        expect(reset.status).toBe(200);
        expect((await request('/api/auth/sign-in/username', { username: name, password: JSON.parse(reset.text).password }, false)).status).toBe(200);

        expect((await request('/ui/api/console/admin/requests/resolve', { id: open[0].id, status: 'maybe' })).status).toBe(400);
        expect((await request('/ui/api/console/admin/requests/resolve', { id: open[0].id, status: 'done' })).status).toBe(200);
        expect((await request('/ui/api/console/admin/requests/resolve', { id: open[0].id, status: 'done' })).status).toBe(409);

        await request('/ui/api/console/admin/delete', { name });
    }, 60000);

    it('shows a ban to the user, takes a ban-lift request, and lets the admin reset the ban', async () => {
        const name = `t-ban-${Date.now()}`;
        const mine = new Map<string, string>();
        const as = (route: string, body?: unknown) => request(route, body, true, mine);
        const first = JSON.parse((await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'r' }] })).text).password;
        await as('/api/auth/sign-in/username', { username: name, password: first });
        await as('/ui/api/console/password', { currentPassword: first, newPassword: 'A-user-password-1' });

        const until = Date.now() + 3600000;
        await saveKarma(name, { ...emptyState(), bansServed: 1, banUntil: until });
        expect(JSON.parse((await as('/ui/api/console/me')).text).banned_until).toBe(until);
        expect((await as('/ui/api/console/admin/graph/projects')).status).toBe(200);

        expect((await as('/ui/api/console/admin/me/request', { message: 'please lift' })).status).toBe(200);
        expect((await as('/ui/api/console/admin/me/request', { message: 'please lift it now' })).status).toBe(200);
        const open = JSON.parse((await request('/ui/api/console/admin/requests')).text).rows.filter((r: any) => r.user_name === name && r.status === 'open');
        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ kind: 'ban-lift', message: 'please lift it now' });

        expect((await as('/ui/api/console/admin/standing/reset', { name })).status).toBe(403);
        expect((await request('/ui/api/console/admin/standing/reset', { name })).status).toBe(200);
        expect(JSON.parse((await as('/ui/api/console/me')).text).banned_until).toBeNull();
        expect(await loadKarma(name)).toMatchObject({ bansServed: 0, banUntil: null, banSerious: false, flags: [] });
        expect((await as('/ui/api/console/admin/me/request', { message: 'again' })).status).toBe(409);

        expect((await request('/ui/api/console/admin/requests/resolve', { id: open[0].id, status: 'done' })).status).toBe(200);
        await request('/ui/api/console/admin/delete', { name });
    }, 60000);

    it('lets the admin ban with a reason, reset any standing, and never be banned or kicked', async () => {
        const name = `t-standing-${Date.now()}`;
        const post = (route: string, body: unknown) => request(`/ui/api/console/admin/${route}`, body);
        const row = async (who: string) => JSON.parse((await request('/ui/api/console/admin/users')).text).users.find((u: any) => u.name === who);
        await post('users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'r' }] });

        expect((await post('ban', { name, hours: 24, reason: ' ' })).status).toBe(400);
        expect((await post('ban', { name, hours: 0, reason: 'x' })).status).toBe(400);
        expect((await post('ban', { name, hours: 24, reason: 'copied private notes' })).status).toBe(200);
        expect(await row(name)).toMatchObject({ standing: 'limited', bans: 0, kicked: false });
        expect(await loadKarma(name)).toMatchObject({ banReason: 'copied private notes', banSerious: true });

        await saveKarma(name, { ...(await loadKarma(name)), karma: 7, forcedSyncs: 2, flags: [{ kind: 'secret_upload', severity: 'serious', at: Date.now() }] });
        expect((await row(name)).flags).toHaveLength(1);
        expect((await post('standing/reset', { name })).status).toBe(200);
        expect(await row(name)).toMatchObject({ standing: 'good', karma: 7, banned_until: null, flags: [] });

        const admin = ADMIN.toLowerCase();
        await saveKarma(admin, { ...emptyState(), bansServed: 3, banUntil: Date.now() + 3600000, kicked: true, flags: [{ kind: 'forced_sync', severity: 'minor', at: Date.now() }] });
        expect(await row(admin)).toMatchObject({ standing: 'limited', banned_until: null, kicked: false, never_ban: true });
        expect((await post('ban', { name: admin, hours: 5, reason: 'x' })).status).toBe(400);
        expect((await post('kick', { name: admin })).status).toBe(400);
        expect((await post('standing/reset', { name: admin })).status).toBe(200);
        expect((await row(admin)).standing).toBe('good');
        await post('delete', { name });
    }, 60000);

    it('adds, uploads, applies and removes secret rules', async () => {
        const id = `t-rule-${Date.now()}`;
        const post = (route: string, body: unknown) => request(`/ui/api/console/admin/${route}`, body);
        const ids = async () => JSON.parse((await request('/ui/api/console/admin/secret-rules')).text).rules.map((r: any) => r.id);
        const rule = { id, regex: String.raw`\bacme_[a-z0-9]{8}\b`, keywords: ['acme_'] };

        expect((await post('secret-rules', { rule: { id, regex: '.*' } })).status).toBe(400);
        expect((await post('secret-rules', { rule: { ...rule, id: 'aws-access-token' } })).status).toBe(409);
        expect((await post('secret-rules', { rule })).status).toBe(200);
        expect((await post('secret-rules', { rule })).status).toBe(409);
        expect(JSON.parse((await request('/ui/api/console/admin/secret-rules')).text).rules.find((r: any) => r.id === id)).toMatchObject(rule);

        const file = `[[rules]]\nid = "${id}"\nregex = '''acme_[0-9]{9}'''\n[[rules]]\nid = "${id}-path"\npath = '''x'''\n[[rules]]\nid = "aws-access-token"\nregex = "x"\n`;
        expect((await post('secret-rules/upload', { file: 'not toml' })).status).toBe(400);
        expect(JSON.parse((await post('secret-rules/upload', { file })).text)).toMatchObject({ added: 0, updated: 1, builtIn: 1, skipped: [{ id: `${id}-path` }] });
        expect(await ids()).toContain(id);
        expect((await post('secret-rules/remove', { id })).status).toBe(200);
        expect(await ids()).not.toContain(id);
        expect((await post('secret-rules/remove', { id })).status).toBe(404);
    }, 60000);

    it('logs a server ban with the masked post for the admin and the user, and notifies the admin', async () => {
        const name = `t-flag-${Date.now()}`;
        const mine = new Map<string, string>();
        const as = (route: string, body?: unknown) => request(route, body, true, mine);
        const added = JSON.parse((await request('/ui/api/console/admin/users', { name, generate: true, grants: [{ project: 'pam-test-user', role: 'rw' }] })).text);
        await as('/api/auth/sign-in/username', { username: name, password: added.password });
        await as('/ui/api/console/password', { currentPassword: added.password, newPassword: 'A-user-password-1' });

        expect((await as('/ui/api/console/admin/events')).status).toBe(403);
        const stream = await fetch(`${BASE}/ui/api/console/admin/events`, { headers: { Origin: BASE, Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
        expect(stream.headers.get('content-type')).toBe('text/event-stream');
        const reader = stream.body!.getReader();
        const events = (async () => {
            let seen = '';
            while (!seen.includes(`"user":"${name}","kind":"ban"`)) seen += new TextDecoder().decode((await reader.read()).value);
            return seen;
        })();

        const posted = await fetch(`${BASE}/call`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${added.token}`, 'Content-Type': 'application/json', 'X-PAM-Email': 'flag@example.com' },
            body: JSON.stringify({ tool: 'memory_create', embed_on_server: true, args: { project_name: 'pam-test-user', items: [{ memory_type: 'progress', content: 'aws AKIAABCDEFGHIJKLMNOP' }] } })
        });
        expect(await posted.text()).toMatch(/not stored/);
        expect(await events).toContain('event: request');
        await reader.cancel();

        const own = JSON.parse((await as('/ui/api/console/admin/me/audit')).text).rows;
        const ban = own.find((r: any) => r.action === 'ban');
        expect(ban).toMatchObject({ actor: 'pam-server', target: name, detail: { kind: 'secret_upload', severity: 'serious', tool: 'memory_create', project: 'pam-test-user' } });
        expect(ban.detail.posted).toContain('AKIA…');
        expect(ban.detail.posted).not.toContain('AKIAABCDEFGHIJKLMNOP');
        expect(own.some((r: any) => r.action === 'flag' && r.detail.kind === 'secret_upload')).toBe(true);
        expect(own.every((r: any) => r.target === name)).toBe(true);

        const forAdmin = JSON.parse((await request(`/ui/api/console/admin/audit?user=${name}`)).text).rows;
        expect(forAdmin.every((r: any) => r.target === name)).toBe(true);
        expect(forAdmin.some((r: any) => r.id === ban.id)).toBe(true);

        const note = JSON.parse((await request('/ui/api/console/admin/requests')).text).rows.find((r: any) => r.user_name === name && r.kind === 'ban');
        expect(note.message).toMatch(/^secret_upload \(serious\) through memory_create on pam-test-user; banned until /);
        expect((await request('/ui/api/console/admin/requests/resolve', { id: note.id, status: 'dismissed' })).status).toBe(200);

        expect((await as('/ui/api/console/admin/me/request', { kind: 'wrong-ban', id: -1 })).status).toBe(404);
        expect((await as('/ui/api/console/admin/me/request', { kind: 'wrong-ban', id: ban.id, message: 'that key was a test value' })).status).toBe(200);
        const report = JSON.parse((await request('/ui/api/console/admin/requests')).text).rows.find((r: any) => r.user_name === name && r.kind === 'wrong-ban');
        expect(report.message).toMatch(new RegExp(`^Ban #${ban.id}: secret_upload \\(serious\\) through memory_create on pam-test-user, until .+ that key was a test value$`));
        expect((await request('/ui/api/console/admin/requests/resolve', { id: report.id, status: 'dismissed' })).status).toBe(200);
        await request('/ui/api/console/admin/delete', { name });
    }, 60000);
});
