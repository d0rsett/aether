import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import {
  SearchQuery,
  setSearchQuery,
  openSearchPanel,
} from "@codemirror/search";
import { MarkdownEditor } from "../src/editor/MarkdownEditor";
import { activeFormats, formatSelection } from "../src/editor/enhancements";
import { api } from "../src/services/api";
import { EditableTable } from "../src/components/TableEditor";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function setup(
  content: string,
  extra: Partial<Parameters<typeof MarkdownEditor>[0]> = {},
) {
  render(
    <MarkdownEditor
      content={content}
      onChange={vi.fn()}
      onSave={vi.fn()}
      {...extra}
    />,
  );
  return EditorView.findFromDOM(
    screen.getByRole("textbox", { name: "Markdown-редактор" }),
  )!;
}
function select(view: EditorView, from: number, to: number) {
  act(() => view.dispatch({ selection: { anchor: from, head: to } }));
}
it.each([" word ", "\nword\n"])(
  "formats the word inside whitespace: %j",
  (text) => {
    const view = setup(text);
    select(view, 0, text.length);
    act(() => formatSelection(view, "bold"));
    expect(view.state.sliceDoc()).toBe(text.replace("word", "**word**"));
    expect(activeFormats(view.state)).toContain("bold");
    act(() => formatSelection(view, "bold"));
    expect(view.state.sliceDoc()).toBe(text);
  },
);
it("adds and removes italic inside bold without losing bold", () => {
  const view = setup("**word**");
  select(view, 2, 6);
  act(() => formatSelection(view, "italic"));
  expect(view.state.sliceDoc()).toBe("***word***");
  expect(activeFormats(view.state)).toEqual(
    expect.arrayContaining(["bold", "italic"]),
  );
  act(() => formatSelection(view, "italic"));
  expect(view.state.sliceDoc()).toBe("**word**");
  act(() => undo(view));
  expect(view.state.sliceDoc()).toBe("***word***");
});
it.each(["a`b", "`word", "word`", "a``b`c", " word "])(
  "wraps and unwraps inline code: %j",
  (text) => {
    const view = setup(text);
    select(view, 0, text.length);
    act(() => formatSelection(view, "code"));
    expect(activeFormats(view.state)).toContain("code");
    act(() => formatSelection(view, "code"));
    expect(view.state.sliceDoc()).toBe(text);
  },
);
it.each(["#", "##", "###", "####", "#####", "######"])(
  "toggles existing %s headings without nesting markers",
  (marker) => {
    const source = `${marker} Title\nBody`;
    const view = setup(source);
    select(view, marker.length + 1, marker.length + 6);
    act(() => formatSelection(view, "heading"));
    expect(view.state.sliceDoc()).toBe("Title\nBody");
    act(() => undo(view));
    expect(view.state.sliceDoc()).toBe(source);
  },
);
it("normalizes a mixed selection of headings and plain lines", () => {
  const view = setup("# Title\nPlain");
  select(view, 0, view.state.doc.length);
  act(() => formatSelection(view, "heading"));
  expect(view.state.sliceDoc()).toBe("## Title\n## Plain");
});
it("selects and edits every search match in a single undoable operation", () => {
  const view = setup("one one one");
  act(() => {
    view.dispatch({
      effects: setSearchQuery.of(new SearchQuery({ search: "one" })),
    });
    openSearchPanel(view);
  });
  fireEvent.click(screen.getByRole("button", { name: "Выделить всё" }));
  expect(view.hasFocus).toBe(true);
  expect(view.state.facet(EditorState.allowMultipleSelections)).toBe(true);
  expect(view.state.selection.ranges).toHaveLength(3);
  act(() => view.dispatch(view.state.replaceSelection("two")));
  expect(view.state.sliceDoc()).toBe("two two two");
  act(() => undo(view));
  expect(view.state.sliceDoc()).toBe("one one one");
});
it.each([
  ["\\[[Note]]", false],
  ["\\\\[[Note]]", true],
  ["[[Note]]", true],
  ["`[[Note]]`", false],
] as const)(
  "checks wiki link escapes and code on Ctrl-click: %j",
  (source, navigates) => {
    const onWikiLink = vi.fn();
    const view = setup(source, { onWikiLink });
    vi.spyOn(view, "posAtCoords").mockReturnValue(source.indexOf("Note") + 1);
    fireEvent.click(view.contentDOM, { ctrlKey: true });
    expect(onWikiLink).toHaveBeenCalledTimes(navigates ? 1 : 0);
  },
);
it.each(["x\ny", "x\r\ny", "x\ry"])(
  "pastes multiline text from the menu into CRLF notes: %j",
  async (text) => {
    const view = setup("A\r\nB");
    vi.stubGlobal("navigator", { clipboard: { readText: async () => text } });
    vi.spyOn(view, "posAtCoords").mockReturnValue(0);
    fireEvent.contextMenu(view.contentDOM);
    fireEvent.click(
      screen.getByRole("menuitem", { name: /^Вставить Ctrl V$/ }),
    );
    await waitFor(() => expect(view.state.doc.lines).toBe(3));
    expect(view.state.sliceDoc()).toBe("x\r\nyA\r\nB");
    act(() => undo(view));
    expect(view.state.sliceDoc()).toBe("A\r\nB");
  },
);
function pasteImage(view: EditorView) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files: [new File(["a"], "a.png", { type: "image/png" })] },
  });
  act(() => {
    view.contentDOM.dispatchEvent(event);
  });
}
it("pastes multiple attachment links as separate CRLF lines and supports undo", async () => {
  const view = setup("A\r\nB", { vaultId: "vault", path: "Note.md" });
  vi.spyOn(api, "importAttachments").mockResolvedValue([
    { path: "a.png", link: "![[a.png]]" },
    { path: "b.png", link: "![[b.png]]" },
  ]);
  pasteImage(view);
  await waitFor(() => expect(view.state.doc.lines).toBe(3));
  expect(view.state.sliceDoc()).toBe("![[a.png]]\r\n![[b.png]]A\r\nB");
  act(() => undo(view));
  expect(view.state.sliceDoc()).toBe("A\r\nB");
});
it.each([false, true])(
  "preserves a relocated selection during import (typing=%s)",
  async (typing) => {
    const view = setup("AAA BBB", { vaultId: "vault", path: "Note.md" });
    let finish!: (value: { path: string; link: string }[]) => void;
    vi.spyOn(api, "importAttachments").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    select(view, 4, 4);
    pasteImage(view);
    await waitFor(() => expect(api.importAttachments).toHaveBeenCalled());
    select(view, 0, 0);
    if (typing)
      act(() =>
        view.dispatch({
          changes: { from: 0, insert: "X" },
          selection: { anchor: 1 },
          userEvent: "input.type",
        }),
      );
    await act(async () => finish([{ path: "a.png", link: "![[a.png]]" }]));
    expect(view.state.selection.main.anchor).toBe(typing ? 1 : 0);
    expect(view.state.sliceDoc()).toBe(`${typing ? "X" : ""}AAA ![[a.png]]BBB`);
  },
);
it.each([true, false])(
  "handles Enter in table cells (composing=%s)",
  (composing) => {
    render(<EditableTable source={"| A |\n| --- |\n| B |"} apply={vi.fn()} />);
    const cell = screen.getByRole("textbox", { name: "Строка 2, столбец 1" });
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: composing,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(cell, event);
    expect(event.defaultPrevented).toBe(!composing);
    expect(screen.queryByRole("alert") !== null).toBe(!composing);
  },
);

function typeMarker(view: EditorView, data: string, inputType = "insertText") {
  const event = new InputEvent("beforeinput", {
    bubbles: true,
    cancelable: true,
    inputType,
    data,
  });
  act(() => {
    view.contentDOM.dispatchEvent(event);
  });
  return event.defaultPrevented;
}
it("wraps multiple selections with safe code delimiters and preserves direction", () => {
  const view = setup("a`b cd");
  act(() =>
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.range(3, 0),
        EditorSelection.range(4, 6),
      ]),
    }),
  );
  expect(typeMarker(view, "`")).toBe(true);
  expect(view.state.sliceDoc()).toBe("``a`b`` `cd`");
  expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([
    [5, 2],
    [9, 11],
  ]);
  act(() => {
    undo(view);
  });
  expect(view.state.sliceDoc()).toBe("a`b cd");
});
it("leaves ordinary typing and paste to the editor", () => {
  const view = setup("text");
  expect(typeMarker(view, "*")).toBe(false);
  select(view, 0, 4);
  expect(typeMarker(view, "*", "insertFromPaste")).toBe(false);
  expect(typeMarker(view, "x")).toBe(false);
  expect(typeMarker(view, "*")).toBe(true);
  expect(view.state.sliceDoc()).toBe("*text*");
});

it.each(["_", "~", '"', "'", "(", "[", "{", "="])(
  "wraps a reverse selection with %s",
  (marker) => {
    const view = setup("abc");
    select(view, 3, 0);
    const closing =
      ({ "(": ")", "[": "]", "{": "}" } as Record<string, string>)[marker] ??
      marker;
    expect(typeMarker(view, marker)).toBe(true);
    expect(view.state.sliceDoc()).toBe(marker + "abc" + closing);
    expect(view.state.selection.main.anchor).toBe(4);
    expect(view.state.selection.main.head).toBe(1);
    if (marker === "=") {
      expect(typeMarker(view, marker)).toBe(true);
      expect(view.state.sliceDoc()).toBe("==abc==");
    }
  },
);
