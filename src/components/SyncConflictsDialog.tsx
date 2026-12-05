import { Modal } from "./Modal";
import { t } from "../i18n";
import type { NoteConflict } from "../services/api";

export function SyncConflictsDialog({
  entries,
  busy,
  error,
  close,
  open,
  history = false,
}: {
  entries: NoteConflict[];
  busy: boolean;
  error: string;
  close: () => void;
  open: (entry: NoteConflict) => void;
  history?: boolean;
}) {
  return (
    <Modal
      title={
        history ? "История версий синхронизации" : "Конфликты синхронизации"
      }
      onClose={close}
      actions={
        <button className="button secondary" onClick={close}>
          {t("Закрыть")}
        </button>
      }
    >
      <p>
        {t(
          "Конфликт одной заметки не мешает редактировать другие. Зависимые изменения этого файла ожидают решения.",
        )}
      </p>
      {error && <p role="alert">{error}</p>}
      {entries.length ? (
        <ul className="sync-conflict-list">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => open(entry)}
              >
                {entry.path}
              </button>
              <span>
                {t("Серверная ревизия")}: {entry.server.revision}
              </span>
              {entry.hasDraft && <span>{t("Сохранённый черновик")}</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("Нерешённых конфликтов нет.")}</p>
      )}
    </Modal>
  );
}
