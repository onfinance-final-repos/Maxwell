// The JSON/YAML representation of the system under review: ONE YAML document that the
// investigator reasons over, capped at a token budget (128K by default). Nothing else in the
// investigator's request is capped by this budget.
//
//   # JSON/YAML representation of the system under review ...
//   system_model:            the explorer's YAML model (components, entry points, code facts, ...)
//     ...
//   diagrams:                structural PlantUML diagrams, by type, in priority order
//     "class": |2-
//       @startuml ... @enduml
//   omitted: [...]           diagrams (or part of the model) left out to fit the budget
//
// Prefix caching: the same content always gives the same text. The explorer's model is parsed and
// re-emitted as canonical YAML (fixed top-level order, then sorted keys, fixed quoting), diagrams
// come in a fixed order, and the only list that varies (omitted) is last. Nothing in the document
// depends on the date or on token counts.
//
// If the explorer's model is not a valid YAML mapping (or does not survive the canonical rewrite
// unchanged) it is embedded as text under system_model_text; if it alone exceeds the budget, a
// prefix is embedded under system_model_truncated. The assembled document is parsed before it is
// returned, so it is always valid YAML.

const HEADER =
	"# JSON/YAML representation of the system under review, built by the Maxwell explorer.\n" +
	"# system_model: facts about the system; diagrams: structural PlantUML by type;\n" +
	"# omitted: what was left out to fit the token budget.";

const indent = (text, n) =>
	text
		.split("\n")
		.map((l) => (l.length ? " ".repeat(n) + l : l))
		.join("\n");

// Block scalar with an explicit indentation indicator, so content that starts with spaces or
// contains tabs after the indentation is kept exactly.
const block = (key, content, keyIndent) => `${" ".repeat(keyIndent)}${key}: |2-\n${indent(content, keyIndent + 2)}`;

// ---------- canonical YAML ----------
const PLAIN = /^[A-Za-z_][A-Za-z0-9_./-]*$/;
const RESERVED = new Set(["true", "false", "null", "yes", "no", "on", "off", "y", "n", "~"]);
const TOP_ORDER = ["components", "entry_points", "data_structures", "functions", "code_facts"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isBlock = (v) => (Array.isArray(v) && v.length > 0) || (isObj(v) && Object.keys(v).length > 0);
const plainOk = (s) => PLAIN.test(s) && !RESERVED.has(s.toLowerCase());
const keyText = (k) => (plainOk(k) ? k : JSON.stringify(k));
const scalar = (v) => {
	if (Array.isArray(v)) return "[]";
	if (isObj(v)) return "{}";
	if (v === null || v === undefined) return "null";
	if (typeof v === "boolean") return String(v);
	if (typeof v === "number") return Number.isFinite(v) ? String(v) : JSON.stringify(String(v));
	const s = String(v);
	return plainOk(s) ? s : JSON.stringify(s); // JSON strings are valid YAML double-quoted scalars
};
const orderedKeys = (obj, top) => {
	const keys = Object.keys(obj);
	const first = top ? TOP_ORDER.filter((k) => keys.includes(k)) : [];
	return [...first, ...keys.filter((k) => !first.includes(k)).sort()];
};
function emitMap(obj, ind, top) {
	const pad = " ".repeat(ind);
	return orderedKeys(obj, top)
		.map((k) => (isBlock(obj[k]) ? `${pad}${keyText(k)}:\n${emitNode(obj[k], ind + 2)}` : `${pad}${keyText(k)}: ${scalar(obj[k])}`))
		.join("\n");
}
function emitSeq(arr, ind) {
	const pad = " ".repeat(ind);
	return arr
		.map((item) => {
			if (isObj(item) && Object.keys(item).length) return `${pad}- ${emitMap(item, ind + 2, false).slice(ind + 2)}`;
			if (Array.isArray(item) && item.length) return `${pad}-\n${emitSeq(item, ind + 2)}`;
			return `${pad}- ${scalar(item)}`;
		})
		.join("\n");
}
const emitNode = (v, ind) => (Array.isArray(v) ? emitSeq(v, ind) : emitMap(v, ind, false));

/** Canonical YAML for a mapping: same content, same text. */
export function canonicalYaml(obj) {
	return emitMap(obj, 0, true);
}

/** Order-independent comparison of parsed YAML values. */
const stable = (v) =>
	Array.isArray(v)
		? `[${v.map(stable).join(",")}]`
		: isObj(v)
			? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`
			: JSON.stringify(v);

/** Remove YAML document markers and surrounding blank lines from the explorer's model text. */
export function cleanModelText(text) {
	return text
		.split("\n")
		.filter((l) => l.trim() !== "---" && l.trim() !== "...")
		.join("\n")
		.replace(/^\s*\n/, "")
		.trimEnd();
}

function compose(systemSection, kept, omitted) {
	const diagrams = kept.length
		? `diagrams:\n${kept.map((d) => block(JSON.stringify(d.name), d.content, 2)).join("\n")}`
		: "diagrams: {}";
	return `${HEADER}\n${systemSection}\n${diagrams}\nomitted: ${JSON.stringify(omitted)}\n`;
}

/**
 * @param {object} p
 * @param {string} p.modelText   explorer's system-model view (YAML expected)
 * @param {{name: string, content: string}[]} p.diagrams  structural diagrams, highest priority first
 * @param {number} p.budget      token budget for the whole document
 * @param {(s: string) => number} p.tokensOf  conservative token estimate
 * @param {(s: string) => unknown} p.parseYaml throws on invalid YAML
 */
export function buildRepresentation({ modelText, diagrams, budget, tokensOf, parseYaml }) {
	let model = cleanModelText(modelText);
	let modelMode = "yaml";
	let systemSection;
	try {
		const parsed = parseYaml(model);
		if (!isObj(parsed)) throw new Error("not a mapping");
		const canonical = canonicalYaml(parsed);
		systemSection = `system_model:\n${indent(canonical, 2)}`;
		// The rewrite must keep the content exactly; otherwise fall back to the explorer's text.
		if (stable(parseYaml(systemSection).system_model) !== stable(parsed)) throw new Error("canonical rewrite changed content");
		model = canonical;
	} catch {
		modelMode = "text";
		systemSection = block("system_model_text", model, 0);
	}

	const omitted = [];
	const kept = [];
	if (tokensOf(compose(systemSection, [], diagrams.map((d) => `diagrams/${d.name}`))) > budget) {
		// The model alone does not fit: keep a prefix of it, drop every diagram.
		modelMode = "truncated";
		for (const d of diagrams) omitted.push(`diagrams/${d.name}`);
		omitted.unshift("part of the system model (truncated)");
		let keep = Math.floor(model.length * (budget / tokensOf(model)));
		const doc = (k) => compose(block("system_model_truncated", model.slice(0, k), 0), [], omitted);
		while (keep > 0 && tokensOf(doc(keep)) > budget) keep = Math.floor(keep * 0.9);
		systemSection = block("system_model_truncated", model.slice(0, keep), 0);
	} else {
		// Keep diagrams in priority order while the whole document, omitted list included, fits.
		for (const d of diagrams) {
			const rest = diagrams.filter((x) => x !== d && !kept.includes(x)).map((x) => `diagrams/${x.name}`);
			if (tokensOf(compose(systemSection, [...kept, d], [...omitted, ...rest])) <= budget) kept.push(d);
			else omitted.push(`diagrams/${d.name}`);
		}
	}
	const text = compose(systemSection, kept, omitted);
	const parsed = parseYaml(text); // throws if assembly produced invalid YAML
	return {
		text,
		tokens: tokensOf(text),
		budget,
		modelMode,
		kept: kept.map((d) => d.name),
		omitted,
		keys: Object.keys(parsed ?? {}),
	};
}
