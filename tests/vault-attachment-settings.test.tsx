import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VaultAttachmentSettings } from "../src/components/settings/VaultAttachmentSettings";
import type {
  PortableSettingsSnapshot,
  ServiceApi,
} from "../src/services/contracts";

afterEach(cleanup);
const initial: PortableSettingsSnapshot = {
  settings: {
    schemaVersion: 1,
    attachmentFolderPath: "Assets",
    useMarkdownLinks: false,
    newLinkFormat: "shortest",
  },
  revision: "a".repeat(64),
  source: "portable",
};
it("keeps edited settings on a revision conflict and retries the same expected revision", async () => {
  const services = {
    portableSettings: vi.fn().mockResolvedValue(initial),
    savePortableSettings: vi
      .fn()
      .mockRejectedValueOnce(new Error("Revision conflict"))
      .mockResolvedValueOnce("b".repeat(64)),
  };
  render(<VaultAttachmentSettings vaultId="v" services={services} />);
  const folder = await screen.findByRole("textbox", {
    name: "Общая папка вложений",
  });
  fireEvent.change(folder, { target: { value: "Shared" } });
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить для всех устройств" }),
  );
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Revision conflict",
  );
  expect((folder as HTMLInputElement).value).toBe("Shared");
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить для всех устройств" }),
  );
  await screen.findByText("Общие настройки сохранены.");
  expect(
    services.savePortableSettings.mock.calls.map((call) => call[2]),
  ).toEqual([initial.revision, initial.revision]);
});
it("ignores settings from a previous vault", async () => {
  let release: ((value: PortableSettingsSnapshot) => void) | undefined;
  const services: Pick<
    ServiceApi,
    "portableSettings" | "savePortableSettings"
  > = {
    portableSettings: vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<PortableSettingsSnapshot>((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValue({
        ...initial,
        settings: { ...initial.settings, attachmentFolderPath: "New vault" },
      }),
    savePortableSettings: vi.fn(),
  };
  const { rerender } = render(
    <VaultAttachmentSettings vaultId="old" services={services} />,
  );
  rerender(<VaultAttachmentSettings vaultId="new" services={services} />);
  await waitFor(() =>
    expect(
      (
        screen.getByRole("textbox", {
          name: "Общая папка вложений",
        }) as HTMLInputElement
      ).value,
    ).toBe("New vault"),
  );
  await act(async () => release?.(initial));
  expect(
    (
      screen.getByRole("textbox", {
        name: "Общая папка вложений",
      }) as HTMLInputElement
    ).value,
  ).toBe("New vault");
});
