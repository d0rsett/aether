import { t } from "../../i18n";
import type { SettingsProps as Props } from "./types";
import { Row, PreferenceSelect } from "./SettingsControls";
export function WorkspaceSettings(props: Props) {
  const preferences = props.preferences;
  if (!preferences) return null;
  return (
    <>
      <Row
        label="При запуске"
        description="Что показывать после восстановления вкладок."
      >
        <PreferenceSelect
          value={preferences.startup}
          options={[
            ["last", "Последняя заметка"],
            ["note", "Выбранная заметка"],
            ["recent", "Недавние файлы"],
          ]}
          onChange={(startup) =>
            props.onPreferences?.({ ...preferences, startup })
          }
        />
      </Row>
      {preferences.startup === "note" && (
        <>
          <Row
            label="Стартовая заметка"
            description="Путь к Markdown-файлу от корня текущего хранилища."
          >
            <input
              type="text"
              value={props.startupNote ?? ""}
              disabled={!props.setStartupNote}
              onChange={(event) => props.setStartupNote?.(event.target.value)}
              placeholder="Projects/Start.md"
            />
          </Row>
          {props.activeNote && (
            <button
              className="settings-reset"
              type="button"
              onClick={() => props.setStartupNote?.(props.activeNote ?? "")}
            >
              {t("Использовать открытую заметку")}
            </button>
          )}
        </>
      )}
      <Row
        label="Открывать ссылки"
        description="Вкладка с несохранённым текстом сохраняется."
      >
        <PreferenceSelect
          value={preferences.links}
          options={[
            ["new", "В новой вкладке"],
            ["current", "В текущей вкладке"],
          ]}
          onChange={(links) => props.onPreferences?.({ ...preferences, links })}
        />
      </Row>
      <Row
        label="Список вкладок"
        description="Показывать кнопку списка, когда вкладки не помещаются."
      >
        <input
          type="checkbox"
          role="switch"
          checked={preferences.tabList}
          onChange={(event) =>
            props.onPreferences?.({
              ...preferences,
              tabList: event.target.checked,
            })
          }
        />
      </Row>
    </>
  );
}
