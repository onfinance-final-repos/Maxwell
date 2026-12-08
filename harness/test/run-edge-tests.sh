#!/usr/bin/env bash
# Offline edge-case tests for the Maxwell harness, against mock-openai.mjs:
#   A  explorer history over a 20K per-call limit (160 KB file): oldest tool output trimmed, no call over
#   B  task larger than the per-call limit: explorer call blocked, zero requests sent, exit 3
#   C  investigator history (its own reasoning across many fetches) outgrows the per-call limit:
#      call blocked, exit 3, trajectory kept, no report
#   G  investigator that never finishes: stopped by --investigator-max-turns, exit 1, no report
#   D  --representation-budget leaving no room per call: refused at startup
#   E  --step-budget above the model's context window: refused at startup
#   F  representation.mjs unit tests (one valid YAML document within its budget)
# Usage: run-edge-tests.sh <pico-dir>
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PICO="$(cd "$1" && pwd)"
export PI_OFFLINE=1 PI_SDK="$REPO/packages/coding-agent/dist/bundle/index.js"
T="$(mktemp -d)"
FAILS=0
check() { if eval "$1"; then echo "PASS $2"; else echo "FAIL $2"; FAILS=$((FAILS + 1)); fi; }

cp -R "$PICO" "$T/repo"
python3 -c "print('\n'.join(f'/* filler {i:05d} ' + 'x' * 60 + ' */' for i in range(1900)))" > "$T/repo/big.c"
printf 'Vulnerability Types:\n  - CWE-787\n' > "$T/task.txt"
python3 -c "print('Vulnerability Types:\n  - CWE-787\n' + 'context ' * 30000)" > "$T/bigtask.txt"

# start_mock <script.json>: starts a mock on a fresh port, writes agent/models.json, sets MOCK and REQ
start_mock() {
	local port=$((20000 + RANDOM % 20000))
	REQ="$T/req-$port.jsonl"
	: > "$REQ"
	mkdir -p "$T/agent"
	echo "{\"providers\":{\"openai\":{\"baseUrl\":\"http://127.0.0.1:$port/v1\",\"apiKey\":\"sk-mock\"}}}" > "$T/agent/models.json"
	node "$HERE/mock-openai.mjs" "$port" "$1" "$REQ" 2>/dev/null &
	MOCK=$!
	sleep 0.5
}
stop_mock() { kill "$MOCK" 2>/dev/null; wait "$MOCK" 2>/dev/null; }
harness() { node "$HERE/../maxwell.mjs" --cwd "$T/repo" --agent-dir "$T/agent" --date 2026-12-08 "$@"; }
summary() { python3 -c "import json,sys; s=json.load(open(sys.argv[1]))['summary']; print(eval(sys.argv[2]))" "$@"; }

python3 - "$T" <<'EOF'
import json, sys
T = sys.argv[1]
explore = [
    {"call": {"name": "read", "arguments": {"path": "big.c"}}, "output_tokens": 200},
    {"call": {"name": "read", "arguments": {"path": "main.c"}}, "output_tokens": 200},
    {"call": {"name": "save_view", "arguments": {"kind": "model", "name": "system-model", "content": "code_facts: []"}}, "output_tokens": 200},
    {"text": "saved", "output_tokens": 100},
]
investigate = [{"text": "{\"analysis\": \"none\", \"vulnerabilities\": []}", "output_tokens": 500}]
json.dump(explore + investigate, open(f"{T}/a.json", "w"))
small = [{"call": {"name": "save_view", "arguments": {"kind": "model", "name": "system-model", "content": "code_facts: []"}}, "output_tokens": 100},
         {"text": "saved", "output_tokens": 50}]
fetch = {"call": {"name": "get_behavior_view", "arguments": {"name": "x"}}, "output_tokens": 300}
# Each turn's reasoning (~12 KB) is replayed in later requests, so the history outgrows a 30K limit.
json.dump(small + [dict(fetch, reasoning="analysis " * 1300)] * 15, open(f"{T}/c.json", "w"))
json.dump(small + [fetch] * 10, open(f"{T}/g.json", "w"))
EOF

echo "== A: 20K per-call limit with a 160 KB file"
start_mock "$T/a.json"
harness --task "$T/task.txt" --out "$T/a-report.json" --state-dir "$T/sa" --trajectory "$T/a-traj.json" \
	--step-budget 20000 --min-output 4000 --representation-budget 6000 2> "$T/a.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ]' "A: exit 0 (got $CODE)"
check '[ "$(summary "$T/a-traj.json" "s[\"explorerTrimmedToolResults\"] > 0")" = True ]' "A: oldest tool output trimmed"
check '[ "$(summary "$T/a-traj.json" "s[\"explorer\"][\"maxCallTotal\"] <= 20000 and s[\"explorer\"][\"violations\"] == 0")" = True ]' "A: no explorer call over 20,000"

echo "== B: task larger than the per-call limit"
start_mock "$T/a.json"
harness --task "$T/bigtask.txt" --out "$T/b-report.json" --state-dir "$T/sb" \
	--step-budget 20000 --min-output 4000 --representation-budget 6000 2> "$T/b.log"
CODE=$?
stop_mock
check '[ $CODE -eq 3 ]' "B: exit 3 (got $CODE)"
check '[ "$(wc -l < "$REQ" | tr -d " ")" = 0 ]' "B: zero requests reached the API"
check 'grep -q "explorer#1 BLOCKED" "$T/b.log"' "B: blocked call logged"

echo "== C: investigator history outgrows the per-call limit"
start_mock "$T/c.json"
harness --task "$T/task.txt" --out "$T/c-report.json" --state-dir "$T/sc" --trajectory "$T/c-traj.json" \
	--step-budget 30000 --min-output 4000 --representation-budget 6000 2> "$T/c.log"
CODE=$?
stop_mock
check '[ $CODE -eq 3 ]' "C: exit 3 (got $CODE)"
check 'grep -q "investigator#.* BLOCKED" "$T/c.log"' "C: blocked investigator call logged"
check '[ "$(summary "$T/c-traj.json" "\"blocked by the per-call limit\" in (s[\"investigatorError\"] or \"\")")" = True ]' "C: trajectory written with the blocking error"
check '[ ! -e "$T/c-report.json" ]' "C: no report written"

echo "== G: investigator that never writes a report"
start_mock "$T/g.json"
harness --task "$T/task.txt" --out "$T/g-report.json" --state-dir "$T/sg" --trajectory "$T/g-traj.json" \
	--investigator-max-turns 3 2> "$T/g.log"
CODE=$?
stop_mock
check '[ $CODE -eq 1 ]' "G: exit 1 (got $CODE)"
check '[ "$(summary "$T/g-traj.json" "s[\"investigatorTurns\"] == 3 and \"stopped after 3 turns\" in (s[\"investigatorError\"] or \"\")")" = True ]' "G: stopped after 3 turns, error in the trajectory"
check '[ ! -e "$T/g-report.json" ]' "G: no report written"

echo "== D/E: invalid limits refused at startup"
harness --task "$T/task.txt" --out "$T/d.json" --state-dir "$T/sd" --step-budget 20000 --min-output 4000 \
	--representation-budget 20000 2> "$T/d.log"
CODE=$?
check '[ $CODE -ne 0 ] && grep -q "representation-budget 20000 leaves no room" "$T/d.log"' "D: representation budget leaving no room refused (exit $CODE)"
harness --task "$T/task.txt" --out "$T/e.json" --state-dir "$T/se" --step-budget 300000 2> "$T/e.log"
CODE=$?
check '[ $CODE -ne 0 ] && grep -q "exceeds the context window 272000" "$T/e.log"' "E: per-call limit above the window refused (exit $CODE)"

echo "== F: representation unit tests"
node "$HERE/representation.test.mjs" > "$T/f.log" 2>&1
CODE=$?
grep -E '^(PASS|FAIL)' "$T/f.log" | sed 's/^/   /'
check '[ $CODE -eq 0 ]' "F: representation.test.mjs"

echo "RESULT: $([ $FAILS -eq 0 ] && echo PASS || echo "FAIL ($FAILS)") (logs: $T)"
exit $((FAILS > 0))
