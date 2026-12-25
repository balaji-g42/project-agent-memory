import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { describeWith } from './needs.js';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import { homedir } from 'os';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRefusal, denied, parseGrants, requiredAccess, signUserToken, verifyUserToken } from '../src/server/auth.js';
import { currentUser, userContext, USER_ID } from '../src/identity.js';
import { pathToFileURL } from 'url';

const KEY = 'k'.repeat(40);
const TEST_HOME = path.resolve('tmp', 'test-home');
mkdirSync(TEST_HOME, { recursive: true });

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
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'set_visibility', visibility: 'private' }))).toBe('needs admin on own');
        expect(denied(parseGrants('own:admin'), requiredAccess('memory_admin', { project_name: 'own', op: 'set_visibility', visibility: 'private' }))).toBeNull();
        expect(denied(grants, requiredAccess('memory_admin', { project_name: 'own', op: 'create_collection' }))).toBe('needs admin on own');
        expect(() => requiredAccess('code_graph', { project_name: 'own', op: 'index', root: '/' })).toThrow('run it on the client');
        expect(() => requiredAccess('shell', { project_name: 'own' })).toThrow('Unknown tool');
        expect(() => requiredAccess('memory_read', {})).toThrow('project_name is required');
    });

    it('lets any user create a free name but never a reserved or assigned one', () => {
        const grants = parseGrants('own:rw,*:r');
        expect(createRefusal(grants, 'new-repo', false)).toBeNull();
        expect(createRefusal(grants, 'own', true)).toBeNull();
        expect(createRefusal(grants, 'theirs', true)).toMatch(/already assigned/);
        expect(createRefusal(parseGrants('*:admin'), 'theirs', true)).toBeNull();
        expect(createRefusal(grants, '*', false)).toMatch(/not a valid project name/);
        expect(createRefusal(grants, ' new-repo', false)).toMatch(/not a valid project name/);
        expect(createRefusal(grants, 'personal-bob', false)).toMatch(/reserved/);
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

const live = describeWith(process.env.PREST_URL, 'PREST_URL');

live('pam-server over HTTP', () => {
    const PORT = 18787;
    const PROJECT = 'pam-test-server';
    const bin = path.resolve('dist', 'server', 'index.js');
    const env = {
        ...process.env,
        HOME: TEST_HOME,
        USERPROFILE: TEST_HOME,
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
    const emailOf = (token: string) => {
        try {
            return `${JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub}@pam.test`;
        } catch {
            return '';
        }
    };
    const post = async (token: string, tool: string, args: unknown, email = emailOf(token), extra: Record<string, unknown> = {}, port = PORT) => {
        const res = await fetch(`http://127.0.0.1:${port}/call`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-PAM-Email': email },
            body: JSON.stringify({ tool, args, model: 'nomic-ai/nomic-embed-text-v1.5', ...extra })
        });
        return { status: res.status, text: await res.text(), notice: res.headers.get('x-pam-notice') ?? '' };
    };
    const encode = (v: number[]) => Buffer.from(new Float32Array(v).buffer).toString('base64');
    const call = (token: string, tool: string, args: unknown, email = emailOf(token)) => post(token, tool, args, email, { embed_on_server: true });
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

    it('asks the client to embed, writes nothing until it has the vectors, and checks them', async () => {
        const args = { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'client embedded entry' }] };
        const asked = await post(alice.token, 'memory_create', args);
        expect(asked.status).toBe(428);
        const { embed } = JSON.parse(asked.text);
        const doc = 'search_document: client embedded entry';
        expect(embed).toContain(doc);
        const listed = JSON.parse((await call(alice.token, 'memory_read', { project_name: PROJECT, queries: [{ memory_type: 'progress' }] })).text);
        expect(listed.some((e: any) => e.content === 'client embedded entry')).toBe(false);
        const script = `import(${JSON.stringify(pathToFileURL(path.resolve('dist', 'embeddings.js')).href)}).then(async m => console.log(JSON.stringify((await m.getEmbeddingProvider().embedTexts([${JSON.stringify('search_document: client embedded entry')}]))[0])))`;
        const printed = execFileSync('node', ['--input-type=module', '-e', script], { env, encoding: 'utf8' }).trim().split('\n').filter(Boolean).pop()!;
        const vector = encode(JSON.parse(printed));
        expect((await post(alice.token, 'memory_create', args, undefined, { vectors: { [doc]: vector }, model: 'other-model' })).status).toBe(400);
        expect((await post(alice.token, 'memory_create', args, undefined, { vectors: { [doc]: encode([1, 2, 3]) } })).status).toBe(400);
        expect((await post(alice.token, 'memory_create', args, undefined, { vectors: { [doc]: encode(new Array(768).fill(1)) } })).status).toBe(400);
        const created = await call(alice.token, 'memory_create', args);
        expect(created.status).toBe(200);
        await call(alice.token, 'memory_delete', { project_name: PROJECT, ids: [JSON.parse(created.text)[0].id] });
    }, 120000);

    it('saves linked, chunked and context writes when the client embeds', async () => {
        const save = async (tool: string, args: Record<string, unknown>) => {
            const vectors: Record<string, string> = {};
            for (let round = 0; round < 4; round++) {
                const res = await post(alice.token, tool, { project_name: PROJECT, ...args }, undefined, { vectors });
                if (res.status !== 428) {
                    expect(res.status).toBe(200);
                    return JSON.parse(res.text);
                }
                for (const text of JSON.parse(res.text).embed) {
                    const v = new Array(768).fill(0);
                    v[[...text].reduce((sum: number, c: string) => (sum * 31 + c.charCodeAt(0)) % 768, 7)] = 1;
                    vectors[text] = encode(v);
                }
            }
            throw new Error(`${tool} still needed embeddings after 4 rounds`);
        };
        const item = (content: string, extra = {}) => ({ items: [{ memory_type: 'progress', content, ...extra }] });
        const [first] = await save('memory_create', item('client link target'));
        const [linked] = await save('memory_create', item('client linked entry', { links: [{ to_id: first.id, relation: 'explains' }] }));
        expect(linked.linked).toEqual([{ to: first.id, relation: 'explains' }]);
        const [auto] = await save('memory_create', item('client link target'));
        expect(auto.linked).toContainEqual({ to: first.id, relation: 'similar' });
        await save('memory_create', item('long client entry. '.repeat(400)));
        await save('memory_context', { active_context: { currentFocus: 'client embedded focus' } });
        const context = await call(alice.token, 'memory_context', { project_name: PROJECT });
        expect(context.text).toContain('client embedded focus');
    }, 120000);

    it('embeds on the server when the client asks', async () => {
        const args = { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'server embedded entry' }] };
        const created = await post(alice.token, 'memory_create', args, undefined, { embed_on_server: true });
        expect(created.status).toBe(200);
        await call(alice.token, 'memory_delete', { project_name: PROJECT, ids: [JSON.parse(created.text)[0].id] });
    }, 120000);

    it('lets the client rerank a search, finds keyword matches, and keeps its own order otherwise', async () => {
        const contents = ['zebrafish migration ran on staging', 'the staging database was upgraded', 'coffee machine is broken'];
        const created = JSON.parse((await call(alice.token, 'memory_create', { project_name: PROJECT, items: contents.map(content => ({ memory_type: 'decisionLog', content })) })).text);
        const ids: string[] = created.map((c: any) => c.id);
        const args = { project_name: PROJECT, queries: [{ query_text: 'zebrafish', memory_type: 'decisionLog', limit: 2 }] };
        const read = (tool: string, input: unknown, extra: Record<string, unknown>) => post(alice.token, tool, input, undefined, { embed_on_server: true, ...extra });

        const plain = await read('memory_read', args, {});
        expect(plain.status).toBe(200);
        expect(JSON.parse(plain.text)).toHaveLength(2);

        const asked = await read('memory_read', args, { rerank: true });
        expect(asked.status).toBe(428);
        const [job] = JSON.parse(asked.text).rerank;
        expect(job.query).toBe('zebrafish');
        expect(Object.keys(job.docs)).toEqual(expect.arrayContaining(ids));

        const scores = [{ query: 'zebrafish', scores: { [ids[0]]: 1, [ids[1]]: 2, [ids[2]]: 3 } }];
        const ranked = await read('memory_read', args, { rerank: true, scores });
        expect(ranked.status).toBe(200);
        expect(JSON.parse(ranked.text).map((e: any) => e.id)).toEqual([ids[2], ids[1]]);
        expect((await read('memory_read', args, { rerank: true, scores: 'x' })).status).toBe(400);

        const recalled = await read('recall', { project_name: PROJECT, prompt: 'zebrafish migration on staging' }, { rerank: true });
        expect(recalled.status).toBe(428);
        expect(JSON.parse(recalled.text).rerank[0].docs[ids[0]]).toBe(contents[0]);
        await call(alice.token, 'memory_delete', { project_name: PROJECT, ids });
    }, 120000);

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
        expect(await page.text()).toContain('src="app.js"');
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

    it('makes the creator admin of a new public project and of nothing else', async () => {
        const OWNED = `pam-test-owned-${Date.now()}`;
        const grace = issue('test-grace', `${PROJECT}:rw`);
        const heidi = issue('test-heidi', `${PROJECT}:rw`);
        const create = (token: string, project_name: string) => call(token, 'memory_admin', { project_name, op: 'create_collection' });
        const early = await call(grace.token, 'memory_read', { project_name: OWNED, queries: [{}] });
        expect(early.status).toBe(403);
        expect(early.text).toContain('op=create_collection');
        expect((await create(grace.token, OWNED)).status).toBe(200);
        expect((await create(grace.token, OWNED)).status).toBe(422);
        expect((await create(heidi.token, OWNED)).status).toBe(403);
        expect((await create(grace.token, '*')).status).toBe(403);
        const flip = (token: string, project_name: string) => call(token, 'memory_admin', { project_name, op: 'set_visibility', visibility: 'private' });
        expect((await flip(grace.token, OWNED)).status).toBe(200);
        expect((await flip(grace.token, PROJECT)).status).toBe(403);
        const ivan = issue('test-ivan', `${OWNED}:rw`);
        expect((await flip(ivan.token, OWNED)).status).toBe(403);
        const made = await call(ivan.token, 'memory_create', { project_name: OWNED, items: [{ memory_type: 'progress', content: 'entry level switch' }] });
        const { id } = JSON.parse(made.text)[0];
        for (const token of [ivan.token, grace.token]) {
            for (const hidden of [true, false]) {
                const switched = await call(token, 'memory_update', { project_name: OWNED, items: [{ id, private: hidden }] });
                expect(switched.status).toBe(200);
                expect(Boolean(JSON.parse(switched.text)[0].private)).toBe(hidden);
            }
        }
        expect((await call(grace.token, 'memory_admin', { project_name: OWNED, op: 'delete_collection' })).status).toBe(200);
    }, 60000);

    it('refuses a project name without a role but never bans for it', async () => {
        const frank = issue('test-frank', `${PROJECT}:rw`);
        for (let i = 0; i < 3; i++) {
            const wrong = await call(frank.token, 'memory_read', { project_name: 'pam-test-no-role', queries: [{}] });
            expect(wrong.status).toBe(403);
            expect(wrong.notice).toMatch(/PAM standing: good/);
        }
        expect((await call(frank.token, 'memory_read', { project_name: PROJECT, queries: [{}] })).status).toBe(200);
    }, 60000);

    it('kicks off after 3 bans, moves public memory to the admin, and re-adds with no history', async () => {
        const carol = issue('test-carol', `${PROJECT}:rw`);
        const created = await call(carol.token, 'memory_create', { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'kick-off transfer entry' }] });
        expect(created.status).toBe(200);
        const id = JSON.parse(created.text)[0].id;
        for (let i = 0; i < 3; i++) {
            const secret = await call(carol.token, 'memory_create', { project_name: PROJECT, items: [{ memory_type: 'progress', content: 'aws AKIAABCDEFGHIJKLMNOP' }] });
            expect(secret.text).toMatch(/not stored/);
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

    it('binds the account email on the first call and refuses any other', async () => {
        const name = `test-frank-${Date.now()}`;
        const frank = issue(name, `${PROJECT}:rw`);
        const read = (email: string) => call(frank.token, 'memory_read', { project_name: PROJECT, queries: [{}] }, email);
        const none = await read('');
        expect(none.status).toBe(401);
        expect(none.text).toMatch(/no account email sent/);
        expect((await read(' Frank@Example.com ')).status).toBe(200);
        expect((await read('frank@example.com')).status).toBe(200);
        const other = await read('mallory@example.com');
        expect(other.status).toBe(401);
        expect(other.text).toMatch(/bound to a different account/);
        expect((await read('frank@example.com')).status).toBe(200);
        await call(admin.token, 'memory_admin', { project_name: `personal-${name}`, op: 'delete_collection' });
    }, 120000);
});

describe('client account email header', () => {
    const run = (home: string) => new Promise<string>((resolve, reject) => {
        const server = createServer((req, res) => {
            res.end('ok');
            server.close();
            resolve(String(req.headers['x-pam-email'] ?? ''));
        }).listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            const env = { ...process.env, HOME: home, USERPROFILE: home, PAM_SERVER_URL: `http://127.0.0.1:${port}`, PAM_TOKEN: 't', PAM_EMAIL: 'typed@example.com' };
            spawn('node', [path.resolve('dist', 'cli.js'), 'context', 'p1'], { env, stdio: 'ignore' }).on('error', reject);
        });
    });

    it('sends the Claude login email, else the typed PAM_EMAIL', async () => {
        const home = path.resolve('tmp', `email-home-${Date.now()}`);
        mkdirSync(home, { recursive: true });
        try {
            expect(await run(home)).toBe('typed@example.com');
            writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'login@example.com' } }));
            expect(await run(home)).toBe('login@example.com');
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    }, 60000);
});

describe('client embedding round trip', () => {
    const run = (extraEnv: Record<string, string>) => new Promise<any[]>((resolve, reject) => {
        const bodies: any[] = [];
        const server = createServer(async (req, res) => {
            let raw = '';
            for await (const chunk of req) raw += chunk;
            bodies.push(JSON.parse(raw));
            if (bodies.length === 1) {
                res.writeHead(428);
                return void res.end(JSON.stringify({ embed: ['round trip text'] }));
            }
            res.end('ok');
            server.close();
            resolve(bodies);
        }).listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            const env = { ...process.env, ...extraEnv, PAM_SERVER_URL: `http://127.0.0.1:${port}`, PAM_TOKEN: 't' };
            spawn('node', [path.resolve('dist', 'cli.js'), 'context', 'p1'], { env, stdio: 'ignore' }).on('error', reject);
        });
    });

    it('embeds the asked texts locally and sends them back as float32 vectors', async () => {
        const [, second] = await run({ EMBEDDING_PROVIDER: 'onnx', VECTOR_DIM: '768' });
        expect(Buffer.from(second.vectors['round trip text'], 'base64').length).toBe(768 * 4);
        expect(second.embed_on_server).toBe(false);
    }, 120000);

    it('asks the server to embed from the first call when EMBED_ON is server', async () => {
        const [first] = await run({ EMBED_ON: 'server' });
        expect(first.embed_on_server).toBe(true);
    }, 60000);

    it('asks the server to embed when local embedding fails', async () => {
        const [, second] = await run({ EMBEDDING_PROVIDER: 'none' });
        expect(second.embed_on_server).toBe(true);
        expect(second.vectors).toEqual({});
    }, 60000);
});

describe('pam-server serve --skip-migrate', () => {
    const bin = path.resolve('dist', 'server', 'index.js');
    const env = { ...process.env, HOME: TEST_HOME, USERPROFILE: TEST_HOME, PREST_URL: 'http://127.0.0.1:9', PORT: '18788', PAM_SERVER_KEY: KEY, PAM_AUTH_DATABASE_URL: '' };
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
