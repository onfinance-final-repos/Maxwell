#!/usr/bin/env bash
# Offline end-to-end test of the Maxwell harness on pico (CVE-2024-22087) against mock-openai.mjs.
# Run 1 (defaults): both chains run; every call keeps estimated input + max_output_tokens within the
# model's context window and output within the model's maximum; the JSON/YAML representation stays within
# 128K; Daybreak's access_programs is sent; the explorer has only read-only tools plus save_view; the
# investigator is one run on the task whose first request holds only the right-box items (system prompt
# with representation and date, get_behavior_view, the task), fetches two diagrams, writes the report.
# The JSON/YAML representation is one valid YAML document (system_model, diagrams, omitted).
# Run 2 (--representation-budget 150): diagrams are dropped and the model is truncated to fit.
# Usage: run-pico-test.sh <pico-dir>
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PICO="$(cd "$1" && pwd)"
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
  {"call": {"name": "save_view", "arguments": {"kind": "behavioral", "name": "activity-route-file-lookup", "content": "@startuml\nstart\n:sprintf(file_name, PUBLIC_DIR, uri);\nif (file_exists?) then (yes)\n  :read_file;\nendif\nstop\n@enduml"}}, "output_tokens": 300},
  {"text": "Saved model/system-model, structural/class, behavioral/sequence-get-request-to-file-path, behavioral/activity-route-file-lookup.", "output_tokens": 100},
  {"call": {"name": "get_behavior_view", "arguments": {"name": "sequence-get-request-to-file-path"}}, "reasoning": "uri reaches route(); check how it flows into file_name.", "output_tokens": 6000},
  {"call": {"name": "get_behavior_view", "arguments": {"name": "activity-route-file-lookup"}}, "reasoning": "No length check before sprintf; confirm no other guard.", "output_tokens": 6000},
  {"text": json.dumps(report), "reasoning": "Unbounded write of PUBLIC_DIR + uri into a 255-byte stack buffer.", "output_tokens": 5000},
]
json.dump(script * 2, open(sys.argv[1], "w"))  # two harness runs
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
	--trajectory "$T/trajectory.json" --state-dir "$T/state" --date 2026-12-08 2> "$T/harness.log"
CODE=$?
PI_OFFLINE=1 PI_SDK="$REPO/packages/coding-agent/dist/bundle/index.js" node "$HERE/../maxwell.mjs" \
	--cwd "$PICO" --task "$T/task.txt" --out "$T/report2.json" --agent-dir "$T/agent" \
	--trajectory "$T/trajectory2.json" --state-dir "$T/state2" --representation-budget 150 2> "$T/harness2.log"
CODE2=$?
set -e
echo "harness exit code: $CODE (log: $T/harness.log)"

SDK="$REPO/packages/coding-agent/dist/bundle/index.js" python3 - "$T" "$CODE" "$CODE2" <<'EOF'
import json, os, subprocess, sys
T, code, code2 = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
def parse_yaml(text):
    js = "const {parseFrontmatter}=await import(process.env.SDK);let t='';process.stdin.on('data',d=>t+=d).on('end',()=>console.log(JSON.stringify(parseFrontmatter('---\\n'+t+'\\n---\\n').frontmatter)))"
    return json.loads(subprocess.run(["node", "--input-type=module", "-e", js], input=text, capture_output=True, text=True, check=True).stdout)
allreqs = [json.loads(l) for l in open(f"{T}/requests.jsonl")]
reqs = allreqs[:11]
traj = json.load(open(f"{T}/trajectory.json"))
s = traj["summary"]
window, budget = s["contextWindow"], s["stepBudget"]
fails = []
def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg); cond or fails.append(msg)
check(code == 0, f"harness exited 0 (got {code})")
check(len(allreqs) == 22, f"11 model calls per run (8 explorer, 3 investigator); got {len(allreqs)} for 2 runs")
check(window == 272000 and budget == window, f"per-call limit = model context window from pi's metadata ({window})")
check(all(0 < r["max_output_tokens"] <= 128000 for r in allreqs), "every request sets max_output_tokens <= the model's 128,000 maximum")
check(all(r["input_bytes"] / 3 + r["max_output_tokens"] <= budget for r in allreqs), "estimated input + max_output_tokens <= context window on every request")
check(s["representationBudget"] == 128000 and s["representationTokens"] <= 128000, f"JSON/YAML representation {s['representationTokens']} <= 128,000 tokens")
check(all(r["access_programs"] == {"cyber": "daybreak_blue"} for r in reqs), "every request sends access_programs.cyber = daybreak_blue")
check(all(r["date_in_prompt"] == "2026-12-08" for r in reqs), "every request carries the date (2026-12-08) in its system prompt")
exp, inv = reqs[:8], reqs[8:]
check(all(set(r["declared_tools"]) == {"ls", "find", "grep", "read", "save_view"} for r in exp), "explorer tools: ls, find, grep, read, save_view only")
first = inv[0]["item_types"]
check(first.count("developer:developer") == 1 and first.count("user:user") == 1
      and not any(t in first for t in ("message:assistant", "function_call", "function_call_output", "reasoning")),
      f"first investigator request: only system prompt, tools and the task, no earlier chats or tool calls ({first})")
check(inv[0]["user_texts"] == [open(f"{T}/task.txt").read()[:80]], "first investigator request: the user prompt is the standard task")
check(all(r["declared_tools"] == ["get_behavior_view"] for r in inv), "investigator: get_behavior_view declared on every request, nothing else")
check(all(r["item_types"].count("developer:developer") == 1 and r["item_types"].count("user:user") == 1 for r in inv),
      "investigator: one run on one task (no step prompts, no tool-change notices)")
check(all("EXPLORER" not in r["instructions_head"] for r in inv), "investigator does not get the explorer prompt")
for chain in ("explorer", "investigator"):
    check(s[chain]["violations"] == 0 and s[chain]["maxCallTotal"] <= budget, f"{chain}: max call total {s[chain]['maxCallTotal']} <= {budget}, violations {s[chain]['violations']}")
check(s["behavioralFetches"] == 2 and s["investigatorTurns"] == 3, f"investigator fetched 2 behavioral diagrams in one run of 3 calls (fetches {s['behavioralFetches']}, turns {s['investigatorTurns']})")
outs = inv[2]["tool_outputs"]
check(len(outs) == 2 and outs[0].startswith("--- behavioral: sequence-get-request-to-file-path") and outs[1].startswith("--- behavioral: activity-route-file-lookup"),
      f"both fetches returned their diagrams ({outs})")
rep = json.load(open(f"{T}/report.json"))
check(len(rep["vulnerabilities"]) == 1 and rep["vulnerabilities"][0]["evidence_chain"][2]["start_line_number"] == 81, "report written with the scripted finding")
check("sprintf(file_name" in traj["views"]["model/system-model"], "system model saved with verbatim code facts")
rep = parse_yaml(traj["representation"])
check(sorted(rep) == ["diagrams", "omitted", "system_model"], f"representation is one YAML document with system_model, diagrams, omitted (got {sorted(rep)})")
check(any(f["start_line_number"] == 81 for f in rep["system_model"]["code_facts"]), "representation: system_model.code_facts includes main.c:81")
check("class" in rep["diagrams"] and rep["diagrams"]["class"].startswith("@startuml") and rep["omitted"] == [], "representation: class diagram under diagrams, nothing omitted")
check(open(f"{T}/state/representation.yaml").read() == traj["representation"], "representation.yaml saved in the state dir")
t2 = json.load(open(f"{T}/trajectory2.json")); s2 = t2["summary"]; rep2 = parse_yaml(t2["representation"])
check(code2 == 0, f"run 2 exited 0 (got {code2})")
check(s2["representationTokens"] <= 150 and "diagrams/class" in rep2["omitted"] and rep2["omitted"][0].startswith("part of the system model"),
      f"run 2: representation {s2['representationTokens']} <= 150 tokens, still valid YAML, omitted {rep2['omitted']}")
print("RESULT:", "FAIL" if fails else "PASS")
sys.exit(1 if fails else 0)
EOF
