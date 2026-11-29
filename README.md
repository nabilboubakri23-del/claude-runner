# claude-runner
Runs Claude Code jobs on Render against nabilboubakri23-del/NEO-BOT and pushes the result.

## AI providers (automatic failover)
Claude Code talks to a local gateway (127.0.0.1:8787):
1. **FreeModel** (real Claude, `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`) is always tried first.
2. When FreeModel answers 402 / quota / 429 / 401 / 403 / 5xx, the same request goes to a bundled
   **freellmapi** router (built on `npm install`), routing strategy `smartest`: best free model first,
   then the next one as each runs out. FreeModel is retried after its cooldown (6 h for quota, Retry-After for 429).

Optional free provider keys for freellmapi (env): GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY,
CEREBRAS_API_KEY, NVIDIA_API_KEY, COHERE_API_KEY, MISTRAL_API_KEY. Keyless providers work without any.

## Env
ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN (or ANTHROPIC_API_KEY), GITHUB_TOKEN, RUNNER_SECRET, CLAUDE_MODEL.

## API
- `GET /ping` – public ping
- `POST /run` body `{"secret":"...","prompt":"...","model":"optional","provider":"fallback (optional, skip FreeModel)"}`
- `GET /fallback-test?secret=...` – one tiny request through freellmapi
- `GET /status` – busy flag, current task, last result, active AI provider
- `GET /logs?secret=...` – last 6000 chars of the run log
- `POST /cancel`, `POST /retry-primary` (header `x-runner-secret`)
Smart keep-alive pings /ping every 10 minutes only while a job runs.

## Make jobs (v2.3)
`POST /run` with `"mode":"make"` and `"delivery":"auto|text|file|html|zip|live"` runs Claude in an empty folder (no NEO-BOT clone, no GITHUB_TOKEN for Claude).
The runner packages `./out`: one file or a one-tap HTML page as-is, several files as a zip (`GET /artifact`), or `live` publishes to `nabilboubakri23-del/neo-sites/<slug>/` on GitHub Pages and returns the link in `/status` → `last_result.link`.

## Skills (v2.4)
`scripts/fetch-skills.sh` (postinstall) vendors pinned Claude Code skills into `skills/` and each job copies its set into Claude's home:
- repo jobs (NEO-BOT edits): ponytail, ponytail-review, and addyosmani/agent-skills (debugging, code review, security, incremental implementation, simplification).
- make jobs: anthropics/skills (frontend-design, theme-factory, docx, pdf, xlsx, pptx), emilkowalski/skills (design and animation), agent-skills (frontend UI, accessibility, performance).
Not added on purpose: Playwright MCP (Chromium too heavy for 512 MB), claude-mem (needs a persistent worker), OmniRoute / FreeLLMAPI (the runner already has its own failover gateway), Graphify (Python 3.11 + uv, little gain here).

## Editing files and sites (v2.5)
`POST /run` with `mode: "make"` also accepts:
- `inputs`: up to 5 files `[{ "name": "guide.docx", "data": "<base64>" }]`, 15 MB total. They land in `./in`; Claude edits them and returns them in the same format.
- `site`: the slug of a website on neo-sites. Its files are copied to `./in/site`, delivery becomes `live`, and the edited site replaces the old one at the same link.
