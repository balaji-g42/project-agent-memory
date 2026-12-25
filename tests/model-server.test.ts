import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { execFileSync, spawn } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import path from 'path';

const CLI = path.resolve('dist', 'cli.js');
const HOOK = path.resolve('hooks', 'inject.cjs');
let home: string;
let env: NodeJS.ProcessEnv;

function models(): Promise<{ pid: number; rerank: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn('node', [CLI, 'models'], { env });
        let out = '';
        let err = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { err += chunk; });
        child.on('close', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
    });
}

const hook = (extra: Record<string, string> = {}) =>
    execFileSync('node', [HOOK, '--models'], { env: { ...env, ...extra }, encoding: 'utf8', input: '{}' });

describe('local model server', () => {
    beforeAll(() => {
        mkdirSync(path.resolve('tmp'), { recursive: true });
        home = mkdtempSync(path.resolve('tmp', 'ms-'));
        env = {
            ...process.env, HOME: home, USERPROFILE: home, RERANK: 'off', EMBED_ON: 'local', EMBEDDING_PROVIDER: 'onnx',
            PAM_SERVER_URL: 'http://127.0.0.1:9', PAM_TOKEN: 'x', MODE: ''
        };
    });

    afterAll(async () => {
        process.kill((await models()).pid);
        await new Promise(resolve => setTimeout(resolve, 500));
        rmSync(home, { recursive: true, force: true });
    }, 30000);

    it('runs once when several windows start it together, and again after it was killed', async () => {
        const pids = (await Promise.all([models(), models(), models(), models()])).map(status => status.pid);
        expect(new Set(pids).size).toBe(1);
        process.kill(pids[0], 'SIGKILL');
        await new Promise(resolve => setTimeout(resolve, 500));
        expect((await models()).pid).not.toBe(pids[0]);
    }, 60000);

    it('says nothing when re-ranking is turned off', () => {
        expect(hook()).toBe('');
    }, 30000);

    it('tells Claude that re-ranking is disabled when it cannot start', () => {
        const broken = path.join(home, 'broken');
        mkdirSync(broken);
        writeFileSync(path.join(broken, 'mcp'), '');
        const { hookSpecificOutput } = JSON.parse(hook({ HOME: broken, USERPROFILE: broken, RERANK: 'on' }));
        expect(hookSpecificOutput.hookEventName).toBe('SessionStart');
        expect(hookSpecificOutput.additionalContext).toMatch(/PAM MODEL SERVER FAILED: .*Re-ranking is disabled for this session/);
    }, 60000);
});
