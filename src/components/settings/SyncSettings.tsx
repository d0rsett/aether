import { useEffect, useRef, useState } from "react";
import {
  errorMessage,
  syncApi,
  type RemoteVault,
  type SyncStatus,
} from "../../services/api";
import { t } from "../../i18n";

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
  if (!vaultId)
    return (
      <p>{t("Откройте локальное хранилище для подключения к серверу.")}</p>
    );
  return (
    <div className="sync-settings">
      <p>
        {t(
          "Подключение подготавливает хранилище к обмену. Передача файлов пока недоступна.",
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
    </div>
  );
}
