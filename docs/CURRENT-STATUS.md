# Current status

## Isolated release recovery checkpoint — 20 October 2026

The separate release lane observed one AgentProof publication of disposable release `416342082` on 18 October, but receipt readback failed before OpsTruth could issue a release decision. [The immutable publication checkpoint](https://github.com/AyobamiH/donestate/blob/5fe2b9a6d3684cd9c52217ac39df81be31698904/docs/evidence/agentproof-release-publication-checkpoint-20261018.json) records the original workflow/run, completion and closure of all four temporary services. It establishes no independent OpsTruth release verdict or DoneState VERIFIED.

[DoneState ADR 002](https://github.com/AyobamiH/donestate/blob/5fe2b9a6d3684cd9c52217ac39df81be31698904/docs/adr/002-deterministic-release-recovery.md) records the approved recovery: deterministic Durable Object alarms and bounded retry, a fresh authority-signed readback sidecar tied to the original completion, and a private named `ReleaseRecovery` service binding. Pi Durable / PiHarness is deferred. OpsTruth retains its independent key and GET-only release/tag/asset observation; it verifies original approval, receipt, fresh sidecar and separately signed DoneState handoff before its own decision. `READBACK_RECOVERY_ENABLED` is distinct from public activation and grants no inspected-target mutation.

Local implementation validation passed 146 root tests plus the boundary/contract/governance/plugin/documentation checks and 20 isolated verifier tests, including private-entrypoint Workers execution and observation/handoff expiry during I/O. The disabled configuration dry run also passed. [AGENTPROOF-001's source validation checkpoint](https://github.com/AyobamiH/donestate/blob/5fe2b9a6d3684cd9c52217ac39df81be31698904/docs/evidence/agentproof-release-recovery-source-checkpoint-20261020.json) retains the source hashes and test evidence. These are local engineering results; protected source review, deployment and live consequence acceptance remain pending. Existing MCP tool authority, directory release evidence and the older DoneState repository-verification milestones are separate. Dated entries below retain their original observation scope.

As of 2026-09-04, OpsTruth `0.4.0` remains publicly visible in the OpenAI Plugins Directory on its owned MCP domain. The directory-release baseline remains commit `186ac58c7f76da942bb1b6bfc8c9b18bd2b812d5`; the independent DoneState verifier runtime has since advanced through the reviewed P0 stack to current `main` `eef00ca4f242cf99d6b39e8c37ae4b84970a86e4`, which is production evidence for the DoneState bridge but does not rewrite the older directory-release record.

## Verified production identity

- deployed Worker source commit: `186ac58c7f76da942bb1b6bfc8c9b18bd2b812d5`
- exact-main CI: `https://github.com/AyobamiH/opstruth-chatgpt-plugin/actions/runs/33341464435` (`success`)
- exact-main deployment workflow: `https://github.com/AyobamiH/opstruth-chatgpt-plugin/actions/runs/33341464399` (`success`)
- deployment-log Worker version: `811fe35d-34a2-444f-a36f-a8421931ade2`
- canonical endpoint: `https://mcp.opstruth.io/mcp`
- compatibility endpoint: `https://opstruth-chatgpt.woeinvests.workers.dev/mcp`
- public tool count: 21
- workflow skill count: 6
- authority mode: read-only public evidence
- signer fingerprint: `sha256:09544c3ede70b832a114918bb439960004655faf9d36981e1402587af9429c86`

The directory-release deployment workflow and public health read-back bind version `0.4.0`, 21 tools, Evidence Graph `1.0.0`, configured signing, and commit `186ac58c7f76da942bb1b6bfc8c9b18bd2b812d5`. The later DoneState-verifier production repair is separately bound below to exact source, CI, deployment, exact pull-request head and terminal DoneState outcome.

## Public channels

- OpenAI Plugins Directory: public listing `OpsTruth`, version `0.4.0`, developer `AYOBAMI JOHN HAASTRUP`, direct listing `https://chatgpt.com/plugins/plugins_6a8d4dc60bf081918a06094873890eb4`.
- OpenAI listing caveat: the visible metadata still links to the `workers.dev` compatibility origin. A clean-account install and real tool outcome remain unproven.
- GitHub Marketplace: the separate `AyobamiH/opstruth` repository publishes the `OpsTruth evidence` Action at `v1.0.0`; `v1` and `v1.0.0` resolve to `45f4debbd3fbe8217599ab697b8f6c855b372e0b`.
- Website channel: `opstruth.io` currently presents CLI version `0.2.0`, while the MCP and OpenAI channels present `0.4.0`. Channel-specific versions must be labelled and the website drift remains open.

The Marketplace Action is not a release of this plugin repository. This repository currently has no GitHub tag, GitHub release, or GitHub deployment record.

## P0 verifier repair outcome

The false-evidence repair stack is no longer merely a candidate. It reached `main`, deployed, and participated in a real production DoneState verification. The final repository-subject identity correction merged in PR #26 as `eef00ca4f242cf99d6b39e8c37ae4b84970a86e4`; exact-main CI `33808853938` passed and production deployment `33808853917` succeeded.

The deployed verifier uses short-lived installation credentials, authenticated exact-head Metadata/Contents/Checks/Commit-status reads, strict repository identity and scope checks, no anonymous or static-token success fallback, and the complete `donestate.verification-contract.v2` response envelope with pinned shared vectors.

## DoneState bridge state

Historical DoneState run `631d8a08-d337-4bae-bd18-b55c31f48a8b` remains valid historical `VERIFIED` evidence. Historical run `b4242932-0bc1-4876-a202-634d9c12d72a` remains unproven and must not be rewritten or retroactively trusted. Later predecessor runs #105, #108, #110 and #112 likewise retain their recorded terminal ambiguity or capability-block outcomes.

The fresh successor issue #114 produced exactly one durable run `c4a07fa6-90b2-4597-a4c6-eae66de5a3e8`, branch `donestate/c4a07fa6-90b2-4597-a4c6-eae66de5a3e8`, and open/unmerged DoneState PR #115 at exact head `41f1ae3b0fed670e64bd99f1bcb1aea9c9e7e869`. Exact-head DoneState CI run `33806832575` passed `core (22)`, `core (24)`, and `hosted-plugin`.

The first OpsTruth response for that canary exposed a strict-schema defect: `report.subject.providerRepositoryId` was serialized as a string. DoneState rejected it rather than accepting partial or malformed evidence. PR #26 changed only that exact-commit evidence adapter to preserve GitHub's numeric repository identity and added a regression assertion. After `eef00ca4f242cf99d6b39e8c37ae4b84970a86e4` deployed, production OpsTruth returned the complete `{ contractVersion, report, attestation }` bundle for exact head `41f1ae3b0fed670e64bd99f1bcb1aea9c9e7e869`; the report decision was `verified`, and DoneState accepted it into terminal `VERIFIED`.

This is the current live interoperability milestone. PR #115 remains open and unmerged evidence. No historical run is rewritten by the successful successor.

## Contract anti-drift controls

`contracts/donestate/manifest.json` pins the shared DoneState response/report/attestation schemas and verified/failed/uncertain/negative vectors by Git blob identity. `npm run validate:donestate-contract-lock` recomputes every vendored blob identity during normal CI. The read-only `DoneState contract drift` workflow runs hourly and compares those locked identities with the corresponding artifacts on `AyobamiH/donestate@main`, plus the v2 contract version, response-schema path and historical-outcome invariant. It has `contents: read` only and does not create, retry, mutate, merge or verify DoneState runs.

## Maintainer and main-branch governance

Maintainer bot v0 remains a deterministic, contents-read evidence source. It cannot approve, merge, deploy, release, or sign verification for its own change.

`main` is now **PROTECTED** by active GitHub repository ruleset **22247265**, `OpsTruth main mechanical governance`, targeting only `refs/heads/main`. Stage 1 requires pull requests, always-emitted `verify` and `review` checks pinned to GitHub Actions integration `15368`, strict target freshness, resolved review conversations, deletion blocking, and non-fast-forward blocking with zero required human approvals and one owner emergency bypass.

Provider enforcement was proven with PR #29 at exact head `6ec09aed203b8beb4b0358c064f29f5f1690a79b`. CI `33838447356` passed `verify` and maintainer review `33838447326` passed `review`; only after both cleared did the PR merge normally as `7cc308895cbbe06856cb4a3c80ff243a58eeb132`. Issue #28 is closed completed. `npm run validate:main-governance` now fails if provider protection, ruleset identity, required checks, main-only targeting, destructive-ref blocking, or the zero-approval Stage 1 baseline drifts.

A second trusted human reviewer remains a follow-on Stage 2 strengthening step and may not weaken Stage 1. CODEOWNERS still names only `@AyobamiH`, and the owner remains the only merge authority.

Security, authentication, deployment, release, and evidence-contract changes remain authority-sensitive.

## Deferred scope

Private-repository evidence brokerage, managed longitudinal storage, a verifier fleet, and higher maintainer write stages remain deferred. OpsTruth does not execute repair, merge, deployment, or release actions against inspected systems.

## 2026-09-03 DoneState v2 repository-subject identity repair

- Production DoneState canary #114 reached OpsTruth v2 after its exact-head CI passed, and the deployed verifier returned HTTP 200.
- DoneState correctly rejected the response because `report.subject.providerRepositoryId` was a string even though the shared verification-report schema requires an integer or null.
- Root cause was isolated to the exact-commit GitHub verification evidence adapter: GitHub supplies a numeric repository ID, but OpsTruth converted it with `String(metadata.id)` before building the signed report.
- The repair converts only the exact-commit verification evidence repository ID to `Number(metadata.id)` and adds a regression assertion that the value remains numeric. General repository-audit snapshot semantics are unchanged.
- The repaired source passed CI, deployed, returned a strict complete v2 response for PR #115 head `41f1ae3b0fed670e64bd99f1bcb1aea9c9e7e869`, and DoneState reached terminal `VERIFIED`; the earlier malformed response remains part of the failure history rather than being reclassified.

## 17 October 2026 — Independent release v1 verification kit (source only)

A new, non-deployed [read-only release verification kit](../verification-kits/release-v1/README.md) handles one exact AgentProof release v1 candidate: fixed GitHub numeric identities, tag SHA, package/provenance asset IDs, downloaded byte SHA-256 digests, a pinned independently signed provenance manifest, and strict freshness. Its fixture results distinguish VERIFIED, CONTRADICTED and UNPROVEN, and **always** report `independentAttestationIssued:false`. This is not a signed production OpsTruth verification response or DoneState terminal VERIFIED. Public MCP tools, deployed Worker, credential and signing authorities, and the pinned DoneState v2 PR verifier remain unchanged.

AgentProof source merge [#15](https://github.com/AyobamiH/agentproof/pull/15) implements a separately gated action candidate, not a release entitlement. A real independently brokered GET-only release verifier, production signing/handoff, trusted live provenance, and actual release canary remain distinct future gates. No external adopter evidence is inferred.

## Isolated release verification Worker candidate — 17 October 2026

A [separately packaged, disabled-by-default public release verifier](../services/release-verifier/README.md) adds immutable GitHub OIDC caller restrictions, public GET-only release/tag/asset readback, allowlisted release CDN redirects and bounded binary hashing. It calls the independent signed-provenance kit and can issue a separately signed exact run-and-receipt decision **only** after the downloaded bytes and trusted provenance match. No live verifier, public tool, provider credential, signing key, private repository access or DoneState verified release has been activated by this source addition. The existing OpsTruth MCP production Worker remains unchanged at its last verified deployment.

The source-owned provenance kit excludes the provenance asset's own ID and digest from its signed pre-upload subject to avoid an impossible circular asset-ID/hash dependency. The full uploaded provenance bytes remain pinned separately by the external subject's asset ID and SHA-256 digest; missing or altered bytes still fail closed.

### 17 October trust-gate hardening — release verifier source only

An independent release-verifier review exposed a potential receipt-to-DoneState run substitution gap. The isolated service now validates the **original release approval signature**, exact idempotent operation and complete signed receipt, and requires a **separately signed DoneState handoff** binding the run UUID, transaction, subject digest and receipt digest to the **authenticated GitHub Actions run ID**. Missing, forged, stale or transplanted handoffs and untrusted role keys fail before a production-signed response. The disabled service has eight focused tests and Cloudflare build acceptance; existing OpsTruth MCP tools/runtime and the DoneState production service remain untouched. This is not live release adoption or real end-to-end acceptance.

## Historical native Cloudflare CI checkpoint — 21 October 2026

Three isolated Pages projects are provisioned and their identity/configuration readback passed: `proof-state-ci-agentproof`, `proof-state-ci-donestate`, and `proof-state-ci-opstruth`. The inspected projects have zero deployments and automatic production/preview builds disabled. The previous session's administrative scripts and provisioning receipts survived on the owner host, but its runner was not present on the recovery branches. The portable runner, explicit manifests and failure tests are now preserved alongside source rather than treated as an already-delivered result.

The selected route is native Pages build execution with a static, exact-source engineering receipt and the native Cloudflare GitHub check. No GitHub runner or owner-machine process is required to execute an accepted build. No Container, plan upgrade, production binding or secret is supplied to fixture execution. Node 22.23.3 and 24.22.0 archives are SHA-256 pinned. Real native execution, trusted check-provider policy migration and release recovery acceptance remain distinct pending gates. The separate AgentProof macOS requirement is preserved. Original release publication remains one; no release workflow is rerun.

See `ci/cloudflare/README.md` and `ci/cloudflare/manifest.json`. The owner authorised implementation and the Cloudflare CI integration on 20 October and continuation on 21 October. Provider-policy changes require genuine exact-head native results before replacing the old check source; no green status is copied or fabricated. PiHarness remains deferred.

## Owner-authorised native CI migration — 21 October 2026

See [native CI provider policy](NATIVE-CI-PROVIDER.md) and `governance/native-ci-provider-policy.json` for the current source policy. Historical GitHub Actions enforcement receipts remain dated evidence, not proof of current provider settings. Source, hosted tests, external required-check activation, merge, macOS coverage and production release are recorded separately. This source change does not claim any provider mutation or production deployment.

## Release verification integration — 26 December 2026

PR #44 retains the read-only recovery verifier from 40ebd2c and incorporates the provider policy from #46 at 92233a4. GitHub ruleset 22247265 requires an up-to-date Cloudflare Pages check from app 85455. The earlier result for 5313fce cannot establish acceptance for the combined revision.

The deployed release verifier reported source 61395a6 with verification disabled and no independent signer configured. Cloudflare reported version 5ee31897-a4b8-44dc-8759-128402561a73 at 100%. Recovery must reconcile the original publication of release 416342082 without repeating it. The independent decision and DoneState settlement remain outstanding.

The verifier development lock now pins undici 7.30.1, ws 8.23.0 and semver 7.8.6. A clean installation reduced npm audit findings from five to zero. The service passed all 20 tests and a disabled Wrangler dry run. The root checks passed 194 tests and 14 policy tests on WEB. Cloudflare Pages app 85455 subsequently passed all three jobs for 0466c5f
in [the exact-source receipt](https://47431c54.proof-state-ci-opstruth.pages.dev/receipt.json).
That evidence predates the historical provenance correction.

The private recovery path refused a valid 70-day-old fixture because it checked the
original provenance issuance against the current observation. Recovery now requires
the independent provider publication time to match the signed receipt and fresh
sidecar. The 31-day limit applies at publication in this path only. The public path
retains the ordinary freshness rules. A new hosted check, deployment and signed
decision on the original release are still required.

At 2026-12-26T00:43:12.399Z the read-only kit downloaded the original 240-byte package and 729-byte provenance from GitHub release 416342082. Both digests and the pinned provenance signature matched the subject recorded in DoneState c316fcd. The independent GitHub publication time matched the archived 2026-10-18T11:43:37.000Z instant. This byte-level check issued no attestation. All 21 verifier tests passed, including 70-day binding-only recovery in workerd and rejection of changed publication times, expired signatures and stale reads.
