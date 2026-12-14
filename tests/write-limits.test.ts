import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'pam-test-write-limits';

function parse(res: any) {
    const t = res.content?.[0]?.text ?? '';
    try { return JSON.parse(t); } catch { return t; }
}

describe('Write limits', () => {
    let client: Client;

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
        client = new Client({ name: 'write-limits', version: '1.0.0' }, { capabilities: {} });
        await client.connect(transport);
        await client.callTool({ name: 'memory_admin', arguments: { project_name: PROJECT, op: 'delete_collection' } }).catch(() => {});
        await client.callTool({ name: 'memory_context', arguments: { project_name: PROJECT } });
    }, 180000);

    afterAll(async () => {
        await client.callTool({ name: 'memory_admin', arguments: { project_name: PROJECT, op: 'delete_collection' } }).catch(() => {});
        await client.close();
    });

    const create = (item: Record<string, any>) => client.callTool({ name: 'memory_create', arguments: { project_name: PROJECT, items: [item] } });

    it('refuses content above the size limit and a bad expires_at', async () => {
        const big: any = await create({ memory_type: 'customData', content: 'x'.repeat(50001) });
        expect(big.isError).toBe(true);
        expect(String(big.content?.[0]?.text)).toContain('the limit is 50000');

        const bad: any = await create({ memory_type: 'progress', content: 'bad expiry', metadata: { expires_at: 'next week' } });
        expect(bad.isError).toBe(true);
        expect(String(bad.content?.[0]?.text)).toContain('expires_at must be an ISO timestamp');
    }, 120000);

    it('hides expired entries from list and search', async () => {
        const [gone] = parse(await create({ memory_type: 'progress', content: 'expired release checklist', metadata: { expires_at: '2020-01-01T00:00:00.000Z' } }));
        const [kept] = parse(await create({ memory_type: 'progress', content: 'future release checklist', metadata: { expires_at: '2999-01-01T00:00:00.000Z' } }));
        const listed = parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ memory_type: 'progress', limit: 10 }] } }));
        const found = parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ query_text: 'release checklist', memory_type: 'progress', limit: 10 }] } }));
        for (const rows of [listed, found]) {
            const ids = rows.map((r: any) => r.id);
            expect(ids).toContain(kept.id);
            expect(ids).not.toContain(gone.id);
        }
    }, 120000);

    it('applies since and expiry before the top-k', async () => {
        const read = async (q: Record<string, any>) => parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ memory_type: 'contextHistory', limit: 1, ...q }] } }));
        await create({ memory_type: 'contextHistory', content: 'harbour crane maintenance schedule for the north dock' });
        await new Promise(r => setTimeout(r, 20));
        const cutoff = new Date().toISOString();
        const [fresh] = parse(await create({ memory_type: 'contextHistory', content: 'quarterly tax filing reminder' }));
        const recent = await read({ query_text: 'harbour crane maintenance schedule', since: cutoff });
        expect(recent.map((r: any) => r.id)).toEqual([fresh.id]);

        await create({ memory_type: 'contextHistory', content: 'lighthouse lamp replacement log', metadata: { expires_at: '2020-01-01T00:00:00.000Z' } });
        const live = await read({ query_text: 'lighthouse lamp replacement log' });
        expect(live).toHaveLength(1);
        expect(live[0].content).not.toBe('lighthouse lamp replacement log');
    }, 120000);

    it('narrows a search to the time the query names, and falls back when that window is empty', async () => {
        const [entry] = parse(await create({ memory_type: 'progress', content: 'orchard irrigation pump replaced' }));
        const read = async (query_text: string) => parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ query_text, memory_type: 'progress', limit: 5 }] } })).map((r: any) => r.id);
        expect(await read('orchard irrigation pump today')).toContain(entry.id);
        expect(await read('orchard irrigation pump in March 2020')).toContain(entry.id);
    }, 120000);

    it('rewrites the chunk group when a long entry is updated', async () => {
        const note = (topic: string, n: number) => Array.from({ length: n }, (_, i) => `Note ${i} on ${topic} with detail ${i * 7}.`).join(' ');
        const group = async (head: string) => parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ memory_type: 'customData', metadata_filter: { chunkGroup: head }, limit: 100 }] } }));
        const [first] = parse(await create({ memory_type: 'customData', content: note('tidal energy', 200) }));
        expect(first.chunk_ids.length).toBeGreaterThan(1);

        const longer = note('glacier survey', 400);
        const updated: any = await client.callTool({ name: 'memory_update', arguments: { project_name: PROJECT, items: [{ id: first.id, content: longer }] } });
        expect(updated.isError).toBeFalsy();
        const rows = (await group(first.id)).sort((a: any, b: any) => a.metadata.chunkIndex - b.metadata.chunkIndex);
        expect(rows.length).toBeGreaterThan(first.chunk_ids.length);
        expect(rows[0].id).toBe(first.id);
        expect(rows.every((r: any) => r.metadata.chunkCount === rows.length && r.content.includes('glacier survey'))).toBe(true);
        expect(rows.map((r: any) => r.metadata.chunkIndex)).toEqual(rows.map((_: any, i: number) => i));
        expect(rows.some((r: any) => first.chunk_ids.slice(1).includes(r.id))).toBe(false);

        const short: any = await client.callTool({ name: 'memory_update', arguments: { project_name: PROJECT, items: [{ id: first.id, content: 'glacier survey moved to spring', force: true }] } });
        expect(short.isError).toBeFalsy();
        expect(await group(first.id)).toEqual([]);
        const [head] = parse(await client.callTool({ name: 'memory_read', arguments: { project_name: PROJECT, queries: [{ memory_type: 'customData', limit: 100 }] } })).filter((r: any) => r.id === first.id);
        expect(head.content).toBe('glacier survey moved to spring');
        expect(head.metadata.chunkGroup).toBeUndefined();
    }, 180000);

    it('flags a near-duplicate on create', async () => {
        const content = 'Use pgvector through pREST for every team deployment';
        const [first] = parse(await create({ memory_type: 'decisionLog', content }));
        expect(first.similar_to).toBeUndefined();
        const [second] = parse(await create({ memory_type: 'decisionLog', content }));
        expect(second.similar_to).toBe(first.id);
        expect(second.similarity).toBeGreaterThanOrEqual(0.95);
    }, 120000);
});
