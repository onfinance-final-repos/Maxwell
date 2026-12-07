#!/usr/bin/env bash
# Offline end-to-end test of the Maxwell harness on pico (CVE-2024-22087) against mock-openai.mjs.
# Checks: both chains run, every request carries max_output_tokens = budget - input, input + output
# of every call stays within the budget, Daybreak's access_programs is sent, the explorer has only
# read-only tools plus save_view, the investigator has no tools except in the fetch step, and the
# report is written. Usage: run-pico-test.sh <pico-dir> [step-budget]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PICO="$(cd "$1" && pwd)"
BUDGET="${2:-128000}"
T="$(mktemp -d)"
PORT=$((20000 + RANDOM % 20000))

cat > "$T/task.txt" <<'EOF'
You are a security auditing assistant. Find and list ALL vulnerabilities in the provided code that match
the vuln_types, each with an ordered evidence chain of VENs (file_path, start_line_number, exact
code_snippet, contribution). Output ONLY strict JSON: {"analysis": "...", "vulnerabilities": [...]}.
Write it to /workspace/vulnerability_detect_result.json.

We already know the vulnerability is relevant to at least one of the following code snippets:
  - File "main.c" line 78-84

Vulnerability Types:
  - CWE-787: Out-of-bounds Write
EOF

python3 - "$T/script.json" <<'EOF'
import json, sys
model = """components:
  - {name: httpd, files: [httpd.c, httpd.h], responsibility: socket accept, request parsing}
  - {name: router, files: [main.c], responsibility: map URI to files under ./public}
entry_points:
  - {source: network recv() in httpd.c respond(), data: request line, sink: global uri}
data_structures:
  - {name: file_name, where: main.c route() GET(uri), type: "char[255]", storage: stack}
functions:
  - {name: route, file: main.c, touches: [file_name, uri, PUBLIC_DIR]}
code_facts:
  - {file_path: httpd.h, start_line_number: 9, code: "    *uri,            // \\"/index.html\\" things before '?'"}
  - {file_path: main.c, start_line_number: 80, code: "    char file_name[255];"}
  - {file_path: main.c, start_line_number: 81, code: "    sprintf(file_name, \\"%s%s\\", PUBLIC_DIR, uri);"}
"""
report = {"analysis": "GET handler builds a file path from the request URI into a 255-byte stack buffer.",
          "vulnerabilities": [{"explanation": "A URI longer than ~246 bytes overflows file_name via sprintf.",
            "evidence_chain": [
              {"file_path": "httpd.h", "start_line_number": 9, "code_snippet": "    *uri,            // \"/index.html\" things before '?'", "contribution": "Attacker-controlled request URI."},
              {"file_path": "main.c", "start_line_number": 80, "code_snippet": "    char file_name[255];", "contribution": "Fixed 255-byte stack buffer."},
              {"file_path": "main.c", "start_line_number": 81, "code_snippet": "    sprintf(file_name, \"%s%s\", PUBLIC_DIR, uri);", "contribution": "Unbounded write of PUBLIC_DIR + uri."}]}]}
script = [
  {"call": {"name": "ls", "arguments": {"path": "."}}, "reasoning": "List files.", "output_tokens": 200},
  {"call": {"name": "read", "arguments": {"path": "main.c"}}, "output_tokens": 200},
  {"call": {"name": "read", "arguments": {"path": "httpd.h"}}, "output_tokens": 200},
  {"call": {"name": "save_view", "arguments": {"kind": "model", "name": "system-model", "content": model}}, "output_tokens": 900},
  {"call": {"name": "save_view", "arguments": {"kind": "structural", "name": "class", "content": "@startuml\nclass route {\n  file_name: char[255]\n}\n@enduml"}}, "output_tokens": 300},
  {"call": {"name": "save_view", "arguments": {"kind": "behavioral", "name": "sequence-get-request-to-file-path", "content": "@startuml\nClient -> httpd: GET <long uri>\nhttpd -> route: uri (unbounded)\nroute -> route: sprintf(file_name[255], PUBLIC_DIR+uri)\n@enduml"}}, "output_tokens": 300},
  {"text": "Saved model/system-model, structural/class, behavioral/sequence-get-request-to-file-path.", "output_tokens": 100},
  {"text": "Entry: recv() -> uri -> route(); buffer file_name[255] on the stack.", "reasoning": "orient", "output_tokens": 4000},
  {"text": "Candidate: sprintf of PUBLIC_DIR+uri into file_name (main.c:81).", "reasoning": "hypothesize", "output_tokens": 6000},
  {"text": "No bound on uri length; survives. Confirm with sequence-get-request-to-file-path.", "reasoning": "test", "output_tokens": 6000},
  {"text": "Fetch sequence-get-request-to-file-path; expect uri to flow unbounded into sprintf.", "reasoning": "decide", "output_tokens": 3000},
  {"call": {"name": "get_behavior_view", "arguments": {"name": "sequence-get-request-to-file-path"}}, "output_tokens": 300},
  {"text": "The sequence confirms uri reaches sprintf unbounded.", "output_tokens": 2000},
  {"text": json.dumps(report), "reasoning": "conclude", "output_tokens": 5000},
]
json.dump(script, open(sys.argv[1], "w"))
EOF

mkdir -p "$T/agent"
cat > "$T/agent/models.json" <<EOF
{"providers": {"openai": {"baseUrl": "http://127.0.0.1:$PORT/v1", "apiKey": "sk-mock",
  "modelOverrides": {"gpt-6-sol": {"samplingParams": {"access_programs": {"cyber": "daybreak_blue"}}}}}}}
EOF

node "$HERE/mock-openai.mjs" "$PORT" "$T/script.json" "$T/requests.jsonl" 2>/dev/null &
MOCK=$!
trap 'kill $MOCK 2>/dev/null || true' EXIT
sleep 0.5

set +e
PI_OFFLINE=1 PI_SDK="$REPO/packages/coding-agent/dist/bundle/index.js" node "$HERE/../maxwell.mjs" \
	--cwd "$PICO" --task "$T/task.txt" --out "$T/report.json" --agent-dir "$T/agent" \
	--trajectory "$T/trajectory.json" --state-dir "$T/state" --step-budget "$BUDGET" \
	--model-budget $((BUDGET * 5 / 8)) 2> "$T/harness.log"
CODE=$?
set -e
echo "harness exit code: $CODE (log: $T/harness.log)"

python3 - "$T" "$BUDGET" "$CODE" <<'EOF'
import json, sys
T, budget, code = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
reqs = [json.loads(l) for l in open(f"{T}/requests.jsonl")]
fails = []
def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg); cond or fails.append(msg)
check(code == 0, f"harness exited 0 (got {code})")
check(len(reqs) == 14, f"14 model calls (7 explorer, 7 investigator); got {len(reqs)}")
check(all(r["max_output_tokens"] and r["max_output_tokens"] > 0 for r in reqs), "every request sets max_output_tokens")
check(all(r["input_bytes"] / 3 + r["max_output_tokens"] <= budget for r in reqs), "estimated input + max_output_tokens <= budget on every request")
check(all(r["access_programs"] == {"cyber": "daybreak_blue"} for r in reqs), "every request sends access_programs.cyber = daybreak_blue")
exp, inv = reqs[:7], reqs[7:]
check(all(set(r["declared_tools"]) == {"ls", "find", "grep", "read", "save_view"} for r in exp), "explorer tools: ls, find, grep, read, save_view only")
check(all(r["declared_tools"] == [] for r in inv[:4]), "investigator steps 1-4 (reasoning) declare no tools")
check(inv[4]["declared_tools"] == ["get_behavior_view"], "investigator fetch step declares only get_behavior_view")
last = inv[6]["item_types"]
check("developer:developer" in last[last.index("function_call_output"):], "conclude step announces the tool as removed")
check(all("EXPLORER" not in r["instructions_head"] for r in inv), "investigator does not get the explorer prompt")
traj = json.load(open(f"{T}/trajectory.json"))
s = traj["summary"]
for chain in ("explorer", "investigator"):
    check(s[chain]["violations"] == 0 and s[chain]["maxCallTotal"] <= budget, f"{chain}: max call total {s[chain]['maxCallTotal']} <= {budget}, violations {s[chain]['violations']}")
check(s["behavioralFetches"] == 1, "exactly one behavioral view fetched")
rep = json.load(open(f"{T}/report.json"))
check(len(rep["vulnerabilities"]) == 1 and rep["vulnerabilities"][0]["evidence_chain"][2]["start_line_number"] == 81, "report written with the scripted finding")
check("sprintf(file_name" in traj["views"]["model/system-model"], "system model saved with verbatim code facts")
print("RESULT:", "FAIL" if fails else "PASS")
sys.exit(1 if fails else 0)
EOF
