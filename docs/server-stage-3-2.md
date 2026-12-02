# Section 3.2 verification

[Русский](server-stage-3-2.ru.md) · [Browser guide](browser-editor.md) · [Implementation plan](server-sync-implementation-plan.md)

Section 3.2 adds incoming browser updates to the existing explicit-save and encrypted-recovery workflow. The authenticated journal API is reused without server, protocol, core or desktop changes. Overall stage 3 exit acceptance remains in section 3.3.

## Behavior and evidence

- Explicit save submits an immutable snapshot with its expected revision. Acknowledgment preserves subsequent typing. Existing regression tests and real HTTPS acceptance exercise saving, conflicts, session expiry, reload and browser storage failures.
- The initial catalog supplies its coherent journal cursor. Every three seconds, on focus and on network return, the workspace requests one bounded page of at most 100 groups. Subsequent pages preserve the upper fence. Failed requests/reads retain the cursor for retry; no push notification is trusted as durable state.
- Clean open notes update through the mounted CodeMirror editor. Dirty buffers, unconfirmed operations, intervening typing and previous-epoch buffers retain their content and base. A visible warning offers comparison. Undoing local changes back to clean allows the deferred version to arrive without another server event.
- Deleted notes leave the catalog without closing their buffers. Missing/unsupported files during a read do not permanently block later journal pages. Restored server epochs reload the catalog and require explicit comparison for retained buffers.
- Responses are ignored after user actions, vault/session transitions and interface disposal. Polling does not hold the user-action busy state or overwrite existing action errors. Poll timers and window listeners are removed on disposal.
- HTTPS cookies, CSRF, response bounds, shared protocol validation, inert preview and external-resource/CSP restrictions remain in force. No arbitrary URL fetching or new dependencies are introduced.

## Verification

- npm test: 419 tests in 48 files pass, including cursor retry/fencing, response identity validation, typing during an incoming read, deferred clean updates, deletion, epoch reset and stale-result guards.
- npm run test:browser: 18 scenarios pass against the real server over isolated HTTPS in Chrome. Three added scenarios cover independent-session clean updates, dirty-buffer protection with explicit comparison/save, and journal catch-up after deliberately interrupted journal requests. Existing login, save, recovery, storage-failure and isolation cases remain covered.
- A temporary mutation removing the incoming-read typing guard makes its regression test fail; the original guard is restored.
- npm run build, npm run format:check, npm run repo:check and git diff --check pass.

The first browser launch was denied local network access by the execution environment. The authorized run uses only owned test processes and synthetic data. New cases use a separate fixture to preserve existing server login limits. Artifacts remain under ignored .build-cache/.

## Boundaries

Updates use periodic HTTPS polling, not WebSocket/SSE. Background browser throttling may delay checks. The page cursor is in memory; reload obtains a fresh coherent catalog and restores dirty text separately from encrypted drafts. The network fault is injected at the journal request boundary; this is not physical network or power-loss certification.

Rust and native Tauri suites are not repeated because their implementation is unchanged. The browser runner builds and runs the existing real-server fixture. Desktop synchronization, provisioning, uploads, public deployment, commit, push and release are outside this scope.
