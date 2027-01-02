# DoneState Worker release verification

This offline Node kit extends a signed OpsTruth graph with an independent operator's observations for the DoneState production Worker. It leaves the graph verdict, hosted tools and AgentProof reader unchanged. A scoped pass covers the pinned release, public OAuth boundary and local rollback rehearsal only. It confers no release authority.

## Trust and collection

Use an independent collector and a separate Ed25519 key in its custody. Never expose `issue(evidence, target, privateKey)` as a signing service for uploaded JSON. Keep credentials and raw provider responses out of evidence. The signer attests the observations. Verification checks that signature and recomputes the decision. It cannot establish truthful collection by a compromised signer.

Provision the expected target independently from release records. Pin the repository, source tree, account hash, Worker, hostname, environment, both deployments, versions, module digests, configuration digests, rehearsal harness and both public key fingerprints. Never use the report itself to choose trusted keys. See `test/donestate-worker-release.test.js` for the input shapes and failure examples.

1. Obtain a current signed graph of the exact main commit. Check GitHub's protected contexts with their application identities on that commit, separately from other workflows.
2. Read the last two deployments, their version metadata, domain mapping and active module bytes. Hash executable content and compare with the uploaded bundle and pinned clean build. Record the served source map separately. Match the predecessor to its staged version and retained bundle. Read deployments again after the probes.
3. Collect discovery, protected resource and both unauthenticated challenges without redirects. Record client-specific failures alongside observations. This does not exercise customer consent or sandbox execution.
4. Use the existing RECOVERY-001 trial harness with isolated SQLite state, synthetic data and simulated sandbox transport. Bind both bundle digests and all three ordered trials. The corrected fallback is a distinct build and cannot stand in for the actual predecessor.
5. Issue once and verify against the independent pins. The graph and live reads expire within five minutes, the local rehearsal within an hour. The assessment preserves the original graph and reports a negative verdict if the available rollback loses a confirmation.

## Check

Run `node verification-kits/donestate-worker-v1/check.js report.json trusted-target.json trusted-public.pem` from the checkout. Exit 0 means a fresh scoped pass. Exit 2 means a negative verdict or historical inspection. Invalid or expired evidence throws. Add `--historical` for archive review at the signed observation time. Historical verification never passes a current release gate.

Run `node --test test/donestate-worker-release.test.js` and `npm run check`.

## Explicit standby and hosted readback

When the fallback has been staged with zero traffic, add the independently selected standby version, protected recipe commit and tree, recipe and harness digests, executable hash and provider metadata to the trusted target. Retain both prior deployments and the original rehearsal. The assessment names the only rehearsed recovery version. A successful standby trial never clears the historical predecessor failure or authorises activation. The graph covers the protected recipe head and the collector checks the serving ancestor and both CI subjects separately.

For a controlled release, set the non-secret Worker binding OPSTRUTH_DONESTATE_RELEASE_POLICY to policyDigest(trustedTarget) from src/worker-release.js via the protected deployment. Derive this pin from reviewed release records before collecting a report. Keep the verification key separate from both the production signer and deployment credentials. Missing configuration disables this route only.

POST a JSON object containing report and publicKeyPem to /verify/donestate-worker/v1. Only a fresh signature under the pinned policy is accepted. The response binds the production verifier commit, graph and report digests, and the recomputed outcome through the existing evidence receipt. Verify the receipt under an independently trusted OpsTruth key and compare the decision with the local check. HTTP 200 may carry NOT_READY. The route has no target credentials, release authority, network fetch or historical mode. No change to MCP tools or the graph schema.
