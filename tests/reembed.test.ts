import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { existsSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import config from '../src/config.js';
import { PrestVectorClient } from '../src/backends/prest.js';
import { reembed } from '../src/server/reembed.js';

const BANK = 'memory_bank_pam-test-reembed';
const ARCHIVE = 'memory_archive_pam-test-reembed';
const dim = config.VECTOR_DIM;
const random = () => Array.from({ length: dim }, () => Math.random() - 0.5);
const zero = () => new Array(dim).fill(0);
const close = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-4);

describe('re-embedding', () => {
    const client = new PrestVectorClient();
    const vectors = { text: random(), empty: zero(), bare: random() };
    const payloads: Record<string, Record<string, any>> = {
        text: { type: 'progress', content: 'reembed alpha entry', hash: 'h1', version: 1 },
        empty: { type: 'progress', content: 'reembed zero entry', hash: 'h2', version: 1 },
        bare: { type: 'projectSettings' }
    };
    const ids = { text: '00000000-0000-4000-8000-0000000000a1', empty: '00000000-0000-4000-8000-0000000000a2', bare: '00000000-0000-4000-8000-0000000000a3' };
    const read = async () => Object.fromEntries((await client.retrieve(BANK, { ids: Object.values(ids), with_vector: true })).map(p => [p.id, p]));

    beforeAll(async () => {
        await client.deleteCollection(BANK).catch(() => {});
        await client.deleteCollection(ARCHIVE).catch(() => {});
        await client.createCollection(BANK, { vectors: { size: dim, distance: 'Cosine' } });
        await client.upsert(BANK, { points: (Object.keys(ids) as Array<keyof typeof ids>).map(k => ({ id: ids[k], vector: vectors[k], payload: payloads[k] })) });
    }, 60000);

    afterAll(async () => {
        await client.deleteCollection(BANK).catch(() => {});
        await client.deleteCollection(ARCHIVE).catch(() => {});
        if (existsSync('reembed-progress.json')) unlinkSync('reembed-progress.json');
    });

    it('lets a vector-only update through without an archive row, and still rejects a broken chain', async () => {
        const next = random();
        await client.setVector(BANK, ids.text, next);
        expect(close((await read())[ids.text].vector!, next)).toBe(true);
        expect((await client.scroll(ARCHIVE, { limit: 10 })).points).toHaveLength(0);
        await expect(client.upsert(BANK, {
            update_mode: 'update_only',
            points: [{ id: ids.text, vector: next, payload: { ...payloads.text, content: 'tampered', hash: 'h9', prev_hash: 'wrong', version: 7 } }]
        })).rejects.toThrow();
        vectors.text = next;
    }, 60000);

    it('changes nothing on a dry run', async () => {
        await reembed(client, true, false, [BANK]);
        expect(close((await read())[ids.text].vector!, vectors.text)).toBe(true);
    }, 120000);

    it('re-embeds stored text, keeps zero vectors and payloads', async () => {
        const mods = ['backends/prest.js', 'server/reembed.js'].map(f => JSON.stringify(pathToFileURL(path.resolve('dist', f)).href));
        const script = `const [{ PrestVectorClient }, { reembed }] = await Promise.all([import(${mods[0]}), import(${mods[1]})]); await reembed(new PrestVectorClient(), false, false, [${JSON.stringify(BANK)}]);`;
        execFileSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' });
        const after = await read();
        expect(close(after[ids.text].vector!, vectors.text)).toBe(false);
        expect(after[ids.empty].vector!.every(v => v === 0)).toBe(true);
        expect(close(after[ids.bare].vector!, vectors.bare)).toBe(true);
        for (const k of Object.keys(ids) as Array<keyof typeof ids>) expect(after[ids[k]].payload).toEqual(payloads[k]);
    }, 120000);
});
