import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_DEFINITIONS } from "../src/tools.js";

const root = new URL("..", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("../.codex-plugin/plugin.json", import.meta.url), "utf8"));
const provenance = JSON.parse(await readFile(new URL("../provenance/sources.json", import.meta.url), "utf8"));
const errors = [];
if (manifest.mcpServers !== "./.mcp.json") errors.push("bundled MCP configuration reference is missing");
const mcp = await readFile(new URL("../.mcp.json", import.meta.url), "utf8").then(JSON.parse).catch(() => null);
if (!mcp || Object.keys(mcp).join(",") !== "mcpServers"
  || Object.keys(mcp.mcpServers || {}).join(",") !== "opstruth"
  || Object.keys(mcp.mcpServers?.opstruth || {}).join(",") !== "url"
  || mcp.mcpServers?.opstruth?.url !== "https://mcp.opstruth.io/mcp") {
  errors.push("bundle must declare exactly the canonical remote MCP URL without credentials or local commands");
}

if (manifest.name !== "opstruth") errors.push("plugin name must remain opstruth");
if (manifest.version !== "0.4.1") errors.push("plugin version mismatch");
if (manifest.author?.name !== "AYOBAMI JOHN HAASTRUP") errors.push("verified publisher name mismatch");
if (manifest.skills !== "./skills/") errors.push("skills path must be relative");
if (manifest.interface?.logo !== "./assets/logo-mark.png") errors.push("interface logo must reference the square product mark");
if (manifest.interface?.composerIcon !== "./assets/logo-mark.png") errors.push("composer icon must reference the square product mark");
const requiredListingURLs = {
  websiteURL: "https://opstruth.io",
  supportURL: "https://mcp.opstruth.io/support",
  privacyPolicyURL: "https://mcp.opstruth.io/privacy",
  termsOfServiceURL: "https://mcp.opstruth.io/terms",
};
for (const [field, expected] of Object.entries(requiredListingURLs)) {
  if (manifest.interface?.[field] !== expected) errors.push(`interface.${field} must reference the canonical public URL`);
}
if (!Array.isArray(manifest.interface?.capabilities)) errors.push("interface.capabilities must be an array");
for (const legacy of ["website", "support", "privacyPolicy", "termsOfService"]) {
  if (legacy in manifest.interface) errors.push(`unsupported legacy listing field: ${legacy}`);
}

if (!Array.isArray(provenance.sources) || provenance.sources.length < 6) errors.push("provenance must cover all source systems");

const logo = await stat(new URL(`../${manifest.interface?.logo || "missing"}`, import.meta.url)).catch(() => null);
if (!logo?.isFile() || logo.size === 0) errors.push("square product mark is missing or empty");

const skillRoot = new URL("../skills", import.meta.url);
const skillNames = await readdir(skillRoot);
if (skillNames.length !== 6) errors.push(`expected 6 skills, found ${skillNames.length}`);
for (const name of skillNames) {
  const directory = join(fileURLToPath(skillRoot), name);
  if (!(await stat(directory)).isDirectory()) continue;
  const skill = await readFile(join(directory, "SKILL.md"), "utf8");
  const agent = await readFile(join(directory, "agents/openai.yaml"), "utf8");
  if (!skill.startsWith("---\nname:")) errors.push(`${name}: invalid SKILL.md frontmatter`);
  if (!skill.includes(`name: ${name}\n`)) errors.push(`${name}: folder and frontmatter name differ`);
  if (!/description: .{30,}/.test(skill)) errors.push(`${name}: description is missing or too short`);
  const dependency = agent.split(/\r?\n/).map(line => line.trim());
  for (const field of ['- type: "mcp"', 'value: "opstruth"', 'transport: "streamable_http"', 'url: "https://mcp.opstruth.io/mcp"']) {
    if (dependency.filter(line => line === field).length !== 1) errors.push(`${name}: MCP dependency mismatch for ${field}`);
  }
  const references = new Set(skill.match(/\bopstruth_[a-z0-9_]+\b/g) || []);
  if (!references.size) errors.push(`${name}: skill does not name a callable tool`);
  for (const reference of references) {
    if (!TOOL_DEFINITIONS.some(tool => tool.name === reference)) errors.push(`${name}: unknown MCP tool ${reference}`);
  }
}

const toolNames = TOOL_DEFINITIONS.map((tool) => tool.name);
if (new Set(toolNames).size !== toolNames.length) errors.push("tool names must be unique");
if (TOOL_DEFINITIONS.length !== 21) errors.push(`expected 21 tools, found ${TOOL_DEFINITIONS.length}`);
const openWorldTools = new Set([
  "opstruth_inspect_repository",
  "opstruth_audit_repository",
  "opstruth_trace_routes",
  "opstruth_audit_environment",
  "opstruth_audit_secrets",
  "opstruth_review_api_contracts",
  "opstruth_review_migrations",
  "opstruth_check_github_handoff",
  "opstruth_check_deployment",
  "opstruth_prepare_sandbox_verification",
  "opstruth_probe_deployment",
  "opstruth_snapshot_evidence",
  "opstruth_verify_execution_result",
  "opstruth_attest_donestate_handoff",
]);
for (const tool of TOOL_DEFINITIONS) {
  if (tool.annotations?.readOnlyHint !== true) errors.push(`${tool.name}: must be read-only`);
  if (tool.annotations?.destructiveHint !== false) errors.push(`${tool.name}: destructive annotation mismatch`);
  if (openWorldTools.has(tool.name) && tool.annotations?.openWorldHint !== true) errors.push(`${tool.name}: must declare open-world access`);
  if (!openWorldTools.has(tool.name) && tool.annotations?.openWorldHint !== false) errors.push(`${tool.name}: open-world annotation mismatch`);
  if (!tool.inputSchema || !tool.outputSchema) errors.push(`${tool.name}: schemas required`);
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`plugin validation passed: ${skillNames.length} skills, ${TOOL_DEFINITIONS.length} tools, ${provenance.sources.length} provenance sources`);
