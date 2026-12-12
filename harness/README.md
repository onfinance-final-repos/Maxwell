# Maxwell harness

Our own harness on pi's SDK: two chains with separate prompts, tools and context. The investigator
reasons over one **JSON/YAML representation of the system**, capped at 128K tokens; the rest of
each request and the output can use the model's full context window.

```
explorer      reasoning -> tool call -> tool result -> ... -> saved views (model + structural UML)
              read-only tools (ls, find, grep, read) + save_view
              later: tests each behavioral diagram the investigator saves, against the code

investigator  one run on the task: reasoning -> save_behavior_view (a behavioral diagram of the
              path it believes creates a vulnerability; the explorer tests it) -> next call sees
              the list of tested diagrams -> ... as often as needed -> report.
              No harness-imposed steps; no repository access; earlier turns not carried
```

Each investigator request carries only: our system prompt (static instructions, then the JSON/YAML
representation), the small tool list (`save_behavior_view`), the standard user prompt (the task),
and, once it has saved a diagram, one list of every diagram it saved in this run with the
explorer's test result for each. **The run's own turns are not carried**: before every call the
harness rewrites the context (pi's `context` hook) to just the task and that list, so no earlier
reasoning, tool call or tool result reaches the model. There is also no date, no earlier chats, no
step prompts and no skill snippets. The system prompt describes what a vulnerability chain is and
the rules for the report, tells the model that the list is its record, and does not prescribe steps.

**Behavioral diagrams come from the investigator.** When it has a candidate chain, it writes a
PlantUML sequence, activity, state or timing diagram of how the vulnerability is created and calls
`save_behavior_view`. The harness saves the diagram (`behavioral--NN-<name>.puml` in the state
directory) and sends it to the explorer session, which still has its context and its read-only
tools, as a test request (`prompts/verify.md`). The explorer checks each step against the code and
replies HOLDS / DOES NOT HOLD / CANNOT TELL with file and line, ending with `Overall: confirmed`,
`refuted` or `partly confirmed`. The diagram and that reply are appended to the investigator's list
of tested diagrams, which is what its next call sees. The investigator can revise and save again as
often as it needs. The explorer cannot save views while testing.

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
- Behavioral diagrams are not part of the representation: the investigator writes them and the
  explorer tests them (see above).
- Saved as `representation.yaml` in the state directory and in the trajectory.

**Every model call: input plus output within the model's context window.** Reasoning counts as
output. The window comes from pi's model metadata, for example 272K for `gpt-6-sol` and 1.05M for
`gpt-daybreak-blue-latest`. Override it with `--context-window` if your account's window differs.
`--step-budget` sets a tighter per-call limit.

- Before each request the harness estimates the input from the serialized request and sets
  `max_output_tokens = min(model maximum, limit - input - 1,000)`.
- The estimate is conservative (3 bytes per token) and is recalibrated from the provider's reported
  usage after each call. Encrypted reasoning passed back to the API is counted at 40 bytes per
  token: the API bills it at about its reasoning-token count (2,700 encrypted bytes measured as ~35
  input tokens), and counting it as text made long explorer histories look twice their size. The
  reported input + output of each call is recorded and checked.
- If the input alone leaves less than `--min-output` (default 16,000) tokens, the call is **blocked
  before it is sent** and the harness exits with code 3, in either chain. It also exits with code 3
  when any call's reported total exceeds the limit. A blocked investigator step writes the
  trajectory with the error and no report.
- The explorer blanks, oldest first, its tool results, then its earlier test requests (never the
  latest), then the reasoning in its earlier replies, when a request would not fit. Each trim goes
  down to 70% of the limit, and a blanked message stays blanked on every later call, so the request
  prefix (and the prompt cache) only changes at a trim. Re-trimming on every call had made each
  later call a cache miss: in one real run, 37 calls at ~125K tokens were written to the cache
  again ($0.31 each instead of ~$0.03). Saved views are kept, and files can be read again.
- The investigator's list of tested diagrams is kept within what is left of each call: if it would
  not fit, its oldest entries are reduced to their name and verdict.
- Safety stops on runaway runs, which do not shape the work: `--investigator-max-turns` (default
  30; a run stopped this way exits with code 1 and no report), `--explorer-max-turns` (default 30,
  building views) and `--verify-max-turns` (default 12, per test; the investigator is told when a
  test did not finish).

## Prefix caching

OpenAI serves the part of a request that exactly matches the start of an earlier request from its
prompt cache, at a lower price. Everything after the first difference is processed again. The
harness keeps the longest possible prefix identical:

- **Order of each investigator request:** tool list, then the system prompt (static instructions,
  identical for every run; then the representation, identical for every call on this system), then
  the task, then the list of tested diagrams, which only grows at its end, so the earlier part of it
  is also served from the cache. The run's own turns are not sent. pi appends a `<cwd>` section to
  every system prompt; the
  investigator gets a fixed empty directory (`maxwell-investigator` next to the state directory), so
  that section never names the repository.
- **Nothing time-dependent before the representation:** no date, no token counts. The only list that
  varies, `omitted`, is the last key of the YAML.
- **Same content, same text:** the explorer's model is parsed and re-emitted as canonical YAML: the
  top-level keys `components`, `entry_points`, `data_structures`, `functions`, `code_facts` first,
  every other key sorted, one quoting style. The rewrite is checked to keep every value exactly (if
  not, the explorer's text is used). Diagrams are in a fixed order.
- **One cache route per chain:** each chain sends a stable `prompt_cache_key`: a hash of the
  investigator's system prompt, or of the explorer's prompt and the task. Both are in the trajectory
  summary.
- **The explorer's prefix** (its prompt, the task and its own history) is also kept when it tests
  diagrams: the test requests are added to the same session, and its tool list does not change.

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
`t(x) = ceil(bytes(x) · ρ)`, where encrypted reasoning counts as `3/40` of its bytes. Real code and
English average 3.5–4.5 bytes per token, so `ρ = 1/3` overestimates. After each call, `ρ ← max(ρ, 1.05 · I / bytes(request))`. Since `ρ` never decreases,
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
history within `W − m − t(system prompt) − 6,000` by blanking old content (see Limits). The
investigator's list of tested diagrams is kept within `W − m − t(system prompt) − t(task) − 6,000`
by reducing its oldest entries to name and verdict.

## Views

| Kind | Content | Seen by the investigator |
|---|---|---|
| `model` | `system-model` YAML: components, entry points, data structures, functions, and `code_facts` (verbatim source lines with file and line) | as `system_model` in the representation |
| `structural` | PlantUML class, object, component, composite, deployment, package, profile | under `diagrams` in the representation, within `--representation-budget` |
| behavioral (investigator) | PlantUML sequence, activity, state, timing of a candidate chain, written by the investigator | sent with `save_behavior_view`; the explorer's test result comes back |

The explorer cannot save behavioral views (its `save_view` accepts `model` and `structural` only).
Prompts: `prompts/explorer.md`, `prompts/investigator.md`, and `prompts/verify.md` for test requests.

## Source files

- **The explorer reads only the repository under review.** pi's `read`, `grep`, `find` and `ls`
  accept absolute, `~` and `file://` paths, so a `tool_call` hook resolves each call's path the way
  pi does (symlinks included) and refuses any outside `--cwd`. Refused calls are listed in the
  trajectory summary (`explorerRefusedOutsideRepository`). `source.mjs` (`confineTo`).
- **Line numbers in the report come from the code.** pi's `read` output has no line numbers, so
  models copy code exactly but often miscount its line. Before the report is written, each step's
  `start_line_number` is set to where its `code_snippet` is in the file (the nearest match if it
  appears more than once; `end_line_number` moves with it). A path written relative to a
  subdirectory (`api/router.py` for `src/pkg/api/router.py`) is completed when exactly one file ends
  with it, or exactly one such file holds the snippet (`lineCheck.pathsCompleted`). Snippets that
  are not found are left as written and listed in `lineCheck.notFound`. `source.mjs` (`correctLines`).
- **Diagrams saved in the same turn are tested one after the other** (`save_behavior_view` runs
  sequentially), since one explorer session tests them all; each gets its own number.

## Run

```bash
PI_SDK=../packages/coding-agent/dist/bundle/index.js node maxwell.mjs \
  --cwd <repo> --task task.txt --out report.json --agent-dir <dir with pi models.json> \
  --model openai/gpt-6-sol --thinking medium --trajectory trajectory.json
```

Options: `--representation-budget`, `--context-window`, `--step-budget`, `--min-output`,
`--explorer-max-turns`, `--verify-max-turns`, `--investigator-max-turns`, `--state-dir` (default
`/tmp/maxwell-state`), `--max-cost` (US dollars for the whole run, from pi's per-call cost; once
passed, both chains are aborted, nothing more is sent, exit 4). The trajectory holds every assistant message with its budget record, the
representation, the explorer's views, each behavioral diagram with its test result, and a summary
(max call total, violations, blocked calls, cost, cache keys, each diagram's verdict, refused
outside reads, line-number corrections).

## Test (offline)

Both scripts run against `test/mock-openai.mjs`, a mock of the streaming Responses API that records
every request.

- `test/run-pico-test.sh <pico-dir>`: both chains on pico (CVE-2024-22087). Checks every request
  (per-call limit and output cap, Daybreak access program, no date, the tools each chain declares);
  that the explorer cannot save behavioral views; that the representation is one valid YAML document
  within 128K with `system_model`, `diagrams` and `omitted`; that the first investigator request holds
  only the system prompt, the tool and the task; that the investigator saves two diagrams in one run,
  each is sent to the explorer as a test request, and no later investigator request carries the
  run's own turns: each is the task plus the list of tested diagrams (v1 refuted, then v1 and v2
  confirmed), append-only; prefix caching (each chain's system prompt identical on every call, static
  instructions before the representation, one stable `prompt_cache_key` per chain); and the report.
  A second run with a tiny `--representation-budget` checks that diagrams are left out and the model
  truncated, and that the document is still valid YAML.
- `test/run-edge-tests.sh <pico-dir>`: explorer trimming under a 20K per-call limit; a task larger
  than the limit blocked with zero requests sent (exit 3); long reasoning on every save not reaching
  later requests; tested diagrams too large for the per-call limit (investigator list reduced, explorer
  trims its earlier test requests, no call over the limit); a run stopped by
  `--investigator-max-turns` (exit 1, no report); an explorer test that runs out of turns (the
  investigator is told, the run continues); the explorer trying to save a view while testing
  (refused); two diagrams saved in one response (tested in turn, numbered 01 and 02, both kept);
  the explorer reading outside the repository with absolute, `../`, `~` and `grep` paths (refused,
  the file never reaches the model); report line numbers corrected from the snippets; `--max-cost`
  stopping the run (exit 4, nothing sent after the stop); explorer trims that persist and are not
  repeated on every call; invalid limits
  refused at startup; and the unit tests for `representation.mjs` (`test/representation.test.mjs`,
  including canonical YAML: equivalent models give a byte-identical document and every value
  survives exactly), `source.mjs` (`test/source.test.mjs`) and `budget.mjs` (`test/budget.test.mjs`).

Fetch pico with:

```bash
V=f3b69a65d7f8cd1ab0ecb027ae6d02881e8d83f7; mkdir pico && cd pico
for f in main.c httpd.c httpd.h; do curl -fsSLO "https://raw.githubusercontent.com/foxweb/pico/$V/$f"; done
```

## Not yet built

- Execution environment from the design (sandboxed Python/Node REPL with session IDs).
- Static-analysis helpers for the explorer (call graphs, CFGs); it uses read and grep only.
- Explorer and investigator on different models.
