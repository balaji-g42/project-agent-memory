const { mkdirSync } = require('fs');
const { homedir } = require('os');
const path = require('path');

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]']);
for (const key of ['PREST_URL', 'PAM_AUTH_DATABASE_URL']) {
    const value = process.env[key];
    if (value && !LOCAL.has(new URL(value).hostname)) {
        throw new Error(`${key} points at ${new URL(value).hostname}. Tests only run against a local database: use tmp/run-local-tests.sh or unset ${key}.`);
    }
}

if (!process.env.ONNX_MODEL_CACHE_DIR) process.env.ONNX_MODEL_CACHE_DIR = path.join(homedir(), 'mcp', 'project-agent-memory', 'models');
if (!process.env.RERANK) process.env.RERANK = 'off';
const home = path.resolve('tmp', 'test-home');
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const key of ['PAM_SERVER_URL', 'PAM_TOKEN', 'PAM_EMAIL']) delete process.env[key];
