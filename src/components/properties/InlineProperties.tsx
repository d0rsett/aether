import { PropertyRow } from "./PropertyRow";
import { PropertyTypePicker as TypePicker } from "./PropertyTypePicker";
import {
  readDraft,
  writeDraft,
  subscribeToDrafts,
  emptyPropertyDraft,
  type NewPropertyDraft,
} from "./drafts";
import type { PropertyApply } from "./types";
export type { PropertyApply } from "./types";
import { t, useLocale } from "../../i18n";
import {
  useSyncExternalStore,
  useEffect,
  useMemo,
  useRef,
  useId,
  useState,
} from "react";
import { Check, X, ChevronRight, Plus } from "lucide-react";
import { api } from "../../services/api";
import { propertyCatalog } from "../../services/propertyCatalog";
import {
  configuredPropertyType,
  configuredTypeName,
  propertyValue,
  readProperties,
  type PropertyType,
  type PropertyTypes,
} from "../../editor/properties";
export function InlineProperties({
  content,
  vaultId,
  path,
  onApply,
  onSource,
  onHistory,
}: {
  content: string;
  vaultId: string;
  path: string;
  onApply: PropertyApply;
  onSource: () => void;
  onHistory?: (redo: boolean) => void;
}) {
  useLocale();
  const [settings, setSettings] = useState<{
    vaultId: string;
    types: PropertyTypes;
    error: string;
  } | null>(null);
  const formKey = JSON.stringify([vaultId, path]);
  const draft = useSyncExternalStore(subscribeToDrafts, () =>
    readDraft(formKey),
  );
  const adding = !!draft;
  const {
    name,
    type,
    value: newValue,
    checked: newChecked,
  } = draft ?? emptyPropertyDraft();
  const focusName = useRef(false);
  const updateForm = (patch: Partial<NewPropertyDraft>) => {
    if (draft) writeDraft(formKey, { ...draft, ...patch });
  };
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const startAdding = () => {
    setFilter("");
    focusName.current = true;
    writeDraft(formKey, emptyPropertyDraft());
  };
  const [error, setError] = useState("");
  useEffect(() => {
    if (!adding) setError("");
  }, [adding]);
  const suggestionId = useId();
  const [catalog, setCatalog] = useState<Record<string, string[]>>({});
  const [catalogError, setCatalogError] = useState("");
  useEffect(() => {
    let active = true;
    setCatalogError("");
    void propertyCatalog(vaultId)
      .then((value) => {
        if (active) setCatalog(value);
      })
      .catch(() => {
        if (active) {
          setCatalog({});
          setCatalogError(
            t(
              "Не удалось загрузить подсказки свойств. Значения можно ввести вручную.",
            ),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [vaultId]);
  useEffect(() => {
    let active = true;
    setSettings(null);
    void api
      .propertyTypes(vaultId)
      .then((types) => {
        if (active) setSettings({ vaultId, types, error: "" });
      })
      .catch(() => {
        if (active)
          setSettings({
            vaultId,
            types: {},
            error: t("Не удалось прочитать типы свойств Obsidian."),
          });
      });
    return () => {
      active = false;
    };
  }, [vaultId]);
  const identity = useRef(formKey);
  identity.current = formKey;
  const pendingType = useRef(false);
  useEffect(
    () => () => {
      identity.current = "";
    },
    [],
  );
  useEffect(() => {
    const reload = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          vaultId: string;
          types: PropertyTypes;
        }>
      ).detail;
      if (detail.vaultId === vaultId) setSettings({ ...detail, error: "" });
    };
    window.addEventListener("aether:property-types", reload);
    return () => window.removeEventListener("aether:property-types", reload);
  }, [vaultId]);
  const saveType = async (key: string, type: PropertyType) => {
    if (!settings || settings.error)
      throw new Error(t("Типы свойств ещё не загружены."));
    if (pendingType.current)
      throw new Error(t("Дождитесь сохранения типа свойства."));
    pendingType.current = true;
    try {
      const types = await api.setPropertyType(
        vaultId,
        key,
        type === "list" ? "multitext" : type,
        settings.types,
      );
      window.dispatchEvent(
        new CustomEvent("aether:property-types", {
          detail: { vaultId, types },
        }),
      );
      if (identity.current !== formKey)
        throw new Error(
          t(
            "Заметка изменилась. Тип сохранён для хранилища; значение заметки не изменено.",
          ),
        );
    } finally {
      pendingType.current = false;
    }
  };
  const ready = settings?.vaultId === vaultId;
  const parsed = useMemo(
    () => readProperties(content, ready ? settings.types : {}),
    [content, settings, ready],
  );
  const configuredName = ready
    ? configuredTypeName(settings.types, name.trim())
    : undefined;
  const configured = configuredPropertyType(configuredName);
  const chosen =
    configured ??
    (name.trim() === "tags" || name.trim() === "aliases" ? "list" : type);
  if (
    ready &&
    !settings.error &&
    !parsed.error &&
    !parsed.items.length &&
    !adding &&
    !/^\uFEFF?---\r?\n/.test(content)
  ) {
    return (
      <section
        className="inline-properties inline-properties-empty"
        aria-label={t("Свойства заметки")}
      >
        <button
          type="button"
          className="inline-property-add"
          onClick={startAdding}
        >
          <Plus size={14} />
          {t(" Добавить свойство ")}
        </button>
      </section>
    );
  }
  return (
    <section className="inline-properties" aria-label={t("Свойства заметки")}>
      <details open>
        <summary>
          <ChevronRight className="inline-properties-chevron" size={14} />
          <span>{t("Свойства")}</span>
          <small>{parsed.items.length}</small>
        </summary>
        {!ready ? (
          <p className="inline-property-message">
            {t("Загрузка свойств\u2026")}
          </p>
        ) : settings.error || parsed.error ? (
          <p className="inline-property-error" role="alert">
            {t(settings.error || parsed.error)}
          </p>
        ) : (
          <div
            className="inline-property-grid"
            role="table"
            aria-label={t("Таблица свойств")}
          >
            {(parsed.items.length >= 4 || filter) && (
              <input
                type="search"
                className="property-filter-name"
                placeholder={t("Найти свойство")}
                aria-label={t("Найти свойство")}
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    setFilter("");
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.parentElement
                      ?.querySelector<HTMLElement>(
                        ".inline-property-row:not([hidden]) .inline-property-value :is(input,textarea)",
                      )
                      ?.focus();
                  }
                }}
              />
            )}
            {query &&
              !parsed.items.some((item) =>
                item.key.toLowerCase().includes(query),
              ) && (
                <p className="inline-property-message">
                  {t("Свойства не найдены")}
                </p>
              )}
            {parsed.items.map((item) => (
              <PropertyRow
                hidden={!item.key.toLowerCase().includes(query)}
                key={item.key}
                item={item}
                suggestions={catalog[item.key] ?? []}
                names={parsed.items.map((item) => item.key)}
                onRenameType={async (name, type) => {
                  const assigned = configuredTypeName(settings.types, name);
                  if (assigned && configuredPropertyType(assigned) !== type)
                    throw new Error(
                      t(
                        "У этого имени уже задан другой тип в хранилище. Сначала измените тип свойства.",
                      ),
                    );
                  if (!assigned) await saveType(name, type);
                }}
                assignedType={configuredPropertyType(
                  configuredTypeName(settings.types, item.key),
                )}
                typeLocked={
                  item.key === "tags" ||
                  item.key === "aliases" ||
                  item.key === "cssclasses"
                }
                onType={saveType}
                draftKey={JSON.stringify([vaultId, path, item.key])}
                expected={parsed.expected}
                onApply={onApply}
                onSource={onSource}
                onHistory={onHistory}
              />
            ))}
          </div>
        )}
        {error && (
          <p className="inline-property-error" role="alert">
            {t(error)}
          </p>
        )}
        {ready &&
          !settings.error &&
          !parsed.error &&
          (adding ? (
            <form
              className="inline-property-new"
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  writeDraft(formKey);
                  setError("");
                }
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  event.currentTarget.requestSubmit();
                }
              }}
              onSubmit={async (event) => {
                event.preventDefault();
                try {
                  if (parsed.items.some((item) => item.key === name.trim()))
                    throw new Error(
                      t("Свойство с таким именем уже существует."),
                    );
                  if (configuredName && !configured)
                    throw new Error(
                      t(
                        "Неизвестный тип свойства Obsidian. Добавьте его в исходнике.",
                      ),
                    );
                  const value = propertyValue(
                    name.trim(),
                    chosen,
                    newValue,
                    newChecked,
                  );
                  if (
                    !configured &&
                    !["tags", "aliases", "cssclasses"].includes(name.trim())
                  )
                    await saveType(name.trim(), chosen);
                  onApply(
                    { key: name.trim(), value, create: true },
                    parsed.expected,
                    (message) => {
                      if (message) setError(message);
                      else {
                        setError("");
                        if (readDraft(formKey) === draft) writeDraft(formKey);
                      }
                    },
                  );
                } catch (reason) {
                  setError(
                    reason instanceof Error
                      ? reason.message
                      : t("Не удалось добавить свойство."),
                  );
                }
              }}
            >
              <div className="inline-property-row inline-property-new-row">
                <div className="inline-property-name inline-property-new-name">
                  <TypePicker
                    type={chosen}
                    label={t("Тип нового свойства")}
                    locked={
                      !!configuredName ||
                      name.trim() === "tags" ||
                      name.trim() === "aliases"
                    }
                    onSelect={(next) => updateForm({ type: next })}
                  />
                  <input
                    ref={(input) => {
                      if (input && focusName.current) {
                        focusName.current = false;
                        input.focus();
                      }
                    }}
                    aria-label={t("Имя нового свойства")}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault();
                        if (event.currentTarget.reportValidity())
                          event.currentTarget.form
                            ?.querySelector<HTMLElement>(
                              ".inline-property-value input,.inline-property-value textarea",
                            )
                            ?.focus();
                      }
                    }}
                    list={suggestionId}
                    value={name}
                    onChange={(event) =>
                      updateForm({ name: event.target.value })
                    }
                    placeholder={t("Имя свойства")}
                    required
                    maxLength={256}
                  />
                </div>
                <div className="inline-property-value">
                  {chosen === "checkbox" ? (
                    <input
                      type="checkbox"
                      aria-label={t("Значение нового свойства")}
                      checked={newChecked}
                      onChange={(event) =>
                        updateForm({ checked: event.target.checked })
                      }
                    />
                  ) : chosen === "list" ? (
                    <textarea
                      aria-label={t("Значение нового свойства")}
                      placeholder={t("Каждое значение с новой строки")}
                      value={newValue}
                      onChange={(event) =>
                        updateForm({ value: event.target.value })
                      }
                    />
                  ) : (
                    <input
                      aria-label={t("Значение нового свойства")}
                      placeholder={t("Значение")}
                      list={`${suggestionId}-value`}
                      type={chosen === "date" ? "date" : "text"}
                      value={newValue}
                      onChange={(event) =>
                        updateForm({ value: event.target.value })
                      }
                    />
                  )}
                </div>
                <div className="inline-property-new-actions">
                  <button
                    type="submit"
                    aria-label={t("Добавить")}
                    title={t("Добавить свойство")}
                  >
                    <Check size={15} />
                  </button>
                  <button
                    type="button"
                    aria-label={t("Отмена")}
                    title={t("Отменить добавление")}
                    onClick={() => {
                      writeDraft(formKey);
                      setError("");
                    }}
                  >
                    <X size={15} />
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <button
              type="button"
              className="inline-property-add"
              onClick={startAdding}
            >
              <Plus size={14} />
              {t(" Добавить свойство ")}
            </button>
          ))}
        <button
          type="button"
          className="inline-property-source"
          onClick={onSource}
        >
          {t(" Открыть свойства в исходнике ")}
        </button>
        {catalogError && (
          <p className="inline-property-message">{catalogError}</p>
        )}
      </details>
      <datalist id={suggestionId}>
        {[
          ...new Set([
            ...Object.keys(catalog),
            ...Object.keys(settings?.types ?? {}),
          ]),
        ]
          .filter((key) => !parsed.items.some((item) => item.key === key))
          .map((key) => (
            <option key={key} value={key} />
          ))}
      </datalist>
      <datalist id={`${suggestionId}-value`}>
        {(catalog[name.trim()] ?? []).map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
    </section>
  );
}
