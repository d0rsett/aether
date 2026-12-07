import { useEffect, useRef, useState, type Dispatch } from "react";
import {
  syncApi,
  api,
  errorMessage,
  type NoteExchange,
  type NoteVersions,
  type NoteConflict,
  type VaultInfo,
} from "../services/api";
import { dirty, type Action, type Tab } from "../workspace/model";
import type { Ask, WorkspaceSnapshot, WorkspaceTask } from "./workspaceTypes";
import { t } from "../i18n";
import { SyncMergeBuffer } from "./syncMergeBuffer";

export interface SyncReview {
  readOnly?: boolean;
  vaultId: string;
  path: string;
  id: string;
  exchange: NoteExchange;
  versions: NoteVersions;
}
export function useWorkspaceSync({
  vault,
  getCurrent,
  task,
  dispatch,
  ask,
  setNotice,
  setRefresh,
  setError,
  openNote,
}: {
  vault: VaultInfo | null;
  getCurrent: () => WorkspaceSnapshot;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  setNotice: (text: string) => void;
  setRefresh: () => void;
  setError: (text: string) => void;
  openNote: (path: string) => Promise<unknown>;
}) {
  const [review, setReview] = useState<SyncReview | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [conflicts, setConflicts] = useState<NoteConflict[] | null>(null);
  const [history, setHistory] = useState(false);
  const [merge, setMerge] = useState<SyncMergeBuffer | null>(null);
  const [fileIssues, setFileIssues] = useState<
    Awaited<ReturnType<typeof syncApi.filesystem>>["issues"] | null
  >(null);
  const [folderMerge, setFolderMerge] = useState<
    | (Awaited<ReturnType<typeof syncApi.previewFolderMerge>> & {
        vaultId: string;
      })
    | null
  >(null);
  const [, renderMerge] = useState(0);
  const live = useRef(true);
  const exchanging = useRef(false);
  const session = useRef({ vault, generation: 0 });
  if (session.current.vault !== vault)
    session.current = { vault, generation: session.current.generation + 1 };
  const generation = session.current.generation;
  const validSession = () =>
    live.current &&
    session.current.generation === generation &&
    getCurrent().vault === vault;
  useEffect(() => {
    live.current = true;
    setReview(null);
    setConflicts(null);
    setMerge(null);
    setFileIssues(null);
    setFolderMerge(null);
    return () => {
      live.current = false;
    };
  }, [vault]);
  const tab = (id: string, path: string) => {
    const now = getCurrent();
    return live.current &&
      session.current.generation === generation &&
      now.vault === vault &&
      now.vault?.id === id
      ? now.workspace.tabs.find((tab) => tab.path === path)
      : undefined;
  };
  const show = async (id: string, path: string, result: NoteExchange) => {
    const conflict = result.conflicts[0];
    if (!conflict) {
      setReview(null);
      return;
    }
    const versions = await syncApi.versions({
      vaultId: id,
      path,
      id: conflict.id,
    });
    if (tab(id, path)) {
      setMerge(null);
      setReview({
        vaultId: id,
        path,
        id: conflict.id,
        exchange: result,
        versions,
      });
    }
  };
  const reconcile = async (
    id: string,
    snapshot: Tab,
    result: NoteExchange,
    replaceDirty = false,
  ) => {
    let current = tab(id, snapshot.path);
    if (!current) return;
    if (result.applied.length && current.content !== snapshot.content) {
      const warning = result.warning;
      result = await syncApi.protectDraft({
        vaultId: id,
        path: snapshot.path,
        id: result.applied[result.applied.length - 1],
        draft: current.content,
      });
      if (warning && !result.warning) result = { ...result, warning };
      current = tab(id, snapshot.path);
      if (!current) return;
    } else if (result.applied.length && (!dirty(snapshot) || replaceDirty)) {
      dispatch({ type: "replace", path: snapshot.path, note: result.note });
    }
    setRefresh();
    setNotice(
      result.warning ? t(result.warning) : t("Обмен заметкой завершён."),
    );
    await show(id, snapshot.path, result);
  };
  const reconcileFiles = async (
    id: string,
    changes: { from: string; to: string | null }[],
    snapshots: Tab[],
  ) => {
    const updates: Extract<Action, { type: "reconcileFiles" }>["changes"] = [];
    for (const change of changes) {
      const original = snapshots.find((tab) => tab.path === change.from);
      if (!original || tab(id, change.from)?.instance !== original.instance)
        continue;
      const note =
        change.to !== null && original.kind !== "image"
          ? await api.read(id, change.to)
          : undefined;
      if (!validSession()) return;
      updates.push({
        path: change.from,
        instance: original.instance,
        destination: change.to,
        ...(note ? { note } : {}),
      });
    }
    if (validSession() && updates.length)
      dispatch({ type: "reconcileFiles", changes: updates });
  };
  const synchronize = async (
    filesOnly = false,
    retry?: string,
    cancel?: string,
  ) => {
    if (exchanging.current) return false;
    exchanging.current = true;
    setSyncBusy(true);
    setError("");
    try {
      const state = getCurrent();
      const snapshot = state.workspace.tabs.find(
        (tab) => tab.path === state.workspace.active,
      );
      if (
        !state.vault ||
        (!filesOnly && (!snapshot || !/\.(md|markdown)$/i.test(snapshot.path)))
      )
        return false;
      const snapshots = state.workspace.tabs;
      const files = await syncApi.filesystem({
        vaultId: state.vault.id,
        drafts: snapshots
          .filter(dirty)
          .map((tab) => ({ path: tab.path, content: tab.content })),
        ...(retry ? { retry } : {}),
        ...(cancel ? { cancel } : {}),
      });
      if (!validSession()) return false;
      await reconcileFiles(state.vault.id, files.changes, snapshots);
      if (!validSession()) return false;
      setRefresh();
      if (files.issues.length) {
        setFileIssues(files.issues);
        setError(
          t(
            "Файловая группа ожидает решения. Локальные файлы и полученные версии сохранены.",
          ),
        );
        return false;
      }
      setFileIssues(null);
      if (filesOnly || files.changes.length || !files.complete) {
        setNotice(
          t(
            files.complete
              ? "Обмен файлами завершён."
              : "Обмен файлами прерван. Повторите действие для продолжения.",
          ),
        );
        return files.complete;
      }
      if (!snapshot) return false;
      const reconciliation = await syncApi.reconcile({
        vaultId: state.vault.id,
        drafts: snapshots
          .filter((tab) => dirty(tab) && /\.(md|markdown)$/i.test(tab.path))
          .map((tab) => ({ path: tab.path, content: tab.content })),
        force: false,
      });
      if (
        !live.current ||
        session.current.generation !== generation ||
        getCurrent().vault !== vault
      )
        return false;
      for (const change of reconciliation.changes) {
        const opened = tab(state.vault.id, change.path);
        if (!opened) continue;
        // Full-vault IPC carries metadata only. Read one currently open file and
        // refuse to apply a result superseded by a subsequent external write.
        const disk = await api.read(state.vault.id, change.path);
        if (disk.revision !== change.revision) {
          setRefresh();
          continue;
        }
        const exchange: NoteExchange = {
          note: disk,
          applied: change.applied,
          conflicts: [],
          warning: null,
        };
        const previous = snapshots.find((tab) => tab.path === change.path);
        if (previous) await reconcile(state.vault.id, previous, exchange);
        else {
          const current = tab(state.vault.id, change.path);
          if (!current || !change.applied.length) continue;
          if (dirty(current)) {
            const protectedVersion = await syncApi.protectDraft({
              vaultId: state.vault.id,
              path: current.path,
              id: change.applied[change.applied.length - 1],
              draft: current.content,
            });
            if (tab(state.vault.id, current.path))
              await show(state.vault.id, current.path, protectedVersion);
          } else {
            await reconcile(state.vault.id, current, exchange);
          }
        }
      }
      if (!reconciliation.complete) {
        if (reconciliation.warning) setError(t(reconciliation.warning));
        return false;
      }
      const current = tab(state.vault.id, snapshot.path);
      if (!current) return false;
      const result = await syncApi.note({
        vaultId: state.vault.id,
        path: snapshot.path,
        draft: dirty(current) ? current.content : null,
      });
      await reconcile(state.vault.id, current, result);
      return true;
    } catch (error) {
      if (live.current && session.current.generation === generation)
        setError(errorMessage(error));
      return false;
    } finally {
      exchanging.current = false;
      setSyncBusy(false);
    }
  };
  const resolveChoice = async (choice: "local" | "server" | "merge") => {
    if (!review || review.readOnly) return;
    const snapshot = tab(review.vaultId, review.path);
    if (!snapshot) return;
    const content =
      choice === "merge" ? await merge?.flush() : snapshot.content;
    if (content === undefined || !tab(review.vaultId, review.path)) return;
    const result = await syncApi.resolveNote({
      vaultId: review.vaultId,
      path: review.path,
      id: review.id,
      choice: choice === "merge" ? "local" : choice,
      content,
      draft: snapshot.content,
      revision: review.exchange.note.revision,
    });
    if (!tab(review.vaultId, review.path)) return;
    if (choice !== "server") {
      if (
        choice === "merge" &&
        tab(review.vaultId, review.path)?.content === snapshot.content
      )
        dispatch({ type: "replace", path: review.path, note: result.note });
      dispatch({
        type: "saved",
        path: review.path,
        content,
        revision: result.note.revision,
      });
      setNotice(
        result.warning
          ? t(result.warning)
          : t(
              "Мой текст сохранён и подготовлен к отправке. Выполните обмен заметкой.",
            ),
      );
      await show(review.vaultId, review.path, result);
    } else await reconcile(review.vaultId, snapshot, result, true);
  };
  const resolve = (choice: "local" | "server" | "merge") =>
    task(() => resolveChoice(choice));
  const copy = (version: "base" | "server" | "local" | "draft" | "observed") =>
    task(async () => {
      if (!review || !validSession()) return;
      const destination = await ask({
        title: t("Сохранить копию версии"),
        description: t(
          "Исходная заметка останется без изменений. Существующий файл не заменяется.",
        ),
        initial: review.path.replace(/\.(md|markdown)$/i, " (version).md"),
        label: t("Сохранить копию"),
      });
      if (!destination || !validSession()) return;
      await syncApi.exportVersion({
        vaultId: review.vaultId,
        id: review.id,
        version,
        destination,
      });
      if (validSession()) {
        setRefresh();
        setNotice(t("Копия версии сохранена."));
      }
    });
  return {
    syncConflicts: conflicts,
    syncHistory: history,
    listSyncHistory: () =>
      task(async () => {
        if (!vault) return;
        const entries = await syncApi.conflicts(vault.id, true);
        if (validSession()) {
          setHistory(true);
          setConflicts(entries);
        }
      }),
    listSyncConflicts: () =>
      task(async () => {
        if (!vault) return;
        const entries = await syncApi.conflicts(vault.id);
        if (validSession()) {
          setHistory(false);
          setConflicts(entries);
        }
      }),
    closeSyncConflicts: () => setConflicts(null),
    openSyncConflict: async (entry: NoteConflict) => {
      setConflicts(null);
      await openNote(entry.path);
      return task(async () => {
        if (!vault || getCurrent().vault !== vault || !live.current) return;
        const note = await api.read(vault.id, entry.path).catch(() => null);
        const versions = await syncApi.versions({
          vaultId: vault.id,
          path: entry.path,
          id: entry.id,
        });
        if (!validSession()) return;
        const readOnly = !note || !tab(vault.id, entry.path);
        setMerge(null);
        setReview({
          vaultId: vault.id,
          path: entry.path,
          id: entry.id,
          readOnly,
          versions: {
            ...versions,
            canResolve: !readOnly && versions.canResolve,
          },
          exchange: {
            note: note ?? { path: entry.path, content: "", revision: "" },
            applied: [],
            conflicts: [entry],
            warning: readOnly
              ? "Оригинал недоступен. Сохранённые версии можно просмотреть и экспортировать."
              : null,
          },
        });
      });
    },
    syncMerge: merge,
    copyMergeSync: () =>
      task(async () => {
        if (!review || !merge || !validSession()) return;
        const content = merge.text;
        const destination = await ask({
          title: t("Сохранить копию версии"),
          initial: review.path.replace(/\.(md|markdown)$/i, " (merge).md"),
          label: t("Сохранить копию"),
        });
        if (!destination || !validSession()) return;
        await api.create(review.vaultId, destination, content);
        if (!validSession()) return;
        merge.copiedToFile(content);
        setRefresh();
        setNotice(t("Копия версии сохранена."));
      }),
    selectSyncVersion: (id: string) =>
      task(async () => {
        if (!review || (merge && !merge.canLeave)) return;
        const versions = await syncApi.versions({
          vaultId: review.vaultId,
          path: review.path,
          id,
        });
        if (!validSession()) return;
        setMerge(null);
        setReview({
          ...review,
          id,
          versions: {
            ...versions,
            canResolve: !review.readOnly && versions.canResolve,
          },
        });
      }),
    keepBothSync: () =>
      task(async () => {
        if (!review || review.readOnly || !tab(review.vaultId, review.path))
          return;
        const destination = await ask({
          title: t("Сохранить обе версии"),
          description: t(
            "Серверная версия будет сохранена отдельной копией. Мой текущий текст останется в исходной заметке и будет подготовлен к отправке.",
          ),
          initial: review.path.replace(/\.(md|markdown)$/i, " (server).md"),
          label: t("Сохранить обе версии"),
        });
        if (!destination || !tab(review.vaultId, review.path)) return;
        await syncApi.exportVersion({
          vaultId: review.vaultId,
          id: review.id,
          version: "server",
          destination,
        });
        if (!tab(review.vaultId, review.path)) return;
        setRefresh();
        await resolveChoice("local");
      }),
    beginSyncMerge: () =>
      task(async () => {
        if (!review) return;
        const snapshot = tab(review.vaultId, review.path);
        const input = { vaultId: review.vaultId, id: review.id };
        const draft =
          (await syncApi.mergeDraft(input)) ??
          (snapshot && review.versions.canResolve
            ? await syncApi.saveMergeDraft({
                ...input,
                content: snapshot.content,
                version: 0,
              })
            : null);
        if (!validSession()) return;
        if (!draft) {
          setNotice(t("Сохранённого буфера объединения нет."));
          return;
        }
        const buffer = new SyncMergeBuffer(
          draft,
          (content, version) =>
            syncApi.saveMergeDraft({ ...input, content, version }),
          () => {
            if (live.current && session.current.generation === generation)
              renderMerge((value) => value + 1);
          },
        );
        setMerge(buffer);
      }),
    syncBusy,
    folderMerge,
    closeFolderMerge: () => setFolderMerge(null),
    previewFolderMerge: () =>
      task(async () => {
        const current = getCurrent().vault;
        if (!current) return;
        const from = await ask({
          title: t("Объединить папки"),
          description: t("Исходная папка внутри хранилища"),
          initial: "",
          label: t("Далее"),
        });
        if (!from || !validSession() || getCurrent().vault !== current) return;
        const to = await ask({
          title: t("Объединить папки"),
          description: t("Заполненная папка назначения внутри хранилища"),
          initial: "",
          label: t("Предпросмотр"),
        });
        if (!to || !validSession() || getCurrent().vault !== current) return;
        const preview = await syncApi.previewFolderMerge({
          vaultId: current.id,
          from,
          to,
        });
        if (validSession() && getCurrent().vault === current)
          setFolderMerge({ ...preview, vaultId: current.id });
      }),
    applyFolderMerge: (choices: { source: string; takeSource: boolean }[]) =>
      task(async () => {
        if (!folderMerge || !validSession()) return;
        const originalTabs = getCurrent().workspace.tabs;
        const result = await syncApi.applyFolderMerge({
          vaultId: folderMerge.vaultId,
          token: folderMerge.token,
          choices,
          dirtyPaths: getCurrent()
            .workspace.tabs.filter(dirty)
            .map((tab) => tab.path),
        });
        if (!validSession()) return;
        setFolderMerge(null);
        await reconcileFiles(folderMerge.vaultId, result.changes, originalTabs);
        if (!validSession()) return;
        setRefresh();
        setNotice(
          t("Выбранные файлы объединены. Группа подготовлена к обмену."),
        );
      }),
    fileIssues,
    closeFileIssues: () => setFileIssues(null),
    retryFileGroup: (id: string) => synchronize(true, id),
    rollbackFileGroup: (id: string) =>
      task(async () => {
        const choice = await ask({
          title: t("Отменить отправку группы"),
          description: t(
            "Локальная операция будет возвращена к состоянию до группы. Её версии останутся в восстановимых копиях. Неизвестный результат отправки отменить нельзя.",
          ),
          dangerous: true,
          label: t("Отменить отправку"),
        });
        if (choice) await synchronize(true, undefined, id);
      }),
    synchronizeFiles: () => synchronize(true),
    synchronize,
    syncReview: review,
    resolveSync: resolve,
    copySync: copy,
    closeSync: () => {
      if (!merge || merge.canLeave) setReview(null);
    },
  };
}
