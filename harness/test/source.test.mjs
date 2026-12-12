// Unit tests for source.mjs: confining tool paths to the repository, and correcting report line numbers.
// Usage: node source.test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { confineTo, correctLines } from "../source.mjs";

let fails = 0;
const check = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const T = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-"));
const repo = path.join(T, "repo");
fs.mkdirSync(path.join(repo, "src"), { recursive: true });
fs.writeFileSync(path.join(T, "secret.txt"), "outside\n");
fs.writeFileSync(path.join(repo, "src", "a.py"), [
	"def handler(req):",          // 1
	"    uid = req.args['id']",   // 2
	"",                           // 3
	"    row = db.get(uid)",      // 4
	"    return row",             // 5
	"",                           // 6
	"def other():",               // 7
	"    row = db.get(uid)",      // 8
	"    return row",             // 9
].join("\n"));
fs.symlinkSync(path.join(T, "secret.txt"), path.join(repo, "link-out"));
fs.symlinkSync(path.join(repo, "src", "a.py"), path.join(repo, "link-in"));

const inside = confineTo(repo);
check(inside(undefined) && inside("") && inside(".") && inside("src/a.py") && inside(path.join(repo, "src")), "paths in the repository allowed (default, relative, absolute)");
check(inside("src/new-file.py") && inside("link-in"), "missing file in the repository and symlink to a file inside allowed");
check(!inside("../secret.txt") && !inside("src/../../secret.txt") && !inside(path.join(T, "secret.txt")), "../ and absolute paths outside refused");
check(!inside("/etc/hosts") && !inside("~/.ssh/id_rsa") && !inside("~") && !inside("@/etc/passwd"), "/etc, ~ and @-prefixed paths outside refused");
check(!inside("file:///etc/passwd") && !inside("file://bad host/x") && inside(`file://${path.join(repo, "src")}`), "file:// URLs resolved as pi does: outside refused, inside allowed");
// pi resolves paths lexically (as path.resolve does), so "link-out/../x" is repo/x and is allowed.
check(!inside("link-out") && inside("link-out/../src/a.py"), "symlink pointing outside refused; .. after it resolved lexically, as pi does");
check(!inside(repo + "-sibling/x"), "sibling directory with the same prefix refused");

const report = {
	vulnerabilities: [{
		chain: [
			{ file_path: "src/a.py", start_line_number: 1, code_snippet: "uid = req.args['id']" },                       // -> 2
			{ file_path: "src/a.py", start_line_number: 7, end_line_number: 8, code_snippet: "row = db.get(uid)\n    return row" }, // -> 8 (nearest of 4, 8)
			{ file_path: "src/a.py", start_line_number: 4, code_snippet: "    row = db.get(uid)" },                        // already right
			{ file_path: "/workspace/src/a.py", start_line_number: 3, code_snippet: "def handler(req):" },             // container path -> 1
			{ file_path: "src/a.py", start_line_number: 2, code_snippet: "not in the file" },
			{ file_path: "../secret.txt", start_line_number: 1, code_snippet: "outside" },
		],
	}],
};
const r = correctLines(report, repo);
const c = report.vulnerabilities[0].chain;
check(r.checked === 6, `6 steps checked (got ${r.checked})`);
check(c[0].start_line_number === 2, "miscounted line corrected to the snippet's line");
check(c[1].start_line_number === 8 && c[1].end_line_number === 9, "snippet in two places: nearest kept, end line shifted with it");
check(c[2].start_line_number === 4 && !r.corrected.some((x) => x.from === 4), "correct line left alone");
check(c[3].start_line_number === 1, "/workspace/ prefix resolved");
check(r.notFound.length === 2 && r.notFound[0].reason === "snippet not in file" && r.notFound[1].reason === "file not found", "missing snippet and file outside the repository reported, not read");
check(r.corrected.length === 3, `3 corrections recorded (got ${r.corrected.length})`);

// Paths written relative to a subdirectory are completed from the repository's files.
fs.mkdirSync(path.join(repo, "pkg", "api"), { recursive: true });
fs.mkdirSync(path.join(repo, "other", "api"), { recursive: true });
fs.writeFileSync(path.join(repo, "pkg", "api", "router.py"), "x = 1\napp.include_router(dev)\n");
fs.writeFileSync(path.join(repo, "other", "api", "router.py"), "y = 2\n");
fs.writeFileSync(path.join(repo, "pkg", "api", "only.py"), "a\nb\nreturn secret\n");
const r2 = { chain: [
	{ file_path: "api/only.py", start_line_number: 1, code_snippet: "return secret" },
	{ file_path: "api/router.py", start_line_number: 9, code_snippet: "app.include_router(dev)" },
	{ file_path: "api/router.py", start_line_number: 1, code_snippet: "not anywhere" },
] };
const res2 = correctLines(r2, repo);
check(r2.chain[0].file_path === "pkg/api/only.py" && r2.chain[0].start_line_number === 3, "unique suffix completed to the full path, line set");
check(r2.chain[1].file_path === "pkg/api/router.py" && r2.chain[1].start_line_number === 2, "two files end with the path: the one holding the snippet chosen");
check(r2.chain[2].file_path === "api/router.py" && res2.notFound.length === 1 && res2.pathsCompleted.length === 2, "ambiguous path without the snippet left as written and reported");

fs.rmSync(T, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
