import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import { chainHash, withChain } from '../src/identity.js';

const base = {
    type: 'decisionLog',
    content: 'use pgvector',
    metadata: { status: 'accepted', tags: ['db'] },
    timestamp: '2026-11-29T10:00:00.000Z',
    version: 1,
    written_by: 'proj',
    written_by_user: 'a@x.test',
    visibility: 'public'
};

describe('chainHash', () => {
    it('still verifies entries hashed before hash_v 2', () => {
        const old = { ...base, prev_hash: null };
        const hash = createHash('sha256').update(JSON.stringify([old.content, old.version, old.written_by_user, old.timestamp, null])).digest('hex');
        expect(chainHash({ ...old, hash })).toBe(hash);
    });

    it('stamps hash_v 2 and covers metadata, type, visibility and written_by', () => {
        const record = withChain(base);
        expect(record.hash_v).toBe(2);
        expect(chainHash(record)).toBe(record.hash);
        for (const tampered of [
            { ...record, metadata: { status: 'rejected', tags: ['db'] } },
            { ...record, type: 'progress' },
            { ...record, visibility: 'private' },
            { ...record, written_by: 'other' }
        ]) {
            expect(chainHash(tampered)).not.toBe(record.hash);
        }
    });

    it('ignores metadata key order, as jsonb reorders keys', () => {
        const record = withChain(base);
        expect(chainHash({ ...record, metadata: { tags: ['db'], status: 'accepted' } })).toBe(record.hash);
    });
});
