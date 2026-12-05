import { Modal } from "./Modal";
import { t } from "../i18n";
import type { SyncReview } from "../app/workspaceSync";

export function SyncConflictDialog({
  review,
  current,
  busy,
  close,
  resolve,
  copy,
  error,
}: {
  review: SyncReview;
  current: string;
  busy: boolean;
  close: () => void;
  resolve: (choice: "local" | "server") => void;
  copy: (version: "base" | "server" | "local" | "draft" | "observed") => void;
  error?: string;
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
        if (!busy) close();
      }}
      actions={
        <>
          <button className="button secondary" disabled={busy} onClick={close}>
            {t("Решить позже")}
          </button>
          <button
            className="button secondary"
            disabled={busy || !review.versions.canResolve}
            onClick={() => resolve("server")}
          >
            {t("Использовать серверную версию")}
          </button>
          <button
            className="button primary"
            disabled={busy || !review.versions.canResolve}
            onClick={() => resolve("local")}
          >
            {t("Сохранить мой текст для отправки")}
          </button>
        </>
      }
    >
      <p>{review.path}</p>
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
            "Серверная заметка удалена, перемещена или имеет неподдерживаемый текстовый формат. Сохраните доступные версии отдельными файлами.",
          )}
        </p>
      )}
    </Modal>
  );
}
