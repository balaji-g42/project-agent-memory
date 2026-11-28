import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'pam-test-delete-rights';
const PAGED = 'pam-test-paging';
const OTHER = 'other-user@pam.test';

function parse(res: any) {
    const t = res.content?.[0]?.text ?? '';
    try { return JSON.parse(t); } catch { return t; }
}

function fakeHome(email: string): string {
    const dir = mkdtempSync(join(process.cwd(), 'tmp', 'home-'));
    writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }));
    return dir;
}

async function start(name: string, env: Record<string, string> = {}): Promise<Client> {
    const transport = new StdioClientTransport({
        command: 'node',
        args: ['dist/index.js'],
        env: {
            ...(process.env as Record<string, string>),
            AUTO_CREATE_COLLECTIONS: 'true',
            VECTOR_DIM: '768',
            EMBEDDING_PROVIDER: 'onnx',
            EMBEDDING_MODEL: 'nomic-ai/nomic-embed-text-v1.5',
            ONNX_MODEL_CACHE_DIR: process.env.ONNX_MODEL_CACHE_DIR ?? join(homedir(), 'mcp', 'project-agent-memory', 'models'),
            ...env
        }
    });
    const client = new Client({ name, version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    return client;
}

describe('Delete rights and paging', () => {
    let owner: Client;
    let other: Client;
    let admin: Client;
    const homes: string[] = [];

    beforeAll(async () => {
        const otherHome = fakeHome(OTHER);
        homes.push(otherHome);
        owner = await start('owner');
        other = await start('other', { HOME: otherHome, USERPROFILE: otherHome });
        admin = await start('admin', { HOME: otherHome, USERPROFILE: otherHome, PAM_ADMIN_USER: OTHER });
        for (const project of [PROJECT, PAGED]) {
            await owner.callTool({ name: 'memory_admin', arguments: { project_name: project, op: 'delete_collection' } }).catch(() => {});
            await owner.callTool({ name: 'memory_context', arguments: { project_name: project } });
        }
    }, 180000);

    afterAll(async () => {
        for (const project of [PROJECT, PAGED]) {
            await owner.callTool({ name: 'memory_admin', arguments: { project_name: project, op: 'delete_collection' } }).catch(() => {});
        }
        await Promise.all([owner, other, admin].map(c => c.close()));
        for (const dir of homes) rmSync(dir, { recursive: true, force: true });
    });

    it('lets others update but only the author or admin delete', async () => {
        const [created] = parse(await owner.callTool({ name: 'memory_create', arguments: { project_name: PROJECT, items: [{ memory_type: 'decisionLog', content: 'owner decision' }] } }));

        const refused: any = await other.callTool({ name: 'memory_delete', arguments: { project_name: PROJECT, ids: [created.id] } });
        expect(refused.isError).toBe(true);
        expect(String(refused.content?.[0]?.text)).toContain('Only the author or admin can delete');

        const [updated] = parse(await other.callTool({ name: 'memory_update', arguments: { project_name: PROJECT, items: [{ id: created.id, content: 'owner decision, appended by other' }] } }));
        expect(updated.updated).toBe(true);

        const deleted = parse(await admin.callTool({ name: 'memory_delete', arguments: { project_name: PROJECT, ids: [created.id] } }));
        expect(deleted.deleted).toBe(1);

        const [own] = parse(await owner.callTool({ name: 'memory_create', arguments: { project_name: PROJECT, items: [{ memory_type: 'decisionLog', content: 'owner second decision' }] } }));
        expect(parse(await owner.callTool({ name: 'memory_delete', arguments: { project_name: PROJECT, ids: [own.id] } })).deleted).toBe(1);
    }, 120000);

    it('reads the archive past the 500 entry page', async () => {
        const total = 600;
        const items = Array.from({ length: total }, (_, i) => ({ memory_type: 'progress', content: `paging entry ${i}` }));
        for (let i = 0; i < total; i += 100) {
            await owner.callTool({ name: 'memory_create', arguments: { project_name: PAGED, items: items.slice(i, i + 100) } });
        }
        const rows = parse(await owner.callTool({ name: 'memory_read', arguments: { project_name: PAGED, queries: [{ memory_type: 'progress', limit: total }] } }));
        expect(rows.length).toBe(total);
        const ids: string[] = rows.map((r: any) => r.id);
        const oldest = ids.slice(total - 50);
        await owner.callTool({ name: 'memory_delete', arguments: { project_name: PROJECT, target_project: PAGED, ids: ids.slice(0, total - 50) } });
        await new Promise(resolve => setTimeout(resolve, 20));
        await owner.callTool({ name: 'memory_delete', arguments: { project_name: PROJECT, target_project: PAGED, ids: oldest } });
        const archived = parse(await owner.callTool({ name: 'memory_admin', arguments: { project_name: PAGED, op: 'list_archive' } }));
        expect(archived.map((r: any) => r.id).sort()).toEqual([...oldest].sort());

        const refused: any = await owner.callTool({ name: 'memory_admin', arguments: { project_name: PAGED, op: 'purge', ids: oldest } });
        expect(refused.isError).toBe(true);
        expect(parse(await admin.callTool({ name: 'memory_admin', arguments: { project_name: PAGED, op: 'purge', ids: oldest } })).purged).toBe(50);
        const left = parse(await owner.callTool({ name: 'memory_admin', arguments: { project_name: PAGED, op: 'list_archive' } })).map((r: any) => r.id);
        expect(left.filter((id: string) => oldest.includes(id))).toEqual([]);
    }, 600000);
});
