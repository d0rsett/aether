import type { SettingsProps as Props } from "./types";
import { Row, PreferenceSelect } from "./SettingsControls";
import { VaultAttachmentSettings } from "./VaultAttachmentSettings";
export function AttachmentsSettings(props: Props) {
  const preferences = props.preferences;
  if (!preferences) return null;
  return (
    <>
      <Row label="Папка вложений" description="Куда сохранять новые файлы.">
        <PreferenceSelect
          value={
            preferences.attachmentFolder === undefined
              ? "default"
              : preferences.attachmentFolder === null
                ? "vault"
                : "custom"
          }
          options={[
            ["default", "По умолчанию"],
            ["vault", "Использовать настройки хранилища"],
            ["custom", "Своя папка"],
          ]}
          onChange={(folder) =>
            props.onPreferences?.({
              ...preferences,
              attachmentFolder:
                folder === "custom"
                  ? "Attachments"
                  : folder === "vault"
                    ? null
                    : undefined,
            })
          }
        />
      </Row>
      {typeof preferences.attachmentFolder === "string" && (
        <Row
          label="Путь папки вложений"
          description="Путь от корня хранилища. Пустое поле означает корень."
        >
          <input
            type="text"
            value={preferences.attachmentFolder}
            onChange={(event) =>
              props.onPreferences?.({
                ...preferences,
                attachmentFolder: event.target.value,
              })
            }
          />
        </Row>
      )}
      <Row
        label="Формат ссылки на вложение"
        description="Формат вставки новых и существующих вложений."
      >
        <PreferenceSelect
          value={preferences.attachmentFormat}
          options={[
            ["vault", "Использовать настройки хранилища"],
            ["wiki", "Wiki-ссылка"],
            ["markdown", "Markdown-ссылка"],
          ]}
          onChange={(attachmentFormat) =>
            props.onPreferences?.({ ...preferences, attachmentFormat })
          }
        />
      </Row>
      {props.vaultId && (
        <VaultAttachmentSettings key={props.vaultId} vaultId={props.vaultId} />
      )}
    </>
  );
}
