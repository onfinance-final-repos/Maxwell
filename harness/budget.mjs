// Per-call token budget: input + output (reasoning included) of every model call <= stepBudget,
// which defaults to the model's context window. Output is also capped at the model's maximum.
//
// OpenAI counts reasoning tokens as output, so max_output_tokens = stepBudget - input is a hard
// ceiling on the call. The input is not known exactly before sending (no tokenizer is bundled),
// so it is estimated conservatively from the serialized request and then corrected from the
// provider's reported usage after each call. Every call is recorded; a call whose reported
// input + output exceeds the budget is flagged as a violation.

const DEFAULT_BYTES_PER_TOKEN = 3; // conservative for code and English (o200k averages ~3.5-4.5)
// Encrypted reasoning passed back to the API (encrypted_content in a request, thinkingSignature in
// pi's messages) is billed at about its reasoning-token count: 2,700 encrypted bytes counted as
// ~35 input tokens (~77 bytes per token). Counted at 3 bytes per token it made long explorer
// histories look twice their real size. 40 bytes per token keeps a 2x margin.
const ENCRYPTED_BYTES_PER_TOKEN = 40;
const ENCRYPTED_KEYS = new Set(["encrypted_content", "thinkingSignature"]);

/**
 * Size of a value as sent, in "plain-text-equivalent" bytes: its JSON with encrypted reasoning
 * counted at ENCRYPTED_BYTES_PER_TOKEN instead of DEFAULT_BYTES_PER_TOKEN.
 */
export function sentBytes(value) {
	let encrypted = 0;
	const json = JSON.stringify(value, (k, v) => {
		if (ENCRYPTED_KEYS.has(k) && typeof v === "string") {
			encrypted += v.length;
			return "";
		}
		return v;
	});
	return Buffer.byteLength(json ?? "", "utf8") + Math.ceil((encrypted * DEFAULT_BYTES_PER_TOKEN) / ENCRYPTED_BYTES_PER_TOKEN);
}

export class StepBudget {
	constructor({ stepBudget, minOutput = 16_000, safety = 1_000, maxOutputCap = Number.POSITIVE_INFINITY } = {}) {
		if (!stepBudget) throw new Error("stepBudget is required");
		this.stepBudget = stepBudget;
		this.maxOutputCap = maxOutputCap;
		this.minOutput = minOutput;
		this.safety = safety;
		this.tokensPerByte = 1 / DEFAULT_BYTES_PER_TOKEN;
		this.calls = [];
		this.blocked = [];
		this.pending = null;
	}

	/** Estimated input tokens for a request payload (instructions, input items and tool schemas). */
	estimateInput(payload) {
		const bytes = sentBytes({ instructions: payload.instructions, input: payload.input, tools: payload.tools });
		return { bytes, tokens: Math.ceil(bytes * this.tokensPerByte) };
	}

	/**
	 * Cap the request. Returns { ok: false } when the input leaves less than minOutput tokens; the
	 * caller must then stop the request (pi ignores exceptions thrown from request hooks and sends
	 * the request anyway). max_output_tokens is still clamped to 16 in that case as a backstop.
	 */
	apply(payload, label) {
		const { bytes, tokens } = this.estimateInput(payload);
		const room = this.stepBudget - tokens - this.safety;
		const maxOutput = Math.min(room, this.maxOutputCap);
		if (room < this.minOutput) {
			payload.max_output_tokens = 16;
			const blocked = { label, bytes, estimatedInput: tokens, maxOutput, blocked: true };
			this.blocked.push(blocked);
			return { ok: false, ...blocked };
		}
		payload.max_output_tokens = maxOutput;
		this.pending = { label, bytes, estimatedInput: tokens, maxOutput };
		return { ok: true, ...this.pending };
	}

	/** Record the provider's usage for the call just made and recalibrate the estimate. */
	record(usage) {
		const p = this.pending ?? { label: "unknown", bytes: 0, estimatedInput: 0, maxOutput: 0 };
		this.pending = null;
		const input = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
		const output = usage?.output ?? 0;
		const call = {
			...p,
			input,
			output,
			reasoning: usage?.reasoning ?? 0,
			total: input + output,
			withinBudget: input + output <= this.stepBudget,
			cost: usage?.cost?.total ?? 0,
		};
		this.calls.push(call);
		// If the estimate was low, raise the ratio (never lower it below the conservative default).
		if (p.bytes > 0 && input > 0) this.tokensPerByte = Math.max(this.tokensPerByte, (input / p.bytes) * 1.05);
		return call;
	}

	/** Approximate tokens of a string, using the current calibration. */
	tokensOf(text) {
		return Math.ceil(Buffer.byteLength(text, "utf8") * this.tokensPerByte);
	}

	/** Approximate tokens of messages as they will be sent (encrypted reasoning at its real weight). */
	messagesTokens(messages) {
		return Math.ceil(sentBytes(messages) * this.tokensPerByte);
	}

	summary() {
		const max = this.calls.reduce((m, c) => Math.max(m, c.total), 0);
		return {
			stepBudget: this.stepBudget,
			calls: this.calls.length,
			maxCallTotal: max,
			violations: this.calls.filter((c) => !c.withinBudget).length,
			blocked: this.blocked.length,
			cost: Number(this.calls.reduce((s, c) => s + c.cost, 0).toFixed(4)),
		};
	}
}
