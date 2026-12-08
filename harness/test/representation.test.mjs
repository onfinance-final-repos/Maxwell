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
console.log(fails ? "RESULT: FAIL" : "RESULT: PASS"); process.exit(fails ? 1 : 0);
