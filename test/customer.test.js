import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { loadRepositorySnapshot, parseRepository } from "../src/github.js";
import { checkGithubHandoff, traceRoutes, fullAudit } from "../src/audits.js";
import { callTool } from "../src/tools.js";
import { handleRpc } from "../src/worker.js";
import { probeDeployment } from "../src/deployment.js";
import { planWorkflow } from "../src/capabilities.js";
import { installGithubFetchMock, installRateLimitedGithubFetchMock } from "./fixtures.js";

const repo = "Example/project";
const head = "1".repeat(40);
const install = (t, mock = installGithubFetchMock) => {
  t.after(mock());
  return globalThis.fetch;
};

test("clone URL with a trailing slash and query resolves to the same public repository", () => {
  for (const raw of [repo + "/", repo + ".git/", "https://github.com/Example/project.git/?ref=share#top"]) {
    assert.equal(parseRepository(raw).fullName, repo);
  }
});

test("do not silently substitute the default branch or accept embedded credentials", () => {
  for (const path of ["https://github.com/Example/project/tree/other", "https://github.com/Example/project/pull/1",
    "https://user@github.com/Example/project", "https://github.com:8443/Example/project", "https://github.com/Example/project/../other"]) {
    assert.throws(() => parseRepository(path));
  }
});

test("first inspection needs only identity, branch, immutable tree and optional root manifest", async (t) => {
  const fixture = install(t);
  const reads = [];
  globalThis.fetch = async (request) => {
    reads.push(new URL(request.url).pathname);
    return fixture(request);
  };
  const result = await callTool("opstruth_inspect_repository", { repository_url: repo });
  assert.deepEqual(reads, ["/repos/Example/project", "/repos/Example/project/branches/main",
    "/repos/Example/project/git/trees/" + "a".repeat(40), "/Example/project/" + head + "/package.json"]);
  assert.deepEqual(result.structuredContent.map.packageScriptNames, ["build", "deploy", "test"]);
  assert.equal(result.structuredContent.nextStep.tool, "opstruth_audit_repository");
  assert.match(result.content[0].text, /11111111/);
  assert.match(result.content[0].text, /opstruth_audit_repository/);
});

test("blocked first call gives a safe recovery step and keeps the protocol failure", async () => {
  const writes = [];
  const pending = [];
  const r = await handleRpc({ jsonrpc: "2.0", method: "tools/call", id: 7,
    params: { name: "opstruth_inspect_repository", arguments: { repository_url: "https://wrong.example/hidden" } } },
    new Request("https://example.test/mcp"), { OPSTRUTH_ANALYTICS: { writeDataPoint: p => writes.push(p) } },
    { waitUntil: p => pending.push(p) });
  await Promise.all(pending);
  assert.equal(writes[0].blobs[9], "input_invalid");
  assert.doesNotMatch(JSON.stringify(writes), /hidden|wrong.example/);
  assert.ok(r.result.isError);
  assert.match(r.result.structuredContent.nextSafeStep, /owner\/name/);
  assert.doesNotMatch(JSON.stringify(r), /hidden/);
});

test("a missing manifest read never appears as a clean map", async (t) => {
  const fixture = install(t);
  globalThis.fetch = async request => request.url.endsWith("/package.json") ? new Response(null, {status: 503}) : fixture(request);
  const r = await callTool("opstruth_inspect_repository", { repository_url: repo });
  assert.equal(r.structuredContent.status, "partial");
  assert.match(r.structuredContent.warnings.join(" "), /package.json/);
});

test("a failed optional read retains the pinned tree, but never reports clean coverage or uses short contents", async (t) => {
  const fixture = install(t);
  for (const read of [
    () => { throw new TypeError("simulated upstream interruption"); },
    () => new Response('{"scripts":{"bogus":"x"}}'),
  ]) {
    globalThis.fetch = async request => request.url.endsWith("/package.json") ? read() : fixture(request);
    const r = await callTool("opstruth_inspect_repository", { repository_url: repo });
    assert.equal(r.structuredContent.status, "partial");
    assert.equal(r.structuredContent.repository.headCommitSha, head);
    assert.deepEqual(r.structuredContent.map.packageScriptNames, []);
    assert.match(r.structuredContent.warnings.join(" "), /package.json/);
    assert.doesNotMatch(JSON.stringify(r), /simulated upstream interruption|bogus/);
  }
});

test("archive-only evidence never verifies a default branch, CI or named licence", async (t) => {
  install(t, installRateLimitedGithubFetchMock);
  const snapshot = await loadRepositorySnapshot(repo);
  const audit = fullAudit(snapshot);
  assert.equal(audit.status, "partial");
  assert.ok(!audit.verified.includes("Default branch"));
  assert.equal(audit.details.githubHandoff.licence.githubSpdx, null);
  assert.equal(audit.details.githubHandoff.signalAssessments.checkRuns.verdict, "UNPROVEN");
  assert.match(audit.nextStep.reason, /GitHub/);
});

test("Worker comparisons, root Pages index and Next slots map to static paths only", async () => {
  const worker = await readFile(new URL("../src/worker.js", import.meta.url), "utf8");
  const report = traceRoutes({ repository: {}, limits: {}, tree: ["pages/index.tsx", "app/(view)/@modal/help/page.tsx"].map(path => ({path,type:"blob"})),
    files: [{ path:"src/worker.js", text: worker }, { path:"README.md", text:'app.get("/fake", fn)' }] });
  const paths = report.routes.map(x => x.path);
  for (const path of ["/mcp", "/health", "/help", "/"]) assert.ok(paths.includes(path), path);
  assert.ok(!paths.includes("/fake") && !paths.includes("/index"));
  assert.ok(report.notVerified.includes("Route reachability"));
});

test("successful first page of checks cannot establish complete or mismatched CI", async (t) => {
  install(t);
  const s = await loadRepositorySnapshot(repo);
  const check = () => checkGithubHandoff(s).githubHandoff.signalAssessments.checkRuns.verdict;
  s.githubStatus.checkRuns.totalObserved = 101;
  assert.equal(check(), "UNPROVEN");
  s.githubStatus.checkRuns.totalObserved = 1;
  s.githubStatus.checkRuns.latest[0].headSha = "2".repeat(40);
  assert.equal(check(), "UNPROVEN");
  s.githubStatus.checkRuns.latest[0].headSha = head;
  s.githubStatus.checkRuns.latest[0].conclusion = "failure";
  assert.equal(check(), "RISKY");
});

test("a successful sign-in page cannot prove the requested deployment path", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async req => req.url.endsWith("/health")
    ? new Response(null, {status:302,headers:{location:"/login"}})
    : new Response(null,{status:200});
  const r = await probeDeployment({deployment_url:"https://service.example/health"});
  assert.notEqual(r.status, "healthy");
  assert.equal(r.probes[0].ok, false);
  assert.equal(r.verified.length, 0);
});

test("recurring comparisons collect a new snapshot before comparing against the supplied baseline", () => {
  const p = planWorkflow("what changed since my last snapshot?", repo);
  assert.equal(p.authority, "read_only");
  assert.deepEqual(p.stages.map(s => s.tool), ["opstruth_inspect_repository", "opstruth_snapshot_evidence", "opstruth_compare_snapshots"]);
  assert.equal(p.automaticAction, false);
  assert.match(p.stages.at(-1).requires, /prior/);
  assert.equal(planWorkflow("compare snapshots then deploy",repo).authority,"read_then_approval_required");
});

test("mismatched Git tree cannot contribute to a signed report", async (t) => {
  const fixture = install(t);
  globalThis.fetch = async request => request.url.includes("/git/trees/")
    ? Response.json({ sha: "b".repeat(40), tree: [] }) : fixture(request);
  await assert.rejects(loadRepositorySnapshot(repo), /verify the repository tree/);
});

test("unknown protection and missing or incomplete status pages remain unverified", async (t) => {
  const fixture = install(t);
  globalThis.fetch = async request => {
    const response = await fixture(request);
    if (!request.url.includes("/branches/")) return response;
    const payload = await response.json();
    delete payload.protected;
    return Response.json(payload);
  };
  const s = await loadRepositorySnapshot(repo);
  s.githubStatus.commitStatus.totalObserved = 2;
  s.githubStatus.workflowRuns.totalObserved = 21;
  const result = checkGithubHandoff(s);
  assert.equal(result.status, "partial");
  assert.ok(result.notVerified.includes("Branch protection"));
  assert.equal(result.githubHandoff.signalAssessments.commitStatus.verdict, "UNPROVEN");
  assert.equal(result.githubHandoff.signalAssessments.workflowRuns.verdict, "UNPROVEN");
});

test("an origin redirect is never contacted, a trailing slash is allowed", async (t) => {
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  const calls = [];
  globalThis.fetch = async r => {
    calls.push(r.url);
    return r.url.endsWith("/") ? new Response(null, { status: 204 })
      : new Response(null, { status: 301, headers: { location: r.url.endsWith("/health") ? "/health/" : "https://other.example/" } });
  };
  const result = await probeDeployment({deployment_url: "https://service.example", health_paths: ["/health", "/ready"]});
  assert.equal(result.status, "partial");
  assert.equal(result.probes[0].ok, true);
  assert.equal(result.probes[1].ok, false);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => url.startsWith("https://service.example/")));
});
