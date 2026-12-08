import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import { homedir } from 'os';
import path from 'path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { denied, parseGrants, requiredAccess, signUserToken, verifyUserToken } from '../src/server/auth.js';
import { currentUser, userContext, USER_ID } from '../src/identity.js';

const KEY = 'k'.repeat(40);

describe('pam-server auth', () => {
    it('verifies its own tokens and rejects tampering or another key', () => {
        const { token, jti } = signUserToken(KEY, 'alice');
        expect(verifyUserToken(KEY, token)).toEqual({ sub: 'alice', jti });
        expect(() => verifyUserToken('x'.repeat(40), token)).toThrow('bad signature');
        const [h, , s] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ sub: 'stella', jti })).toString('base64url');
        expect(() => verifyUserToken(KEY, `${h}.${forged}.${s}`)).toThrow('bad signature');
        expect(() => verifyUserToken(KEY, 'a.b')).toThrow('malformed');
    });

    it('parses grants and refuses bad roles', () => {
        expect(parseGrants('a:rw,b:r,*:r')).toEqual([{ project: 'a', role: 'rw' }, { project: 'b', role: 'r' }, { project: '*', role: 'r' }]);
        expect(() => parseGrants('a:owner')).toThrow('Bad grant');
        expect(() => parseGrants(':r')).toThrow('Bad grant');
    });

    it('maps tools to levels and checks every touched project', () => {
        const grants = parseGrants('own:rw,other:r');
        expect(denied(grants, requiredAccess('memory_read', { project_name: 'own', target_project: ['other'] }))).toBeNull();
        expect(denied(grants, requiredAccess('memory_create', { project_name: 'own', target_project: 'other' }))).toBe('needs rw on other');
        expect(denied(grants, requiredAccess('memory_read', { project_name: 'nope' }))).toBe('no access to project nope');
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'purge' }))).toBe('needs admin on own');
        expect(denied(grants, requiredAccess('memory_context', { project_name: 'other' }))).toBeNull();
        expect(denied(grants, requiredAccess('memory_context', { project_name: 'other', active_context: {} }))).toBe('needs rw on other');
        expect(denied(parseGrants('*:admin'), requiredAccess('memory_admin', { project_name: 'x', op: 'delete_collection' }))).toBeNull();
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'set_visibility', visibility: 'public' }))).toBe('needs admin on own');
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'set_visibility', visibility: 'private' }))).toBeNull();
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'create_collection' }))).toBe('needs admin on own');
        expect(() => requiredAccess('code_graph', { project_name: 'own', op: 'index', root: '/' })).toThrow('run it on the client');
        expect(() => requiredAccess('shell', { project_name: 'own' })).toThrow('Unknown tool');
        expect(() => requiredAccess('memory_read', {})).toThrow('project_name is required');
    });

    it('carries the verified user through the MCP in-memory transport, per call', async () => {
        const server = new McpServer({ name: 't', version: '1' });
        server.registerTool('who', { inputSchema: z.object({ wait: z.number() }) }, async ({ wait }) => {
            await new Promise(r => setTimeout(r, wait));
            return { content: [{ type: 'text' as const, text: currentUser() }] };
        });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(b);
        const client = new Client({ name: 't', version: '1' });
        await client.connect(a);
        const call = (user: string, wait: number) => userContext.run(user, () => client.callTool({ name: 'who', arguments: { wait } }));
        const [slow, fast] = await Promise.all([call('alice', 50), call('bob', 0)]);
        expect((slow as any).content[0].text).toBe('alice');
        expect((fast as any).content[0].text).toBe('bob');
        expect(((await client.callTool({ name: 'who', arguments: { wait: 0 } })) as any).content[0].text).toBe(USER_ID);
        await client.close();
    });
});

const live = process.env.MEMORY_BACKEND === 'postgres' && process.env.PREST_URL ? describe : describe.skip;

live('pam-server over HTTP', () => {
    const PORT = 18787;
    const PROJECT = 'pam-test-server';
    const bin = path.resolve('dist', 'server', 'index.js');
    const env = {
        ...process.env,
        PORT: String(PORT),
        PAM_SERVER_KEY: KEY,
        PAM_ADMIN_USER: 'test-admin',
        AUTO_CREATE_COLLECTIONS: 'true',
        ONNX_MODEL_CACHE_DIR: process.env.ONNX_MODEL_CACHE_DIR ?? path.join(homedir(), 'mcp', 'project-agent-memory', 'models')
    };
    const issue = (user: string, spec: string) => {
        const out = execFileSync('node', [bin, 'user', 'add', user, '--projects', spec], { env, encoding: 'utf8' });
        return { token: /token: (\S+)/.exec(out)![1], jti: /jti: (\S+)/.exec(out)![1] };
    };
    const call = async (token: string, tool: string, args: unknown) => {
        const res = await fetch(`http://127.0.0.1:${PORT}/call`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ tool, args })
        });
        return { status: res.status, text: await res.text(), notice: res.headers.get('x-pam-notice') ?? '' };
    };
    let child: ChildProcess;
    let alice: { token: string; jti: string };
    let bob: { token: string; jti: string };
    let admin: { token: string; jti: string };

    beforeAll(async () => {
        alice = issue('test-alice', `${PROJECT}:rw`);
        bob = issue('test-bob', `${PROJECT}:rw`);
        admin = issue('test-admin', '*:admin');
        child = spawn('node', [bin], { env, stdio: ['ignore', 'ignore', 'pipe'] });
        await new Promise<void>((resolve, reject) => {
            child.stderr!.on('data', chunk => { if (String(chunk).includes('listening')) resolve(); });
            child.on('exit', code => reject(new Error(`pam-server exited ${code}`)));
        });
    }, 120000);

    afterAll(async () => {
        await call(admin.token, 'memory_admin', { project_name: PROJECT, op: 'delete_collection' });
        child?.kill();
    }, 60000);

    it('refuses missing, forged and unknown tokens', async () => {
        expect((await call('', 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(401);
        expect((await call(alice.token.slice(0, -2) + 'xx', 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(401);
        expect((await call(signUserToken(KEY, 'test-alice').token, 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(401);
    });

    it('writes as the verified user and enforces delete rights from it', async () => {
        const created = await call(alice.token, 'memory_create', { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'pam-server test entry' }] });
        expect(created.status).toBe(200);
        const id = JSON.parse(created.text)[0].id;
        const [entry] = JSON.parse((await call(bob.token, 'memory_read', { project_name: PROJECT, queries: [{ memory_type: 'progress' }] })).text);
        expect(entry.created_by_user).toBe('test-alice');
        const byBob = await call(bob.token, 'memory_delete', { project_name: 'other', target_project: PROJECT, ids: [id] });
        expect(byBob.status).toBe(403);
        const asOther = await call(bob.token, 'memory_delete', { project_name: PROJECT, ids: [id] });
        expect(asOther.status).toBe(422);
        expect(asOther.text).toMatch(/Only the author or admin/);
        expect((await call(admin.token, 'memory_delete', { project_name: PROJECT, ids: [id] })).status).toBe(200);
    }, 60000);

    it('serves the UI page and shows the user only with a valid token', async () => {
        const page = await fetch(`http://127.0.0.1:${PORT}/ui`);
        expect(page.status).toBe(200);
        expect(await page.text()).toContain('/ui/app.js');
        const me = (token: string) => fetch(`http://127.0.0.1:${PORT}/ui/api/me`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        expect((await me('')).status).toBe(401);
        expect((await me(alice.token.slice(0, -2) + 'xx')).status).toBe(401);
        const ok = await me(alice.token);
        expect(ok.status).toBe(200);
        expect((await ok.json()).user).toBe('test-alice');
    }, 60000);

    it('lists only the projects the caller has a role on', async () => {
        const listed = await call(bob.token, 'memory_admin', { project_name: PROJECT, op: 'list_projects' });
        expect(listed.status).toBe(200);
        expect(JSON.parse(listed.text)).toEqual([]);
    }, 60000);

    it('refuses admin ops without an admin role and cuts off a revoked token', async () => {
        expect((await call(alice.token, 'memory_admin', { project_name: PROJECT, op: 'delete_collection' })).status).toBe(403);
        execFileSync('node', [bin, 'token', 'revoke', alice.jti], { env });
        expect((await call(alice.token, 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(401);
    }, 60000);

    it('kicks off after 3 bans, moves public memory to the admin, and re-adds with no history', async () => {
        const carol = issue('test-carol', `${PROJECT}:rw`);
        const created = await call(carol.token, 'memory_create', { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'kick-off transfer entry' }] });
        expect(created.status).toBe(200);
        const id = JSON.parse(created.text)[0].id;
        for (let i = 0; i < 3; i++) {
            expect((await call(carol.token, 'memory_read', { project_name: 'pam-test-no-role', queries: [{}] })).status).toBe(403);
        }
        const cut = await call(carol.token, 'memory_read', { project_name: PROJECT, queries: [{}] });
        expect(cut.status).toBe(401);
        expect(cut.text).toMatch(/hive disconnected/);
        const entries = JSON.parse((await call(admin.token, 'memory_read', { project_name: PROJECT, queries: [{ memory_type: 'progress' }] })).text);
        expect(entries.find((e: any) => e.id === id)).toMatchObject({ created_by_user: 'test-admin', version: 2 });
        const again = issue('test-carol', `${PROJECT}:rw`);
        expect((await call(again.token, 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(200);
        expect((await call(carol.token, 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(401);
        await call(admin.token, 'memory_delete', { project_name: PROJECT, ids: [id] });
    }, 120000);

    it('gives each user a private personal memory: exempt from the private count, read by owner and admin, recalled after own project', async () => {
        const dave = issue('test-dave', `${PROJECT}:rw`);
        const erin = issue('test-erin', '*:r');
        const personal = 'personal-test-dave';
        const items = ['zebra lantern personal fallback one', 'zebra lantern personal fallback two', 'zebra lantern personal fallback three']
            .map(content => ({ memory_type: 'progress', content }));
        const written = await call(dave.token, 'memory_create', { project_name: personal, items });
        expect(written.status).toBe(200);
        expect(written.notice).not.toMatch(/PAM_FORCED_SYNC/);
        expect((await call(erin.token, 'memory_read', { project_name: PROJECT, target_project: personal, queries: [{}] })).status).toBe(403);
        const byAdmin = await call(admin.token, 'memory_read', { project_name: personal, queries: [{ memory_type: 'progress' }] });
        expect(byAdmin.status).toBe(200);
        expect(JSON.parse(byAdmin.text)).toHaveLength(3);
        const recalled = await call(dave.token, 'recall', { project_name: PROJECT, prompt: 'zebra lantern personal fallback one' });
        expect(recalled.status).toBe(200);
        expect(recalled.text).toMatch(/zebra lantern personal fallback/);
        expect(recalled.text).toMatch(/from personal-test-dave/);
        await call(admin.token, 'memory_admin', { project_name: personal, op: 'delete_collection' });
    }, 120000);
});

describe('pam-server serve --skip-migrate', () => {
    const bin = path.resolve('dist', 'server', 'index.js');
    const env = { ...process.env, MEMORY_BACKEND: 'postgres', PREST_URL: 'http://127.0.0.1:9', PORT: '18788', PAM_SERVER_KEY: KEY, PAM_AUTH_DATABASE_URL: '' };
    const start = (args: string[]) => new Promise<string>(resolve => {
        const child = spawn('node', [bin, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
        child.stderr!.on('data', chunk => { if (String(chunk).includes('listening')) { child.kill(); resolve('listening'); } });
        child.on('exit', code => resolve(`exit ${code}`));
    });

    it('starts without touching the database only when asked to', async () => {
        expect(await start(['serve', '--skip-migrate'])).toBe('listening');
        expect(await start(['serve'])).not.toBe('listening');
    }, 60000);
});
