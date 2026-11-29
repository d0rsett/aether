import { type PropertyAction } from "../../editor/properties";
export type PropertyApply = (
  action: PropertyAction,
  expected: string,
  done: (error?: string) => void,
) => void;
