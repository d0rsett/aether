import { type RenderNode } from "../services/api";
import type { NotePreviews } from "../services/notePreviews";

export interface RenderContext {
  textOnly?: boolean;
  tableFor?: (node: RenderNode) => RenderContext["table"];
  onFootnote?: (target: string, back: boolean, from: number) => void;
  table?: {
    source: string;
    version?: number;
    apply: (value: string) => void;
    onHistory?: (redo: boolean) => void;
  };
  theme?: string;
  vaultId: string;
  path: string;
  onWiki: (target: string) => void;
  onError: (message: string) => void;
  onTask?: (node: RenderNode) => void;
  previews?: NotePreviews;
  embedChain?: readonly string[];
  onNavigate?: (source: string, target: string) => void;
}
