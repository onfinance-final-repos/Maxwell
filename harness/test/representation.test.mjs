import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRepresentation } from "../representation.mjs";
// Usage: node representation.test.mjs (PI_SDK may point at pi's bundle; default: this repo's build)
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { parseFrontmatter } = await import(process.env.PI_SDK || path.join(HERE, "../../packages/coding-agent/dist/bundle/index.js"));
const parseYaml = (t) => parseFrontmatter(`---\n${t}\n---\n`).frontmatter;
const tokensOf = (s) => Math.ceil(Buffer.byteLength(s) / 3);
let fails = 0; const check = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const model = `---\ncomponents:\n  - {name: router, files: [main.c]}\ncode_facts:\n  - {file_path: main.c, start_line_number: 81, code: "    sprintf(file_name, \\"%s%s\\", PUBLIC_DIR, uri);"}\n`;
const tricky = "  @startuml\n\tclass route {\n\t  file_name: char[255]\n\t}\n@enduml";  // leading spaces + tabs
const diagrams = [{ name: "class", content: tricky }, { name: "component", content: "@startuml\n[httpd] --> [router]\n@enduml" }];

let r = buildRepresentation({ modelText: model, diagrams, budget: 128000, tokensOf, parseYaml });
let p = parseYaml(r.text);
check(r.modelMode === "yaml" && p.system_model.code_facts[0].start_line_number === 81, "model nested under system_model and parses");
check(p.diagrams.class === tricky, "PlantUML with leading spaces and tabs kept exactly");
check(Object.keys(p.diagrams).join() === "class,component" && p.omitted.length === 0, "both diagrams kept, omitted []");
check(r.tokens <= 128000, `tokens ${r.tokens} <= budget`);

const small = tokensOf(buildRepresentation({ modelText: model, diagrams: [], budget: 1e9, tokensOf, parseYaml }).text) + 40;
r = buildRepresentation({ modelText: model, diagrams, budget: small, tokensOf, parseYaml }); p = parseYaml(r.text);
check(r.tokens <= small && r.omitted.length >= 1 && p.omitted.length === r.omitted.length, `tight budget ${small}: tokens ${r.tokens}, omitted ${JSON.stringify(r.omitted)}`);

r = buildRepresentation({ modelText: "components: [unclosed\n  - bad", diagrams, budget: 128000, tokensOf, parseYaml }); p = parseYaml(r.text);
check(r.modelMode === "text" && p.system_model_text.startsWith("components: [unclosed"), "invalid model YAML embedded as text, document still valid");

r = buildRepresentation({ modelText: "facts:\n" + "  - " + "x".repeat(90) + "\n".repeat(1) + ("  - " + "y".repeat(90) + "\n").repeat(400), diagrams, budget: 2000, tokensOf, parseYaml }); p = parseYaml(r.text);
check(r.modelMode === "truncated" && r.tokens <= 2000 && p.omitted[0].startsWith("part of the system model") && p.omitted.includes("diagrams/class"), `oversized model truncated: tokens ${r.tokens} <= 2000, omitted ${JSON.stringify(p.omitted)}`);
// Prefix caching: equivalent models (different key order, formatting, flow vs block style) give the
// same document, byte for byte.
const m1 = `functions:\n  - {name: route, file: main.c}\ncomponents:\n  - name: router\n    files: [main.c]\ncode_facts:\n  - start_line_number: 81\n    file_path: main.c\n    code: "    sprintf(file_name, \\"%s%s\\", PUBLIC_DIR, uri);"\n`;
const m2 = `components: [{files: ["main.c"], name: "router"}]\ncode_facts:\n- {code: "    sprintf(file_name, \\"%s%s\\", PUBLIC_DIR, uri);", file_path: main.c, start_line_number: 81}\nfunctions: [{file: main.c, name: route}]\n`;
const r1 = buildRepresentation({ modelText: m1, diagrams, budget: 128000, tokensOf, parseYaml });
const r2 = buildRepresentation({ modelText: m2, diagrams, budget: 128000, tokensOf, parseYaml });
check(r1.modelMode === "yaml" && r2.modelMode === "yaml" && r1.text === r2.text, "equivalent models give a byte-identical document (cache-stable)");
const lines = r1.text.split("\n");
check(lines.indexOf("  components:") < lines.indexOf("  functions:") && lines.indexOf("  functions:") < lines.indexOf("  code_facts:")
      && r1.text.indexOf("diagrams:") < r1.text.indexOf("omitted:") && r1.text.trimEnd().endsWith("omitted: []"),
      "fixed order: components, ..., functions, code_facts, then diagrams; omitted last");
// Exact round trip of values that YAML easily changes: quotes, tabs, newlines, colons, leading spaces,
// unicode, and strings that look like numbers, booleans or null.
const tricky2 = { code_facts: [{ code: "\tif (a: b) { x = \"y\"; }\n  // é ✓", s1: "081", s2: "true", s3: "null", s4: "1e3", s5: "", s6: " lead", n: 81, b: false, z: null }] };
const yamlText = `code_facts:\n  - ${JSON.stringify(tricky2.code_facts[0])}`;
const r3 = buildRepresentation({ modelText: yamlText, diagrams: [], budget: 128000, tokensOf, parseYaml });
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
check(r3.modelMode === "yaml" && JSON.stringify(sorted(parseYaml(r3.text).system_model)) === JSON.stringify(sorted(parseYaml(yamlText))),
      "canonical rewrite keeps every value exactly (quotes, tabs, newlines, unicode, number- and boolean-like strings)");
check(!/\d{4}-\d{2}-\d{2}/.test(r1.text) && !/tokens/.test(r1.text), "no date or token counts in the document");
console.log(fails ? "RESULT: FAIL" : "RESULT: PASS"); process.exit(fails ? 1 : 0);
