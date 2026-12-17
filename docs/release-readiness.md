# Release readiness

This guide is the checklist for validating a Knotplane release candidate. It
describes repeatable checks and their limits. Passing a local or GitHub-hosted
check does not by itself prove that a production installation is ready.

## Source and package checks

Run the read-only [Core CI workflow](../.github/workflows/ci.yml) on the
release commit. It checks the locked install, source hygiene, bundled
extensions, type checking, the dashboard build, and the test suite. For image
publishing, follow [the release image guide](release-images.md). Keep the Git
tag, image manifest digests, SBOM, and provenance together in the release
record. The publishing workflow is deliberately separate from ordinary CI.

Review the [security policy](../SECURITY.md) and [threat model](threat-model.md)
before distributing a release. They describe private vulnerability reporting,
the trusted single-host boundary, and the operator-owned systems that remain
outside Knotplane's control.

## Repeatable GitHub-hosted checks

The [release soak workflow](../.github/workflows/release-soak.yml) is a manual
`workflow_dispatch` check on `main`. Choose 2, 10, 60, or 240 minutes in the
Actions UI. It creates a disposable Ubuntu 24.04 runner and a loopback-only
Compose project, then records non-secret timing and resource summaries. It does
not connect to a configured host or receive deployment credentials. A failed
sample, missing report, or inconsistent sample count fails the job.

The [cross-host recovery workflow](../.github/workflows/host-recovery-drill.yml)
uses two independent Ubuntu 24.04 runners. It creates fixture state on the
source runner, transfers only an authenticated encrypted archive, and verifies
the restored owner state, secret, database row, and managed volume on the
destination runner. The archive is retained for one day by the workflow and
must be treated as sensitive until it expires or is deleted.

For a recovery run, create a fresh 32-byte hexadecimal value for the dedicated
`KNOTPLANE_HOST_DRILL_KEY` Actions secret only when that name is unused. Never
replace an existing secret and never print the value. After the run, delete the
temporary secret and remove only artifacts created by that run. Do not use a
production recovery key, owner password, GitHub App credential, or live backup
in this workflow. The [cold-host recovery procedure](host-recovery.md) covers
the operator process and its limits.

## Host and ingress validation

The [release benchmark](release-benchmark.md) is the reference for the local
single-host workload, its measured ARM64 Docker environment, and the cautious
8-GB trial starting point. Its timings are comparative observations, not a
supported minimum, capacity guarantee, or SLA. Repeat it with the intended
release images and workload before choosing CPU, memory, storage, or
concurrency.

For a real installation, use a non-production VPS that you own and have
explicitly prepared for this check. Record the host size, Docker version,
image digests, storage, running workloads, and the exact benchmark output.
Long-running VPS stability, restart behavior, backup retention, and resource
growth are separate evidence from the disposable GitHub checks. Do not change
DNS, firewall rules, provider settings, or a live deployment without an
explicit operator change window.

The [ingress and TLS guide](ingress-verification.md) separates the local Pebble
ACME proof, temporary public reachability, and a real custom-domain check. A
Pebble certificate is test evidence only. Public DNS ownership, inbound TCP 80
and 443, the final certificate chain, WebAuthn origin, and automatic renewal
must be checked on the owned VPS from an external network. A successful
certificate observation does not prove that DNS will remain correct after a
host move.

## Evidence to keep

Keep the release commit, GitHub workflow URLs, image digests, SBOM and
provenance references, benchmark JSON, host details, recovery result, and TLS
observations together. Redact passwords, session cookies, capability tokens,
private keys, recovery keys, backup archives, and application payloads. Record
what was actually exercised and the remaining limits instead of marking an
unverified production condition as complete.
