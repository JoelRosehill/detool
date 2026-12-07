/* ============================================================
   selftest.mjs — Node check of the pure logic (no browser needed).
   Validates samples, exercises the tolerant JSON parser + round-trip,
   sanity-checks the prompt, and emits /examples/*.json from SAMPLES.
   Run: node scripts/selftest.mjs
   ============================================================ */
import { writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { extractJson, validateTool, toolFromText, toolToExport } from "../src/schema.js";
import { buildPrompt } from "../src/prompt.js";
import { SAMPLES } from "../src/samples.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

let pass = 0,
  fail = 0;
const ok = (cond, msg) => (cond ? (pass++, console.log("  ✓ " + msg)) : (fail++, console.error("  ✗ " + msg)));

console.log("\nSAMPLES validate + round-trip");
const slugged = [];
for (const sample of SAMPLES) {
  const res = validateTool(sample);
  ok(res.ok, `validates: ${sample.toolName}` + (res.ok ? "" : " → " + res.errors.join("; ")));
  if (res.ok) {
    const round = validateTool(toolToExport(res.tool));
    ok(round.ok, `round-trips: ${sample.toolName}`);
    slugged.push(res.tool);
  }
}

console.log("\nTolerant JSON extraction");
const obj = { toolName: "Echo", html: "<b>hi</b>", javascript: "root.textContent='hi'" };
const raw = JSON.stringify(obj);
ok(extractJson(raw).ok, "parses bare JSON");
ok(extractJson("```json\n" + raw + "\n```").ok, "parses fenced JSON");
ok(extractJson("Sure! Here is your tool:\n" + raw + "\nHope that helps!").ok, "parses prose-wrapped JSON");
ok(
  extractJson('{"toolName":"Brace","html":"a } b { c","javascript":"x"}').ok,
  "handles braces inside strings"
);
ok(!extractJson("not json at all").ok, "rejects non-JSON");
ok(!extractJson("").ok, "rejects empty input");

console.log("\nValidation rules");
ok(!validateTool({ html: "x" }).ok, "rejects missing toolName");
ok(!validateTool({ toolName: "NoBody" }).ok, "rejects tool with no html/js");
ok(validateTool({ toolName: "JS only", javascript: "1" }).ok, "accepts js-only tool");
ok(validateTool({ name: "alias", html: "<b/>" }).ok, "accepts 'name' alias");
ok(validateTool({ toolName: "x".repeat(80), html: "<b/>" }).ok === false, "rejects over-long name");
const net = validateTool({ toolName: "Net", javascript: "await DeTool.fetch('x')" });
ok(net.ok && net.tool.usesNetwork, "flags network usage");

console.log("\ntoolFromText (parse + validate)");
ok(toolFromText("```\n" + raw + "\n```").ok, "end-to-end fenced import");
ok(!toolFromText("garbage").ok, "end-to-end rejects garbage");

console.log("\nBlock format (paste-proof, no escaping)");
const block = [
  "@@DETOOL@@",
  "name: Quote Tool",
  "icon: 🛠️",
  "description: handles \"quotes\", 'apostrophes' and, commas",
  "@@CSS@@",
  ".x{font-family:\"Arial\"}",
  "@@HTML@@",
  "<div class=\"x\" data-y=\"z\">hi</div>",
  "@@JS@@",
  "root.querySelector('.x').textContent = \"it \" + 'works';",
  "@@END@@",
].join("\n");
const rb = toolFromText(block);
ok(rb.ok, "parses block with unescaped quotes/commas" + (rb.ok ? "" : " -> " + rb.errors.join("; ")));
ok(rb.ok && rb.tool.name === "Quote Tool", "reads header name");
ok(rb.ok && rb.tool.html.includes('class="x"'), "keeps raw html quotes");
ok(rb.ok && rb.tool.js.includes('"it "'), "keeps raw js quotes");
ok(toolFromText("```\n" + block + "\n```").ok, "tolerates surrounding code fence");

console.log("\nPrompt builder");
const p = buildPrompt("a todo list backed by my server");
ok(p.includes("a todo list backed by my server"), "includes the task");
ok(p.includes("@@CSS@@") && p.includes("DeTool.fetch"), "includes block format + SDK docs");
ok(p.includes("@@DETOOL@@"), "pins block output format");

// Emit /examples from SAMPLES (single source of truth).
const exDir = join(root, "examples");
mkdirSync(exDir, { recursive: true });
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
for (const sample of SAMPLES) {
  const file = join(exDir, slug(sample.toolName) + ".json");
  writeFileSync(file, JSON.stringify(sample, null, 2) + "\n");
}
console.log(`\nWrote ${SAMPLES.length} example(s) to examples/`);

console.log(`\n${fail ? "FAIL" : "PASS"} — ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
