import { fixtureBlob } from "./fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { generateKeyPairSync } from "node:crypto";
import { canonicalJson } from "../src/canonical.js";
import { verifyDoneStateHandoff } from "../src/donestate.js";
import { callTool } from "../src/tools.js";
import { pemBytes, sha256 } from "../src/utils.js";
import { testSigningEnv } from "./protocol-fixtures.js";

const BASE = "1".repeat(40);
const TREE = "3".repeat(40);
const HEAD = "2".repeat(40);
const GENERATED_AT = "2026-08-28T12:00:00.000Z";
const OBSERVED_AT = "2026-08-28T12:01:00.000Z";
const githubAppPrivateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

function verificationEnv() {
  return {
    ...testSigningEnv(),
    OPSTRUTH_GITHUB_APP_ID: "123456",
    OPSTRUTH_GITHUB_APP_INSTALLATION_ID: "987654",
    OPSTRUTH_GITHUB_APP_PRIVATE_KEY_PEM: githubAppPrivateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY: "Example/project",
    OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY_ID: "424242",
  };
}

async function handoff(overrides = {}) {
  const payload = {
    schema: "donestate.verification-handoff.v2",
    runId: "11111111-1111-4111-8111-111111111111",
    generatedAt: GENERATED_AT,
    objectiveDigest: "a".repeat(64),
    executionSnapshotDigest: "b".repeat(64),
    verificationNonce: "c".repeat(64),
    repositoryRoot: `https://github.com/Example/project/tree/${HEAD}`,
    subject: {
      repository: "Example/project",
      baseRef: "main",
      baseHeadSha: BASE,
      branchName: "donestate/run",
      headSha: HEAD,
      publication: "branch",
      pullRequestNumber: null,
      pullRequestUrl: null,
    },
    acceptanceCriteria: ["README carries the product boundary.", "Only approved files changed.", "CI passes."],
    verificationRequirements: [
      { id: "readme_boundary", criterionIndex: 0, kind: "file_contains", path: "README.md", values: ["DoneState", "Proof & State", "OpsTruth"] },
      { id: "file_boundary", criterionIndex: 1, kind: "changed_files", max: 2, allowedPaths: ["README.md", "package.json"] },
      { id: "ci_passes", criterionIndex: 2, kind: "github_checks_pass", requiredNames: ["CI"] },
    ],
    actions: [{
      id: "push-branch",
      state: "SUCCEEDED",
      authority: "push",
      idempotencyKey: "run:push:v1",
      intentDigest: "d".repeat(64),
      resultDigest: "e".repeat(64),
    }],
    eventChainHead: "f".repeat(64),
    ...overrides,
  };
  return {
    ...payload,
    handoffDigest: await sha256(`donestate.verification-handoff.v2\0${canonicalJson(payload)}`),
  };
}

function installFetchMock(
  readme = "# DoneState\nProof & State execution with independent OpsTruth verification.",
  checkStates = [{ status: "completed", conclusion: "success" }],
  combined = { sha: HEAD, total_count: 0, state: "success", statuses: [] },
  count,
) {
  const original = globalThis.fetch;
  let checkRequest = 0;
  globalThis.fetch = async (request) => {
    const url = new URL(typeof request === "string" ? request : request.url);
    if (url.hostname === "api.github.com" && url.pathname === "/app/installations/987654/access_tokens") {
      assert.equal(request.method, "POST");
      assert.deepEqual(await request.json(), {
        repositories: ["project"],
        permissions: { checks: "read", contents: "read", statuses: "read" },
      });
      return Response.json({
        token: "fixture-installation-token",
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        permissions: { checks: "read", contents: "read", metadata: "read", statuses: "read" },
        repository_selection: "selected",
        repositories: [{ id: 424242, full_name: "Example/project", private: false, visibility: "public" }],
      });
    }
    if (url.hostname === "api.github.com") {
      assert.equal(request.headers.get("authorization"), "Bearer fixture-installation-token");
    }
    if (url.hostname === "api.github.com" && url.pathname === "/repos/Example/project") {
      return Response.json({ id: 424242, full_name: "Example/project", html_url: "https://github.com/Example/project", visibility: "public", private: false });
    }
    if (url.hostname === "api.github.com" && url.pathname === `/repos/Example/project/commits/${HEAD}`) {
      return Response.json({ sha: HEAD, commit: { tree: { sha: TREE } }, html_url: `https://github.com/Example/project/commit/${HEAD}` });
    }
    if (url.hostname === "api.github.com" && url.pathname === `/repos/Example/project/git/trees/${TREE}`) {
      return Response.json({ sha: TREE, truncated: false, tree: [
        { path: "README.md", type: "blob", ...fixtureBlob(readme) },
        { path: "package.json", type: "blob", ...fixtureBlob('{"name":"fixture"}') },
      ] });
    }
    if (url.hostname === "api.github.com" && url.pathname === `/repos/Example/project/compare/${BASE}...${HEAD}`) {
      return Response.json({ status: "ahead", ahead_by: 1, behind_by: 0, files: [
        { filename: "README.md", status: "modified", additions: 3, deletions: 1, changes: 4, blob_url: `https://github.com/Example/project/blob/${HEAD}/README.md` },
        { filename: "package.json", status: "modified", additions: 1, deletions: 1, changes: 2, blob_url: `https://github.com/Example/project/blob/${HEAD}/package.json` },
      ] });
    }
    if (url.hostname === "api.github.com" && url.pathname === `/repos/Example/project/commits/${HEAD}/check-runs`) {
      const state = checkStates[Math.min(checkRequest, checkStates.length - 1)];
      checkRequest += 1;
      const runs = Array.isArray(state) ? state : [state];
      return Response.json({
        total_count: count ?? runs.length,
        check_runs: runs.map((item, index) => ({
          name: "CI", head_sha: HEAD, html_url: "https://github.com/Example/project/actions/runs/" + (index + 1), ...item,
        })),
      });
    }
    if (url.hostname === "api.github.com" && url.pathname === `/repos/Example/project/commits/${HEAD}/status`) {
      return Response.json(combined);
    }
    if (url.hostname === "api.github.com" && url.pathname === "/repos/Example/project/contents/README.md") {
      assert.equal(url.searchParams.get("ref"), HEAD);
      return Response.json({ type: "file", path: "README.md", ...fixtureBlob(readme), encoding: "base64", content: Buffer.from(readme).toString("base64") });
    }
    if (url.hostname === "api.github.com" && url.pathname === "/repos/Example/project/contents/package.json") {
      const body = '{"name":"fixture"}';
      assert.equal(url.searchParams.get("ref"), HEAD);
      return Response.json({ type: "file", path: "package.json", ...fixtureBlob(body), encoding: "base64", content: Buffer.from(body).toString("base64") });
    }
    if (url.hostname === "raw.githubusercontent.com") assert.fail("verification evidence must not use anonymous raw GitHub reads");
    return new Response("unexpected", { status: 500 });
  };
  return () => { globalThis.fetch = original; };
}

function installCacheMock() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const values = new Map();
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(request) {
          const response = values.get(request.url);
          return response ? response.clone() : undefined;
        },
        async put(request, response) {
          values.set(request.url, response.clone());
        },
      },
    },
  });
  return () => {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  };
}

async function signatureValid(attestation) {
  const publicDer = pemBytes(attestation.signature.publicKeyPem, "PUBLIC KEY");
  assert.equal(attestation.signature.signerFingerprint, await sha256(publicDer));
  const key = await crypto.subtle.importKey("spki", publicDer, { name: "Ed25519" }, false, ["verify"]);
  const signature = Uint8Array.from(atob(attestation.signature.signatureBase64), (character) => character.charCodeAt(0));
  const { signature: _proof, ...unsigned } = attestation;
  return crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    signature,
    new TextEncoder().encode(`donestate.verification-attestation.v2\0${canonicalJson(unsigned)}`),
  );
}

test("OpsTruth independently verifies and signs an exact DoneState v2 handoff", async () => {
  const restore = installFetchMock();
  try {
    const verification = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
    assert.deepEqual(Object.keys(verification).sort(), ["attestation", "contractVersion", "report"]);
    assert.equal(verification.contractVersion, "donestate.verification-contract.v2");
    assert.equal(verification.report.decision, "verified");
    assert.ok(verification.report.requirementResults.every((item) => item.verdict === "VERIFIED"));
    assert.equal(verification.attestation.decision, "verified");
    assert.equal(await signatureValid(verification.attestation), true);
  } finally {
    restore();
  }
});

test("OpsTruth refreshes exact-head GitHub checks between pending and successful verification attempts", async () => {
  const restoreFetch = installFetchMock(undefined, [
    { status: "in_progress", conclusion: null },
    { status: "completed", conclusion: "success" },
  ]);
  const restoreCache = installCacheMock();
  try {
    const pending = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
    assert.equal(pending.report.decision, "uncertain");
    assert.equal(pending.report.requirementResults[2].reasonCode, "github_checks_pending");

    const successful = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
    assert.equal(successful.report.decision, "verified");
    assert.equal(successful.report.requirementResults[2].reasonCode, "github_checks_satisfied");
  } finally {
    restoreCache();
    restoreFetch();
  }
});

test("OpsTruth treats a terminal non-success GitHub check as failed", async () => {
  const restore = installFetchMock(undefined, [{ status: "completed", conclusion: "neutral" }]);
  try {
    const verification = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
    assert.equal(verification.report.decision, "failed");
    assert.equal(verification.report.requirementResults[2].reasonCode, "github_checks_terminal_failure");
  } finally {
    restore();
  }
});

const green = { status: "completed", conclusion: "success" };
const red = { status: "completed", conclusion: "failure" };
const waiting = { status: "in_progress", conclusion: null };
const combinedCI = (state, sha = HEAD) => ({ sha, state, total_count: 1, statuses: [{ context: "CI", state }] });

for (const [label, runs, combined, expected, count] of [
  ["absent count", [green], { sha: HEAD, statuses: [] }, "uncertain"],
  ["empty statuses for another commit", [green], { sha: BASE, total_count: 0, statuses: [] }, "uncertain"],
  ["wrong check commit", [{ ...green, head_sha: BASE }], undefined, "uncertain"],
  ["missing check commit", [{ ...green, head_sha: undefined }], undefined, "uncertain"],
  ["wrong status commit", [], combinedCI("success", BASE), "uncertain"],
  ["missing status commit", [], combinedCI("success", null), "uncertain"],
  ["matching status only", [], combinedCI("success"), "verified"],
  ["success before failure", [green, red], undefined, "failed"],
  ["failure before success", [red, green], undefined, "failed"],
  ["success before pending", [green, waiting], undefined, "uncertain"],
  ["pending before success", [waiting, green], undefined, "uncertain"],
  ["status failure alongside success", [green], combinedCI("failure"), "failed"],
  ["status success alongside failure", [red], combinedCI("success"), "failed"],
  ["matching successes", [green, green], combinedCI("success"), "verified"],
  ["unrelated failure", [green, { ...red, name: "Optional" }], undefined, "verified"],
  ["incomplete check page", [green], undefined, "uncertain", 2],
  ["incomplete status page", [green], { ...combinedCI("success"), total_count: 2 }, "uncertain"],
]) {
  test("sealed CI evidence: " + label, async () => {
    const restore = installFetchMock(undefined, [runs], combined, count);
    try {
      const response = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
      assert.equal(response.report.decision, expected);
      assert.equal(response.attestation.decision, expected);
      assert.equal(await signatureValid(response.attestation), true);
      assert.equal(response.report.changedState, false);
    } finally {
      restore();
    }
  });
}

test("OpsTruth exposes a DoneState-compatible public verifier fingerprint", async () => {
  const identity = (await callTool("opstruth_get_verifier_identity", {}, testSigningEnv(), {})).structuredContent;
  assert.match(identity.signerFingerprint, /^sha256:[a-f0-9]{64}$/);
  assert.equal(identity.doneStateSignerFingerprint, identity.signerFingerprint.slice("sha256:".length));
  assert.equal(identity.publicKeyPem.includes("PRIVATE KEY"), false);
});

test("OpsTruth signs a failed decision when fresh evidence contradicts sealed content", async () => {
  const restore = installFetchMock("# Unrelated product");
  try {
    const verification = await verifyDoneStateHandoff(await handoff(), verificationEnv(), {}, { observedAt: OBSERVED_AT });
    assert.equal(verification.report.decision, "failed");
    assert.equal(verification.attestation.decision, "failed");
    assert.equal(await signatureValid(verification.attestation), true);
  } finally {
    restore();
  }
});

test("OpsTruth rejects handoff drift before reading or signing", async () => {
  const document = await handoff();
  document.subject.headSha = "3".repeat(40);
  await assert.rejects(
    verifyDoneStateHandoff(document, testSigningEnv(), {}, { observedAt: OBSERVED_AT }),
    /handoff_digest_mismatch|repository_subject_mismatch/,
  );
});

test("MCP exposes the DoneState bridge without submitting the attestation", async () => {
  const restore = installFetchMock();
  try {
    const response = await callTool("opstruth_attest_donestate_handoff", { handoff: await handoff() }, verificationEnv(), {});
    assert.equal(response.structuredContent.contractVersion, "donestate.verification-contract.v2");
    assert.equal(response.structuredContent.report.decision, "verified");
    assert.match(response.content[0].text, /attestation was not submitted/);
  } finally {
    restore();
  }
});

test("portable DoneState v2 vector preserves cross-product digests and signature", async () => {
  const vector = JSON.parse(await readFile(new URL("../contracts/vectors/donestate-v2.json", import.meta.url), "utf8"));
  const handoffPayload = { ...vector.handoff };
  delete handoffPayload.handoffDigest;
  assert.equal(
    vector.handoff.handoffDigest,
    await sha256(`donestate.verification-handoff.v2\0${canonicalJson(handoffPayload)}`),
  );
  assert.equal(
    vector.attestation.verificationReportDigest,
    await sha256(`opstruth.donestate-verification-report.v1\0${canonicalJson(vector.verificationReport)}`),
  );
  assert.equal(await signatureValid(vector.attestation), true);
});

// Anonymous public observations are limited to a live PR in the owner's
// personal repository. No installation token, source mutation or cache.
const customer = "SampleOwner/invoices";
const site = "https://github.com/" + customer;
const invoice = "fixtures/invoice.json";
const runBranch = "donestate/11111111-1111-4111-8111-111111111111";

function publicHandoff(path = invoice, subjectChanges = {}) {
  return handoff({
    repositoryRoot: site + "/tree/" + HEAD,
    subject: {
      repository: customer, baseRef: "main", baseHeadSha: BASE, headSha: HEAD,
      branchName: runBranch, publication: "pull_request", pullRequestNumber: 7,
      pullRequestUrl: site + "/pull/7", ...subjectChanges,
    },
    acceptanceCriteria: ["Invoice total is 55.", "Only one allowed file changed."],
    verificationRequirements: [
      { id: "amount", criterionIndex: 0, kind: "json_equals", path, pointer: "/total", expected: 55 },
      { id: "boundary", criterionIndex: 1, kind: "changed_files", allowedPaths: [path], max: 1 },
    ],
  });
}

function customerMock(t, mutate = () => {}, text = '{"total":55}', beforeFinal = () => {}) {
  const owner = { type: "User", id: 22, login: "SampleOwner" };
  const repo = { full_name: customer, default_branch: "main", owner, id: 234, private: false, visibility: "public" };
  const pr = {
    base: { repo, sha: BASE, ref: "main" },
    head: { repo: structuredClone(repo), sha: HEAD, ref: runBranch },
    number: 7, html_url: site + "/pull/7", state: "open", merged: false, user: { ...owner },
    commits: 1, changed_files: 1,
  };
  const blob = fixtureBlob(text);
  const commit = {
    sha: HEAD, html_url: site + "/commit/" + HEAD, parents: [{ sha: BASE }],
    files: [{ filename: invoice, status: "modified", sha: blob.sha }],
  };
  const payload = { type: "file", path: invoice, encoding: "base64", ...blob, content: Buffer.from(text).toString("base64") };
  const base = { sha: BASE, tree: { sha: "4".repeat(40) } };
  commit.commit = { tree: { sha: TREE } };
  const snapshot = (sha, file) => ({
    sha, truncated: false, tree: [{ path: invoice, type: "blob", mode: "100644", ...file }],
  });
  const prior = snapshot(base.tree.sha, fixtureBlob('{"total":50}'));
  const next = snapshot(TREE, blob);
  mutate(pr, commit, payload, prior, next, base);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (request) => {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.has("authorization"), false);
    assert.equal(request.redirect, "manual");
    calls.push(request.url);
    const root = "https://api.github.com/repos/" + customer;
    if (request.url === root + "/pulls/7") {
      if (calls.length > 1) beforeFinal(pr);
      return Response.json(pr);
    }
    if (request.url === root + "/git/commits/" + BASE) return Response.json(base);
    if (request.url === root + "/git/trees/" + TREE + "?recursive=1") return Response.json(next);
    if (request.url === root + "/git/trees/" + base.tree.sha + "?recursive=1") return Response.json(prior);
    if (request.url === root + "/commits/" + HEAD) return Response.json(commit);
    if (request.url === root + "/contents/" + invoice + "?ref=" + HEAD) return Response.json(payload);
    if (request.url === root + "/contents/" + invoice + "?ref=" + BASE) {
      const body = '{"total":50}';
      return Response.json({ type: "file", path: invoice, encoding: "base64", ...fixtureBlob(body), content: Buffer.from(body).toString("base64") });
    }
    assert.fail("unexpected request");
  });
  return calls;
}

test("personal fork receives a signed v2 decision for its own PR with eight fresh anonymous reads", async (t) => {
  const calls = customerMock(t);
  const result = await verifyDoneStateHandoff(await publicHandoff(), testSigningEnv());
  assert.equal(result.report.decision, "verified");
  assert.equal(result.report.subject.providerRepositoryId, 234);
  assert.ok(result.report.evidenceRefs.includes(site + "/pull/7"));
  assert.equal(await signatureValid(result.attestation), true);
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1), calls[0]);
});

test("anonymous verification rejects a PR that moved during evidence collection", async (t) => {
  const calls = customerMock(t, undefined, undefined, (pr) => { pr.head.sha = TREE; });
  await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
  assert.equal(calls.length, 8);
});

test("anonymous verification contradicts incorrect JSON", async (t) => {
  customerMock(t, undefined, '{"total":51}');
  const result = await verifyDoneStateHandoff(await publicHandoff(), testSigningEnv());
  assert.equal(result.report.decision, "failed");
});

test("public reading does not replace private or pinned App access, or follow a foreign PR URL", async (t) => {
  const calls = customerMock(t);
  const h = await publicHandoff();
  await assert.rejects(verifyDoneStateHandoff(h, testSigningEnv(), {}, { privateRepository: true }));
  await assert.rejects(verifyDoneStateHandoff(h, { ...testSigningEnv(), OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY: customer }));
  await assert.rejects(verifyDoneStateHandoff(h, { ...testSigningEnv(), OPSTRUTH_GITHUB_APP_REVIEW_REPOSITORY: customer }));
  await assert.rejects(verifyDoneStateHandoff(await publicHandoff(invoice, { pullRequestUrl: "https://github.com/upstream/source/pull/7" }), testSigningEnv()));
  for (const path of ["credentials.json", "data/secrets.json", ".github/workflows/deploy.json"]) {
    await assert.rejects(verifyDoneStateHandoff(await publicHandoff(path), testSigningEnv()));
  }
  assert.equal(calls.length, 0);
});

for (const [reason, mutate] of [
  ["upstream PR", (pr) => { pr.base.repo.full_name = "upstream/invoices"; }],
  ["cross-repository head", (pr) => { pr.head.repo.id++; }],
  ["forked author", (pr) => { pr.user.id++; }],
  ["organisation", (pr) => { pr.base.repo.owner.type = "Organization"; }],
  ["non-public repository", (pr) => { pr.base.repo.private = true; }],
  ["stale PR", (pr) => { pr.head.sha = BASE; }],
  ["wrong base", (pr) => { pr.base.sha = HEAD; }],
  ["unrelated parent", (_, commit) => { commit.parents[0].sha = TREE; }],
  ["additional file", (_, commit) => { commit.files.push({ filename: "forbidden" }); }],
  ["rename", (_, commit) => { commit.files[0].status = "renamed"; }],
  ["different file bytes", (_, __, payload) => { payload.content = Buffer.from('{"total":50}').toString("base64"); }],
]) {
  test("anonymous verification rejects " + reason, async (t) => {
    customerMock(t, mutate);
    await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
  });
}

test("anonymous verification refuses changes outside the approved scalar", async (t) => {
  customerMock(t, undefined, '{"total":55,"extra":true}');
  await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
});

test("anonymous verification refuses duplicate keys", async (t) => {
  customerMock(t, undefined, '{"total":50,"total":55}');
  await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
});

for (const [description, change] of [
  ["base symlink with dereferenced contents", (a) => { a.tree[0].mode = "120000"; }],
  ["head symlink with dereferenced contents", (_, b) => { b.tree[0].mode = "120000"; }],
  ["mode change", (_, b) => { b.tree[0].mode = "100755"; }],
  ["gitlink", (a) => { a.tree[0].type = "commit"; }],
  ["missing entry", (a) => { a.tree = []; }],
  ["duplicate path", (_, b) => { b.tree.push(b.tree[0]); }],
  ["wrong base blob", (a) => { a.tree[0].sha = HEAD; }],
  ["wrong head blob", (_, b) => { b.tree[0].sha = BASE; }],
  ["mismatched size", (a) => { a.tree[0].size++; }],
  ["truncated tree", (a) => { a.truncated = true; }],
  ["unconfirmed completeness", (_, b) => { delete b.truncated; }],
  ["different tree", (a) => { a.sha = HEAD; }],
  ["different base commit", (_, b, base) => { base.sha = HEAD; }],
]) {
  test("public JSON verification rejects " + description, async (t) => {
    customerMock(t, (pr, commit, payload, ...trees) => change(...trees));
    await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
  });
}

test("public JSON accepts preserved regular executable mode", async (t) => {
  customerMock(t, (pr, commit, payload, a, b) => { a.tree[0].mode = b.tree[0].mode = "100755"; });
  const result = await verifyDoneStateHandoff(await publicHandoff(), testSigningEnv());
  assert.equal(result.report.decision, "verified");
  assert.equal(await signatureValid(result.attestation), true);
});

const doneStateBot = { type: "Bot", id: 322516351, login: "donestate[bot]" };

test("the pinned DoneState App bot is accepted across branding changes", async (t) => {
  const calls = customerMock(t, pr => { pr.user = { ...doneStateBot }; });
  const result = await verifyDoneStateHandoff(await publicHandoff(), testSigningEnv());
  assert.equal(result.report.decision, "verified");
  assert.equal(await signatureValid(result.attestation), true);
  assert.equal(calls.length, 8);
});

for (const [label, change] of [
  ["different bot with a matching name", { id: 9 }],
  ["a user claiming the bot ID", { type: "User" }],
  ["bot without a canonical login", { login: "donestate" }],
]) {
  test("anonymous verification rejects " + label, async (t) => {
    customerMock(t, pr => { pr.user = { ...doneStateBot, ...change }; });
    await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
  });
}

test("the author cannot switch from owner to App during verification", async (t) => {
  customerMock(t, undefined, undefined, pr => { pr.user = { ...doneStateBot }; });
  await assert.rejects(verifyDoneStateHandoff(await publicHandoff(), testSigningEnv()), /response did not match/);
});

test("one short quota wait recovers the same DoneState read and retains the final PR check", async t => {
  const calls = customerMock(t);
  const fetchFixture = globalThis.fetch;
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async request => {
    if (++attempts === 4) return new Response(null, { status: 429, headers: { "retry-after": "1" } });
    return fetchFixture(request);
  });
  const result = await verifyDoneStateHandoff(await publicHandoff(), testSigningEnv());
  assert.equal(attempts, 9);
  assert.equal(calls.length, 8);
  assert.equal(calls[0], calls.at(-1));
  assert.equal(result.report.decision, "verified");
  assert.equal(await signatureValid(result.attestation), true);
});

test("a long quota reset blocks the sealed handoff without retry or attestation", async t => {
  const { handleRpc } = await import("../src/worker.js");
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => {
    count++;
    return new Response(null, { status: 403, headers: {
      "retry-after": "1", "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 120),
    } });
  });
  const { result } = await handleRpc({ jsonrpc: "2.0", id: 9, method: "tools/call",
    params: { name: "opstruth_attest_donestate_handoff", arguments: { handoff: await publicHandoff() } },
  }, new Request("https://example.test/mcp"), testSigningEnv(), {});
  assert.equal(count, 1);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.limitation, "rate_limited");
  assert.ok(result.structuredContent.retryAfterSeconds >= 119);
  assert.match(result.structuredContent.nextSafeStep, /same sealed handoff/);
  assert.equal(result.structuredContent.attestation, undefined);
});
