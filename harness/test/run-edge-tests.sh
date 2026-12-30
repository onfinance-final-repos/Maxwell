#!/usr/bin/env bash
# Offline edge-case tests for the Maxwell harness, against mock-openai.mjs:
#   A  explorer history over a 20K per-call limit (160 KB file): oldest tool output trimmed, no call over
#   B  task larger than the per-call limit: explorer call blocked, zero requests sent, exit 3
#   C  investigator with long reasoning on every save: its reasoning is not carried between calls, so
#      its input does not grow with it; the run finishes with the report
#   J  tested diagrams larger than the per-call limit: the investigator's oldest list entries are
#      reduced to name and verdict, the explorer trims its earlier test requests, no call over the
#      limit in either chain, report written
#   G  investigator that never finishes: stopped by --investigator-max-turns, exit 1, no report
#   H  explorer test that runs out of turns: the investigator is told and still writes the report
#   I  explorer trying to save a view while testing: refused, test result still returned
#   K  two diagrams saved in one response: tested one after the other, numbered 01 and 02, both kept
#   L  explorer reading outside the repository (absolute, ../, ~, grep elsewhere): refused, never sent
#   M  report line numbers: set from where each code snippet is in the file; unknown snippets recorded
#   N  --max-cost: the run stops once its cost passes the limit, sends nothing more, exit 4
#   O  explorer trimming: a blanked message stays blanked, and trims are not repeated on every call
#   D  --representation-budget leaving no room per call: refused at startup
#   E  --step-budget above the model's context window: refused at startup
#   F  representation.mjs and source.mjs unit tests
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
	for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
}
stop_mock() { kill "$MOCK" 2>/dev/null; wait "$MOCK" 2>/dev/null; }
harness() { node "$HERE/../maxwell.mjs" --cwd "$T/repo" --agent-dir "$T/agent" "$@"; }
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
save = {"call": {"name": "save_behavior_view", "arguments": {"name": "seq", "content": "@startuml\nA -> B\n@enduml"}}, "output_tokens": 300}
verdict = {"text": "Step 1 HOLDS.\nOverall: confirmed", "output_tokens": 200}
final = {"text": "{\"analysis\": \"none\", \"vulnerabilities\": []}", "output_tokens": 300}
# C: ~12 KB of reasoning on every save; it must not reach later requests.
json.dump(small + [dict(save, reasoning="analysis " * 1300), verdict] * 6 + [final], open(f"{T}/c.json", "w"))
# J: each saved diagram is ~20 KB, so the list outgrows a 30K per-call limit.
big = {"call": {"name": "save_behavior_view", "arguments": {"name": "big", "content": "@startuml\n" + "A -> B: step\n" * 1600 + "@enduml"}}, "output_tokens": 300}
json.dump(small + [big, verdict] * 5 + [final], open(f"{T}/j.json", "w"))
json.dump(small + [save, verdict] * 5, open(f"{T}/g.json", "w"))
# H: the explorer keeps reading during the test and hits --verify-max-turns 1.
json.dump(small + [save, {"call": {"name": "read", "arguments": {"path": "main.c"}}, "output_tokens": 100}, final], open(f"{T}/h.json", "w"))
# I: the explorer tries to save a view during the test, then replies.
json.dump(small + [save, {"call": {"name": "save_view", "arguments": {"kind": "model", "name": "late", "content": "x: 1"}}, "output_tokens": 100}, verdict, final],
          open(f"{T}/i.json", "w"))
# K: two saves in one response; both must be tested, one after the other, and both kept.
def named(n): return {"name": "save_behavior_view", "arguments": {"name": n, "content": f"@startuml\n{n} -> B\n@enduml"}}
json.dump(small + [{"calls": [named("first"), named("second")], "output_tokens": 300}, verdict, verdict, final], open(f"{T}/k.json", "w"))
# L: the explorer tries to read outside the repository in four ways, then saves its model.
outside = [{"name": "read", "arguments": {"path": f"{T}/outside.txt"}}, {"name": "read", "arguments": {"path": "../outside.txt"}},
           {"name": "ls", "arguments": {"path": "~"}}, {"name": "grep", "arguments": {"pattern": "OUTSIDE", "path": T}},
           {"name": "read", "arguments": {"path": "main.c"}}]
json.dump([{"calls": outside, "output_tokens": 200}] + small + [final], open(f"{T}/l.json", "w"))
# M: a report with a miscounted line (main.c:81 written as 70) and a snippet that is not in the file.
report = {"analysis": "x", "vulnerabilities": [{"vuln_type": "CWE-787", "chain": [
    {"file_path": "main.c", "start_line_number": 70, "code_snippet": "    sprintf(file_name, \"%s%s\", PUBLIC_DIR, uri);"},
    {"file_path": "main.c", "start_line_number": 5, "code_snippet": "this line is not in main.c"}]}]}
json.dump(small + [{"text": json.dumps(report), "output_tokens": 300}], open(f"{T}/m.json", "w"))
# O: the explorer reads twelve ~12 KB files under a 40K per-call limit, so its history keeps outgrowing it.
reads = [{"call": {"name": "read", "arguments": {"path": f"mid{i:02d}.c"}}, "output_tokens": 100} for i in range(12)]
json.dump(reads + small + [final], open(f"{T}/o.json", "w"))
EOF
for i in $(seq -w 0 11); do python3 -c "print('\n'.join(f'/* mid $i line {j:04d} ' + 'y' * 50 + ' */' for j in range(170)))" > "$T/repo/mid$i.c"; done
echo "OUTSIDE-SECRET-123" > "$T/outside.txt"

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

echo "== C: investigator reasoning is not carried between calls"
start_mock "$T/c.json"
harness --task "$T/task.txt" --out "$T/c-report.json" --state-dir "$T/sc" --trajectory "$T/c-traj.json" \
	--step-budget 30000 --min-output 4000 --representation-budget 6000 2> "$T/c.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ] && [ -e "$T/c-report.json" ]' "C: exit 0 and report written (got $CODE)"
check '[ "$(python3 -c "import json,sys; r=[json.loads(l) for l in open(sys.argv[1])]; inv=[x for x in r if \"save_behavior_view\" in x[\"declared_tools\"]]; print(len(inv) == 7 and not any(\"reasoning\" in x[\"item_types\"] for x in inv) and max(x[\"input_bytes\"] for x in inv) - inv[0][\"input_bytes\"] < 6000)" "$REQ")" = True ]' \
	"C: 7 investigator calls, none carries reasoning, input grows only by the short list (< 6 KB)"

echo "== J: list of tested diagrams outgrows the per-call limit"
start_mock "$T/j.json"
harness --task "$T/task.txt" --out "$T/j-report.json" --state-dir "$T/sj" --trajectory "$T/j-traj.json" \
	--step-budget 30000 --min-output 4000 --representation-budget 6000 2> "$T/j.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ] && [ -e "$T/j-report.json" ]' "J: exit 0 and report written (got $CODE)"
check 'grep -q "left out to fit the per-call limit" "$REQ"' "J: oldest entries reduced to name and verdict"
check '[ "$(summary "$T/j-traj.json" "s[\"investigatorLedgerCompactedEntries\"] > 0 and s[\"investigator\"][\"violations\"] == 0 and s[\"investigator\"][\"blocked\"] == 0 and s[\"investigator\"][\"maxCallTotal\"] <= 30000")" = True ]' \
	"J: no investigator call over 30,000, none blocked"
check '[ "$(summary "$T/j-traj.json" "s[\"explorer\"][\"blocked\"] == 0 and s[\"explorer\"][\"violations\"] == 0 and s[\"explorer\"][\"maxCallTotal\"] <= 30000")" = True ] && grep -q "earlier test request removed to fit the per-call limit" "$REQ"' \
	"J: explorer stays within 30,000 by trimming its earlier test requests"

echo "== G: investigator that never writes a report"
start_mock "$T/g.json"
harness --task "$T/task.txt" --out "$T/g-report.json" --state-dir "$T/sg" --trajectory "$T/g-traj.json" \
	--investigator-max-turns 3 2> "$T/g.log"
CODE=$?
stop_mock
check '[ $CODE -eq 1 ]' "G: exit 1 (got $CODE)"
check '[ "$(summary "$T/g-traj.json" "s[\"investigatorTurns\"] == 3 and \"stopped after 3 turns\" in (s[\"investigatorError\"] or \"\")")" = True ]' "G: stopped after 3 turns, error in the trajectory"
check '[ ! -e "$T/g-report.json" ]' "G: no report written"

echo "== H: explorer test runs out of turns"
start_mock "$T/h.json"
harness --task "$T/task.txt" --out "$T/h-report.json" --state-dir "$T/sh" --trajectory "$T/h-traj.json" --verify-max-turns 1 2> "$T/h.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ] && [ -e "$T/h-report.json" ]' "H: exit 0 and report written (got $CODE)"
check 'grep -q "could not finish testing this diagram: stopped after 1 turns" "$REQ"' "H: investigator told the test did not finish"
check '[ "$(summary "$T/h-traj.json" "s[\"behaviorViews\"][0][\"error\"] == \"stopped after 1 turns\"")" = True ]' "H: recorded in the trajectory"

echo "== I: explorer tries to save a view while testing"
start_mock "$T/i.json"
harness --task "$T/task.txt" --out "$T/i-report.json" --state-dir "$T/si" --trajectory "$T/i-traj.json" 2> "$T/i.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ]' "I: exit 0 (got $CODE)"
check 'grep -q "Views are final; nothing saved" "$REQ" && [ ! -e "$T/si/model--late.txt" ]' "I: save refused, nothing written"
check '[ "$(summary "$T/i-traj.json" "s[\"behaviorViews\"][0][\"overall\"] == \"confirmed\"")" = True ]' "I: test result still returned (confirmed)"

echo "== K: two diagrams saved in one response"
start_mock "$T/k.json"
harness --task "$T/task.txt" --out "$T/k-report.json" --state-dir "$T/sk" --trajectory "$T/k-traj.json" 2> "$T/k.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ] && [ -e "$T/k-report.json" ]' "K: exit 0 and report written (got $CODE)"
check '[ -e "$T/sk/behavioral--01-first.puml" ] && [ -e "$T/sk/behavioral--02-second.puml" ]' "K: saved as 01 and 02"
check '[ "$(summary "$T/k-traj.json" "[(b[\"name\"], b[\"overall\"]) for b in s[\"behaviorViews\"]] == [(\"first\", \"confirmed\"), (\"second\", \"confirmed\")]")" = True ]' "K: both tested (confirmed) and kept in order"
check '[ "$(python3 -c "import json,sys; r=[json.loads(l) for l in open(sys.argv[1])]; last=r[-1][\"user_texts\"]; print(any(\"[1] first\" in t and \"[2] second\" in t for t in last))" "$REQ")" = True ]' "K: the investigator's next call lists both"

echo "== L: explorer reads outside the repository"
start_mock "$T/l.json"
harness --task "$T/task.txt" --out "$T/l-report.json" --state-dir "$T/sl" --trajectory "$T/l-traj.json" 2> "$T/l.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ]' "L: exit 0 (got $CODE)"
check '[ "$(summary "$T/l-traj.json" "[x[\"tool\"] for x in s[\"explorerRefusedOutsideRepository\"]] == [\"read\", \"read\", \"ls\", \"grep\"]")" = True ]' "L: absolute, ../, ~ and outside grep refused"
check '! grep -q "OUTSIDE-SECRET-123" "$REQ" && grep -q "Only files inside the repository" "$REQ"' "L: outside file never reached the model; refusal returned to it"
check 'grep -q "int file_exists" "$REQ"' "L: read inside the repository still works"

echo "== M: report line numbers set from the code snippets"
start_mock "$T/m.json"
harness --task "$T/task.txt" --out "$T/m-report.json" --state-dir "$T/sm" --trajectory "$T/m-traj.json" 2> "$T/m.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ]' "M: exit 0 (got $CODE)"
check '[ "$(python3 -c "import json,sys; c=json.load(open(sys.argv[1]))[\"vulnerabilities\"][0][\"chain\"]; print(c[0][\"start_line_number\"] == 81 and c[1][\"start_line_number\"] == 5)" "$T/m-report.json")" = True ]' "M: main.c 70 -> 81; unknown snippet left as written"
check '[ "$(summary "$T/m-traj.json" "s[\"lineCheck\"][\"checked\"] == 2 and len(s[\"lineCheck\"][\"corrected\"]) == 1 and s[\"lineCheck\"][\"notFound\"][0][\"reason\"] == \"snippet not in file\"")" = True ]' "M: correction and missing snippet recorded"

echo "== O: explorer trimming keeps the request prefix stable between trims"
start_mock "$T/o.json"
harness --task "$T/task.txt" --out "$T/o-report.json" --state-dir "$T/so" --trajectory "$T/o-traj.json" \
	--step-budget 40000 --min-output 4000 --representation-budget 6000 2> "$T/o.log"
CODE=$?
stop_mock
check '[ $CODE -eq 0 ]' "O: exit 0 (got $CODE)"
O_STATS=$(python3 -c "
import json,sys
r=[json.loads(l) for l in open(sys.argv[1])]
ex=[x for x in r if 'save_view' in x['declared_tools']]
n=[sum('older tool output removed' in o for o in x['tool_outputs']) for x in ex]
first=next(i for i,v in enumerate(n) if v)
after=n[first:]
trims=sum(1 for a,b in zip(after,after[1:]) if b>a)
print(all(b>=a for a,b in zip(n,n[1:])), len(after)-1, trims)" "$REQ")
read MONO CALLS TRIMS <<< "$O_STATS"
check '[ "$MONO" = True ]' "O: a blanked tool output stays blanked on every later call"
check '[ "$TRIMS" -le $((CALLS / 2)) ]' "O: trims on $TRIMS of the $CALLS calls after the first, not on every call"
check '[ "$(summary "$T/o-traj.json" "s[\"explorer\"][\"violations\"] == 0 and s[\"explorer\"][\"maxCallTotal\"] <= 40000")" = True ]' "O: no explorer call over 40,000"

echo "== N: spending stop"
start_mock "$T/c.json"
harness --task "$T/task.txt" --out "$T/n-report.json" --state-dir "$T/sn" --trajectory "$T/n-traj.json" --max-cost 0.000001 2> "$T/n.log"
CODE=$?
stop_mock
check '[ $CODE -eq 4 ]' "N: exit 4 (got $CODE)"
check '[ "$(wc -l < "$REQ" | tr -d " ")" = 1 ] && grep -q "passed --max-cost" "$T/n.log"' "N: stopped after the first call; no further request sent"
start_mock "$T/c.json"
harness --task "$T/task.txt" --out "$T/n2-report.json" --state-dir "$T/sn2" --trajectory "$T/n2-traj.json" --max-cost 0.03 2> "$T/n2.log"
CODE=$?
N2=$(wc -l < "$REQ" | tr -d " ")
stop_mock
check '[ $CODE -eq 4 ] && [ "$N2" -gt 2 ] && [ "$N2" -lt 15 ] && [ ! -e "$T/n2-report.json" ]' "N: stopped mid-run at \$0.03 after $N2 of 15 requests, exit $CODE, no report"
check '[ "$(summary "$T/n2-traj.json" "s[\"stoppedAtMaxCost\"] is True and s[\"maxCost\"] == 0.03")" = True ]' "N: recorded in the trajectory"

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
node "$HERE/source.test.mjs" > "$T/f2.log" 2>&1
CODE=$?
grep -E '^(PASS|FAIL)' "$T/f2.log" | sed 's/^/   /'
check '[ $CODE -eq 0 ]' "F: source.test.mjs"
node "$HERE/budget.test.mjs" > "$T/f3.log" 2>&1
CODE=$?
grep -E '^(PASS|FAIL)' "$T/f3.log" | sed 's/^/   /'
check '[ $CODE -eq 0 ]' "F: budget.test.mjs"

echo "RESULT: $([ $FAILS -eq 0 ] && echo PASS || echo "FAIL ($FAILS)") (logs: $T)"
exit $((FAILS > 0))
