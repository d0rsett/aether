export interface TransferStatus {
  phase: "active" | "complete" | "error";
  files?: number;
}
const states = new Map<string, TransferStatus>();
const listeners = new Set<() => void>();
export const transferStatus = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get(vault: string) {
    return states.get(vault);
  },
};
export async function trackTransfer<T extends { files: number }>(
  vault: string,
  action: () => Promise<T>,
): Promise<T> {
  const active: TransferStatus = { phase: "active" };
  const set = (status: TransferStatus) => {
    states.set(vault, status);
    listeners.forEach((listener) => listener());
  };
  set(active);
  try {
    const result = await action();
    if (states.get(vault) === active)
      set({ phase: "complete", files: result.files });
    return result;
  } catch (error) {
    if (states.get(vault) === active) set({ phase: "error" });
    throw error;
  }
}
