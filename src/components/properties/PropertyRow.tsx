import { t, useLocale } from "../../i18n";
import { useEffect, useRef, useId, useState, type KeyboardEvent } from "react";
import { Trash2 } from "lucide-react";
import {
  propertyValue,
  type NoteProperty,
  type PropertyType,
} from "../../editor/properties";
import type { PropertyApply } from "./types";
import { invalidDrafts } from "./drafts";
import { PropertyList } from "./PropertyList";
import { PropertyTypePicker as TypePicker } from "./PropertyTypePicker";
export function PropertyRow({
  hidden,
  item,
  suggestions,
  names,
  onRenameType,
  assignedType,
  typeLocked,
  onType,
  draftKey,
  expected,
  onApply,
  onSource,
  onHistory,
}: {
  hidden?: boolean;
  item: NoteProperty;
  suggestions: string[];
  names: string[];
  onRenameType: (name: string, type: PropertyType) => Promise<void>;
  assignedType?: PropertyType;
  typeLocked: boolean;
  onType: (key: string, type: PropertyType) => Promise<void>;
  draftKey: string;
  expected: string;
  onApply: PropertyApply;
  onSource: () => void;
  onHistory?: (redo: boolean) => void;
}) {
  useLocale();
  const displayType = item.type === "unsupported" ? assignedType : item.type;
  const valuesId = useId();
  const cancelRename = useRef(false);
  const [nameDraft, setNameDraft] = useState(item.key);
  const value = Array.isArray(item.value)
    ? item.value.join("\n")
    : String(item.value);
  const pending = invalidDrafts.get(draftKey);
  const [draft, setDraft] = useState(pending?.text ?? value);
  const lastSent = useRef(value);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState(pending?.error ?? "");
  useEffect(() => {
    if (
      !invalidDrafts.has(draftKey) &&
      (!focused || value !== lastSent.current)
    )
      setDraft(value);
    lastSent.current = value;
  }, [value, focused, draftKey]);
  const update = (text: string, checked = false) => {
    setDraft(text);
    try {
      const next = propertyValue(
        item.key,
        item.type as PropertyType,
        text,
        checked,
      );
      lastSent.current = Array.isArray(next) ? next.join("\n") : String(next);
      onApply(
        { key: item.key, value: next, create: false },
        expected,
        (message) => {
          if (message) invalidDrafts.set(draftKey, { text, error: message });
          else invalidDrafts.delete(draftKey);
          setError(message ?? "");
        },
      );
    } catch (reason) {
      const message = t`${reason instanceof Error ? reason.message : t("Не удалось изменить свойство.")} Значение пока не применено.`;
      invalidDrafts.set(draftKey, { text, error: message });
      setError(message);
    }
  };
  const handleHistory = (
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    if (
      !onHistory ||
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      !["z", "y"].includes(event.key.toLowerCase())
    )
      return;
    event.preventDefault();
    if (invalidDrafts.has(draftKey)) {
      invalidDrafts.delete(draftKey);
      setDraft(value);
      setError("");
      return;
    }
    onHistory(event.key.toLowerCase() === "y" || event.shiftKey);
  };
  return (
    <div className="inline-property-row" role="row" hidden={hidden}>
      <span className="inline-property-name" role="rowheader" title={item.key}>
        {displayType && (
          <TypePicker
            type={displayType}
            label={t`Тип свойства ${item.key}`}
            locked={typeLocked}
            onSelect={async (nextType) => {
              try {
                if (item.type === "unsupported") {
                  await onType(item.key, nextType);
                  return;
                }
                if (
                  nextType === "checkbox" &&
                  !/^(true|false)$/i.test(draft.trim())
                )
                  throw new Error(t("Для флажка укажите true или false."));
                const value = propertyValue(
                  item.key,
                  nextType,
                  draft,
                  draft.trim().toLowerCase() === "true",
                );
                await onType(item.key, nextType);
                onApply(
                  { key: item.key, value, create: false },
                  expected,
                  (message) => setError(message ?? ""),
                );
              } catch (reason) {
                setError(
                  reason instanceof Error
                    ? reason.message
                    : t("Не удалось изменить тип."),
                );
              }
            }}
          />
        )}
        <input
          className="property-key-input"
          aria-label={t`Имя свойства ${item.key}`}
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              cancelRename.current = true;
              event.preventDefault();
              event.stopPropagation();
              setNameDraft(item.key);
              event.currentTarget.blur();
            }
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          onBlur={async () => {
            if (cancelRename.current) {
              cancelRename.current = false;
              return;
            }
            const name = nameDraft.trim();
            if (name === item.key) return;
            if (!name) {
              setNameDraft(item.key);
              return;
            }
            try {
              if (names.includes(name))
                throw new Error(t("Свойство с таким именем уже существует."));
              if (
                ["tags", "aliases", "cssclasses"].includes(name) &&
                item.type !== "list"
              )
                throw new Error(
                  t("Для этого имени требуется список значений."),
                );
              if (
                displayType &&
                !["tags", "aliases", "cssclasses"].includes(name)
              )
                await onRenameType(name, displayType);
              onApply({ key: item.key, rename: name }, expected, (message) => {
                setError(message ?? "");
                if (message) setNameDraft(item.key);
              });
            } catch (reason) {
              setError(
                reason instanceof Error
                  ? reason.message
                  : t("Не удалось переименовать свойство."),
              );
              setNameDraft(item.key);
            }
          }}
        />
      </span>
      <span className="inline-property-value" role="cell">
        {item.type === "unsupported" ? (
          <button
            type="button"
            className="inline-property-unsupported"
            onClick={onSource}
          >
            {String(item.value)}
          </button>
        ) : item.type === "checkbox" ? (
          <input
            type="checkbox"
            aria-label={t`Значение ${item.key}`}
            checked={item.value === true}
            onChange={(event) => update("", event.target.checked)}
          />
        ) : item.type === "list" ? (
          <PropertyList
            name={item.key}
            value={draft}
            suggestions={suggestions}
            onChange={update}
            onHistory={handleHistory}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
          />
        ) : (
          <input
            aria-label={t`Значение ${item.key}`}
            value={draft}
            type={item.type === "date" ? "date" : "text"}
            inputMode={item.type === "number" ? "decimal" : undefined}
            onFocus={() => setFocused(true)}
            onKeyDown={handleHistory}
            onBlur={() => setFocused(false)}
            onChange={(event) => update(event.target.value)}
          />
        )}
        {error && (
          <span className="inline-property-error" role="alert">
            {t(error)}
          </span>
        )}
      </span>
      <datalist id={valuesId}>
        {suggestions.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <button
        type="button"
        className="inline-property-delete"
        aria-label={t`Удалить свойство ${item.key}`}
        title={t("Удалить свойство")}
        onClick={() =>
          onApply({ key: item.key, remove: true }, expected, (message) => {
            if (!message) invalidDrafts.delete(draftKey);
            setError(message ?? "");
          })
        }
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}
