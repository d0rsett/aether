import { Search, RotateCcw, ChevronRight, Settings2, X } from "lucide-react";
import { t, useLocale } from "../i18n";
import type { Dispatch, SetStateAction } from "react";
import type { Forces } from "./model";
interface Props {
  query: string;
  setQuery: (value: string) => void;
  local: boolean;
  setLocal: (value: boolean) => void;
  depth: number;
  setDepth: (value: number) => void;
  orphans: boolean;
  setOrphans: (value: boolean) => void;
  labels: boolean;
  setLabels: (value: boolean) => void;
  size: number;
  setSize: (value: number) => void;
  thickness: number;
  setThickness: (value: number) => void;
  forces: Forces;
  setForces: Dispatch<SetStateAction<Forces>>;
  root: string | null;
  setRoot: (value: string | null) => void;
  active?: string;
  resetSettings: () => void;
  setSettings: (value: boolean) => void;
}
export function GraphControls({
  query,
  setQuery,
  local,
  setLocal,
  depth,
  setDepth,
  orphans,
  setOrphans,
  labels,
  setLabels,
  size,
  setSize,
  thickness,
  setThickness,
  forces,
  setForces,
  root,
  setRoot,
  active,
  resetSettings,
  setSettings,
}: Props) {
  useLocale();
  return (
    <aside className="graph-settings" aria-label={t("Настройки графа")}>
      <div className="graph-settings-heading">
        <Settings2 size={15} />
        <span>{t("Настройки графа")}</span>
        <button
          className="icon-button"
          aria-label={t("Сбросить настройки и раскладку")}
          data-tooltip={t("Сбросить настройки и раскладку")}
          onClick={resetSettings}
        >
          <RotateCcw size={15} />
        </button>
        <button
          className="icon-button"
          aria-label={t("Скрыть настройки графа")}
          data-tooltip={t("Скрыть настройки графа")}
          onClick={() => {
            setSettings(false);
            document
              .querySelector<HTMLButtonElement>(".graph-header-actions button")
              ?.focus();
          }}
        >
          <X size={15} />
        </button>
      </div>
      <details open>
        <summary>
          <ChevronRight size={14} />
          {t("Фильтры")}
        </summary>
        <div className="note-search-field graph-search-field">
          <Search size={15} />
          <input
            aria-label={t("Поиск заметок")}
            placeholder={t("Поиск заметок")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              className="icon-button"
              aria-label={t("Очистить поиск")}
              onClick={() => setQuery("")}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <label>
          {t("Локальный граф")}
          <input
            type="checkbox"
            checked={local}
            disabled={!active && !root}
            onChange={(e) => {
              setLocal(e.target.checked);
              if (e.target.checked && !root) setRoot(active ?? null);
            }}
          />
        </label>
        {local && (
          <p className="graph-local-root" title={root ?? active}>
            {root ?? active}
          </p>
        )}
        {local && (
          <label>
            {t("Глубина")}
            <input
              aria-label={t("Глубина")}
              type="range"
              min={1}
              max={5}
              value={depth}
              onChange={(e) => setDepth(Number(e.target.value))}
            />
            <output>{depth}</output>
          </label>
        )}
        <label>
          {t("Заметки без связей")}
          <input
            type="checkbox"
            checked={orphans}
            onChange={(e) => setOrphans(e.target.checked)}
          />
        </label>
      </details>
      <details open>
        <summary>
          <ChevronRight size={14} />
          {t("Отображение")}
        </summary>
        <label>
          {t("Названия заметок")}
          <input
            type="checkbox"
            checked={labels}
            onChange={(e) => setLabels(e.target.checked)}
          />
        </label>
        {[
          { label: "Размер узлов", value: size, set: setSize },
          {
            label: "Толщина связей",
            value: thickness,
            set: setThickness,
          },
        ].map((item) => (
          <label key={item.label}>
            {t(item.label)}
            <input
              aria-label={t(item.label)}
              type="range"
              min={0.5}
              max={3}
              step={0.1}
              value={item.value}
              onChange={(e) => item.set(Number(e.target.value))}
            />
            <output>{item.value.toFixed(1)}</output>
          </label>
        ))}
      </details>
      <details>
        <summary>
          <ChevronRight size={14} />
          {t("Силы")}
        </summary>
        {(
          [
            {
              key: "center",
              label: "Сила центра",
              min: 0,
              max: 2,
              step: 0.05,
            },
            {
              key: "repel",
              label: "Отталкивание",
              min: 0,
              max: 3,
              step: 0.05,
            },
            {
              key: "strength",
              label: "Притяжение связей",
              min: 0,
              max: 2,
              step: 0.05,
            },
            {
              key: "distance",
              label: "Длина связей",
              min: 30,
              max: 250,
              step: 5,
            },
          ] as const
        ).map((item) => (
          <label key={item.key}>
            {t(item.label)}
            <input
              aria-label={t(item.label)}
              type="range"
              min={item.min}
              max={item.max}
              step={item.step}
              value={forces[item.key]}
              onChange={(e) =>
                setForces((f) => ({
                  ...f,
                  [item.key]: Number(e.target.value),
                }))
              }
            />
            <output>
              {item.key === "distance"
                ? forces[item.key]
                : forces[item.key].toFixed(2)}
            </output>
          </label>
        ))}
      </details>
    </aside>
  );
}
