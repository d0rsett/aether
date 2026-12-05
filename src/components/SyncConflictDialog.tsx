import { Modal } from "./Modal";
import { t } from "../i18n";
import type { SyncReview } from "../app/workspaceSync";
import type { SyncMergeBuffer } from "../app/syncMergeBuffer";

export function SyncConflictDialog({
  review,
  current,
  busy,
  close,
  resolve,
  copy,
  error,
  merge,
  beginMerge,
  keepBoth,
  selectVersion,
  copyMerge,
}: {
  review: SyncReview;
  current: string;
  busy: boolean;
  close: () => void;
  resolve: (choice: "local" | "server" | "merge") => void;
  copy: (version: "base" | "server" | "local" | "draft" | "observed") => void;
  error?: string;
  merge?: SyncMergeBuffer | null;
  beginMerge?: () => void;
  keepBoth?: () => void;
  selectVersion?: (id: string) => void;
  copyMerge?: () => void;
}) {
  const versions = [
    {
      key: "base" as const,
      title: t(
        review.versions.commonBase
          ? "Общая базовая версия"
          : "Сохранённая прежняя база",
      ),
      text: review.versions.baseText,
    },
    {
      key: "server" as const,
      title: t("Серверная версия"),
      text: review.versions.serverText,
    },
    {
      key: "local" as const,
      title: t("Сохранённая локальная версия"),
      text: review.versions.localText,
    },
    {
      key: "draft" as const,
      title: t("Сохранённый черновик"),
      text: review.versions.draftText,
    },
    {
      key: "observed" as const,
      title: t("Локальная версия после внешней правки"),
      text: review.versions.observedText,
    },
  ];
  return (
    <Modal
      title="Версии заметки расходятся"
      className="sync-conflict-dialog"
      onClose={() => {
        if (!busy && (!merge || merge.canLeave)) close();
      }}
      actions={
        <>
          <button
            className="button secondary"
            disabled={busy || (merge ? !merge.canLeave : false)}
            onClick={close}
          >
            {t("Решить позже")}
          </button>
          {keepBoth && (
            <button
              className="button secondary"
              disabled={
                busy ||
                Boolean(merge && !merge.canLeave) ||
                !review.versions.canResolve
              }
              onClick={keepBoth}
            >
              {t("Сохранить обе версии")}
            </button>
          )}
          <button
            className="button secondary"
            disabled={
              busy ||
              Boolean(merge && !merge.canLeave) ||
              !review.versions.canResolve
            }
            onClick={() => resolve("server")}
          >
            {t("Использовать серверную версию")}
          </button>
          <button
            className="button primary"
            disabled={
              busy ||
              Boolean(merge && !merge.canLeave) ||
              !review.versions.canResolve
            }
            onClick={() => resolve("local")}
          >
            {t("Сохранить мой текст для отправки")}
          </button>
        </>
      }
    >
      <p>{review.path}</p>
      {selectVersion && review.versions.retained.length > 1 && (
        <label>
          {t("Сохранённые варианты конфликта")}
          <select
            value={review.id}
            disabled={busy || Boolean(merge && !merge.canLeave)}
            onChange={(event) => selectVersion(event.target.value)}
          >
            {review.versions.retained.map((entry, index) => (
              <option value={entry.id} key={entry.id}>
                {t("Серверная ревизия")} {entry.server.revision} · {index + 1}
                {entry.hasDraft ? ` · ${t("Сохранённый черновик")}` : ""}
              </option>
            ))}
          </select>
        </label>
      )}
      <p className="modal-description">
        {t("Серверная ревизия")}: {review.versions.serverState.revision} ·{" "}
        {t("Базовая ревизия")}: {review.versions.baseState.revision}
      </p>
      {error && <p role="alert">{t(error)}</p>}
      {review.exchange.warning && (
        <p role="alert">{t(review.exchange.warning)}</p>
      )}
      <p className="modal-description">
        {t(
          "Обе версии удерживаются для восстановления. Выберите текст или сохраните отдельную копию; автоматическое объединение не выполняется.",
        )}
      </p>
      <p className="modal-description">
        {t(
          review.versions.commonBase
            ? "Общая база сохранена. Сравните её с локальной и серверной версиями; автоматическое объединение не выполняется."
            : "Общая база недоступна. Доступно сравнение двух версий; трёхстороннее объединение не предлагается.",
        )}
      </p>
      {(review.versions.baseIssue === "corrupt" ||
        review.versions.baseIssue === "unreadable") && (
        <p role="alert">
          {t(
            "Не удалось подтвердить базовую версию. Остальные доступные версии можно просмотреть и сохранить отдельно.",
          )}
        </p>
      )}
      <label className="sync-version">
        {t("Мой текущий текст")}
        <textarea readOnly value={current} />
      </label>
      {beginMerge && !merge && (
        <button
          className="button secondary"
          disabled={busy}
          onClick={beginMerge}
        >
          {t("Объединить вручную")}
        </button>
      )}
      {merge && (
        <section className="sync-version">
          {merge.sourceId !== review.id && (
            <p>
              {t(
                "Восстановлен буфер прежнего конфликта. Сравните его с текущей серверной версией.",
              )}
            </p>
          )}
          <label>
            {t("Результат объединения")}
            <textarea
              value={merge.text}
              disabled={busy || !review.versions.canResolve}
              onChange={(event) => merge.change(event.target.value)}
            />
          </label>
          <p role="status">
            {t(
              merge.error
                ? "Не удалось сохранить буфер объединения. Текст остаётся в этом окне; повторите сохранение."
                : merge.saving
                  ? "Сохранение буфера…"
                  : "Буфер объединения сохранён. Оригинал не изменён.",
            )}
          </p>
          {Boolean(merge.error) && (
            <>
              <button
                className="button secondary"
                onClick={() => merge.retry()}
              >
                {t("Повторить сохранение буфера")}
              </button>
            </>
          )}
          {copyMerge && (
            <button
              className="button secondary"
              disabled={busy || merge.saving}
              onClick={copyMerge}
            >
              {t("Сохранить буфер отдельным файлом")}
            </button>
          )}
          <button
            className="button primary"
            disabled={
              busy ||
              merge.saving ||
              Boolean(merge.error) ||
              !review.versions.canResolve
            }
            onClick={() => resolve("merge")}
          >
            {t("Сохранить объединённый результат")}
          </button>
        </section>
      )}
      {versions
        .filter((version) => version.text !== null)
        .map((version) => (
          <section className="sync-version" key={version.key}>
            <label>
              {version.title}
              <textarea readOnly value={version.text ?? ""} />
            </label>
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => copy(version.key)}
            >
              {t("Сохранить эту версию отдельным файлом")}
            </button>
          </section>
        ))}
      {!review.versions.canResolve && (
        <p role="alert">
          {t(
            "Этот вариант доступен только для сравнения и экспорта. Для решения выберите актуальный конфликт; удаление и перемещение разрешаются отдельно.",
          )}
        </p>
      )}
    </Modal>
  );
}
