# Independent release.v1 byte/provenance verification kit

**Read-only source kit; current recovery contract updated 20 October 2026. The kit itself is not a public MCP tool, a signed OpsTruth production attestation, or a DoneState VERIFIED claim.**

This kit supports the bounded Proof & State / AgentProof release consequence without permitting OpsTruth to publish, repair, or modify a release. It consumes an injected **read-only** reader implementing `observe(subject)` and `downloadAsset(id, maxBytes)`. The isolated `services/release-verifier` supplies the GitHub implementation. It enforces GET-only requests, one configured public repository, bounded bytes and time, no redirects to unreviewed hosts, no caching, no credential values in arguments, and independent identity. Runtime deployment and acceptance are recorded separately in DoneState's `AGENTPROOF-001` ledger item.

## Sealed subject and independent observation

The subject fixes the exact GitHub owner, repository and numeric IDs, the release ID, immutable tag and commit, package/provenance asset IDs and SHA-256 digests. It is distinct from the executor or AgentProof signed receipt. All input fields are structurally closed.

The verifier independently fetches current release metadata plus **actual package and provenance bytes**, hashes both bounded byte buffers and compares the result to the fixed subject. It also validates a signed provenance JSON manifest whose Ed25519 signer fingerprint must be provisioned **out of band**. The manifest signs the immutable subject excluding its own provenance asset ID and byte digest (to avoid a recursive hash cycle) and the package SHA-256. The complete provenance bytes are bound separately by the subject's `provenanceDigest`. The signer must be a separately trusted release/provenance issuer, not an AgentProof self-asserted result.

`observe(subject)` must return an ISO `observedAt` captured by the independent
reader, as well as the immutable historical `publishedAt`. Metadata observation
age and the elapsed byte-read operation must fit the configured freshness bound
(at most 15 minutes). Publication may be older; a publication timestamp after
the observation's permitted clock tolerance is invalid. The kit issues its
output timestamp after the reads. Signed provenance retains its existing
31-day issuance limit relative to the current read for ordinary verification.
Only the private recovery verifier supplies `recoveryPublishedAt` after validating
the signed receipt, sidecar and handoff. The independently observed GitHub
publication must match that instant exactly. The 31-day issuance window and
60-second clock tolerance then apply at publication. Recovery must not rewrite
publication or provenance timestamps to make evidence appear fresh.

Every output has `independentAttestationIssued:false`. `VERIFIED` from this kit means **byte and pinned-provenance observation only**. It does not mean production OpsTruth has independently signed a DoneState verification decision. A missing fetch, limit breach or unconfigured trust returns `UNPROVEN`; wrong bytes, wrong tag/repository, stale observation or invalid provenance returns `CONTRADICTED`. Fixed subject-drift errors from the bounded public reader are contradictions, not retryable provider outages. A valid AgentProof receipt is not accepted as proof that the released bytes match.

The kit is framework-neutral, stateless, does not write to a repo, store subject identities, retain credential values, call external APIs directly or sign production attestations. Fixtures use disposable in-memory data and generated signing keys only. The live OpsTruth Worker, its GitHub App scope, signing identity and its existing exact-commit DoneState v2 verification contract are unchanged.

## Acceptance gates and their evidence boundaries

1. Use the **separate**, read-only GitHub API/asset download reader with a fixed public target and safe binary redirect validation; never reuse the DoneState-only verifier GitHub App grant for an unrelated release repository.
2. Pin the real source, package asset, provenance asset and authorised provenance signing issuer; independently verify actual file bytes, tag commit, provenance statement and freshness.
3. Obtain the action-specific, signed OpsTruth release decision from the isolated verifier, binding the exact DoneState release handoff and this read-only observation. Do not retrofit or weaken existing PR-based `donestate.verification-contract.v2` records.
4. Prove an isolated GitHub Release live canary with separate AgentProof release authority, durable effect fencing and independently configured OpsTruth signing. Never describe the existing repository-patch Worker as release authority.
5. Keep the 10-independent-installation adoption target separate. Synthetic tests and source code are not external adoption evidence.

## Local acceptance

From repository root: `node --test test/release-v1-independent.test.js`, `npm run check:boundaries`, then `npm run check`. Merging this kit does not trigger the production deployment workflow, whose path filter covers `src/**` but not `verification-kits/**` or `test/**`.
