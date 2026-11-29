# Core compatibility

[Русский](core-compatibility.ru.md) · [Architecture](architecture.md)

Aether works with Markdown files, attachments and supported Obsidian link and property formats. Compatibility covers the workflows below; plugin-specific formats and behavior are outside this scope.

| Area                     | Supported workflows                                                                                                                                                                                          | Remaining boundary                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files and vaults         | Real Markdown files, Unicode names, BOM/CRLF preservation, explicit saves, revision conflicts, drafts and restoration, recoverable deletion, rename/move and journal recovery, preserved attachment settings | Cloud-provider behavior depends on the operating system and provider. macOS and Linux runtime compatibility is not established.                         |
| Editor                   | Source/Live Preview/Reading transitions, selection, undo, folding, code blocks, nested tables, footnotes, callouts, tasks, media, restricted HTML, math and Mermaid                                          | This does not exhaust every Markdown construct or combination. Executable HTML and PDF actions remain restricted.                                       |
| Links                    | Wiki/Markdown destinations, aliases, ambiguous destinations, heading/block references, hover previews, nested embeds, relative attachments, dirty-buffer navigation, rename updates                          | Ambiguity is reported instead of choosing a random file. Unsupported/plugin-specific link syntax is not promised.                                       |
| Properties and templates | Typed property edits, lists, property rename, comments/unknown YAML preservation, shared property types, configured template folder, .md/.markdown templates, token expansion, property merge, one-step undo | Nested/tagged/anchored YAML may require Source. Template YAML aliases/anchors remain rejected. Template date tokens are limited to YYYY/MM/DD/HH/mm/ss. |

## Data integrity

- Template property merging parses integers without converting them through floating-point numbers. Existing and incoming large identifiers retain their exact digits.
- A metadata-bearing template cannot be merged into an unfinished property header. The combined YAML must stay within the existing 64 KiB limit.
- Templates with .markdown extensions are listed and saved correctly. The title token strips either supported Markdown extension.
- A template read completed after its destination note/vault changed cannot insert into the stale context.
- Navigation ignores heading/block positions calculated for a buffer that has since changed, and ignores results belonging to another vault.
- Discard confirmation for an older draft cannot close a newer version of the buffer.

## Verification

Regression coverage includes exact YAML integers, malformed/oversized metadata, template filenames, stale template reads, stale navigation and edits arriving during close confirmation. Native template scenarios cover saving, Undo/Redo, BOM/CRLF preservation and Obsidian template-folder settings.

[Native testing](native-testing.md) describes isolated fixtures and verification procedures. Recovery drafts are separate from explicit file saving and do not replace backups.
