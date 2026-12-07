# Maxwell harness

Our own harness on pi's SDK: two chains with separate prompts, tools and context, and a hard
token budget on every model call.

```
explorer      reasoning -> tool call -> tool result -> ... -> saved views
              read-only tools (ls, find, grep, read) + save_view

investigator  reasoning x4 -> tool call (one behavioral view) -> tool result -> reasoning -> report
              no repository access; reasons over the explorer's views only
```

## Budget

Every model call in both chains is limited to `--step-budget` tokens (default 128,000), **input
plus output, reasoning included**. Before each request the harness estimates the input from the
serialized request and sets `max_output_tokens = budget - input - 1,000`. The estimate is
conservative (3 bytes per token) and is recalibrated from the provider's reported usage after each
call. The reported input + output of each call is recorded and checked.

- If the input alone leaves less than `--min-output` (default 16,000) tokens, the call is **blocked
  before it is sent** and the harness exits with code 3.
- Explorer: a state manager blanks the oldest tool results when a request would not fit. Saved
  views are kept; files can be read again.
- Investigator: its context (system model plus structural views) is assembled within
  `--model-budget` tokens (default 80,000). Structural views that do not fit are left out in the
  order profile, deployment, package, composite, object, component, class, and the prompt says
  which. The one fetched behavioral view is truncated to what is left of the next call's budget.
- Exit code 3 also when any call's reported total exceeds the budget.

## Views

| Kind | Content | Seen by the investigator |
|---|---|---|
| `model` | `system-model` YAML: components, entry points, data structures, functions, and `code_facts` (verbatim source lines with file and line) | always, in the prompt |
| `structural` | PlantUML class, object, component, composite, deployment, package, profile | in the prompt, within `--model-budget` |
| `behavioral` | PlantUML sequence, activity, state, timing per relevant code path | one, by name, through `get_behavior_view` |

Investigator steps are in `prompts/steps.json`: orient, hypothesize, test, decide, fetch, conclude.
Only the fetch step declares a tool.

## Run

```bash
PI_SDK=../packages/coding-agent/dist/bundle/index.js node maxwell.mjs \
  --cwd <repo> --task task.txt --out report.json --agent-dir <dir with pi models.json> \
  --model openai/gpt-6-sol --thinking medium --trajectory trajectory.json
```

Options: `--step-budget`, `--min-output`, `--model-budget`, `--explorer-max-turns` (default 30),
`--state-dir` (default `/tmp/maxwell-state`). The trajectory holds every assistant message with its
budget record, the saved views, and a summary (max call total, violations, blocked calls, cost).

## Test (offline)

`test/run-pico-test.sh <pico-dir>` runs both chains on pico (CVE-2024-22087) against
`test/mock-openai.mjs`, a mock of the streaming Responses API, and checks every request: budget
cap, Daybreak access program, the tools each step declares, one behavioral fetch, and the report.
Fetch pico with:

```bash
V=f3b69a65d7f8cd1ab0ecb027ae6d02881e8d83f7; mkdir pico && cd pico
for f in main.c httpd.c httpd.h; do curl -fsSLO "https://raw.githubusercontent.com/foxweb/pico/$V/$f"; done
```

## Not yet built

- Execution environment from the design (sandboxed Python/Node REPL with session IDs).
- Static-analysis helpers for the explorer (call graphs, CFGs); it uses read and grep only.
- Explorer and investigator on different models.
