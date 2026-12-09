import { describe, it, expect } from '@jest/globals';
import { route } from '../src/router.js';

const now = new Date('2026-12-10T15:30:00.000Z');

describe('query router', () => {
    it.each([
        ['what did we change today', '2026-12-10T00:00:00.000Z', undefined],
        ['what broke yesterday', '2026-12-09T00:00:00.000Z', '2026-12-10T00:00:00.000Z'],
        ['decisions from the last 3 days', '2026-12-07T00:00:00.000Z', undefined],
        ['what shipped last week', '2026-11-30T00:00:00.000Z', '2026-12-07T00:00:00.000Z'],
        ['work this week', '2026-12-07T00:00:00.000Z', undefined],
        ['bugs last month', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z'],
        ['what did we decide in March', '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'],
        ['plans during december 2025', '2025-12-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
        ['changes since 2026-11-28', '2026-11-28T00:00:00.000Z', undefined],
        ['what ran on 2026-12-01', '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z'],
        ['releases in 2025', '2025-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z']
    ])('%s', (query, from, to) => {
        const r = route(query, now);
        expect(r.from).toBe(from);
        expect(r.to).toBe(to);
    });

    it('finds no window in plain queries and modal verbs', () => {
        expect(route('may we march the deploy forward', now).from).toBeUndefined();
        expect(route('how does recall pick memories', now).from).toBeUndefined();
    });

    it('reads intent', () => {
        expect(route('how many times did the build fail', now).intent).toBe('count');
        expect(route('which came first, the guard or the trigger', now).intent).toBe('ordering');
        expect(route('how has the auth flow changed over time', now).intent).toBe('history');
        expect(route('what is the current backend', now).intent).toBe('current');
    });

    it('lists named entities', () => {
        expect(route('where is authMiddleware used in src/auth/index.ts with foo_bar on PostgreSQL-17', now).entities)
            .toEqual(expect.arrayContaining(['authMiddleware', 'src/auth/index.ts', 'foo_bar', 'PostgreSQL-17']));
        expect(route('what about "hive hardening"', now).entities).toContain('hive hardening');
    });
});
