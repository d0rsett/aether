# Interface and Obsidian compatibility

[Русский](interface.ru.md) · [Documentation](README.md) · [Project](../README.md)

## Workspace and languages

The ribbon opens files, search and commands. Tabs and the note toolbar sit above the editor; the vault menu is below the file tree. The right sidebar contains relations and attachments. Properties appear in the note, not in a separate inspector editor.

Sidebars are resizable and collapsible; themes, line numbers and formatting controls are optional. Use Settings → General → Interface language or the language command to switch English/Russian. The choice persists in `aether.ui.language`. It changes interface labels, dialogs, accessibility text and supported errors, never note content or filenames. A failed preference write is reported; the selected language remains usable for the current session.

![English workspace](screenshots/en/workspace-dark.png)

Files in the tree share the same context menu. **Choose icon** is also available for folders. Search the icon picker or reset an entry to its default icon. Assignments are stored locally per vault and follow file and folder renames made in Aether.

## Writing and tables

Source and Live Preview share the editor state; Reading renders the current buffer. Formatting, templates and property/table edits use transactions so undo and unsaved text remain available. Supported headings and lists can be folded. The fold control sits between line numbers and text; collapsed content uses a plain ellipsis.

In Source and Live Preview, fenced code blocks have a separate background. Specify `js`, `jsx`, `ts`, `tsx`, `json`, `html` or `css` after the opening backticks for syntax highlighting and language-aware indentation in the editor. For plain code blocks, Enter carries the current line's indentation forward.

Reading uses the same code block colors and syntax palette as the editor.
Use `python`, `python3` or `py` to highlight Python.

In Settings → Editor, toggle syntax colors for editing and Reading or choose whether Enter calculates indentation in a code block. With syntax-aware indentation disabled, Enter keeps the current line's indent. The indent size sets a step of 2, 4 or 8 spaces.

Code palette offers a Python preview and 19 named choices, including matching palettes for the Appearance presets. Match appearance uses the selected Appearance preset or Aether syntax colors for a custom color. Choosing a preset under Code block theme applies its background and syntax colors together. To customize that combination, select a different Code palette. Match code palette follows your syntax colors. Both settings apply in editing and Reading.

In tables, click a cell to edit its Markdown; unfocused cells show supported formatting. Use the bottom/right plus controls for rows/columns and right-click for context actions. Long text wraps inside the editor. Supported callout/list prefixes survive edits; ambiguous nested structures remain editable in Source.

## Properties and templates

YAML properties appear as rows with a type icon, name and value. Click the icon for text, number, checkbox, date, date/time or list types. Type assignments apply to the same property name across the vault through `.obsidian/types.json`. Assignments are explicit, revision checked and preserve unrelated settings; note text still requires Save. Add/rename fields inline, edit list chips and use catalog suggestions. Unsupported or mismatched YAML stays accessible in Source.

Templates use the folder in `.obsidian/templates.json`, or `Templates` when unset. Insertion supports title/date/time tokens, merges missing frontmatter fields and forms one undo step. Folder settings are read without modification.

![English template picker](screenshots/en/templates.png)

## Links and media

Supported wiki/Markdown links resolve paths, aliases and heading/block targets through shared vault rules. Hover previews and embeds can use the current unsaved buffer of an open target. Ambiguous targets require a choice. Embeds preserve the linked note's origin for relative resources and have recursion limits.

Local images, PDF, audio and video have dedicated views. PDF supports text selection, search, password entry and read-only annotation text; it does not execute actions/forms. External images/direct media require explicit loading. Web pages open in the external browser. Passive HTML is reconstructed from an allowlist; scripts and arbitrary attributes are never mounted. Mermaid is sandboxed; KaTeX uses untrusted input restrictions.

![English link preview](screenshots/en/link-preview.png)

## Canvas

Create a `.canvas` board from the file tree context menu or command palette, or open an existing one. Double-click the background or use **Add card** to create a text card. Double-click a card to edit it. Space-drag, middle-drag or scroll to pan. Drag the empty background to select cards in a rectangle, and use Ctrl/Command + scroll to zoom around the pointer. The right toolbar zooms and fits the board.

Select a card and drag a connection point to another card, or activate the point and then the destination card. Select a line, then click its label or double-click the line to edit at its midpoint; Enter finishes editing and Undo reverts the complete label edit. Start/end arrow toggles and deletion remain in the connection controls. Drag cards or move them with the arrow keys (Shift increases the step), and save explicitly using Ctrl+S or the context menu. If the file changes externally, reload the disk version or save the draft as a copy. Unrecognized JSON fields are retained. Add notes, images, PDF, audio or video with **Add file** or drag them from the tree. The board stores the vault path and shows a preview. Double-click a note card to edit its shared draft on the board. Use **Save note** to write Markdown. Drag external files to import them, or convert a text card into a note. URL cards open pages in the browser.

Shift-click cards to select several, then use **Create group** to wrap them in a group. With no selection, the command creates an empty group. Double-click the group name to edit it. The group toolbar sets its color and a vault image background, with cover, fit, or tile modes. Move a group to move cards fully inside it. Use corner handles to resize an individual card or group. The right toolbar and your Undo/Redo shortcuts apply to the active board; a completed drag or resize takes one history step.

Canvas settings offer snapping to the grid and neighboring cards. Pasting copied cards assigns new IDs and retains their internal connections. Select a line and drag an endpoint to reconnect it. Aether renames update canvas file and group background references through the rename journal.

## Compatibility boundaries

Ordinary Markdown and attachments stay portable. Aether respects supported Obsidian attachment-folder/link preferences and reads aliases, templates and shared property types. It does not implement Obsidian's plugin runtime, Bases, sync or every Markdown extension. Complex YAML and unsupported table structures may require Source; there is no dedicated visual math/diagram editor. Compatibility means preserving usable files, not reproducing every Obsidian screen.

Original notes are saved explicitly. Recovery drafts, rename journals and local trash support recovery but do not replace backups.

Deleting a folder requires its open notes to have no unsaved changes; deletion never saves Markdown drafts implicitly. If a pending operation changes a buffer after deletion starts, that draft stays open for saving as a copy. Edits completed during a rename also stay in the buffer at the new path. When the disk contents have changed, saving detects a revision conflict; review links and save a copy or explicitly reload.

## Graph view

Open **Graph view** from the left ribbon or command palette. The graph opens as a separate workspace tab; switching to a note keeps the graph and its controls available. Ctrl+W closes the active graph tab. Drag the canvas to pan, scroll to zoom around the pointer, and drag nodes to rearrange them. Click a node or focus it and press Enter to open its note. Hovering highlights its neighbors; more connected notes have larger nodes. The canvas also supports arrow keys and +/−. The fit control centers the visible graph in the viewport, and enabling a local graph centers its root note. The reset control restores default settings and rebuilds the clustered layout around highly connected notes.

Graph settings offer text/path filtering, orphan visibility, local depth (1–5), labels, node size, link thickness and center/repel/link forces. The graph uses saved indexed note links and the shared resolver, including aliases. It does not include unsaved links, missing targets, attachments or tag nodes. Closing the graph returns to the existing editor without replacing its buffer. Settings and positions are saved locally per vault.

Large graphs use batched Canvas drawing. Layout frames stop when the graph settles; resizing and theme changes redraw it without restarting the simulation. Initial layout preparation yields between batches. Restoring a partial layout preserves known positions and places new notes separately, including notes without links.

D3 Force handles link attraction, repulsion and size-aware collisions. Dragging temporarily fixes the selected node while its neighbours adjust; releasing it lets the layout settle. Use **Pin node** or **Unpin node** in its context menu for persistent placement. Hiding or closing the graph stops calculation and releases temporary drag locks.

The initial layout fills a disc with evenly spaced seeds. Louvain connectivity chooses local hubs; D3 then balances every link, repulsion, minimum node clearance and a soft circular boundary. Repeated and reciprocal links share one visual edge. Saved positions and explicit pins remain intact; reset rebuilds the layout. With labels enabled, no captions appear below a shared threshold of two screen pixels per graph unit; at or above it every visible note has a caption below its node. Text stays 11 screen pixels high and wraps to at most three lines in both SVG and Canvas. There is no per-caption collision filtering or hover exception. Further zoom spreads nodes apart without enlarging the text. Dense graphs and manually pinned positions can still produce crossing lines or overlapping captions.

Ordinary notes stay smaller than highly connected hubs. Collision spacing reserves extra clearance between neighbours, and high-degree hubs use longer link distances to accommodate their notes. Explicitly pinned positions can override that spacing.

## Settings

Open Settings from the gear at the bottom of the ribbon, the command palette, or Ctrl+, (Cmd+, on macOS). The modal groups language under General, theme under Appearance, and line numbers, line wrapping and formatting-toolbar visibility under Editor. Changes apply immediately and retain existing preference keys. Escape closes the window and returns focus to the previous control.

In Appearance, choose Light, Dark, or Follow system. Follow system updates when the operating system changes its color scheme. Graphite is the default palette in both themes; **Restore default palette** returns to it without replacing editor buffers. Existing custom colors remain selected until you change or reset them. The flat Constellation logo follows theme colors; the [frosted desktop icon](branding.md) contains its own blurred background graph.

![Graphite appearance settings](screenshots/en/appearance.png)

Editor settings also provide font size (12–24 px), line height (1.2–2.4), text width (480–1100 px), a text sample and a reset action. Preferences apply to Source, Live Preview and Reading and persist for the profile. Keyboard shortcuts lists commands with a search by title or shortcut and supports reassignment with conflict checks.

Appearance offers the same 19 named presets as the Code block theme menu, a custom base color, and compact or comfortable interface density. Density adjusts spacing in the file tree, tabs, and menus. These preferences persist for the profile.

Reorder note and image tabs by dragging or by pressing Alt+Shift+Left/Right on a focused tab. The order persists with the workspace while each tab keeps its unsaved content.

The graph tab participates in the shared tab order. Drag it, move it with Alt+Shift+Left/Right, or close it through its context menu or Ctrl+W. Its position restores separately for each vault.

Editor settings set the default mode for new tabs. Workspace settings select the startup note, recent files, link opening behavior, and the tab overflow menu. Opening a link in the current tab keeps tabs with unsaved drafts open. Attachment settings choose a folder inside the vault and Wiki or Markdown links, with an option to use Obsidian settings. Keyboard shortcuts can be reassigned for application and editor commands, checked for conflicts, and reset individually.

## Tab groups

Drag a tab onto the left or right half of the editor to create two independent tab groups. The highlighted half shows where the tab will go. Each group has its own tab strip, selected file and reading mode. Drop a tab into the other strip to transfer it, or between tabs to choose its position. New notes open in the focused group. Closing or moving its last tab removes the empty group. The separator resizes with the mouse or arrow keys; Merge panes keeps every open buffer. Group membership, tab order, selected files, focus and width restore with the vault session. Note, image, canvas and graph tabs can be moved between groups.

**Open in second pane** in a note tab’s context menu shows the same note beside the original. Both editors share the draft and undo history, with separate cursors, scrolling, and modes. Closing one view keeps the draft in the other.
Note editors inside Canvas cards participate in the same shared draft and undo history as note panes.
The focused group has an accent line above its tabs. Left/Right arrows switch tabs within the group; Home and End select its first and last tabs. Alt+Shift+Left/Right still changes tab order. Holding a dragged tab near a strip edge scrolls it automatically. Editor-half highlighting appears only for a valid move. Double-clicking the separator restores equal pane widths.

Canvas connections: click to select; double-click the line or click its label to edit in place. Enter or Escape finishes editing and keeps the text. With the connection focused, F2 or Enter opens its label. Start and end arrowheads are configured independently. Drag endpoint handles to reconnect cards.

Canvas files save only on an explicit Save action (Ctrl+S or the canvas context menu). Recovery drafts are separate from file saving. Right-click the board to save, reload, undo or redo. Creating a canvas chooses an unused default filename and opens inline filename editing in the explorer. A rejected note rename restores the actual filename in its title; unsaved notes must be saved before renaming.

Context menus open with focus on the menu container, without selecting an action. Arrow keys select enabled actions; Escape returns focus to the origin.
