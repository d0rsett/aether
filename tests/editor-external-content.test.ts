import { EditorState, EditorSelection } from "@codemirror/state";
import { history, undo, redo } from "@codemirror/commands";
import { expect, it } from "vitest";
import { externalContentChange } from "../src/editor/externalContent";

it("maps a retained selection through an incoming change and keeps undo/redo history", () => {
  let state = EditorState.create({
    doc: "Header\nRetained paragraph\nTail",
    selection: EditorSelection.range(10, 18),
    extensions: [history()],
  });
  const before = state.sliceDoc();
  state = state.update({
    changes: externalContentChange(
      state.doc,
      "Updated header\nRetained paragraph\nTail",
    ),
  }).state;
  expect(
    state.sliceDoc(state.selection.main.from, state.selection.main.to),
  ).toBe(before.slice(10, 18));
  const target = {
    get state() {
      return state;
    },
    dispatch(transaction: import("@codemirror/state").Transaction) {
      state = transaction.state;
    },
  };
  expect(undo(target)).toBe(true);
  expect(state.sliceDoc()).toBe(before);
  expect(redo(target)).toBe(true);
  expect(state.sliceDoc()).toBe("Updated header\nRetained paragraph\nTail");
});
it("uses CodeMirror positions for CRLF and preserves a suffix selection after Unicode changes", () => {
  const state = EditorState.create({
    doc: "Old\r\n😀 suffix\r\n",
    extensions: [EditorState.lineSeparator.of("\r\n")],
    selection: EditorSelection.cursor(7),
  });
  const next = state.update({
    changes: externalContentChange(state.doc, "New title\r\n😀 suffix\r\n"),
  }).state;
  expect(next.sliceDoc()).toBe("New title\r\n😀 suffix\r\n");
  expect(next.selection.main.head - state.selection.main.head).toBe(6);
});
