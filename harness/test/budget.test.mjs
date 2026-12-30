// Unit tests for budget.mjs: encrypted reasoning is counted at its real weight, not as plain text.
// Usage: node budget.test.mjs
import { StepBudget, sentBytes } from "../budget.mjs";

let fails = 0;
const check = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const enc = "x".repeat(40_000);
const plain = { role: "user", content: "hello" };
const withReasoning = [plain, { type: "reasoning", encrypted_content: enc, summary: [] }];
const piMessage = [plain, { role: "assistant", content: [{ type: "thinking", thinking: "short", thinkingSignature: enc }] }];

const base = sentBytes([plain, { type: "reasoning", encrypted_content: "", summary: [] }]);
check(sentBytes(withReasoning) - base === 3_000, `40,000 encrypted bytes count as 3,000 plain bytes (~1,000 tokens), got ${sentBytes(withReasoning) - base}`);
check(sentBytes(piMessage) < 3_200 && sentBytes(piMessage) > 3_000, "pi's thinkingSignature counted the same way");
check(sentBytes([plain]) === Buffer.byteLength(JSON.stringify([plain])), "plain JSON unchanged");

const b = new StepBudget({ stepBudget: 272_000 });
const est = b.estimateInput({ instructions: "sys", input: withReasoning, tools: [] });
check(est.tokens < 1_200, `request with 40 KB of encrypted reasoning estimated at ${est.tokens} tokens, not ~13,000`);
check(b.messagesTokens(piMessage) < 1_200, "messagesTokens uses the same weighting");
// Calibration still corrects an estimate that turns out low.
b.apply({ instructions: "sys", input: withReasoning, tools: [] }, "t#1");
b.record({ input: 5_000, cacheRead: 0, cacheWrite: 0, output: 10 });
check(b.estimateInput({ instructions: "sys", input: withReasoning, tools: [] }).tokens >= 5_000, "a low estimate is raised after the reported usage");
process.exit(fails ? 1 : 0);
