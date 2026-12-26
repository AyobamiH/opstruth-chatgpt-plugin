import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEvidenceGraph } from "../src/evidence-graph.js";
import { loadRepositorySnapshot } from "../src/github.js";
import { installGithubFetchMock } from "./fixtures.js";
import { review } from "../scripts/recheck.mjs";

test("repeat checks retain trusted history on gaps, replay, changed identity, tampering and interrupted writes", async t => {
  const folder = await mkdtemp(join(tmpdir(), "recheck-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  t.after(installGithubFetchMock());
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const env = {
    OPSTRUTH_RECEIPT_PRIVATE_KEY_PKCS8: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    OPSTRUTH_RECEIPT_PUBLIC_KEY_SPKI: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const repo = "Example/project";
  const source = await loadRepositorySnapshot(repo, {}, {});
  const graph = async (offset, id = source.repository.providerRepositoryId) => {
    const repositorySnapshot = structuredClone(source);
    repositorySnapshot.repository.providerRepositoryId = id;
    return buildEvidenceGraph({ repositorySnapshot, observedAt: new Date(Date.now() - offset).toISOString(), env });
  };
  const first = await graph(8000);
  const call = (value, signer = first.proof.signerFingerprint) => review(repo, folder, async () =>
    Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } }), signer);
  const baseline = await call(first);
  const bytes = await readFile(baseline.file);
  await assert.rejects(call(first), /newer/);
  await assert.rejects(call(await graph(5000, null)), /Incomplete GitHub identity/);
  await assert.rejects(call(await graph(4000, "different")), /subject_incompatible/);
  await assert.rejects(call(await graph(3000), "bad"), /Untrusted/);
  await assert.rejects(call({ ...first, digest: "bad" }), /invalid/);
  await assert.rejects(review(repo, folder, async () => { throw Error("offline"); }), /offline/);
  assert.equal((await readdir(join(folder, "example+project"))).length, 1);
  const next = await graph(1000);
  const attempts = await Promise.allSettled([call(next), call(next)]);
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  assert.deepEqual(attempts.find(a => a.value).value.changes.changed, []);
  assert.deepEqual(await readFile(baseline.file), bytes);
  assert.equal((await readdir(join(folder, "example+project"))).length, 2);
});
