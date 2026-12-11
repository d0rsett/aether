import { GeneralSettings } from "./GeneralSettings";
import { SyncSettings } from "./SyncSettings";
import { desktop } from "../../services/api";
import { AppearanceSettings } from "./AppearanceSettings";
import { WorkspaceSettings } from "./WorkspaceSettings";
import { AttachmentsSettings } from "./AttachmentsSettings";
import { EditorSettings } from "./EditorSettings";
import type { SettingsProps as Props } from "./types";
import { useRef, useState } from "react";
import {
  Globe,
  Palette,
  TextCursorInput,
  Keyboard,
  Paperclip,
  X,
} from "lucide-react";
import { platform } from "../../services/platform";
import {
  binding,
  conflictingShortcut,
  shortcutCommands,
  shortcutFromEvent,
  shortcutIds,
  shortcutLabel,
  type ShortcutCommand,
} from "../../workspace/shortcuts";
import { t, useLocale } from "../../i18n";
import { DialogSurface } from "../DialogSurface";
import "../../styles/settings.css";

export function SettingsDialog(props: Props) {
  useLocale();
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<ShortcutCommand | null>(null);
  const recordingButton = useRef<HTMLButtonElement>(null);
  const [shortcutError, setShortcutError] = useState<{
    id: ShortcutCommand;
    message: string;
  } | null>(null);
  const shortcut = (value: string) =>
    platform.macOS ? value.replaceAll("Ctrl", "⌘") : value;
  const editable = props.shortcuts && props.onShortcuts;
  const commands: { title: string; shortcut: string; id?: ShortcutCommand }[] =
    [
      ...(editable
        ? shortcutIds.map((id) => ({
            id,
            title: t(shortcutCommands[id][0]),
            shortcut: shortcutLabel(binding(props.shortcuts ?? {}, id)),
          }))
        : []),
      ...(props.commands ?? []),
      { title: t("Палитра команд"), shortcut: "Ctrl P" },
      { title: t("Закрыть вкладку"), shortcut: "Ctrl W" },
      { title: t("Переключить левую панель"), shortcut: "Ctrl \\" },
      { title: t("Жирный"), shortcut: "Ctrl B" },
      { title: t("Курсив"), shortcut: "Ctrl I" },
      { title: t("Поиск в заметке"), shortcut: "Ctrl F" },
      { title: t("Отменить"), shortcut: "Ctrl Z" },
      {
        title: t("Повторить"),
        shortcut: platform.macOS ? "⌘ Shift Z" : "Ctrl Y",
      },
    ]
      .filter(
        (item) =>
          !editable ||
          "id" in item ||
          !shortcutIds.some(
            (id) =>
              t(shortcutCommands[id][0]) === item.title ||
              shortcutLabel(shortcutCommands[id][1]) ===
                shortcut(item.shortcut),
          ),
      )
      .filter((item) =>
        (item.title + " " + item.shortcut + " " + shortcut(item.shortcut))
          .toLocaleLowerCase()
          .includes(query.trim().toLocaleLowerCase()),
      );
  const assign = (id: ShortcutCommand, value: string, reset = false) => {
    const shortcuts = props.shortcuts ?? {};
    const conflict = conflictingShortcut(shortcuts, id, value);
    if (conflict) {
      setShortcutError({ id, message: t`Конфликт сочетания: ${t(conflict)}` });
      return;
    }
    const next = { ...shortcuts };
    if (reset) delete next[id];
    else next[id] = value;
    props.onShortcuts?.(next);
    setRecording(null);
    setShortcutError(null);
  };
  const cancelRecording = () => {
    setRecording(null);
    setShortcutError(null);
  };
  const [section, setSection] = useState("general");
  const preferences = props.preferences;
  const sections = [
    { id: "general", label: "Общие", icon: Globe },
    { id: "appearance", label: "Оформление", icon: Palette },
    { id: "editor", label: "Редактор", icon: TextCursorInput },
    ...(preferences
      ? [
          { id: "workspace", label: "Рабочее пространство", icon: Globe },
          { id: "attachments", label: "Вложения", icon: Paperclip },
        ]
      : []),
    { id: "shortcuts", label: "Горячие клавиши", icon: Keyboard },
    ...(desktop ? [{ id: "sync", label: "Синхронизация", icon: Globe }] : []),
  ];
  return (
    <DialogSurface
      label={t("Настройки")}
      className="settings-window"
      onClose={props.onClose}
    >
      <button
        className="icon-button settings-close"
        type="button"
        aria-label={t("Закрыть диалог")}
        onClick={props.onClose}
      >
        <X size={19} />
      </button>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t("Разделы настроек")}>
          <div className="settings-nav-title">{t("Настройки")}</div>
          {sections.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? "page" : undefined}
              onClick={() => {
                cancelRecording();
                setSection(id);
              }}
            >
              <Icon size={17} />
              {t(label)}
            </button>
          ))}
        </nav>
        <section
          className="settings-content"
          aria-labelledby="settings-section-title"
        >
          <h3 id="settings-section-title">
            {t(sections.find((item) => item.id === section)?.label ?? "Общие")}
          </h3>
          {section === "general" && <GeneralSettings {...props} />}
          {section === "sync" && (
            <SyncSettings
              vaultId={props.vaultId}
              vault={props.vault}
              knownVaults={props.knownVaults}
              onChooseVault={props.onChooseVault}
              onSwitchVault={props.onSwitchVault}
            />
          )}
          {section === "appearance" && <AppearanceSettings {...props} />}
          {section === "workspace" && preferences && (
            <WorkspaceSettings {...props} />
          )}
          {section === "attachments" && preferences && (
            <AttachmentsSettings {...props} />
          )}
          {section === "editor" && <EditorSettings {...props} />}
          {section === "shortcuts" ? (
            <>
              <div className="settings-shortcut-tools">
                <input
                  className="settings-command-search"
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  aria-label={t("Поиск команд")}
                  placeholder={t("Поиск команд")}
                />
                {editable && (
                  <button
                    type="button"
                    className="button secondary"
                    disabled={!Object.keys(props.shortcuts ?? {}).length}
                    onClick={() => {
                      props.onShortcuts?.({});
                      cancelRecording();
                    }}
                  >
                    {t("Вернуть все сочетания по умолчанию")}
                  </button>
                )}
              </div>
              <div className="settings-commands">
                {commands.map((item, index) => {
                  const id = item.id;
                  return (
                    <div className="settings-command" key={item.title + index}>
                      <span>{item.title}</span>
                      {id ? (
                        <div className="shortcut-actions">
                          <button
                            ref={recording === id ? recordingButton : undefined}
                            type="button"
                            className="button secondary"
                            aria-label={t`Изменить сочетание: ${item.title}`}
                            onClick={() => {
                              setRecording(recording === id ? null : id);
                              setShortcutError(null);
                            }}
                            onKeyDown={(event) => {
                              if (recording !== id) return;
                              if (event.key === "Tab") return;
                              if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                cancelRecording();
                                return;
                              }
                              if (
                                [
                                  "Control",
                                  "Meta",
                                  "Shift",
                                  "Alt",
                                  "Enter",
                                  " ",
                                ].includes(event.key)
                              )
                                return;
                              event.preventDefault();
                              event.stopPropagation();
                              const value = shortcutFromEvent(event);
                              if (value) assign(recording, value);
                              else
                                setShortcutError({
                                  id,
                                  message: t(
                                    "Нажмите Ctrl или Cmd вместе с клавишей.",
                                  ),
                                });
                            }}
                          >
                            {recording === id
                              ? t("Нажмите сочетание")
                              : item.shortcut}
                          </button>
                          {recording === id && (
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={t("Отменить запись сочетания")}
                              onClick={() => {
                                recordingButton.current?.focus();
                                cancelRecording();
                              }}
                            >
                              <X size={14} />
                            </button>
                          )}
                          {recording !== id && props.shortcuts?.[id] && (
                            <button
                              type="button"
                              className="button secondary"
                              onClick={() =>
                                assign(id, shortcutCommands[id][1], true)
                              }
                              aria-label={t`Сбросить сочетание: ${item.title}`}
                            >
                              {t("Сбросить")}
                            </button>
                          )}
                          {shortcutError?.id === id && (
                            <p className="tree-error" role="alert">
                              {shortcutError.message}
                            </p>
                          )}
                        </div>
                      ) : item.shortcut ? (
                        <kbd>{shortcut(item.shortcut)}</kbd>
                      ) : (
                        <span className="settings-unassigned">
                          {t("Не назначено")}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
              {!commands.length && (
                <p className="settings-hint">{t("Команды не найдены")}</p>
              )}
              <p className="settings-hint">
                {t(
                  editable
                    ? "Выберите сочетание, чтобы изменить его. Команды редактора без кнопки доступны для справки."
                    : "Сочетания показаны для справки. Редактирование пока недоступно.",
                )}
              </p>
            </>
          ) : (
            <p className="settings-hint">{t("Изменения применяются сразу.")}</p>
          )}
        </section>
      </div>
    </DialogSurface>
  );
}
