// Claude Code Runner v2 — runs Claude Code jobs against NEO-BOT on Render free.
// Smart keep-alive (pings only while a job runs), execution lock, /status, /logs.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.RUNNER_SECRET || '';
const APP_URL = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const GITHUB_USER = 'nabilboubakri23-del';
const REPO_NAME = 'NEO-BOT';
const BRANCH = 'main';
const LOG = path.join(__dirname, 'run.log');
// Work outside this repo's git tree so Claude Code treats NEO-BOT as the project root.
const WORK_DIR = path.join(process.env.HOME || '/tmp', 'work');
fs.mkdirSync(WORK_DIR, { recursive: true });
const BIN = path.join(__dirname, 'node_modules', '.bin');

// FreeModel keys are case-sensitive and start with lowercase "fm_"; phone keyboards
// often capitalise the first letter, so normalise before anything uses them.
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
  if (process.env[k]) {
    // keep only the last key if a value was pasted twice
    const parts = process.env[k].trim().split(/(?=[Ff]m_)/).filter(Boolean);
    process.env[k] = parts[parts.length - 1].trim().replace(/^Fm_/, 'fm_');
  }
}

const freellm = require('./lib/freellm');
const make = require('./lib/make');
const MAKE_DIR = path.join(WORK_DIR, 'make');
const ARTIFACT_DIR = path.join(WORK_DIR, 'artifact');
let lastArtifact = null; // { path, name, size, mime } of the last make job
const { createGateway, gatewayStatus, forcePrimaryRetry } = require('./lib/failover');
const GATEWAY_PORT = parseInt(process.env.GATEWAY_PORT || '8787', 10);
// Token Claude Code uses towards the local gateway; real keys stay in the gateway.
const LOCAL_TOKEN = require('crypto').randomBytes(16).toString('hex');

let isRunning = false;
let currentTask = null;
let startTime = null;
let lastResult = null;
let currentChild = null;
const MAX_MINUTES = parseInt(process.env.MAX_JOB_MINUTES || '60', 10);

function appendLog(text) {
  fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${text}\n`);
}

// Smart keep-alive: every 10 minutes, only while Claude Code is working.
setInterval(() => {
  if (!isRunning || !APP_URL) return;
  https.get(`${APP_URL}/ping`, (res) => res.resume()).on('error', () => {});
}, 10 * 60 * 1000);

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function authorized(req, url, bodySecret) {
  if (!SECRET) return false;
  return bodySecret === SECRET
    || req.headers['x-runner-secret'] === SECRET
    || url.searchParams.get('secret') === SECRET;
}

// Final answer and pushed commit of the last job, read from its log (for /status clients such as NEO-BOT).
function summarizeLog() {
  const text = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
  let result = null;
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"type":"result"')) continue;
    try { const r = JSON.parse(line.slice(line.indexOf('{'))); result = String(r.result ?? '').slice(0, 3000); break; } catch {}
  }
  const before = text.match(/\[runner\] head-before (\w+)/)?.[1];
  const after = text.match(/\[runner\] head-after (\w+)/)?.[1];
  return { result, commit: after && after !== before ? after : null };
}

function startJob(prompt, model, provider, mode = 'repo', delivery = 'auto', prepared = {}) {
  isRunning = true;
  currentTask = prompt;
  startTime = Date.now();
  fs.writeFileSync(LOG, '');
  appendLog(`Task started: ${prompt}`);
  if (prepared.inputs && prepared.inputs.length) appendLog(`[runner] inputs: ${prepared.inputs.join(', ')}`);
  if (prepared.site) appendLog(`[runner] editing live site ${prepared.site}`);

  const selectedModel = model || process.env.CLAUDE_MODEL || 'claude-haiku-5.5';
  const isMake = mode === 'make';
  const repoPrompt = `${prompt}\n\nWork only inside this repository and follow its existing architecture. Use the ponytail skill (smallest complete change) and your other installed skills when they fit. Never write secrets into files. When finished, verify the code (at least \`node --check\` on changed files), then run: git add -A && git commit -m "feat: update via claude" && git push origin ${BRANCH}`;

  const fullPrompt = isMake ? make.buildPrompt(prompt, delivery, prepared) : repoPrompt;
  // Skills vendored by scripts/fetch-skills.sh: repo jobs and make jobs get different sets.
  const skillsSrc = path.join(__dirname, 'skills', isMake ? 'make' : 'repo');
  const claudeCmd = `mkdir -p "$CLAUDE_HOME/.claude" && rm -rf "$CLAUDE_HOME/.claude/skills"
    if [ -d "${skillsSrc}" ]; then cp -r "${skillsSrc}" "$CLAUDE_HOME/.claude/skills" && echo "[runner] skills: $(ls "$CLAUDE_HOME/.claude/skills" | tr '\\n' ' ')"; fi
    HOME="$CLAUDE_HOME" CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1 PWD="$(pwd)" NODE_OPTIONS="--max-old-space-size=300" claude --model "$MODEL_NAME" -p "$USER_PROMPT" --dangerously-skip-permissions --output-format stream-json --verbose`;
  // make: empty folder, no repository, nothing pushed by Claude.
  const makeScript = `
    cd "${MAKE_DIR}"  # prepared by make.prepareJob (./out, ./in)
    echo "[runner] make (${delivery}) with claude $(claude --version 2>&1) in $(pwd)"
    ${claudeCmd}
  `;
  const script = isMake ? makeScript : `
    set -e
    git config --global user.name "${GITHUB_USER}"
    git config --global user.email "228884956+${GITHUB_USER}@users.noreply.github.com"
    if [ ! -d "${REPO_NAME}/.git" ]; then
      git clone "https://x-access-token:$GITHUB_TOKEN@github.com/${GITHUB_USER}/${REPO_NAME}.git"
    fi
    cd ${REPO_NAME}
    git remote set-url origin "https://x-access-token:$GITHUB_TOKEN@github.com/${GITHUB_USER}/${REPO_NAME}.git"
    git fetch origin ${BRANCH}
    git checkout ${BRANCH}
    git config user.name "${GITHUB_USER}"
    git config user.email "228884956+${GITHUB_USER}@users.noreply.github.com"
    git reset --hard origin/${BRANCH}
    git clean -fd
    set +e
    echo "[runner] claude $(claude --version 2>&1) in $(pwd)"
    echo "[runner] head-before $(git rev-parse --short HEAD)"
    ${claudeCmd}
    CODE=$?
    # Safety net: push anything Claude left uncommitted or unpushed.
    if [ -n "$(git status --porcelain)" ]; then
      git add -A && git commit -m "feat: update via claude"
    fi
    if [ -n "$(git log origin/${BRANCH}..HEAD --oneline)" ]; then
      git push origin ${BRANCH} && echo "PUSHED $(git rev-parse --short HEAD)"
    else
      echo "NO CHANGES TO PUSH"
    fi
    git fetch -q origin ${BRANCH} && echo "[runner] head-after $(git rev-parse --short origin/${BRANCH})"
    exit $CODE
  `;

  const jobEnv = {
      ...process.env,
      PATH: `${BIN}:${process.env.PATH}`,
      USER_PROMPT: fullPrompt,
      MODEL_NAME: selectedModel,
      // Claude Code's background model must also be one the provider allows.
      ANTHROPIC_MODEL: selectedModel,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${GATEWAY_PORT}`,
      ANTHROPIC_AUTH_TOKEN: LOCAL_TOKEN,
      CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      // provider "fallback" skips FreeModel for this job (testing / saving tokens).
      ...(provider === 'fallback' ? { ANTHROPIC_CUSTOM_HEADERS: 'x-runner-route: fallback' } : {}),
      ANTHROPIC_SMALL_FAST_MODEL: process.env.ANTHROPIC_SMALL_FAST_MODEL || 'claude-haiku-5.5',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL || 'claude-haiku-5.5',
      // Claude Code 2.x defaults sub-agents to Opus/Sonnet; keep them on the job model.
      ANTHROPIC_DEFAULT_OPUS_MODEL: selectedModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: selectedModel,
      CLAUDE_CODE_SUBAGENT_MODEL: selectedModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
      // Clean home: Render's own ~/.bashrc changes into the runner folder, which
      // would make Claude Code's Bash tool start outside NEO-BOT.
      CLAUDE_HOME: path.join(WORK_DIR, 'claude-home'),
      DISABLE_TELEMETRY: '1',
    };
  delete jobEnv.ANTHROPIC_API_KEY; // conflicts with ANTHROPIC_AUTH_TOKEN in Claude Code
  if (isMake) delete jobEnv.GITHUB_TOKEN; // Claude never touches GitHub in make jobs; the runner publishes
  if (isMake) lastArtifact = null;
  const child = spawn('bash', ['-c', script], {
    cwd: WORK_DIR,
    stdio: ['ignore', 'pipe', 'pipe'], // claude -p waits on an open stdin otherwise
    detached: true,
    env: jobEnv,
  });
  currentChild = child;
  const killer = setTimeout(() => { appendLog(`Time limit ${MAX_MINUTES} min reached, stopping.`); try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, MAX_MINUTES * 60000);
  child.stdout.on('data', (d) => fs.appendFileSync(LOG, d));
  child.stderr.on('data', (d) => fs.appendFileSync(LOG, d));
  child.on('close', (code) => {
    clearTimeout(killer);
    currentChild = null;
    appendLog(`Process exited with code ${code}`);
    const summary = summarizeLog();
    let made = null;
    if (isMake) {
      try {
        made = make.packageResult(MAKE_DIR, delivery, ARTIFACT_DIR, appendLog, prepared);
        lastArtifact = made.artifact || null;
      } catch (e) {
        appendLog(`[runner] packaging failed: ${e.message}`);
        made = { delivery, error: e.message };
      }
    }
    lastResult = { task: currentTask, mode, exit_code: code, finished_at: new Date().toISOString(),
      duration_s: Math.round((Date.now() - startTime) / 1000), ...summary,
      ...(isMake ? { commit: null, inputs: prepared.inputs || [], site: prepared.site || null, delivery: made.delivery, link: made.link || null, files: made.files || [], error: made.error || null,
        artifact: made.artifact ? { name: made.artifact.name, size: made.artifact.size, mime: made.artifact.mime } : null } : {}) };
    isRunning = false;
    currentTask = null;
    startTime = null;
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/ping' || url.pathname === '/health')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('pong');
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    return json(res, 200, {
      busy: isRunning,
      task: currentTask,
      running_minutes: isRunning ? Math.round((Date.now() - startTime) / 60000) : 0,
      ai: { ...gatewayStatus(), freellmapi_ready: freellm.state.available, freellmapi_providers: freellm.state.providers },
      node: process.version,
      last_result: lastResult,
    });
  }

  if (req.method === 'GET' && (url.pathname === '/logs' || url.pathname === '/log')) {
    if (!authorized(req, url)) { res.writeHead(401); return res.end('Unauthorized'); }
    const logs = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : 'No logs yet.';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(logs.slice(-6000));
  }


  // File produced by the last make job (single file, html page or zip).
  if (req.method === 'GET' && url.pathname === '/artifact') {
    if (!authorized(req, url)) { res.writeHead(401); return res.end('Unauthorized'); }
    if (!lastArtifact || !fs.existsSync(lastArtifact.path)) return json(res, 404, { error: 'No file from the last job' });
    res.writeHead(200, { 'Content-Type': lastArtifact.mime, 'Content-Length': lastArtifact.size,
      'X-Filename': encodeURIComponent(lastArtifact.name), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(lastArtifact.name)}` });
    return fs.createReadStream(lastArtifact.path).pipe(res);
  }

  // Health check for the fallback chain: one tiny request straight to freellmapi.
  if (req.method === 'GET' && url.pathname === '/fallback-test') {
    if (!authorized(req, url)) { res.writeHead(401); return res.end('Unauthorized'); }
    const st = freellm.state;
    if (!st.available) return json(res, 503, { ready: false, error: st.error });
    const payload = JSON.stringify({ model: url.searchParams.get('model') || 'claude-sonnet-4-5', max_tokens: 60,
      messages: [{ role: 'user', content: 'Reply with one short sentence naming the model you are.' }] });
    const t0 = Date.now();
    const r = http.request({ host: '127.0.0.1', port: st.port, path: '/v1/messages', method: 'POST', timeout: 90000,
      headers: { 'content-type': 'application/json', 'x-api-key': st.unifiedKey, 'anthropic-version': '2023-06-01', 'content-length': Buffer.byteLength(payload) } }, (up) => {
      let b = ''; up.on('data', (c) => { b += c; }); up.on('end', () => {
        let out; try { out = JSON.parse(b); } catch { out = b.slice(0, 500); }
        json(res, 200, { status: up.statusCode, ms: Date.now() - t0, routed_by: up.headers['x-routed-via'] || up.headers['x-freeapi-provider'] || null, providers: st.providers, response: out });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (e) => json(res, 502, { error: e.message }));
    return r.end(payload);
  }

  if (req.method === 'POST' && url.pathname === '/retry-primary') {
    if (!authorized(req, url, req.headers['x-runner-secret'])) return json(res, 401, { error: 'Wrong secret' });
    forcePrimaryRetry();
    return json(res, 200, { status: 'FreeModel will be tried on the next request' });
  }

  if (req.method === 'POST' && url.pathname === '/cancel') {
    if (!authorized(req, url, req.headers['x-runner-secret'])) return json(res, 401, { error: 'Wrong secret' });
    if (!currentChild) return json(res, 200, { status: 'Nothing running' });
    try { process.kill(-currentChild.pid, 'SIGTERM'); } catch {}
    appendLog('Cancelled by user.');
    return json(res, 200, { status: 'Cancel signal sent' });
  }

  if (req.method === 'POST' && url.pathname === '/run') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 25 * 1024 * 1024) req.destroy(); }); // make jobs may carry files (base64)
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body || '{}'); } catch { return json(res, 400, { error: 'Invalid JSON' }); }
      if (!authorized(req, url, data.secret)) return json(res, 401, { error: 'Wrong secret' });
      if (!data.prompt || String(data.prompt).trim().length < 3) return json(res, 400, { error: 'Prompt required' });
      if (isRunning) return json(res, 409, { error: 'Claude Code is busy with another task; wait until it finishes.', currentTask });
      const mode = data.mode === 'make' ? 'make' : 'repo';
      let delivery = make.normalizeDelivery(data.delivery);
      let prepared = {};
      if (mode === 'make') {
        try { prepared = make.prepareJob(MAKE_DIR, { inputs: data.inputs, site: data.site }, appendLog); }
        catch (e) { return json(res, 400, { error: e.message }); }
        if (prepared.site) delivery = 'live'; // editing a live site publishes it again at the same link
      }
      startJob(String(data.prompt), data.model, data.provider, mode, delivery, prepared);
      return json(res, 200, { status: 'Started safely in background', mode, ...(mode === 'make' ? { delivery, inputs: prepared.inputs, site: prepared.site } : {}), model: data.model || process.env.CLAUDE_MODEL || 'claude-haiku-5.5' });
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Claude Code Runner v2 is Active');
}).listen(PORT, () => console.log(`Runner listening on port ${PORT}`));

// AI providers: freellmapi fallback router + local failover gateway.
const sysLog = (l) => { try { appendLog(l); } catch {} console.log(l); };
freellm.start(sysLog);
createGateway({ getFallback: () => freellm.state, log: sysLog, port: GATEWAY_PORT });
