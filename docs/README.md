# Documentation

[Русский](README.ru.md) · [Documentation](README.md) · [Project](../README.md)

Start with the [project overview](../README.md) and [development guide](../CONTRIBUTING.md).

Desktop connections and their current limits are described in [desktop server connection](desktop-server.md).
Queue ordering, retry controls and cancellation are described in [queue states and recovery](server-stage-5-1.md).

| Guide                                                      | Contents                                                                        |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Search and graph](search-graph.md)                        | Query syntax, index migration, graph picking and measured limits                |
| [Core compatibility](core-compatibility.md)                | Verified writing, files, links, properties and template workflows               |
| [Server administration](server.md)                         | Deployment choices, owner bootstrap, configuration, integrity and recovery      |
| [Server file operations](server-writes.md)                 | Write coordination, receipts, history, restart recovery, and durability limits  |
| [Server access](server-access.md)                          | Browser sessions, device credentials, HTTP routes, limits and diagnostics       |
| [Browser Markdown editor](browser-editor.md)               | HTTPS setup, vault selection, Markdown writing and encrypted draft recovery     |
| [Browser navigation API](server-browsing.md)               | Catalog pages, coherent note reads, rendering, links and anchors                |
| [Synchronization plan](server-sync-implementation-plan.md) | Stages, contracts, and completion checklist                                     |
| [Architecture](architecture.md)                            | Layers, sources of truth, persistence and rendering boundaries                  |
| [Interface and compatibility](interface.md)                | Writing, properties, tables, attachments, languages and vault compatibility     |
| [Knowledge API](knowledge-api.md)                          | Search, resolution, metadata and typed desktop calls                            |
| [Live Preview](live-blocks.md)                             | Transactions, rich widgets, mapping and cleanup                                 |
| [Native testing](native-testing.md)                        | Isolated Windows tests and bilingual screenshot capture                         |
| [Visual identity](branding.md)                             | Graphite themes, Constellation mark and reproducible desktop icons              |
| [Git workflow](git-workflow.md)                            | Conventional Commits, staging, privacy checks and releases                      |
| [Release template](release-template.md)                    | Bilingual release titles, user-visible changes, downloads and checksum guidance |

Engineering records include [browser acceptance 3.1](server-stage-3-1.md), [server acceptance 2.4](server-stage-2-4.md), [the acceptance baseline](acceptance.md), [stage 2](stage2-completion.md), and [stage 3](stage3-editor.md). Current guides describe the latest feature limits.

Each guide has an English original and a linked Russian edition. Current screenshots are under `screenshots/en/` and `screenshots/ru/`. Older screenshots in the parent folder are historical artifacts, not the current product gallery.
