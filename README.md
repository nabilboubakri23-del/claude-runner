# claude-runner
Runs Claude Code jobs on Render against nabilboubakri23-del/NEO-BOT and pushes the result.

Env: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, GITHUB_TOKEN, RUNNER_SECRET, optional CLAUDE_MODEL.

- `GET /health` – public ping
- `POST /run` (header `x-runner-secret`) body `{"prompt":"...","commit_message":"..."}`
- `GET /status?token=...` – current job and history
- `GET /log?token=...&lines=200` – run log
A built-in heartbeat pings the service every 10 minutes so it stays awake.
