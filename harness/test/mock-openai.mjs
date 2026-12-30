// Mock of the OpenAI Responses streaming API for offline harness tests.
// Replays a script of responses in order and logs every request (one JSON line each).
// Usage: node mock-openai.mjs <port> <script.json> <requests.jsonl>
//
// Script items: { "text": "...", "reasoning": "...", "output_tokens": 1500 }
//           or: { "call": { "name": "...", "arguments": { ... } }, "reasoning": "...", "output_tokens": 300 }
//           or: { "calls": [ { "name": ..., "arguments": ... }, ... ] }   (several tool calls in one response)
// Reported usage: input_tokens = ceil(request bytes / 4), output_tokens = min(script value, max_output_tokens),
// mirroring that the real API never returns more output than max_output_tokens allows.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";

const [port, scriptPath, logPath] = process.argv.slice(2);
const script = JSON.parse(fs.readFileSync(scriptPath, "utf8"));
let next = 0;

const sse = (res, data) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);

http
	.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const payload = JSON.parse(body || "{}");
			const inputBytes = Buffer.byteLength(
				JSON.stringify({ instructions: payload.instructions, input: payload.input, tools: payload.tools }),
			);
			const item = script[next++];
			fs.appendFileSync(
				logPath,
				`${JSON.stringify({
					n: next,
					path: req.url,
					model: payload.model,
					max_output_tokens: payload.max_output_tokens,
					access_programs: payload.access_programs,
					// pi declares tools as additional_tools input items (like Codex), not top-level tools.
					declared_tools: (payload.input ?? []).filter((it) => it.type === "additional_tools").flatMap((it) => (it.tools ?? []).map((t) => t.name)),
					item_types: (payload.input ?? []).map((it) => it.type === "additional_tools" ? `additional_tools[${(it.tools ?? []).map((t) => t.name).join(",")}]` : (it.type ?? it.role) + (it.type === "message" || !it.type ? `:${it.role}` : "")),
					input_items: (payload.input ?? []).length,
					input_bytes: inputBytes,
					prompt_cache_key: payload.prompt_cache_key ?? null,
					// Fingerprint of the system prompt (the developer message), to check it is identical across calls.
					system_hash: (() => {
						const dev = (payload.input ?? []).find((it) => it.role === "developer" && it.type !== "additional_tools");
						const t = dev ? (typeof dev.content === "string" ? dev.content : JSON.stringify(dev.content ?? "")) : "";
						return createHash("sha256").update(t).digest("hex").slice(0, 12);
					})(),
					system_text: (() => {
						const dev = (payload.input ?? []).find((it) => it.role === "developer" && it.type !== "additional_tools");
						return dev ? (typeof dev.content === "string" ? dev.content : (dev.content ?? []).map((c) => c.text ?? "").join("")) : "";
					})(),
					tool_outputs: (payload.input ?? []).filter((it) => it.type === "function_call_output").map((it) => (typeof it.output === "string" ? it.output : JSON.stringify(it.output)).slice(0, 400)),
					user_texts: (payload.input ?? []).filter((it) => it.role === "user").map((it) => (typeof it.content === "string" ? it.content : (it.content ?? []).map((c) => c.text ?? "").join("")).slice(0, 4000)),
					date_in_prompt: (JSON.stringify(payload.input ?? []).match(/Current date: (\d{4}-\d{2}-\d{2})/) ?? [])[1] ?? null,
					instructions_head: String(payload.instructions ?? payload.input?.[0]?.content ?? "").slice(0, 60),
					scripted: item ? (item.calls ? `calls:${item.calls.map((c) => c.name).join(",")}` : item.call ? `call:${item.call.name}` : "text") : "EXHAUSTED",
				})}\n`,
			);
			if (!item) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "mock script exhausted", type: "server_error" } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const id = `resp_${next}`;
			const inputTokens = Math.ceil(inputBytes / 4);
			const outputTokens = Math.min(item.output_tokens ?? 500, payload.max_output_tokens ?? Infinity);
			const output = [];
			sse(res, { type: "response.created", response: { id, status: "in_progress", output: [] } });
			let idx = 0;
			if (item.reasoning) {
				const r = { type: "reasoning", id: `rs_${next}`, summary: [] };
				sse(res, { type: "response.output_item.added", output_index: idx, item: r });
				const done = { ...r, summary: [{ type: "summary_text", text: item.reasoning }], encrypted_content: "mock" };
				sse(res, { type: "response.output_item.done", output_index: idx, item: done });
				output.push(done);
				idx++;
			}
			const calls = item.calls ?? (item.call ? [item.call] : []);
			if (calls.length) {
				calls.forEach((call, k) => {
					const args = JSON.stringify(call.arguments);
					const fc = { type: "function_call", id: `fc_${next}_${k}`, call_id: `call_${next}_${k}`, name: call.name, arguments: "" };
					sse(res, { type: "response.output_item.added", output_index: idx, item: fc });
					sse(res, { type: "response.function_call_arguments.done", output_index: idx, arguments: args });
					const done = { ...fc, arguments: args, status: "completed" };
					sse(res, { type: "response.output_item.done", output_index: idx, item: done });
					output.push(done);
					idx++;
				});
			} else {
				const msg = { type: "message", id: `msg_${next}`, role: "assistant", status: "in_progress", content: [] };
				sse(res, { type: "response.output_item.added", output_index: idx, item: msg });
				sse(res, { type: "response.output_text.delta", output_index: idx, content_index: 0, delta: item.text });
				const done = { ...msg, status: "completed", content: [{ type: "output_text", text: item.text, annotations: [] }] };
				sse(res, { type: "response.output_item.done", output_index: idx, item: done });
				output.push(done);
			}
			sse(res, {
				type: "response.completed",
				response: {
					id,
					status: "completed",
					output,
					usage: {
						input_tokens: inputTokens,
						input_tokens_details: { cached_tokens: 0 },
						output_tokens: outputTokens,
						output_tokens_details: { reasoning_tokens: Math.floor(outputTokens * 0.8) },
						total_tokens: inputTokens + outputTokens,
					},
				},
			});
			res.end();
		});
	})
	.listen(Number(port), process.env.MOCK_HOST || "127.0.0.1", () => console.error(`mock-openai on ${port}`));
