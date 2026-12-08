import { useEffect, useRef, useState } from "react";
import { t, useLocale } from "../../i18n";
import { api, errorMessage } from "../../services/api";
import type {
  PortableSettingsSnapshot,
  PortableVaultSettings,
  ServiceApi,
} from "../../services/contracts";
import { PreferenceSelect, Row } from "./SettingsControls";
import "../../styles/settings.css";

export function VaultAttachmentSettings({
  vaultId,
  services = api,
  message = errorMessage,
  onSaved,
  heading = true,
}: {
  vaultId: string;
  services?: Pick<ServiceApi, "portableSettings" | "savePortableSettings">;
  message?: (error: unknown) => string;
  onSaved?: () => void;
  heading?: boolean;
}) {
  useLocale();
  const [snapshot, setSnapshot] = useState<PortableSettingsSnapshot | null>(
    null,
  );
  const [draft, setDraft] = useState<PortableVaultSettings | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setSnapshot(null);
    setDraft(null);
    setError("");
    setSaved(false);
    setBusy(true);
    void services
      .portableSettings(vaultId)
      .then((value) => {
        if (current !== generation.current) return;
        setSnapshot(value);
        setDraft(value.settings);
      })
      .catch((error: unknown) => {
        if (current === generation.current) setError(message(error));
      })
      .finally(() => {
        if (current === generation.current) setBusy(false);
      });
    return () => {
      generation.current++;
    };
  }, [vaultId, services, reload, message]);
  function change(patch: Partial<PortableVaultSettings>) {
    if (draft) {
      setDraft({ ...draft, ...patch });
      setSaved(false);
    }
  }
  async function save() {
    if (!draft || !snapshot || busy) return;
    const current = generation.current;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const revision = await services.savePortableSettings(
        vaultId,
        draft,
        snapshot.revision,
      );
      if (current !== generation.current) return;
      setSnapshot({ settings: draft, revision, source: "portable" });
      setSaved(true);
      onSaved?.();
    } catch (error) {
      if (current === generation.current) setError(message(error));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  return (
    <section
      className="vault-attachment-settings"
      aria-label={t("Общие настройки вложений")}
    >
      {heading && <h3>{t("Общие настройки вложений")}</h3>}
      <p>
        {t(
          "Эти параметры передаются с хранилищем. Локальные настройки приложения и каталоги .obsidian и .aether не копируются.",
        )}
      </p>
      {snapshot?.source === "obsidian" && (
        <p>
          {t(
            "Показаны только разрешённые параметры Obsidian. Сохранение создаст отдельные общие настройки, не изменяя исходный файл.",
          )}
        </p>
      )}
      {draft && (
        <>
          <Row
            label="Общая папка вложений"
            description="Путь от корня хранилища. / — корень, . — папка заметки, ./Assets — подпапка заметки."
          >
            <input
              aria-label={t("Общая папка вложений")}
              value={draft.attachmentFolderPath}
              maxLength={4096}
              disabled={busy}
              onChange={(event) =>
                change({ attachmentFolderPath: event.target.value })
              }
            />
          </Row>
          <Row
            label="Общий формат ссылки"
            description="Общий формат для новых вложений."
          >
            <PreferenceSelect
              label="Общий формат ссылки"
              value={draft.useMarkdownLinks ? "markdown" : "wiki"}
              disabled={busy}
              onChange={(value) =>
                change({ useMarkdownLinks: value === "markdown" })
              }
              options={[
                ["wiki", "Wiki-ссылка"],
                ["markdown", "Markdown-ссылка"],
              ]}
            />
          </Row>
          <Row
            label="Путь в ссылке"
            description="Правило построения ссылок на вложения."
          >
            <PreferenceSelect
              label="Общий путь в ссылке"
              value={draft.newLinkFormat}
              disabled={busy}
              onChange={(value) => change({ newLinkFormat: value })}
              options={[
                ["shortest", "Кратчайший"],
                ["relative", "Относительный"],
                ["absolute", "От корня хранилища"],
              ]}
            />
          </Row>
          <button disabled={busy} onClick={() => void save()}>
            {t("Сохранить для всех устройств")}
          </button>
        </>
      )}
      {error && <p role="alert">{t(error)}</p>}
      {saved && <p role="status">{t("Общие настройки сохранены.")}</p>}
      <button disabled={busy} onClick={() => setReload((value) => value + 1)}>
        {t("Перечитать настройки")}
      </button>
    </section>
  );
}
