import type { GroupId } from "../workspace/groups";
import type { VaultInfo, AnchorLocation } from "../services/api";
import type { Workspace } from "../workspace/model";

export interface Question {
  title: string;
  description?: string;
  initial?: string;
  label?: string;
  dangerous?: boolean;
}

export type Ask = (question: Question) => Promise<string | null>;

export interface WorkspaceSnapshot {
  workspace: Workspace;
  vault: VaultInfo | null;
}

export type WorkspaceTask = (
  action: () => Promise<void>,
  quiet?: boolean,
) => Promise<boolean>;

export type NavigationRequest = AnchorLocation & {
  path: string;
  id: number;
  group?: GroupId;
};
export interface TitleFocus {
  path: string;
  id: number;
}
