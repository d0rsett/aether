import type { Dispatch, SetStateAction } from "react";
import { t } from "../i18n";
import {
  api,
  errorMessage,
  type Note,
  type RenameApplied,
  type RenameState,
} from "../services/api";
import type { ReviewRename } from "../components/RenameDialog";
import { markdownFile } from "../services/canvasFiles";
import { dirty, type Action } from "../workspace/model";
import type { Ask, WorkspaceSnapshot, WorkspaceTask } from "./workspaceTypes";

interface RenameContext {
  getCurrent: () => WorkspaceSnapshot;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  reviewRename?: ReviewRename;
  remapEntries: (
    vaultId: string,
    from: string,
    to: string | null,
    directory: boolean,
  ) => void;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
  setRenameState: (state: RenameState | null) => void;
  setRefresh: Dispatch<SetStateAction<number>>;
  setFolder: Dispatch<SetStateAction<string>>;
  setEntryEdit: (path: string | null) => void;
}

export function createWorkspaceRenames({
  getCurrent,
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
}: RenameContext) {
  const rename = (targetPath?: string, suggestedPath?: string) =>
    task(async () => {
      const current = getCurrent().vault;
      const selectedPath = targetPath ?? getCurrent().workspace.active;
      const tabs = getCurrent().workspace.tabs;
      if (!current || !selectedPath || suggestedPath === selectedPath) return;
      if (suggestedPath) setNotice("");
      const tab = tabs.find((t) => t.path === selectedPath);
      if (tab && dirty(tab))
        throw new Error(
          t("Сохраните изменения перед переименованием (Ctrl+S)."),
        );
      if (!suggestedPath && !reviewRename)
        throw new Error(t("Предпросмотр переименования недоступен."));
      const revision =
        tab?.revision ||
        (markdownFile.test(selectedPath)
          ? (await api.read(current.id, selectedPath)).revision
          : await api.assetRevision(current.id, selectedPath));
      const preview = suggestedPath
        ? await api.previewRename(
            current.id,
            selectedPath,
            suggestedPath,
            revision,
            tabs.map((tab) => tab.path),
          )
        : await reviewRename!({
            vaultId: current.id,
            path: selectedPath,
            revision,
            openPaths: tabs.map((t) => t.path),
            dirtyPaths: tabs.filter(dirty).map((t) => t.path),
          });
      if (!preview) return;
      if (tabs.some((t) => t.path === preview.to && t.path !== preview.from))
        throw new Error(
          t("Закройте вкладку целевого пути перед переименованием."),
        );
      if (
        getCurrent().workspace.tabs.some(
          (t) => dirty(t) && preview.affectedOpenPaths.includes(t.path),
        )
      )
        throw new Error(t("Сначала сохраните затронутые вкладки."));
      try {
        const result = await api.applyRename(current.id, preview.token);
        await synchronizeRename(current.id, result, preview.affectedOpenPaths);
        if (!suggestedPath)
          setNotice(
            t`Переименовано. Обновлено ссылок: ${preview.links}. Действие можно отменить в панели сведений.`,
          );
      } finally {
        setRenameState(
          await api.renameState(
            current.id,
            tabs.map((t) => t.path),
          ),
        );
        setRefresh((n) => n + 1);
      }
    });
  const synchronizeRename = async (
    vaultId: string,
    result: RenameApplied,
    paths: string[],
  ) => {
    const reconcile = (path: string, note: Note) => {
      if (getCurrent().vault?.id !== vaultId) return;
      // The reducer checks the latest buffer, including edits queued while IPC ran.
      // Keep the old revision for a changed buffer: Save must detect disk conflicts.
      dispatch({ type: "reconcileRename", path, note });
      if (
        getCurrent().workspace.tabs.some(
          (tab) => tab.path === path && dirty(tab),
        )
      )
        setError(
          t(
            "Во время операции изменился текст заметки. Черновик сохранён; проверьте ссылки и при необходимости сохраните копию.",
          ),
        );
    };
    remapEntries(vaultId, result.from, result.note.path, !!result.directory);
    if (result.directory) {
      const prefix = `${result.from}/`,
        next = `${result.note.path}/`;
      const changed = new Set(paths);
      for (const tab of getCurrent().workspace.tabs) {
        const path = tab.path.startsWith(prefix)
          ? next + tab.path.slice(prefix.length)
          : tab.path;
        if (path === tab.path && !changed.has(tab.path)) continue;
        if (tab.kind === "image") {
          dispatch({
            type: "relocateImage",
            path: tab.path,
            destination: path,
          });
          continue;
        }
        try {
          reconcile(tab.path, await api.read(vaultId, path));
        } catch (error) {
          setError(
            t`Папка переименована, но вкладка ${path} не перечитана: ${errorMessage(error)}`,
          );
        }
      }
      setFolder((previous) =>
        previous === result.from
          ? result.note.path
          : previous.startsWith(prefix)
            ? next + previous.slice(prefix.length)
            : previous,
      );
      return;
    }
    const sourceTab =
      getCurrent().workspace.tabs.find((t) => t.path === result.from) ??
      getCurrent().workspace.tabs.find((t) => t.path === result.note.path);
    if (sourceTab?.kind === "image")
      dispatch({
        type: "relocateImage",
        path: sourceTab.path,
        destination: result.note.path,
      });
    else if (sourceTab) reconcile(sourceTab.path, result.note);
    const failures: string[] = [];
    for (const path of paths) {
      if (path === result.from || path === result.note.path) continue;
      const tab = getCurrent().workspace.tabs.find((t) => t.path === path);
      if (!tab || tab.kind === "image") continue;
      try {
        reconcile(path, await api.read(vaultId, path));
      } catch (e) {
        failures.push(`${path}: ${errorMessage(e)}`);
      }
    }
    if (failures.length)
      setError(
        t`Операция завершена на диске, но не все вкладки перечитаны: ${failures.join(" · ")}`,
      );
  };
  const undoRename = () =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const tabs = getCurrent().workspace.tabs;
      const state = await api.renameState(
        current.id,
        tabs.map((t) => t.path),
      );
      setRenameState(state);
      if (!state) return;
      if (
        tabs.some((t) => dirty(t) && state.affectedOpenPaths.includes(t.path))
      )
        throw new Error(
          t(
            "Сначала сохраните копии или закройте затронутые несохранённые вкладки.",
          ),
        );
      if (
        (await ask({
          title: state.pending
            ? t("Восстановить переименование?")
            : t("Отменить переименование?"),
          description: t`${state.to} → ${state.from}. Будут восстановлены прежние имена и ссылки. При внешних изменениях операция остановится, сохранив файлы и резервные копии.`,
          label: state.pending
            ? t("Восстановить")
            : t("Отменить переименование"),
        })) === null
      )
        return;
      try {
        const result = await api.undoRename(
          current.id,
          state.id,
          state.pending,
        );
        await synchronizeRename(current.id, result, state.affectedOpenPaths);
        setNotice(t("Прежние имена и ссылки восстановлены."));
      } finally {
        setRenameState(
          await api.renameState(
            current.id,
            tabs.map((t) => t.path),
          ),
        );
        setRefresh((n) => n + 1);
      }
    });
  const renameDirectory = (path: string, name: string) =>
    task(async () => {
      const current = getCurrent().vault;
      if (!current) return;
      const tabs = getCurrent().workspace.tabs;
      if (tabs.some(dirty))
        throw new Error(t("Сначала сохраните затронутые вкладки."));
      try {
        const result = await api.renameDirectory(current.id, path, name);
        await synchronizeRename(
          current.id,
          result,
          tabs.map((tab) => tab.path),
        );
        setEntryEdit(null);
      } finally {
        setRenameState(
          await api.renameState(
            current.id,
            getCurrent().workspace.tabs.map((tab) => tab.path),
          ),
        );
        setRefresh((n) => n + 1);
      }
    });
  const renameEntry = async (
    path: string,
    name: string,
    directory: boolean,
  ) => {
    if (!directory) {
      const extension = path.slice(path.lastIndexOf("."));
      const stem = name.toLowerCase().endsWith(extension.toLowerCase())
        ? name.slice(0, -extension.length)
        : name;
      if (!stem.trim()) {
        setError(t("Укажите имя."));
        return false;
      }
      const destination =
        path.slice(0, path.lastIndexOf("/") + 1) + stem + extension;
      if (destination === path) {
        setEntryEdit(null);
        return true;
      }
      const renamed = await rename(path, destination);
      if (renamed) setEntryEdit(null);
      return renamed;
    }
    return renameDirectory(path, name);
  };
  const moveNote = (path: string, directory: string) => {
    const destination =
      (directory ? `${directory}/` : "") + path.split("/").pop()!;
    return destination === path ? Promise.resolve() : rename(path, destination);
  };
  return { rename, undoRename, renameEntry, moveNote };
}
