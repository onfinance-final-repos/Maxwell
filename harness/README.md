# Maxwell harness

Our own harness on pi's SDK: two chains with separate prompts, tools and context. The investigator
reasons over one **JSON/YAML representation of the system**, capped at 128K tokens; the rest of
each request and the output can use the model's full context window.

```
explorer      reasoning -> tool call -> tool result -> ... -> saved views
              read-only tools (ls, find, grep, read) + save_view

investigator  one run on the task: reasoning -> tool calls (behavioral diagrams, as often as
              needed) -> reasoning -> report. No harness-imposed steps; no repository access;
              reasons over the JSON/YAML representation and the diagrams it fetches
```

Each investigator request carries only: our system prompt (with the JSON/YAML representation and
the date), the small tool list (`get_behavior_view`), and the standard user prompt (the task). Within
the run, later requests add the model's own reasoning, tool calls and tool results, which it needs to
continue. There are no earlier chats, step prompts or skill snippets. The system prompt describes
what a vulnerability chain is and the rules for the report; it does not prescribe steps.

## Limits

**JSON/YAML representation of the system: at most `--representation-budget` tokens (default
128,000).** This is the only part of the request with this limit. It is one YAML document, built
by `representation.mjs` from the explorer's views and parsed before use, so it is always valid
YAML:

```yaml
# JSON/YAML representation of the system under review, built by the Maxwell explorer.
system_model:            # the explorer's system-model view: components, entry points,
  components: [...]      # data structures, functions, code_facts (exact source lines)
  code_facts: [...]
diagrams:                # structural PlantUML diagrams by type
  "class": |2-
    @startuml ... @enduml
  "component": |2-
    @startuml ... @enduml
omitted: []              # what was left out to fit the limit
```

- The explorer is told the limit.
- Diagrams are kept in priority order (class, component, object, composite, package, deployment,
  profile), each only if the whole document, `omitted` list included, still fits. A large diagram
  can therefore be left out while a smaller, lower-priority one is kept.
- If the model alone does not fit, a prefix of it is kept under `system_model_truncated` and every
  diagram is left out. If the model is not a valid YAML mapping, it is kept as text under
  `system_model_text`. `omitted` records what was left out in every case.
- Behavioral diagrams are not part of the representation: the investigator fetches them with its
  tool, as often as it needs, each limited by what is left of the next call.
- Saved as `representation.yaml` in the state directory and in the trajectory.

**Every model call: input plus output within the model's context window.** Reasoning counts as
output. The window comes from pi's model metadata, for example 272K for `gpt-6-sol` and 1.05M for
`gpt-daybreak-blue-latest`. Override it with `--context-window` if your account's window differs.
`--step-budget` sets a tighter per-call limit.

- Before each request the harness estimates the input from the serialized request and sets
  `max_output_tokens = min(model maximum, limit - input - 1,000)`.
- The estimate is conservative (3 bytes per token) and is recalibrated from the provider's reported
  usage after each call. The reported input + output of each call is recorded and checked.
- If the input alone leaves less than `--min-output` (default 16,000) tokens, the call is **blocked
  before it is sent** and the harness exits with code 3, in either chain. It also exits with code 3
  when any call's reported total exceeds the limit. A blocked investigator step writes the
  trajectory with the error and no report.
- The explorer blanks its oldest tool results when a request would not fit. Saved views are kept,
  and files can be read again.
- Each fetched behavioral view is truncated to what is left of the next call's limit, and the
  investigator, like the explorer, blanks its oldest tool results when a request would not fit.
- `--investigator-max-turns` (default 30) is a safety stop on runaway runs; it does not shape the
  investigation. A run stopped this way exits with code 1 and no report.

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

**Representation.** `R = t(document)`, the estimate of the whole YAML document (header, model,
kept diagrams and `omitted` list). A diagram is kept, in priority order, only if the document with
it still has `R ≤ B_R`. If the model alone exceeds `B_R`, a prefix of `k` characters is kept,
shrinking `k ← 0.9k` until the document fits. So `R ≤ B_R`.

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
system prompt ≈ 1,500   representation ≤ 128,000   task ≈ 300   earlier turns in the run ≈ 8,000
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
| `model` | `system-model` YAML: components, entry points, data structures, functions, and `code_facts` (verbatim source lines with file and line) | as `system_model` in the representation |
| `structural` | PlantUML class, object, component, composite, deployment, package, profile | under `diagrams` in the representation, within `--representation-budget` |
| `behavioral` | PlantUML sequence, activity, state, timing per relevant code path | by name, through `get_behavior_view`, as often as needed |

The investigator's prompt is `prompts/investigator.md`; the explorer's is `prompts/explorer.md`.

## Run

```bash
PI_SDK=../packages/coding-agent/dist/bundle/index.js node maxwell.mjs \
  --cwd <repo> --task task.txt --out report.json --agent-dir <dir with pi models.json> \
  --model openai/gpt-6-sol --thinking medium --trajectory trajectory.json
```

Options: `--representation-budget`, `--context-window`, `--step-budget`, `--min-output`,
`--explorer-max-turns` and `--investigator-max-turns` (default 30 each), `--date` (default today, UTC; goes into both prompts),
`--state-dir` (default `/tmp/maxwell-state`). The trajectory holds every assistant message with its
budget record, the saved views, and a summary (max call total, violations, blocked calls, cost).

## Test (offline)

Both scripts run against `test/mock-openai.mjs`, a mock of the streaming Responses API that records
every request.

- `test/run-pico-test.sh <pico-dir>`: both chains on pico (CVE-2024-22087). Checks every request
  (per-call limit and output cap, Daybreak access program, the date, the tools each step declares),
  that the representation is one valid YAML document within 128K with `system_model`, `diagrams`
  and `omitted`, that the first investigator request holds only the system prompt, the tool and the
  task (no earlier chats or tool calls), two behavioral fetches in one run, and the report. A second run with a tiny
  `--representation-budget` checks that diagrams are left out and the model truncated, and that the
  document is still valid YAML.
- `test/run-edge-tests.sh <pico-dir>`: explorer trimming under a 20K per-call limit; a task larger
  than the limit blocked with zero requests sent (exit 3); an investigator call blocked when its own
  reasoning across many fetches outgrows the limit (exit 3, trajectory kept, no report); a run
  stopped by `--investigator-max-turns` (exit 1, no report); invalid limits refused at startup; and
  the `representation.mjs` unit tests (`test/representation.test.mjs`).

Fetch pico with:

```bash
V=f3b69a65d7f8cd1ab0ecb027ae6d02881e8d83f7; mkdir pico && cd pico
for f in main.c httpd.c httpd.h; do curl -fsSLO "https://raw.githubusercontent.com/foxweb/pico/$V/$f"; done
```

## Not yet built

- Execution environment from the design (sandboxed Python/Node REPL with session IDs).
- Static-analysis helpers for the explorer (call graphs, CFGs); it uses read and grep only.
- Explorer and investigator on different models.
