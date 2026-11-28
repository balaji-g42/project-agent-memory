import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pam-setup-home-'));
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const settingsFile = path.join(home, '.claude', 'settings.json');
const hookDest = path.join(home, '.claude', 'hooks', 'pam-inject.cjs').replace(/\\/g, '/');
const hooksJson = JSON.parse(fs.readFileSync(path.resolve('hooks', 'hooks.json'), 'utf8')).hooks as Record<string, any[]>;

let setup: typeof import('../src/setup.js');
let init: typeof import('../src/init.js');

const readSettings = () => JSON.parse(fs.readFileSync(settingsFile, 'utf8'));

beforeAll(async () => {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    setup = await import('../src/setup.js');
    init = await import('../src/init.js');
});

afterAll(() => {
    jest.restoreAllMocks();
    for (const [key, value] of Object.entries(realHome)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
});

describe('parseArgs', () => {
    it('accepts --modify as a boolean flag', () => {
        expect(setup.parseArgs(['--modify'])).toEqual({ modify: true });
    });

    it('accepts --prest-url with a value', () => {
        expect(setup.parseArgs(['--prest-url', 'https://p.example', '--yes'])).toEqual({ 'prest-url': 'https://p.example', yes: true });
    });

    it('rejects --prest-url without a value', () => {
        expect(() => setup.parseArgs(['--prest-url'])).toThrow('Unknown or incomplete option');
    });

    it('rejects removed and unknown options', () => {
        expect(() => setup.parseArgs(['--mode', 'mcp'])).toThrow('Unknown or incomplete option');
        expect(() => setup.parseArgs(['--nope'])).toThrow('Unknown or incomplete option');
    });
});

describe('pick', () => {
    const options = ['local', 'cloud'];

    it('accepts a menu number', () => {
        expect(setup.pick('2', options)).toBe('cloud');
    });

    it('rejects names, out-of-range and non-integer numbers', () => {
        expect(setup.pick('cloud', options)).toBeUndefined();
        expect(setup.pick('0', options)).toBeUndefined();
        expect(setup.pick('3', options)).toBeUndefined();
        expect(setup.pick('1.5', options)).toBeUndefined();
    });
});

describe('mergeSettings', () => {
    it('removes old pam hook groups and the copied hook, keeps foreign hooks, adds the plugin permission', () => {
        const groups = Object.fromEntries(Object.entries(hooksJson).map(([event, list]) => [event,
            list.map((g: any) => ({ ...g, hooks: [{ type: 'command', command: `node "${hookDest}"` }] }))]));
        groups.PostToolUse.push({ matcher: 'Foo', hooks: [{ type: 'command', command: 'node other.js' }] });
        fs.mkdirSync(path.dirname(hookDest), { recursive: true });
        fs.writeFileSync(hookDest, '');
        fs.writeFileSync(settingsFile, JSON.stringify({ hooks: groups }));

        setup.mergeSettings();

        const settings = readSettings();
        expect(settings.hooks).toEqual({ PostToolUse: [{ matcher: 'Foo', hooks: [{ type: 'command', command: 'node other.js' }] }] });
        expect(settings.permissions.allow).toEqual(['mcp__plugin_pam_mem__*']);
        expect(fs.existsSync(hookDest)).toBe(false);
    });

    it('is idempotent on a second run', () => {
        const before = readSettings();
        setup.mergeSettings();
        expect(readSettings()).toEqual(before);
    });
});

describe('qdrantPort', () => {
    it.each([
        ['http://qdrant.lan', 80],
        ['https://abc.cloud.qdrant.io', 443],
        ['http://localhost:6333', 6333],
        ['https://host.example:6333', 6333]
    ])('%s -> %i', (url, port) => {
        expect(init.qdrantPort(url as string)).toBe(port);
    });
});
