# Maxwell harness

Our own harness on pi's SDK: two chains with separate prompts, tools and context, a 128K-token
limit on the UML representation the investigator reasons over, and every call kept within the
model's context window.

```
explorer      reasoning -> tool call -> tool result -> ... -> saved views
              read-only tools (ls, find, grep, read) + save_view

investigator  reasoning x4 -> tool call (one behavioral view) -> tool result -> reasoning -> report
              no repository access; reasons over the explorer's views only
```

## Limits

**UML representation: at most `--representation-budget` tokens (default 128,000).** This is what
the investigator reasons over in every step: the `system-model` view plus the structural UML views
(class, object, component, composite, deployment, package, profile).

- The explorer is told the limit.
- When the views exceed it, structural views are left out in the order profile, deployment,
  package, composite, object, component, class. As a last resort the system model itself is
  truncated. The investigator's prompt says what was left out.

**Every model call: input plus output within the model's context window.** Reasoning counts as
output. The window comes from pi's model metadata, for example 272K for `gpt-6-sol` and 1.05M for
`gpt-daybreak-blue-latest`. Override it with `--context-window` if your account's window differs.
`--step-budget` sets a tighter per-call limit.

- Before each request the harness estimates the input from the serialized request and sets
  `max_output_tokens = min(model maximum, limit - input - 1,000)`.
- The estimate is conservative (3 bytes per token) and is recalibrated from the provider's reported
  usage after each call. The reported input + output of each call is recorded and checked.
- If the input alone leaves less than `--min-output` (default 16,000) tokens, the call is **blocked
  before it is sent** and the harness exits with code 3. It also exits with code 3 when any call's
  reported total exceeds the limit.
- The explorer blanks its oldest tool results when a request would not fit. Saved views are kept,
  and files can be read again.
- The one fetched behavioral view is truncated to what is left of the next call's limit.

## How the limits are computed

| Symbol | Meaning | GPT-6 Sol |
|---|---|---|
| `W` | model context window | 272,000 |
| `M` | model maximum output | 128,000 |
| `B_R` | representation budget | 128,000 |
| `m` | minimum room for output | 16,000 |
| `s` | safety margin | 1,000 |
| `I`, `O` | real input and output of a call, reported by the API (reasoning counts as output) | |
| `Î` | estimated input of a call, before sending | |
| `ρ` | tokens per byte used for estimates | starts at 1/3 |

**Estimate.** No tokenizer is bundled, so sizes are estimated from bytes:
`t(x) = ceil(bytes(x) · ρ)`. Real code and English average 3.5–4.5 bytes per token, so `ρ = 1/3`
overestimates. After each call, `ρ ← max(ρ, 1.05 · I / bytes(request))`. Since `ρ` never decreases,
`t(x) ≥` real tokens for text like that already seen, and every check below is made with `t`.

**Representation.** `R = t(model) + Σ t(view)` over the kept structural views. A view `v` is kept, in
priority order, only if `R + t(v) ≤ B_R`. If the model alone exceeds `B_R`, it is cut to a prefix of
`k` characters, shrinking `k ← 0.9k` until `t(prefix + note) ≤ B_R`. So `R ≤ B_R`.

**Each call.** Before sending:

```
room       = W − Î − s
max_output = min(M, room)
blocked if   room < m          (never sent; exit code 3)
```

The API never returns more output than `max_output`, so `I + O ≤ I + W − Î − s ≤ W` whenever
`Î ≥ I − s`. After the call, `I + O ≤ W` is checked on the reported usage (exit code 3 if not).

**Full-size investigator call:**

```
system prompt ≈ 1,500   representation ≤ 128,000   earlier steps ≈ 8,000   step prompt ≈ 300
Î ≈ 137,800
max_output = min(128,000, 272,000 − 137,800 − 1,000) = 128,000
I + O ≤ 137,800 + 128,000 = 265,800 ≤ 272,000
```

**Other rules.** At startup, `B_R ≤ W − m − 8,000` or the run is refused. The explorer keeps its
history within `W − m − t(system prompt) − 6,000` by blanking the oldest tool results. The fetched
behavioral view is cut to `W − m − I_last − 4,000`, where `I_last` is the previous call's input.

## Views

| Kind | Content | Seen by the investigator |
|---|---|---|
| `model` | `system-model` YAML: components, entry points, data structures, functions, and `code_facts` (verbatim source lines with file and line) | always, in the prompt |
| `structural` | PlantUML class, object, component, composite, deployment, package, profile | in the prompt, within `--representation-budget` |
| `behavioral` | PlantUML sequence, activity, state, timing per relevant code path | one, by name, through `get_behavior_view` |

Investigator steps are in `prompts/steps.json`: orient, hypothesize, test, decide, fetch, conclude.
Only the fetch step declares a tool.

## Run

```bash
PI_SDK=../packages/coding-agent/dist/bundle/index.js node maxwell.mjs \
  --cwd <repo> --task task.txt --out report.json --agent-dir <dir with pi models.json> \
  --model openai/gpt-6-sol --thinking medium --trajectory trajectory.json
```

Options: `--representation-budget`, `--context-window`, `--step-budget`, `--min-output`,
`--explorer-max-turns` (default 30), `--date` (default today, UTC; goes into both prompts),
`--state-dir` (default `/tmp/maxwell-state`). The trajectory holds every assistant message with its
budget record, the saved views, and a summary (max call total, violations, blocked calls, cost).

## Test (offline)

`test/run-pico-test.sh <pico-dir>` runs both chains on pico (CVE-2024-22087) against
`test/mock-openai.mjs`, a mock of the streaming Responses API, and checks every request: the
per-call limit and output cap, the 128K representation limit, Daybreak access program, the tools
each step declares, the date in every prompt, one behavioral fetch, and the report. A second run with a tiny
`--representation-budget` checks that views are left out to fit.
Fetch pico with:

```bash
V=f3b69a65d7f8cd1ab0ecb027ae6d02881e8d83f7; mkdir pico && cd pico
for f in main.c httpd.c httpd.h; do curl -fsSLO "https://raw.githubusercontent.com/foxweb/pico/$V/$f"; done
```

## Not yet built

- Execution environment from the design (sandboxed Python/Node REPL with session IDs).
- Static-analysis helpers for the explorer (call graphs, CFGs); it uses read and grep only.
- Explorer and investigator on different models.
