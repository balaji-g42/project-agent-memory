import { describe, it, expect } from '@jest/globals';
import { describeWith } from './needs.js';
import { execFileSync } from 'child_process';
import { existsSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { idleModel } from '../src/embeddings/idleModel.js';
import { RERANK_MODEL } from '../src/embeddings/modelFiles.js';
import { parseScores, rerank, rerankOn } from '../src/rerank.js';
import { vectorRequest, type RerankScores, type VectorRequest } from '../src/vectorRequest.js';

const request = (scores: Map<string, RerankScores> = new Map(), on = true): VectorRequest =>
    ({ vectors: new Map(), missing: new Set(), dry: false, fallback: null, rerank: on, scores, unscored: [] });
const hits = [
    { id: 'a', score: 0.9, content: 'first' },
    { id: 'b', score: 0.8, content: 'x'.repeat(1000) },
    { id: 'c', score: 0.7, content: 'third' }
];

describe('rerank order', () => {
    it('asks the client for scores and keeps the search order until they arrive', async () => {
        const req = request();
        const out = await vectorRequest.run(req, () => rerank('q'.repeat(500), hits, 2));
        expect(out.map(h => h.id)).toEqual(['a', 'b']);
        expect(req.unscored).toHaveLength(1);
        expect(req.unscored[0].query).toHaveLength(200);
        expect(req.unscored[0].docs.b).toHaveLength(400);
    });

    it('sorts by the client scores and puts unscored entries last', async () => {
        const req = request(new Map([['q', { b: -1, c: 2 }]]));
        const out = await vectorRequest.run(req, () => rerank('q', hits, 3));
        expect(out.map(h => h.id)).toEqual(['c', 'b', 'a']);
        expect(req.unscored).toEqual([]);
    });

    it('is off for a call that did not offer to rerank', async () => {
        expect(await vectorRequest.run(request(new Map(), false), rerankOn)).toBe(false);
        expect(await vectorRequest.run(request(), rerankOn)).toBe(true);
    });

    it('refuses malformed scores', () => {
        expect(typeof parseScores({})).toBe('string');
        expect(typeof parseScores([{ query: 'q', scores: { a: 'high' } }])).toBe('string');
        expect(typeof parseScores([null])).toBe('string');
        expect(parseScores([{ query: 'q', scores: { a: 1 } }, { query: 'q', scores: { b: 2 } }])).toEqual(new Map([['q', { a: 1, b: 2 }]]));
    });
});

describe('idle model', () => {
    it('loads once, frees the model only when idle, and loads again on the next use', async () => {
        let loads = 0;
        let freed = 0;
        const use = idleModel(async () => ({ model: ++loads, dispose: async () => { freed++; } }), 30);
        const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        const long = use(async n => { await wait(100); return n; });
        expect(await use(async n => n)).toBe(1);
        await wait(60);
        expect(freed).toBe(0);
        expect(await long).toBe(1);
        await wait(60);
        expect(freed).toBe(1);
        expect(await use(async n => n)).toBe(2);
    });

    it('tries again after a failed load', async () => {
        let loads = 0;
        const use = idleModel(async () => {
            if (++loads === 1) throw new Error('no file');
            return { model: loads, dispose: async () => {} };
        }, 30);
        await expect(use(async n => n)).rejects.toThrow('no file');
        expect(await use(async n => n)).toBe(2);
    });
});

const cache = process.env.ONNX_MODEL_CACHE_DIR!;
const model = describeWith(RERANK_MODEL.files.every(f => existsSync(path.join(cache, RERANK_MODEL.id, f.path))), 'the reranker model files');

model('rerank model', () => {
    const run = (job: unknown, budget: number) => execFileSync('node', ['--input-type=module', '-e',
        `const { scoreJob } = await import(${JSON.stringify(pathToFileURL(path.resolve('dist', 'rerankModel.js')).href)});
         console.log(JSON.stringify(await scoreJob(${JSON.stringify(job)}, ${budget}).catch(e => e.message)));`], { encoding: 'utf8' }).trim().split('\n').pop()!;
    const job = {
        query: 'Which planet is known as the Red Planet?',
        docs: {
            venus: "Venus is often called Earth's twin because of its similar size and proximity.",
            mars: 'Mars, known for its reddish appearance, is often referred to as the Red Planet.',
            jupiter: 'Jupiter, the largest planet in our solar system, has a prominent red spot.'
        }
    };

    it('scores the right answer highest', () => {
        const scores = JSON.parse(run(job, 60000));
        expect(Object.keys(scores).sort()).toEqual(['jupiter', 'mars', 'venus']);
        expect(scores.mars).toBeGreaterThan(Math.max(scores.venus, scores.jupiter));
    }, 60000);

    it('gives up when its time is used', () => {
        expect(run(job, -1)).toContain('took over');
    }, 60000);
});
