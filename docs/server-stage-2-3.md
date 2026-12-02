# Section 2.3 verification

[Русский](server-stage-2-3.ru.md) · [Access reference](server-access.md) · [Implementation plan](server-sync-implementation-plan.md)

Verified locally on Windows on 2026-12-01 in `codex/dev-server-sync`, based on `23a1234`. This record covers the access/diagnostics working-tree changes; it does not certify external deployment or a Unix runtime.

## Requirement evidence

| Requirement                                                      | Implementation and observed evidence                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorization on every provided API route                        | Common HTTP guard and repeated store actor checks; real loopback requests test cookies, bearer devices, scoped current/history reads, operations, journal pages, unknown uploads/subscriptions, and identical foreign/missing errors. Health/readiness are documented public minimal diagnostics.                                               |
| Protected cookies, CSRF, Origin, login limits and session expiry | Independent random hashed session/CSRF secrets; Host-prefixed secure cookies; exact Origin/Host and synchronizer checks; persisted login budget; absolute/idle/revoked-session tests. Owner-only credential management is enforced by Store and HTTP.                                                                                           |
| Body, concurrency, time and rate bounds                          | Bounded JSON readers, headers/cookies, per-device request counters, blocking/login/admission semaphores, connection cap, application/body deadlines and TCP lifetime/cancellation. Tests cover oversized bodies, anonymous/authenticated rate separation, cancelled worker waiters, inbound partial bodies, and a real stalled outbound reader. |
| Redacted diagnostics and technical request IDs                   | Typed generated-ID/status/event records and bounded nonblocking audit queue. Spoofed client IDs are replaced; queue overload and request-ID correlation are tested. Captured suite diagnostics and actual release smoke logs contain no selected password/cookie/bearer/CSRF sentinels.                                                         |
| Isolated network verification before external use                | All network scenarios bind loopback with temporary synthetic data. API startup rejects non-loopback binds and requires an explicit canonical HTTPS public origin. Public TLS/proxy deployment remains stage 8.                                                                                                                                  |

## Checks

- `cargo test --locked --offline -p aether-server -p aether-protocol`: 37 server unit tests, 12 server integration tests, and 3 protocol tests pass. This includes the previous section-2.2 process-kill recovery regressions.
- `cargo fmt --all -- --check` and `cargo clippy --locked --offline --workspace --all-targets -- -D warnings`: pass.
- `npm run format:check`, `npm run repo:check`, and `git diff --check`: pass.
- `npm run build:server -- --offline`: release server builds.
- Actual release executable smoke: isolated owner initialization, API startup, login/cookie attributes, CSRF denial, device issuance, bearer access, rejected credential escalation, logout, independent device survival, request IDs and log redaction pass. The owned test process is stopped and temporary data removed.
- Mutation check: weakening device issuance from owner-session authorization to ordinary device authorization fails the privilege regression. Source is restored before the passing full suite and build.

The stalled-reader test keeps an 8 MiB response socket open after reading only headers. A shortened instance of the production transport deadline disconnects it and releases admission. This checks actual socket backpressure rather than only manually polling a response body. Repeated I/O after forced cancellation returns connection errors without polling a completed cancellation future.

Cancellation tests abort request waiters while eight real blocking workers remain active: capacity stays reserved, extra work is rejected, and shutdown waits until those workers finish. The slow-body test waits for the real application deadline and verifies that an unfinished login consumes no password attempt.

## Remaining boundaries

No frontend/native UI integration changes are made, so frontend/native interaction tests are not rerun. Core source is unchanged in this section. Server CI remains configured for Linux/macOS, but local Unix runtime results are not claimed.

Vault provisioning/import, uploads, subscriptions, web editing, desktop secret storage/synchronization and browser-draft reconciliation remain future workflows. An empty initialized server lists no registered vaults. External HTTPS termination, proxy/client controls, public deployment certification and section-2.4 full acceptance remain outstanding. Logging is bounded best effort; a login creates a fresh browser device. Process-crash guarantees from section 2.2 are retained without claiming physical power-loss/full-disk certification.
