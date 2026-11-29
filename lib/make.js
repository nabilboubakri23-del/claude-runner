// "make" jobs: Claude builds something in an empty folder (not NEO-BOT) and the
// runner packages it for the client: text, a single file, a one-click HTML page,
// a zip, or a live GitHub Pages link.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const DELIVERIES = ['auto', 'text', 'file', 'html', 'zip', 'live'];
const MAX_ARTIFACT_BYTES = 60 * 1024 * 1024; // WhatsApp documents stay well under the limit
const PAGES_OWNER = 'nabilboubakri23-del';
const PAGES_REPO = process.env.PAGES_REPO || 'neo-sites';

const normalizeDelivery = (d) => (DELIVERIES.includes(String(d || '').toLowerCase()) ? String(d).toLowerCase() : 'auto');

const INSTRUCTIONS = {
  text: 'Deliver the answer as text in your final message. Do not create files unless they are truly needed.',
  file: 'Create the requested file(s) inside ./out. One file is preferred when that fits the request.',
  html: 'Deliver exactly ONE self-contained .html file inside ./out (for example ./out/index.html). Put all CSS and JavaScript inline; use inline SVG, emoji, data URIs or public https image URLs. It must open and work with a double tap in a phone browser, with no build step, server or extra app.',
  zip: 'Create a complete, well organised project inside ./out (include a short README.md explaining how to open or run it). It will be sent as a zip.',
  live: 'Build a static website inside ./out with index.html at its root. Use only relative paths for local files and no build step: it will be published as-is on GitHub Pages.',
  auto: 'Choose the best delivery yourself: "text" (short answer), "file" (one or more files), "html" (one self-contained page that opens with a tap), "zip" (a multi-file project) or "live" (a hosted website link; only when the request asks for a link, hosting or publishing). Put any files inside ./out.'
};

function inputSection(ctx = {}) {
  const lines = [];
  if (ctx.inputs && ctx.inputs.length) {
    lines.push(`The user attached these files in ./in: ${ctx.inputs.join(', ')}. They are the starting point: change them as the task asks instead of starting from scratch.`,
      'Put the finished files in ./out with the same names and formats unless the task asks for something else. A .zip: extract it (python3 -m zipfile -e or unzip), edit it, and put the whole project in ./out. An image is a reference to look at.');
  }
  if (ctx.site) {
    lines.push(`./in/site holds the current files of the live website "${ctx.site}". Edit them as the task asks and put the COMPLETE updated site (every file, index.html at its root) in ./out: it replaces the site at the same link.`);
  }
  return lines.length ? `\n--- Files from the user ---\n${lines.join('\n')}\n` : '';
}

function buildPrompt(task, delivery, ctx = {}) {
  const hasInputs = Boolean((ctx.inputs && ctx.inputs.length) || ctx.site);
  return `${task}
${inputSection(ctx)}
--- How to work ---
You are in an empty working folder that is NOT the NEO-BOT repository. Do not clone, edit or push any repository.
${INSTRUCTIONS[delivery]}${delivery === 'auto' && hasInputs ? ' For edited files, keep the type of what was sent: one edited file is "file", a page is "html", a project is "zip".' : ''}
Make the result complete and polished, not a stub. Use your installed skills when they fit: frontend-design, emil-design-eng and apple-design for websites and UI; docx, pdf, xlsx and pptx for Word, PDF, Excel and PowerPoint files. Never write secrets into files.
When finished, write ./DELIVERY.json (next to ./out, not inside it) like {"type":"${delivery === 'auto' ? 'html' : delivery}","slug":"short-kebab-name","title":"Short title"}${delivery === 'auto' ? ' with the type you chose' : ''}.
Your final message is shown to the user in WhatsApp: a short summary (a few lines) in the language the task was written in.`;
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

// Minimal zip writer (deflate) so no zip binary or npm package is needed.
function zipFiles(rootDir, files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const rel of files) {
    const data = fs.readFileSync(path.join(rootDir, rel));
    const name = Buffer.from(rel.split(path.sep).join('/'), 'utf8');
    const deflated = zlib.deflateRawSync(data);
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(useDeflate ? 8 : 0, 8); local.writeUInt32LE(0, 10);
    local.writeUInt32LE(crc >>> 0, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(useDeflate ? 8 : 0, 10); cen.writeUInt32LE(0, 12);
    cen.writeUInt32LE(crc >>> 0, 16); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + body.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cenBuf, end]);
}

const MIME = { '.html': 'text/html', '.htm': 'text/html', '.zip': 'application/zip', '.pdf': 'application/pdf', '.json': 'application/json',
  '.js': 'text/javascript', '.css': 'text/css', '.txt': 'text/plain', '.md': 'text/markdown', '.py': 'text/x-python', '.csv': 'text/csv',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
const mimeOf = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

const slugify = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

const MAX_INPUT_BYTES = 15 * 1024 * 1024;
const safeName = (n, i) => path.basename(String(n || '')).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 80) || `file-${i + 1}`;

/**
 * Fresh job folder (./out, and ./in for what the user sent).
 * inputs: [{ name, data (base64) }]; site: slug of a neo-sites website to edit.
 * Throws on bad input so /run can answer 400 before the job starts.
 */
function prepareJob(jobDir, { inputs, site } = {}, log = () => {}) {
  fs.rmSync(jobDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(jobDir, 'out'), { recursive: true });
  const inDir = path.join(jobDir, 'in');
  const names = [];
  let total = 0;
  for (const [i, f] of (Array.isArray(inputs) ? inputs : []).slice(0, 5).entries()) {
    const buf = Buffer.from(String(f && f.data || ''), 'base64');
    if (!buf.length) continue;
    total += buf.length;
    if (total > MAX_INPUT_BYTES) throw new Error(`attached files are over ${MAX_INPUT_BYTES / 1048576} MB`);
    let name = safeName(f.name, i);
    while (names.includes(name)) name = `${i + 1}-${name}`;
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, name), buf);
    names.push(name);
  }
  if (names.length) log(`[runner] inputs: ${names.join(', ')}`);
  let slug = null;
  if (site) {
    slug = slugify(site);
    if (!slug) throw new Error('bad site name');
    const src = path.join(jobDir, 'pages-src');
    const r = spawnSync('git', ['clone', '--depth', '1', `https://github.com/${PAGES_OWNER}/${PAGES_REPO}.git`, src], { encoding: 'utf8', timeout: 120000 });
    if (r.status !== 0) throw new Error('could not read the live sites repository');
    if (!fs.existsSync(path.join(src, slug))) { fs.rmSync(src, { recursive: true, force: true }); throw new Error(`site "${slug}" not found`); }
    fs.mkdirSync(inDir, { recursive: true });
    fs.cpSync(path.join(src, slug), path.join(inDir, 'site'), { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
    log(`[runner] editing live site ${slug}`);
  }
  return { inputs: names, site: slug };
}

function publishLive(outDir, files, slugHint, log, fixedSlug) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set on the runner');
  const repoDir = path.join(path.dirname(outDir), 'pages-repo');
  fs.rmSync(repoDir, { recursive: true, force: true });
  const remote = `https://x-access-token:${token}@github.com/${PAGES_OWNER}/${PAGES_REPO}.git`;
  const git = (args, cwd = repoDir) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 120000 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout || '').replace(token, '***').slice(0, 300)}`);
    return r.stdout;
  };
  git(['clone', '--depth', '1', remote, repoDir], path.dirname(outDir));
  let slug = fixedSlug || slugify(slugHint) || `site-${Date.now().toString(36)}`;
  if (fixedSlug) fs.rmSync(path.join(repoDir, slug), { recursive: true, force: true }); // an edit replaces the site at the same link
  else for (let i = 2; fs.existsSync(path.join(repoDir, slug)); i++) slug = `${slugify(slugHint) || 'site'}-${i}`;
  for (const rel of files) {
    const dest = path.join(repoDir, slug, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(outDir, rel), dest);
  }
  // Single non-index HTML file: serve it as the folder's index too.
  if (!files.includes('index.html')) {
    const html = files.find((f) => /\.html?$/i.test(f) && !f.includes(path.sep));
    if (html) fs.copyFileSync(path.join(outDir, html), path.join(repoDir, slug, 'index.html'));
  }
  if (!fs.existsSync(path.join(repoDir, '.nojekyll'))) fs.writeFileSync(path.join(repoDir, '.nojekyll'), '');
  git(['config', 'user.name', PAGES_OWNER]);
  git(['config', 'user.email', `228884956+${PAGES_OWNER}@users.noreply.github.com`]);
  git(['add', '-A']);
  if (git(['status', '--porcelain']).trim()) {
    git(['commit', '-m', `site: ${fixedSlug ? 'update ' : ''}${slug}`]);
    git(['push', 'origin', 'HEAD']);
  } else log('[runner] site unchanged, nothing to publish');
  const link = `https://${PAGES_OWNER}.github.io/${PAGES_REPO}/${slug}/`;
  log(`[runner] published ${link}`);
  return { link, slug };
}

/**
 * Packages ./out after the job. Returns { delivery, artifact?, link?, files }.
 * artifact = { path, name, size, mime } stored in artifactDir.
 */
function packageResult(jobDir, requested, artifactDir, log, ctx = {}) {
  const outDir = path.join(jobDir, 'out');
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(jobDir, 'DELIVERY.json'), 'utf8')); } catch {}
  const files = listFiles(outDir);
  let delivery = requested === 'auto' ? normalizeDelivery(meta.type) : requested;
  if (delivery === 'auto') delivery = files.length === 0 ? 'text' : files.length === 1 ? 'file' : 'zip';
  if (files.length === 0) return { delivery: 'text', files: [] };

  const title = meta.title || meta.slug || 'result';
  fs.rmSync(artifactDir, { recursive: true, force: true });
  fs.mkdirSync(artifactDir, { recursive: true });
  const result = { delivery, files: files.slice(0, 50), title };

  if (delivery === 'live') {
    Object.assign(result, publishLive(outDir, files, meta.slug || title, log, ctx.site || null));
    return result;
  }
  let name; let buffer;
  if ((delivery === 'html' || delivery === 'file') && files.length === 1) {
    name = path.basename(files[0]);
    buffer = fs.readFileSync(path.join(outDir, files[0]));
  } else if (delivery === 'html' && files.some((f) => /\.html?$/i.test(f))) {
    const html = files.find((f) => /index\.html?$/i.test(f)) || files.find((f) => /\.html?$/i.test(f));
    name = path.basename(html);
    buffer = fs.readFileSync(path.join(outDir, html));
  } else {
    result.delivery = 'zip';
    name = `${slugify(title) || 'result'}.zip`;
    buffer = zipFiles(outDir, files);
  }
  // A page named after its title reads better in WhatsApp than "index.html".
  if (result.delivery === 'html' && /^index\.html?$/i.test(name) && slugify(title)) name = `${slugify(title)}.html`;
  if (buffer.length > MAX_ARTIFACT_BYTES) throw new Error(`result is ${Math.round(buffer.length / 1048576)} MB, over the ${MAX_ARTIFACT_BYTES / 1048576} MB limit`);
  const dest = path.join(artifactDir, name);
  fs.writeFileSync(dest, buffer);
  result.artifact = { path: dest, name, size: buffer.length, mime: mimeOf(name) };
  log(`[runner] artifact ${name} (${buffer.length} bytes)`);
  return result;
}

module.exports = { DELIVERIES, normalizeDelivery, buildPrompt, prepareJob, packageResult, zipFiles, listFiles };
