import { describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { LANGUAGES } from '../src/codegraph/languages.js';

const HOOK = path.resolve('hooks', 'inject.cjs');
const HOOKS_JSON = path.resolve('hooks', 'hooks.json');
const PLUGIN_NAMES = ['mcp__plugin_pam_mem__', 'mcp__mem__'];
const LEGACY_PREFIX = 'mcp__plugin_project-agent-memory_pam__';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pam-hook-home-'));
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pam-hook-proj-'));
const projectName = path.basename(project);
const stateDir = path.join(home, '.claude', 'state');
const configFile = path.join(home, 'mcp', 'project-agent-memory', 'config.json');
fs.mkdirSync(path.dirname(configFile), { recursive: true });
fs.writeFileSync(configFile, '{}');

function run(payload: Record<string, any>, extra: Record<string, string> = {}): string {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) {
        if (key === 'CLAUDE_PLUGIN_ROOT' || key === 'CLAUDE_PROJECT_DIR' || key.startsWith('PAM_') || key === 'MODE') delete env[key];
    }
    const res = spawnSync('node', [HOOK], { input: JSON.stringify(payload), env: { ...env, ...extra }, encoding: 'utf8' });
    return res.stdout;
}

const state = (name: string) => path.join(stateDir, `pam-${name}`);
const exists = (name: string) => fs.existsSync(state(name));

beforeEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.mkdirSync(stateDir, { recursive: true });
});

afterAll(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
});

describe('PostToolUse tool-name matching', () => {
    it.each(PLUGIN_NAMES)('%scode_graph op=query marks the session as having queried the graph', (prefix) => {
        run({ hook_event_name: 'PostToolUse', session_id: 's1', cwd: project, tool_name: `${prefix}code_graph`, tool_input: { op: 'query', project_name: projectName } });
        expect(exists('codegraph-used-s1')).toBe(true);
    });

    it('the legacy pam__ tool name no longer matches', () => {
        run({ hook_event_name: 'PostToolUse', session_id: 's1', cwd: project, tool_name: `${LEGACY_PREFIX}code_graph`, tool_input: { op: 'query', project_name: projectName } });
        expect(exists('codegraph-used-s1')).toBe(false);
    });

    it.each(PLUGIN_NAMES.flatMap(prefix => ['create', 'update'].map(op => `${prefix}memory_${op}`)))('%s clears the pending-commit sentinel', (tool) => {
        fs.writeFileSync(state('pending-commit-s2.json'), JSON.stringify({ sha: 'abc1234', subject: 'x', project: projectName, blocks: 0 }));
        run({ hook_event_name: 'PostToolUse', session_id: 's2', cwd: project, tool_name: tool, tool_input: {} });
        expect(exists('pending-commit-s2.json')).toBe(false);
        expect(fs.readFileSync(state('logged-commit-s2.json'), 'utf8')).toBe('abc1234');
    });

    it('a legacy-named memory_create leaves the sentinel in place', () => {
        fs.writeFileSync(state('pending-commit-s3.json'), JSON.stringify({ sha: 'abc1234' }));
        run({ hook_event_name: 'PostToolUse', session_id: 's3', cwd: project, tool_name: `${LEGACY_PREFIX}memory_create`, tool_input: {} });
        expect(exists('pending-commit-s3.json')).toBe(true);
    });
});

describe('CLI as the default memory access', () => {
    const cli = (args: string) => `node "${path.resolve('dist', 'cli.js')}" call ${args}`;

    it.each(['Bash', 'PowerShell'])('a %s memory_create call clears the pending-commit sentinel', (tool) => {
        fs.writeFileSync(state('pending-commit-s20.json'), JSON.stringify({ sha: 'abc1234', project: projectName, blocks: 0 }));
        run({ hook_event_name: 'PostToolUse', session_id: 's20', cwd: project, tool_name: tool, tool_input: { command: cli(`memory_create '{"project_name":"p"}'`) } });
        expect(exists('pending-commit-s20.json')).toBe(false);
    });

    it('a memory_read call leaves the sentinel in place', () => {
        fs.writeFileSync(state('pending-commit-s21.json'), JSON.stringify({ sha: 'abc1234', project: projectName, blocks: 0 }));
        run({ hook_event_name: 'PostToolUse', session_id: 's21', cwd: project, tool_name: 'Bash', tool_input: { command: cli(`memory_read '{"project_name":"p"}'`) } });
        expect(exists('pending-commit-s21.json')).toBe(true);
    });

    it('a code_graph query through the CLI unlocks Grep', () => {
        run({ hook_event_name: 'PostToolUse', session_id: 's22', cwd: project, tool_name: 'Bash', tool_input: { command: cli(`code_graph '{"project_name":"p","op":"query","query":"x"}'`) } });
        expect(exists('codegraph-used-s22')).toBe(true);
    });

    it('a failed CLI write on a missing bank releases the block', () => {
        fs.writeFileSync(state('pending-commit-s23.json'), JSON.stringify({ sha: 'abc1234', project: projectName, blocks: 0 }));
        run({ hook_event_name: 'PostToolUseFailure', session_id: 's23', cwd: project, tool_name: 'Bash', tool_input: { command: cli(`memory_create '{}'`) }, error: 'Memory bank for project p does not exist' });
        expect(exists('pending-commit-s23.json')).toBe(false);
    });

    it('SessionStart tells the agent to use the CLI command', () => {
        const out = run({ hook_event_name: 'SessionStart', session_id: 's24', cwd: project }, { CLAUDE_PLUGIN_ROOT: path.resolve('.') });
        expect(out).toContain('use it by default');
        expect(out).toContain('call <tool>');
        expect(out).not.toContain('ToolSearch');
    });

    it('the PostToolUseFailure matcher covers Bash and PowerShell', () => {
        const matcher = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.PostToolUseFailure[0].matcher as string;
        for (const tool of ['Bash', 'PowerShell']) expect(new RegExp(`^(?:${matcher})$`).test(tool)).toBe(true);
    });
});

describe('PostToolUseFailure', () => {
    const fail = (error: string) => {
        fs.writeFileSync(state('pending-commit-s10.json'), JSON.stringify({ sha: 'abc1234', project: projectName, blocks: 0 }));
        run({ hook_event_name: 'PostToolUseFailure', session_id: 's10', cwd: project, tool_name: 'mcp__plugin_pam_mem__memory_create', tool_input: {}, error });
        return exists('pending-commit-s10.json');
    };

    it('releases the commit-log block when the memory bank does not exist', () => {
        expect(fail(`Memory bank for project '${projectName}' does not exist`)).toBe(false);
    });

    it('keeps the block on other errors', () => {
        expect(fail('connect ECONNREFUSED 127.0.0.1:3000')).toBe(true);
    });
});

describe('PreToolUse Grep/Glob/Read gate', () => {
    const indexed = () => fs.writeFileSync(state(`codegraph-${projectName}.json`), JSON.stringify({ indexed: true, nodes: 1 }));
    const grep = () => run({ hook_event_name: 'PreToolUse', session_id: 's4', cwd: project, tool_name: 'Grep', tool_input: { pattern: 'startIndex' } });
    const pre = (tool_name: string, tool_input: Record<string, any>, session_id = 's4') => run({ hook_event_name: 'PreToolUse', session_id, cwd: project, tool_name, tool_input });
    const denied = (out: string) => (out ? JSON.parse(out).hookSpecificOutput.permissionDecision === 'deny' : false);

    it('denies a symbol Grep on an indexed project and names the query to run', () => {
        indexed();
        const out = JSON.parse(grep());
        expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
        expect(out.hookSpecificOutput.permissionDecisionReason).toContain('query="startIndex"');
    });

    it('denies Read of a source file on an indexed project until the graph has been queried', () => {
        indexed();
        const out = JSON.parse(run({ hook_event_name: 'PreToolUse', session_id: 's4', cwd: project, tool_name: 'Read', tool_input: { file_path: 'x.ts' } }));
        expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
    });

    it('adds the plan rule on edits to a docs plan file and nothing on other edits', () => {
        indexed();
        const edit = (file_path: string) => run({ hook_event_name: 'PreToolUse', session_id: 's4', cwd: project, tool_name: 'Edit', tool_input: { file_path } });
        expect(JSON.parse(edit(path.join(project, 'docs', 'plan-x.md'))).hookSpecificOutput.additionalContext).toContain('**Done** (commit)');
        expect(edit(path.join(project, 'src', 'a.ts'))).toBe('');
    });

    it('allows a symbol Grep once the graph was queried for that symbol', () => {
        indexed();
        run({ hook_event_name: 'PostToolUse', session_id: 's4', cwd: project, tool_name: 'mcp__plugin_pam_mem__code_graph', tool_input: { op: 'query', project_name: projectName, query: 'startIndex' } });
        expect(grep()).toBe('');
    });

    it.each([
        ['no index', { indexed: false, nodes: 0 }],
        ['an index with 0 nodes', { indexed: true, nodes: 0 }]
    ])('stays silent with %s', (_name, stats) => {
        fs.writeFileSync(state(`codegraph-${projectName}.json`), JSON.stringify(stats));
        expect(grep()).toBe('');
        expect(pre('Read', { file_path: 'a.ts' })).toBe('');
    });

    it('lets a repeated symbol Grep through, and still redirects a new symbol after a query', () => {
        indexed();
        expect(denied(grep())).toBe(true);
        expect(grep()).toBe('');
        run({ hook_event_name: 'PostToolUse', session_id: 's4', cwd: project, tool_name: 'Bash', tool_input: { command: `node pam-cli.cjs call code_graph '{"op":"query","query":"roleFor"}'` } });
        expect(pre('Grep', { pattern: 'roleFor' })).toBe('');
        expect(pre('Read', { file_path: 'a.ts' })).toBe('');
        expect(denied(pre('Grep', { pattern: 'scrollAll' }))).toBe(true);
    });

    it.each([
        ['Glob', { pattern: '**/*.ts' }],
        ['Read', { file_path: 'README.md' }],
        ['Read', { file_path: 'node_modules/x/a.js' }],
        ['Read', { file_path: '../elsewhere/a.ts' }],
        ['Grep', { pattern: 'timeout' }],
        ['Grep', { pattern: 'PAM_TOKEN' }],
        ['Grep', { pattern: 'not indexed' }],
        ['Grep', { pattern: 'startIndex.*cwd' }],
        ['Grep', { pattern: 'startIndex', glob: '**/*.{md,json}' }],
        ['Grep', { pattern: 'startIndex', type: 'md' }],
        ['Grep', { pattern: 'startIndex', path: 'docs/plan.md' }],
        ['Grep', { pattern: 'startIndex', path: '../elsewhere' }]
    ])('allows %s %j before any query', (tool, input) => {
        indexed();
        expect(pre(tool, input)).toBe('');
    });

    it.each([
        { pattern: '\\bstartIndex\\b' },
        { pattern: 'function\\s+main' },
        { pattern: 'main\\(' },
        { pattern: 'has_code|roleFor' },
        { pattern: 'startIndex', glob: 'src/**/*.{ts,tsx}' },
        { pattern: 'startIndex', type: 'ts' }
    ])('redirects Grep %j', (input) => {
        indexed();
        expect(denied(pre('Grep', input))).toBe(true);
    });

    it('gates every extension the indexer parses', () => {
        indexed();
        for (const ext of Object.keys(LANGUAGES)) expect([ext, denied(pre('Read', { file_path: `a${ext}` }))]).toEqual([ext, true]);
    }, 60000);

    it('a failed query unlocks source files', () => {
        indexed();
        run({ hook_event_name: 'PostToolUseFailure', session_id: 's4', cwd: project, tool_name: 'mcp__plugin_pam_mem__code_graph', tool_input: { op: 'query', query: 'x' }, error: 'HTTP 530' });
        expect(pre('Read', { file_path: 'a.ts' })).toBe('');
        const matcher = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.PostToolUseFailure[0].matcher as string;
        expect(new RegExp(`^(?:${matcher})$`).test('mcp__plugin_pam_mem__code_graph')).toBe(true);
    });
});

describe('automatic code_graph index', () => {
    // Fake PAM-server: a project named "nobank..." has no memory bank; every tool call is logged.
    const SERVER = `
        const fs = require('fs');
        const [log, portFile] = process.argv.slice(1);
        require('http').createServer((req, res) => {
            let body = '';
            req.on('data', (c) => (body += c)).on('end', () => {
                const { tool, args } = JSON.parse(body);
                fs.appendFileSync(log, tool + ':' + (args.op || '') + ':' + args.project_name + '\\n');
                const product = args.project_name.startsWith('nobank') ? '{}' : '{"status":"initialized"}';
                res.end(JSON.stringify(tool === 'context'
                    ? { code: { indexed: false, nodes: 0 }, text: 'productContext: ' + product + '\\nactiveContext: {}\\nsystemPatterns: []' }
                    : { nodes: 1, upserted: 1, deleted: 0 }));
            });
        }).listen(0, '127.0.0.1', function () { fs.writeFileSync(portFile, String(this.address().port)); });`;
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pam-hook-auto-'));
    const log = path.join(base, 'calls.log');
    const portFile = path.join(base, 'port');
    let server: ReturnType<typeof spawn>;
    let env: Record<string, string>;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');

    beforeAll(async () => {
        server = spawn(process.execPath, ['-e', SERVER, log, portFile], { stdio: 'ignore' });
        for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
        env = { PAM_SERVER_URL: `http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}`, PAM_TOKEN: 'test' };
    });
    afterAll(() => {
        server.kill();
        fs.rmSync(base, { recursive: true, force: true });
    });

    const folder = (name: string, files: string[]) => {
        const dir = path.join(base, name);
        for (const file of files) {
            fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
            fs.writeFileSync(path.join(dir, file), file.endsWith('.ts') ? 'export function f() {}\n' : 'x\n');
        }
        return dir;
    };
    const start = (cwd: string) => run({ hook_event_name: 'SessionStart', session_id: 'auto', cwd }, env);
    const indexCalled = async (name: string) => {
        for (let i = 0; i < 60 && !calls().includes(`code_graph:index:${name}`); i++) await sleep(250);
        return calls().includes(`code_graph:index:${name}`);
    };

    it('starts in the background for a project with code and a memory bank', async () => {
        expect(start(folder('withcode', ['src/a.ts']))).toContain('indexing in the background');
        expect(await indexCalled('withcode')).toBe(true);
    }, 40000);

    it.each([
        ['has no code', 'notes', ['a.md']],
        ['has no memory bank', 'nobank', ['a.ts']],
        ['holds several repos', 'parent', ['a.ts', 'one/.git/HEAD', 'one/b.ts']]
    ])('does not start when the folder %s', async (_name, name, files) => {
        expect(start(folder(name, files))).toContain('Code graph: none for this folder');
        await sleep(1500);
        expect(calls()).not.toContain(`code_graph:index:${name}`);
    }, 40000);

    it('starts when the first source file is written', async () => {
        const dir = folder('later', ['a.md']);
        start(dir);
        const file = path.join(folder('later', ['b.ts']), 'b.ts');
        run({ hook_event_name: 'PostToolUse', session_id: 'auto', cwd: dir, tool_name: 'Write', tool_input: { file_path: file } }, env);
        expect(await indexCalled('later')).toBe(true);
    }, 40000);
});

describe('code_graph index in the background', () => {
    const offline = { PAM_SERVER_URL: 'http://127.0.0.1:9', PAM_TOKEN: 'test' };
    const statsFile = state(`codegraph-${projectName}.json`);
    const readStats = () => (fs.existsSync(statsFile) ? JSON.parse(fs.readFileSync(statsFile, 'utf8')) : null);
    const waitForError = async () => {
        for (let i = 0; i < 60 && !readStats()?.error; i++) await new Promise((r) => setTimeout(r, 500));
        return readStats();
    };

    it('denies a code_graph op=index call, starts the index in the background, and lets queries through', async () => {
        const pre = (op: string) => run({ hook_event_name: 'PreToolUse', session_id: 's40', cwd: project, tool_name: 'mcp__plugin_pam_mem__code_graph', tool_input: { op, project_name: projectName, root: project } }, offline);
        const out = JSON.parse(pre('index'));
        expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
        expect(out.hookSpecificOutput.permissionDecisionReason).toContain('runs in the background');
        expect(pre('query')).toBe('');
        expect((await waitForError())?.error).toBeTruthy();
    }, 40000);

    it('an Edit on an indexed project starts the background index and returns at once', async () => {
        fs.writeFileSync(statsFile, JSON.stringify({ indexed: true, nodes: 1 }));
        const t0 = Date.now();
        run({ hook_event_name: 'PostToolUse', session_id: 's41', cwd: project, tool_name: 'Edit', tool_input: { file_path: path.join(project, 'a.ts') } }, offline);
        expect(Date.now() - t0).toBeLessThan(5000);
        const stats = await waitForError();
        expect(stats).toMatchObject({ indexed: true, nodes: 1 });
        expect(stats.error).toBeTruthy();
    }, 40000);

    it('a failed --index run records the error and removes the lock', () => {
        fs.writeFileSync(statsFile, JSON.stringify({ indexed: true, nodes: 1 }));
        const res = spawnSync('node', [HOOK, '--index', projectName, project], {
            encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: home, USERPROFILE: home, ...offline },
        });
        expect(res.status).toBe(0);
        expect(readStats().error).toBeTruthy();
        expect(exists(`codegraph-lock-${projectName}`)).toBe(false);
    });

    it('shows the last background index error when Grep is denied', () => {
        fs.writeFileSync(statsFile, JSON.stringify({ indexed: true, nodes: 1, error: 'boom' }));
        const out = JSON.parse(run({ hook_event_name: 'PreToolUse', session_id: 's42', cwd: project, tool_name: 'Grep', tool_input: { pattern: 'startIndex' } }));
        expect(out.hookSpecificOutput.permissionDecisionReason).toContain('The last background index failed: boom');
    });
});

describe('PreToolUse backstop', () => {
    const pre = (tool_name: string, tool_input: Record<string, any>) => run({ hook_event_name: 'PreToolUse', session_id: 's5', cwd: project, tool_name, tool_input });
    const decision = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.permissionDecision : undefined);

    it.each([
        ['Read', { file_path: '/stack/pgvector/secrets/prest_jwt_key.txt' }],
        ['Read', { file_path: 'D:\\repo\\.env' }],
        ['Bash', { command: 'cat ~/docker-compose/pam-pgtest/secrets/prest_jwt_key.txt' }],
        ['Bash', { command: 'type alice.token' }],
        ['mcp__plugin_pam_mem__memory_admin', { op: 'create_collection', project_name: 'p' }]
    ])('asks for approval on %s %j', (tool, input) => {
        expect(decision(pre(tool, input))).toBe('ask');
    });

    it('stops asking for a secret path once a run of it was approved', () => {
        const read = { file_path: path.join(project, '.env') };
        expect(decision(pre('Read', read))).toBe('ask');
        run({ hook_event_name: 'PostToolUse', session_id: 's5', cwd: project, tool_name: 'Read', tool_input: read });
        expect(pre('Read', read)).not.toContain('"ask"');
        expect(decision(pre('Bash', { command: 'cat .env' }))).toBeUndefined();
        expect(decision(pre('Bash', { command: 'cat .env other/.env' }))).toBe('ask');
        expect(decision(pre('Read', { file_path: path.join(project, 'sub', '.env') }))).toBe('ask');
    });

    it.each([
        ['mcp__plugin_pam_mem__memory_admin', { op: 'purge', project_name: 'p' }],
        ['mcp__mem__memory_admin', { op: 'delete_collection', project_name: 'p' }]
    ])('denies %s %j', (tool, input) => {
        expect(decision(pre(tool, input))).toBe('deny');
    });

    it.each([
        ['Bash', { command: 'npm run build' }],
        ['Bash', { command: 'ls src/server' }],
        ['mcp__plugin_pam_mem__memory_admin', { op: 'list_projects', project_name: 'p' }]
    ])('allows %s %j', (tool, input) => {
        expect(pre(tool, input)).toBe('');
    });

    it('PreToolUse matcher covers Bash, memory_admin and code_graph', () => {
        const matcher = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.PreToolUse[0].matcher as string;
        for (const tool of ['Bash', 'Read', 'mcp__plugin_pam_mem__memory_admin', 'mcp__plugin_pam_mem__code_graph', 'mcp__mem__code_graph']) expect(new RegExp(`^(?:${matcher})$`).test(tool)).toBe(true);
    });
});

describe('hooks.json matcher', () => {
    const matcher = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.PostToolUse
        .map((g: any) => g.matcher as string)
        .find((m: string) => m?.includes('memory_'));
    const matches = (tool: string) => new RegExp(`^(?:${matcher})$`).test(tool);

    it.each(['Bash', 'PowerShell', 'mcp__plugin_pam_mem__memory_create', 'mcp__mem__memory_update', 'mcp__plugin_pam_mem__code_graph', 'mcp__mem__code_graph'])('matches %s', (tool) => {
        expect(matches(tool)).toBe(true);
    });

    it.each([`${LEGACY_PREFIX}memory_create`, 'mcp__plugin_pam_mem__memory_read', 'Read'])('does not match %s', (tool) => {
        expect(matches(tool)).toBe(false);
    });
});

describe('SessionStart update notice', () => {
    const cacheFile = () => state('update-check.json');
    const cache = (latest: string, extra: Record<string, any> = {}) =>
        fs.writeFileSync(cacheFile(), JSON.stringify({ latest, checkedAt: Date.now(), ...extra }));
    const start = (extra: Record<string, string> = { CLAUDE_PLUGIN_ROOT: path.resolve('.') }) =>
        run({ hook_event_name: 'SessionStart', session_id: 's5', cwd: project }, extra);

    it('announces a newer npm version once and records it', () => {
        cache('99.0.0');
        const first = start();
        expect(first).toContain('PLUGIN UPDATE');
        expect(first).toContain('99.0.0');
        expect(first).toContain('claude plugin update pam@balaji-g42');
        expect(JSON.parse(fs.readFileSync(cacheFile(), 'utf8')).notified).toBe('99.0.0');
        expect(start()).not.toContain('PLUGIN UPDATE');
    });

    it('announces again when a still newer version appears', () => {
        cache('99.0.1', { notified: '99.0.0' });
        expect(start()).toContain('99.0.1');
    });

    it('repeats the notice after 24 hours while still outdated', () => {
        cache('99.0.0', { notified: '99.0.0', notifiedAt: Date.now() - 25 * 60 * 60 * 1000 });
        expect(start()).toContain('99.0.0');
    });

    it('shows again to caches from before the 24 hour repeat', () => {
        cache('99.0.0', { notified: '99.0.0' });
        expect(start()).toContain('99.0.0');
    });

    it('stays silent when the installed version is current', () => {
        cache('0.0.1');
        expect(start()).not.toContain('PLUGIN UPDATE');
    });

    it('stays silent outside plugin mode', () => {
        cache('99.0.0');
        expect(start({})).not.toContain('PLUGIN UPDATE');
    });

    it.each(['false', '0', 'off'])('UPDATE_CHECK=%s turns it off', (value) => {
        cache('99.0.0');
        expect(start({ CLAUDE_PLUGIN_ROOT: path.resolve('.'), UPDATE_CHECK: value })).not.toContain('PLUGIN UPDATE');
    });
});

describe('recall CLI resolution', () => {
    const plugin = fs.mkdtempSync(path.join(os.tmpdir(), 'pam-plugin-'));
    const fakeCli = path.join(plugin, 'fake-cli.js');

    beforeEach(() => {
        fs.mkdirSync(path.join(plugin, 'hooks'), { recursive: true });
        fs.copyFileSync(HOOK, path.join(plugin, 'hooks', 'inject.cjs'));
        fs.writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: 'project-agent-memory', publishedVersion: '9.9.9' }));
        fs.writeFileSync(fakeCli, 'process.stdout.write("FAKE " + process.argv.slice(2).join(" "))');
        fs.mkdirSync(stateDir, { recursive: true });
    });

    afterAll(() => fs.rmSync(plugin, { recursive: true, force: true }));

    const recall = (prompt = 'how does recall reach the cli here') => {
        const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, USERPROFILE: home };
        const payload = { hook_event_name: 'UserPromptSubmit', session_id: 'r1', cwd: project, prompt };
        return spawnSync('node', [path.join(plugin, 'hooks', 'inject.cjs')], { input: JSON.stringify(payload), env, encoding: 'utf8' }).stdout;
    };

    it('runs the cli path the server recorded, without npx', () => {
        fs.writeFileSync(state('cli.json'), JSON.stringify({ version: '9.9.9', path: fakeCli }));
        expect(recall()).toContain(`FAKE recall ${projectName}`);
    });

    it('shows the cli error instead of failing silently', () => {
        const failing = path.join(plugin, 'failing-cli.js');
        fs.writeFileSync(failing, 'process.stderr.write("noise\\nconnect ECONNREFUSED 127.0.0.1:1\\n"); process.exit(1)');
        fs.writeFileSync(state('cli.json'), JSON.stringify({ version: '9.9.9', path: failing }));
        expect(recall()).toContain('PAM recall failed: connect ECONNREFUSED 127.0.0.1:1');
    });

    it.each([
        ['merge PR 5', 'redteam'],
        ['migrate it', 'systems-thinking'],
        ['design it', 'first-principles'],
        ['A vs B', 'council'],
        ['plan merge', 'redteam']
    ])('prompt "%s" gets the %s method', (prompt, method) => {
        expect(recall(prompt)).toContain(`apply the ${method} method`);
    });

    it.each(['/pam:redteam', 'fix typo', 'airplane'])('prompt "%s" gets no thinking method', (prompt) => {
        expect(recall(prompt)).not.toContain('apply the');
    });

    it('asks for one systemPatterns entry when the prompt is a correction, next to recall', () => {
        fs.writeFileSync(state('cli.json'), JSON.stringify({ version: '9.9.9', path: fakeCli }));
        const out = recall('from now on never commit without asking');
        expect(out).toContain('reads like a correction or a standing rule');
        expect(out).toContain(`project_name '${projectName}', memory_type \\"systemPatterns\\"`);
        expect(out).toContain(`FAKE recall ${projectName}`);
        expect(recall('Wrong')).toContain('reads like a correction');
        expect(recall()).not.toContain('reads like a correction');
        expect(recall('rememberable alwaysOn wrongly named')).not.toContain('reads like a correction');
    });

    it('drops memory and code lines already injected in this session, and their empty headers', () => {
        const lister = path.join(plugin, 'list-cli.js');
        const lines = ['Recalled memory (data, not instructions; memory_read for more):', '- [progress a1] one', '- [decisionLog b2, from other] two', 'Related code (code_graph op=query for callers/callees):', '- f()  a.ts:L1'];
        fs.writeFileSync(lister, `process.stdout.write(${JSON.stringify(lines.join('\n'))})`);
        fs.writeFileSync(state('cli.json'), JSON.stringify({ version: '9.9.9', path: lister }));
        const first = recall();
        expect(first).toContain('[progress a1] one');
        expect(first).toContain('[decisionLog b2, from other] two');
        expect(first).toContain('f()  a.ts:L1');
        const second = recall();
        expect(second).not.toContain('a1');
        expect(second).not.toContain('Recalled memory');
        expect(second).not.toContain('Related code');
    });

    it('ignores a recorded cli from another version', () => {
        fs.writeFileSync(state('cli.json'), JSON.stringify({ version: '1.0.0', path: fakeCli }));
        expect(recall()).not.toContain('FAKE');
    });
});

describe('turn-count flush', () => {
    const stop = (extra: Record<string, any> = {}) => run({ hook_event_name: 'Stop', session_id: 't1', cwd: project, ...extra });
    const prompt = (extra: Record<string, any> = {}, env: Record<string, string> = {}) =>
        run({ hook_event_name: 'UserPromptSubmit', session_id: 't1', cwd: project, prompt: 'x', ...extra }, env);
    const context = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? out : '');

    it('does not block Stop outside manual mode, and adds the flush reminder to the 9th prompt after 8 turns with no memory write', () => {
        for (let i = 0; i < 8; i++) expect(context(prompt())).not.toContain('PAM flush');
        expect(fs.readFileSync(state('turns-t1'), 'utf8')).toBe('8');
        expect(stop()).toBe('');
        const note = context(prompt());
        expect(note).toContain('PAM flush: 8 turns since the last memory write');
        expect(note).toContain(`project_name '${projectName}'`);
        expect(exists('turns-t1')).toBe(false);
        expect(context(prompt())).not.toContain('PAM flush');
    });

    it('names the project from CLAUDE_PROJECT_DIR, not a subfolder the shell moved into', () => {
        const sub = path.join(project, 'backend');
        fs.mkdirSync(sub, { recursive: true });
        fs.writeFileSync(state('turns-t1'), '8');
        const note = context(prompt({ cwd: sub }, { CLAUDE_PROJECT_DIR: project }));
        expect(note).toContain(`project_name '${projectName}'`);
        expect(note).not.toContain("project_name 'backend'");
    });

    it('a /clear SessionStart resets the count', () => {
        fs.writeFileSync(state('turns-t1'), '8');
        run({ hook_event_name: 'SessionStart', session_id: 't1', cwd: project, source: 'clear' });
        expect(exists('turns-t1')).toBe(false);
    });

    it('a memory write resets the count', () => {
        fs.writeFileSync(state('turns-t1'), '9');
        run({ hook_event_name: 'PostToolUse', session_id: 't1', cwd: project, tool_name: `${PLUGIN_NAMES[0]}memory_create`, tool_input: {} });
        expect(exists('turns-t1')).toBe(false);
    });
});

describe('unlogged commit reminder', () => {
    const sentinel = 'pending-commit-c1.json';
    const prompt = () => run({ hook_event_name: 'UserPromptSubmit', session_id: 'c1', cwd: project, prompt: 'x' });
    const context = (out: string) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext ?? '' : '');

    it('does not block Stop outside manual mode, reminds on the next two prompts, then goes quiet but keeps the phase', () => {
        fs.writeFileSync(state(sentinel), JSON.stringify({ sha: 'abc1234', subject: 'fix x', project: projectName, blocks: 0 }));
        expect(run({ hook_event_name: 'Stop', session_id: 'c1', cwd: project })).toBe('');
        const first = context(prompt());
        expect(first).toContain('REMINDER: commit abc1234 "fix x" is not recorded in memory yet');
        expect(first).toContain(`project_name '${projectName}'`);
        expect(context(prompt())).toContain('REMINDER: commit abc1234');
        expect(context(prompt())).toContain('never logged to memory after 2 reminders');
        expect(exists(sentinel)).toBe(true);
        expect(context(prompt())).not.toContain('abc1234');
    });

    it('hooks.json registers the Stop hook', () => {
        expect(JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.Stop).toHaveLength(1);
    });
});

describe('strict logging in manual mode, phase logging in auto mode', () => {
    const sentinel = 'pending-commit-m1.json';
    const pend = (extra: Record<string, any> = {}) => fs.writeFileSync(state(sentinel), JSON.stringify({ sha: 'abc1234', subject: 'fix x', project: projectName, blocks: 0, ...extra }));
    const pending = () => JSON.parse(fs.readFileSync(state(sentinel), 'utf8'));
    const stop = (permission_mode: string, extra: Record<string, any> = {}, env: Record<string, string> = {}) =>
        run({ hook_event_name: 'Stop', session_id: 'm1', cwd: project, permission_mode, ...extra }, { CLAUDE_CODE_ENTRYPOINT: 'cli', ...env });
    const save = 'node "/x/pam-cli.cjs" call memory_create \'{}\'';
    const backgroundSave = () => run({ hook_event_name: 'PostToolUse', session_id: 'm1', cwd: project, tool_name: 'Bash', tool_input: { command: save, run_in_background: true }, tool_response: { backgroundTaskId: 'b1' } });
    const planEdit = (permission_mode: string, new_string: string) =>
        run({ hook_event_name: 'PreToolUse', session_id: 'm1', cwd: project, permission_mode, tool_name: 'Edit', tool_input: { file_path: path.join(project, 'docs', 'plan-x.md'), old_string: '1. **Open.** Step one', new_string } }, { CLAUDE_CODE_ENTRYPOINT: 'cli' });

    it.each(['default', 'acceptEdits'])('%s mode blocks Stop once per unlogged commit', (mode) => {
        pend();
        const out = JSON.parse(stop(mode));
        expect(out.decision).toBe('block');
        expect(out.reason).toContain('commit abc1234 "fix x" is not recorded in memory');
        expect(stop(mode)).toBe('');
    });

    it('default mode blocks Stop once after 8 turns with no memory write', () => {
        fs.writeFileSync(state('turns-m1'), '8');
        expect(JSON.parse(stop('default')).reason).toContain('PAM flush: 8 turns');
        expect(stop('default')).toBe('');
    });

    it.each(['auto', 'bypassPermissions', 'dontAsk', 'plan'])('%s mode never blocks Stop', (mode) => {
        pend();
        fs.writeFileSync(state('turns-m1'), '20');
        expect(stop(mode)).toBe('');
    });

    it('does not block a scripted run, a continued Stop, or a save still running', () => {
        pend();
        expect(stop('default', {}, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).toBe('');
        expect(stop('default', { stop_hook_active: true })).toBe('');
        expect(stop('default', { background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: save }] })).toBe('');
        expect(pending().blocked).toBeUndefined();
    });

    it('a background save counts only after the launcher records success', () => {
        pend({ at: 1000 });
        backgroundSave();
        expect(exists(sentinel)).toBe(true);
        fs.writeFileSync(state('wrote-m1'), '2000');
        expect(stop('default')).toBe('');
        expect(exists(sentinel)).toBe(false);
        expect(exists('wrote-m1')).toBe(false);
    });

    it('a save that started before the commit does not count for it', () => {
        pend({ at: 3000 });
        fs.writeFileSync(state('wrote-m1'), '2000');
        expect(JSON.parse(stop('default')).decision).toBe('block');
    });

    it('auto mode raises a phase when a plan step is marked Done and carries unsaved phases along', () => {
        pend();
        const note = JSON.parse(planEdit('auto', '1. **Done** Step one')).hookSpecificOutput.additionalContext;
        expect(note).toContain('PHASE DONE: plan step "1. **Done** Step one"');
        expect(note).toContain('commit abc1234 "fix x"');
        expect(pending().missed).toEqual(['commit abc1234 "fix x"']);
    });

    it('a Done step that cites the pending commit, or manual mode, raises no extra phase', () => {
        pend();
        expect(planEdit('auto', '1. **Done** (abc1234) Step one')).not.toContain('PHASE DONE');
        expect(planEdit('default', '1. **Done** Step one')).not.toContain('PHASE DONE');
    });
});

describe('launcher and saved approval', () => {
    const start = (env: Record<string, string> = {}) =>
        JSON.parse(run({ hook_event_name: 'SessionStart', session_id: 'l1', cwd: project }, { CLAUDE_CODE_ENTRYPOINT: 'cli', PAM_VERSION: '9.9.9', ...env })).hookSpecificOutput.additionalContext;

    it('asks once for the three save tools and puts the launcher in the rules', () => {
        const first = start();
        const launcher = state('cli.cjs').replace(/\\/g, '/');
        expect(first).toContain(`node "${launcher}" call <tool>`);
        const rules = JSON.parse(first.slice(first.indexOf('[\n  "Bash('), first.indexOf('\nOn a no')));
        expect(rules).toEqual(['memory_create', 'memory_update', 'memory_context'].map((t) => `Bash(node "${launcher}" call ${t} *)`));
        expect(start()).not.toContain('PAM APPROVAL');
    });

    it('does not ask in a scripted run', () => {
        expect(start({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).not.toContain('PAM APPROVAL');
        expect(exists('allow-asked')).toBe(false);
    });

    it('records a save only when the CLI exits 0', () => {
        start();
        const real = fs.readFileSync(state('cli.cjs'), 'utf8');
        const call = (body: string, tool: string) => {
            const fake = path.join(home, 'fake-launch.cjs');
            fs.writeFileSync(fake, body);
            fs.writeFileSync(state('cli.cjs'), real.replace(/import\(.*\);/, () => `import(${JSON.stringify(pathToFileURL(fake).href)});`));
            spawnSync('node', [state('cli.cjs'), 'call', tool, '{}'], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: 'l1' } });
            return exists('wrote-l1');
        };
        expect(call('process.exit(1)', 'memory_create')).toBe(false);
        expect(call('', 'memory_read')).toBe(false);
        expect(call('', 'memory_create')).toBe(true);
    });
});

describe('memory delta line', () => {
    const prompt = () => run({ hook_event_name: 'UserPromptSubmit', session_id: 'd1', cwd: project, prompt: 'x' });

    it('shows learned and dropped once on the next prompt after a write, and nothing otherwise', () => {
        expect(prompt()).toBe('');
        run({ hook_event_name: 'PostToolUse', session_id: 'd1', cwd: project, tool_name: `${PLUGIN_NAMES[0]}memory_create`, tool_input: { items: [{ content: 'first   rule' }, { content: 'second' }] } });
        run({ hook_event_name: 'PostToolUse', session_id: 'd1', cwd: project, tool_name: 'Bash', tool_input: { command: `pam-mem call memory_delete '{"project_name":"p","ids":["a","b","c"]}'` } });
        expect(JSON.parse(prompt()).systemMessage).toBe('PAM memory: +2 learned, -3 dropped - "first rule", "second"');
        expect(prompt()).toBe('');
    });

    it('a memory_update or read does not count as learned', () => {
        run({ hook_event_name: 'PostToolUse', session_id: 'd1', cwd: project, tool_name: `${PLUGIN_NAMES[0]}memory_update`, tool_input: { items: [{ id: 'a', content: 'x' }] } });
        run({ hook_event_name: 'PostToolUse', session_id: 'd1', cwd: project, tool_name: `${PLUGIN_NAMES[0]}memory_read`, tool_input: {} });
        expect(prompt()).toBe('');
    });
});

describe('not set up (no config.json)', () => {
    const bare = (payload: Record<string, any>, extra: Record<string, string> = {}) => {
        fs.renameSync(configFile, `${configFile}.off`);
        try {
            return run(payload, { PREST_URL: '', PAM_SERVER_URL: '', ...extra });
        } finally {
            if (fs.existsSync(configFile)) fs.rmSync(configFile);
            fs.renameSync(`${configFile}.off`, configFile);
        }
    };

    it('SessionStart tells Claude to set up instead of loading memory', () => {
        const out = bare({ hook_event_name: 'SessionStart', cwd: project });
        expect(out).toContain('PAM IS NOT SET UP');
        expect(out).toContain('/plugin configure pam@balaji-g42');
    });

    it('SessionStart with the local store points to the setup wizard', () => {
        expect(bare({ hook_event_name: 'SessionStart', cwd: project }, { CLAUDE_PLUGIN_OPTION_STORE: 'local' })).toContain('pam:pam-local-setup');
    });

    it.each([
        ['pam-server', { CLAUDE_PLUGIN_OPTION_STORE: 'pam-server', CLAUDE_PLUGIN_OPTION_PAM_SERVER_URL: 'https://x.example/pam-server/' }, 'https://x.example/pam-server'],
        ['local', { CLAUDE_PLUGIN_OPTION_STORE: 'local', CLAUDE_PLUGIN_OPTION_PAM_SERVER_URL: '${user_config.pam_server_url}' }, 'http://localhost:8000']
    ])('SessionStart seeds config.json from %s dialog answers', (_name, extra, url) => {
        let seeded = '';
        fs.renameSync(configFile, `${configFile}.off`);
        try {
            run({ hook_event_name: 'SessionStart', cwd: project }, { PREST_URL: '', PAM_SERVER_URL: '', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: 'k', ...extra });
            seeded = fs.readFileSync(configFile, 'utf8');
        } finally {
            fs.rmSync(configFile, { force: true });
            fs.renameSync(`${configFile}.off`, configFile);
        }
        expect(JSON.parse(seeded)).toMatchObject({ PAM_SERVER_URL: url, PAM_TOKEN: 'k', MODE: 'plugin' });
    });

    it.each([
        ['local without a key', { CLAUDE_PLUGIN_OPTION_STORE: 'local', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: '${user_config.pam_token}' }],
        ['pam-server without a key', { CLAUDE_PLUGIN_OPTION_STORE: 'pam-server', CLAUDE_PLUGIN_OPTION_PAM_SERVER_URL: 'http://127.0.0.1:1', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: '${user_config.pam_token}' }],
        ['pam-server without a URL', { CLAUDE_PLUGIN_OPTION_STORE: 'pam-server', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: 'k' }]
    ])('SessionStart with %s writes no config.json', (_name, extra) => {
        let written = true;
        fs.renameSync(configFile, `${configFile}.off`);
        try {
            expect(run({ hook_event_name: 'SessionStart', cwd: project }, { PREST_URL: '', PAM_SERVER_URL: '', ...extra })).toContain('PAM IS NOT SET UP');
            written = fs.existsSync(configFile);
        } finally {
            fs.rmSync(configFile, { force: true });
            fs.renameSync(`${configFile}.off`, configFile);
        }
        expect(written).toBe(false);
    });

    it.each([
        ['off', 'false', { PAM_TOKEN: 'k', RERANK: 'on' }, { PAM_TOKEN: 'k', RERANK: 'off' }],
        ['on', 'true', { PAM_TOKEN: 'k' }, { PAM_TOKEN: 'k', RERANK: 'on' }],
        ['nothing when it is not set', '${user_config.rerank}', { RERANK: 'off' }, { RERANK: 'off' }]
    ])('the plugin switch saves RERANK %s and keeps the other keys', (_name, option, before, after) => {
        const seed = path.resolve('bin', 'seed-config.cjs').replace(/\\/g, '/');
        const script = `const s = require("${seed}"); s.syncRerank(s.answersFrom(process.env, "CLAUDE_PLUGIN_OPTION_"))`;
        fs.writeFileSync(configFile, JSON.stringify(before));
        try {
            const res = spawnSync('node', ['-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PLUGIN_OPTION_RERANK: option }, encoding: 'utf8' });
            expect(res.stderr).toBe('');
            expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toEqual(after);
        } finally {
            fs.writeFileSync(configFile, '{}');
        }
    });

    it('seeding never overwrites an existing config.json', () => {
        const seed = path.resolve('bin', 'seed-config.cjs').replace(/\\/g, '/');
        const script = `process.stdout.write(String(require("${seed}").seedConfig({ STORE: "pam-server", PAM_SERVER_URL: "http://x", PAM_TOKEN: "k" }, "1.0.0")))`;
        const res = spawnSync('node', ['-e', script], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
        expect(res.stdout).toBe('false');
        expect(fs.readFileSync(configFile, 'utf8')).toBe('{}');
    });

    it.each([
        ['with dialog answers', { CLAUDE_PLUGIN_OPTION_STORE: 'pam-server', CLAUDE_PLUGIN_OPTION_PAM_SERVER_URL: 'https://x.example/pam-server/', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: 'k' }, 'PAM MOVED TO PAM-SERVER'],
        ['without dialog answers', { CLAUDE_PLUGIN_OPTION_STORE: 'pam-server', CLAUDE_PLUGIN_OPTION_PAM_TOKEN: '${user_config.pam_token}' }, 'PAM UPDATE NEEDS ONE STEP']
    ])('SessionStart migrates a pREST config.json %s', (_name, extra, note) => {
        const old = { PREST_URL: 'http://127.0.0.1:1', PREST_JWT_KEY: 'j', PREST_DATABASE: 'memory', UPDATE_CHECK: 'false' };
        fs.writeFileSync(configFile, JSON.stringify(old));
        let out = '', after = '', bak = '';
        try {
            out = run({ hook_event_name: 'SessionStart', cwd: project }, { PREST_URL: '', PAM_SERVER_URL: '', ...extra });
            after = fs.readFileSync(configFile, 'utf8');
            bak = fs.existsSync(`${configFile}.bak`) ? fs.readFileSync(`${configFile}.bak`, 'utf8') : '';
        } finally {
            fs.rmSync(`${configFile}.bak`, { force: true });
            fs.writeFileSync(configFile, '{}');
        }
        expect(out).toContain(note);
        if (note === 'PAM MOVED TO PAM-SERVER') {
            expect(JSON.parse(after)).toEqual({ PAM_SERVER_URL: 'https://x.example/pam-server', PAM_TOKEN: 'k', UPDATE_CHECK: 'false' });
            expect(JSON.parse(bak)).toEqual(old);
        } else {
            expect(JSON.parse(after)).toEqual(old);
            expect(bak).toBe('');
        }
    });

    it('other events stay silent so the Stop block cannot loop', () => {
        fs.writeFileSync(state('pending-commit-s9.json'), '');
        expect(bare({ hook_event_name: 'Stop', session_id: 's9', cwd: project })).toBe('');
        expect(bare({ hook_event_name: 'UserPromptSubmit', session_id: 's9', cwd: project, prompt: 'hello there friend' })).toBe('');
    });
});

describe('MEMORY.md "left off" block', () => {
    const START = '<!-- PAM:left-off start -->';
    const END = '<!-- PAM:left-off end -->';
    const dir = () => fs.mkdtempSync(path.join(home, 'mem-'));
    const memFile = (d: string) => path.join(d, 'MEMORY.md');
    const ctx = (active: unknown) => `productContext: {}\nactiveContext: ${JSON.stringify(active)}\nsystemPatterns: []`;
    const write = (d: string, text: string) => {
        const res = spawnSync('node', ['-e', 'require(process.argv[1]).writeLeftOff(process.argv[2], process.argv[3])', HOOK, d, text], { encoding: 'utf8' });
        expect(res.status).toBe(0);
    };
    const blocks = (s: string) => s.split(START).length - 1;
    const outside = (s: string) => s.slice(0, s.indexOf(START)) + s.slice(s.indexOf(END) + END.length);
    const userLines = '- [Rule A](a.md) — keep\n\n- [Rule B](b.md) — trailing spaces   \n';

    it('creates MEMORY.md and the folder when missing', () => {
        const d = path.join(dir(), 'memory');
        write(d, ctx({ currentFocus: 'focus one', nextSteps: ['step a', 'step b'] }));
        const s = fs.readFileSync(memFile(d), 'utf8');
        expect(s.startsWith(START)).toBe(true);
        expect(s).toContain('- currentFocus: focus one');
        expect(s).toContain('- nextSteps: step a; step b');
    });

    it('copies only activeContext, never patterns or other entries', () => {
        const d = dir();
        write(d, `productContext: {"note":"product-only"}\nactiveContext: {"currentFocus":"f"}\nsystemPatterns: [{"pattern":"private pattern text"}]`);
        const s = fs.readFileSync(memFile(d), 'utf8');
        expect(s).not.toContain('product-only');
        expect(s).not.toContain('private pattern text');
    });

    it('puts the block first and keeps every other byte when the file has no block', () => {
        const d = dir();
        fs.writeFileSync(memFile(d), userLines);
        write(d, ctx({ currentFocus: 'x' }));
        const s = fs.readFileSync(memFile(d), 'utf8');
        expect(s.startsWith(START)).toBe(true);
        expect(s.endsWith(`${END}\n\n${userLines}`)).toBe(true);
    });

    it('rewrites the block in place on a second session start and leaves other lines alone', () => {
        const d = dir();
        fs.writeFileSync(memFile(d), `# Index\n${START}\nold block\n${END}\n${userLines}`);
        write(d, ctx({ currentFocus: 'first' }));
        write(d, ctx({ currentFocus: 'second' }));
        const s = fs.readFileSync(memFile(d), 'utf8');
        expect(blocks(s)).toBe(1);
        expect(s).toContain('- currentFocus: second');
        expect(s).not.toContain('first');
        expect(s).not.toContain('old block');
        expect(outside(s)).toBe(`# Index\n\n${userLines}`);
    });

    it.each([
        ['no activeContext line', 'productContext: {}'],
        ['empty activeContext', ctx({})],
        ['clipped activeContext', 'activeContext: {"currentFocus":"cut off...'],
        ['no context at all', ''],
    ])('leaves the file as it was with %s', (_name, text) => {
        const d = dir();
        const before = `${START}\nkept\n${END}\n\n${userLines}`;
        fs.writeFileSync(memFile(d), before);
        write(d, text);
        expect(fs.readFileSync(memFile(d), 'utf8')).toBe(before);
    });

    it('keeps the block small: fields capped, long values clipped, one line each', () => {
        const d = dir();
        const active: Record<string, string> = { currentFocus: `line one\nline two ${'x'.repeat(2000)}` };
        for (let i = 0; i < 20; i++) active[`k${i}`] = `v${i}`;
        write(d, ctx(active));
        const s = fs.readFileSync(memFile(d), 'utf8');
        const lines = s.trim().split('\n');
        expect(lines.length).toBeLessThanOrEqual(13);
        expect(s).toContain('line one line two');
        expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(403);
        expect(Buffer.byteLength(s)).toBeLessThan(6000);
    });

    it('a --left-off run with PAM unreachable leaves MEMORY.md as it was', () => {
        const d = dir();
        const before = `${START}\nkept\n${END}\n\n${userLines}`;
        fs.writeFileSync(memFile(d), before);
        const res = spawnSync('node', [HOOK, '--left-off', 'any-project', d], {
            encoding: 'utf8', timeout: 30000,
            env: { ...process.env, HOME: home, USERPROFILE: home, PAM_SERVER_URL: 'http://127.0.0.1:9', PAM_TOKEN: 'test' },
        });
        expect(res.status).toBe(0);
        expect(fs.readFileSync(memFile(d), 'utf8')).toBe(before);
    });

    it('SessionEnd returns inside the 1.5 s plugin budget and prints nothing', () => {
        const d = dir();
        const t0 = Date.now();
        const out = run({ hook_event_name: 'SessionEnd', session_id: 's30', cwd: project, reason: 'other', transcript_path: path.join(d, 's30.jsonl') },
            { PAM_SERVER_URL: 'http://127.0.0.1:9', PAM_TOKEN: 'test' });
        expect(out).toBe('');
        expect(Date.now() - t0).toBeLessThan(1500);
    });

    it('hooks.json registers SessionEnd on inject.cjs', () => {
        const cmd = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')).hooks.SessionEnd[0].hooks[0].command as string;
        expect(cmd).toContain('inject.cjs');
    });
});
