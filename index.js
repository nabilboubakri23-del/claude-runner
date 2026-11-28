// Claude Code Runner: keeps a Render free web service alive and runs Claude Code
// jobs against the NEO-BOT repo, then commits and pushes the result.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const PORT = process.env.PORT || 3000;
const SECRET = process.env.RUNNER_SECRET || '';
const REPO = process.env.TARGET_REPO || 'nabilboubakri23-del/NEO-BOT';
const BRANCH = process.env.TARGET_BRANCH || 'main';
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
const WORK = path.join(__dirname, 'work');
const REPO_DIR = path.join(WORK, 'NEO-BOT');
const LOG = path.join(WORK, 'run.log');
const CLAUDE = path.join(__dirname, 'node_modules', '.bin', 'claude');

fs.mkdirSync(WORK, { recursive: true });
let job = null; // { id, prompt, startedAt, status, finishedAt }
const history = [];

function log(line) {
  const s = `[${new Date().toISOString()}] ${line}\n`;
  fs.appendFileSync(LOG, s);
  process.stdout.write(s);
}

function git(args, cwd = REPO_DIR) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function remoteUrl() {
  return `https://x-access-token:${process.env.GITHUB_TOKEN}@github.com/${REPO}.git`;
}

function syncRepo() {
  if (!fs.existsSync(path.join(REPO_DIR, '.git'))) {
    execFileSync('git', ['clone', '--branch', BRANCH, remoteUrl(), REPO_DIR], { stdio: 'ignore' });
  }
  git(['remote', 'set-url', 'origin', remoteUrl()]);
  git(['config', 'user.name', process.env.GIT_NAME || 'nabilboubakri23-del']);
  git(['config', 'user.email', process.env.GIT_EMAIL || '228884956+nabilboubakri23-del@users.noreply.github.com']);
  git(['fetch', 'origin', BRANCH]);
  git(['checkout', BRANCH]);
  git(['reset', '--hard', `origin/${BRANCH}`]);
  git(['clean', '-fd']);
}

function runJob(prompt, commitMsg) {
  const id = Date.now().toString(36);
  job = { id, prompt, startedAt: new Date().toISOString(), status: 'running' };
  log(`JOB ${id} START: ${prompt}`);
  try { syncRepo(); } catch (e) {
    log(`JOB ${id} repo sync failed: ${e.message}`);
    return finish('failed');
  }
  const full = `${prompt}\n\nWork inside this repository only. Follow the existing architecture and conventions. Do not run git commit or git push yourself; the runner commits and pushes when you finish. Never write secrets into files.`;
  const child = spawn(CLAUDE, ['--model', MODEL, '-p', full, '--dangerously-skip-permissions'], {
    cwd: REPO_DIR, env: process.env,
  });
  const out = fs.createWriteStream(LOG, { flags: 'a' });
  child.stdout.pipe(out); child.stderr.pipe(out);
  child.on('error', (e) => { log(`JOB ${id} spawn error: ${e.message}`); finish('failed'); });
  child.on('close', (code) => {
    log(`JOB ${id} claude exited with code ${code}`);
    if (code !== 0) return finish('failed');
    try {
      if (!git(['status', '--porcelain']).trim()) { log(`JOB ${id} no changes to commit`); return finish('no-changes'); }
      git(['add', '-A']);
      git(['commit', '-m', commitMsg || `claude: ${prompt.slice(0, 60)}`]);
      git(['push', 'origin', BRANCH]);
      log(`JOB ${id} pushed ${git(['rev-parse', '--short', 'HEAD']).trim()} to ${BRANCH}`);
      finish('pushed');
    } catch (e) { log(`JOB ${id} git failed: ${e.message}`); finish('failed'); }
  });
}

function finish(status) {
  job.status = status; job.finishedAt = new Date().toISOString();
  history.unshift({ ...job }); history.splice(20);
  log(`JOB ${job.id} END: ${status}`);
  job = null;
}

function authed(req, url) {
  if (!SECRET) return false;
  return req.headers['x-runner-secret'] === SECRET || url.searchParams.get('token') === SECRET;
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/' || url.pathname === '/health') return send(res, 200, 'Claude Code Runner is Ready', 'text/plain');
  if (!authed(req, url)) return send(res, 401, { error: 'unauthorized' });

  if (url.pathname === '/status') return send(res, 200, { running: job, history });
  if (url.pathname === '/log') {
    const n = parseInt(url.searchParams.get('lines') || '200', 10);
    const text = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').slice(-n).join('\n') : '';
    return send(res, 200, text, 'text/plain; charset=utf-8');
  }
  if (url.pathname === '/run' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 100000) req.destroy(); });
    req.on('end', () => {
      let data = {};
      try { data = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'invalid json' }); }
      if (!data.prompt) return send(res, 400, { error: 'prompt required' });
      if (job) return send(res, 409, { error: 'a job is already running', running: job });
      runJob(String(data.prompt), data.commit_message);
      send(res, 202, { started: job && job.id });
    });
    return;
  }
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => log(`Runner listening on ${PORT}`));

// Heartbeat every 10 minutes so the free instance never spins down; it never
// touches a running job.
const SELF = process.env.RENDER_EXTERNAL_URL;
if (SELF) {
  setInterval(() => {
    https.get(`${SELF}/health`, (r) => r.resume()).on('error', (e) => log(`heartbeat error: ${e.message}`));
  }, 10 * 60 * 1000);
}

// Prepare the repo at boot so the first job starts fast.
try { if (process.env.GITHUB_TOKEN) { syncRepo(); log('NEO-BOT repo ready'); } } catch (e) { log(`initial sync failed: ${e.message}`); }
