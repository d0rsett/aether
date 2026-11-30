import type { KnowledgeEvent, Unsubscribe } from "./contracts";
import { desktopServices } from "./runtime";

/** Cleanup also handles disposal while native listener registration is pending. */
export function subscribeKnowledge(
  vaultId: string,
  onChange: (event: KnowledgeEvent) => void,
  onError: (error: unknown) => void,
): Unsubscribe {
  if (!desktopServices) return () => {};
  let disposed = false;
  let unlisten: Unsubscribe | undefined;
  void desktopServices
    .then(({ listenKnowledge }) =>
      listenKnowledge((event) => {
        if (!disposed && event.vaultId === vaultId) onChange(event);
      }),
    )
    .then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    })
    .catch((error) => {
      if (!disposed) onError(error);
    });
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = undefined;
  };
}
