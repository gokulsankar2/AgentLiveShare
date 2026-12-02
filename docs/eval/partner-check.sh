#!/usr/bin/env bash
# Checks one collaborator's Tasklane + Agent Live Share setup. Read-only apart
# from `git fetch` in the AgentLiveShare clone. Works on macOS, Linux and
# Windows (Git Bash).
#
#   bash partner-check.sh <tasklane-dir> <als-dir>
#
# FAIL    = collaboration through ALS won't work until this is fixed
# MATCH   = ALS works, but this differs from what a side-by-side run needs
# PENDING = needs the partner's VS Code step or smoke-test session first

# The values both people must share. The repo owner updates these here.
REPO=gokulsankar2/tasklane
ALS_REPO=gokulsankar2/AgentLiveShare
EXPECT_CLAUDE=2.1.334
EXPECT_ALS=bd63bf8
BASELINE_TAG=v0-baseline

if [ $# -ne 2 ]; then
  echo "usage: bash partner-check.sh <tasklane-dir> <als-dir>" >&2
  exit 2
fi
TASKLANE="$(cd "$1" 2>/dev/null && pwd -P)" || { echo "no such folder: $1" >&2; exit 2; }
ALS="$(cd "$2" 2>/dev/null && pwd -P)" || { echo "no such folder: $2" >&2; exit 2; }

# native: the path as node, Claude Code and VS Code see it (C:/... on Windows).
native() { if command -v cygpath >/dev/null 2>&1; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
have() { command -v "$1" >/dev/null 2>&1; }

run_checks() {
  FAILS=0; MATCHES=0; PENDINGS=0
  pass() { echo "PASS     $1"; }
  fail() { echo "FAIL     $1"; FAILS=$((FAILS + 1)); }
  match() { echo "MATCH    $1"; MATCHES=$((MATCHES + 1)); }
  pending() { echo "PENDING  $1"; PENDINGS=$((PENDINGS + 1)); }

  echo "== tools"
  echo "os: $(uname -s)"
  for t in git node npm gh code claude; do
    have "$t" && pass "$t is on PATH" || fail "$t is not on PATH"
  done
  if have node; then
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit((a===22&&b>=12)||a===24||a>=26?0:1)' \
      && pass "node $(node --version)" || fail "node $(node --version): need 22.12+, 24 or 26+"
  fi
  V="$(claude --version 2>/dev/null | awk '{print $1}')"
  [ "$V" = "$EXPECT_CLAUDE" ] && pass "Claude Code $V" || match "Claude Code is '$V', expected $EXPECT_CLAUDE"

  echo "== GitHub access"
  LOGIN="$(gh api user --jq .login 2>/dev/null)"
  [ -n "$LOGIN" ] && pass "gh signed in as $LOGIN" || fail "gh is not signed in (gh auth login)"
  [ "$(gh api "repos/$REPO" --jq .permissions.push 2>/dev/null)" = true ] \
    && pass "push access to $REPO" || fail "no push access to $REPO (invitation accepted?)"
  gh api "repos/$ALS_REPO" --jq .full_name >/dev/null 2>&1 \
    && pass "read access to $ALS_REPO" || fail "can't read $ALS_REPO (invitation accepted?)"

  echo "== Agent Live Share build"
  git -C "$ALS" fetch -q origin 2>/dev/null
  git -C "$ALS" merge-base --is-ancestor "$EXPECT_ALS" HEAD 2>/dev/null \
    && pass "ALS clone has $EXPECT_ALS (HEAD $(git -C "$ALS" rev-parse --short HEAD))" \
    || fail "ALS clone doesn't contain $EXPECT_ALS (git pull)"
  EXT="$(ls -d "$HOME"/.vscode/extensions/agent-live-share.agent-live-share-* 2>/dev/null | sort | tail -1)"
  if [ -z "$EXT" ]; then
    fail "VS Code extension not installed"
  else
    VSIX="$ALS/packages/extension/agent-live-share.vsix"
    if have unzip; then
      if cmp -s <(unzip -p "$VSIX" extension/dist/als.js) "$EXT/dist/als.js" &&
        cmp -s <(unzip -p "$VSIX" extension/dist/mcp.js) "$EXT/dist/mcp.js"; then
        pass "installed extension matches the committed build"
      else
        fail "installed extension differs from $ALS_REPO's .vsix (reinstall with --force)"
      fi
    else
      match "unzip not found: couldn't verify the installed build"
    fi
  fi

  echo "== Tasklane clone"
  echo "folder: $(native "$TASKLANE")"
  case "$(git -C "$TASKLANE" remote get-url origin 2>/dev/null)" in
    *"$REPO"*) pass "origin is $REPO" ;;
    *) fail "origin is not $REPO" ;;
  esac
  [ -n "$(git -C "$TASKLANE" config user.name)" ] && [ -n "$(git -C "$TASKLANE" config user.email)" ] \
    && pass "git identity is set" || fail "git user.name / user.email not set"
  BRANCH="$(git -C "$TASKLANE" rev-parse --abbrev-ref HEAD 2>/dev/null)"
  HEAD="$(git -C "$TASKLANE" rev-parse --short HEAD 2>/dev/null)"
  BASE="$(git -C "$TASKLANE" rev-parse --short "$BASELINE_TAG^{commit}" 2>/dev/null)"
  [ "$BRANCH" = staging ] && [ "$HEAD" = "$BASE" ] \
    && pass "on staging at the baseline ($HEAD)" \
    || match "branch $BRANCH at $HEAD; a scenario starts on staging at $BASELINE_TAG ($BASE)"
  [ -z "$(git -C "$TASKLANE" status --porcelain 2>/dev/null)" ] \
    && pass "working tree is clean" || match "working tree has local changes"
  [ -d "$TASKLANE/node_modules" ] && [ -f "$TASKLANE/server/data/db.json" ] \
    && pass "dependencies installed and data seeded" || fail "run npm install && npm run seed"
  if git -C "$TASKLANE" config --get-all remote.origin.fetch | grep -qF '^refs/heads/dev-setup' &&
    ! git -C "$TASKLANE" show-ref -q refs/remotes/origin/dev-setup; then
    pass "the setup branch is not fetched into this clone"
  else
    match "dev-setup is visible in the Tasklane clone (README step 3)"
  fi

  echo "== hooks and MCP"
  SETTINGS="$TASKLANE/.claude/settings.local.json"
  HOOKS="$(node -e '
    const fs=require("fs");let s={};try{s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{}
    for(const [ev,gs] of Object.entries(s.hooks||{}))for(const g of gs)for(const h of g.hooks||[])
      if(String(h.command).includes("--als-hook"))console.log(ev+"\t"+h.command)' "$(native "$SETTINGS")" 2>/dev/null)"
  N="$(printf '%s\n' "$HOOKS" | grep -c -- '--als-hook')"
  [ "$N" = 4 ] && pass "4 ALS hooks" || fail "$N ALS hooks, expected 4"
  if [ "$N" != 0 ]; then
    [ "$(printf '%s\n' "$HOOKS" | grep -c -- "--repo $REPO")" = "$N" ] \
      && pass "hooks point at $REPO" || fail "hooks point at another repo"
    SCRIPT="$(printf '%s\n' "$HOOKS" | head -1 | sed -E "s/^[^	]*	node '?//; s/'? (status|check|updates) .*//")"
    [ -f "$SCRIPT" ] && pass "hook script exists" || fail "hook script is missing: $SCRIPT"
  fi
  git -C "$TASKLANE" check-ignore -q .claude/settings.local.json \
    && pass "settings.local.json is gitignored" || fail "settings.local.json is not gitignored"
  MCP="$(cd "$TASKLANE" && claude mcp get als 2>&1)"
  printf '%s' "$MCP" | grep -q 'Connected' && pass "als MCP server connected" \
    || fail "als MCP server missing or not connected"
  printf '%s' "$MCP" | grep -q "agent-live-share.*mcp.js --repo $REPO" \
    && pass "als MCP runs the installed extension for $REPO" \
    || fail "als MCP doesn't run the installed extension for $REPO"

  echo "== Claude Code setup in Tasklane"
  ON="$(cd "$TASKLANE" && claude plugin list 2>/dev/null | awk '/❯/{p=$NF} /Status:/ && !/disabled/ && p !~ /@builtin$/{print p}' | tr '\n' ' ')"
  [ -z "$ON" ] && pass "no plugins enabled" || match "plugins enabled: $ON"
  CC="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  [ -s "$CC/CLAUDE.md" ] && match "personal CLAUDE.md exists" || pass "no personal CLAUDE.md"
  UH="$(node -e 'const fs=require("fs");try{console.log(Object.keys(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).hooks||{}).join(" "))}catch{}' "$(native "$CC/settings.json")" 2>/dev/null)"
  [ -z "$UH" ] && pass "no user-level hooks" || match "user-level hooks: $UH"
  HERE="$TASKLANE"
  have cygpath && HERE="$(cygpath -w "$TASKLANE")"
  SLUG="$(printf '%s' "$HERE" | sed 's/[^A-Za-z0-9]/-/g')"
  PROJ="$CC/projects/$SLUG"
  [ -z "$(ls -A "$PROJ/memory" 2>/dev/null)" ] && pass "no Claude memory saved for Tasklane" \
    || match "Claude memory exists for Tasklane: $(ls -A "$PROJ/memory" | tr '\n' ' ')"
  TIER2=
  for f in "$HOME/Library/Application Support/Code/User/settings.json" "${APPDATA:-/nonexistent}/Code/User/settings.json" \
    "$HOME/.config/Code/User/settings.json" "$TASKLANE/.vscode/settings.json"; do
    grep -qE '"agentLiveShare.tier2.enabled"[[:space:]]*:[[:space:]]*true' "$f" 2>/dev/null && TIER2=1
  done
  [ -z "$TIER2" ] && pass "Tier 2 is off" || match "Tier 2 is on (turn it off)"

  echo "== VS Code sync"
  LOG=
  for d in "$HOME/Library/Application Support/Code/logs" "${APPDATA:-/nonexistent}/Code/logs" "$HOME/.config/Code/logs"; do
    [ -d "$d" ] || continue
    LOG="$(find "$d" -name '*Agent Live Share*.log' -print0 2>/dev/null |
      xargs -0 grep -liF "syncing $(native "$TASKLANE") " 2>/dev/null |
      tr '\n' '\0' | xargs -0 ls -t 2>/dev/null | head -1)"
  done
  if [ -n "$LOG" ]; then
    pass "VS Code is syncing this folder"
  else
    pending "no VS Code log shows this folder syncing (Preview Card → Enable Sync)"
  fi
  VIEW="$HOME/.agent-live-share/github.com/$REPO/view.json"
  if [ -f "$VIEW" ] && [ -n "$(find "$VIEW" -mmin -10)" ]; then
    pass "teammate view refreshed in the last 10 minutes (reading agent-sync works)"
  else
    pending "teammate view not refreshed in the last 10 minutes (keep VS Code open on Tasklane)"
  fi

  echo "== smoke-test session"
  T="$([ -d "$PROJ" ] && find "$PROJ" -maxdepth 1 -name '*.jsonl' -mmin -30 -print0 | xargs -0 ls -t 2>/dev/null | head -1)"
  if [ -z "$T" ]; then
    pending "no Claude session from this folder in the last 30 minutes"
  else
    SID="$(basename "$T" | cut -c1-8)"
    pass "found session $SID started in this folder"
    NAME="$(gh api "repos/$REPO/contents/.agents/sessions?ref=agent-sync" --jq '.[].name' 2>/dev/null | grep -F -- "--$SID.json" | head -1)"
    if [ -z "$NAME" ]; then
      fail "no card for session $SID on agent-sync (publishing doesn't work yet; wait 1 minute and rerun)"
    else
      pass "card $NAME is on agent-sync (publishing works)"
      CARD_LOGIN="${NAME%--*}"
      [ "$(printf '%s' "$CARD_LOGIN" | tr 'A-Z' 'a-z')" = "$(printf '%s' "$LOGIN" | tr 'A-Z' 'a-z')" ] \
        && pass "VS Code and gh use the same GitHub account" \
        || match "VS Code publishes as $CARD_LOGIN but gh is $LOGIN"
      CARD="$(gh api "repos/$REPO/contents/.agents/sessions/$NAME?ref=agent-sync" -H 'Accept: application/vnd.github.raw' 2>/dev/null)"
      printf '%s' "$CARD" | node -e '
        let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const c=JSON.parse(s);
        const paths=[...c.files.modified,...c.files.inProgress].map(f=>typeof f==="string"?f:f.path);
        process.exit(c.intent&&!paths.some(p=>String(p).includes("\\"))&&!/(\/Users\/|\\\\Users\\\\|\/home\/)/.test(s)?0:1)})' \
        && pass "card has an intent, no home folder path, no backslash paths" \
        || fail "card is empty or leaks a local path"
      echo "card: $CARD"
    fi
  fi

  if [ -n "$LOG" ]; then
    echo "== Agent Live Share log (last 15 lines)"
    tail -15 "$LOG"
  fi

  echo "== verdict"
  if [ "$FAILS" != 0 ]; then
    echo "NOT READY: $FAILS FAIL"
  elif [ "$PENDINGS" != 0 ]; then
    echo "WAITING: $PENDINGS PENDING"
  else
    echo "COLLABORATION: READY"
    [ "$MATCHES" = 0 ] && echo "SCENARIO 1: READY" || echo "SCENARIO 1: NOT READY, $MATCHES MATCH"
  fi
}

# Swap the home folder for "~" so the report doesn't carry the local username.
redact() {
  local forms=("$HOME")
  have cygpath && forms+=("$(cygpath -w "$HOME")" "$(cygpath -m "$HOME")")
  forms+=("$(printf '%s' "${forms[1]:-$HOME}" | sed 's/[^A-Za-z0-9]/-/g')")
  if have node; then
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const h of process.argv.slice(1))if(h.length>3)s=s.split(h).join("~").split(h.replaceAll("\\","\\\\")).join("~");process.stdout.write(s)})' -- "${forms[@]}"
  else
    cat
  fi
}

echo "partner-check.sh $(date -u +%Y-%m-%dT%H:%MZ)"
run_checks 2>&1 | redact
