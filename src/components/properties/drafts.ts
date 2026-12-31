import type { PropertyType } from "../../editor/properties";
export const invalidDrafts = new Map<
  string,
  {
    text: string;
    error: string;
  }
>();
export type NewPropertyDraft = {
  name: string;
  type: PropertyType;
  value: string;
  checked: boolean;
};
const newPropertyDrafts = new Map<string, NewPropertyDraft>();
export const emptyPropertyDraft = (): NewPropertyDraft => ({
  name: "",
  type: "text",
  value: "",
  checked: false,
});

const listeners = new Set<() => void>();
export function subscribeToDrafts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function readDraft(key: string) {
  return newPropertyDrafts.get(key);
}
export function writeDraft(key: string, draft?: NewPropertyDraft) {
  if (draft) newPropertyDrafts.set(key, draft);
  else newPropertyDrafts.delete(key);
  for (const listener of listeners) listener();
}
