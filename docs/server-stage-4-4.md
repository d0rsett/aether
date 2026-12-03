# Section 4.4 verification

[Русский](server-stage-4-4.ru.md) · [Native harness](native-testing.md#desktopbrowser-acceptance-and-process-restarts) · [Implementation plan](server-sync-implementation-plan.md)

## Acceptance evidence

- One isolated Markdown note passes desktop A → real server → actual Chrome browser editor → desktop A. All edits and saves use the user interfaces. The browser uses its real HTTPS client, cookie session, note selection and journal refresh; direct operation requests do not replace browser actions.
- The native send response is held after commit while more text is typed. The buffer remains intact, undo/redo works, and the next explicit save reaches the browser. Incoming browser text is similarly held while desktop typing continues; the conflict preserves that text. Selecting the server version, undoing it, and saving again sends the recovered text back to the browser.
- Five actual native-process terminations use exit code 86 and durable stage markers. The unchanged isolated profile and OS device credential survive relaunch. Before-write interruption keeps the original unchanged and exposes the retained candidate as a conflict. After-write interruption preserves the saved file. A committed request interrupted before linkage is sent after restart. Retained incoming bytes replay before publication, and already-published incoming bytes finalize after restart without unconditional replacement.
- A further browser/desktop conflict retains the unsaved buffer. The explicit server choice remains undoable; the next explicit save and exchange are visible in the browser. The browser reports no uncaught page errors.

## Implementation and checks

Only the e2e feature exposes the private checkpoint module. Ordinary builds omit all checkpoint calls and environment reads. No production transport, protocol, schema or end-user behavior changes. The shared native fixture accepts an optional public origin; its existing default is preserved. The new HTTPS front serves the built application and forwards API traffic to the same owned fixture. Failed acquisition closes its TLS listener; finalizers independently close the owned browser, native child, server and listener.

The matching native build succeeds. The expanded acceptance case passes, and the focused run with the previous one-note native scenario passes. All 25 save/incoming/resolution Rust cases pass with the e2e feature. Workspace and host Clippy pass with all features and warnings denied; a separate host check without default features passes. TypeScript, formatting, whitespace and publication-candidate hygiene checks pass. Previously passing broad suites are not repeated because production frontend/server behavior is unchanged.

English/Russian testing references and the stage checklist are updated. Personal notes and the ordinary app profile are not used; generated artifacts remain ignored. No commit, push or release is created.

## Boundaries

Runtime verification is Windows with WebView2 and an owned headless Chrome. Checkpoints skip application shutdown callbacks and Rust destructors; they do not model disk-controller loss, physical power failure or every filesystem. Loopback fixture TLS does not certify public certificate deployment. Stage 5 scheduling/offline reconciliation and wider file operations are not included.
