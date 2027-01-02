import { createPublicKey } from "node:crypto";
import { canonicalDigest } from "./canonical.js";
import { evidenceReceipt, jsonResponse } from "./utils.js";
import { verifyRelease } from "../verification-kits/donestate-worker-v1/verify.js";

const MAX_BYTES = 96 * 1024;
export const policyDigest = target => canonicalDigest("opstruth.worker-target.v1\0", target);

async function readBounded(request) {
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BYTES);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > MAX_BYTES) {
      await reader.cancel();
      throw new Error("too_large");
    }
    bytes.set(value, size);
    size += value.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
}

// Only pre-authorised, independently signed observations are eligible. No
// caller-controlled destination, historical clock, production secret or write.
export async function workerReleaseResponse(request, env) {
  if (request.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405, { allow: "POST" });
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return jsonResponse({ error: "json_required" }, 415);
  }
  const pin = env?.OPSTRUTH_DONESTATE_RELEASE_POLICY;
  if (!/^sha256:[0-9a-f]{64}$/.test(pin || "") || !/^[0-9a-f]{40}$/.test(env?.OPSTRUTH_BUILD_COMMIT || "")) {
    return jsonResponse({ error: "release_policy_unavailable" }, 503);
  }
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return jsonResponse({ error: "too_large" }, 413);
  try {
    const input = await readBounded(request);
    const { report, publicKeyPem } = input;
    const t = report.body.target;
    if (Object.keys(input).length !== 2 || await policyDigest(t) !== pin ||
        typeof publicKeyPem !== "string" || publicKeyPem.length > 160 ||
        !/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----\n?$/.test(publicKeyPem)) {
      return jsonResponse({ error: "wrong_release_policy" }, 403);
    }
    const checkedAt = new Date().toISOString();
    const decision = await verifyRelease(report, t, createPublicKey(publicKeyPem), checkedAt);
    const payload = {
      schema: "opstruth.donestate-worker-assessment.v1", checkedAt,
      verifierCommit: env.OPSTRUTH_BUILD_COMMIT, policyDigest: pin,
      reportDigest: await canonicalDigest("opstruth.worker-report.v1\0", report),
      graphDigest: report.body.evidence.graph.digest,
      repository: t.repositoryName, environment: t.environment, activeCommit: t.current.commit,
      deployment: t.current.deployment, activeVersion: t.current.version, standbyCommit: t.standby?.commit ?? null,
      scope: "deployment_public_oauth_and_isolated_cleanup_replay", decision,
    };
    const receipt = await evidenceReceipt(payload, env);
    if (!receipt.signed || receipt.signerFingerprint !== t.graphSigner) {
      return jsonResponse({ error: "signer_unavailable" }, 503);
    }
    return jsonResponse({ ...payload, receipt });
  } catch {
    return jsonResponse({ error: "invalid_release_evidence" }, 400);
  }
}
