import {
  useState,
  useRef,
  useCallback,
  useEffect,
  type Dispatch,
  type SetStateAction,
  type RefObject,
} from "react";
import { t } from "../i18n";
import {
  api,
  errorMessage,
  type VaultInfo,
  type RenameState,
} from "../services/api";
import { capabilities } from "../services/environment";
import { dirty, type Action } from "../workspace/model";
import { readWorkspace } from "../workspace/storage";
import { imageExtension } from "../services/images";
import { readPreferences, readStartupNote } from "../workspace/preferences";
import type { RequestVault } from "../components/CreateVaultDialog";
import type {
  Ask,
  WorkspaceSnapshot,
  WorkspaceTask,
  NavigationRequest,
} from "./workspaceTypes";
interface Options {
  snapshot: RefObject<WorkspaceSnapshot>;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  persist: () => boolean;
  requestVault?: RequestVault;
  setVault: (vault: VaultInfo) => void;
  setFolder: Dispatch<SetStateAction<string>>;
  setEntryEdit: (path: string | null) => void;
  setNavigation: (navigation: NavigationRequest | null) => void;
  setRenameState: (state: RenameState | null) => void;
  setNotice: (message: string) => void;
  setError: (message: string) => void;
  setRefresh: Dispatch<SetStateAction<number>>;
}
export function useVaultSession({
  snapshot,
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
}: Options) {
  const [knownVaults, setKnownVaults] = useState<VaultInfo[]>([]);
  const [startupOverride, setStartupOverride] = useState(false);
  const initialized = useRef(false);
  const loadVault = useCallback(async (next: VaultInfo, startup = false) => {
    const preference = startup ? readPreferences().startup : "last";
    setStartupOverride(preference !== "last");
    dispatch({ type: "reset" });
    setVault(next);
    setFolder("");
    setEntryEdit(null);
    setNavigation(null);
    setRenameState(null);
    const stored = readWorkspace(next.id);
    let recovered = 0;
    const failed: string[] = [];
    for (const path of stored.paths) {
      try {
        if (imageExtension(path)) {
          dispatch({ type: "openImage", path });
          continue;
        }
        const note = await api.read(next.id, path);
        const draft = stored.drafts[path];
        dispatch({
          type: "open",
          note:
            draft && draft.content !== note.content
              ? { ...note, revision: draft.revision }
              : note,
        });
        if (draft && draft.content !== note.content) {
          dispatch({ type: "edit", path, content: draft.content });
          recovered++;
        }
      } catch (e) {
        failed.push(`${path}: ${errorMessage(e)}`);
        const draft = stored.drafts[path];
        if (draft) {
          dispatch({
            type: "open",
            note: { path, content: "", revision: draft.revision },
          });
          dispatch({ type: "edit", path, content: draft.content });
          recovered++;
        }
      }
    }
    if (
      stored.active &&
      stored.paths.includes(stored.active) &&
      !failed.some((f) => f.startsWith(`${stored.active}:`))
    )
      dispatch({ type: "activate", path: stored.active });
    if (stored.groups && preference === "last")
      dispatch({ type: "restoreGroups", layout: stored.groups });
    if (startup) {
      if (preference === "recent") dispatch({ type: "showRecent" });
      if (preference === "note") {
        const path = readStartupNote(next.id);
        if (path && !imageExtension(path)) {
          try {
            dispatch({ type: "open", note: await api.read(next.id, path) });
          } catch {
            setError(t("Не удалось открыть стартовую заметку."));
          }
        }
      }
    }
    if (recovered)
      setNotice(
        t`Восстановлены несохранённые черновики: ${recovered}. Проверьте текст и сохраните его.`,
      );
    if (failed.length)
      setError(
        t`Не удалось прочитать файлы. ${failed.join(" · ")} Доступные черновики открыты в редакторе; их можно сохранить как копии.`,
      );
    setRefresh((n) => n + 1);
    try {
      setRenameState(await api.renameState(next.id, stored.paths));
    } catch (e) {
      setError(errorMessage(e));
    }
    try {
      setKnownVaults(await api.vaults());
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    if (!capabilities.vaultAccess || initialized.current) return;
    initialized.current = true;
    void task(async () => {
      setKnownVaults(await api.vaults());
      const next = await api.restore();
      if (next) await loadVault(next, true);
    });
  }, [task, loadVault]);
  const changeVault = (select: () => Promise<VaultInfo | null>) =>
    task(async () => {
      if (!capabilities.localVaultPicker) {
        setError(
          t(
            "Выбор локальной папки доступен в desktop-приложении. Запустите npm run tauri dev.",
          ),
        );
        return;
      }
      if (
        snapshot.current.workspace.tabs.some(dirty) &&
        (await ask({
          title: t("Сменить хранилище?"),
          description: t(
            "Несохранённые изменения останутся в резервных черновиках этого хранилища.",
          ),
          label: t("Продолжить"),
        })) === null
      )
        return;
      if (!persist()) return;
      const next = await select();
      if (next) await loadVault(next);
    });
  const choose = () => changeVault(() => api.choose());
  const switchVault = (id: string) => {
    if (snapshot.current.vault?.id === id) return Promise.resolve();
    return changeVault(() => api.switchVault(id));
  };
  const createVault = () =>
    changeVault(async () => {
      const options = await requestVault?.();
      if (!options) return null;
      if (!options.name.trim() || /[\\/]/.test(options.name))
        throw new Error(t("Введите имя папки без пути."));
      return api.createVault(options.name.trim(), options.parent.trim());
    });
  return { knownVaults, startupOverride, choose, switchVault, createVault };
}
