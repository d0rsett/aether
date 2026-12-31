import { graphTabPath, type GroupId } from "../workspace/groups";
import { useSidebarState } from "../workspace/sidebarState";
import { useVaultSession } from "./useVaultSession";
import { useWorkspaceFiles } from "./workspaceFiles";
import { createWorkspaceNavigation } from "./workspaceNavigation";
import { useWorkspacePersistence } from "./useWorkspacePersistence";
import { createWorkspaceRenames } from "./workspaceRenames";
import type { Ask, NavigationRequest, TitleFocus } from "./workspaceTypes";
import { useCallback, useReducer, useRef, useState } from "react";
import {
  errorMessage,
  type VaultInfo,
  type RenameState,
} from "../services/api";
import type { ReviewRename } from "../components/RenameDialog";
import type { RequestVault } from "../components/CreateVaultDialog";
import { initialWorkspace, workspaceReducer } from "../workspace/model";
import { useEntryIcons } from "../workspace/entryIconStorage";

export type { Ask, Question } from "./workspaceTypes";
export function useWorkspace(
  ask: Ask,
  reviewRename?: ReviewRename,
  requestVault?: RequestVault,
) {
  const [vault, setVault] = useState<VaultInfo | null>(null);
  const [workspace, dispatch] = useReducer(workspaceReducer, initialWorkspace);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const entryIcons = useEntryIcons(vault?.id, setError);
  const sidebars = useSidebarState(
    vault?.id,
    setError,
    busy ? undefined : workspace.active,
  );
  const remapEntries: typeof entryIcons.remap = (id, from, to, directory) => {
    entryIcons.remap(id, from, to, directory);
    sidebars.remapFolders(id, from, to, directory);
  };
  const [historyOpen, setHistoryOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [folder, setFolder] = useState("");
  const [entryEdit, setEntryEdit] = useState<string | null>(null);
  const [renameState, setRenameState] = useState<RenameState | null>(null);
  const [navigation, setNavigation] = useState<NavigationRequest | null>(null);
  const [titleFocus, setTitleFocus] = useState<TitleFocus | null>(null);
  const navigationId = useRef(0);
  const ref = useRef({ workspace, vault });
  ref.current = { workspace, vault };
  const running = useRef(false);
  const selected = workspace.tabs.find((t) => t.path === workspace.active);
  const activeCanvas =
    selected && /\.canvas$/i.test(selected.path) ? selected : undefined;
  const active =
    selected?.kind === "image" || activeCanvas ? undefined : selected;
  const activeImage = selected?.kind === "image" ? selected : undefined;
  const task = useCallback(
    async (action: () => Promise<void>, quiet = false) => {
      if (running.current) return false;
      running.current = true;
      if (!quiet) {
        setBusy(true);
        setError("");
      }
      try {
        await action();
        return true;
      } catch (e) {
        setError(errorMessage(e));
        return false;
      } finally {
        running.current = false;
        if (!quiet) setBusy(false);
      }
    },
    [],
  );
  const closed = useRef<{ vault: string; path: string; group?: GroupId }[]>([]);
  function rememberClosed(path: string, group?: GroupId) {
    if (!vault) return;
    closed.current = closed.current.filter(
      (item) =>
        item.vault !== vault.id || item.path !== path || item.group !== group,
    );
    closed.current.unshift({ vault: vault.id, path, group });
    closed.current.length = Math.min(30, closed.current.length);
  }
  function reopen(showGraph: (active: boolean) => void) {
    if (running.current || !vault) return;
    const index = closed.current.findIndex((item) => item.vault === vault.id);
    if (index < 0) return;
    const [item] = closed.current.splice(index, 1);
    if (item.path === graphTabPath) {
      showGraph(true);
      return;
    }
    showGraph(false);
    void open(item.path, false, undefined, {
      group: workspace.groups ? item.group : undefined,
    });
  }
  const { open, openWiki, openCardEditor, close, closeMany, editTitle } =
    createWorkspaceNavigation({
      pins: sidebars.pins,
      rememberClosed,
      getCurrent: () => ref.current,
      task,
      dispatch,
      ask,
      navigationId,
      setNavigation,
      setRefresh,
      setTitleFocus,
    });
  const persist = useWorkspacePersistence({
    snapshot: ref,
    running,
    workspace,
    vault,
    busy,
    ask,
    setError,
  });
  const { knownVaults, startupOverride, choose, switchVault, createVault } =
    useVaultSession({
      snapshot: ref,
      task,
      dispatch,
      ask,
      persist,
      requestVault,
      setVault,
      setFolder,
      setEntryEdit,
      setNavigation,
      setRenameState,
      setNotice,
      setError,
      setRefresh,
    });
  const {
    save,
    convertCard,
    importCanvasFiles,
    create,
    createCanvas,
    createFolderQuick,
    createQuick,
    remove,
    reload,
    removeDirectory,
  } = useWorkspaceFiles({
    getCurrent: () => ref.current,
    task,
    dispatch,
    ask,
    remapEntries,
    folder,
    vault,
    workspace,
    busy,
    activeCanvas,
    running,
    setError,
    setNotice,
    setRefresh,
    setFolder,
    setEntryEdit,
    setTitleFocus,
  });
  const { rename, undoRename, renameEntry, moveNote } = createWorkspaceRenames({
    getCurrent: () => ref.current,
    task,
    dispatch,
    ask,
    reviewRename,
    remapEntries,
    setError,
    setNotice,
    setRenameState,
    setRefresh,
    setFolder,
    setEntryEdit,
  });
  return {
    vault,
    entryIcons,
    sidebars,
    startupOverride,
    knownVaults,
    switchVault,
    createVault,
    workspace,
    active,
    historyOpen,
    setHistoryOpen,
    activeImage,
    activeCanvas,
    dispatch,
    busy,
    error,
    setError,
    notice,
    setNotice,
    refresh,
    setRefresh,
    folder,
    setFolder,
    choose,
    open,
    save,
    openCardEditor,
    convertCard,
    importCanvasFiles,
    close,
    closeMany,
    rememberClosed,
    reopen,
    create,
    createQuick,
    createFolderQuick,
    createCanvas,
    removeDirectory,
    editTitle,
    entryEdit,
    setEntryEdit,
    renameEntry,
    moveNote,
    titleFocus,
    rename,
    remove,
    reload,
    openWiki,
    navigation,
    renameState,
    undoRename,
  };
}
