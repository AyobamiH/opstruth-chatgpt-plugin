import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalBytes } from "../src/canonical.js";
import { buildEvidenceGraph } from "../src/evidence-graph.js";
import { fingerprint, issue, verifyRelease } from "../verification-kits/donestate-worker-v1/verify.js";

const at = "2027-01-01T12:00:00.000Z";
const repo = "AyobamiH/donestate", id = "1348643925", origin = "https://donestate.proofandstate.com";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const signer = generateKeyPairSync("ed25519");
const digest = s => s.repeat(64);
const uuid = s => [8, 4, 4, 4, 12].map(n => s.repeat(n)).join("-");
function version(s, d) {
  return { deployment: uuid(d), version: uuid(s), etag: digest(s), commit: s.repeat(40),
    bundle: digest(s), bindings: digest("b"), runtime: digest("c"), handlers: digest("d") };
}
const current = version("1", "2"), previous = version("3", "4");
const graph = await buildEvidenceGraph({ observedAt: at, repositorySnapshot: {
  repository: { providerRepositoryId: id, fullName: repo, defaultBranch: "main", visibility: "public",
    archived: false, fork: false, headCommitSha: current.commit, htmlUrl: "https://github.com/" + repo },
}, env: {
  OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: signer.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: signer.publicKey.export({ format: "pem", type: "spki" }).toString(),
} });
const target = { repositoryName: repo, repositoryId: id, current, previous, tree: "a".repeat(40),
  service: "donestate-mcp", accountHash: digest("5"), environment: "production", origin,
  graphSigner: graph.proof.signerFingerprint, releaseSigner: await fingerprint(publicKey),
  replayHarness: digest("6"), sourceMap: digest("7") };
function observed(p) {
  return { ...p, id: p.version, persistent: true, message: "Release " + p.commit };
}
const before = [previous, current].map((p, i) => ({ id: p.deployment,
  created_on: i ? at : "2026-12-31T00:00:00Z", versions: [{ version_id: p.version, percentage: 100 }] }));
const required = [["Cloudflare Pages", 85455], ["local-ci/linux-node22", null],
  ["local-ci/linux-node24", null], ["local-ci/linux-node24-provider", null]];
const a = "current", b = "rollback/rebuilt";
const fixture = { start: at, end: at, graph,
  ci: { repositoryId: id, tree: target.tree, commit: current.commit, required, results: required.map(r => [...r, "success"]) },
  deployment: { current: observed(current), previous: observed(previous), before, after: structuredClone(before),
    entry: "server.js", modules: [["server.js", current.bundle], ["server.js.map", target.sourceMap]],
    hostname: new URL(origin).hostname, service: target.service, environment: target.environment,
    accountHash: target.accountHash, rebuild: current.bundle },
  runtime: { at, discovery: [200, origin, origin + "/authorize", origin + "/oauth/token", ["S256"]],
    resource: [200, origin + "/mcp", [origin], ["donestate:execute"]],
    challenges: [["/mcp", 401, "Bearer", origin + "/.well-known/oauth-protected-resource/mcp", "donestate:execute"],
      ["/mcp/account/v1", 401, "Bearer", origin + "/.well-known/oauth-protected-resource/mcp/account/v1",
        "donestate:account:read donestate:account:delete"]] },
  replay: { at, harness: target.replayHarness, digests: { [a]: current.bundle, [b]: previous.bundle },
    trials: [[b, a, b], [a, a, b], [a, b, a]].map(([create, settle, reopen], i) => ({
      create, settle, reopen, chainHead: digest(String(i)), initialEvents: 3, finalEvents: 4, confirmations: 1,
      stops: 1, drops: 1, actions: 1, observations: [true, false], external: 0, wrong: 0, duplicateEvents: 0,
      state: "CANCELLED", leaseReleased: true, checkpointCleared: true, syntheticDataErased: true,
    })) },
};
const mint = e => issue(e, target, privateKey, at);
const verify = r => verifyRelease(r, target, publicKey, at);
test("scoped acceptance preserves the original graph and does not claim live rollback", async () => {
  const d = await verify(await mint(fixture));
  assert.equal(d.verdict, "SCOPED_PASS");
  assert.equal(d.graphVerdict, "PARTIAL");
  assert.equal(d.liveRollbackPerformed, false);
});
test("pending cleanup cleared without a confirmation is signed negative", async () => {
  const e = structuredClone(fixture);
  Object.assign(e.replay.trials[2], { confirmations: 0, finalEvents: 3 });
  const d = await verify(await mint(e));
  assert.equal(d.verdict, "NOT_READY");
  assert.equal(d.runtimeOAuthBoundary, true);
  assert.deepEqual(d.failures, [{ trial: 3, reason: "confirmation" }]);
});
test("reject substitution, altered graph, incomplete replay and expiry", async () => {
  const r = await mint(fixture);
  await assert.rejects(verifyRelease(r, target, signer.publicKey, at), /trust_mismatch/);
  await assert.rejects(verifyRelease(r, { ...target, environment: "preview" }, publicKey, at), /trust_mismatch/);
  await assert.rejects(verifyRelease(r, target, publicKey, "2027-01-01T12:05:00Z"), /expired/);
  await assert.rejects(verifyRelease(r, target, publicKey, "2027-01-01T11:59:59Z"), /future/);
  await assert.rejects(issue(fixture, { ...target, graphSigner: target.releaseSigner }, privateKey, at), /separate/);
  for (const edit of [
    e => { e.graph.subject.commitSha = previous.commit; }, e => e.replay.trials.pop(),
    e => { e.replay.trials[2] = e.replay.trials[1]; }, e => { e.replay.digests.current = previous.bundle; },
    e => { e.ci.tree = "b".repeat(40); }, e => { e.start = "invalid"; },
  ]) {
    const e = structuredClone(fixture);
    edit(e);
    await assert.rejects(mint(e));
  }
  r.body.assessment.verdict = "NOT_READY";
  await assert.rejects(verify(r), /bad_signature/);
  r.signature = sign(null, canonicalBytes("opstruth.donestate-worker.v1\0", r.body), privateKey).toString("base64");
  await assert.rejects(verify(r), /incorrect_assessment/);
});
test("wrong route, split traffic, CI mismatch and unsafe replay never pass", async () => {
  for (const edit of [
    e => { e.deployment.hostname = "preview.example"; }, e => { e.deployment.after[1].versions[0].percentage = 90; },
    e => { e.deployment.modules[0][1] = previous.bundle; }, e => { e.deployment.previous.etag = current.etag; },
    e => { e.runtime.challenges[1][1] = 200; }, e => { e.runtime.discovery[4] = ["plain"]; },
    e => { e.ci.results[0][1] = 1; }, e => e.ci.results.pop(), e => { e.replay.trials[1].stops = 2; },
    e => { e.replay.trials[0].external++; }, e => { e.replay.trials[0].syntheticDataErased = false; },
  ]) {
    const e = structuredClone(fixture);
    edit(e);
    assert.equal((await verify(await mint(e))).verdict, "NOT_READY");
  }
});

import { policyDigest, workerReleaseResponse } from "../src/worker-release.js";
import { OPSTRUTH_RECEIPT_DOMAIN, stableJson } from "../src/utils.js";
import { verify as checkSignature } from "node:crypto";

async function stagedFixture() {
  const now = new Date().toISOString();
  const standby = { ...version("5", "6"), harness: digest("7"), tree: "8".repeat(40), recipeSha256: digest("9") };
  delete standby.deployment;
  const t = { ...target, standby };
  const env = {
    OPSTRUTH_DONESTATE_RELEASE_POLICY: await policyDigest(t), OPSTRUTH_BUILD_COMMIT: "a".repeat(40),
    OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: signer.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: signer.publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
  const e = structuredClone(fixture);
  e.start = e.end = e.runtime.at = e.replay.at = now;
  e.graph = await buildEvidenceGraph({ observedAt: now, repositorySnapshot: {
    repository: { providerRepositoryId: id, fullName: repo, defaultBranch: "main", visibility: "public",
      archived: false, fork: false, headCommitSha: standby.commit, htmlUrl: "https://github.com/" + repo },
  }, env });
  e.standbyCi = { ...structuredClone(e.ci), commit: standby.commit, tree: standby.tree,
    recipeSha256: standby.recipeSha256, activeAncestor: current.commit };
  e.deployment.standby = { ...observed(standby), selected: standby.version, traffic: 0, uploadDigest: standby.bundle };
  e.standbyReplay = JSON.parse(JSON.stringify(e.replay).replaceAll(b, "check-20270102/candidate"));
  e.standbyReplay.digests["check-20270102/candidate"] = standby.bundle;
  e.standbyReplay.harness = standby.harness;
  e.standbyReplay.trials.forEach((r, i) => { r.chainHead = digest(String(i + 4)); });
  Object.assign(e.replay.trials[2], { confirmations: 0, finalEvents: 3 });
  return { e, t, env };
}
const post = (report, env) => workerReleaseResponse(new Request("https://example.org/verify/donestate-worker/v1", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ report, publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString() }),
}), env);

test("authenticated evidence gets a signed assessment only for the pinned standby", async () => {
  const { e, t, env } = await stagedFixture();
  const r = await issue(e, t, privateKey);
  const res = await post(r, env);
  assert.equal(res.status, 200);
  const { receipt, ...payload } = await res.json();
  assert.equal(payload.decision.verdict, "SCOPED_PASS");
  assert.equal(payload.decision.implicitRollbackAllowed, false);
  assert.equal(payload.decision.predecessorFailures[0].trial, 3);
  assert.equal(payload.decision.rollbackVersion, t.standby.version);
  assert.ok(checkSignature(null, Buffer.from(OPSTRUTH_RECEIPT_DOMAIN + stableJson(payload)),
    signer.publicKey, Buffer.from(receipt.signatureBase64, "base64")));
  assert.equal((await post(r, {})).status, 503);
  assert.equal((await post(r, { ...env, OPSTRUTH_DONESTATE_RELEASE_POLICY: "sha256:" + digest("0") })).status, 403);
  r.body.assessment.verdict = "NOT_READY";
  assert.equal((await post(r, env)).status, 400);
});
test("reject wrong source, traffic, missing CI, stale evidence and lost confirmation", async () => {
  const { e, t, env } = await stagedFixture();
  for (const change of [
    d => { d.deployment.standby.selected = previous.version; }, d => { d.deployment.standby.traffic = 1; },
    d => { d.deployment.standby.uploadDigest = current.bundle; }, d => { d.standbyCi.results.pop(); },
    d => { d.standbyReplay.trials[2].confirmations = 0; },
  ]) {
    const bad = structuredClone(e);
    change(bad);
    const response = await post(await issue(bad, t, privateKey), env);
    assert.equal((await response.json()).decision.verdict, "NOT_READY");
  }
  for (const change of [
    d => { d.standbyReplay.at = "2000-01-01T00:00:00Z"; }, d => { d.standbyCi.activeAncestor = previous.commit; },
    d => { d.standbyReplay = d.replay; }, d => { d.standbyCi.recipeSha256 = digest("f"); },
  ]) {
    const bad = structuredClone(e);
    change(bad);
    await assert.rejects(issue(bad, t, privateKey));
  }
});
