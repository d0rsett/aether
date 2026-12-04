import { useEffect, useRef, useState } from "react";
import {
  errorMessage,
  api,
  syncApi,
  type RemoteVault,
  type SyncStatus,
  type InitialResult,
} from "../../services/api";
import { t } from "../../i18n";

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

export function SyncSettings({ vaultId }: { vaultId?: string }) {
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [server, setServer] = useState("");
  const [username, setUsername] = useState("");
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
  if (!vaultId)
    return (
      <p>{t("Откройте локальное хранилище для подключения к серверу.")}</p>
    );
  return (
    <div className="sync-settings">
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
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {status && (
        <p role="status">
          {busy
            ? t(status.binding ? "Обмен" : "Подключение")
            : t(connectionPhase[status.phase])}
        </p>
      )}
      {status?.binding ? (
        <>
          <p role="status">
            {t("Подключено к серверу")}: {status.binding.server} —{" "}
            {status.binding.name}
          </p>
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
          <p>
            {t("Операций в очереди")}: {status.pending}
          </p>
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
            <div className="sync-initial">
              {!!status.queue.held && (
                <p role="alert">
                  {t("Версий для проверки")}: {status.queue.held}.{" "}
                  {t("Они сохранены отдельно и не отправляются автоматически.")}
                </p>
              )}
              <p role="status">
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
              <button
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
                {status.queue.paused
                  ? t("Возобновить обмен")
                  : t("Приостановить обмен")}
              </button>
              <button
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
                {t("Разрешить повтор сейчас")}
              </button>
              <p>
                {t(
                  "После возобновления или разрешения повтора выполните обмен нужной заметкой. Окончательный отказ сервера не меняется повтором запроса.",
                )}
              </p>
            </div>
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
          <div className="sync-initial">
            <label>
              {t("Имя новой локальной папки")}
              <input
                value={folder}
                disabled={busy}
                onChange={(event) => setFolder(event.target.value)}
              />
            </label>
            <button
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
              {t("Скачать серверное хранилище в новую папку")}
            </button>
          </div>
          <p>
            {t(
              "Отключение сохраняет локальные файлы и очередь. Для отзыва устройства используйте управление устройствами на сервере.",
            )}
          </p>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => void run(() => syncApi.disconnect(vaultId))}
          >
            {t("Отключить от сервера")}
          </button>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              if (!selected) {
                const rows = await syncApi.vaults({
                  server,
                  username,
                  password,
                });
                if (!current()) return;
                setVaults(rows);
                setSelected(rows[0]?.id ?? "");
                if (!rows.length)
                  setError(t("На сервере нет доступных хранилищ."));
              } else {
                try {
                  const result = await syncApi.connect({
                    vaultId,
                    server,
                    username,
                    password,
                    remoteVault: selected,
                    label,
                  });
                  if (current() && result.warning) setError(t(result.warning));
                } finally {
                  if (current()) setPassword("");
                }
              }
            });
          }}
        >
          <label>
            {t("Адрес сервера")}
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
          </label>
          <label>
            {t("Имя пользователя")}
            <input
              required
              autoComplete="off"
              value={username}
              disabled={busy}
              onChange={(event) => {
                setUsername(event.target.value);
                reset();
              }}
            />
          </label>
          <label>
            {t("Пароль владельца сервера")}
            <input
              type="password"
              required
              autoComplete="off"
              value={password}
              disabled={busy}
              onChange={(event) => {
                setPassword(event.target.value);
                reset();
              }}
            />
          </label>
          <label>
            {t("Название устройства")}
            <input
              required
              maxLength={128}
              value={label}
              disabled={busy}
              onChange={(event) => setLabel(event.target.value)}
            />
          </label>
          <div className="sync-initial">
            <label>
              {t("Название нового серверного хранилища")}
              <input
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="button secondary"
              disabled={
                busy ||
                status === null ||
                !name.trim() ||
                !server ||
                !username ||
                !password ||
                !label.trim()
              }
              onClick={() =>
                void run(async () => {
                  try {
                    completed(
                      await syncApi.initialUpload({
                        vaultId,
                        server,
                        username,
                        password,
                        label,
                        name,
                      }),
                    );
                  } finally {
                    if (current()) setPassword("");
                  }
                })
              }
            >
              {t("Загрузить локальное хранилище в новое серверное")}
            </button>
          </div>
          {vaults.length > 0 && (
            <label>
              {t("Серверное хранилище")}
              <select
                value={selected}
                disabled={busy}
                onChange={(event) => setSelected(event.target.value)}
              >
                {vaults.map((vault) => (
                  <option key={vault.id} value={vault.id}>
                    {vault.name}
                  </option>
                ))}
              </select>
            </label>
          )}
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
        </div>
      )}
    </div>
  );
}
