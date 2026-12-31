import { useEffect, useState } from "react";
import { t } from "../i18n";
import { noteHistory, type NoteVersion } from "../workspace/noteHistory";
import { Modal } from "./Modal";
import type { Tab } from "../workspace/model";

export function VersionHistory({
  vault,
  tab,
  onClose,
  onRestore,
}: {
  vault: string;
  tab: Tab;
  onClose: () => void;
  onRestore: (content: string) => void;
}) {
  const [versions, setVersions] = useState<NoteVersion[]>();
  const [index, setIndex] = useState(0);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void noteHistory(vault, tab.path).then(setVersions, () => setError(true));
  }, [vault, tab.path]);
  const version = versions?.[index];
  async function restore() {
    if (!version || busy) return;
    setBusy(true);
    try {
      await noteHistory(vault, tab.path, tab.content);
      onRestore(version.content);
    } catch {
      setError(true);
      setBusy(false);
    }
  }
  return (
    <Modal
      title={t("История версий")}
      onClose={() => {
        if (!busy) onClose();
      }}
      className="version-history"
      actions={
        <button
          className="button primary"
          disabled={!version || version.content === tab.content || busy}
          onClick={() => void restore()}
        >
          {t("Восстановить в редакторе")}
        </button>
      }
    >
      <strong>{tab.path}</strong>
      <p>
        {t(
          "Последние 30 версий хранятся на этом устройстве. После восстановления нажмите Ctrl+S для записи на диск.",
        )}
      </p>
      {error ? (
        <p role="alert">{t("Не удалось загрузить историю версий.")}</p>
      ) : !versions ? (
        <p>…</p>
      ) : !version ? (
        <p>{t("Нет сохранённых версий")}</p>
      ) : (
        <>
          <select
            data-dialog-focus
            aria-label={t("История версий")}
            value={index}
            disabled={busy}
            onChange={(event) => setIndex(Number(event.target.value))}
          >
            {versions.map(({ time }, i) => (
              <option key={i} value={i}>
                {versions.length - i} · {new Date(time).toLocaleString()}
              </option>
            ))}
          </select>
          <pre>{version.content}</pre>
        </>
      )}
    </Modal>
  );
}
