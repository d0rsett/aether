import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../../i18n";
import { Nodes } from "../../reading/renderNode";
import type { RenderDocument } from "../../services/contracts";
import { NotePreviews } from "../../services/notePreviews";
import { browserPreviews } from "./previewServices";
import {
  BrowserWorkspace,
  browserMessage,
  type BrowserDocument,
} from "./workspace";

export function BrowserPreview({
  model,
  doc,
  theme,
}: {
  model: BrowserWorkspace;
  doc: BrowserDocument;
  theme: string;
}) {
  const [document, setDocument] = useState<RenderDocument | null>(null),
    [error, setError] = useState("");
  const vault = model.getSnapshot().vault;
  const files = model.getSnapshot().files;
  const documents = model.getSnapshot().documents;
  const [previews] = useState(() => new NotePreviews());
  const disk = useRef({ files, revision: 0 });
  useEffect(() => {
    if (disk.current.files !== files)
      disk.current = { files, revision: disk.current.revision + 1 };
    previews.updateBuffers(
      vault?.id,
      documents.map((document) => ({
        path: document.file.path,
        content: document.text,
      })),
      disk.current.revision,
    );
  }, [previews, vault?.id, documents, files]);
  const previewServices = useMemo(
    () => (vault ? browserPreviews(model, vault.id) : undefined),
    [model, vault?.id],
  );
  const attachments = useMemo(
    () =>
      vault
        ? {
            image: (target: string, wiki: boolean) =>
              model.client
                .image(vault.id, doc.file.fileId, target, wiki)
                .catch((error: unknown) => {
                  throw new Error(browserMessage(error));
                }),
            media: (target: string, wiki: boolean) =>
              model.client
                .media(vault.id, doc.file.fileId, target, wiki)
                .catch((error: unknown) => {
                  throw new Error(browserMessage(error));
                }),
          }
        : undefined,
    [model, vault?.id, doc.file.fileId, files],
  );
  useEffect(() => {
    let active = true;
    setDocument(null);
    setError("");
    const timer = setTimeout(() => {
      if (vault)
        void model.client
          .render(vault.id, doc.file.fileId, doc.text)
          .then((value) => {
            if (active) setDocument(value);
          })
          .catch((error) => {
            if (active) setError(browserMessage(error));
          });
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [model, vault?.id, doc.file.fileId, doc.text]);
  return (
    <article
      className="reading-document browser-preview"
      aria-label={t("Предпросмотр заметки")}
    >
      {error ? (
        <p role="alert">{t(error)}</p>
      ) : document ? (
        <>
          <p>{document.warning}</p>
          <Nodes
            nodes={document.nodes}
            context={{
              textOnly: true,
              ...previewServices,
              previews,
              attachments,
              theme,
              vaultId: vault?.id ?? "",
              path: doc.file.path,
              onWiki: (target) => void model.navigate(doc.file.fileId, target),
              onLink: (target, wiki) =>
                void model.navigate(doc.file.fileId, target, wiki),
              onNavigate: (source, target) => {
                const file = model
                  .getSnapshot()
                  .files.find((file) => file.path === source);
                if (file) void model.navigate(file.fileId, target);
              },
              onError: (error) => model.report(error),
            }}
          />
        </>
      ) : (
        <p>{t("Подготовка предпросмотра…")}</p>
      )}
    </article>
  );
}
