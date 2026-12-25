import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { looksSecret, isVisibleToForeign, foreignFilter, stripPrivate, assertNoBulkShrink } from '../src/hive.js';
import { client as store } from '../src/init.js';

const A = 'pam-test-guards-a';
const B = 'pam-test-guards-b';

describe('secret detection', () => {
    it.each([
        '-----BEGIN RSA PRIVATE KEY-----',
        'aws AKIAABCDEFGHIJKLMNOP',
        'ghp_' + 'a'.repeat(36),
        'github_pat_' + 'a'.repeat(22),
        'sk-' + 'a'.repeat(24),
        'xoxb-1234567890-abc',
        'AIza' + 'a'.repeat(35),
        'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlMTI',
        'postgres://admin:hunter22@db:5432/memory',
        'PREST_JWT_KEY token=abc12345xyz'
    ])('flags %s', async (text) => {
        expect(await looksSecret(text)).toBe(true);
    });

    it.each([
        'The password policy requires 12 characters',
        'Rotate the api key every 90 days',
        'Use sk-learn for the classifier',
        'https://pg-mem.example.com/docs'
    ])('does not flag %s', async (text) => {
        expect(await looksSecret(text)).toBe(false);
    });
});

describe('write guards', () => {
    it('strips <private> spans and refuses content that is only private', () => {
        expect(stripPrivate('keep <private>my home address</private>this')).toBe('keep this');
        expect(stripPrivate('a <PRIVATE>x\ny</PRIVATE>b <private>z</private>')).toBe('a b ');
        expect(stripPrivate('no tags')).toBe('no tags');
        expect(() => stripPrivate(' <private>all of it</private> ')).toThrow('empty after removing <private> spans');
    });

    it('refuses an update that cuts more than half and adds nothing, unless forced', () => {
        const before = 'Deploy runs on CT 100 after tests pass; backups go to the NAS nightly at 02:00.';
        expect(() => assertNoBulkShrink(before, 'Deploy runs on CT 100.')).toThrow('adds nothing new; pass force: true');
        expect(() => assertNoBulkShrink(before, 'Deploy runs on CT 100.', true)).not.toThrow();
        expect(() => assertNoBulkShrink(before, 'Deploy moved to CT 200.')).not.toThrow();
        expect(() => assertNoBulkShrink(before, before.slice(0, 50))).not.toThrow();
    });
});

describe('fail-closed visibility', () => {
    it('a private project shows only entries marked public', () => {
        expect(isVisibleToForeign({ type: 'decisionLog', content: 'x' }, 'private')).toBe(false);
        expect(isVisibleToForeign({ type: 'decisionLog', content: 'x', visibility: 'public' }, 'private')).toBe(true);
        expect(foreignFilter(A, 'private').must).toContainEqual({ key: 'visibility', match: { value: 'public' } });
    });

    it('an unknown visibility value or a missing payload is hidden', () => {
        expect(isVisibleToForeign({ type: 'decisionLog', content: 'x', visibility: 'team' }, 'public')).toBe(false);
        expect(isVisibleToForeign(null, 'public')).toBe(false);
    });

    it('settings, graph edges and placeholders are never shown', () => {
        for (const payload of [{ type: 'projectSettings' }, { type: 'knowledgeLink' }, { type: 'progress', content: 'Initial placeholder for progress' }]) {
            expect(isVisibleToForeign({ ...payload, visibility: 'public' }, 'public')).toBe(false);
        }
    });
});

function parse(res: any) {
    const t = res.content?.[0]?.text ?? '';
    try { return JSON.parse(t); } catch { return t; }
}

describe('hash chain verify and restore', () => {
    let mcp: Client;
    const call = async (name: string, args: Record<string, any>) => parse(await mcp.callTool({ name, arguments: args }));

    beforeAll(async () => {
        const transport = new StdioClientTransport({
            command: 'node',
            args: ['dist/index.js'],
            env: {
                ...(process.env as Record<string, string>),
                AUTO_CREATE_COLLECTIONS: 'true',
                VECTOR_DIM: '768',
                EMBEDDING_PROVIDER: 'onnx',
                EMBEDDING_MODEL: 'nomic-ai/nomic-embed-text-v1.5',
                ONNX_MODEL_CACHE_DIR: process.env.ONNX_MODEL_CACHE_DIR ?? join(homedir(), 'mcp', 'project-agent-memory', 'models')
            }
        });
        mcp = new Client({ name: 'hive-guards', version: '1.0.0' }, { capabilities: {} });
        await mcp.connect(transport);
        for (const project of [A, B]) {
            await call('memory_admin', { project_name: project, op: 'delete_collection' }).catch(() => {});
            await call('memory_context', { project_name: project });
        }
    }, 180000);

    afterAll(async () => {
        for (const project of [A, B]) await call('memory_admin', { project_name: project, op: 'delete_collection' }).catch(() => {});
        await mcp.close();
    });

    it('reports an entry edited directly in the database as broken', async () => {
        const [created] = await call('memory_create', { project_name: A, items: [{ memory_type: 'decisionLog', content: 'chain original' }] });
        await call('memory_update', { project_name: A, items: [{ id: created.id, content: 'chain second' }] });
        expect((await call('memory_admin', { project_name: A, op: 'verify', ids: [created.id] }))[0].ok).toBe(true);

        const [point] = await store.retrieve(`memory_bank_${A}`, { ids: [created.id], with_payload: true, with_vector: true });
        const forge = store.upsert(`memory_bank_${A}`, { wait: true, points: [{ id: created.id, vector: point.vector as number[], payload: { ...point.payload, metadata: { status: 'forged' } } }] });
        await expect(forge).rejects.toThrow();
        expect((await call('memory_admin', { project_name: A, op: 'verify', ids: [created.id] }))[0].ok).toBe(true);
    }, 120000);

    it('an entry restored from the archive still verifies', async () => {
        const [created] = await call('memory_create', { project_name: A, items: [{ memory_type: 'decisionLog', content: 'restore me' }] });
        await call('memory_delete', { project_name: B, target_project: A, ids: [created.id] });
        expect((await call('memory_admin', { project_name: A, op: 'restore', ids: [created.id] }))[0].restored).toBe(true);
        const [report] = await call('memory_admin', { project_name: A, op: 'verify', ids: [created.id] });
        expect(report.ok).toBe(true);
        expect(report.checked).toBeGreaterThanOrEqual(1);
    }, 120000);

    it('restore refuses an id that is not in the archive', async () => {
        const [result] = await call('memory_admin', { project_name: A, op: 'restore', ids: ['00000000-0000-0000-0000-000000000000'] });
        expect(result.restored).toBe(false);
    }, 60000);

    it('session context suggests condensing once a capped type passes 200 entries', async () => {
        const { context } = await import('../src/recall.js');
        expect(JSON.parse(await context(B)).text).not.toContain('Over cap');
        const [created] = await call('memory_create', { project_name: B, items: [{ memory_type: 'progress', content: 'cap seed' }] });
        const [seed] = await store.retrieve(`memory_bank_${B}`, { ids: [created.id], with_payload: true, with_vector: true });
        const points = Array.from({ length: 200 }, () => ({ id: randomUUID(), vector: seed.vector as number[], payload: { ...seed.payload, content: 'cap filler' } }));
        await store.upsert(`memory_bank_${B}`, { wait: true, points });
        const text = JSON.parse(await context(B)).text;
        const progress = (await store.countByType(`memory_bank_${B}`)).progress;
        expect(progress).toBeGreaterThan(200);
        expect(text).toMatch(new RegExp(`^Over cap: progress has ${progress} entries \\(cap 200\\)\\. Suggest this once`));
        expect(text).not.toContain('decisionLog has');
    }, 180000);
});
