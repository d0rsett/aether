# Contributing

[Русский](CONTRIBUTING.ru.md) · [README](README.md)

## Set up

Install the [development requirements](README.md#run-and-build), then run `npm ci` and `npm run tauri -- dev`. Use disposable vaults. Keep personal content outside the source tree or under ignored `test-local-vaults/`.

Read [architecture](docs/architecture.md) and repository working instructions before substantial changes. Keep vault/path/index rules in `aether-core`, desktop wiring in `src-tauri/src`, typed IPC in `src/services/api.ts`, workspace state in `src/app` and `src/workspace`, editor extensions in `src/editor`, and reading rendering in `src/reading`.

## Preserve the writing workflow

The current editor buffer is authoritative for unsaved text. Use mapped CodeMirror transactions; preserve selection, undo, focus and scrolling. Ignore stale asynchronous results after note/vault switches. Never save original Markdown implicitly. Keep revision checks, conflict recovery, scoped paths and portable vault formats intact.

Use shared themes, icons, menus and dialogs. Provide English and Russian interface strings through `src/i18n`; preserve user-provided text. Localize accessibility labels and errors as well as visible controls. Update both documentation editions together; capture actual localized UI rather than editing labels into screenshots.

## Checks

```powershell
npm test
npm run build
npm run format:check
npm run repo:check
npm run test:sync
npm run test:protocol
npm run test:server
npm run build:server
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo fmt --manifest-path src-tauri/crates/aether-core/Cargo.toml -- --check
cargo test --locked --manifest-path src-tauri/crates/aether-core/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets --all-features -- -D warnings
```

Run relevant [native tests](docs/native-testing.md) for desktop integration and inspect visual changes. The core crate has a separate manifest and lockfile. Keep all three Cargo lockfiles and `package-lock.json`. The root workspace builds `crates/aether-protocol`, `crates/aether-sync` and `server` independently of the desktop host, using core as a path dependency. Protocol/server versions are independent of the app; the core entry in the root lockfile follows the app version. See [server configuration, deployment choices, and recovery](docs/server.md). Server CI also checks Linux/macOS; local runtime verification currently covers Windows. See the [minimal synchronization contract](docs/sync-protocol.md). CI runs on Windows and also builds the ordinary application. It does not replace local native interaction checks.

Use `npm run format` for frontend, documentation and scripts, and Cargo fmt for Rust. Prefer focused regression tests for meaningful behavior; do not add tests that merely mirror cosmetic implementation details.

For changes to the authenticated browser workspace, run `npm run test:browser` with an installed Chrome or a Playwright channel selected through `AETHER_BROWSER_CHANNEL`. The runner builds the frontend, exercises isolated loopback HTTPS with synthetic vaults, and records the result and screenshots under ignored `.build-cache/`. See the [browser workspace guide](docs/browser-editor.md) and [3.1 verification record](docs/server-stage-3-1.md).

## Documentation

Write product documentation as a lasting reference for behavior and usage. Omit conversational replies, prompt constraints and narratives about how screenshots or assets were produced. Keep capture procedures and privacy requirements in testing/contributor guides. Update English and Russian editions together. Release notes contain changes, downloads, checksum guidance and links to CI; local test totals and verification reports belong in commits, CI logs or engineering reports.

## Review and publication

Explain the user-visible result, checks actually performed and remaining limits. Review the complete diff and staged content; stage only related work. Do not include local vaults, profiles, caches, databases, generated binaries, credentials or private paths. `npm run repo:check` helps with repository hygiene but does not replace review.

Before committing, pushing, or preparing a release, read [Git workflow](docs/git-workflow.md). Use English Conventional Commits, for example `fix(editor): preserve selection during formatting`. Inspect the branch, upstream, remote, staged diff and outgoing commits; do not force-push or rewrite shared history without explicit authorization. Scale the body to the change and include actual validation and material limitations.

## Builds and releases

Releases are made only from `main`: the final commit must be pushed to `origin/main`, and release builds and the tag must use its full SHA. See [Git workflow](docs/git-workflow.md).

Build without the `e2e` feature for ordinary use. Never terminate a user's running application to overwrite a locked executable; use a separate Cargo target directory. Publish installers/binaries as release attachments, with Windows/WebView2 requirements, signing status and checksums. Do not commit them. Signing, automatic publishing and updating are not configured; no project license has been selected.

## Optional Cargo transport

Normal builds use crates.io. If large registry responses fail, `node scripts/cargo-registry-proxy.mjs` provides an opt-in loopback transport cache under ignored `.build-cache/registry`. Cargo still verifies checksums; global Cargo configuration is unchanged.

For native test builds with a populated proxy cache:

```powershell
$env:AETHER_CARGO_PROXY = '1'
npm run build:e2e
Remove-Item Env:AETHER_CARGO_PROXY
```

This mode uses offline Cargo. It does not replace the Windows SDK/MSVC prerequisites.

The versioned `vault/` folder is a synthetic English demo with 500 notes and original sample attachments. Open that folder directly in Aether. Keep application state and personal material out of it.
