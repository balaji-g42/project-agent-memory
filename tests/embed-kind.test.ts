import { describe, it, expect, afterEach } from '@jest/globals';
import config from '../src/config.js';
import { withTask } from '../src/embeddings.js';
import { cacheKeys } from '../src/cache.js';

const model = config.EMBEDDING_MODEL;

describe('nomic task prefix', () => {
    afterEach(() => { (config as any).EMBEDDING_MODEL = model; });

    it('prefixes queries and documents for a nomic model', () => {
        (config as any).EMBEDDING_MODEL = 'nomic-ai/nomic-embed-text-v1.5';
        expect(withTask(['where is auth'], 'query')).toEqual(['search_query: where is auth']);
        expect(withTask(['chunk one', 'chunk two'], 'document')).toEqual(['search_document: chunk one', 'search_document: chunk two']);
    });

    it('gives one text a separate cache entry per kind', () => {
        (config as any).EMBEDDING_MODEL = 'nomic-embed-text';
        const [q] = withTask(['same text'], 'query');
        const [d] = withTask(['same text'], 'document');
        expect(cacheKeys.embedding(q)).not.toBe(cacheKeys.embedding(d));
    });

    it('leaves text unchanged for other models', () => {
        (config as any).EMBEDDING_MODEL = 'text-embedding-3-small';
        expect(withTask(['where is auth'], 'query')).toEqual(['where is auth']);
    });
});
