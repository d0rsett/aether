# Core compatibility audit

[Русский](core-compatibility.ru.md) · [Architecture](architecture.md)

Checked on Windows on 2026-11-29 against Aether 1.2.3 plus the current working-tree fixes. This is a bounded workflow audit, not a claim of complete Obsidian compatibility.

| Area                     | Verified workflows                                                                                                                                                                                           | Remaining boundary                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files and vaults         | Real Markdown files, Unicode names, BOM/CRLF preservation, explicit saves, revision conflicts, drafts and restoration, recoverable deletion, rename/move and journal recovery, preserved attachment settings | Personal cloud vaults were not modified. Cloud-provider behavior is not certified by the temporary-file tests. macOS runtime and Linux were not tested. |
| Editor                   | Source/Live Preview/Reading transitions, selection, undo, folding, code blocks, nested tables, footnotes, callouts, tasks, media, restricted HTML, math and Mermaid                                          | This does not exhaust every Markdown construct or combination. Executable HTML and PDF actions remain restricted.                                       |
| Links                    | Wiki/Markdown destinations, aliases, ambiguous destinations, heading/block references, hover previews, nested embeds, relative attachments, dirty-buffer navigation, rename updates                          | Ambiguity is reported instead of choosing a random file. Unsupported/plugin-specific link syntax is not promised.                                       |
| Properties and templates | Typed property edits, lists, property rename, comments/unknown YAML preservation, shared property types, configured template folder, .md/.markdown templates, token expansion, property merge, one-step undo | Nested/tagged/anchored YAML may require Source. Template YAML aliases/anchors remain rejected. Template date tokens are limited to YYYY/MM/DD/HH/mm/ss. |

## Fixes from the audit

- Template property merging parses integers without converting them through floating-point numbers. Existing and incoming large identifiers retain their exact digits.
- A metadata-bearing template cannot be merged into an unfinished property header. The combined YAML must stay within the existing 64 KiB limit.
- Templates with .markdown extensions are listed and saved correctly. The title token strips either supported Markdown extension.
- A template read completed after its destination note/vault changed cannot insert into the stale context.
- Navigation ignores heading/block positions calculated for a buffer that has since changed, and ignores results belonging to another vault.
- Discard confirmation for an older draft cannot close a newer version of the buffer.

## Verification

Verification passed: 238 frontend tests, 67 Rust core tests and 21 isolated native scenarios covering the four areas. Five affected native scenarios were repeated after the template changes. Targeted frontend regressions cover exact YAML integers, malformed/oversized metadata, template filename handling, stale template reads, stale navigation and edits arriving during close confirmation. Native template checks additionally verify exact integers through Save and Undo/Redo while preserving BOM/CRLF and Obsidian template-folder settings.

Tests use temporary vaults and isolated application profiles. Personal notes are neither test inputs nor publication material. Recovery drafts remain separate from explicit file saving. Passing these scenarios does not establish complete compatibility or replace backups.
