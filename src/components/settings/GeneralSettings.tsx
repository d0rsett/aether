import type { SettingsProps as Props } from "./types";
import { Row, PreferenceSelect } from "./SettingsControls";
export function GeneralSettings(props: Props) {
  return (
    <Row
      label="Язык интерфейса"
      description="Язык меню, команд и диалогов приложения."
    >
      <PreferenceSelect
        value={props.locale}
        options={[
          ["ru", "Русский"],
          ["en", "English"],
        ]}
        onChange={props.setLanguage}
      />
    </Row>
  );
}
