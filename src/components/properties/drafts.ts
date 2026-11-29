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
export const newPropertyDrafts = new Map<string, NewPropertyDraft>();
export const emptyPropertyDraft = (): NewPropertyDraft => ({
  name: "",
  type: "text",
  value: "",
  checked: false,
});
