# Native testing and screenshots

[Русский](native-testing.ru.md) · [Documentation](README.md) · [Project](../README.md)

## Isolated Windows runtime

Native tests use a release build with the opt-in `e2e` feature, a separate application identifier, an explicit test data directory and a dedicated WebView2 profile. Playwright connects through loopback CDP; no extra Chromium download is needed. Ordinary builds do not enable test data overrides.

The harness creates synthetic vaults under ignored `.build-cache/`, operates a hidden child WebView and stops only processes it created. It never types into the user's active application or tests against a personal vault. Artifacts remain for diagnosis; it does not recursively delete test directories.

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
