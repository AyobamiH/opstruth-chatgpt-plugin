import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import worker, { handleRpc } from "../src/worker.js";
import { installGithubFetchMock, installRateLimitedGithubFetchMock } from "./fixtures.js";
import { protocolChain } from "./protocol-fixtures.js";

test("MCP initialization advertises tools and resources", async () => {
  const request = new Request("https://example.test/mcp", { method: "POST" });
  const initialized = await handleRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, request, {}, {});
  assert.equal(initialized.result.serverInfo.name, "opstruth");
  const listed = await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, request, {}, {});
  assert.equal(listed.result.tools.length, 21);
  assert.ok(listed.result.tools.every((tool) => tool.annotations.readOnlyHint === true));
  const resources = await handleRpc({ jsonrpc: "2.0", id: 3, method: "resources/list" }, request, {}, {});
  assert.equal(resources.result.resources[0].uri, "ui://opstruth/evidence-v1.html");
});

test("MCP repository call returns structured evidence and a signed receipt when configured", async () => {
  const restore = installGithubFetchMock();
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const env = {
      OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "opstruth_audit_repository", arguments: { repository_url: "Example/project" } },
    }, request, env, {});
    assert.equal(result.result.structuredContent.repository.fullName, "Example/project");
    assert.equal(result.result.structuredContent.receipt.signed, true);
    assert.equal(result.result.structuredContent.receipt.algorithm, "Ed25519");
    assert.equal(result.result.structuredContent.receipt.changedState, false);
  } finally {
    restore();
  }
});

test("MCP tool usage is measured without delaying the response", async () => {
  const restore = installGithubFetchMock();
  try {
    const writes = [];
    const env = { OPSTRUTH_ANALYTICS: { writeDataPoint: (point) => writes.push(point) } };
    const request = new Request("https://example.test/mcp", { method: "POST", headers: { "user-agent": "ChatGPT/1.0" } });
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "opstruth_inspect_repository", arguments: { repository_url: "Example/project" } },
    }, request, env, { waitUntil: (promise) => promise });
    assert.equal(result.result.structuredContent.repository.fullName, "Example/project");
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].blobs.slice(0, 4), ["tool_call", "opstruth_inspect_repository", "success", "chatgpt"]);
  } finally {
    restore();
  }
});

test("worker serves health and policy routes", async () => {
  const health = await worker.fetch(new Request("https://example.test/health"), { OPSTRUTH_BUILD_COMMIT: "abc123" }, {});
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.tools, 21);
  assert.equal(healthBody.evidenceGraph, "1.0.0");
  assert.equal(healthBody.commit, "abc123");
  assert.deepEqual(healthBody.githubVerification, {
    mode: "github_app_installation",
    configured: false,
    scope: "selected_public_repository",
  });
  const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const configuredHealth = await worker.fetch(new Request("https://example.test/health"), {
    OPSTRUTH_GITHUB_APP_ID: "123456",
    OPSTRUTH_GITHUB_APP_INSTALLATION_ID: "987654",
    OPSTRUTH_GITHUB_APP_PRIVATE_KEY_PEM: appKey.export({ type: "pkcs8", format: "pem" }).toString(),
    OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY: "Example/project",
    OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY_ID: "424242",
  }, {});
  const configuredBody = await configuredHealth.json();
  assert.deepEqual(configuredBody.githubVerification, {
    mode: "github_app_installation",
    configured: true,
    scope: "selected_public_repository",
  });
  assert.equal(JSON.stringify(configuredBody).includes("123456"), false);
  assert.equal(JSON.stringify(configuredBody).includes("Example/project"), false);
  assert.equal(JSON.stringify(configuredBody).includes("424242"), false);
  for (const path of ["/privacy", "/terms", "/support"]) {
    const response = await worker.fetch(new Request(`https://example.test${path}`), {}, {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
  }
});

test("feedback endpoint accepts only bounded reason codes", async () => {
  const writes = [];
  const pending = [];
  const env = { OPSTRUTH_ANALYTICS: { writeDataPoint: (point) => writes.push(point) } };
  const accepted = await worker.fetch(new Request("https://example.test/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "useful", surface: "mcp" }),
  }), env, { waitUntil: (promise) => pending.push(promise) });
  await Promise.all(pending);
  assert.equal(accepted.status, 202);
  assert.deepEqual((await accepted.json()).retainedFields, ["reason", "surface", "version"]);
  assert.deepEqual(writes[0].blobs, ["feedback", "useful", "mcp", "0.4.1"]);

  const rejected = await worker.fetch(new Request("https://example.test/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ reason: "free text", surface: "mcp", repository: "Example/project" }),
  }), env, {});
  assert.equal(rejected.status, 400);
});

test("deployment probing validates public HTTPS targets and retains no body", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (request) => {
    const url = new URL(typeof request === "string" ? request : request.url);
    if (url.hostname === "service.example" && url.pathname === "/health") {
      return new Response("secret response body", { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("unexpected", { status: 500 });
  };
  try {
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "opstruth_probe_deployment", arguments: { deployment_url: "https://service.example", health_paths: ["/health"] } },
    }, request, {}, {});
    const report = result.result.structuredContent;
    assert.equal(report.status, "healthy");
    assert.equal(report.probes[0].status, 200);
    assert.equal(JSON.stringify(report).includes("secret response body"), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("deployment probing falls back to GET after an unsuccessful HEAD", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (request) => {
    const method = typeof request === "string" ? "GET" : request.method;
    return method === "HEAD"
      ? new Response(null, { status: 404, headers: { "content-type": "text/plain" } })
      : new Response("healthy but deliberately discarded", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: { name: "opstruth_probe_deployment", arguments: { deployment_url: "https://service.example", health_paths: ["/health"] } },
    }, request, {}, {});
    const report = result.result.structuredContent;
    assert.equal(report.status, "healthy");
    assert.equal(report.probes[0].method, "GET");
    assert.equal(report.probes[0].status, 200);
    assert.equal(JSON.stringify(report).includes("healthy but deliberately discarded"), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("deployment probing rejects localhost and IP targets", async () => {
  const request = new Request("https://example.test/mcp", { method: "POST" });
  for (const deployment_url of ["https://localhost/health", "https://127.0.0.1/health"]) {
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "opstruth_probe_deployment", arguments: { deployment_url } },
    }, request, {}, {});
    assert.equal(result.result.isError, true);
    assert.equal(result.result.structuredContent.changedState, false);
  }
});

test("sandbox verification tool returns an approval-gated handoff without execution", async () => {
  const restore = installGithubFetchMock();
  try {
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const result = await handleRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "opstruth_prepare_sandbox_verification", arguments: { repository_url: "Example/project" } },
    }, request, {}, {});
    const report = result.result.structuredContent;
    assert.equal(report.status, "ready_for_approval");
    assert.equal(report.plan.approval.required, true);
    assert.equal(report.plan.approval.granted, false);
    assert.equal(report.plan.runner.availableInPublicPlugin, false);
    assert.ok(report.plan.commands.some((command) => command.display === "npm run test"));
    assert.equal(report.changedState.changed, false);
  } finally {
    restore();
  }
});

test("non-GitHub repository request fails closed without mutation", async () => {
  const request = new Request("https://example.test/mcp", { method: "POST" });
  const result = await handleRpc({
    jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "opstruth_inspect_repository", arguments: { repository_url: "https://evil.example/repo" } },
  }, request, {}, {});
  assert.equal(result.result.isError, true);
  assert.equal(result.result.structuredContent.changedState, false);
});

test("MCP enforces tool schemas server-side and rejects unknown fields", async () => {
  const request = new Request("https://example.test/mcp", { method: "POST" });
  const result = await handleRpc({
    jsonrpc: "2.0", id: 51, method: "tools/call",
    params: { name: "opstruth_compare_snapshots", arguments: { before: {}, after: {}, token: "must-not-be-accepted" } },
  }, request, {}, {});
  assert.equal(result.result.isError, true);
  assert.match(result.result.structuredContent.error, /tool_input_invalid/);
  assert.equal(result.result.structuredContent.changedState, false);
});

test("MCP creates and compares caller-held signed evidence snapshots", async () => {
  const restore = installGithubFetchMock();
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const env = {
      OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const snapshotResponse = await handleRpc({
      jsonrpc: "2.0", id: 81, method: "tools/call",
      params: { name: "opstruth_snapshot_evidence", arguments: { repository_url: "Example/project" } },
    }, request, env, {});
    const graph = snapshotResponse.result.structuredContent;
    assert.equal(graph.schema, "opstruth.evidence-graph");
    assert.equal(graph.summary.verdict, "PARTIAL");
    assert.ok(graph.nodes.find((node) => node.attributes?.kind === "assessment_scope")?.attributes.notAssessed.includes("release_readiness"));
    assert.equal(graph.proof.signerFingerprint.startsWith("sha256:"), true);
    assert.match(snapshotResponse.result.content[0].text, /release readiness remains unproven/i);

    assert.match(snapshotResponse.result.content[0].text, /Save this complete signed JSON/);
    const restoreLimit = installRateLimitedGithubFetchMock();
    try {
      const partial = await handleRpc({
        jsonrpc: "2.0", id: 83, method: "tools/call",
        params: { name: "opstruth_snapshot_evidence", arguments: { repository_url: "Example/project" } },
      }, request, env, {});
      assert.match(partial.result.content[0].text, /Keep your last trusted snapshot/);
      const blocked = await handleRpc({
        jsonrpc: "2.0", id: 84, method: "tools/call",
        params: { name: "opstruth_compare_snapshots", arguments: { before: graph, after: partial.result.structuredContent } },
      }, request, env, {});
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.structuredContent.nextSafeStep, /Never compare different repository IDs/);
    } finally {
      restoreLimit();
    }

    const deltaResponse = await handleRpc({
      jsonrpc: "2.0", id: 82, method: "tools/call",
      params: { name: "opstruth_compare_snapshots", arguments: { before: graph, after: graph, trusted_signer_fingerprints: [graph.proof.signerFingerprint] } },
    }, request, env, {});
    assert.deepEqual(deltaResponse.result.structuredContent.nodeChanges, { added: [], removed: [], changed: [], stale: [] });
  } finally {
    restore();
  }
});

test("MCP independently verifies an executor receipt against fresh GitHub evidence", async () => {
  const restore = installGithubFetchMock();
  try {
    const chain = await protocolChain();
    const request = new Request("https://example.test/mcp", { method: "POST" });
    const response = await handleRpc({
      jsonrpc: "2.0", id: 83, method: "tools/call",
      params: {
        name: "opstruth_verify_execution_result",
        arguments: {
          repository_url: "Example/project",
          request: chain.request,
          authorization: chain.authorization,
          receipt: chain.receipt,
          trusted_authorizer_fingerprints: [chain.authorization.proof.signerFingerprint],
          trusted_executor_fingerprints: [chain.receipt.proof.signerFingerprint],
        },
      },
    }, request, chain.verifierEnv, {}, { observedAt: "2026-08-27T12:10:00Z" });
    assert.equal(response.result.structuredContent.result.verdict, "VERIFIED");
    assert.equal(response.result.structuredContent.result.proof.signerFingerprint === chain.receipt.proof.signerFingerprint, false);
  } finally {
    restore();
  }
});

test("snapshot keeps verified identity under file-tree and optional workflow rate limits", async () => {
  const restore = installGithubFetchMock();
  const fixture = globalThis.fetch;
  const seen = [];
  let limited = false;
  globalThis.fetch = async request => {
    const url = new URL(request.url || request);
    seen.push(url.pathname);
    if (url.pathname.includes("/git/trees/") || (limited && url.pathname.endsWith("/actions/runs"))) {
      return new Response("", { status: 429 });
    }
    return fixture(request);
  };
  try {
    for (limited of [false, true]) {
      seen.length = 0;
      const response = await handleRpc({
        jsonrpc: "2.0", id: 87, method: "tools/call",
        params: { name: "opstruth_snapshot_evidence", arguments: { repository_url: "Example/project" } },
      }, new Request("https://example.test/mcp", { method: "POST" }), {}, {});
      const graph = response.result.structuredContent;
      assert.deepEqual(seen, ["/repos/Example/project", "/repos/Example/project/branches/main", "/repos/Example/project/actions/runs", "/repos/Example/project/rules/branches/main"]);
      assert.ok(graph.subject.repositoryId);
      assert.equal(graph.subject.commitSha, "1".repeat(40));
      assert.equal(graph.nodes.some(node => node.type === "ci_run"), !limited);
      if (limited) assert.ok(!graph.summary.assertionResults.some(a => a.assertionId === "ci.commit_binding" && a.verdict === "VERIFIED"));
    }
  } finally {
    restore();
  }
});

test("week-apart trusted comparisons give a coarse signal without identifying users or repositories", async () => {
  const restore = installGithubFetchMock();
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const writes = [];
    const env = {
      OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: publicKey.export({ type: "spki", format: "pem" }).toString(),
      OPSTRUTH_ANALYTICS: { writeDataPoint: p => writes.push(p) },
    };
    const rpc = async (name, args, observedAt, headers = {}) => {
      const result = await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        new Request("https://example.test/mcp", { headers }), env, {}, { observedAt });
      assert.ok(!result.result.isError, result.result.content[0].text);
      return result.result;
    };
    const start = "2026-12-01T12:00:00Z";
    const end = "2026-12-08T12:00:00Z";
    const root = { repository_url: "Example/project" };
    assert.match((await rpc("opstruth_inspect_repository", root, start)).content[0].text, /signed snapshot now/);
    const before = (await rpc("opstruth_snapshot_evidence", root, start)).structuredContent;
    const after = (await rpc("opstruth_snapshot_evidence", root, end)).structuredContent;
    const args = { before, after, trusted_signer_fingerprints: [before.proof.signerFingerprint] };
    const compare = "opstruth_compare_snapshots";
    assert.match((await rpc(compare, args, end)).content[0].text, /Same commit/);
    assert.equal(writes.at(-1).blobs[10], "week_same_revision");
    assert.ok(!JSON.stringify(writes).includes("Example"));
    const count = writes.length;
    await rpc(compare, args, end, { dnt: "1" });
    assert.equal(writes.length, count);
    await rpc(compare, args, "2026-12-09T12:00:00Z");
    assert.equal(writes.at(-1).blobs[10], undefined);
    await rpc(compare, {before, after}, end);
    assert.equal(writes.at(-1).blobs[10], undefined);
    env.OPSTRUTH_GITHUB_APP_ALLOWED_REPOSITORY = "Example/donestate";
    await rpc(compare, args, end);
    assert.equal(writes.at(-1).blobs[10], undefined);
  } finally { restore(); }
});
