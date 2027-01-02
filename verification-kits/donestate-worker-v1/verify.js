// Offline DoneState Worker acceptance. No target credentials or network operations.
import { Buffer } from "node:buffer";
import { createPublicKey, sign, verify } from "node:crypto";
import { canonicalBytes, canonicalJson, sha256Digest } from "../../src/canonical.js";
import { verifyEvidenceGraph } from "../../src/evidence-graph.js";

const DOMAIN = "opstruth.donestate-worker.v1\0";
const same = (a, b) => canonicalJson(a) === canonicalJson(b);
const hash = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const sha = (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const pin = (s) => typeof s === "string" && s.startsWith("sha256:") && hash(s.slice(7));
const uuid = (s) => typeof s === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s);
const origin = "https://donestate.proofandstate.com";
const worker = "donestate-mcp";
const required = [
  ["Cloudflare Pages", 85455], ["local-ci/linux-node22", null],
  ["local-ci/linux-node24", null], ["local-ci/linux-node24-provider", null],
];
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}
function time(value) {
  check(typeof value === "string" && Number.isFinite(Date.parse(value)) && value.endsWith("Z"), "invalid_time");
  return Date.parse(value);
}

export async function fingerprint(key) {
  check(key.type === "public" && key.asymmetricKeyType === "ed25519", "public_ed25519_required");
  return sha256Digest(key.export({ format: "der", type: "spki" }));
}

function validateTarget(t) {
  check(pin(t.graphSigner) && pin(t.releaseSigner) && t.graphSigner !== t.releaseSigner, "separate_pins_required");
  check(t.repositoryId === "1348643925" && t.repositoryName === "AyobamiH/donestate" &&
    t.environment === "production" && t.origin === origin && t.service === worker &&
    hash(t.accountHash) && sha(t.tree) && hash(t.replayHarness) && hash(t.sourceMap), "target");
  for (const v of [t.current, t.previous]) {
    check(uuid(v.deployment) && uuid(v.version) && sha(v.commit) && hash(v.bundle) &&
      hash(v.etag) && hash(v.bindings) && hash(v.runtime) && hash(v.handlers), "version_pin");
  }
  for (const k of ["deployment", "version", "commit", "bundle"]) {
    check(t.current[k] !== t.previous[k], "indistinguishable_predecessor");
  }
}

async function inspectGraph(g, t, now) {
  const result = await verifyEvidenceGraph(g, { trustedSignerFingerprints: [t.graphSigner], now });
  check(result.valid && result.digestValid && result.trusted && result.signatureValid &&
    result.scopeIntegrity === "scoped" && !result.staleNodeIds.length &&
    time(g.createdAt) <= time(now) && time(now) - time(g.createdAt) < 300000, "graph_invalid_or_expired");
  const observedHead = t.standby?.commit ?? t.current.commit;
  const subject = { provider: "github", repositoryId: t.repositoryId,
    repositoryName: t.repositoryName, commitSha: observedHead };
  check(same(g.subject, subject), "graph_subject");
  const branches = g.nodes.filter(n => n.type === "branch");
  check(branches.length === 1 && branches[0].attributes.name === "main" &&
    branches[0].attributes.headCommitSha === observedHead, "graph_branch");
  for (const [id, expected] of [["repository.identity", t.repositoryId], ["repository.head_commit", observedHead]]) {
    const rows = g.summary.assertionResults.filter(r => r.assertionId === id);
    check(rows.length === 1 && rows[0].verdict === "VERIFIED" && rows[0].observed === expected, "graph_assertion");
  }
  return !g.summary.contradictions.length && !g.summary.assertionResults.some(r => r.verdict === "CONTRADICTED");
}

function versionMatches(v, p) {
  return v.id === p.version && v.etag === p.etag && v.message.split(" ").at(-1) === p.commit &&
    v.bindings === p.bindings && v.runtime === p.runtime && v.handlers === p.handlers &&
    v.persistent === true && v.bundle === p.bundle;
}
function single(d, p) {
  return d.id === p.deployment && same(d.versions, [{ version_id: p.version, percentage: 100 }]);
}
function deployed(d, t) {
  return same(d.before, d.after) && d.before.length === 2 &&
    single(d.before[0], t.previous) && single(d.before[1], t.current) &&
    time(d.before[0].created_on) < time(d.before[1].created_on) &&
    d.accountHash === t.accountHash && d.hostname === new URL(origin).hostname &&
    d.service === worker && d.environment === "production" && d.entry === "server.js" &&
    same(d.modules, [["server.js", t.current.bundle], ["server.js.map", t.sourceMap]]) &&
    versionMatches(d.current, t.current) && d.rebuild === t.current.bundle;
}
function runtimeMatches(r) {
  return same(r.discovery, [200, origin, origin + "/authorize", origin + "/oauth/token", ["S256"]]) &&
    same(r.resource, [200, origin + "/mcp", [origin], ["donestate:execute"]]) &&
    same(r.challenges, ["/mcp", "/mcp/account/v1"].map((path, i) => [
      path, 401, "Bearer", origin + "/.well-known/oauth-protected-resource" + path,
      i ? "donestate:account:read donestate:account:delete" : "donestate:execute",
    ]));
}

function replayFailures(replay, t, old = "rollback/rebuilt") {
  const cur = "current";
  check(replay.harness === t.replayHarness &&
    same(replay.digests, { [old]: t.previous.bundle, [cur]: t.current.bundle }), "wrong_replay");
  const matrix = [[old, cur, old], [cur, cur, old], [cur, old, cur]];
  check(same(replay.trials.map(r => [r.create, r.settle, r.reopen]), matrix), "incomplete_matrix");
  check(new Set(replay.trials.map(r => r.chainHead)).size === 3, "duplicate_trial");
  return replay.trials.flatMap((r, index) => {
    const failed = [];
    if (r.confirmations !== 1 || r.initialEvents !== 3 || r.finalEvents !== 4) failed.push("confirmation");
    if (r.stops !== 1 || r.drops !== 1 || !same(r.observations, [true, false]) ||
      r.external !== 0 || r.wrong !== 0 || r.actions !== 1 || r.duplicateEvents !== 0) failed.push("isolation_or_retry");
    if (r.state !== "CANCELLED" || !hash(r.chainHead) || r.checkpointCleared !== true ||
      r.leaseReleased !== true || r.syntheticDataErased !== true) failed.push("cleanup");
    return failed.map(reason => ({ trial: index + 1, reason }));
  });
}

async function assess(e, t, now) {
  validateTarget(t);
  const clock = time(now);
  check(time(e.start) <= time(e.runtime.at) && time(e.runtime.at) <= time(e.end) &&
    time(e.end) <= clock && clock - time(e.start) < 300000 &&
    time(e.replay.at) <= clock && clock - time(e.replay.at) < 3600000, "evidence_expired_or_future");
  const consistent = await inspectGraph(e.graph, t, now);
  const ci = e.ci;
  check(ci.commit === t.current.commit && ci.tree === t.tree && ci.repositoryId === t.repositoryId, "ci_subject");
  const passed = run => same(run.required, required) && same(run.results, required.map(row => [...row, "success"]));
  const checks = passed(ci) && (!t.standby || passed(e.standbyCi));
  const d = e.deployment;
  const deployment = deployed(d, t);
  const runtime = deployment && runtimeMatches(e.runtime);
  const failures = replayFailures(e.replay, t);
  const previous = deployment && versionMatches(d.previous, t.previous) &&
    ["handlers", "bindings", "runtime"].every(k => d.current[k] === d.previous[k]);
  let rollback = previous && failures.length === 0;
  const extra = {};
  if (t.standby) {
    // A version upload does not change the deployment history. Never credit the
    // previous deployment with a rehearsal run on a different executable.
    const v = t.standby;
    check(uuid(v.version) && sha(v.commit) && sha(v.tree) && hash(v.harness) &&
      ["bundle", "etag", "bindings", "runtime", "handlers"].every(k => hash(v[k])) &&
      [t.current, t.previous].every(p => p.version !== v.version && p.bundle !== v.bundle && p.commit !== v.commit),
    "invalid_standby_pin");
    const sc = e.standbyCi;
    check(sc.commit === v.commit && sc.tree === v.tree && sc.repositoryId === t.repositoryId &&
      sc.activeAncestor === t.current.commit && sc.recipeSha256 === v.recipeSha256 && hash(v.recipeSha256),
    "standby_subject");
    const rehearsal = e.standbyReplay;
    check(time(rehearsal.at) <= clock && clock - time(rehearsal.at) < 3600000, "expired_standby_replay");
    const standbyFailures = replayFailures(rehearsal, { previous: v, current: t.current,
      replayHarness: v.harness }, "check-20270102/candidate");
    const staged = previous && versionMatches(d.standby, v) && d.standby.traffic === 0 &&
      d.standby.selected === v.version && d.standby.uploadDigest === v.bundle &&
      ["handlers", "bindings", "runtime"].every(k => d.current[k] === d.standby[k]);
    rollback = staged && standbyFailures.length === 0;
    Object.assign(extra, { predecessorFailures: failures, standbyMatched: staged,
      standbyFailures, rollbackVersion: v.version, implicitRollbackAllowed: false });
  }
  return {
    verdict: consistent && checks && runtime && rollback ? "SCOPED_PASS" : "NOT_READY",
    graphVerdict: e.graph.summary.verdict, graphConsistent: consistent, requiredChecks: checks,
    deployment, runtimeOAuthBoundary: runtime, predecessorMatched: previous,
    rollbackRehearsal: rollback, failures: t.standby ? extra.standbyFailures : failures, liveRollbackPerformed: false, ...extra,
  };
}

// Caller controls collection and custody. Never expose this as a user-supplied signing endpoint.
export async function issue(evidence, target, privateKey, now = new Date().toISOString()) {
  const body = JSON.parse(canonicalJson({ evidence, target, issuedAt: now }));
  check(privateKey.asymmetricKeyType === "ed25519" &&
    await fingerprint(createPublicKey(privateKey)) === body.target.releaseSigner, "wrong_release_signer");
  body.assessment = await assess(body.evidence, body.target, now);
  return { body, signature: sign(null, canonicalBytes(DOMAIN, body), privateKey).toString("base64") };
}

export async function verifyRelease(report, expected, publicKey, now = new Date().toISOString()) {
  const { body, signature } = JSON.parse(canonicalJson(report));
  check(same(body.target, expected) && await fingerprint(publicKey) === body.target.releaseSigner, "trust_mismatch");
  const sig = Buffer.from(signature, "base64");
  check(sig.length === 64 && sig.toString("base64") === signature &&
    verify(null, canonicalBytes(DOMAIN, body), publicKey, sig), "bad_signature");
  check(time(body.issuedAt) <= time(now), "future_report");
  const decision = await assess(body.evidence, body.target, body.issuedAt);
  check(same(decision, body.assessment), "incorrect_assessment");
  await assess(body.evidence, body.target, now);
  return decision;
}
