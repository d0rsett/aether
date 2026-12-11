import { useEffect, useRef, useState } from "react";
import { Download, FolderOpen, Pause, Play, RotateCw } from "lucide-react";
import {
  errorMessage,
  api,
  syncApi,
  type RemoteVault,
  type SyncStatus,
  type InitialResult,
} from "../../services/api";
import { t } from "../../i18n";
import { TransferStatus } from "../TransferStatus";
import { Row, PreferenceSelect } from "./SettingsControls";
import type { VaultInfo } from "../../services/contracts";

const queuePhase = {
  waiting: "Ожидает отправки",
  sending: "Отправляется",
  unknown: "Результат неизвестен",
  confirmed: "Подтверждена",
  conflict: "Конфликт",
  failed: "Повтор остановлен",
};
const queueFailure = {
  temporary: "Временный сбой соединения",
  authentication: "Доступ устройства отклонён",
  conflict: "Проверьте конфликтующие версии",
  incompatible: "Несовместимая версия или состояние обмена",
  quota: "Исчерпан лимит сервера",
  permanent: "Окончательный отказ сервера",
  cancelled: "Передача отменена",
};
const connectionPhase = {
  local: "Локально",
  connecting: "Подключение",
  syncing: "Обмен",
  ready: "Готово к обмену",
  offline: "Нет сети",
  paused: "Пауза",
  conflict: "Конфликт",
  error: "Ошибка",
};
function reconciliationReason(reason: string) {
  switch (reason) {
    case "missing_server_file":
      return t(
        "Файл отсутствует в серверном снимке; локальная версия сохранена.",
      );
    case "unsupported_file_change":
      return t("Изменение пути или типа файла требует отдельного решения.");
    case "untracked_server_file":
      return t(
        "Серверный файл не сопоставлен с локальным; объединение не выполняется.",
      );
    default:
      return t("Изменение требует отдельной проверки.");
  }
}

const loginPreferenceKey = "aether.sync.login.v1";
function savedPreference(): {
  server: string;
  username: string;
  rememberPassword: boolean;
} | null {
  try {
    const row: unknown = JSON.parse(
      localStorage.getItem(loginPreferenceKey) ?? "null",
    );
    if (
      row &&
      typeof row === "object" &&
      "server" in row &&
      "username" in row &&
      "rememberPassword" in row &&
      typeof row.server === "string" &&
      row.server.length <= 4096 &&
      typeof row.username === "string" &&
      row.username.length <= 256 &&
      typeof row.rememberPassword === "boolean"
    )
      return {
        server: row.server,
        username: row.username,
        rememberPassword: row.rememberPassword,
      };
  } catch {
    /* Missing preferences never prevent manual sign-in. */
  }
  return null;
}

export function SyncSettings({
  vaultId,
  vault,
  knownVaults = [],
  onChooseVault,
  onSwitchVault,
}: {
  vaultId?: string;
  vault?: VaultInfo;
  knownVaults?: VaultInfo[];
  onChooseVault?: () => Promise<void>;
  onSwitchVault?: (id: string) => Promise<void>;
}) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [loginPreference, setLoginPreference] = useState(savedPreference);
  const [server, setServer] = useState(loginPreference?.server ?? "");
  const [username, setUsername] = useState(loginPreference?.username ?? "");
  const [rememberPassword, setRememberPassword] = useState(
    loginPreference?.rememberPassword ?? true,
  );
  const [savedLogin, setSavedLogin] = useState(false);
  const [password, setPassword] = useState("");
  const [label, setLabel] = useState("Aether desktop");
  const [vaults, setVaults] = useState<RemoteVault[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [initial, setInitial] = useState<InitialResult | null>(null);
  const mounted = useRef(true);
  const context = useRef({ vaultId, generation: 0 });
  if (context.current.vaultId !== vaultId) {
    context.current = { vaultId, generation: context.current.generation + 1 };
  }
  const generation = context.current.generation;
  useEffect(() => {
    setName(vault?.name ?? "");
  }, [vault?.id]);
  useEffect(() => {
    let disposed = false;
    setSavedLogin(false);
    if (
      loginPreference?.rememberPassword &&
      server === loginPreference.server &&
      username === loginPreference.username
    ) {
      void syncApi
        .savedLogin(server, username)
        .then((value) => {
          if (!disposed) setSavedLogin(value);
        })
        .catch((failure) => {
          if (!disposed) setError(errorMessage(failure));
        });
    }
    return () => {
      disposed = true;
    };
  }, [server, username, loginPreference]);
  const rememberLogin = () => {
    const next = { server, username, rememberPassword };
    try {
      localStorage.setItem(loginPreferenceKey, JSON.stringify(next));
      setLoginPreference(next);
    } catch {
      setError(
        t(
          "Подключение выполнено, но адрес и имя пользователя не сохранены. Повторите сохранение настроек.",
        ),
      );
    }
  };
  const current = () =>
    mounted.current && context.current.generation === generation;
  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    let fetching = false;
    const refresh = async () => {
      if (!vaultId || fetching) return;
      fetching = true;
      try {
        const value = await syncApi.status(vaultId);
        if (!disposed) setStatus(value);
      } catch (failure) {
        if (!disposed) setError(errorMessage(failure));
      } finally {
        fetching = false;
      }
    };
    setStatus(null);
    setBusy(false);
    setError("");
    setInitial(null);
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      disposed = true;
      clearInterval(timer);
      mounted.current = false;
    };
  }, [vaultId]);
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setInitial(null);
    try {
      await action();
    } catch (failure) {
      if (current()) setError(errorMessage(failure));
    } finally {
      if (vaultId) {
        try {
          const value = await syncApi.status(vaultId);
          if (current()) setStatus(value);
        } catch (failure) {
          if (current()) setError(errorMessage(failure));
        }
      }
      if (current()) setBusy(false);
    }
  };
  const reset = () => {
    setVaults([]);
    setSelected("");
  };
  const completed = (result: InitialResult) => {
    if (!current()) return;
    setInitial(result);
    if (result.warning) setError(t(result.warning));
  };
  const downloadedPath = initial?.path;
  const sourcePath = vault?.path
    .replace(/^\\\\\?\\UNC\\/, "\\\\")
    .replace(/^\\\\\?\\/, "");
  const source = (
    <section className="sync-source" aria-label={t("Локальное хранилище")}>
      <div className="settings-row sync-vault-row">
        <div className="sync-vault-info">
          <span className="settings-label">{t("Локальное хранилище")}</span>
          {vault ? (
            <>
              <span className="sync-vault-name">
                <FolderOpen size={16} aria-hidden="true" />
                <strong>{vault.name}</strong>
              </span>
              <span
                className="settings-description sync-vault-path"
                title={sourcePath}
              >
                {sourcePath}
              </span>
            </>
          ) : (
            <span className="settings-description">
              {t("Откройте локальное хранилище для подключения к серверу.")}
            </span>
          )}
        </div>
        {onChooseVault && (
          <button
            aria-label={t("Выбрать локальное хранилище")}
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => void run(onChooseVault)}
          >
            {t("Выбрать папку")}
          </button>
        )}
      </div>
      {onSwitchVault && knownVaults.length > 0 && (
        <Row label="Выбрать из недавних" description="">
          <PreferenceSelect
            label="Выбрать из недавних"
            value={vaultId ?? ""}
            disabled={busy}
            options={knownVaults.map((item) => [item.id, item.name] as const)}
            onChange={(id) => void run(() => onSwitchVault(id))}
          />
        </Row>
      )}
    </section>
  );
  if (!vaultId)
    return (
      <div className="sync-settings">
        {source}
        <p>{t("Откройте локальное хранилище для подключения к серверу.")}</p>
      </div>
    );
  return (
    <div className="sync-settings">
      <TransferStatus vaultId={vaultId} />
      {source}
      <details className="sync-help">
        <summary>{t("Как работает обмен")}</summary>
        <p>
          {t(
            "На сервер отправятся сохранённые файлы выбранной папки. Несохранённые заметки останутся в локальных черновиках.",
          )}
        </p>
        <p>
          {t(
            "Начальная передача выполняется явно. Автоматический двусторонний обмен пока недоступен. Несохранённый текст редактора не передаётся.",
          )}
        </p>
        <p>
          {t(
            "Для обмена открытой Markdown-заметкой используйте действие «Обменять заметку с сервером» в меню заметки.",
          )}
        </p>
        {status?.queue && (
          <p>
            {t(
              "После возобновления или разрешения повтора выполните обмен нужной заметкой. Окончательный отказ сервера не меняется повтором запроса.",
            )}
          </p>
        )}
      </details>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {status && (
        <Row as="div" label="Состояние обмена" description="">
          <p role="status" className="settings-value">
            {busy
              ? t(status.binding ? "Обмен" : "Подключение")
              : t(connectionPhase[status.phase])}
          </p>
        </Row>
      )}
      {status?.binding ? (
        <>
          <Row as="div" label="Подключение к серверу" description="">
            <p role="status" className="settings-value">
              {t("Подключено к серверу")}: {status.binding.server} —{" "}
              {status.binding.name}
            </p>
          </Row>
          {!status.credentialAvailable && (
            <p role="alert">
              {t(
                "Секрет устройства недоступен. Проверьте системное хранилище секретов или подключитесь заново.",
              )}
            </p>
          )}
          {status.connectionFailure &&
            (status.connectionFailure === "authentication" ||
              status.queue?.head?.failure !== status.connectionFailure) && (
              <p role="alert">
                {status.connectionFailure === "authentication"
                  ? t(
                      "Доступ устройства отклонён. Файлы и черновики сохранены. Проверьте доступ на сервере и подключитесь заново.",
                    )
                  : t(queueFailure[status.connectionFailure])}
              </p>
            )}
          <Row as="div" label="Операций в очереди" description="">
            <span className="settings-value">{status.pending}</span>
          </Row>
          {status.reconciliation && !status.reconciliation.complete && (
            <p>{t("Сверка ожидает продолжения. Повторите обмен заметкой.")}</p>
          )}
          {!!status.reconciliation?.issues.length && (
            <div role="alert" className="form-error">
              <p>{t("Результаты сверки требуют проверки")}</p>
              <ul>
                {status.reconciliation.issues.map((issue, index) => (
                  <li key={`${issue.path}:${index}`}>
                    {issue.path} — {reconciliationReason(issue.reason)}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {status.scanError && (
            <p role="alert">
              {t(
                "Не удалось проверить сохранённые файлы. Проверьте доступ к папке; проверка повторится автоматически.",
              )}
            </p>
          )}
          {!!status.scan?.settling && (
            <p>{t("Ожидаем завершения записи файлов другим приложением.")}</p>
          )}
          {!!status.scan?.issues.length && (
            <div className="form-error" role="alert">
              <p>
                {t(
                  "Некоторые внешние изменения требуют проверки. Файлы не заменены и не удалены.",
                )}
              </p>
              <ul>
                {status.scan.issues.map((issue) => (
                  <li key={issue.path}>
                    {issue.path} —{" "}
                    {t(
                      {
                        missing: "Файл отсутствует",
                        unreadable: "Не удалось прочитать файл",
                        untracked: "Файл ещё не связан с серверной версией",
                        unsupported: "Неподдерживаемый текстовый формат",
                        ambiguous: "Неоднозначный путь файла",
                      }[issue.kind],
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {status.queue && (
            <section>
              {!!status.queue.held && (
                <p role="alert">
                  {t("Версий для проверки")}: {status.queue.held}.{" "}
                  {t("Они сохранены отдельно и не отправляются автоматически.")}
                </p>
              )}
              <div className="settings-row sync-queue-row">
                <div className="sync-queue-info">
                  <span className="settings-label">{t("Очередь обмена")}</span>
                  <p
                    role="status"
                    className="settings-description sync-queue-status"
                  >
                    {status.queue.paused
                      ? t("Обмен приостановлен")
                      : t("Очередь готова к обмену")}
                    {status.queue.head && (
                      <> — {t(queuePhase[status.queue.head.phase])}</>
                    )}
                    {status.queue.head?.failure && (
                      <>. {t(queueFailure[status.queue.head.failure])}</>
                    )}
                    {status.queue.head?.nextAttemptAt && (
                      <>
                        . {t("Повтор доступен после")}:{" "}
                        {new Date(
                          status.queue.head.nextAttemptAt,
                        ).toLocaleTimeString()}
                      </>
                    )}
                  </p>
                </div>
                <div className="sync-queue-actions">
                  <button
                    aria-label={t(
                      status.queue.paused
                        ? "Возобновить обмен"
                        : "Приостановить обмен",
                    )}
                    className="button secondary"
                    disabled={busy}
                    onClick={() =>
                      void run(() =>
                        syncApi.queueControl(
                          vaultId,
                          status.queue?.paused ? "resume" : "pause",
                        ),
                      )
                    }
                  >
                    {status.queue.paused ? (
                      <Play size={14} aria-hidden="true" />
                    ) : (
                      <Pause size={14} aria-hidden="true" />
                    )}
                    {status.queue.paused
                      ? t("Возобновить")
                      : t("Приостановить")}
                  </button>
                  <button
                    aria-label={t("Разрешить повтор сейчас")}
                    className="button secondary"
                    disabled={
                      busy ||
                      status.queue.paused ||
                      !status.queue.head ||
                      ["sending", "conflict"].includes(status.queue.head.phase)
                    }
                    onClick={() =>
                      void run(() => syncApi.queueControl(vaultId, "retry"))
                    }
                  >
                    <RotateCw size={14} aria-hidden="true" />
                    {t("Разрешить повтор")}
                  </button>
                </div>
              </div>
            </section>
          )}
          {status.initialUploadPending && (
            <button
              className="button secondary"
              disabled={busy || !status.credentialAvailable}
              onClick={() =>
                void run(async () =>
                  completed(await syncApi.initialRetry(vaultId)),
                )
              }
            >
              {t("Продолжить передачу сохранённого снимка")}
            </button>
          )}
          <section>
            <Row
              as="div"
              label="Скачать серверное хранилище в новую папку"
              description="Откройте скачанную папку через меню хранилища. Текущие заметки остаются открытыми."
            >
              <div className="sync-download-controls">
                <input
                  type="text"
                  aria-label={t("Имя новой локальной папки")}
                  placeholder={t("Имя новой папки")}
                  value={folder}
                  disabled={busy}
                  onChange={(event) => setFolder(event.target.value)}
                />
                <button
                  aria-label={t("Скачать серверное хранилище в новую папку")}
                  type="button"
                  className="button secondary"
                  disabled={
                    busy ||
                    !folder.trim() ||
                    !status.credentialAvailable ||
                    status.initialUploadPending
                  }
                  onClick={() =>
                    void run(async () => {
                      const parent = await api.chooseVaultParent();
                      if (!parent || !current()) return;
                      completed(
                        await syncApi.initialDownload({
                          vaultId,
                          parent,
                          name: folder,
                        }),
                      );
                    })
                  }
                >
                  <Download size={14} aria-hidden="true" />
                  {t("Скачать")}
                </button>
              </div>
            </Row>
          </section>
          <Row
            as="div"
            label="Подключение к серверу"
            description="Отключение сохраняет локальные файлы и очередь. Для отзыва устройства используйте управление устройствами на сервере."
          >
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => void run(() => syncApi.disconnect(vaultId))}
            >
              {t("Отключить от сервера")}
            </button>
          </Row>
        </>
      ) : (
        <form
          className="sync-connection-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              if (!selected) {
                const rows = await syncApi.vaults({
                  server,
                  username,
                  password,
                  rememberPassword,
                });
                if (!current()) return;
                rememberLogin();
                setVaults(rows);
                setSelected(rows[0]?.id ?? "");
                if (!rows.length)
                  setError(t("На сервере нет доступных хранилищ."));
              } else {
                {
                  const result = await syncApi.connect({
                    vaultId,
                    server,
                    username,
                    password,
                    rememberPassword,
                    remoteVault: selected,
                    label,
                  });
                  if (current()) rememberLogin();
                  if (current() && result.warning) setError(t(result.warning));
                  if (current()) setPassword("");
                }
              }
            });
          }}
        >
          <Row label="Адрес сервера" description="">
            <input
              type="url"
              required
              value={server}
              disabled={busy}
              placeholder="https://"
              onChange={(event) => {
                setServer(event.target.value);
                reset();
              }}
            />
          </Row>
          <Row label="Имя пользователя" description="">
            <input
              type="text"
              required
              name="username"
              autoComplete="username"
              value={username}
              disabled={busy}
              onChange={(event) => {
                setUsername(event.target.value);
                reset();
              }}
            />
          </Row>
          <Row
            label="Пароль владельца сервера"
            description={
              savedLogin ? "Пароль сохранён в системном хранилище" : ""
            }
          >
            <input
              type="password"
              required={!savedLogin}
              name="password"
              autoComplete="current-password"
              value={password}
              placeholder={
                savedLogin
                  ? t("Пароль сохранён в системном хранилище")
                  : undefined
              }
              disabled={busy}
              onChange={(event) => {
                setPassword(event.target.value);
                reset();
              }}
            />
          </Row>
          <Row label="Запомнить пароль в системном хранилище" description="">
            <input
              type="checkbox"
              role="switch"
              checked={rememberPassword}
              disabled={busy}
              onChange={(event) => setRememberPassword(event.target.checked)}
            />
          </Row>
          {savedLogin && (
            <Row as="div" label="Забыть сохранённый пароль" description="">
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await syncApi.forgetLogin(server, username);
                    if (!current()) return;
                    setSavedLogin(false);
                    const next = { server, username, rememberPassword: false };
                    localStorage.setItem(
                      loginPreferenceKey,
                      JSON.stringify(next),
                    );
                    setLoginPreference(next);
                    setRememberPassword(false);
                  })
                }
              >
                {t("Забыть сохранённый пароль")}
              </button>
            </Row>
          )}
          <Row label="Название устройства" description="">
            <input
              type="text"
              required
              maxLength={128}
              value={label}
              disabled={busy}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Row>
          <section>
            <Row label="Название нового серверного хранилища" description="">
              <input
                type="text"
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </Row>
            <Row
              as="div"
              label="Загрузить выбранную папку"
              description="На сервер отправятся сохранённые файлы выбранной папки. Несохранённые заметки останутся в локальных черновиках."
            >
              <button
                aria-label={t(
                  "Загрузить локальное хранилище в новое серверное",
                )}
                type="button"
                className="button secondary"
                disabled={
                  busy ||
                  status === null ||
                  !name.trim() ||
                  !server ||
                  !username ||
                  (!password && !savedLogin) ||
                  !label.trim()
                }
                onClick={() =>
                  void run(async () => {
                    {
                      completed(
                        await syncApi.initialUpload({
                          vaultId,
                          server,
                          username,
                          password,
                          rememberPassword,
                          label,
                          name,
                        }),
                      );
                      if (current()) rememberLogin();
                      if (current()) setPassword("");
                    }
                  })
                }
              >
                {t("Загрузить")}
              </button>
            </Row>
          </section>
          {vaults.length > 0 && (
            <Row label="Серверное хранилище" description="">
              <PreferenceSelect
                label="Серверное хранилище"
                value={selected}
                disabled={busy}
                onChange={setSelected}
                options={vaults.map((vault) => [vault.id, vault.name] as const)}
              />
            </Row>
          )}
          <Row
            as="div"
            label="Или открыть существующее серверное хранилище"
            description=""
          >
            <button
              className="button secondary"
              disabled={busy || status === null}
            >
              {busy
                ? t("Подключение…")
                : selected
                  ? t("Подключить хранилище")
                  : t("Получить список хранилищ")}
            </button>
          </Row>
        </form>
      )}
      {busy && (
        <p aria-live="polite">
          {t(
            "Выполняется действие. Не закрывайте приложение до завершения передачи.",
          )}
        </p>
      )}
      {initial && (
        <div role="status">
          <p>
            {t("Начальная передача завершена. Файлов")}: {initial.files}
          </p>
          {initial.path && (
            <>
              <p>{initial.path}</p>
              <p>
                {t(
                  "Откройте скачанную папку через меню хранилища. Текущие заметки остаются открытыми.",
                )}
              </p>
            </>
          )}
          {downloadedPath && onSwitchVault && (
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => void run(() => onSwitchVault(downloadedPath))}
            >
              {t("Открыть скачанное хранилище")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
