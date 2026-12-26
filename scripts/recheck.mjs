import { readFile, writeFile, mkdir, link, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { compareEvidenceGraphs, verifyEvidenceGraph } from "../src/evidence-graph.js";

const pin = "sha256:09544c3ede70b832a114918bb439960004655faf9d36981e1402587af9429c86";
const scope = g => g.nodes.filter(n => n.type === "runtime_observation")
  .map(n => n.subjectRef.origin + n.subjectRef.path).sort().join("\n");

async function assess(repo, current, prior, signer = pin, now = new Date().toISOString()) {
  const trustedSignerFingerprints = [signer];
  const check = await verifyEvidenceGraph(current, { trustedSignerFingerprints, now });
  if (!check.valid || !check.trusted || !check.signatureValid) throw Error("Untrusted or invalid snapshot.");
  if (current.subject.repositoryName.toLowerCase() !== repo.toLowerCase()) throw Error("Repository mismatch.");
  if (!current.subject.repositoryId || !current.subject.commitSha)
    throw Error("Incomplete GitHub identity. Keep the previous snapshot and retry after API capacity returns.");
  if (check.staleNodeIds.length || Date.parse(current.createdAt) > Date.parse(now) + 60000)
    throw Error("Observation outside freshness window.");
  if (!prior) return null;
  const delta = await compareEvidenceGraphs(prior, current, { trustedSignerFingerprints, comparedAt: now });
  if (!prior.subject.commitSha || scope(prior) !== scope(current)) throw Error("Observation scope changed.");
  if (!(Date.parse(prior.createdAt) < Date.parse(current.createdAt))) throw Error("No newer observation.");
  return delta;
}

export async function review(repo, folder, request = fetch, signer = pin) {
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo) || repo.includes("..") || repo.endsWith("/."))
    throw Error("Use node scripts/recheck.mjs OWNER/REPO [history-directory]. Public repositories only.");
  const dir = join(folder, repo.toLowerCase().replace("/", "+"));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { readdir } = await import("node:fs/promises");
  const last = (await readdir(dir)).filter(f => /^\d{13}\.json$/.test(f)).sort().at(-1);
  const prior = last ? JSON.parse(await readFile(join(dir, last), "utf8")).snapshot : null;
  if (last && !prior) throw Error("Missing previous snapshot.");
  const result = await request("https://mcp.opstruth.io/mcp", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { "content-type": "application/json", dnt: "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "opstruth_snapshot_evidence", arguments: { repository_url: repo } } })
  });
  if (!result.ok) throw Error("Snapshot HTTP " + result.status);
  const rpc = await result.json();
  const snapshot = rpc.result?.structuredContent;
  if (rpc.result?.isError || !snapshot) throw Error("Snapshot unavailable. Keep history and retry later.");
  const delta = await assess(repo, snapshot, prior, signer);
  // Competing writers select the same next number. Only one exclusive link can win.
  const file = join(dir, String(last ? Number(last.slice(0, 13)) + 1 : 1).padStart(13, "0") + ".json");
  const temp = join(dir, randomUUID() + ".tmp");
  await writeFile(temp, JSON.stringify({ snapshot, delta }, null, 2), { flag: "wx", mode: 0o600 });
  try { await link(temp, file); } finally { await unlink(temp); }
  return { file, previous: prior?.subject.commitSha, current: snapshot.subject.commitSha,
    verdict: snapshot.summary.verdict, changes: delta?.nodeChanges,
    assertions: snapshot.summary.assertionResults.map(a => [a.assertionId, a.verdict, a.explanation]),
    newContradictions: delta?.newlyContradicted, releaseReadiness: "UNPROVEN" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  review(process.argv[2] || "", process.argv[3] || join(homedir(), ".opstruth-history"))
    .then(r => console.log(JSON.stringify(r, null, 2)))
    .catch(e => { console.error(e.message); process.exitCode = 1; });
}
