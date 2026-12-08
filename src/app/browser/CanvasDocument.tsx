import { useEffect, useMemo, useRef, useState } from "react";
import { CanvasBoard } from "../../canvas/CanvasBoard";
import { MarkdownEditor } from "../../editor/MarkdownEditor";
import type { SharedEditors } from "../../editor/sharedViews";
import { Modal } from "../../components/Modal";
import { NotePreviews } from "../../services/notePreviews";
import type { FileEntry } from "../../services/contracts";
import type {
  BrowserDocument,
  BrowserState,
  BrowserWorkspace,
} from "./workspace";
import { browserMessage } from "./workspace";
import { browserPreviews } from "./previewServices";
import { t } from "../../i18n";
import { attachmentBase64 } from "../../services/attachmentUploads";

export function browserEditorKey(state: BrowserState, doc: BrowserDocument) {
  return JSON.stringify([
    state.identity?.ownerId,
    state.vault?.id,
    doc.file.fileId,
  ]);
}

export function BrowserCanvasDocument({
  model,
  state,
  doc,
  theme,
  sharedEditors,
}: {
  model: BrowserWorkspace;
  state: BrowserState;
  doc: BrowserDocument;
  theme: string;
  sharedEditors: SharedEditors;
}) {
  const vault = state.vault;
  const [previews] = useState(() => new NotePreviews());
  const [refresh, setRefresh] = useState(0);
  useEffect(() => setRefresh((value) => value + 1), [state.files]);
  useEffect(() => {
    previews.updateBuffers(
      vault?.id,
      state.documents
        .filter((doc) => /\.(md|markdown)$/i.test(doc.file.path))
        .map((doc) => ({ path: doc.file.path, content: doc.text })),
      refresh,
    );
  }, [previews, vault?.id, state.documents, refresh]);
  const services = useMemo(
    () => (vault ? browserPreviews(model, vault.id) : null),
    [model, vault?.id],
  );
  const attachments = useMemo(
    () => services?.attachmentsFor(doc.file.path),
    [services, doc.file.path, state.files],
  );
  const [url, setUrl] = useState<string | null>(null);
  const answer = useRef<((value: string | null) => void) | null>(null);
  useEffect(
    () => () => {
      answer.current?.(null);
      answer.current = null;
    },
    [],
  );
  function answerUrl(value: string | null) {
    const resolve = answer.current;
    answer.current = null;
    setUrl(null);
    resolve?.(value);
  }
  function open(path: string, anchor?: string) {
    const file = state.files.find((file) => file.path === path);
    if (!file) return model.report(t("Заметка или цель ссылки не найдена."));
    if (anchor && /\.(md|markdown)$/i.test(path))
      void model.navigate(file.fileId, path + anchor);
    else void model.open(file);
  }
  if (!vault || !services) return null;
  return (
    <>
      <CanvasBoard
        content={doc.text}
        onChange={(content) => model.change(doc.file.fileId, content)}
        saving={state.busy}
        onSave={() => void model.save(doc.file.fileId)}
        refresh={refresh}
        files={{
          context: {
            ...services,
            vaultId: vault.id,
            path: doc.file.path,
            theme,
            previews,
            textOnly: true,
            attachments,
            onWiki: (target) => open(target),
            onNavigate: (source, target) => {
              const file = state.files.find((file) => file.path === source);
              if (file) void model.navigate(file.fileId, target);
            },
            onError: (message) => model.report(message),
          },
          listEntries: async (_vault, directory) => {
            const prefix = directory ? `${directory}/` : "";
            const entries = new Map<string, FileEntry>();
            for (const file of state.files) {
              if (!file.path.startsWith(prefix)) continue;
              const rest = file.path.slice(prefix.length),
                name = rest.split("/")[0];
              if (!name) continue;
              entries.set(name, {
                path: prefix + name,
                name,
                isDirectory: rest.includes("/"),
              });
            }
            return [...entries.values()].sort(
              (a, b) =>
                Number(b.isDirectory) - Number(a.isDirectory) ||
                a.name.localeCompare(b.name),
            );
          },
          openExternal: services.openExternal,
          requestUrl: (initial) =>
            new Promise((resolve) => {
              answer.current?.(null);
              answer.current = resolve;
              setUrl(initial ?? "https://");
            }),
          open,
          importFiles: async (files) => {
            if (
              files.length > 20 ||
              files.some((file) => file.size > 25 * 1024 * 1024) ||
              files.reduce((total, file) => total + file.size, 0) >
                50 * 1024 * 1024
            )
              throw new Error(
                t("Превышен допустимый размер заметки или предпросмотра."),
              );
            const uploads = await Promise.all(
              files.map(async (file) => ({
                name: file.name,
                data: await attachmentBase64(file),
              })),
            );
            const result = await model.importAttachments(
              doc.file.fileId,
              uploads,
              false,
            );
            await model.refresh();
            return result.map((file) => file.path);
          },
          edit: (path) => model.editEmbedded(path),
          saveNote: (path) => {
            const file = state.files.find((file) => file.path === path);
            if (file) void model.save(file.fileId);
          },
          editor: (path) => {
            const note = state.documents.find(
              (document) => document.file.path === path,
            );
            if (!note) return null;
            return (
              <div
                className="canvas-note-editor"
                data-canvas-note-editor={path}
              >
                {note.serverChanged && (
                  <p role="status">
                    {t(
                      "На сервере заметка изменилась или удалена. Ваш текст сохранён в редакторе. Сравните с сервером.",
                    )}
                  </p>
                )}
                <MarkdownEditor
                  documentKey={browserEditorKey(state, note)}
                  sharedEditors={sharedEditors}
                  content={note.text}
                  theme={theme}
                  visible={state.active === doc.file.fileId}
                  onChange={(text) => model.change(note.file.fileId, text)}
                  onSave={() => void model.save(note.file.fileId)}
                  onWikiLink={(target) =>
                    void model.navigate(note.file.fileId, target)
                  }
                  onError={(error) => model.report(error)}
                  attachmentImporter={(
                    _vault,
                    _path,
                    uploads,
                    rootImages,
                    preferences,
                  ) =>
                    model
                      .importAttachments(
                        note.file.fileId,
                        uploads,
                        rootImages ?? false,
                        preferences,
                      )
                      .catch((error: unknown) => {
                        throw new Error(browserMessage(error));
                      })
                  }
                />
              </div>
            );
          },
        }}
      />
      {url !== null && (
        <Modal title="Адрес веб-страницы" onClose={() => answerUrl(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              answerUrl(url);
            }}
          >
            <label>
              {t("Адрес веб-страницы")}
              <input
                autoFocus
                type="url"
                required
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            <button type="submit">{t("Сохранить")}</button>
          </form>
        </Modal>
      )}
    </>
  );
}
