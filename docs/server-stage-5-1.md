# Queue states and recovery

[Русский](server-stage-5-1.ru.md) · [Desktop connection](desktop-server.md) · [Implementation plan](server-sync-implementation-plan.md#51-queue-state-machine)

## Durable transitions

The profile's exchange database uses schema 5. Migration preserves existing requests, receipts, save captures and recovery content. Queue controls and failure metadata are scoped to a binding; no secret is returned through IPC.

| State           | Entry and next action                                                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepared        | An explicit save commits its retained candidate before writing the original. Recovery verifies publication or retains an uncertain candidate for conflict review.       |
| Waiting         | A verified saved capture obtains a distinct deterministic operation ID and validated, immutable wire body.                                                              |
| Sending         | The first eligible unresolved operation is claimed before any upload or operation request.                                                                              |
| Outcome unknown | A transport interruption, cancellation or process restart leaves the original request available for exact replay. A temporary failure records a durable retry deadline. |
| Confirmed       | A validated committed receipt acknowledges the operation and its server base atomically. Only then can a later save obtain its successor base.                          |
| Conflict        | A checked rejection or transport conflict stops outgoing work; retained note versions support explicit review.                                                          |
| Failed          | Authentication, incompatible state, quota or a permanent rejection stops automatic claims. The bytes remain retained.                                                   |

A checked authoritative receipt replaces stale transport diagnostics and clears the retry deadline. Replaying a request cannot change a cached rejected receipt. Manual transport retry refuses such receipts and unresolved conflicts; it never replaces their body or creates another identity silently.

## Ordering and retry policy

One unresolved operation is admitted at a time for the binding, including independent files. This conservative FIFO policy keeps file dependencies and shared recovery transitions serialized. Independent files can wait behind a failed predecessor; run exchange for the earlier note or resolve its conflict first. Parallel workers are deliberately absent. Sequential saves are not coalesced: every captured save remains distinct, so a newer edit cannot replace an unknown request. The successor is built only after the predecessor's actual server acknowledgment.

Temporary failures use equal jitter: the first delay is 500–1,000 ms, the exponential ceiling rises to 30 seconds, and later delays are 15–30 seconds. A validated server delay can extend this to 24 hours. The deadline and count of recorded failed transport attempts survive restart. A manual retry clears the deadline for the head without changing its ID, body, failure history or pause setting. No automatic retry is allowed for known authentication, incompatibility, quota or permanent failures. HTTP errors use the server's validated `{requestId,error}` contract, with status-based fallback for other endpoints/proxies.

Exchange remains an explicit per-note command. There is no background polling, wakeup worker or automatic vault-wide drain. Backoff prevents an early automatic claim when exchange is invoked again; **Allow retry now** explicitly overrides that delay. **Resume exchange** and **Allow retry now** do not themselves send a note. Run note exchange, or continue the retained initial upload, afterward.

## Pause and cancellation

Settings → Synchronization displays the head phase, failure category and retry time and offers **Pause exchange**, **Resume exchange** and **Allow retry now**. Pause is committed before active requests are cancelled, survives application restart and prevents another outgoing claim. If disconnect fails during credential removal or metadata persistence, its saved pause remains visible and recoverable. A new binding has independent controls and never inherits an old queue.

The host uses async HTTP internally while retaining the existing synchronous domain port. Cancelling drops the in-flight request or response-body future; it does not wait for the request timeout. A per-session scope also prevents late request registration after cancellation. Changing the active vault, including reopening the same directory with a new generation, cancels the previous scope. Disconnect cancels the old server binding before waiting for its worker. New connections/resume use fresh request signals; cancelled signals stay cancelled.

Cancellation is rechecked at local write/publication boundaries under the active-vault guard. An already started atomic local commit can finish before pause returns. A server may already have committed a request when its response is cancelled; cancellation does not roll back that server commit. Exact replay discovers its receipt. A moved folder does not prevent recording an already captured attempt's unknown result, but further file work still requires the original binding and directory identity.

## Scope and evidence

Verification uses synthetic vaults and isolated profiles, not personal notes:

- Sync integration checks cover initial transfer, save/incoming/resolution recovery, exact request identity, migration and queue ordering. Eight dedicated queue tests cover durable pause/deadlines, jitter, a two-hour server delay, manual override, terminal receipts, error classes, moved folders and disconnecting the captured binding after folder replacement.
- Host tests cover validated HTTP failure envelopes and actual socket closure both before headers and during an incomplete response body. Host and sync Clippy pass with warnings denied; host checks include all features.
- All 431 frontend tests pass. Production frontend and native e2e builds pass. TypeScript checks pass.
- Formatting and whitespace checks pass. The publication-candidate repository audit passes with all ignore probes, excluding the ten untracked personal vault notes without reading their contents. No generated output, credentials or personal home paths match the checked candidate set.
- The expanded one-note native scenario passes: lost replies, pause and socket closure, exact replay, typing/conflicts, proxy-injected quota/epoch errors before forwarding, manual retry, vault-generation cancellation and persistent pause after a real restart. Its paused interface is visually inspected. These injected errors exercise HTTP classification; they do not simulate rebuilding a real server epoch or exhausting its disk.
- The existing desktop/browser abrupt-restart, connection/disconnection and initial-transfer cases pass. The latter scenarios use the new explicit retry control and specific status selector. After the final disconnect fix, its native connection scenario and the captured-binding replacement regression pass again.

Commands: `cargo test --locked -p aether-sync --offline` with targeted queue/initial reruns after changes; `cargo test --manifest-path src-tauri/Cargo.toml --locked --offline sync_connection::`; sync/host `cargo clippy`; `npm test`; `npm run build:e2e`; focused `npm run test:e2e -- --grep ...`; `npx tsc -b`. Logs and screenshots remain under ignored `.build-cache/`.

Full startup/periodic reconciliation, external saves, epoch/cursor rebuilding, background scheduling, wider file-operation exchange and stage 5.3 acceptance are separate work. The queue retains final rejected requests; replay is not a repair mechanism for a permanent protocol refusal. Conflict/version selection uses the existing note workflow.
