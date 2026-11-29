import { Suspense, useReducer, useRef, type ComponentProps } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { isolateHistory, redo, undo } from "@codemirror/commands";
import { CanvasDocument } from "../src/app/CanvasDocument";
import { MarkdownEditor } from "../src/editor/MarkdownEditor";
import type { SharedEditors } from "../src/editor/sharedViews";
import { api } from "../src/services/api";
import { NotePreviews } from "../src/services/notePreviews";
import { initialWorkspace, workspaceReducer } from "../src/workspace/model";

const note = { path: "Note.md", content: "original", revision: "n1" };
const board = {
  path: "Board.canvas",
  revision: "c1",
  content: JSON.stringify({
    nodes: [
      {
        id: "note",
        type: "file",
        file: note.path,
        x: 0,
        y: 0,
        width: 320,
        height: 220,
      },
    ],
  }),
};
const save = vi.fn(async () => true);

beforeEach(() => {
  save.mockClear();
  vi.spyOn(api, "propertyTypes").mockResolvedValue({});
  vi.spyOn(api, "renderMarkdown").mockResolvedValue({
    nodes: [],
    warning: null,
  });
  vi.spyOn(api, "renderFragment").mockResolvedValue({
    nodes: [],
    warning: null,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Workspace({ theme }: { theme: string }) {
  const [workspace, dispatch] = useReducer(
    workspaceReducer,
    [note, board].reduce(
      (state, note) => workspaceReducer(state, { type: "open", note }),
      initialWorkspace,
    ),
  );
  const editors = useRef<SharedEditors>(new Map());
  const previews = useRef(new NotePreviews());
  const current = workspace.tabs.find((tab) => tab.path === note.path)!;
  previews.current.update("test", workspace.tabs, 0);
  const app: ComponentProps<typeof CanvasDocument>["app"] = {
    vault: { id: "test", path: "test", name: "test" },
    workspace,
    dispatch,
    busy: false,
    reload: async () => true,
    refresh: 0,
    setError: vi.fn(),
    save,
    openCardEditor: async () => true,
    convertCard: async () => undefined,
    importCanvasFiles: async () => [],
    openWiki: async () => true,
    open: async () => true,
  };
  return (
    <Suspense fallback={<span>Loading</span>}>
      <MarkdownEditor
        vaultId="test"
        path={note.path}
        content={current.content}
        sharedEditors={editors.current}
        onChange={(content) =>
          dispatch({ type: "edit", path: note.path, content })
        }
        onSave={() => {}}
      />
      <CanvasDocument
        app={app}
        tab={workspace.tabs.find((tab) => tab.path === board.path)!}
        theme={theme}
        previews={previews.current}
        shortcuts={{}}
        preferences={{ codeAutoIndent: true, indentWidth: "2" }}
        sharedEditors={editors.current}
        ask={async () => null}
        navigateWiki={() => {}}
      />
    </Suspense>
  );
}

it("keeps a canvas note editor mounted and shares pane undo without implicit saves", async () => {
  const { container, rerender } = render(<Workspace theme="dark" />);
  fireEvent.doubleClick(container.querySelector('[data-canvas-node="note"]')!);
  await waitFor(() =>
    expect(
      container.querySelector(".canvas-note-editor .cm-editor"),
    ).not.toBeNull(),
  );
  const paneDom = container.querySelector<HTMLElement>(".cm-editor")!;
  const canvasDom = container.querySelector<HTMLElement>(
    ".canvas-note-editor .cm-editor",
  )!;
  const pane = EditorView.findFromDOM(paneDom)!;
  const canvas = EditorView.findFromDOM(canvasDom)!;
  act(() =>
    pane.dispatch({
      changes: { from: 8, insert: " first" },
      annotations: isolateHistory.of("full"),
    }),
  );
  act(() =>
    canvas.dispatch({
      changes: { from: 14, insert: " second" },
      annotations: isolateHistory.of("full"),
    }),
  );
  rerender(<Workspace theme="light" />);
  expect(container.querySelector(".canvas-note-editor .cm-editor")).toBe(
    canvasDom,
  );
  act(() => {
    expect(undo(pane)).toBe(true);
  });
  expect(canvas.state.sliceDoc()).toBe("original first");
  act(() => {
    expect(redo(canvas)).toBe(true);
  });
  expect(pane.state.sliceDoc()).toBe("original first second");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Сохранить заметку" }));
  expect(save).toHaveBeenCalledExactlyOnceWith(note.path);
});
