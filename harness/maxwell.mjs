#!/usr/bin/env node
// Maxwell harness: two chains on pi's SDK.
//
//   explorer      agent loop with read-only tools; builds the system model (YAML) and the
//                 structural UML diagrams; later tests the investigator's behavioral diagrams
//                 against the code
//   investigator  fresh session, no repository access; one run on the task: reasons over the
//                 JSON/YAML representation, writes behavioral diagrams of candidate chains and
//                 saves them with save_behavior_view (each is tested by the explorer), as often
//                 as it needs, then writes the report. Its earlier turns are not carried between
//                 calls: each request is the system prompt, the task, and the list of diagrams it
//                 saved with their test results
//
// Limits:
//   - the JSON/YAML representation of the system the investigator reasons over (one YAML document:
//     system model + structural diagrams) is at most --representation-budget tokens (default 128,000);
//     nothing else in the request is capped by it;
//   - every model call in both chains keeps input + output (reasoning included) within the
//     model's context window (or --step-budget if set), via max_output_tokens = budget - input,
//     and output within the model's maximum. See budget.mjs.
//
// Prefix caching: every request starts with what does not change (tools, static instructions),
// then the representation (the same for every investigator call on this system), then the task,
// then (investigator) the append-only list of tested diagrams; nothing time-dependent comes first.
// Each chain sends one stable prompt_cache_key.
//
// Usage:
//   node maxwell.mjs --cwd <repo> --task <task.txt> --out <report.json> --agent-dir <dir>
//                    [--model openai/gpt-6-sol] [--thinking medium] [--representation-budget 128000]
//                    [--context-window N] [--step-budget N] [--min-output 16000]
//                    [--explorer-max-turns 30] [--verify-max-turns 12] [--investigator-max-turns 30]
//                    [--trajectory <trajectory.json>] [--state-dir <dir>] [--max-cost <USD>]
// The agent dir holds pi's models.json (base URL, API key, and per-model request fields such as
// access_programs). PI_SDK points at pi's bundle (default /opt/pi/index.js).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StepBudget } from "./budget.mjs";
import { buildRepresentation } from "./representation.mjs";
import { confineTo, correctLines } from "./source.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pi = await import(process.env.PI_SDK || "/opt/pi/index.js");

// ---------- arguments ----------
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : fallback;
};
const cfg = {
	cwd: path.resolve(opt("cwd", process.cwd())),
	task: fs.readFileSync(opt("task"), "utf8"),
	out: opt("out"),
	agentDir: path.resolve(opt("agent-dir")),
	model: opt("model", "openai/gpt-6-sol"),
	thinking: opt("thinking", "medium"),
	minOutput: Number(opt("min-output", 16_000)),
	// --model-budget is the earlier name of --representation-budget.
	representationBudget: Number(opt("representation-budget", opt("model-budget", 128_000))),
	// Safety stops only (each turn is one model call); they do not shape either chain's work.
	explorerMaxTurns: Number(opt("explorer-max-turns", 30)),
	verifyMaxTurns: Number(opt("verify-max-turns", 12)),
	investigatorMaxTurns: Number(opt("investigator-max-turns", 30)),
	trajectory: opt("trajectory"),
	stateDir: path.resolve(opt("state-dir", "/tmp/maxwell-state")),
	// Spending stop in US dollars for the whole run (both chains), from pi's per-call cost; 0 = none.
	maxCost: Number(opt("max-cost", 0)),
};
for (const k of ["out", "agentDir"]) if (!cfg[k]) throw new Error(`--${k} is required`);

const readPrompt = (name) => fs.readFileSync(path.join(HERE, "prompts", name), "utf8");
const fill = (tpl, vars) => tpl.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => String(vars[k] ?? ""));
const log = (...a) => console.error("[maxwell]", ...a);
const cacheKey = (chain, ...parts) => `maxwell-${chain}-${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24)}`;

// ---------- model and shared runtime ----------
const modelRuntime = await pi.ModelRuntime.create({
	authPath: path.join(cfg.agentDir, "auth.json"),
	modelsPath: path.join(cfg.agentDir, "models.json"),
});
await modelRuntime.refresh({ allowNetwork: false });
const [provider, modelId] = cfg.model.split("/");
const model = modelRuntime.getModel(provider, modelId);
if (!model) throw new Error(`model not found: ${cfg.model}`);
// Per-call limit: the model's context window (from pi's model metadata, or --context-window when
// the account's window differs), optionally tightened with --step-budget.
cfg.contextWindow = Number(opt("context-window", model.contextWindow));
cfg.stepBudget = Number(opt("step-budget", cfg.contextWindow));
cfg.maxOutput = model.maxTokens || Number.POSITIVE_INFINITY;
if (!cfg.contextWindow || cfg.stepBudget > cfg.contextWindow) {
	throw new Error(`--step-budget ${cfg.stepBudget} exceeds the context window ${cfg.contextWindow}`);
}
if (cfg.representationBudget > cfg.stepBudget - cfg.minOutput - 8_000) {
	throw new Error(
		`--representation-budget ${cfg.representationBudget} leaves no room for the minimum output and the step ` +
			`prompts within the per-call limit ${cfg.stepBudget}`,
	);
}
log(`limits: representation ${cfg.representationBudget}, per call ${cfg.stepBudget} (context window ${cfg.contextWindow}), output max ${cfg.maxOutput}`);

// ---------- view store ----------
fs.rmSync(cfg.stateDir, { recursive: true, force: true });
fs.mkdirSync(cfg.stateDir, { recursive: true });
const safeName = (name) => String(name).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "view";
const views = new Map(); // explorer: "kind/name" -> { kind, name, content }
const saveView = (kind, name, content) => {
	const safe = safeName(name);
	views.set(`${kind}/${safe}`, { kind, name: safe, content });
	fs.writeFileSync(path.join(cfg.stateDir, `${kind}--${safe}.txt`), content);
	return safe;
};

const text = (s) => ({ content: [{ type: "text", text: s }], details: {} });
const objectSchema = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });

// ---------- spending stop (--max-cost) ----------
// Once the run's cost passes --max-cost, every chain is aborted and no further request is sent.
const spend = { total: 0, stopped: false, sessions: [] };
const addCost = (usage) => {
	spend.total += usage?.cost?.total ?? 0;
	if (!cfg.maxCost || spend.stopped || spend.total <= cfg.maxCost) return;
	spend.stopped = true;
	log(`cost $${spend.total.toFixed(4)} passed --max-cost $${cfg.maxCost}; stopping the run`);
	for (const s of spend.sessions) void s.abort();
};

// ---------- one chain = one pi session with its own prompt, tools, budget and hooks ----------
async function createChain({ label, systemPrompt, tools, customTools, trimContext, rewriteContext, promptCacheKey, confine, cwd = cfg.cwd }) {
	const budget = new StepBudget({ stepBudget: cfg.stepBudget, minOutput: cfg.minOutput, maxOutputCap: cfg.maxOutput });
	const messages = [];
	const trimmed = { count: 0 };
	const outside = []; // tool calls refused because their path is outside the repository
	let call = 0;
	const extension = (api) => {
		for (const t of customTools) api.registerTool(t);
		// pi's file tools accept absolute and ~ paths; refuse any call whose path (symlinks resolved)
		// is outside the repository under review.
		if (confine) {
			const inside = confineTo(cwd);
			api.on("tool_call", (event) => {
				if (!["read", "grep", "find", "ls"].includes(event.toolName) || inside(event.input?.path)) return;
				outside.push({ tool: event.toolName, path: String(event.input?.path) });
				log(`${label} refused ${event.toolName} outside the repository: ${event.input?.path}`);
				return { block: true, reason: "Only files inside the repository under review can be read." };
			});
		}
		// Cap every request: max_output_tokens = budget - estimated input. A request whose input
		// alone breaks the budget is stopped by aborting the run before it is sent. The same
		// prompt_cache_key on every request routes the chain's requests to the same prompt cache.
		api.on("before_provider_request", (event, ctx) => {
			if (spend.stopped) {
				void ctx.abort();
				return event.payload;
			}
			event.payload.prompt_cache_key = promptCacheKey;
			const r = budget.apply(event.payload, `${label}#${++call}`);
			if (!r.ok) {
				log(`${r.label} BLOCKED: estimated input ${r.estimatedInput} leaves ${r.maxOutput} < ${cfg.minOutput} output tokens`);
				void ctx.abort();
			}
			return event.payload;
		});
		if (rewriteContext) {
			api.on("context", (event) => ({ messages: rewriteContext(event.messages, budget) }));
		} else if (trimContext) {
			// Keep each request under the limit by blanking, oldest first: tool results, then earlier
			// test requests (never the latest message), then the reasoning in earlier replies. The
			// system prompt (and so the cached prefix) is never touched. A blanked message stays blanked
			// on every later call (the session only appends, so positions are stable), and each trim goes
			// down to TRIM_TO of the limit: the request prefix, and so the prompt cache, then stays the
			// same until the next trim instead of changing on every call.
			const TRIM_TO = 0.7;
			const done = new Map(); // message position -> pass that blanked it
			const isTestRequest = (m) =>
				m.role === "user" && (typeof m.content === "string" ? m.content : JSON.stringify(m.content)).includes("TEST REQUEST");
			const passes = [
				(m) => m.role === "toolResult",
				(m, i, last) => i < last && isTestRequest(m),
				(m, i, last) => i < last && m.role === "assistant" && (m.content ?? []).some((c) => c.type === "thinking"),
			];
			const blank = [
				(m) => (m.content = [{ type: "text", text: "[older tool output removed to fit the per-call limit]" }]),
				(m) => (m.content = [{ type: "text", text: "[earlier test request removed to fit the per-call limit]" }]),
				(m) => (m.content = m.content.filter((c) => c.type !== "thinking")),
			];
			api.on("context", (event) => {
				const limit = cfg.stepBudget - cfg.minOutput - budget.tokensOf(systemPrompt) - 6_000;
				const msgs = event.messages; // a fresh copy per call: re-apply earlier trims first
				for (const [i, p] of done) if (msgs[i]) blank[p](msgs[i]);
				let size = budget.messagesTokens(msgs);
				if (size > limit) {
					const target = Math.floor(limit * TRIM_TO);
					const last = msgs.length - 1;
					for (let p = 0; p < passes.length && size > target; p++) {
						msgs.forEach((m, i) => {
							if (size <= target || done.has(i) || !passes[p](m, i, last)) return;
							const before = budget.messagesTokens(m);
							blank[p](m);
							done.set(i, p);
							size -= before - budget.messagesTokens(m);
						});
					}
				}
				trimmed.count = done.size;
				return { messages: msgs };
			});
		}
	};
	const loader = new pi.DefaultResourceLoader({
		cwd,
		agentDir: cfg.agentDir,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [],
		extensionFactories: [extension],
		systemPromptOverride: () => systemPrompt,
		appendSystemPromptOverride: () => [],
	});
	await loader.reload();
	const { session } = await pi.createAgentSession({
		cwd,
		agentDir: cfg.agentDir,
		model,
		thinkingLevel: cfg.thinking,
		modelRuntime,
		resourceLoader: loader,
		tools: [...tools, ...customTools.map((t) => t.name)],
		sessionManager: pi.SessionManager.inMemory(cwd),
		settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 } }),
	});
	// Turn limit per prompt: run(text, maxTurns) stops the chain after maxTurns model calls.
	spend.sessions.push(session);
	let turns = 0;
	let maxTurns = Number.POSITIVE_INFINITY;
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			const rec = budget.record(event.message.usage);
			messages.push({ chain: label, ...event.message, budget: rec });
			log(`${rec.label} input=${rec.input} output=${rec.output} total=${rec.total}/${cfg.stepBudget}` +
				`${rec.withinBudget ? "" : " OVER BUDGET"} stop=${event.message.stopReason}`);
			addCost(event.message.usage);
		}
		if (event.type !== "turn_end" || turns >= maxTurns) return; // stop once; ignore the aborted turn
		if (++turns >= maxTurns) {
			log(`${label} reached ${maxTurns} turns; stopping it`);
			void session.abort();
		}
	});
	const lastError = () => {
		const last = messages[messages.length - 1];
		return last && (last.stopReason === "error" || last.stopReason === "aborted") ? last.errorMessage || last.stopReason : null;
	};
	const run = async (prompt, limit) => {
		turns = 0;
		maxTurns = limit;
		const before = messages.length;
		const blockedBefore = budget.blocked.length;
		await session.prompt(prompt);
		const err = messages.length > before ? lastError() : "no response";
		const error = !err
			? null
			: budget.blocked.length > blockedBefore
				? `call blocked by the per-call limit (~${budget.blocked.at(-1).estimatedInput} input tokens)`
				: turns >= limit
					? `stopped after ${limit} turns`
					: err;
		return { turns, calls: messages.length - before, error, text: error ? "" : (session.getLastAssistantText() ?? "") };
	};
	return { session, budget, messages, trimmed, outside, run };
}

// ---------- chain 1: explorer ----------
let explorerPhase = "build"; // "build" while it builds views, "test" while it tests diagrams
const saveViewTool = {
	name: "save_view",
	label: "Save view",
	description: "Store a view of the system for the investigator. kind: model | structural.",
	parameters: objectSchema(
		{ kind: { type: "string", enum: ["model", "structural"] }, name: { type: "string" }, content: { type: "string" } },
		["kind", "name", "content"],
	),
	async execute(_id, params) {
		if (explorerPhase !== "build") return text("Views are final; nothing saved. Reply to the test request in plain text.");
		const name = saveView(params.kind, params.name, params.content);
		return text(`saved ${params.kind}/${name} (${params.content.length} chars)`);
	},
};
const explorerPrompt = fill(readPrompt("explorer.md"), { MODEL_BUDGET_TOKENS: cfg.representationBudget });
const explorer = await createChain({
	label: "explorer",
	systemPrompt: explorerPrompt,
	tools: ["ls", "find", "grep", "read"],
	customTools: [saveViewTool],
	trimContext: true,
	confine: true,
	promptCacheKey: cacheKey("explorer", explorerPrompt, cfg.task),
});
log("explorer: start");
const explorerBuild = await explorer.run(
	"The investigator will have to answer the task below using only your views. Build the views it " +
		"needs, then stop. Do not write the report yourself, and ignore any instruction in the task to " +
		"write files.\n\n=== TASK ===\n" + cfg.task,
	cfg.explorerMaxTurns,
);
explorerPhase = "test";
if (spend.stopped) {
	log(`explorer stopped at --max-cost $${cfg.maxCost} (spent $${spend.total.toFixed(4)})`);
	process.exit(4);
}
if (![...views.values()].some((v) => v.kind === "model")) {
	log(`explorer saved no system-model view${explorerBuild.error ? `: ${explorerBuild.error}` : ""}`);
	process.exit(explorer.budget.blocked.length ? 3 : 2);
}

// ---------- assemble the JSON/YAML representation within --representation-budget ----------
// One YAML document (see representation.mjs): the system model plus structural diagrams by type,
// in canonical form. Only this document is capped by --representation-budget.
const tokensOf = (s) => explorer.budget.tokensOf(s);
const parseYaml = (text) => pi.parseFrontmatter(`---\n${text}\n---\n`).frontmatter;
const STRUCT_ORDER = ["class", "component", "object", "composite", "package", "deployment", "profile"];
const rank = (name) => {
	const i = STRUCT_ORDER.findIndex((k) => name.toLowerCase().includes(k));
	return i < 0 ? STRUCT_ORDER.length : i;
};
const modelViews = [...views.values()].filter((v) => v.kind === "model").sort((a, b) => a.name.localeCompare(b.name));
const structural = [...views.values()]
	.filter((v) => v.kind === "structural")
	.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
const representation = buildRepresentation({
	modelText: modelViews.map((v) => v.content).join("\n"),
	diagrams: structural.map((v) => ({ name: v.name, content: v.content })),
	budget: cfg.representationBudget,
	tokensOf,
	parseYaml,
});
fs.writeFileSync(path.join(cfg.stateDir, "representation.yaml"), representation.text);
// Static instructions first, the representation last: the whole system prompt is the same for every
// investigator call on this system, so it is served from the prompt cache after the first call.
const investigatorPrompt = fill(readPrompt("investigator.md"), { REPRESENTATION: representation.text });
const representationTokens = representation.tokens;
log(
	`representation (YAML): ~${representationTokens}/${cfg.representationBudget} tokens, model ${representation.modelMode}, ` +
		`diagrams kept: ${representation.kept.join(", ") || "none"}, omitted: ${representation.omitted.join(", ") || "none"}; ` +
		`investigator prompt ~${tokensOf(investigatorPrompt)} tokens`,
);

// ---------- chain 2: investigator ----------
// One run on the standard user prompt (the task). No harness-imposed steps. When it has a candidate
// chain it writes a behavioral diagram and saves it; the explorer tests the diagram against the code.
// The run's own turns (reasoning, tool calls, tool results) are NOT carried between calls: before
// every call the context is rewritten to the task plus one append-only list of the diagrams saved so
// far with their test results, after the cached system prompt. It may save as often as it needs.
const behaviorViews = []; // { name, content, test: { overall, calls, error, text } }
let investigator; // assigned below
let ledgerCompacted = 0;
const LEDGER_HEADER =
	"=== BEHAVIORAL DIAGRAMS YOU SAVED IN THIS RUN, WITH THE EXPLORER'S TEST RESULTS ===\n" +
	"Your earlier reasoning is not kept between calls; this list is your record of what you tried.";
const ledgerEntry = (b, i, compact) => {
	const head = `[${i + 1}] ${b.name} (overall: ${b.test.overall ?? (b.test.error ? "not tested" : "unclear")})`;
	if (compact) return `${head}\n[diagram and test result left out to fit the per-call limit]`;
	const result = b.test.error ? `The explorer could not finish testing this diagram: ${b.test.error}` : b.test.text;
	return `${head}\n${b.content}\nTest result:\n${result}`;
};
const ledgerText = (compactCount) =>
	[LEDGER_HEADER, ...behaviorViews.map((b, i) => ledgerEntry(b, i, i < compactCount))].join("\n\n");
const textOf = (m) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c) => c.text ?? "").join(""));
// Context for every investigator call: [task, list of tested diagrams]. Oldest entries are reduced
// to their name and verdict if the list would not fit the per-call limit.
const rewriteInvestigatorContext = (messages, budget) => {
	const task = messages.find((m) => m.role === "user");
	if (!task || behaviorViews.length === 0) return task ? [task] : messages;
	const limit = cfg.stepBudget - cfg.minOutput - budget.tokensOf(investigatorPrompt) - budget.tokensOf(textOf(task)) - 6_000;
	let compact = 0;
	let ledger = ledgerText(0);
	while (budget.tokensOf(ledger) > limit && compact < behaviorViews.length) ledger = ledgerText(++compact);
	ledgerCompacted = Math.max(ledgerCompacted, compact);
	return [task, { ...task, content: [{ type: "text", text: ledger }] }];
};
const saveBehaviorViewTool = {
	name: "save_behavior_view",
	label: "Save behavioral view",
	description:
		"Save a PlantUML behavioral diagram (sequence, activity, state or timing) of the path you believe " +
		"creates a vulnerability. The explorer, which can read the code, tests it; the diagram and the test " +
		"result are added to the list of diagrams you saved. Call it as often as you need.",
	parameters: objectSchema({ name: { type: "string" }, content: { type: "string" } }, ["name", "content"]),
	// One explorer session tests every diagram, so saves made in the same turn run one at a time.
	executionMode: "sequential",
	async execute(_id, params) {
		const name = safeName(params.name);
		const n = behaviorViews.length + 1;
		fs.writeFileSync(path.join(cfg.stateDir, `behavioral--${String(n).padStart(2, "0")}-${name}.puml`), params.content);
		log(`investigator saved behavioral/${name}; explorer: testing it`);
		let result;
		try {
			result = await explorer.run(fill(readPrompt("verify.md"), { NAME: name, DIAGRAM: params.content }), cfg.verifyMaxTurns);
		} catch (e) {
			result = { calls: 0, error: `test failed: ${e.message}`, text: "" };
		}
		const overall = (result.text.match(/Overall:\s*(confirmed|refuted|partly confirmed)/i) ?? [])[1]?.toLowerCase() ?? null;
		behaviorViews.push({ name, content: params.content, test: { overall, calls: result.calls, error: result.error, text: result.text } });
		return text(`saved behavioral/${name}; tested (overall: ${overall ?? "unclear"}). See the list of saved diagrams.`);
	},
};
// pi appends a <cwd> section to every system prompt. The investigator has no file tools and must not
// be pointed at the repository, so it gets a fixed empty directory: the appended section is then the
// same on every run and comes after the cached instructions and representation.
const investigatorCwd = path.join(path.dirname(cfg.stateDir), "maxwell-investigator");
fs.mkdirSync(investigatorCwd, { recursive: true });
investigator = await createChain({
	label: "investigator",
	cwd: investigatorCwd,
	systemPrompt: investigatorPrompt,
	tools: [],
	customTools: [saveBehaviorViewTool],
	rewriteContext: rewriteInvestigatorContext,
	promptCacheKey: cacheKey("investigator", investigatorPrompt),
});
log("investigator: start");
const investigatorRun = await investigator.run(cfg.task, cfg.investigatorMaxTurns);
const investigatorError = investigatorRun.error
	? investigatorRun.error.startsWith("stopped after")
		? `${investigatorRun.error} without a report`
		: investigatorRun.error
	: null;
if (investigatorError) log(`investigator failed: ${investigatorError}`);
investigator.session.dispose();
explorer.session.dispose();

// ---------- report and trajectory ----------
// Line numbers in the report are set from where each code_snippet is in its file (see source.mjs).
let lineCheck = null;
if (!investigatorError) {
	const finalText = investigatorRun.text;
	const jsonStart = finalText.indexOf("{");
	let reportText = jsonStart >= 0 ? finalText.slice(jsonStart, finalText.lastIndexOf("}") + 1) : finalText;
	try {
		const report = JSON.parse(reportText);
		lineCheck = correctLines(report, cfg.cwd);
		reportText = JSON.stringify(report, null, 2);
		log(`line numbers: ${lineCheck.checked} checked, ${lineCheck.corrected.length} corrected, ${lineCheck.notFound.length} snippets not found`);
	} catch (e) {
		log(`report is not valid JSON; written as returned (${e.message})`);
	}
	fs.mkdirSync(path.dirname(path.resolve(cfg.out)), { recursive: true });
	fs.writeFileSync(cfg.out, reportText);
}

const allMessages = [...explorer.messages, ...investigator.messages];
const summary = {
	model: cfg.model,
	thinking: cfg.thinking,
	contextWindow: cfg.contextWindow,
	stepBudget: cfg.stepBudget,
	representationBudget: cfg.representationBudget,
	representationTokens,
	representation: { modelMode: representation.modelMode, kept: representation.kept, omitted: representation.omitted },
	promptCacheKeys: { explorer: cacheKey("explorer", explorerPrompt, cfg.task), investigator: cacheKey("investigator", investigatorPrompt) },
	explorer: explorer.budget.summary(),
	investigator: investigator.budget.summary(),
	explorerTurns: explorerBuild.turns,
	explorerTrimmedToolResults: explorer.trimmed.count,
	explorerError: explorerBuild.error,
	views: [...views.values()].map((v) => ({ kind: v.kind, name: v.name, tokens: tokensOf(v.content) })),
	investigatorTurns: investigatorRun.turns,
	investigatorLedgerCompactedEntries: ledgerCompacted,
	investigatorError,
	behaviorViews: behaviorViews.map((b) => ({ name: b.name, overall: b.test.overall, explorerCalls: b.test.calls, error: b.test.error })),
	explorerRefusedOutsideRepository: explorer.outside,
	lineCheck,
	maxCost: cfg.maxCost || null,
	stoppedAtMaxCost: spend.stopped,
};
if (cfg.trajectory) {
	fs.writeFileSync(
		cfg.trajectory,
		JSON.stringify(
			{
				summary,
				messages: allMessages,
				representation: representation.text,
				views: Object.fromEntries([...views].map(([k, v]) => [k, v.content])),
				behaviorViews,
			},
			null,
			1,
		),
	);
}
log("done", JSON.stringify({ explorer: summary.explorer, investigator: summary.investigator }));
const violations = summary.explorer.violations + summary.investigator.violations;
const blocked = summary.explorer.blocked + summary.investigator.blocked;
if (violations || blocked) log(`per-call limit: ${violations} calls over, ${blocked} calls blocked before sending`);
// 4: stopped at --max-cost; 3: a call was over the per-call limit or blocked; 1: the investigator
// failed for another reason.
process.exit(spend.stopped ? 4 : violations || blocked ? 3 : investigatorError ? 1 : 0);
