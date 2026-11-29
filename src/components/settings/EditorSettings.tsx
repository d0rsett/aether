import { defaultTypography } from "../../workspace/typography";
import {
  codeBackgroundOptions,
  codePaletteOptions,
} from "../../workspace/preferences";
import { HighlightedCode } from "../../reading/HighlightedCode";
import { t } from "../../i18n";
import type { SettingsProps as Props } from "./types";
import { Row, PreferenceSelect } from "./SettingsControls";
const codeSample =
  '# Example\ndef greet(name, times=3):\n    return f"Hello, {name}!" * times';

export function EditorSettings(props: Props) {
  const typography = props.typography ?? defaultTypography;
  const preferences = props.preferences;
  return (
    <>
      {preferences && (
        <Row
          label="Режим открытия заметок"
          description="Режим для вновь открываемых заметок."
        >
          <PreferenceSelect
            value={preferences.mode}
            options={[
              ["live", "Live Preview"],
              ["source", "Исходник"],
              ["reading", "Режим чтения"],
            ]}
            onChange={(mode) => props.onPreferences?.({ ...preferences, mode })}
          />
        </Row>
      )}
      {(
        [
          {
            key: "fontSize",
            label: "Размер шрифта",
            description: "Размер текста заметок в пикселях.",
            min: 12,
            max: 24,
            step: 1,
          },
          {
            key: "lineHeight",
            label: "Межстрочный интервал",
            description: "Расстояние между строками текста.",
            min: 1.2,
            max: 2.4,
            step: 0.05,
          },
          {
            key: "textWidth",
            label: "Ширина текста",
            description: "Максимальная ширина текста заметки в пикселях.",
            min: 480,
            max: 1100,
            step: 1,
          },
        ] as const
      ).map((item) => (
        <Row key={item.key} label={item.label} description={item.description}>
          <span className="settings-range">
            <input
              type="range"
              min={item.min}
              max={item.max}
              step={item.step}
              value={typography[item.key]}
              aria-label={t(item.label)}
              onChange={(event) =>
                props.setTypography?.({
                  ...typography,
                  [item.key]: Number(event.target.value),
                })
              }
            />
            <output>{Number(typography[item.key].toFixed(2))}</output>
          </span>
        </Row>
      ))}
      <div
        className="settings-text-preview"
        style={{
          fontSize: typography.fontSize,
          lineHeight: typography.lineHeight,
        }}
        aria-label={t("Пример текста")}
      >
        {t(
          "Хорошая заметка начинается с одной мысли. Запишите её, добавьте детали и свяжите с тем, что уже знаете.",
        )}
      </div>
      <button
        className="settings-reset"
        type="button"
        onClick={() => props.setTypography?.({ ...defaultTypography })}
      >
        {t("Сбросить параметры текста")}
      </button>
      <Row
        label="Номера строк"
        description="Показывать номера строк рядом с текстом."
      >
        <input
          type="checkbox"
          role="switch"
          checked={props.lineNumbers}
          onChange={(event) => props.setLineNumbers(event.target.checked)}
        />
      </Row>
      <Row
        label="Перенос строк"
        description="Переносить длинные строки по ширине редактора."
      >
        <input
          type="checkbox"
          role="switch"
          checked={props.lineWrapping}
          onChange={(event) => props.setLineWrapping(event.target.checked)}
        />
      </Row>
      <Row
        label="Панель форматирования"
        description="Показывать инструменты форматирования над заметкой."
      >
        <input
          type="checkbox"
          role="switch"
          checked={props.formatting}
          onChange={(event) => props.setFormatting(event.target.checked)}
        />
      </Row>
      {preferences && (
        <>
          <Row
            label="Подсветка кода"
            description="Раскрашивает синтаксис в редакторе и режиме чтения."
          >
            <input
              type="checkbox"
              role="switch"
              checked={preferences.codeHighlighting}
              onChange={(event) =>
                props.onPreferences?.({
                  ...preferences,
                  codeHighlighting: event.target.checked,
                })
              }
            />
          </Row>
          <Row
            label="Палитра кода"
            description="Цвета подсветки в редакторе и режиме чтения."
          >
            <PreferenceSelect
              value={preferences.codePalette}
              options={codePaletteOptions}
              onChange={(codePalette) =>
                props.onPreferences?.({
                  ...preferences,
                  codePalette,
                })
              }
            />
          </Row>
          <Row
            label="Тема блока кода"
            description="Оформление фона в редакторе и режиме чтения."
          >
            <PreferenceSelect
              value={preferences.codeBackground}
              options={codeBackgroundOptions}
              onChange={(codeBackground) =>
                props.onPreferences?.({
                  ...preferences,
                  codeBackground,
                  codePalette:
                    codeBackground !== "syntax"
                      ? codeBackground
                      : preferences.codePalette,
                })
              }
            />
          </Row>
          <pre
            className="settings-code-preview"
            aria-label={t("Пример подсветки кода")}
          >
            <HighlightedCode source={codeSample} language="python" />
          </pre>
          <Row
            label="Автоотступ по синтаксису"
            description="Подбирает отступы в блоках кода. При отключении Enter сохраняет отступ текущей строки."
          >
            <input
              type="checkbox"
              role="switch"
              checked={preferences.codeAutoIndent}
              onChange={(event) =>
                props.onPreferences?.({
                  ...preferences,
                  codeAutoIndent: event.target.checked,
                })
              }
            />
          </Row>
          <Row
            label="Шаг отступа"
            description="Сколько пробелов добавляется за один шаг отступа."
          >
            <PreferenceSelect
              value={preferences.indentWidth}
              options={[
                ["2", "2"],
                ["4", "4"],
                ["8", "8"],
              ]}
              onChange={(indentWidth) =>
                props.onPreferences?.({ ...preferences, indentWidth })
              }
            />
          </Row>
        </>
      )}
    </>
  );
}
