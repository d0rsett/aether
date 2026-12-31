import { InspectorSection } from "./SidebarItems";
import { t, useLocale } from "../i18n";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ChevronRight,
  Hash,
  Link2,
  Plus,
} from "lucide-react";
import type { Inspection } from "../services/api";
import type { MouseEvent } from "react";
import { groupRelations } from "../services/relations";
export function NoteRelations({
  data,
  onOpen,
  onWiki,
  onContext,
}: {
  data: Inspection | null;
  onOpen: (path: string) => void;
  onWiki: (target: string) => void;
  onContext?: (event: MouseEvent<HTMLElement>, path: string) => void;
}) {
  useLocale();
  if (!data)
    return <p className="relations-hint">{t("Подготовка сведений\u2026")}</p>;
  const { incoming, outgoing } = groupRelations(data);
  return (
    <div
      className="note-relations"
      data-tooltip={t("Связи по сохранённой версии заметки")}
    >
      {data.metadata.warning && (
        <p className="tree-error">{data.metadata.warning}</p>
      )}
      {!!data.metadata.tags.length && (
        <div className="note-tags">
          {data.metadata.tags.map((tag) => (
            <span key={tag}>
              <Hash size={10} />
              {tag}
            </span>
          ))}
        </div>
      )}
      <InspectorSection
        id="incoming"
        className=""
        heading={
          <>
            <ChevronRight
              className="relations-chevron"
              size={12}
              aria-hidden="true"
            />
            <ArrowDownLeft size={13} />
            <span>{t("Обратные ссылки")}</span>
            <small>{incoming.length}</small>
          </>
        }
      >
        {incoming.length ? (
          incoming.map((link) => (
            <button
              className="relation-link"
              key={link.path}
              data-tooltip={`${link.path}:${link.line}`}
              onClick={() => onOpen(link.path)}
              onContextMenu={(event) => onContext?.(event, link.path)}
            >
              <Link2 size={12} />
              <span>
                {link.title}
                <small>
                  {link.path}
                  {t(" · строка ")}
                  {link.line}
                </small>
              </span>
              {link.mentions > 1 && (
                <span
                  className="relation-repeat-count"
                  aria-label={t`Упоминаний: ${link.mentions}`}
                  data-tooltip={t`Упоминаний: ${link.mentions}`}
                >
                  ×{link.mentions}
                </span>
              )}
            </button>
          ))
        ) : (
          <p className="relations-hint">{t("Пока нет обратных ссылок")}</p>
        )}
      </InspectorSection>
      <InspectorSection
        id="outgoing"
        className=""
        heading={
          <>
            <ChevronRight
              className="relations-chevron"
              size={12}
              aria-hidden="true"
            />
            <ArrowUpRight size={13} />
            <span>{t("Исходящие ссылки")}</span>
            <small>{outgoing.length}</small>
          </>
        }
      >
        {outgoing.length ? (
          outgoing.map((link, index) => (
            <div key={`${link.target}:${index}`}>
              <button
                className={`relation-link ${link.resolution.status === "missing" ? "missing-link" : ""}`}
                data-tooltip={[
                  link.resolution.status === "missing"
                    ? t("Создать связанную заметку")
                    : link.resolution.path || link.target,
                  ...link.aliases,
                ].join("\n")}
                onContextMenu={(event) => {
                  if (link.resolution.path)
                    onContext?.(event, link.resolution.path);
                }}
                onClick={() =>
                  onWiki(link.target + (link.anchor ? `#${link.anchor}` : ""))
                }
              >
                {link.resolution.status === "missing" ? (
                  <Plus size={12} />
                ) : (
                  <Link2 size={12} />
                )}
                <span>
                  {link.alias ?? link.target}
                  {link.anchor && <small>#{link.anchor}</small>}
                  {link.resolution.status === "ambiguous" && (
                    <small>{t("Уточните путь")}</small>
                  )}
                </span>
                {link.mentions > 1 && (
                  <span
                    className="relation-repeat-count"
                    aria-label={t`Упоминаний: ${link.mentions}`}
                    data-tooltip={t`Упоминаний: ${link.mentions}`}
                  >
                    ×{link.mentions}
                  </span>
                )}
              </button>
              {link.resolution.candidates.map((path) => (
                <button
                  className="relation-candidate"
                  key={path}
                  onContextMenu={(event) => onContext?.(event, path)}
                  onClick={() =>
                    onWiki(path + (link.anchor ? `#${link.anchor}` : ""))
                  }
                >
                  {path}
                </button>
              ))}
            </div>
          ))
        ) : (
          <p className="relations-hint">{t("Добавьте [[Название заметки]]")}</p>
        )}
      </InspectorSection>
    </div>
  );
}
