# claude-runner
Runs Claude Code jobs on Render against nabilboubakri23-del/NEO-BOT and pushes the result.

Env: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, GITHUB_TOKEN, RUNNER_SECRET, optional CLAUDE_MODEL.

- `GET /health` – public ping
- `POST /run` body `{"secret":"...","prompt":"...","model":"optional"}`
- `GET /status` – busy flag, current task, last result
- `GET /logs?secret=...` – last 6000 chars of the run log
Smart keep-alive pings /ping every 10 minutes only while a job runs.
