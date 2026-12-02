import { t, useLocale } from "../../i18n";
import { useState, useSyncExternalStore } from "react";
import { Modal } from "../../components/Modal";
import type { StoredBrowserDraft } from "../../workspace/browserDrafts";
import type { BrowserWorkspace } from "./workspace";

export function RecoveryDialog({
  model,
  onClose,
}: {
  model: BrowserWorkspace;
  onClose: () => void;
}) {
  const locale = useLocale();
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot);
  const [selected, setSelected] = useState<StoredBrowserDraft | null>(null),
    [confirm, setConfirm] = useState(false);
  const [owner] = useState(state.identity?.ownerId),
    [vault] = useState(state.vault?.id);
  const authorized = () =>
    model.getSnapshot().identity?.ownerId === owner &&
    model.getSnapshot().vault?.id === vault;
  if (!authorized()) return null;
  return (
    <Modal title={t("Черновики хранилища")} onClose={onClose}>
      <p>
        {t(
          "Эти копии доступны после входа прежнего владельца, даже если исходная заметка удалена или недоступна на сервере.",
        )}{" "}
      </p>
      {state.unreadable > 0 && (
        <p role="alert">
          {t(
            "Некоторые записи не удалось расшифровать. Исходные данные сохранены и не удаляются.",
          )}{" "}
        </p>
      )}
      {state.recovery.length ? (
        <div className="browser-recovery-list">
          {state.recovery.map((copy) => (
            <button
              key={copy.id}
              onClick={() => {
                setSelected(copy);
                setConfirm(false);
              }}
            >
              {copy.draft.path} —{" "}
              {new Date(copy.updatedAt).toLocaleString(locale)}
            </button>
          ))}
        </div>
      ) : (
        <p>{t("Сохранённых черновиков нет.")}</p>
      )}
      {selected && (
        <section>
          <h3>{selected.draft.path}</h3>
          <textarea
            className="browser-recovered-text"
            aria-label={t("Текст черновика")}
            readOnly
            value={selected.draft.text}
          />
          <div className="browser-recovery-actions">
            <button
              onClick={() => {
                if (authorized())
                  void navigator.clipboard
                    .writeText(selected.draft.text)
                    .catch((error) => model.report(error));
              }}
            >
              {t("Копировать текст")}{" "}
            </button>
            <button
              onClick={() => {
                if (!authorized()) return;
                const url = URL.createObjectURL(
                  new Blob([selected.draft.text], {
                    type: "text/markdown;charset=utf-8",
                  }),
                );
                const link = document.createElement("a");
                link.href = url;
                link.download = `${t("Восстановлено")} ${selected.draft.path.split("/").at(-1) ?? t("Заметка.md")}`;
                link.click();
                URL.revokeObjectURL(url);
              }}
            >
              {t("Скачать Markdown")}{" "}
            </button>
            <button disabled={state.busy} onClick={() => setConfirm(true)}>
              {t("Удалить этот черновик")}{" "}
            </button>
          </div>
          {confirm && (
            <div
              role="group"
              aria-label={t("Подтверждение удаления черновика")}
            >
              <p>
                {t(
                  "Удалить эту сохранённую копию? Текст открытого редактора и файл сервера не меняются.",
                )}{" "}
              </p>
              <button
                disabled={state.busy}
                onClick={() =>
                  void model.discard(selected).then(() => {
                    if (!model.getSnapshot().error) {
                      setSelected(null);
                      setConfirm(false);
                    }
                  })
                }
              >
                {t("Подтвердить удаление копии")}{" "}
              </button>
              <button onClick={() => setConfirm(false)}>{t("Отмена")}</button>
            </div>
          )}
        </section>
      )}
      {state.error && <p role="alert">{t(state.error)}</p>}
    </Modal>
  );
}
