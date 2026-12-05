import { useEffect, useRef, useState, type Dispatch } from "react";
import {
  syncApi,
  api,
  errorMessage,
  type NoteExchange,
  type NoteVersions,
  type VaultInfo,
} from "../services/api";
import { dirty, type Action, type Tab } from "../workspace/model";
import type { Ask, WorkspaceSnapshot, WorkspaceTask } from "./workspaceTypes";
import { t } from "../i18n";

export interface SyncReview {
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
}: {
  vault: VaultInfo | null;
  getCurrent: () => WorkspaceSnapshot;
  task: WorkspaceTask;
  dispatch: Dispatch<Action>;
  ask: Ask;
  setNotice: (text: string) => void;
  setRefresh: () => void;
  setError: (text: string) => void;
}) {
  const [review, setReview] = useState<SyncReview | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const live = useRef(true);
  const exchanging = useRef(false);
  const session = useRef({ vault, generation: 0 });
  if (session.current.vault !== vault)
    session.current = { vault, generation: session.current.generation + 1 };
  const generation = session.current.generation;
  useEffect(() => {
    live.current = true;
    setReview(null);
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
    if (tab(id, path))
      setReview({
        vaultId: id,
        path,
        id: conflict.id,
        exchange: result,
        versions,
      });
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
  const synchronize = async () => {
    if (exchanging.current) return false;
    exchanging.current = true;
    setSyncBusy(true);
    setError("");
    try {
      const state = getCurrent();
      const snapshot = state.workspace.tabs.find(
        (tab) => tab.path === state.workspace.active,
      );
      if (!state.vault || !snapshot || !/\.(md|markdown)$/i.test(snapshot.path))
        return false;
      const snapshots = state.workspace.tabs;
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
  const resolve = (choice: "local" | "server") =>
    task(async () => {
      if (!review) return;
      const snapshot = tab(review.vaultId, review.path);
      if (!snapshot) return;
      const result = await syncApi.resolveNote({
        vaultId: review.vaultId,
        path: review.path,
        id: review.id,
        choice,
        content: snapshot.content,
        revision: review.exchange.note.revision,
      });
      if (!tab(review.vaultId, review.path)) return;
      if (choice === "local") {
        dispatch({
          type: "saved",
          path: review.path,
          content: snapshot.content,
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
    });
  const copy = (version: "base" | "server" | "local" | "draft" | "observed") =>
    task(async () => {
      if (!review || !tab(review.vaultId, review.path)) return;
      const destination = await ask({
        title: t("Сохранить копию версии"),
        description: t(
          "Исходная заметка останется без изменений. Существующий файл не заменяется.",
        ),
        initial: review.path.replace(/\.(md|markdown)$/i, " (version).md"),
        label: t("Сохранить копию"),
      });
      if (!destination || !tab(review.vaultId, review.path)) return;
      await syncApi.exportVersion({
        vaultId: review.vaultId,
        id: review.id,
        version,
        destination,
      });
      if (tab(review.vaultId, review.path)) {
        setRefresh();
        setNotice(t("Копия версии сохранена."));
      }
    });
  return {
    syncBusy,
    synchronize,
    syncReview: review,
    resolveSync: resolve,
    copySync: copy,
    closeSync: () => setReview(null),
  };
}
