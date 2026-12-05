import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { SyncConflictDialog } from "../src/components/SyncConflictDialog";
import type { SyncReview } from "../src/app/workspaceSync";

afterEach(cleanup);
beforeAll(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    },
  });
});
function review(common = true): SyncReview {
  const state = {
    kind: "live",
    fileId: "fil_synthetic",
    path: "A.md",
    revision: "2",
    sha256: "synthetic",
    byteLength: 6,
  } as const;
  return {
    vaultId: "vault",
    path: "A.md",
    id: "conflict",
    exchange: {
      note: { path: "A.md", content: "Local", revision: "hash" },
      applied: [],
      conflicts: [
        { id: "conflict", path: "A.md", server: state, hasDraft: false },
      ],
      warning: null,
    },
    versions: {
      retained: [],
      commonBase: common,
      baseText: common ? "Original" : null,
      baseIssue: common ? null : "missing",
      baseState: { ...state, revision: "1" },
      baseEpoch: "epoch",
      serverState: state,
      serverEpoch: "epoch",
      localRevision: "localhash",
      draftRevision: null,
      observedRevision: null,
      serverText: "Server",
      localText: "Local",
      draftText: null,
      observedText: null,
      canResolve: true,
    },
  };
}
it("shows the retained common base and exports it as a distinct version", async () => {
  const copy = vi.fn();
  render(
    <SyncConflictDialog
      review={review()}
      current="Current editor"
      busy={false}
      close={vi.fn()}
      resolve={vi.fn()}
      copy={copy}
    />,
  );
  expect(
    screen.getByLabelText<HTMLTextAreaElement>("Общая базовая версия").value,
  ).toBe("Original");
  const base = screen.getByLabelText("Общая базовая версия").closest("section");
  if (!base) throw new Error("Missing retained-base section");
  await userEvent.click(
    within(base).getByRole("button", {
      name: "Сохранить эту версию отдельным файлом",
    }),
  );
  expect(copy).toHaveBeenCalledWith("base");
});
it("offers two-way comparison when a common base is missing", () => {
  render(
    <SyncConflictDialog
      review={review(false)}
      current="Current editor"
      busy={false}
      close={vi.fn()}
      resolve={vi.fn()}
      copy={vi.fn()}
    />,
  );
  expect(screen.getByText(/Общая база недоступна/)).toBeTruthy();
  expect(screen.queryByLabelText("Общая базовая версия")).toBeNull();
  expect(
    screen.getByLabelText<HTMLTextAreaElement>("Серверная версия").value,
  ).toBe("Server");
  expect(
    screen.getByLabelText<HTMLTextAreaElement>("Сохранённая локальная версия")
      .value,
  ).toBe("Local");
});
it("reports a corrupt base while keeping intact versions and resolution available", () => {
  const value = review(false);
  value.versions.baseIssue = "corrupt";
  render(
    <SyncConflictDialog
      review={value}
      current="Current editor"
      busy={false}
      close={vi.fn()}
      resolve={vi.fn()}
      copy={vi.fn()}
    />,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Не удалось подтвердить базовую версию",
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Сохранить мой текст для отправки",
    }).disabled,
  ).toBe(false);
  expect(
    screen.getByLabelText<HTMLTextAreaElement>("Серверная версия").value,
  ).toBe("Server");
});
