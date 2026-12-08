#!/usr/bin/env node
// Maxwell harness: two chains on pi's SDK.
//
//   explorer      agent loop with read-only tools; builds the system model (YAML) and UML views
//   investigator  fresh session, no repository access; one run on the task: reasons over the
//                 JSON/YAML representation, fetches behavioral diagrams as often as it needs,
//                 then writes the report
//
// Limits:
//   - the JSON/YAML representation of the system the investigator reasons over (one YAML document:
//     system model + structural diagrams) is at most --representation-budget tokens (default 128,000);
//     nothing else in the request is capped by it;
//   - every model call in both chains keeps input + output (reasoning included) within the
//     model's context window (or --step-budget if set), via max_output_tokens = budget - input,
//     and output within the model's maximum. See budget.mjs.
//
// Usage:
//   node maxwell.mjs --cwd <repo> --task <task.txt> --out <report.json> --agent-dir <dir>
//                    [--model openai/gpt-6-sol] [--thinking medium] [--representation-budget 128000]
//                    [--context-window N] [--step-budget N] [--min-output 16000] [--explorer-max-turns 30]
//                    [--investigator-max-turns 30]
//                    [--trajectory <trajectory.json>] [--state-dir <dir>] [--date YYYY-MM-DD]
// The agent dir holds pi's models.json (base URL, API key, and per-model request fields such as
// access_programs). PI_SDK points at pi's bundle (default /opt/pi/index.js).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StepBudget } from "./budget.mjs";
import { buildRepresentation } from "./representation.mjs";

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
	explorerMaxTurns: Number(opt("explorer-max-turns", 30)),
	// Safety stop only (each turn is one model call); the investigator's flow is not prescribed.
	investigatorMaxTurns: Number(opt("investigator-max-turns", 30)),
	trajectory: opt("trajectory"),
	stateDir: path.resolve(opt("state-dir", "/tmp/maxwell-state")),
	// The date goes into both chains' system prompts, as in the harness design. Pass --date to make
	// a run reproducible; the default is today's date in UTC.
	date: opt("date", new Date().toISOString().slice(0, 10)),
};
if (!/^\d{4}-\d{2}-\d{2}$/.test(cfg.date)) throw new Error(`--date must be YYYY-MM-DD, got ${cfg.date}`);
for (const k of ["out", "agentDir"]) if (!cfg[k]) throw new Error(`--${k} is required`);

const readPrompt = (name) => fs.readFileSync(path.join(HERE, "prompts", name), "utf8");
const fill = (tpl, vars) => tpl.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => String(vars[k] ?? ""));
const log = (...a) => console.error("[maxwell]", ...a);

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

// ---------- view store (explorer writes, investigator reads) ----------
fs.rmSync(cfg.stateDir, { recursive: true, force: true });
fs.mkdirSync(cfg.stateDir, { recursive: true });
const KINDS = ["model", "structural", "behavioral"];
const views = new Map(); // "kind/name" -> { kind, name, content }
const saveView = (kind, name, content) => {
	const safe = name.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
	views.set(`${kind}/${safe}`, { kind, name: safe, content });
	fs.writeFileSync(path.join(cfg.stateDir, `${kind}--${safe}.txt`), content);
	return safe;
};

const text = (s) => ({ content: [{ type: "text", text: s }], details: {} });
const objectSchema = (props, required) => ({ type: "object", properties: props, required, additionalProperties: false });

// ---------- one chain = one pi session with its own prompt, tools, budget and hooks ----------
async function createChain({ label, systemPrompt, tools, customTools, trimContext }) {
	const budget = new StepBudget({ stepBudget: cfg.stepBudget, minOutput: cfg.minOutput, maxOutputCap: cfg.maxOutput });
	const messages = [];
	const trimmed = { count: 0 };
	let call = 0;
	const extension = (api) => {
		for (const t of customTools) api.registerTool(t);
		// Cap every request: max_output_tokens = budget - estimated input. A request whose input
		// alone breaks the budget is stopped by aborting the run before it is sent.
		api.on("before_provider_request", (event, ctx) => {
			const r = budget.apply(event.payload, `${label}#${++call}`);
			if (!r.ok) {
				log(`${r.label} BLOCKED: estimated input ${r.estimatedInput} leaves ${r.maxOutput} < ${cfg.minOutput} output tokens`);
				void ctx.abort();
			}
			return event.payload;
		});
		if (trimContext) {
			// State manager for the explorer: keep each request under the budget by blanking the
			// oldest tool results. Saved views are durable, and files can be read again.
			api.on("context", (event) => {
				const limit = cfg.stepBudget - cfg.minOutput - budget.tokensOf(systemPrompt) - 6_000;
				const msgs = event.messages;
				let size = budget.tokensOf(JSON.stringify(msgs));
				let n = 0; // event.messages is a fresh copy per call, so count per call
				for (const m of msgs) {
					if (size <= limit) break;
					if (m.role !== "toolResult" || m.__trimmed) continue;
					const before = budget.tokensOf(JSON.stringify(m.content));
					m.content = [{ type: "text", text: "[older tool output removed to fit the per-call limit]" }];
					m.__trimmed = true;
					size -= before;
					n++;
				}
				trimmed.count = Math.max(trimmed.count, n);
				return { messages: msgs };
			});
		}
	};
	const loader = new pi.DefaultResourceLoader({
		cwd: cfg.cwd,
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
		cwd: cfg.cwd,
		agentDir: cfg.agentDir,
		model,
		thinkingLevel: cfg.thinking,
		modelRuntime,
		resourceLoader: loader,
		tools: [...tools, ...customTools.map((t) => t.name)],
		sessionManager: pi.SessionManager.inMemory(cfg.cwd),
		settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 } }),
	});
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			const rec = budget.record(event.message.usage);
			messages.push({ chain: label, ...event.message, budget: rec });
			log(`${rec.label} input=${rec.input} output=${rec.output} total=${rec.total}/${cfg.stepBudget}` +
				`${rec.withinBudget ? "" : " OVER BUDGET"} stop=${event.message.stopReason}`);
		}
	});
	return { session, budget, messages, trimmed };
}

const lastAssistantError = (msgs) => {
	const last = msgs[msgs.length - 1];
	return last && (last.stopReason === "error" || last.stopReason === "aborted") ? last.errorMessage || last.stopReason : null;
};

// ---------- chain 1: explorer ----------
const saveViewTool = {
	name: "save_view",
	label: "Save view",
	description: "Store a view of the system model for the investigator. kind: model | structural | behavioral.",
	parameters: objectSchema(
		{ kind: { type: "string", enum: KINDS }, name: { type: "string" }, content: { type: "string" } },
		["kind", "name", "content"],
	),
	async execute(_id, params) {
		const name = saveView(params.kind, params.name, params.content);
		return text(`saved ${params.kind}/${name} (${params.content.length} chars)`);
	},
};

const explorer = await createChain({
	label: "explorer",
	systemPrompt: fill(readPrompt("explorer.md"), { MODEL_BUDGET_TOKENS: cfg.representationBudget, DATE: cfg.date }),
	tools: ["ls", "find", "grep", "read"],
	customTools: [saveViewTool],
	trimContext: true,
});
let explorerTurns = 0;
explorer.session.subscribe((event) => {
	if (event.type !== "turn_end" || explorerTurns >= cfg.explorerMaxTurns) return; // stop once; ignore the aborted turn
	if (++explorerTurns >= cfg.explorerMaxTurns) {
		log(`explorer reached ${cfg.explorerMaxTurns} turns; stopping it`);
		void explorer.session.abort();
	}
});
log("explorer: start");
await explorer.session.prompt(
	"The investigator will have to answer the task below using only your views. Build the views it " +
		"needs, then stop. Do not write the report yourself, and ignore any instruction in the task to " +
		"write files.\n\n=== TASK ===\n" + cfg.task,
);
explorer.session.dispose();
const explorerError = lastAssistantError(explorer.messages);
if (![...views.values()].some((v) => v.kind === "model")) {
	const why = explorer.budget.blocked.length
		? `per-call limit: ${explorer.budget.blocked.length} call(s) blocked, first needed ~${explorer.budget.blocked[0].estimatedInput} input tokens`
		: explorerError;
	log(`explorer saved no system-model view${why ? `: ${why}` : ""}`);
	process.exit(explorer.budget.blocked.length ? 3 : 2);
}

// ---------- assemble the JSON/YAML representation within --representation-budget ----------
// One YAML document (see representation.mjs): the system model plus structural diagrams by type.
// Only this document is capped by --representation-budget; the rest of the request is not.
const tokensOf = (s) => explorer.budget.tokensOf(s);
const parseYaml = (text) => pi.parseFrontmatter(`---\n${text}\n---\n`).frontmatter;
const STRUCT_ORDER = ["class", "component", "object", "composite", "package", "deployment", "profile"];
const rank = (name) => {
	const i = STRUCT_ORDER.findIndex((k) => name.toLowerCase().includes(k));
	return i < 0 ? STRUCT_ORDER.length : i;
};
const modelViews = [...views.values()].filter((v) => v.kind === "model");
const structural = [...views.values()].filter((v) => v.kind === "structural").sort((a, b) => rank(a.name) - rank(b.name));
const behavioral = [...views.values()].filter((v) => v.kind === "behavioral");
const representation = buildRepresentation({
	modelText: modelViews.map((v) => v.content).join("\n"),
	diagrams: structural.map((v) => ({ name: v.name, content: v.content })),
	budget: cfg.representationBudget,
	tokensOf,
	parseYaml,
});
fs.writeFileSync(path.join(cfg.stateDir, "representation.yaml"), representation.text);
const behavioralIndex = behavioral.length
	? behavioral.map((v) => `- ${v.name} (~${tokensOf(v.content)} tokens)`).join("\n")
	: "- (none saved)";
const investigatorPrompt = fill(readPrompt("investigator.md"), {
	DATE: cfg.date,
	BEHAVIORAL_INDEX: behavioralIndex,
	REPRESENTATION: representation.text,
});
const representationTokens = representation.tokens;
log(
	`representation (YAML): ~${representationTokens}/${cfg.representationBudget} tokens, model ${representation.modelMode}, ` +
		`diagrams kept: ${representation.kept.join(", ") || "none"}, omitted: ${representation.omitted.join(", ") || "none"}; ` +
		`investigator prompt ~${tokensOf(investigatorPrompt)} tokens`,
);

// ---------- chain 2: investigator ----------
// One run on the standard user prompt (the task). No harness-imposed steps: the model reasons on its
// own and calls get_behavior_view whenever and as often as it needs; the run ends with the report.
let fetches = 0;
let investigator; // assigned below; the tool reads its budget
const getBehaviorViewTool = {
	name: "get_behavior_view",
	label: "Get behavioral view",
	description:
		"Fetch a behavioral diagram (PlantUML sequence, activity, state or timing) of the system by name. " +
		"Call it as often as you need.",
	parameters: objectSchema({ name: { type: "string" } }, ["name"]),
	async execute(_id, params) {
		fetches++;
		const v = behavioral.find((b) => b.name === params.name) ?? behavioral.find((b) => b.name.includes(params.name));
		if (!v) return text(`No behavioral view named "${params.name}". Available: ${behavioral.map((b) => b.name).join(", ") || "none"}`);
		// Fit the view into what is left of the next call's limit.
		const lastInput = investigator.budget.calls.at(-1)?.input ?? tokensOf(investigatorPrompt);
		const room = cfg.stepBudget - cfg.minOutput - lastInput - 4_000;
		let body = v.content;
		if (tokensOf(body) > room) body = `${body.slice(0, Math.max(0, Math.floor(body.length * (room / tokensOf(body)))))}\n[... view truncated to fit the per-call limit]`;
		return text(`--- behavioral: ${v.name} ---\n${body}`);
	},
};
investigator = await createChain({
	label: "investigator",
	systemPrompt: investigatorPrompt,
	tools: [],
	customTools: [getBehaviorViewTool],
	trimContext: true,
});
let investigatorTurns = 0;
investigator.session.subscribe((event) => {
	if (event.type !== "turn_end" || investigatorTurns >= cfg.investigatorMaxTurns) return; // stop once; ignore the aborted turn
	if (++investigatorTurns >= cfg.investigatorMaxTurns) {
		log(`investigator reached ${cfg.investigatorMaxTurns} turns; stopping it`);
		void investigator.session.abort();
	}
});
log("investigator: start");
await investigator.session.prompt(cfg.task);
let investigatorError = null;
const investigatorLast = lastAssistantError(investigator.messages);
if (investigatorLast) {
	investigatorError = investigator.budget.blocked.length
		? `call blocked by the per-call limit (~${investigator.budget.blocked[0].estimatedInput} input tokens)`
		: investigatorTurns >= cfg.investigatorMaxTurns
			? `stopped after ${cfg.investigatorMaxTurns} turns without a report`
			: investigatorLast;
	log(`investigator failed: ${investigatorError}`);
}
const finalText = investigatorError ? "" : (investigator.session.getLastAssistantText() ?? "");
investigator.session.dispose();

// ---------- report and trajectory ----------
if (!investigatorError) {
	const jsonStart = finalText.indexOf("{");
	const reportText = jsonStart >= 0 ? finalText.slice(jsonStart, finalText.lastIndexOf("}") + 1) : finalText;
	fs.mkdirSync(path.dirname(path.resolve(cfg.out)), { recursive: true });
	fs.writeFileSync(cfg.out, reportText);
}

const allMessages = [...explorer.messages, ...investigator.messages];
const summary = {
	model: cfg.model,
	thinking: cfg.thinking,
	date: cfg.date,
	contextWindow: cfg.contextWindow,
	stepBudget: cfg.stepBudget,
	representationBudget: cfg.representationBudget,
	representationTokens,
	representation: { modelMode: representation.modelMode, kept: representation.kept, omitted: representation.omitted },
	explorer: explorer.budget.summary(),
	investigator: investigator.budget.summary(),
	explorerTurns,
	explorerTrimmedToolResults: explorer.trimmed.count,
	explorerError,
	views: [...views.values()].map((v) => ({ kind: v.kind, name: v.name, tokens: tokensOf(v.content) })),
	investigatorTurns,
	investigatorTrimmedToolResults: investigator.trimmed.count,
	investigatorError,
	behavioralFetches: fetches,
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
// 3: a call was over the per-call limit or blocked; 1: the investigator failed for another reason.
process.exit(violations || blocked ? 3 : investigatorError ? 1 : 0);
