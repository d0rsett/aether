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
import { useWorkspaceSync } from "./workspaceSync";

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
  const { open, openWiki, openCardEditor, close, editTitle } =
    createWorkspaceNavigation({
      getCurrent: () => ref.current,
      task,
      dispatch,
      ask,
      navigationId,
      setNavigation,
      setRefresh,
      setTitleFocus,
    });
  const sync = useWorkspaceSync({
    openNote: open,
    vault,
    getCurrent: () => ref.current,
    task,
    dispatch,
    ask,
    setNotice,
    setError,
    setRefresh: () => setRefresh((value) => value + 1),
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
    syncBusy: sync.syncBusy,
    getCurrent: () => ref.current,
    task,
    dispatch,
    ask,
    entryIcons,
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
    remapIcons: entryIcons.remap,
    setError,
    setNotice,
    setRenameState,
    setRefresh,
    setFolder,
    setEntryEdit,
  });
  return {
    ...sync,
    vault,
    entryIcons,
    startupOverride,
    knownVaults,
    switchVault,
    createVault,
    workspace,
    active,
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
