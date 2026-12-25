import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { EMBED_MODEL, fetchReleaseModel } from '../src/embeddings/modelFiles.js';

const body = 'model bytes';
const file = { path: 'onnx/model.onnx', asset: 'model.onnx', size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
const model = { ...EMBED_MODEL, files: [file] };
const realFetch = globalThis.fetch;

describe('model download from the GitHub release', () => {
    let dir: string;
    let folder: string;
    let urls: string[];
    const serve = (text: string, status = 200) => {
        globalThis.fetch = (async (url: any) => { urls.push(String(url)); return new Response(text, { status }); }) as typeof fetch;
    };

    beforeEach(() => {
        mkdirSync('tmp', { recursive: true });
        dir = mkdtempSync(path.resolve('tmp', 'model-'));
        folder = path.join(dir, EMBED_MODEL.id, 'onnx');
        urls = [];
    });
    afterEach(() => {
        globalThis.fetch = realFetch;
        rmSync(dir, { recursive: true, force: true });
    });

    it('replaces a half-downloaded file, then keeps the complete one', async () => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(path.join(folder, 'model.onnx'), 'model');
        serve(body);
        await fetchReleaseModel(model, dir);
        await fetchReleaseModel(model, dir);
        expect(readFileSync(path.join(folder, 'model.onnx'), 'utf8')).toBe(body);
        expect(readdirSync(folder)).toEqual(['model.onnx']);
        expect(urls).toHaveLength(1);
        expect(urls[0]).toMatch(/releases\/download\/model-nomic-embed-text-v1\.5\/model\.onnx$/);
    });

    it('refuses a changed file and leaves nothing behind', async () => {
        serve('other bytes');
        await expect(fetchReleaseModel(model, dir)).rejects.toThrow('SHA-256');
        expect(readdirSync(folder)).toEqual([]);
    });

    it('reports a failed download', async () => {
        serve('', 404);
        await expect(fetchReleaseModel(model, dir)).rejects.toThrow('HTTP 404');
    });
});
