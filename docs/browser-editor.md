# Browser Markdown editor

[Русский](browser-editor.ru.md) · [Server administration](server.md) · [Navigation API](server-browsing.md)

The standalone browser workspace opens at `https://your-server/`. It provides owner sign-in/out, vault creation/selection, files and folders, Markdown and Canvas editing, explicit save, preview, and note-link/anchor navigation. The ordinary desktop workspace and browser interface preview keep their existing entry points; the development preview can opt in with `?server=1`.

## Serving the interface

1. Run `npm run build:browser` for `dist/browser/` and `npm run build:server` for the independent server executable.
2. Configure the server's `publicOrigin` with the exact HTTPS origin the browser uses. Keep its backend bound to loopback.
3. Serve only the frontend `dist/browser/` directory at that HTTPS origin, and forward `/api/` to the backend without changing the configured Host/Origin contract. TLS termination and hosting are selected by the operator; no provider is required. Never serve the managed server data directory as static files.
4. Open `/`, enter the locally initialized owner's username/password, and select an uploaded vault.

The server does not serve the frontend itself. An initialized empty server lists no vaults; upload a local vault from desktop, then use **Refresh vault list** in the browser. [Installation and operations](server-deployment.md) provides the HTTPS Compose setup. The [access reference](server-access.md) describes cookie protection, session expiry, the login budget and active-session limits. A plain HTTP development preview is not an authenticated deployment.

## Writing and navigation

The note list shows Markdown paths and retains stable server file IDs. Open notes keep independent buffers and editor instances. Switching tabs preserves local text, selection, and undo history. Arrow keys and Home/End move between open tabs. Source and preview use the current buffer. Switching language between English and Russian, theme between dark and light, or mode between source and preview keeps the editor buffer and undo history.

Creating a note explicitly commits an empty Markdown file and opens it for editing. A path already present in the current catalog opens the existing note instead of overwriting it. Saving sends an immutable text snapshot with the expected revision. Typing after that snapshot remains dirty after the response. A lost response keeps the prepared operation for an identical retry in the same session.

A conflict keeps local text intact. **Compare with server** shows the server text. Choosing that displayed revision retains local text and explicitly permits a later save against that base; if the server changes again, comparison must be repeated. A prepared operation from a former session is not silently resubmitted as a new operation.

Ctrl-click wiki links in source or follow links in preview. Relative paths, aliases, ambiguity, headings and blocks use core parsing/resolution. Markdown links in preview resolve relative to their originating note. Ambiguous/missing links report an error without replacing the editor. Raw HTML is displayed as text in browser preview.

Vault search and backlinks use saved server notes. Search supports the shared core query syntax and pages of 50 results. Following a result opens the existing editor buffer without discarding drafts. The graph uses the desktop graph component and refreshes when the journal changes the file catalog. Its view state stays in page memory rather than storing note paths in unencrypted browser storage.

Embedded Markdown notes use the shared preview component, including heading/block fragments, open unsaved buffers, recursion limits and cycle detection. Links and local attachments inside an embedded note retain that note's origin. Previewing a draft does not save it. Authorized local images and supported media retain their existing size and format checks.

## Canvas

The note list also includes ordinary `.canvas` files. **New board** explicitly creates an empty board. The shared desktop board supports text cards, file cards, links, groups, connections, local history and file selection. Unknown document fields survive edits. **Source** exposes the same JSON buffer, and **Board** returns to the visual editor. Changes require explicit Save and use the same revision checks, immutable retries and encrypted recovery copies as Markdown. Browser Canvas files have the same 1 MiB transport bound as browser notes.

Double-click a Markdown file card to edit its existing note. The card and note tab share a buffer and CodeMirror undo history. Saving the note does not implicitly save the board, and saving the board does not implicitly save edited notes. Available recovery copies open in the note tab for explicit restoration. A server conflict retains the current buffer and offers the normal comparison workflow in that tab. File and image references remain portable vault paths; system file-manager actions stay desktop-only.

## Shared attachment settings

**Shared attachment settings** appears in browser navigation and in desktop attachment settings. Saving explicitly creates or updates the ordinary root file `aether.settings.json`, which travels through the existing file synchronization, revision checks and history. No special metadata directory is copied. A concurrent change reports a conflict and leaves the form values intact; reload settings explicitly to adopt a different baseline. Existing per-profile attachment overrides retain precedence; choose vault settings on desktop to use these shared defaults.

The schema is version 1 and permits only `schemaVersion`, `attachmentFolderPath`, `useMarkdownLinks` and `newLinkFormat` (`absolute`, `relative`, `shortest`). Settings are bounded to 8 KiB. `/` selects the vault root, `.` the note's folder, and `./Assets` a subfolder beside the note. Traversal, protected metadata folders and unsafe Windows paths are rejected. The existing clipboard-image root-placement rule remains unchanged unless an explicit import preference overrides it.

Before a portable file exists, desktop reads only `attachmentFolderPath`, `useMarkdownLinks` and `newLinkFormat` from `.obsidian/app.json`; an explicit Save projects those fields into the portable file. Other Obsidian fields, `types.json`, plugin configuration, workspace layouts and every `.aether/` internal file remain local. The original Obsidian settings are never rewritten. Unknown portable fields or schema versions are rejected rather than ignored.

## External resources

External images, audio, video and PDF load only after **Load** is clicked. The browser fetches HTTPS media directly using CORS, without credentials or a referrer and without following redirects. The server never proxies those requests. The source must allow the browser's CORS request, and the hosting policy must permit the chosen media origin in `connect-src`. Failed requests are visible and can be retried. Leaving the preview or hiding the media cancels an active browser request and discards stale results.

Images are bounded to 8 MiB; audio, video and PDF to 64 MiB, with a 20-second request deadline, supported MIME types and matching signatures. External SVG and HTML are rejected. PDF keeps the existing inert renderer without scripts or forms. Remote pages open explicitly in a separate browser tab; they are never embedded as executable frames. These browser rules are separate from the desktop transport and its address validation.

## Incoming updates

The editor checks the server journal every three seconds, on focus, and when the network returns. This is periodic HTTPS polling, without a WebSocket/SSE subscription. Checks do not block typing, comparison or saving. The initial catalog and cursor are coherent; subsequent checks process one bounded journal page at a time. Pages retain their upper fence, and network failures retry from the last applied cursor. An update signal does not replace journal verification.

A clean open note receives new content through its existing editor instance. Dirty notes, unconfirmed writes and typing that starts during a read retain their text and base revision. A warning offers server-version comparison. Deleted notes leave the catalog while their open buffers remain available; unsaved text uses the normal recovery mechanism. Restoring a server with a new epoch reloads the catalog and requires explicit comparison for previous buffers. Late responses after user actions, vault/session changes or interface disposal are ignored.

The cursor is held in page memory. Reload starts from a new coherent catalog while unsaved text is recovered separately from encrypted copies. Network failures are visible. Browsers may throttle checks in background tabs.

## Recovery copies

New recovery copies are stored as ciphertext in IndexedDB (`aether.browser.recovery.v1`). The editor can also read older encrypted localStorage records. Recovery copies stay separate from desktop storage and original Markdown. Their scope includes server origin, owner ID, vault ID, file ID, and a unique editor-copy ID, so separate tabs keep their own copies. The non-extractable decryption key is derived from the owner's password. With **Stay signed in on this device**, IndexedDB also retains this key for the matching browser session; the server must authorize that session before it is read. Reload restores sign-in and the selected vault. Sign-out removes the retained key. Without this option, reopening requires the password. Use remembered sign-in only on a trusted personal device. Passwords, session tokens, and CSRF tokens are never written to draft storage.

Logging out persists dirty text before closing the session. Expiry or a session change in another tab hides note contents, then settles recovery writes. A failed recovery write keeps the original owner's buffer in memory, reports that the draft was not stored, and retains the close-page warning. The same owner can sign back in to retrieve the text. If recovery storage cannot open during sign-in, the editor attempts to end the new session. The sign-in screen offers a sign-out action if the session remains active.

Opening a note offers its available recovery copies. Restoring an older copy preserves current dirty text as a separate draft first. **Vault drafts** also opens copies whose original file was deleted or became unreadable on the server. They can be viewed, copied or downloaded as portable Markdown without reading that server file. Deleting a recovery copy requires a separate explicit confirmation and compares its exact stored version; a newer version is retained.

A confirmed clean recovery copy is removed without deleting later typing. Unreadable records remain stored and are reported separately from valid copies. Changing origin or owner does not migrate browser copies. Clearing browser data removes these local copies; they are independent of server history/backups.

## Current bounds

The tested browser is Chromium on Windows over HTTPS. Web Crypto is required; Web Locks coordinate cookie transitions and safe deletion of restored copies across tabs. Own confirmed copies can be cleaned through their local writer queue when Web Locks is absent, while deleting another instance's recovery copy remains unavailable.

Browser note reads and saves support UTF-8 Markdown up to 1 MiB and preserve BOM and line endings. Preview and anchor requests accept up to 256 KiB of UTF-8. The catalog accepts up to 16,384 entries. Link resolution and knowledge queries are bounded to 2,048 Markdown notes and 8 MiB total note bytes. Search, backlinks and graph share a disposable server index; it can be rebuilt from registered files and never becomes the only copy of note text. **Refresh note list** reloads the catalog. Dirty open buffers retain their content; automatic updates arrive through the journal. Push subscriptions remain unavailable.

Run `npm run test:browser` for isolated HTTPS acceptance using the real server API and an owned headless browser. It requires the existing Rust/Node toolchain and Chrome (`AETHER_BROWSER_CHANNEL` can select an installed Playwright channel). The runner generates an ephemeral certificate without changing OS trust, creates synthetic vaults, stops only its own processes, and leaves screenshots/results under ignored `.build-cache/`. This is not a public deployment or a native Tauri interaction test.
