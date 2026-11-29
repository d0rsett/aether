import { t, useLocale } from "../i18n";
import { memo, useEffect, useRef, useState } from "react";
import {
  api,
  errorMessage,
  type RenderNode,
  type RenderDocument,
  type AnchorLocation,
} from "../services/api";
import type { NotePreviews } from "../services/notePreviews";
import {
  InlineProperties,
  type PropertyApply,
} from "../components/properties/InlineProperties";
import { Nodes } from "./renderNode";
export { renderNode, safeExternal } from "./renderNode";
export { LocalImage } from "./LocalImage";
export type { RenderContext } from "./types";
export const ReadingView = memo(function ReadingView({
  vaultId,
  path,
  content,
  navigation,
  onWiki,
  onError,
  theme = "dark",
  previews,
  onNavigate,
  onTask,
  onProperty,
  onPropertyHistory,
  onPropertiesSource,
}: {
  vaultId: string;
  path: string;
  content: string;
  navigation?:
    | (AnchorLocation & {
        id: number;
      })
    | null;
  onWiki: (target: string) => void;
  onError: (message: string) => void;
  theme?: string;
  onTask?: (node: RenderNode, snapshot: string) => void;
  onProperty?: PropertyApply;
  onPropertyHistory?: (redo: boolean) => void;
  onPropertiesSource?: () => void;
  previews?: NotePreviews;
  onNavigate?: (source: string, target: string) => void;
}) {
  useLocale();
  const [document, setDocument] = useState<
    | (RenderDocument & {
        snapshot: string;
      })
    | null
  >(null);
  const [error, setError] = useState("");
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let disposed = false;
    setDocument(null);
    setError("");
    const timer = window.setTimeout(() => {
      void api
        .renderMarkdown(vaultId, path, content)
        .then((value) => {
          if (!disposed) setDocument({ ...value, snapshot: content });
        })
        .catch((e) => {
          if (!disposed) setError(errorMessage(e));
        });
    }, 80);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [vaultId, path, content]);
  useEffect(() => {
    if (!document || !navigation) return;
    const elements = Array.from(
      host.current?.querySelectorAll<HTMLElement>("[data-source-line]") ?? [],
    ).filter((element) => !element.closest(".note-transclusion"));
    const target =
      elements.find(
        (el) => Number(el.dataset.sourceLine) === navigation.line,
      ) ??
      elements.find(
        (el) =>
          Number(el.dataset.sourceLine) <= navigation.line &&
          Number(el.dataset.sourceEnd) >= navigation.line,
      );
    target?.scrollIntoView({ block: "center" });
    target?.classList.add("reading-anchor");
    const timer = window.setTimeout(
      () => target?.classList.remove("reading-anchor"),
      1400,
    );
    return () => window.clearTimeout(timer);
  }, [navigation?.id, document]);
  return (
    <div
      className="reading-scroll"
      ref={host}
      role="region"
      aria-label={t("Просмотр заметки")}
      tabIndex={0}
    >
      <article className="reading-document">
        {onProperty && onPropertiesSource && (
          <InlineProperties
            key={`${vaultId}:${path}`}
            content={content}
            vaultId={vaultId}
            path={path}
            onApply={onProperty}
            onHistory={onPropertyHistory}
            onSource={onPropertiesSource}
          />
        )}
        {error ? (
          <p role="alert" className="tree-error">
            {t(error)}
          </p>
        ) : document ? (
          <>
            {document.warning && (
              <p className="tree-error">{document.warning}</p>
            )}
            {document.nodes.length ? (
              <Nodes
                nodes={document.nodes}
                context={{
                  vaultId,
                  path,
                  onWiki,
                  onError,
                  theme,
                  previews,
                  onNavigate,
                  onTask:
                    onTask && document.snapshot === content
                      ? (node) => onTask(node, document.snapshot)
                      : undefined,
                }}
              />
            ) : (
              <p className="reading-empty">
                {t("В этой заметке пока нет текста.")}
              </p>
            )}
          </>
        ) : (
          <p className="reading-empty">{t("Подготовка заметки\u2026")}</p>
        )}
      </article>
    </div>
  );
});
