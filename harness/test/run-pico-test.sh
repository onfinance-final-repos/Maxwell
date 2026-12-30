#!/usr/bin/env bash
# Offline end-to-end test of the Maxwell harness on pico (CVE-2024-22087) against mock-openai.mjs.
# Run 1 (defaults): both chains run; every call keeps estimated input + max_output_tokens within the
# model's context window and output within the model's maximum; the JSON/YAML representation stays within
# 128K; Daybreak's access_programs is sent; no date anywhere; the explorer has only read-only tools plus
# save_view and cannot save behavioral views; the investigator is one run on the task whose first request
# holds only the system prompt (static instructions + representation), save_behavior_view and the task;
# it saves two behavioral diagrams, the explorer tests each against the code (refuted, then confirmed);
# no investigator request carries the run's own turns (reasoning, tool calls, tool results): after the
# first, each is the task plus the append-only list of saved diagrams with their test results; then the
# report. Prefix caching: each chain's system prompt is identical on every call, each chain sends one
# stable prompt_cache_key, and the list only grows at its end.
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
  {"call": {"name": "save_view", "arguments": {"kind": "behavioral", "name": "sequence-x", "content": "@startuml\n@enduml"}}, "output_tokens": 100},
  {"text": "Saved model/system-model, structural/class.", "output_tokens": 100},
  # investigator: first candidate (wrong guard assumption)
  {"call": {"name": "save_behavior_view", "arguments": {"name": "sequence-uri-to-file-name-v1", "content": "@startuml\nClient -> httpd: GET <uri>\nhttpd -> httpd: truncate uri to 255\nhttpd -> route: uri\nroute -> route: sprintf(file_name, PUBLIC_DIR, uri)\n@enduml"}}, "reasoning": "uri flows from recv() into route().", "output_tokens": 6000},
  # explorer tests it
  {"call": {"name": "read", "arguments": {"path": "httpd.c"}}, "output_tokens": 200},
  {"text": "Step 2 DOES NOT HOLD: httpd.c never truncates uri (strtok only, line 176).\nOverall: refuted", "output_tokens": 800},
  # investigator: revised candidate
  {"call": {"name": "save_behavior_view", "arguments": {"name": "sequence-uri-to-file-name-v2", "content": "@startuml\nClient -> httpd: GET <long uri>\nhttpd -> route: uri (unbounded)\nroute -> route: sprintf(file_name[255], PUBLIC_DIR, uri)\n@enduml"}}, "reasoning": "No truncation; uri is unbounded.", "output_tokens": 6000},
  {"text": "All steps HOLD: main.c:80 char file_name[255]; main.c:81 sprintf(file_name, \"%s%s\", PUBLIC_DIR, uri).\nOverall: confirmed", "output_tokens": 800},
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
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$PORT" 2>/dev/null && break; sleep 0.1; done

set +e
PI_OFFLINE=1 PI_SDK="$REPO/packages/coding-agent/dist/bundle/index.js" node "$HERE/../maxwell.mjs" \
	--cwd "$PICO" --task "$T/task.txt" --out "$T/report.json" --agent-dir "$T/agent" \
	--trajectory "$T/trajectory.json" --state-dir "$T/state" 2> "$T/harness.log"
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
reqs = allreqs[:13]
traj = json.load(open(f"{T}/trajectory.json"))
s = traj["summary"]
window, budget = s["contextWindow"], s["stepBudget"]
fails = []
def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg); cond or fails.append(msg)
check(code == 0, f"harness exited 0 (got {code})")
check(len(allreqs) == 26, f"13 model calls per run (7 explorer build, 3 explorer test, 3 investigator); got {len(allreqs)} for 2 runs")
check(window == 272000 and budget == window, f"per-call limit = model context window from pi's metadata ({window})")
check(all(0 < r["max_output_tokens"] <= 128000 for r in allreqs), "every request sets max_output_tokens <= the model's 128,000 maximum")
check(all(r["input_bytes"] / 3 + r["max_output_tokens"] <= budget for r in allreqs), "estimated input + max_output_tokens <= context window on every request")
check(s["representationBudget"] == 128000 and s["representationTokens"] <= 128000, f"JSON/YAML representation {s['representationTokens']} <= 128,000 tokens")
check(all(r["access_programs"] == {"cyber": "daybreak_blue"} for r in reqs), "every request sends access_programs.cyber = daybreak_blue")
check(all(r["date_in_prompt"] is None and "Current date" not in r["system_text"] for r in allreqs), "no date in any request")
build, inv, tests = reqs[:7], [reqs[7], reqs[10], reqs[12]], [reqs[8], reqs[9], reqs[11]]
check(all(set(r["declared_tools"]) == {"ls", "find", "grep", "read", "save_view"} for r in build + tests), "explorer tools: ls, find, grep, read, save_view only (unchanged while testing)")
check("behavioral/sequence-x" not in traj["views"] and any("Validation failed" in o for o in reqs[6]["tool_outputs"]), "explorer cannot save behavioral views (rejected by the tool schema)")
first = inv[0]["item_types"]
check(first.count("developer:developer") == 1 and first.count("user:user") == 1
      and not any(t in first for t in ("message:assistant", "function_call", "function_call_output", "reasoning")),
      f"first investigator request: only system prompt, tool and the task ({first})")
task = open(f"{T}/task.txt").read()
check(inv[0]["user_texts"] == [task], "first investigator request: the user prompt is the standard task")
check(all(r["declared_tools"] == ["save_behavior_view"] for r in inv), "investigator: save_behavior_view declared on every request, nothing else")
turn_items = ("message:assistant", "function_call", "function_call_output", "reasoning")
check(all(not any(t in r["item_types"] for t in turn_items) for r in inv),
      f"no investigator request carries the run's own turns ({[r['item_types'] for r in inv[1:]]})")
check(all(r["item_types"].count("developer:developer") == 1 and r["user_texts"][0] == task for r in inv), "investigator: one run on one task, the task first")
L1, L2 = inv[1]["user_texts"][1], inv[2]["user_texts"][1]
check(len(inv[1]["user_texts"]) == 2 and L1.startswith("=== BEHAVIORAL DIAGRAMS YOU SAVED") and "[1] sequence-uri-to-file-name-v1 (overall: refuted)" in L1
      and "Overall: refuted" in L1 and "[2]" not in L1, "second call: task + list with v1 and its test result (refuted)")
check("[2] sequence-uri-to-file-name-v2 (overall: confirmed)" in L2 and "Overall: confirmed" in L2 and L2.startswith(L1),
      "third call: list with v1 (refuted) and v2 (confirmed), append-only (the earlier list is a prefix)")
check(all("EXPLORER of the Maxwell" not in r["system_text"] for r in inv), "investigator does not get the explorer prompt")
# Prefix caching
sys_inv = inv[0]["system_text"]
marker = "=== JSON/YAML REPRESENTATION OF THE SYSTEM ===\n"
check(len({r["system_hash"] for r in inv}) == 1, "investigator system prompt identical on every call (cacheable prefix)")
check(len({r["system_hash"] for r in build + tests}) == 1, "explorer system prompt identical while building and testing")
tail = sys_inv.split(marker, 1)[1]
cwd_section = tail[len(traj["representation"].rstrip()):].strip()
check(sys_inv.startswith("You are the INVESTIGATOR") and tail.startswith(traj["representation"].rstrip())
      and cwd_section.startswith("<cwd>") and "pico" not in cwd_section and cwd_section.endswith("maxwell-investigator\n</cwd>"),
      f"investigator system prompt: static instructions, then the representation, then only pi's fixed <cwd> section ({cwd_section!r})")
keys = s["promptCacheKeys"]
check({r["prompt_cache_key"] for r in inv} == {keys["investigator"]} and {r["prompt_cache_key"] for r in build + tests} == {keys["explorer"]}
      and keys["explorer"] != keys["investigator"], f"one stable prompt_cache_key per chain ({keys})")
# Investigator's behavioral diagrams, tested by the explorer
check(all(r["user_texts"][-1].startswith("TEST REQUEST") for r in tests) and "sequence-uri-to-file-name-v1" in reqs[8]["user_texts"][-1],
      "explorer gets each diagram as a test request")
bv = s["behaviorViews"]
check([b["overall"] for b in bv] == ["refuted", "confirmed"] and [b["name"] for b in bv] == ["sequence-uri-to-file-name-v1", "sequence-uri-to-file-name-v2"],
      f"two diagrams saved and tested: {[(b['name'], b['overall']) for b in bv]}")
saved = sorted(f for f in os.listdir(f"{T}/state") if f.startswith("behavioral--"))
check(saved == ["behavioral--01-sequence-uri-to-file-name-v1.puml", "behavioral--02-sequence-uri-to-file-name-v2.puml"], f"diagrams saved as .puml in the state dir ({saved})")
for chain in ("explorer", "investigator"):
    check(s[chain]["violations"] == 0 and s[chain]["maxCallTotal"] <= budget, f"{chain}: max call total {s[chain]['maxCallTotal']} <= {budget}, violations {s[chain]['violations']}")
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
