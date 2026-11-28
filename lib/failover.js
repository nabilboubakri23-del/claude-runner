// Local Anthropic-compatible gateway for Claude Code.
// Order: FreeModel (real Claude) first; when it is out of tokens, rate-limited
// or down, the same request goes to freellmapi, whose "smartest" router picks
// the best free model and moves down the list as each one runs out.
// FreeModel is retried automatically once its cooldown ends.
const http = require('http');
const https = require('https');
const { URL } = require('url');

const PRIMARY = new URL(process.env.ANTHROPIC_BASE_URL || 'https://freemodel.in');
const PRIMARY_KEY = process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '';

const status = {
  primaryCooldownUntil: 0,
  lastPrimaryError: null,
  lastRoute: null,
  counts: { primary: 0, fallback: 0, failed: 0 },
};

function cooldownFor(code, headers, bodyText) {
  if (code === 402 || /quota|insufficient|exhaust|credit|plan tokens|used up/i.test(bodyText || '')) return 6 * 3600e3;
  if (code === 429) {
    const ra = parseInt(headers['retry-after'] || '', 10);
    return (Number.isFinite(ra) ? ra : 60) * 1000;
  }
  if (code === 401 || code === 403) return 30 * 60e3;
  return 2 * 60e3; // 5xx / network
}

function shouldFailover(code) {
  return code === 401 || code === 402 || code === 403 || code === 404 || code === 408 || code === 429 || code >= 500;
}

function forward(target, key, req, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const lib = target.protocol === 'https:' ? https : http;
    const headers = { ...req.headers };
    delete headers.host; delete headers['content-length']; delete headers.authorization; delete headers['x-api-key'];
    headers['x-api-key'] = key;
    headers.authorization = `Bearer ${key}`;
    if (body.length) headers['content-length'] = Buffer.byteLength(body);
    Object.assign(headers, extraHeaders);
    const out = lib.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
      timeout: 15 * 60e3,
    }, resolve);
    out.on('timeout', () => out.destroy(new Error('upstream timeout')));
    out.on('error', reject);
    if (body.length) out.write(body);
    out.end();
  });
}

function readAll(stream) {
  return new Promise((resolve) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', () => resolve(Buffer.concat(chunks)));
  });
}

function pipeBack(upstream, res) {
  const headers = { ...upstream.headers };
  delete headers['content-length'];
  res.writeHead(upstream.statusCode, headers);
  upstream.pipe(res);
}

function createGateway({ getFallback, log, port }) {
  const server = http.createServer(async (req, res) => {
    const body = await readAll(req);
    const fb = getFallback();
    const forced = req.headers['x-runner-route'] === 'fallback';
    delete req.headers['x-runner-route'];
    const primaryReady = !forced && Date.now() >= status.primaryCooldownUntil && PRIMARY_KEY;

    if (primaryReady) {
      try {
        const up = await forward(PRIMARY, PRIMARY_KEY, req, body);
        // Claude Code 2.x also calls side endpoints (e.g. count_tokens) FreeModel lacks;
        // a 404 there is not a FreeModel outage, so answer it without failing over.
        const sideCall = req.url.split('?')[0] !== '/v1/messages';
        if (!shouldFailover(up.statusCode) || (sideCall && up.statusCode === 404) || !(fb && fb.available)) {
          status.counts.primary += 1; status.lastRoute = 'freemodel';
          return pipeBack(up, res);
        }
        const text = (await readAll(up)).toString('utf8').slice(0, 500);
        const ms = cooldownFor(up.statusCode, up.headers, text);
        status.primaryCooldownUntil = Date.now() + ms;
        status.lastPrimaryError = `${up.statusCode} ${req.url.split('?')[0]} ${text.replace(/\s+/g, ' ').slice(0, 160)}`;
        log(`[gateway] FreeModel ${up.statusCode}; switching to freellmapi for ${Math.round(ms / 60000)} min`);
      } catch (e) {
        if (!(fb && fb.available)) { status.counts.failed += 1; res.writeHead(502); return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } })); }
        status.primaryCooldownUntil = Date.now() + 2 * 60e3;
        status.lastPrimaryError = e.message;
        log(`[gateway] FreeModel unreachable (${e.message}); switching to freellmapi`);
      }
    }

    if (!(fb && fb.available)) {
      status.counts.failed += 1;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'FreeModel cooling down and freellmapi not ready' } }));
    }
    try {
      const target = new URL(`http://127.0.0.1:${fb.port}`);
      const up = await forward(target, fb.unifiedKey, req, body);
      status.counts.fallback += 1; status.lastRoute = 'freellmapi';
      return pipeBack(up, res);
    } catch (e) {
      status.counts.failed += 1;
      res.writeHead(502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: e.message } }));
    }
  });
  server.listen(port, '127.0.0.1', () => log(`[gateway] listening on 127.0.0.1:${port}`));
  return server;
}

function gatewayStatus() {
  return {
    active: Date.now() < status.primaryCooldownUntil ? 'freellmapi' : 'freemodel',
    freemodel_retry_at: status.primaryCooldownUntil > Date.now() ? new Date(status.primaryCooldownUntil).toISOString() : null,
    last_freemodel_error: status.lastPrimaryError,
    last_route: status.lastRoute,
    requests: status.counts,
  };
}

function forcePrimaryRetry() { status.primaryCooldownUntil = 0; }

module.exports = { createGateway, gatewayStatus, forcePrimaryRetry };
