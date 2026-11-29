import { Check } from "lucide-react";
import { defaultPaletteColor, palettePresets } from "../../workspace/theme";
import { t } from "../../i18n";
import type { SettingsProps as Props } from "./types";
import { Row } from "./SettingsControls";
const themeOptions = [
  { value: "light", label: "Светлая", previews: ["light"] },
  { value: "dark", label: "Тёмная", previews: ["dark"] },
  { value: "system", label: "Как в системе", previews: ["light", "dark"] },
] as const;

export function AppearanceSettings(props: Props) {
  return (
    <>
      <fieldset className="theme-picker">
        <legend className="settings-label">{t("Тема")}</legend>
        <p className="settings-description">
          {t("Цветовая схема рабочего пространства.")}
        </p>
        <div className="theme-options">
          {themeOptions.map(({ value, label, previews }) => (
            <label className="theme-option" key={value}>
              <input
                type="radio"
                name="appearance-theme"
                value={value}
                checked={props.theme === value}
                onChange={() => props.setTheme(value)}
              />
              <span className="theme-card">
                <span className="theme-preview" aria-hidden="true">
                  {previews.map((preview) => (
                    <span
                      className="theme-preview-pane"
                      data-preview={preview}
                      key={preview}
                    >
                      <span className="theme-preview-sidebar" />
                      <span className="theme-preview-note">
                        <span />
                        <span />
                        <span />
                      </span>
                    </span>
                  ))}
                </span>
                <span className="theme-card-label">
                  {t(label)}
                  <Check size={15} aria-hidden="true" />
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="palette-settings appearance-section">
        <fieldset className="theme-picker">
          <legend className="settings-label">{t("Цветовая гамма")}</legend>
          <div className="palette-presets">
            {palettePresets.map(({ name, color }) => (
              <label className="palette-preset" key={color}>
                <input
                  type="radio"
                  name="palette-preset"
                  checked={(props.palette ?? defaultPaletteColor) === color}
                  onChange={() =>
                    props.setPaletteColor?.(
                      color === defaultPaletteColor ? null : color,
                    )
                  }
                />
                <span className="palette-preset-card">
                  <span
                    className="palette-sample"
                    style={
                      {
                        "--palette-color": color,
                      } as React.CSSProperties
                    }
                    aria-hidden="true"
                  >
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>{t(name)}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <Row
          label="Основной цвет"
          description="Оттенки интерфейса рассчитываются автоматически."
        >
          <input
            type="color"
            value={props.palette ?? defaultPaletteColor}
            onChange={(event) => props.setPaletteColor?.(event.target.value)}
          />
        </Row>
        <button
          className="settings-reset"
          type="button"
          disabled={!props.palette}
          onClick={() => props.setPaletteColor?.(null)}
        >
          {t("Вернуть стандартную гамму")}
        </button>
      </div>
      <fieldset className="theme-picker density-picker appearance-section">
        <legend className="settings-label">{t("Плотность интерфейса")}</legend>
        <div className="theme-options">
          {(
            [
              { value: "compact", label: "Компактный" },
              { value: "comfortable", label: "Свободный" },
            ] as const
          ).map(({ value, label }) => (
            <label className="theme-option" key={value}>
              <input
                type="radio"
                name="interface-density"
                checked={(props.density ?? "comfortable") === value}
                onChange={() => props.setDensity?.(value)}
              />
              <span className="theme-card">
                <span className={`density-preview ${value}`} aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span className="theme-card-label">
                  {t(label)}
                  <Check size={15} aria-hidden="true" />
                </span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Row
        label="Толщина разделителей"
        description="Линии между панелями и разделами рабочего пространства."
      >
        <span className="settings-range">
          <input
            type="range"
            min={1}
            max={3}
            step={1}
            value={props.dividerWidth ?? 1}
            aria-label={t("Толщина разделителей")}
            onChange={(event) =>
              props.setDividerWidth?.(Number(event.target.value))
            }
          />
          <output>{props.dividerWidth ?? 1} px</output>
        </span>
      </Row>
    </>
  );
}
