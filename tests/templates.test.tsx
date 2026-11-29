import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Templates } from "../src/components/Templates";
import { api } from "../src/services/api";
beforeEach(() => {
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
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("lists .markdown templates and expands the title without its extension", async () => {
  vi.spyOn(api, "templateFolder").mockResolvedValue("Templates");
  vi.spyOn(api, "list").mockResolvedValue([
    {
      name: "Daily.markdown",
      path: "Templates/Daily.markdown",
      isDirectory: false,
    },
  ]);
  vi.spyOn(api, "read").mockResolvedValue({
    path: "Templates/Daily.markdown",
    content: "# {{title}}",
    revision: "r1",
  });
  const insert = vi.fn();
  render(
    <Templates
      vaultId="test"
      path="Folder/Current.markdown"
      content="Draft"
      onInsert={insert}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Daily.markdown" }),
  );
  await waitFor(() => expect(insert).toHaveBeenCalledWith("# Current"));
});
it("keeps an explicitly chosen .markdown extension when saving a new template", async () => {
  vi.spyOn(api, "templateFolder").mockResolvedValue("Templates");
  vi.spyOn(api, "list").mockResolvedValue([]);
  const create = vi.spyOn(api, "create").mockResolvedValue({
    path: "Templates/New.markdown",
    content: "Draft",
    revision: "r1",
  });
  render(
    <Templates
      vaultId="test"
      path="Current.md"
      content="Draft"
      onInsert={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await waitFor(() => expect(api.list).toHaveBeenCalled());
  fireEvent.change(screen.getByLabelText("Имя шаблона"), {
    target: { value: "New.markdown" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Сохранить шаблон" }));
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith(
      "test",
      "Templates/New.markdown",
      "Draft",
    ),
  );
});

it("ignores a template loaded after switching the destination note", async () => {
  vi.spyOn(api, "templateFolder").mockResolvedValue("Templates");
  vi.spyOn(api, "list").mockResolvedValue([
    { name: "Daily.md", path: "Templates/Daily.md", isDirectory: false },
  ]);
  let finish!: (value: {
    path: string;
    content: string;
    revision: string;
  }) => void;
  vi.spyOn(api, "read").mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const insert = vi.fn(),
    close = vi.fn();
  const { rerender } = render(
    <Templates
      vaultId="test"
      path="Before.md"
      content="Draft"
      onInsert={insert}
      onClose={close}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Daily.md" }));
  rerender(
    <Templates
      vaultId="test"
      path="After.md"
      content="Other draft"
      onInsert={insert}
      onClose={close}
    />,
  );
  finish({
    path: "Templates/Daily.md",
    content: "# {{title}}",
    revision: "r1",
  });
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Daily.md" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  expect(insert).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
