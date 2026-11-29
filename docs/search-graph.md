# Search and graph

[Русский](search-graph.ru.md) · [Interface](interface.md)

Search combines indexed text queries with conditions over Markdown source. The graph visualizes links between indexed notes. The query language supports the operators below and does not reproduce every Obsidian search feature.

## Vault search

Search covers indexed Markdown notes, not PDF/media text extraction or canvas data. Plain words retain the indexed Unicode61 prefix search. Quotes, operators, groups, exclusions and regular expressions use the advanced matcher against indexed Markdown source. Advanced text conditions match case-insensitive substrings; a quoted phrase must be contiguous. Results remain paginated in groups of 50, with the existing offset limit. Advanced results are sorted by path and show a matching-line excerpt where available.

| Query                   | Meaning                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------- |
| "project plan"          | Contiguous phrase                                                                       |
| alpha OR beta           | Either condition                                                                        |
| alpha -beta             | Include alpha, exclude beta                                                             |
| (alpha OR beta) -gamma  | Grouped conditions                                                                      |
| path:Projects file:Plan | Substring in path and filename                                                          |
| tag:work                | Exact indexed tag; a leading # is optional                                              |
| [status:Draft]          | Property value; lists match individual items                                            |
| [aliases]               | Property exists                                                                         |
| [status:null]           | Property has a YAML null value                                                          |
| line:(alpha beta)       | Both conditions on one line                                                             |
| block:(alpha beta)      | Both conditions in a parsed Markdown paragraph, heading, code block, list item or table |
| section:(alpha beta)    | Both conditions between successive parsed headings                                      |
| task:milk               | A Markdown task containing milk                                                         |
| task-todo:milk          | An unchecked task                                                                       |
| task-done:mail          | A checked task                                                                          |
| /fresh.*milk/           | Regular expression                                                                      |

Tasks are recognized through the Markdown parser, excluding fenced code and Obsidian comments. The separate path/tag/property controls still combine with the query. Quote literal punctuation that would otherwise be interpreted as query syntax.

Query input is limited to 8 KiB, 128 tokens and bounded nesting. Regex compilation has explicit memory limits. Regex uses Rust regex syntax, defaults to case-insensitive matching, and does not implement JavaScript look-around/backreferences; trailing i/m/s flags are supported. Invalid syntax is reported without retaining unrelated results. Property arithmetic, nested property subqueries, case-mode operators and complete Obsidian query compatibility are not implemented.

The disposable index migrates to schema 3 and stores Markdown source for scoped matching. Existing note files are read for reindexing, never rewritten by the migration. Plain queries use FTS; advanced predicates may scan source rows and can be slower on large vaults. Pagination resets on vault/index changes; stale asynchronous responses are ignored.

## Graph

Pointer picking uses a spatial grid rebuilt when positions, visible nodes or node sizes change. Hovering over a settled graph reuses the grid. Simulation and dragging invalidate it so moved nodes remain selectable. Large picking tolerances use a bounded fallback instead of iterating an enormous coordinate range. Initial layout yields after its time budget, including a single expensive step, while keeping cancellation and saved positions.

Local microbenchmark, 1000 pointer queries on synthetic coordinates; index construction is measured separately:

| Nodes | Previous linear picking | Indexed picking | Grid construction |
| ----- | ----------------------- | --------------- | ----------------- |
| 1000  | 8.50 ms                 | 1.49 ms         | 0.39 ms           |
| 10000 | 70.58 ms                | 0.33 ms         | 1.25 ms           |
| 50000 | 327.36 ms               | 0.71 ms         | 4.66 ms           |

These are local pointer-picking measurements with matching-result checks, not a whole-graph FPS guarantee. Physics still runs on the interface thread. The existing 10000-node simulation test verifies finite coordinates; native testing verifies navigation/filtering for 3000 connected notes. Large graph responsiveness depends on the simulation workload and hardware.

## Verification

Regression coverage includes query parsing, index migration, source-preserving search, pagination and stale responses. Graph scenarios cover navigation, tabs, persistence and restart; spatial picking is compared with brute-force selection across varied coordinates and zoom tolerances. See [native testing](native-testing.md) for isolated application scenarios.
