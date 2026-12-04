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
  useEffect(() => {
    mounted.current = true;
    if (vaultId)
      void syncApi
        .status(vaultId)
        .then((value) => {
          if (mounted.current) setStatus(value);
        })
        .catch((failure) => {
          if (mounted.current) setError(errorMessage(failure));
        });
    return () => {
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
      if (mounted.current) setError(errorMessage(failure));
    } finally {
      if (vaultId) {
        try {
          const value = await syncApi.status(vaultId);
          if (mounted.current) setStatus(value);
        } catch (failure) {
          if (mounted.current) setError(errorMessage(failure));
        }
      }
      if (mounted.current) setBusy(false);
    }
  };
  const reset = () => {
    setVaults([]);
    setSelected("");
  };
  const completed = (result: InitialResult) => {
    if (!mounted.current) return;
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
          <p>
            {t("Операций в очереди")}: {status.pending}
          </p>
          {status.queue && (
            <div className="sync-initial">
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
                  if (!parent || !mounted.current) return;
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
                if (!mounted.current) return;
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
                  if (mounted.current && result.warning)
                    setError(t(result.warning));
                } finally {
                  if (mounted.current) setPassword("");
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
                    if (mounted.current) setPassword("");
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
