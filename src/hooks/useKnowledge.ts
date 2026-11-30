import { useEffect, useState } from "react";
import { subscribeKnowledge } from "../services/events";
import { capabilities } from "../services/environment";
import {
  api,
  errorMessage,
  type IndexStatus,
  type Inspection,
} from "../services/api";

export function useKnowledge(
  vaultId: string | undefined,
  path: string | undefined,
  revision: string | undefined,
) {
  const [status, setStatus] = useState<IndexStatus | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setStatus(null);
    setError("");
    if (!capabilities.vaultAccess || !vaultId) return;
    let disposed = false;
    const unlisten = subscribeKnowledge(
      vaultId,
      (event) => {
        setStatus((previous) =>
          previous && previous.revision > event.status.revision
            ? previous
            : event.status,
        );
      },
      (error) => setError(errorMessage(error)),
    );
    void api
      .indexStatus(vaultId)
      .then((value) => {
        if (!disposed)
          setStatus((previous) =>
            previous && previous.revision > value.revision ? previous : value,
          );
      })
      .catch((e) => {
        if (!disposed) setError(errorMessage(e));
      });
    return () => {
      disposed = true;
      unlisten();
    };
  }, [vaultId]);
  useEffect(() => {
    setInspection(null);
    if (!vaultId || !path || status?.running) return;
    let disposed = false;
    void api
      .inspect(vaultId, path)
      .then((value) => {
        if (!disposed) {
          setInspection(value);
          setError("");
        }
      })
      .catch((e) => {
        if (!disposed) setError(errorMessage(e));
      });
    return () => {
      disposed = true;
    };
  }, [vaultId, path, revision, status?.revision, status?.running]);
  return { status, inspection, error };
}
