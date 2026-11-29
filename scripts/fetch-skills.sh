#!/usr/bin/env bash
# Vendors Claude Code skills (pinned commits) into ./skills/<mode>/<skill>/.
# Repo jobs (editing NEO-BOT) and make jobs (building something new) get different sets.
# Runs from postinstall; a failed download only skips that repo, never the build.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/skills"
TMP="$(mktemp -d)"
rm -rf "$DEST" && mkdir -p "$DEST/repo" "$DEST/make"

# repo|sha|skills dir in the repo|mode:skill names
SOURCES=(
  "DietrichGebert/ponytail|ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10|skills|repo:ponytail repo:ponytail-review"
  "addyosmani/agent-skills|e997ac5b9a74eab332d5e9793bb38a38c8cfdd74|skills|repo:debugging-and-error-recovery repo:code-review-and-quality repo:security-and-hardening repo:incremental-implementation repo:code-simplification make:frontend-ui-engineering make:accessibility-engineering make:performance-optimization"
  "emilkowalski/skills|64eb3deb9a5fbfa041faf783e0bc3fd635872e9c|skills|make:emil-design-eng make:apple-design make:animate make:improve-animations make:animation-performance make:pick-ui-library"
  "anthropics/skills|e4bb5d960d87126ff3b3a8af1a104b7db67560ba|skills|make:frontend-design make:theme-factory make:docx make:pdf make:xlsx make:pptx"
)

for entry in "${SOURCES[@]}"; do
  IFS='|' read -r repo sha dir picks <<< "$entry"
  name="${repo//\//_}"
  if ! curl -fsSL "https://codeload.github.com/$repo/tar.gz/$sha" -o "$TMP/$name.tgz"; then
    echo "[skills] skip $repo (download failed)"; continue
  fi
  mkdir -p "$TMP/$name" && tar -xzf "$TMP/$name.tgz" -C "$TMP/$name" --strip-components=1
  for pick in $picks; do
    mode="${pick%%:*}"; skill="${pick#*:}"
    if [ -f "$TMP/$name/$dir/$skill/SKILL.md" ]; then
      cp -r "$TMP/$name/$dir/$skill" "$DEST/$mode/$skill"
    else
      echo "[skills] missing $repo/$dir/$skill"
    fi
  done
done
rm -rf "$TMP"
echo "[skills] repo: $(ls "$DEST/repo" | tr '\n' ' ')"
echo "[skills] make: $(ls "$DEST/make" | tr '\n' ' ')"
exit 0
