# Native testing and screenshots

[Русский](native-testing.ru.md) · [Documentation](README.md) · [Project](../README.md)

## Isolated Windows runtime

Native tests use a release build with the opt-in `e2e` feature, a separate application identifier, an explicit test data directory and a dedicated WebView2 profile. Playwright connects through loopback CDP; no extra Chromium download is needed. Ordinary builds do not enable test data overrides.

The harness creates synthetic vaults under ignored `.build-cache/`, operates a hidden child WebView and stops only processes it created. It never types into the user's active application or tests against a personal vault. Artifacts remain for diagnosis; it does not recursively delete test directories.

The native harness uses Node 24, matching CI; profile verification reads SQLite through Node’s built-in module.

## Run

```powershell
npm ci
npm run build:e2e
npm run test:e2e
```

Build again after frontend/host changes so the tests exercise matching code. See [Contributing](../CONTRIBUTING.md#optional-cargo-transport) for the optional offline registry cache. Report: `.build-cache/native-results/report.json`; artifacts: `.build-cache/native-results/artifacts/`.

For a focused localization/editor run:

```powershell
npm run test:e2e -- --grep 'settings preserve|writing workflows:|editor compatibility:|note properties:'
```

The language test verifies the same editor DOM survives switching, user text stays unchanged, undo/redo still works, Save is explicit and language persists across restart. Existing scenarios cover drafts, revisions, rename recovery, navigation, table/property editing, templates and embedded content. Native tests do not benchmark window dragging, FPS or memory.

## Reproduce documentation screenshots

After building the test executable:

```powershell
$env:AETHER_DOC_SCREENSHOTS = '1'
npm run test:e2e -- --grep 'documentation screenshots'
Remove-Item Env:AETHER_DOC_SCREENSHOTS
```

These opt-in captures create separate English/Russian demo vaults, select the actual interface language and save `workspace-dark.png`, `workspace-light.png`, `link-preview.png`, `templates.png` and `appearance.png` under `docs/screenshots/en/` and `ru/`. They assert that visible text contains no absolute home paths, current account or computer names; English screens contain no Russian text, and original note files remain unchanged. Review every image in both languages and themes visually before publication, including tooltips and dialogs. Screenshots are intentional documentation assets, not personal vault exports. Never capture a personal vault or the user's ordinary profile.

![English preview capture](screenshots/en/link-preview.png)

## Desktop/browser acceptance and process restarts

Run the focused cross-client scenario after a matching test build:

```powershell
npm run build:e2e
npm run test:e2e -- --grep 'desktop-browser exchange'
```

The case opens the real browser bundle in an owned headless Chrome context through an isolated loopback HTTPS front. Desktop and browser use the same real server fixture and owner. Note edits and saves go through both interfaces; direct HTTP operations do not substitute for the browser workflow. Synthetic notes and the browser capture remain under ignored .build-cache/acceptance-4-4-* directories.

The host e2e feature enables aether-sync/e2e. Only this test build reads AETHER_SYNC_CHECKPOINT_DIR. The harness writes a stage name to its owned arm file; the matching checkpoint removes that arm, flushes reached and exits the owned process with code 86 without shutdown callbacks or Rust destructors. Relaunch uses the same isolated app data and WebView profile. Ordinary builds omit the checkpoint module and calls; no production IPC fault-injection command is added.

Covered boundaries are save_prepared (retained intent before original write), save_written (original before finalization), operation_queued (durable request before save linkage), incoming_prepared (retained incoming bytes before publication) and incoming_written (published original before base/cursor commit). The test checks the actual process exit, marker, disk contents and recovered interface, then the next exchange. Holding native send/receive responses also verifies typing, undo/redo and subsequent explicit saving in the complete browser/desktop path. These are abrupt process restarts, not physical power-loss certification. Self-signed fixture TLS is accepted only in the owned browser context, without changing system trust.

## Queue cancellation and retry controls

The one-note scenario also pauses a held operation response, observes its socket closing, resumes exact replay, and preserves text typed while sending. Before forwarding, the proxy injects validated quota (429) and epoch (409) failures; a later exchange does not resend either until manual retry is allowed. Reopening the same vault with a new host generation cancels a held request. A real application restart preserves the pause. The existing connection, initial-transfer and desktop/browser process-recovery cases remain separate regressions. Real-socket Rust tests cover cancellation before headers and during response-body reads. See [queue policy and verification](server-stage-5-1.md).

## Two-desktop and browser acceptance

The [stage 6.3 matrix](server-stage-6-3.md) runs two separate Tauri/WebView2 processes and real Chrome against one isolated server. Read-only profile SQLite verification uses Node 24, matching CI. Focused command: `npm run test:e2e -- --grep 'three-client acceptance'`. Each scenario writes an ignored `.build-cache/multi-client-*/acceptance.json` artifact containing synthetic data only.

Attachment acceptance: `npm run test:e2e -- --grep "attachment exchange preserves"`. Prepare the matching build with `npm run build:e2e`; see [attachment boundaries](server-stage-7-1.md).

Filesystem group acceptance: `npm run test:e2e -- --grep "filesystem groups preserve"`. After `npm run build:e2e`, the case uses an isolated Tauri profile, Chrome and a local test server. It verifies lost responses, immutable replay, folder-name case, note/attachment links, empty folders, explicit merge selection and consecutive moves of an open note. Artifacts remain in `.build-cache/native-filesystem-*/`.
