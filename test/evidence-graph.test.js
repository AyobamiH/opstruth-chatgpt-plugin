import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonicalDigest, withoutFields } from "../src/canonical.js";
import { buildEvidenceGraph, compareEvidenceGraphs, detectContradictions, verifyEvidenceGraph } from "../src/evidence-graph.js";
import { loadRepositorySnapshot } from "../src/github.js";
import { signProtocolArtifact } from "../src/protocol.js";
import { validateAgainstSchema } from "../scripts/validate-contracts.mjs";
import { installGithubFetchMock } from "./fixtures.js";

const graphSchema = JSON.parse(await readFile(new URL("../schemas/evidence-graph.schema.json", import.meta.url), "utf8"));
const deltaSchema = JSON.parse(await readFile(new URL("../schemas/evidence-delta.schema.json", import.meta.url), "utf8"));

function signingEnv() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

async function fixtureGraph(env, observedAt = "2026-08-27T12:00:00Z") {
  const snapshot = await loadRepositorySnapshot("Example/project", {}, {});
  return buildEvidenceGraph({ repositorySnapshot: snapshot, observedAt, env });
}

test("Evidence Graph v1 is deterministic, schema-valid and independently verifiable", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const first = await fixtureGraph(env);
    const second = await fixtureGraph(env);
    assert.deepEqual(first, second);
    assert.deepEqual(validateAgainstSchema(first, graphSchema), []);
    assert.equal(first.subject.repositoryId, "424242");
    assert.equal(first.summary.verdict, "PARTIAL");
    const scope = first.nodes.find((node) => node.type === "finding" && node.attributes?.kind === "assessment_scope");
    assert.deepEqual(scope.attributes.assessed, ["ci_commit_binding", "repository_head", "repository_identity"]);
    assert.ok(scope.attributes.notAssessed.includes("release_readiness"));
    assert.equal(first.summary.assertionResults.find((item) => item.assertionId === "release.readiness")?.verdict, "UNPROVEN");
    const verification = await verifyEvidenceGraph(first, { trustedSignerFingerprints: [first.proof.signerFingerprint], now: "2026-08-27T12:00:01Z" });
    assert.equal(verification.valid, true);
    assert.equal(verification.signatureValid, true);
    assert.equal(verification.trusted, true);
    assert.equal(verification.scopeIntegrity, "scoped");
    assert.equal(verification.releaseReadiness, "UNPROVEN");
    assert.deepEqual(verification.staleNodeIds, []);
  } finally {
    restore();
  }
});

test("legacy unscoped v1 snapshots remain integrity-verifiable without gaining release proof", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const legacy = structuredClone(await fixtureGraph(env));
    const scopeIds = new Set(legacy.nodes.filter((node) => node.type === "finding" && node.attributes?.kind === "assessment_scope").map((node) => node.id));
    legacy.nodes = legacy.nodes.filter((node) => !scopeIds.has(node.id));
    legacy.edges = legacy.edges.filter((edge) => !scopeIds.has(edge.from) && !scopeIds.has(edge.to)
      && !(edge.evidenceNodeIds || []).some((id) => scopeIds.has(id)));
    legacy.summary.assertionResults = legacy.summary.assertionResults.filter((item) => item.assertionId !== "release.readiness");
    legacy.summary.counts.unproven = legacy.summary.assertionResults.filter((item) => item.verdict === "UNPROVEN").length;
    legacy.summary.counts.nodes = legacy.nodes.length;
    legacy.summary.counts.edges = legacy.edges.length;
    legacy.summary.verdict = "VERIFIED";
    const graphIdPayload = withoutFields(legacy, ["graphId", "digest", "proof"]);
    const graphIdDigest = await canonicalDigest("opstruth.evidence-graph-id.v1\0", graphIdPayload);
    legacy.graphId = `urn:opstruth:evidence-graph:${graphIdDigest.slice("sha256:".length)}`;
    const signedLegacy = await signProtocolArtifact(legacy, env);
    const verification = await verifyEvidenceGraph(signedLegacy, { now: "2026-08-27T12:00:01Z" });
    assert.equal(verification.valid, true);
    assert.equal(verification.scopeIntegrity, "legacy_unscoped");
    assert.equal(verification.releaseReadiness, "UNPROVEN");
  } finally {
    restore();
  }
});

test("tampering and subject-incompatible comparison fail closed", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const graph = await fixtureGraph(env);
    const tampered = structuredClone(graph);
    tampered.nodes[0].attributes.defaultBranch = "evil";
    const verification = await verifyEvidenceGraph(tampered, { now: "2026-08-27T12:00:01Z" });
    assert.equal(verification.valid, false);
    assert.ok(verification.errors.some((error) => error.startsWith("node_digest_mismatch")));
    await assert.rejects(() => compareEvidenceGraphs(tampered, graph, { comparedAt: "2026-08-27T12:00:01Z" }), /before_invalid/);

    const inconsistent = structuredClone(graph);
    inconsistent.summary.counts.nodes = 0;
    const resigned = await signProtocolArtifact(inconsistent, env);
    const semanticVerification = await verifyEvidenceGraph(resigned, { now: "2026-08-27T12:00:01Z" });
    assert.equal(semanticVerification.signatureValid, true);
    assert.ok(semanticVerification.errors.includes("graph_node_count_mismatch"));
    assert.ok(semanticVerification.errors.includes("graph_id_mismatch"));

    const incompatibleSnapshot = await loadRepositorySnapshot("Example/project", {}, {});
    incompatibleSnapshot.repository.providerRepositoryId = "different";
    const incompatible = await buildEvidenceGraph({ repositorySnapshot: incompatibleSnapshot, observedAt: "2026-08-27T12:00:00Z", env });
    await assert.rejects(() => compareEvidenceGraphs(graph, incompatible, { comparedAt: "2026-08-27T12:05:00Z" }), /subject_incompatible/);
  } finally {
    restore();
  }
});

test("compatible signed snapshots produce a deterministic delta", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const before = await fixtureGraph(env, "2026-08-27T12:00:00Z");
    const after = await fixtureGraph(env, "2026-08-27T12:05:00Z");
    const first = await compareEvidenceGraphs(before, after, { comparedAt: "2026-08-27T12:06:00Z", trustedSignerFingerprints: [before.proof.signerFingerprint] });
    const second = await compareEvidenceGraphs(before, after, { comparedAt: "2026-08-27T12:06:00Z", trustedSignerFingerprints: [before.proof.signerFingerprint] });
    assert.deepEqual(first, second);
    assert.deepEqual(validateAgainstSchema(first, deltaSchema), []);
    assert.deepEqual(first.nodeChanges, { added: [], removed: [], changed: [], stale: [] });
    assert.deepEqual(first.edgeChanges, { added: [], removed: [], changed: [], stale: [] });
    assert.equal(first.nodeChanges.stale.length, 0);
  } finally {
    restore();
  }
});

test("runtime observations with timestamp-derived ids compare semantically", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const snapshot = await loadRepositorySnapshot("Example/project", {}, {});
    const deploymentReport = {
      target: { environment: "production", deploymentId: "prod-1" },
      probes: [{ requestedUrl: "https://example.com/health", finalUrl: "https://example.com/health", method: "GET", status: 200, ok: true }],
    };
    const before = await buildEvidenceGraph({ repositorySnapshot: snapshot, deploymentReport, observedAt: "2026-08-27T12:00:00Z", env });
    const after = await buildEvidenceGraph({ repositorySnapshot: snapshot, deploymentReport, observedAt: "2026-08-27T12:04:00Z", env });
    const delta = await compareEvidenceGraphs(before, after, { comparedAt: "2026-08-27T12:04:30Z", trustedSignerFingerprints: [before.proof.signerFingerprint] });
    assert.deepEqual(delta.nodeChanges, { added: [], removed: [], changed: [], stale: [] });
    assert.deepEqual(delta.edgeChanges, { added: [], removed: [], changed: [], stale: [] });
  } finally {
    restore();
  }
});

test("semantic deltas still report a real current-CI change", async () => {
  const restore = installGithubFetchMock();
  try {
    const env = signingEnv();
    const snapshot = await loadRepositorySnapshot("Example/project", {}, {});
    const before = await buildEvidenceGraph({ repositorySnapshot: snapshot, observedAt: "2026-08-27T12:00:00Z", env });
    snapshot.githubStatus.workflowRuns.latest[0].conclusion = "failure";
    const after = await buildEvidenceGraph({ repositorySnapshot: snapshot, observedAt: "2026-08-27T12:04:00Z", env });
    const delta = await compareEvidenceGraphs(before, after, { comparedAt: "2026-08-27T12:04:30Z", trustedSignerFingerprints: [before.proof.signerFingerprint] });
    assert.equal(delta.nodeChanges.changed.length, 1);
    assert.match(delta.nodeChanges.changed[0], /:ci_run:/);
    assert.deepEqual(delta.verdictTransition, { from: "PARTIAL", to: "CONTRADICTED" });
  } finally {
    restore();
  }
});

test("portable snapshots retain integrity while reporting freshness expiry", async () => {
  const restore = installGithubFetchMock();
  try {
    const graph = await fixtureGraph(signingEnv(), "2026-08-27T12:00:00Z");
    const verification = await verifyEvidenceGraph(graph, { now: "2026-08-27T12:06:00Z" });
    assert.equal(verification.digestValid, true);
    assert.equal(verification.signatureValid, true);
    assert.ok(verification.staleNodeIds.length > 0);
  } finally {
    restore();
  }
});

test("deterministic contradiction rules preserve all conflict classes", () => {
  const node = (id, type, attributes) => ({ id: `urn:test:${id}`, type, attributes });
  const nodes = [
    node("commit", "commit", { role: "observed_head", sha: "a".repeat(40) }),
    node("ci", "ci_run", { currentRelease: true, headCommitSha: "b".repeat(40) }),
    node("artifact-a", "artifact", { releaseAssertion: "release-1", contentDigest: `sha256:${"a".repeat(64)}` }),
    node("artifact-b", "artifact", { releaseAssertion: "release-1", contentDigest: `sha256:${"b".repeat(64)}` }),
    node("deploy-a", "deployment", { active: true, environment: "production", commitSha: "a".repeat(40) }),
    node("deploy-b", "deployment", { active: true, environment: "production", commitSha: "b".repeat(40) }),
    node("route", "configuration", { kind: "declared_route", path: "/health", deploymentRef: "prod" }),
    node("probe", "runtime_observation", { path: "/health", deploymentRef: "prod", ok: false }),
    node("request", "action_request", { requestId: "request-1", digest: `sha256:${"c".repeat(64)}`, presentedAsCurrent: true }),
    node("receipt", "execution_receipt", { requestId: "request-1", requestDigest: `sha256:${"d".repeat(64)}` }),
    node("later", "finding", { supersedesNodeId: "urn:test:request" }),
  ];
  assert.deepEqual(detectContradictions(nodes).map((item) => item.rule), [
    "active_deployment_mismatch",
    "artifact_digest_mismatch",
    "ci_commit_mismatch",
    "declared_route_runtime_absent",
    "receipt_request_mismatch",
    "superseded_claim_presented_current",
  ]);
});

test("signed ruleset results retain independent Actions outcomes and release scope", async () => {
  const restore = installGithubFetchMock();
  const fixture = globalThis.fetch;
  const head = "1".repeat(40);
  const required = [{ context: "verify", integration_id: 85455 }, { context: "ci" }];
  const run = { id: 201, app: { id: 85455 }, name: "verify", status: "completed", conclusion: "success", head_sha: head };
  const check = { total_count: 1, check_runs: [run] };
  const ok = { context: "ci", state: "success" };
  const statuses = { sha: head, total_count: 1, statuses: [ok] };
  const env = signingEnv();
  try {
    for (const [scenario, verdict, runs, combined] of [
      ["success", "VERIFIED", check, statuses],
      ["wrong app", "UNPROVEN", { ...check, check_runs: [{ ...run, app: { id: 9 } }] }, statuses],
      ["wrong run commit", "UNPROVEN", { ...check, check_runs: [{ ...run, head_sha: "2".repeat(40) }] }, statuses],
      ["wrong status commit", "UNPROVEN", check, { ...statuses, sha: "2".repeat(40) }],
      ["partial checks", "UNPROVEN", { ...check, total_count: 2 }, statuses],
      ["partial statuses", "UNPROVEN", check, { ...statuses, total_count: 2 }],
      ["missing context", "UNPROVEN", check, { ...statuses, total_count: 0, statuses: [] }],
      ["pending", "UNPROVEN", check, { ...statuses, statuses: [{ ...ok, state: "pending" }] }],
      ["quota", "UNPROVEN", null, statuses],
      ["rules quota", "UNPROVEN", null, null],
      ["duplicate", "CONTRADICTED", check, { ...statuses, total_count: 2, statuses: [ok, { ...ok, state: "failure" }] }],
      ["other order", "CONTRADICTED", { total_count: 2, check_runs: [{ ...run, conclusion: "failure" }, run] }, statuses],
    ]) {
      globalThis.fetch = async request => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/rules/branches/main")) {
          if (scenario === "rules quota") return new Response("", { status: 429 });
          return Response.json([{ type: "required_status_checks", parameters: { required_status_checks: required } }]);
        }
        if (path.endsWith("/actions/runs")) {
          const body = await (await fixture(request)).json();
          body.workflow_runs[0].conclusion = "failure";
          return Response.json(body);
        }
        if (path.endsWith("/commits/" + head + "/check-runs")) return runs ? Response.json(runs) : new Response("", { status: 429 });
        if (path.endsWith("/commits/" + head + "/status")) return Response.json(combined);
        return fixture(request);
      };
      const repositorySnapshot = await loadRepositorySnapshot("Example/project", {}, {}, { evidenceOnly: true });
      const graph = await buildEvidenceGraph({ repositorySnapshot, env });
      const result = id => graph.summary.assertionResults.find(a => a.assertionId === id)?.verdict;
      assert.equal(result("ci.ruleset_checks"), verdict, scenario);
      assert.equal(result("ci.commit_binding"), "CONTRADICTED", scenario);
      assert.equal(result("release.readiness"), "UNPROVEN", scenario);
      assert.equal(graph.summary.verdict, "CONTRADICTED", scenario);
      assert.deepEqual(validateAgainstSchema(graph, graphSchema), []);
      const verified = await verifyEvidenceGraph(graph, { trustedSignerFingerprints: [graph.proof.signerFingerprint] });
      assert.ok(verified.valid && verified.trusted && verified.signatureValid, scenario);
    }
  } finally {
    restore();
  }
});

test("only complete provider evidence distinguishes blocked Actions from a failed test", async () => {
  const restore = installGithubFetchMock();
  const fixture = globalThis.fetch;
  const head = "1".repeat(40);
  const env = signingEnv();
  const workflow = { id: 101, run_attempt: 1, check_suite_id: 701, name: "Tests", head_sha: head,
    status: "completed", conclusion: "failure" };
  const job = { id: 301, run_id: 101, run_attempt: 1, head_sha: head, runner_id: 0, steps: [],
    status: "completed", conclusion: "failure" };
  const check = { id: 301, head_sha: head, name: "hosted", app: { id: 15368, slug: "github-actions" },
    status: "completed", conclusion: "failure", check_suite: { id: 701 }, output: { annotations_count: 1 } };
  const annotation = { path: ".github", annotation_level: "failure",
    message: "The job was not started because your account is locked due to a billing issue." };
  try {
    for (const scenario of ["blocked", "matrix cancellation", "executed", "runner allocated", "wrong app",
      "wrong attempt", "wrong job", "wrong head", "missing jobs", "partial jobs", "rate limit",
      "other diagnostic", "spoofed annotation", "unproven gate", "too many failures", "different suite",
      "only cancelled", "other executed failure"]) {
      const run = { ...workflow };
      const current = { ...job };
      const checks = [{ ...check }];
      const jobs = [current];
      const runs = [{ ...run, id: 100, conclusion: "success", check_suite_id: 700 }, run];
      const note = { ...annotation };
      if (scenario === "matrix cancellation") {
        jobs.push({ ...job, id: 302, conclusion: "cancelled" });
        checks.push({ ...check, id: 302, conclusion: "cancelled" });
      }
      if (scenario === "executed") current.steps = [{ conclusion: "failure" }];
      if (scenario === "runner allocated") current.runner_id = 5;
      if (scenario === "wrong app") checks[0].app = { id: 1, slug: "github-actions" };
      if (scenario === "wrong attempt") current.run_attempt = 2;
      if (scenario === "wrong job") current.run_id = 102;
      if (scenario === "wrong head") current.head_sha = "2".repeat(40);
      if (scenario === "different suite") run.check_suite_id = 799;
      if (scenario === "only cancelled") checks[0].conclusion = current.conclusion = "cancelled";
      if (scenario === "missing jobs") jobs.length = 0;
      if (scenario === "other diagnostic") note.message = "Tests failed";
      if (scenario === "spoofed annotation") note.path = "src/test.js";
      if (scenario === "too many failures") for (let id = 102; id <= 105; id++) runs.push({ ...run, id });
      if (scenario === "other executed failure") {
        runs.push({ ...run, id: 102, check_suite_id: 702 });
        checks.push({ ...check, id: 303, check_suite: { id: 702 } });
      }
      let lookups = 0;
      globalThis.fetch = async request => {
        const path = new URL(request.url).pathname;
        assert.equal(request.method, "GET");
        if (path.endsWith("/rules/branches/main")) return Response.json([{ type: "required_status_checks",
          parameters: { required_status_checks: [{ context: scenario === "unproven gate" ? "unknown" : "ci" }] } }]);
        if (path.endsWith("/actions/runs")) return Response.json({ total_count: runs.length, workflow_runs: runs });
        if (path.endsWith("/check-runs")) return Response.json({ total_count: checks.length, check_runs: checks });
        if (path.endsWith("/runs/101/attempts/1/jobs")) {
          lookups++;
          return Response.json({ total_count: scenario === "partial jobs" ? 2 : jobs.length, jobs });
        }
        if (path.endsWith("/runs/102/attempts/1/jobs")) return Response.json({ total_count: 1,
          jobs: [{ ...job, id: 303, run_id: 102, steps: [{ conclusion: "failure" }] }] });
        if (path.endsWith("/check-runs/301/annotations")) {
          lookups++;
          return scenario === "rate limit" ? new Response("", { status: 429 }) : Response.json([note]);
        }
        return fixture(request);
      };
      const repositorySnapshot = await loadRepositorySnapshot("Example/project", {}, {}, { evidenceOnly: true });
      const graph = await buildEvidenceGraph({ repositorySnapshot, env });
      const blocked = ["blocked", "matrix cancellation"].includes(scenario);
      const node = graph.nodes.find(item => item.subjectRef.runId === "101");
      assert.equal(node.attributes.conclusion, "failure");
      assert.equal(Boolean(node.attributes.executionBlock), blocked, scenario);
      assert.equal(graph.edges.some(edge => edge.to === node.id && edge.type === "tested_by"), !blocked, scenario);
      assert.equal(graph.summary.verdict, blocked ? "PARTIAL" : "CONTRADICTED", scenario);
      assert.equal(graph.summary.assertionResults.find(item => item.assertionId === "ci.commit_binding").verdict,
        blocked ? "UNPROVEN" : "CONTRADICTED", scenario);
      if (["too many failures", "unproven gate"].includes(scenario)) assert.equal(lookups, 0);
      const verified = await verifyEvidenceGraph(graph, { trustedSignerFingerprints: [graph.proof.signerFingerprint] });
      assert.ok(verified.valid && verified.trusted && verified.signatureValid, scenario);
      assert.equal(verified.releaseReadiness, "UNPROVEN");
    }
  } finally {
    restore();
  }
});
