#!/usr/bin/env node
// Maxwell harness: two chains on pi's SDK.
//
//   explorer      agent loop with read-only tools; builds the system model (YAML) and UML views
//   investigator  fresh session, no repository access; fixed reasoning steps over the model,
//                 one behavioral-view fetch, then the final report
//
// Every model call in both chains is capped at --step-budget tokens, input plus output
// (reasoning included), via max_output_tokens = budget - input. See budget.mjs.
//
// Usage:
//   node maxwell.mjs --cwd <repo> --task <task.txt> --out <report.json> --agent-dir <dir>
//                    [--model openai/gpt-6-sol] [--thinking medium] [--step-budget 128000]
//                    [--min-output 16000] [--model-budget 80000] [--explorer-max-turns 30]
//                    [--trajectory <trajectory.json>] [--state-dir <dir>]
// The agent dir holds pi's models.json (base URL, API key, and per-model request fields such as
// access_programs). PI_SDK points at pi's bundle (default /opt/pi/index.js).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StepBudget } from "./budget.mjs";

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
	stepBudget: Number(opt("step-budget", 128_000)),
	minOutput: Number(opt("min-output", 16_000)),
	modelBudget: Number(opt("model-budget", 80_000)),
	explorerMaxTurns: Number(opt("explorer-max-turns", 30)),
	trajectory: opt("trajectory"),
	stateDir: path.resolve(opt("state-dir", "/tmp/maxwell-state")),
};
for (const k of ["out", "agentDir"]) if (!cfg[k]) throw new Error(`--${k} is required`);
if (cfg.modelBudget > cfg.stepBudget - cfg.minOutput - 8_000) {
	throw new Error("--model-budget must leave room for the minimum output and the step prompts");
}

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
	const budget = new StepBudget({ stepBudget: cfg.stepBudget, minOutput: cfg.minOutput });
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
					m.content = [{ type: "text", text: "[older tool output removed to fit the step budget]" }];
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
	systemPrompt: fill(readPrompt("explorer.md"), { MODEL_BUDGET_TOKENS: cfg.modelBudget }),
	tools: ["ls", "find", "grep", "read"],
	customTools: [saveViewTool],
	trimContext: true,
});
let explorerTurns = 0;
explorer.session.subscribe((event) => {
	if (event.type === "turn_end" && ++explorerTurns >= cfg.explorerMaxTurns) {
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
		? `step budget: ${explorer.budget.blocked.length} call(s) blocked, first needed ~${explorer.budget.blocked[0].estimatedInput} input tokens`
		: explorerError;
	log(`explorer saved no system-model view${why ? `: ${why}` : ""}`);
	process.exit(explorer.budget.blocked.length ? 3 : 2);
}

// ---------- assemble the investigator's context within --model-budget ----------
const tokensOf = (s) => explorer.budget.tokensOf(s);
const STRUCT_ORDER = ["class", "component", "object", "composite", "package", "deployment", "profile"];
const rank = (name) => {
	const i = STRUCT_ORDER.findIndex((k) => name.toLowerCase().includes(k));
	return i < 0 ? STRUCT_ORDER.length : i;
};
const modelViews = [...views.values()].filter((v) => v.kind === "model");
const structural = [...views.values()].filter((v) => v.kind === "structural").sort((a, b) => rank(a.name) - rank(b.name));
const behavioral = [...views.values()].filter((v) => v.kind === "behavioral");
const omitted = [];
const parts = modelViews.map((v) => `--- model: ${v.name} ---\n${v.content}`);
let used = tokensOf(parts.join("\n"));
if (used > cfg.modelBudget) {
	// Last resort: truncate the model itself, and say so.
	const keep = Math.floor(parts.join("\n").length * (cfg.modelBudget / used) * 0.95);
	parts.splice(0, parts.length, parts.join("\n").slice(0, keep) + "\n[... system model truncated to fit the step budget]");
	omitted.push("part of the system model (truncated)");
	used = tokensOf(parts[0]);
}
for (const v of structural) {
	const block = `--- structural: ${v.name} ---\n${v.content}`;
	const t = tokensOf(block);
	if (used + t <= cfg.modelBudget) {
		parts.push(block);
		used += t;
	} else omitted.push(`structural/${v.name}`);
}
const behavioralIndex = behavioral.length
	? behavioral.map((v) => `- ${v.name} (~${tokensOf(v.content)} tokens)`).join("\n")
	: "- (none saved)";
const investigatorPrompt = fill(readPrompt("investigator.md"), {
	BEHAVIORAL_INDEX: behavioralIndex,
	OMITTED_NOTE: omitted.length ? `Left out to fit the step budget: ${omitted.join(", ")}.` : "",
	SYSTEM_MODEL: parts.join("\n\n"),
});
log(`investigator context: ~${tokensOf(investigatorPrompt)} tokens, omitted: ${omitted.join(", ") || "none"}`);

// ---------- chain 2: investigator ----------
let fetches = 0;
let investigator; // assigned below; the tool reads its budget
const getBehaviorViewTool = {
	name: "get_behavior_view",
	label: "Get behavioral view",
	description: "Fetch one behavioral view (sequence, activity, state or timing) of the system by name.",
	parameters: objectSchema({ name: { type: "string" } }, ["name"]),
	async execute(_id, params) {
		if (++fetches > 1) return text("Only one behavioral view may be fetched. Continue with what you have.");
		const v = behavioral.find((b) => b.name === params.name) ?? behavioral.find((b) => b.name.includes(params.name));
		if (!v) return text(`No behavioral view named "${params.name}". Available: ${behavioral.map((b) => b.name).join(", ") || "none"}`);
		// Fit the view into what is left of the next call's budget.
		const lastInput = investigator.budget.calls.at(-1)?.input ?? tokensOf(investigatorPrompt);
		const room = cfg.stepBudget - cfg.minOutput - lastInput - 4_000;
		let body = v.content;
		if (tokensOf(body) > room) body = `${body.slice(0, Math.max(0, Math.floor(body.length * (room / tokensOf(body)))))}\n[... view truncated to fit the step budget]`;
		return text(`--- behavioral: ${v.name} ---\n${body}`);
	},
};
investigator = await createChain({
	label: "investigator",
	systemPrompt: investigatorPrompt,
	tools: [],
	customTools: [getBehaviorViewTool],
	trimContext: false,
});
const steps = JSON.parse(readPrompt("steps.json"));
const stepLog = [];
for (const step of steps) {
	investigator.session.setActiveToolsByName(step.tools);
	const before = investigator.messages.length;
	log(`investigator: ${step.id}`);
	await investigator.session.prompt(fill(step.prompt, { TASK: cfg.task }));
	const err = lastAssistantError(investigator.messages);
	stepLog.push({ id: step.id, calls: investigator.messages.length - before, error: err });
	if (err) throw new Error(`investigator step ${step.id} failed: ${err}`);
}
const finalText = investigator.session.getLastAssistantText() ?? "";
investigator.session.dispose();

// ---------- report and trajectory ----------
const jsonStart = finalText.indexOf("{");
const reportText = jsonStart >= 0 ? finalText.slice(jsonStart, finalText.lastIndexOf("}") + 1) : finalText;
fs.mkdirSync(path.dirname(path.resolve(cfg.out)), { recursive: true });
fs.writeFileSync(cfg.out, reportText);

const allMessages = [...explorer.messages, ...investigator.messages];
const summary = {
	model: cfg.model,
	thinking: cfg.thinking,
	stepBudget: cfg.stepBudget,
	explorer: explorer.budget.summary(),
	investigator: investigator.budget.summary(),
	explorerTurns,
	explorerTrimmedToolResults: explorer.trimmed.count,
	explorerError,
	views: [...views.values()].map((v) => ({ kind: v.kind, name: v.name, tokens: tokensOf(v.content) })),
	omitted,
	investigatorSteps: stepLog,
	behavioralFetches: fetches,
};
if (cfg.trajectory) {
	fs.writeFileSync(
		cfg.trajectory,
		JSON.stringify({ summary, messages: allMessages, views: Object.fromEntries([...views].map(([k, v]) => [k, v.content])) }, null, 1),
	);
}
log("done", JSON.stringify({ explorer: summary.explorer, investigator: summary.investigator }));
const violations = summary.explorer.violations + summary.investigator.violations;
const blocked = summary.explorer.blocked + summary.investigator.blocked;
if (violations || blocked) log(`budget: ${violations} calls over budget, ${blocked} calls blocked before sending`);
process.exit(violations || blocked ? 3 : 0);
