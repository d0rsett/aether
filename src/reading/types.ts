import { type RenderNode } from "../services/api";
import type { NotePreviews } from "../services/notePreviews";
import type { ServiceApi } from "../services/contracts";

export interface RenderContext {
  externalMedia?: (
    target: string,
    kind: "image" | "audio" | "video" | "pdf",
    signal: AbortSignal,
  ) => Promise<{ mime: string; data: string }>;
  openExternal?: ServiceApi["openExternal"];
  notes?: Pick<
    ServiceApi,
    "resolve" | "documentLink" | "read" | "renderFragment"
  >;
  attachmentsFor?: (path: string) => RenderContext["attachments"];
  onLink?: (target: string, wiki: boolean) => void;
  attachments?: {
    image: (target: string, wiki: boolean) => Promise<string>;
    media: (
      target: string,
      wiki: boolean,
    ) => Promise<{ mime: string; data: string }>;
  };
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
