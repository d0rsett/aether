import { flushHistory } from "../workspace/noteHistory";
import { useCallback, useEffect, type RefObject } from "react";
import { t } from "../i18n";
import { desktop, errorMessage, type VaultInfo } from "../services/api";
import { dirty, type Workspace } from "../workspace/model";
import { writeWorkspace } from "../workspace/storage";
import { readRecent, recentKey } from "../workspace/preferences";
import type { Ask, WorkspaceSnapshot } from "./workspaceTypes";

interface PersistenceOptions {
  snapshot: RefObject<WorkspaceSnapshot>;
  running: RefObject<boolean>;
  workspace: Workspace;
  vault: VaultInfo | null;
  busy: boolean;
  ask: Ask;
  setError: (message: string) => void;
}

export function useWorkspacePersistence({
  snapshot,
  running,
  workspace,
  vault,
  busy,
  ask,
  setError,
}: PersistenceOptions) {
  const persist = useCallback(() => {
    const current = snapshot.current;
    if (current.vault) {
      try {
        writeWorkspace(current.vault.id, current.workspace);
      } catch {
        setError(
          t(
            "Не удалось сохранить резервный черновик: локальное хранилище заполнено или недоступно. Сохраните заметку на диск (Ctrl+S).",
          ),
        );
        return false;
      }
    }
    return true;
  }, [snapshot, setError]);
  useEffect(() => {
    if (!vault || busy || !workspace.active) return;
    try {
      const path = workspace.active;
      localStorage.setItem(
        recentKey(vault.id),
        JSON.stringify(
          [path, ...readRecent(vault.id).filter((item) => item !== path)].slice(
            0,
            20,
          ),
        ),
      );
    } catch {
      // Recent files are supplementary to the recoverable workspace session.
    }
  }, [vault, busy, workspace.active]);
  useEffect(() => {
    if (busy) return;
    const timer = window.setTimeout(persist, 700);
    return () => window.clearTimeout(timer);
  }, [workspace, vault, busy, persist]);
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      globalThis.dispatchEvent(new Event("aether-flush-view"));
      persist();
      if (snapshot.current.workspace.tabs.some(dirty)) {
        event.preventDefault();
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [persist, snapshot]);
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const window = getCurrentWindow();
        const cleanup = await window.onCloseRequested((event) => {
          event.preventDefault();
          if (running.current) return;
          void (async () => {
            if (
              snapshot.current.workspace.tabs.some(dirty) &&
              (await ask({
                title: t("Закрыть приложение?"),
                description: t(
                  "Есть несохранённые изменения. Черновики будут сохранены для восстановления, исходные файлы останутся без изменений.",
                ),
                label: t("Закрыть"),
              })) === null
            )
              return;
            globalThis.dispatchEvent(new Event("aether-flush-view"));
            if (!persist()) return;
            await flushHistory();
            await window.destroy();
          })().catch((e) => setError(errorMessage(e)));
        });
        if (disposed) cleanup();
        else unlisten = cleanup;
      })
      .catch((e) => setError(errorMessage(e)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [ask, persist, snapshot, running, setError]);
  return persist;
}
