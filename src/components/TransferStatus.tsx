import { useSyncExternalStore } from "react";
import { transferStatus } from "../services/transferStatus";
import { t } from "../i18n";
export function TransferStatus({ vaultId }: { vaultId?: string }) {
  const state = useSyncExternalStore(transferStatus.subscribe, () =>
    vaultId ? transferStatus.get(vaultId) : undefined,
  );
  if (!state) return null;
  return (
    <span role="status" aria-live="polite">
      {state.phase === "active"
        ? t("Выполняется обмен…")
        : state.phase === "error"
          ? t("Ошибка обмена")
          : `${t("Передача завершена")}: ${state.files ?? 0}`}
    </span>
  );
}
