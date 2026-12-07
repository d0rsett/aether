import { useState } from "react";
import { Modal } from "./Modal";
import type { FolderMergePreview } from "../services/api";
import { t } from "../i18n";
const labels = {
  new: "Новый файл",
  identical: "Одинаковое содержимое",
  different: "Разное содержимое",
  incompatible: "Несовместимые типы",
  potentially_deleted: "Возможно удалён в папке назначения",
};
export function FolderMergeDialog({
  plan,
  busy,
  error,
  close,
  apply,
}: {
  plan: FolderMergePreview;
  busy: boolean;
  error: string;
  close: () => void;
  apply: (choices: { source: string; takeSource: boolean }[]) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  return (
    <Modal
      title="Объединить папки"
      onClose={close}
      className="rename-dialog"
      actions={
        <>
          <button className="button secondary" onClick={close}>
            {t("Отмена")}
          </button>
          <button
            className="button primary"
            disabled={busy || !selected.size}
            onClick={() =>
              apply(
                plan.entries.map((entry) => ({
                  source: entry.source,
                  takeSource: selected.has(entry.source),
                })),
              )
            }
          >
            {t("Применить выбранное")}
          </button>
        </>
      }
    >
      <p>
        {plan.from} → {plan.to}
      </p>
      <p>
        {t(
          "Выберите переносимые файлы и их новые родительские папки. При совпадении пути выбранное содержимое заменяет файл назначения; обе версии сохраняются для восстановления. Неотмеченные записи остаются на месте.",
        )}
      </p>
      {error && <p role="alert">{error}</p>}
      <ul className="sync-conflict-list">
        {plan.entries.map((entry) => (
          <li key={entry.source}>
            <label>
              <input
                type="checkbox"
                disabled={
                  busy ||
                  entry.kind === "incompatible" ||
                  entry.kind === "potentially_deleted"
                }
                checked={selected.has(entry.source)}
                onChange={(event) =>
                  setSelected((previous) => {
                    const next = new Set(previous);
                    if (event.target.checked) next.add(entry.source);
                    else next.delete(entry.source);
                    return next;
                  })
                }
              />
              {entry.source} → {entry.target}
            </label>
            <span>{t(labels[entry.kind])}</span>
            {entry.kind === "potentially_deleted" && (
              <p>
                {t(
                  "Восстановите файл назначения или завершите его удаление обменом с сервером, затем обновите предпросмотр.",
                )}
              </p>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
