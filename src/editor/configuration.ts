import { keymap } from "@codemirror/view";
import { historyKeymap, undo, redo } from "@codemirror/commands";
import { HighlightStyle } from "@codemirror/language";
import { searchKeymap, openSearchPanel } from "@codemirror/search";
import { editorShortcutKey, type Shortcuts } from "../workspace/shortcuts";
import { tags } from "@lezer/highlight";
import { formatSelection } from "./enhancements";
export const highlight = HighlightStyle.define([
  { tag: tags.heading, color: "var(--accent)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  {
    tag: [tags.link, tags.url],
    color: "var(--accent)",
    textDecoration: "underline",
  },
  { tag: tags.monospace, color: "var(--accent)" },
  {
    tag: [tags.meta, tags.processingInstruction],
    color: "var(--subtle)",
  },
]);
export const defaultShortcuts: Shortcuts = {};
export function editorBindings(shortcuts: Shortcuts) {
  return keymap.of([
    {
      key: editorShortcutKey(shortcuts, "bold"),
      run: (view) => {
        formatSelection(view, "bold");
        return true;
      },
    },
    {
      key: editorShortcutKey(shortcuts, "italic"),
      run: (view) => {
        formatSelection(view, "italic");
        return true;
      },
    },
    {
      key: editorShortcutKey(shortcuts, "undo"),
      run: undo,
      preventDefault: true,
    },
    {
      key: editorShortcutKey(shortcuts, "redo"),
      run: redo,
      preventDefault: true,
    },
    {
      key: editorShortcutKey(shortcuts, "find"),
      run: openSearchPanel,
      scope: "editor search-panel",
    },
    ...historyKeymap.filter(
      (item) =>
        item.run !== undo &&
        (item.run !== redo || (!shortcuts.redo && item.linux !== undefined)),
    ),
    ...searchKeymap.filter((item) => item.run !== openSearchPanel),
    {
      key: "Ctrl-h",
      scope: "editor search-panel",
      run(view) {
        openSearchPanel(view);
        const field = view.dom.querySelector<HTMLInputElement>(
          '.note-search input[name="replace"]',
        );
        field?.focus();
        field?.select();
        return true;
      },
    },
  ]);
}
