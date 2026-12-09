import { describe, it, expect } from '@jest/globals';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseGraph, renderCodeGraph, projectNameOf, storeCodeGraph } from '../src/mcp_tools/codeGraph.js';
import type { CodeNode } from '../src/mcp_tools/codeGraph.js';

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo';
const abs = (p: string) => (process.platform === 'win32' ? `${ROOT}\\${p.replace(/\//g, '\\')}` : `${ROOT}/${p}`);

const graph = {
    nodes: [
        { id: 'a', label: 'main()', source_file: abs('src/index.ts'), source_location: 'L10' },
        { id: 'b', label: 'loadConfig()', source_file: 'src/config.ts', source_location: 'L3' },
        { id: 'c', label: 'config.ts', source_file: 'src/config.ts' }
    ],
    links: [
        { source: 'a', target: 'b', relation: 'calls', confidence: 'EXTRACTED' },
        { source: 'a', target: 'b', relation: 'calls', confidence: 'EXTRACTED' },
        { source: 'c', target: 'b', relation: 'contains' },
        { source: 'a', target: 'missing', relation: 'calls' },
        { source: 'a', target: 'a', relation: 'calls' }
    ]
};

describe('parseGraph', () => {
    const nodes = parseGraph(graph, ROOT);
    const byId = new Map(nodes.map(n => [n.node_id, n]));

    it('keeps every node and makes paths repo-relative with forward slashes', () => {
        expect(nodes).toHaveLength(3);
        expect(byId.get('a')!.source_file).toBe('src/index.ts');
        expect(byId.get('b')!.source_file).toBe('src/config.ts');
    });

    it('stores both edge directions on each node, deduped, dropping dangling and self edges', () => {
        expect(byId.get('a')!.out).toEqual([{ id: 'b', relation: 'calls', confidence: 'EXTRACTED' }]);
        expect(byId.get('b')!.in).toEqual([
            { id: 'a', relation: 'calls', confidence: 'EXTRACTED' },
            { id: 'c', relation: 'contains' }
        ]);
        expect(byId.get('a')!.in).toEqual([]);
    });

    it('accepts the "edges" key and gives stable hashes that change with the edges', () => {
        const again = parseGraph({ nodes: graph.nodes, edges: graph.links }, ROOT);
        expect(again.map(n => n.hash)).toEqual(nodes.map(n => n.hash));
        const fewer = parseGraph({ nodes: graph.nodes, edges: graph.links.slice(2) }, ROOT);
        expect(fewer.find(n => n.node_id === 'a')!.hash).not.toBe(byId.get('a')!.hash);
        expect(fewer.find(n => n.node_id === 'c')!.hash).toBe(byId.get('c')!.hash);
    });
});

describe('renderCodeGraph', () => {
    it('lists seeds first with edges resolved to labels and locations', () => {
        const nodes = parseGraph(graph, ROOT);
        const map = new Map<string, CodeNode>(nodes.map(n => [n.node_id, n]));
        const out = renderCodeGraph(['b'], map, new Set(['b']));
        const lines = out.trim().split('\n');
        expect(lines[0]).toMatch(/^Static code graph from a full tree-sitter parse/);
        expect(lines[1]).toBe('= loadConfig()  src/config.ts:L3  (1 caller)');
        expect(out).toContain('  <-calls- main() (src/index.ts:L10)');
        expect(out).toContain('\n- main()  src/index.ts:L10\n');
        expect(out).not.toContain('  -calls-> loadConfig() (src/config.ts:L3)');
        expect(out).not.toContain('closest semantic matches');
    });

    it('expands neighbours only when asked, marks inferred edges and lists unresolved calls per seed', () => {
        const raw = {
            nodes: graph.nodes.slice(0, 2).map((n, i) => (i ? n : { ...n, unresolved: ['element.hover L45', 'find L52'] })),
            links: [{ source: 'a', target: 'b', relation: 'calls', confidence: 'INFERRED' }]
        };
        const map = new Map<string, CodeNode>(parseGraph(raw, ROOT).map(n => [n.node_id, n]));
        expect(renderCodeGraph(['a'], map, new Set(['a']))).toContain('\n  unresolved: element.hover L45, find L52\n');
        expect(renderCodeGraph(['a'], map, new Set(['a']))).toContain('\n~ -calls-> loadConfig() (src/config.ts:L3)\n');
        expect(renderCodeGraph(['b'], map, new Set(['b']))).not.toMatch(/^[ ~] -calls->/m);
        const wide = renderCodeGraph(['b'], map, new Set(['b']), new Set(['a', 'b']));
        expect(wide).toContain('~ -calls-> loadConfig()');
        expect(wide).not.toContain('  unresolved:');
    });

    it('says how many nodes were cut and which offset returns them', () => {
        const many = {
            nodes: Array.from({ length: 300 }, (_, i) => ({ id: `n${i}`, label: `fn${i}_${'x'.repeat(30)}()`, source_file: 'src/a.ts', source_location: `L${i}` })),
            links: []
        };
        const map = new Map<string, CodeNode>(parseGraph(many, ROOT).map(n => [n.node_id, n]));
        const first = renderCodeGraph(['n0'], map, new Set(['n0']));
        const cut = Number(first.match(/offset=(\d+)/)![1]);
        expect(first).toContain(`... ${300 - cut} more nodes not shown; repeat the query with offset=${cut}`);
        const next = renderCodeGraph(['n0'], map, new Set(['n0']), new Set(['n0']), cut);
        expect(next.split('\n')[1]).toBe(`- fn${cut}_${'x'.repeat(30)}()  src/a.ts:L${cut}`);
    });

    it('marks semantic seeds with * and says they are only semantic matches', () => {
        const nodes = parseGraph(graph, ROOT);
        const map = new Map<string, CodeNode>(nodes.map(n => [n.node_id, n]));
        const out = renderCodeGraph(['b'], map, new Set());
        expect(out).toContain('No symbol name contains this text');
        expect(out).toContain('\n* loadConfig()  src/config.ts:L3');
    });

    it('marks name hits with = above semantic seeds with *', () => {
        const map = new Map<string, CodeNode>(parseGraph(graph, ROOT).map(n => [n.node_id, n]));
        const out = renderCodeGraph(['b', 'a'], map, new Set(['b']));
        expect(out).toContain('= lines contain the name; * lines are the closest semantic matches');
        expect(out).toContain('\n= loadConfig()  src/config.ts:L3');
        expect(out).toContain('\n* main()  src/index.ts:L10');
    });

    it('reports no matches for an empty result', () => {
        expect(renderCodeGraph([], new Map(), new Set())).toBe('No matching code nodes.');
    });
});

describe('projectNameOf', () => {
    const base = mkdtempSync(join(tmpdir(), 'pam-cg-'));
    const dir = (name: string, file?: string, text?: string) => {
        const d = join(base, name);
        mkdirSync(d);
        if (file) writeFileSync(join(d, file), text!);
        return d;
    };

    it('uses the same lookup as the PAM hook: manifest name first, then the folder name', () => {
        expect(projectNameOf(dir('a', 'package.json', '{"name":"pkg-name"}'))).toBe('pkg-name');
        expect(projectNameOf(dir('b', 'pyproject.toml', '[project]\nname = "py-name"\n'))).toBe('py-name');
        expect(projectNameOf(dir('c', 'pubspec.yaml', 'name: dart_name\n'))).toBe('dart_name');
        expect(projectNameOf(dir('folder-name'))).toBe('folder-name');
    });
});

describe('storeCodeGraph project guard', () => {
    it('rejects a code base whose name differs from project_name before touching the store', async () => {
        await expect(storeCodeGraph('project-a', [], 'project-b')).rejects.toThrow('Wrong project name?');
    });

    it('rejects an upload that does not say which code base it is', async () => {
        await expect(storeCodeGraph('project-a', [], undefined)).rejects.toThrow('update the PAM plugin');
    });
});
