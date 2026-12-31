import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import {
  binding,
  isEditorShortcut,
  shortcutFromEvent,
  shortcutIds,
  type Shortcuts,
  type ShortcutCommand,
  type EditorShortcut,
} from "../workspace/shortcuts";
import type { Mode } from "../components/WorkspaceChrome";
import type { useWorkspace } from "./useWorkspace";
interface Options {
  app: ReturnType<typeof useWorkspace>;
  shortcuts: Shortcuts;
  graph: boolean;
  mode: Mode;
  modeKey: string;
  closeGraph: () => void;
  reopen: () => void;
  setSettings: (value: boolean) => void;
  setLeft: Dispatch<SetStateAction<boolean>>;
  setLeftView: (value: "explorer" | "search") => void;
  setPalette: (value: boolean) => void;
  setQuery: (value: string) => void;
  setMode: (value: Mode) => void;
}
export function useAppShortcuts({
  app,
  shortcuts,
  graph,
  mode,
  modeKey,
  closeGraph,
  reopen,
  setSettings,
  setLeft,
  setLeftView,
  setPalette,
  setQuery,
  setMode,
}: Options) {
  const reopenRef = useRef(reopen);
  reopenRef.current = reopen;
  const actionRef = useRef(app);
  actionRef.current = app;
  useEffect(() => {
    const actions: Record<
      Exclude<ShortcutCommand, EditorShortcut>,
      () => void
    > = {
      settings: () => setSettings(true),
      search: () => {
        setLeft(true);
        setLeftView("search");
        const field = document.querySelector<HTMLInputElement>(
          ".vault-search-input input",
        );
        field?.focus();
        field?.select();
      },
      save: () => void actionRef.current.save(),
      openVault: () => void actionRef.current.choose(),
      newVault: () => void actionRef.current.createVault(),
      newNote: () => void actionRef.current.createQuick(),
      reopen: () => reopenRef.current(),
      close: () => {
        if (graph) closeGraph();
        else {
          const current = actionRef.current;
          if (current.workspace.active)
            void current.close(
              current.workspace.active,
              current.workspace.groups?.focused,
            );
        }
      },
      palette: () => {
        setPalette(true);
        setQuery("");
      },
      sidebar: () => setLeft((value) => !value),
      reading: () => setMode(mode === "reading" ? "live" : "reading"),
    };
    const onKey = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.getModifierState("AltGraph") ||
        document.querySelector("dialog[open]")
      )
        return;
      const key = shortcutFromEvent(event);
      if (!key) return;
      const id = shortcutIds.find((id) => binding(shortcuts, id) === key);
      if (id && isEditorShortcut(id)) return;
      if (!id && key !== "KeyS") return;
      event.preventDefault();
      event.stopPropagation();
      if (!id || event.repeat) return;
      const notePath =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-canvas-note-editor]")
              ?.dataset.canvasNoteEditor
          : undefined;
      if (id === "save" && notePath) void actionRef.current.save(notePath);
      else actions[id]();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [shortcuts, graph, mode, modeKey]);
}
