import { describe } from '@jest/globals';

export function describeWith(ready: unknown, setup: string) {
    if (ready) return describe;
    if (process.env.CI) throw new Error(`CI must run these tests, but its setup is missing: ${setup}`);
    return describe.skip;
}
