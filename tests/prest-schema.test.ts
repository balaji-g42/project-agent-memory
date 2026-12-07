import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import http from 'http';
import type { AddressInfo } from 'net';

let registryCalls = 0;
let failSearch = 0;
let inFlight = 0;
let maxInFlight = 0;
let upserts = 0;
let server: http.Server;
let Client: any;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.url?.startsWith('/_QUERIES/registry')) registryCalls++;
            if (req.url?.includes('/search_points') && failSearch > 0) {
                failSearch--;
                res.writeHead(404).end('query not found');
                return;
            }
            if (req.url?.includes('/upsert_point?')) {
                upserts++;
                maxInFlight = Math.max(maxInFlight, ++inFlight);
                setTimeout(() => {
                    inFlight--;
                    res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
                }, 30);
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    Object.assign(process.env, {
        PREST_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        PREST_JWT_KEY: 'test-key'
    });
    ({ PrestVectorClient: Client } = await import('../src/backends/prest.js'));
});

afterAll(() => {
    server.close();
});

const search = () => new Client().query('c', { query: [0.1, 0.2] });

describe('pREST query registration', () => {
    it('never registers queries from a client call', async () => {
        registryCalls = 0;
        await expect(search()).resolves.toEqual({ points: [] });
        expect(registryCalls).toBe(0);
    });

    it('surfaces a missing query instead of re-registering it', async () => {
        registryCalls = 0;
        failSearch = 1;
        await expect(search()).rejects.toThrow();
        expect(registryCalls).toBe(0);
    });

    it('registers the queries on migrate', async () => {
        registryCalls = 0;
        await new Client().migrate();
        expect(registryCalls).toBeGreaterThan(0);
    });
});

describe('pREST upsert', () => {
    it('writes every point with at most 8 requests in flight', async () => {
        const points = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, vector: [0.1, 0.2], payload: { n: i } }));
        await new Client().upsert('c', { wait: true, points });
        expect(upserts).toBe(20);
        expect(maxInFlight).toBe(8);
    });
});
