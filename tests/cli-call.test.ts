import { describe, it, expect, afterAll } from '@jest/globals';
import { spawn } from 'child_process';
import { homedir } from 'os';
import path from 'path';

const PROJECT = 'pam-test-cli-call';
const env = {
    ...process.env,
    AUTO_CREATE_COLLECTIONS: 'true',
    VECTOR_DIM: '768',
    EMBEDDING_PROVIDER: 'onnx',
    EMBEDDING_MODEL: 'nomic-ai/nomic-embed-text-v1.5',
    ONNX_MODEL_CACHE_DIR: process.env.ONNX_MODEL_CACHE_DIR ?? path.join(homedir(), 'mcp', 'project-agent-memory', 'models')
};

function cli(tool: string, args: unknown, viaStdin = false): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const json = JSON.stringify(args);
    const child = spawn('node', [path.resolve('dist', 'cli.js'), 'call', tool, ...(viaStdin ? [] : [json])], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    child.stdin.end(viaStdin ? json : '');
    return new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
}

describe('cli call', () => {
    afterAll(async () => {
        await cli('memory_admin', { project_name: PROJECT, op: 'delete_collection' });
    }, 60000);

    it('runs the MCP tools in process with compact JSON output', async () => {
        await cli('memory_context', { project_name: PROJECT });
        const created = await cli('memory_create', { project_name: PROJECT, items: [{ memory_type: 'decisionLog', content: 'cli parity decision' }] }, true);
        expect(created.code).toBe(0);
        const [{ id }] = JSON.parse(created.stdout);

        const read = await cli('memory_read', { project_name: PROJECT, queries: [{ memory_type: 'decisionLog', limit: 5 }] });
        expect(read.code).toBe(0);
        expect(read.stdout).not.toContain('\n');
        expect(JSON.parse(read.stdout).map((r: any) => r.id)).toContain(id);
    }, 120000);

    it('exits 1 with the tool error on stderr', async () => {
        const result = await cli('memory_create', { project_name: PROJECT, items: [{ memory_type: 'customData', content: 'x'.repeat(50001) }] }, true);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('the limit is 50000');
    }, 60000);
});
