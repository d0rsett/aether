import { t, useLocale } from "../../i18n";
import { useId, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";

export function PropertyList({
  name,
  value,
  suggestions,
  onChange,
  onHistory,
  onFocus,
  onBlur,
}: {
  name: string;
  value: string;
  suggestions: string[];
  onChange: (value: string) => void;
  onHistory: (
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => void;
  onFocus: () => void;
  onBlur: () => void;
}) {
  useLocale();
  const items = value ? value.split("\n") : [];
  const [entry, setEntry] = useState("");
  const id = useId();
  const add = () => {
    if (entry.trim()) {
      onChange([...items, entry.trim()].join("\n"));
      setEntry("");
    }
  };
  return (
    <div
      className="property-list"
      onFocus={onFocus}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onBlur();
      }}
    >
      {items.map((item, index) => (
        <span className="property-chip" key={index}>
          <span className="property-chip-field">
            <span className="property-chip-measure" aria-hidden="true">
              {item || " "}
            </span>
            <input
              aria-label={t`Элемент ${index + 1} свойства ${name}`}
              title={item}
              value={item}
              onChange={(event) =>
                onChange(
                  items
                    .map((value, at) =>
                      at === index ? event.target.value : value,
                    )
                    .join("\n"),
                )
              }
              onKeyDown={onHistory}
            />
          </span>
          <button
            type="button"
            aria-label={t`Удалить элемент ${index + 1} свойства ${name}`}
            onClick={() =>
              onChange(items.filter((_, at) => at !== index).join("\n"))
            }
          >
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        aria-label={t`Значение ${name}`}
        placeholder={t("Добавить значение\u2026")}
        list={id}
        value={entry}
        onChange={(event) => setEntry(event.target.value)}
        onBlur={add}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            add();
          } else onHistory(event);
        }}
        onPaste={(event) => {
          const text = event.clipboardData.getData("text/plain");
          if (/[\r\n]/.test(text)) {
            event.preventDefault();
            onChange(
              [...items, ...text.split(/\r?\n/).filter(Boolean)].join("\n"),
            );
            setEntry("");
          }
        }}
      />
      <datalist id={id}>
        {suggestions
          .filter((item) => !items.includes(item))
          .map((item) => (
            <option key={item} value={item} />
          ))}
      </datalist>
    </div>
  );
}
