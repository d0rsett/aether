import { useEffect, useState } from "react";
import { t, useLocale } from "../../i18n";
import type { SearchPage } from "../../services/contracts";
import type { BrowserRelations } from "../../services/browser/knowledge";
import type {
  BrowserDocument,
  BrowserState,
  BrowserWorkspace,
} from "./workspace";
import { browserMessage } from "./workspace";

export function KnowledgePanel({
  model,
  state,
  active,
}: {
  model: BrowserWorkspace;
  state: BrowserState;
  active?: BrowserDocument;
}) {
  useLocale();
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<SearchPage | null>(null);
  const [links, setLinks] = useState<BrowserRelations | null>(null);
  const [searchError, setSearchError] = useState("");
  const [linksError, setLinksError] = useState("");
  const vault = state.vault;
  useEffect(() => {
    let cancelled = false;
    setResult(null);
    setSearchError("");
    if (!vault || !query.trim()) return;
    const timer = setTimeout(() => {
      void model.client
        .search(vault.id, {
          text: query,
          path: "",
          tag: "",
          property: "",
          value: "",
          offset,
        })
        .then((page) => {
          if (!cancelled) setResult(page);
        })
        .catch((error: unknown) => {
          if (!cancelled) setSearchError(browserMessage(error));
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [model, vault?.id, state.files, query, offset]);
  useEffect(() => {
    let cancelled = false;
    setLinks(null);
    setLinksError("");
    if (!vault || !active) return;
    void model.client
      .relations(vault.id, active.file.fileId)
      .then((value) => {
        if (!cancelled) setLinks(value);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLinksError(browserMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [model, vault?.id, active?.file.fileId, state.files]);
  function open(path: string) {
    const file = state.files.find((file) => file.path === path);
    if (file) void model.open(file);
    else model.report(t("Заметка или цель ссылки не найдена."));
  }
  return (
    <section className="browser-knowledge" aria-label={t("Поиск и связи")}>
      <label>
        {t("Поиск по хранилищу")}
        <input
          type="search"
          value={query}
          maxLength={8192}
          onChange={(event) => {
            setQuery(event.target.value);
            setOffset(0);
          }}
        />
      </label>
      {searchError && <p role="alert">{t(searchError)}</p>}
      {result && (
        <>
          <nav aria-label={t("Результаты поиска")}>
            {result.hits.map((hit) => (
              <button
                key={hit.path}
                disabled={state.busy}
                onClick={() => open(hit.path)}
              >
                <strong>{hit.title.replace(/[\u0001\u0002]/g, "")}</strong>
                <span>{hit.path}</span>
                <small>{hit.snippet.replace(/[\u0001\u0002]/g, "")}</small>
              </button>
            ))}
          </nav>
          {!result.hits.length && <p>{t("Ничего не найдено.")}</p>}
          {offset > 0 && (
            <button onClick={() => setOffset(Math.max(0, offset - 50))}>
              {t("Назад")}
            </button>
          )}
          {result.hasMore && (
            <button onClick={() => setOffset(offset + 50)}>{t("Далее")}</button>
          )}
        </>
      )}
      {active && (
        <>
          <h3>{t("Обратные ссылки")}</h3>
          <p className="browser-muted">{t("Связи по сохранённым заметкам")}</p>
          {linksError && <p role="alert">{t(linksError)}</p>}
          {links && (
            <nav aria-label={t("Обратные ссылки")}>
              {links.backlinks.map((link) => (
                <button
                  key={link.path}
                  disabled={state.busy}
                  onClick={() => open(link.path)}
                  title={link.path}
                >
                  {link.title} <small>{link.path}</small>
                </button>
              ))}
            </nav>
          )}
          {links && !links.backlinks.length && (
            <p>{t("Обратных ссылок пока нет.")}</p>
          )}
        </>
      )}
    </section>
  );
}
