import { Modal } from "./Modal";
import { t } from "../i18n";
import type { SyncApi } from "../services/api";

export function SyncFileGroupsDialog({
  issues,
  busy,
  close,
  retry,
  rollback,
}: {
  issues: Awaited<ReturnType<SyncApi["filesystem"]>>["issues"];
  busy: boolean;
  close: () => void;
  retry: (id: string) => void;
  rollback: (id: string) => void;
}) {
  return (
    <Modal
      title="Конфликты файловых групп"
      onClose={close}
      actions={
        <button className="button secondary" onClick={close}>
          {t("Закрыть")}
        </button>
      }
    >
      <p>
        {t(
          "Группа применяется целиком. Сохраните локальные правки отдельно, восстановите ожидаемые файлы или освободите занятые пути, затем повторите группу. Полученные и локальные версии сохранены.",
        )}
      </p>
      <ul className="sync-conflict-list">
        {issues.map((issue) => (
          <li key={issue.id}>
            <ul>
              {issue.paths.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => retry(issue.id)}
            >
              {t("Повторить группу")}
            </button>
            {issue.direction === "local" && (
              <>
                <p>
                  {t(
                    "Отправка локальной группы ожидает восстановления или решения отказа сервера.",
                  )}
                </p>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => rollback(issue.id)}
                >
                  {t("Отменить отправку")}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </Modal>
  );
}
