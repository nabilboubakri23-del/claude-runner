// Starts the bundled freellmapi router on localhost and exposes its unified key.
// The database lives on Render's ephemeral disk, so every boot starts clean and
// re-applies provider keys from environment variables.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', 'vendor', 'freellmapi');
const SERVER = path.join(ROOT, 'server');
const PORT = parseInt(process.env.FREELLM_PORT || '3901', 10);

// env var -> freellmapi platform id
const PROVIDER_ENV = {
  GEMINI_API_KEY: 'google',
  GROQ_API_KEY: 'groq',
  OPENROUTER_API_KEY: 'openrouter',
  CEREBRAS_API_KEY: 'cerebras',
  NVIDIA_API_KEY: 'nvidia',
  COHERE_API_KEY: 'cohere',
  MISTRAL_API_KEY: 'mistral',
};

const state = { available: false, port: PORT, unifiedKey: null, providers: [], error: null, child: null };

function buildConfig() {
  const keys = [];
  for (const [env, platform] of Object.entries(PROVIDER_ENV)) {
    const v = (process.env[env] || '').trim();
    if (v) keys.push({ platform, key: v, label: 'runner' });
  }
  state.providers = keys.map((k) => k.platform);
  return {
    admin: { email: 'admin@runner.local', password: crypto.randomBytes(18).toString('hex') },
    keys,
    // "smartest" ranks the strongest available model first, then falls to the next.
    routing: { strategy: process.env.FREELLM_STRATEGY || 'smartest' },
  };
}

function readUnifiedKey(dbPath) {
  const Database = require(require.resolve('better-sqlite3', { paths: [SERVER, ROOT] }));
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get();
    return row && row.value;
  } finally { db.close(); }
}

function start(log) {
  const entry = path.join(SERVER, 'dist', 'index.js');
  if (!fs.existsSync(entry)) { state.error = 'freellmapi not built'; log(`[freellm] ${state.error}`); return state; }
  const dataDir = path.join(process.env.HOME || '/tmp', 'work', 'freellmapi');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'freeapi.db');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    PORT: String(PORT),
    HOST: '127.0.0.1',
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    FREEAPI_DB_PATH: dbPath,
    FREEAPI_CONFIG_JSON: JSON.stringify(buildConfig()),
    NODE_OPTIONS: '--max-old-space-size=128',
    // Let the router walk further down the model list before giving up.
    FALLBACK_TIME_BUDGET_MS: process.env.FALLBACK_TIME_BUDGET_MS || '240000',
  };
  const child = spawn(process.execPath, [entry], { cwd: SERVER, env, stdio: ['ignore', 'pipe', 'pipe'] });
  state.child = child;
  const onLine = (d) => String(d).split('\n').filter(Boolean).forEach((l) => {
    if (/error|keyless|applied|running on/i.test(l)) log(`[freellm] ${l.slice(0, 200)}`);
  });
  child.stdout.on('data', onLine);
  child.stderr.on('data', onLine);
  child.on('exit', (code) => {
    state.available = false;
    log(`[freellm] exited with code ${code}; restarting in 30s`);
    setTimeout(() => start(log), 30000);
  });
  // Wait for the DB and key to exist.
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    try {
      const key = fs.existsSync(dbPath) && readUnifiedKey(dbPath);
      if (key) {
        state.unifiedKey = key;
        state.available = true;
        state.error = null;
        clearInterval(timer);
        log(`[freellm] ready on 127.0.0.1:${PORT} with providers: ${state.providers.join(', ') || 'keyless only'}`);
      }
    } catch (e) { state.error = e.message; }
    if (tries > 60) { clearInterval(timer); log(`[freellm] not ready: ${state.error}`); }
  }, 2000);
  return state;
}

module.exports = { start, state };
