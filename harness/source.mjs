// Source-file helpers for the Maxwell harness.
//
// confineTo(root): returns inside(p), true when a tool path resolves (after symlinks) to root or below.
//   pi's read, grep, find and ls accept absolute and ~ paths, so the explorer is kept to the repository
//   under review by checking each call's path with this before it runs.
// correctLines(report, root): sets each chain step's start_line_number to where its code_snippet is in
//   the file. Models copy the snippet exactly but often miscount the line (pi's read output has no line
//   numbers), so the snippet is the reliable part. Returns what it changed and what it could not find.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolve symlinks for the part of p that exists; keep the rest as written.
function realOf(p) {
	const rest = [];
	let cur = p;
	for (;;) {
		try {
			return path.join(fs.realpathSync(cur), ...rest);
		} catch {
			const parent = path.dirname(cur);
			if (parent === cur) return p;
			rest.unshift(path.basename(cur));
			cur = parent;
		}
	}
}

// The same expansions pi applies to tool paths (utils/paths.ts normalizePath): unicode spaces become
// spaces, a leading "@" is dropped, "~" is the home directory, and file:// URLs become paths. Unlike
// pi, surrounding whitespace is trimmed, which can only refuse more.
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
function expand(raw, root) {
	let p = String(raw ?? "").replace(UNICODE_SPACES, " ").trim().replace(/^@/, "");
	if (p === "") p = ".";
	if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
	else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
	return path.resolve(root, p);
}

export function confineTo(root) {
	const realRoot = fs.realpathSync(root);
	return (raw) => {
		let real;
		try {
			real = realOf(expand(raw, realRoot));
		} catch {
			return false; // e.g. a malformed file:// URL
		}
		return real === realRoot || real.startsWith(realRoot + path.sep);
	};
}

const norm = (s) => s.replace(/\s+/g, " ").trim();

// 1-based line numbers where the snippet starts: every non-empty snippet line matches the next
// non-empty file lines, compared with whitespace collapsed. Falls back to the first snippet line alone.
function snippetStarts(fileText, snippet) {
	const want = snippet.split("\n").map(norm).filter(Boolean);
	if (!want.length || want.join("").length < 4) return [];
	const lines = fileText.split("\n").map(norm);
	const nonEmpty = lines.map((l, i) => [l, i]).filter(([l]) => l);
	const starts = (n) => {
		const out = [];
		for (let k = 0; k + n <= nonEmpty.length; k++) {
			let ok = true;
			for (let j = 0; j < n && ok; j++) ok = nonEmpty[k + j][0] === want[j] || (j === n - 1 && n > 1 && nonEmpty[k + j][0].startsWith(want[j]));
			if (ok) out.push(nonEmpty[k][1] + 1);
		}
		return out;
	};
	const full = starts(want.length);
	return full.length ? full : starts(1);
}

export function correctLines(report, root) {
	const inside = confineTo(root);
	const result = { checked: 0, corrected: [], notFound: [] };
	const files = new Map();
	const read = (fp) => {
		if (!files.has(fp)) {
			let text = null;
			for (const cand of [fp, fp.replace(/^\/?workspace\//, ""), fp.replace(/^\.\//, "")]) {
				const abs = path.resolve(root, cand);
				if (!inside(abs)) continue;
				try {
					text = fs.readFileSync(abs, "utf8");
					break;
				} catch {}
			}
			files.set(fp, text);
		}
		return files.get(fp);
	};
	const visit = (o) => {
		if (Array.isArray(o)) return o.forEach(visit);
		if (!o || typeof o !== "object") return;
		if (typeof o.file_path === "string" && typeof o.code_snippet === "string" && o.code_snippet.trim()) {
			result.checked++;
			const text = read(o.file_path);
			const at = Number(o.start_line_number);
			const starts = text === null ? [] : snippetStarts(text, o.code_snippet);
			if (!starts.length) {
				result.notFound.push({ file_path: o.file_path, start_line_number: o.start_line_number, reason: text === null ? "file not found" : "snippet not in file" });
			} else if (!starts.includes(at)) {
				const best = starts.reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a));
				if (Number.isFinite(Number(o.end_line_number)) && Number.isFinite(at)) o.end_line_number = Number(o.end_line_number) + (best - at);
				result.corrected.push({ file_path: o.file_path, from: o.start_line_number, to: best });
				o.start_line_number = best;
			}
		}
		for (const v of Object.values(o)) if (v && typeof v === "object") visit(v);
	};
	visit(report);
	return result;
}
