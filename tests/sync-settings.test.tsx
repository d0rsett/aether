import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SyncSettings } from "../src/components/settings/SyncSettings";
import { syncApi, type SyncStatus } from "../src/services/api";
import { setLocale } from "../src/i18n";
const disconnected: SyncStatus = {
  binding: null,
  pending: 0,
  credentialAvailable: false,
  initialUploadPending: false,
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setLocale("ru");
});
it("lists vaults, connects the chosen vault and clears the password on a failed registration", async () => {
  vi.spyOn(syncApi, "status").mockResolvedValue(disconnected);
  const list = vi
    .spyOn(syncApi, "vaults")
    .mockResolvedValue([{ id: "remote", name: "Remote", epoch: "epoch" }]);
  const connect = vi
    .spyOn(syncApi, "connect")
    .mockRejectedValue(new Error("Synthetic denied"));
  render(<SyncSettings vaultId="local" />);
  await userEvent.type(
    screen.getByLabelText("Адрес сервера"),
    "https://server.example.test",
  );
  await userEvent.type(screen.getByLabelText("Имя пользователя"), "owner");
  await userEvent.type(
    screen.getByLabelText("Пароль владельца сервера"),
    "private password",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Получить список хранилищ" }),
  );
  expect(list).toHaveBeenCalledWith({
    server: "https://server.example.test",
    username: "owner",
    password: "private password",
  });
  await userEvent.click(
    await screen.findByRole("button", { name: "Подключить хранилище" }),
  );
  await screen.findByRole("alert");
  expect(connect).toHaveBeenCalledWith(
    expect.objectContaining({ vaultId: "local", remoteVault: "remote" }),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("Пароль владельца сервера").value,
  ).toBe("");
});
it("ignores late status after unmount and shows unavailable credential recovery", async () => {
  let release: (status: SyncStatus) => void = () => {};
  vi.spyOn(syncApi, "status").mockReturnValue(
    new Promise((done) => {
      release = done;
    }),
  );
  const view = render(<SyncSettings vaultId="first" />);
  view.unmount();
  release(disconnected);
  vi.spyOn(syncApi, "status").mockResolvedValue({
    binding: {
      id: "id",
      localPath: "local",
      folderIdentity: "folder",
      server: "https://server.test",
      name: "Remote",
      ownerId: "owner",
      deviceId: "device",
      vaultId: "remote",
      epoch: "epoch",
      connected: true,
    },
    pending: 2,
    credentialAvailable: false,
    initialUploadPending: false,
  });
  vi.spyOn(syncApi, "disconnect").mockResolvedValue();
  render(<SyncSettings vaultId="second" />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Секрет устройства недоступен",
  );
  await userEvent.click(
    screen.getByRole("button", { name: "Отключить от сервера" }),
  );
  await waitFor(() =>
    expect(syncApi.disconnect).toHaveBeenCalledWith("second"),
  );
});

it("uploads explicitly, clears the password, and reports the file count", async () => {
  vi.spyOn(syncApi, "status").mockResolvedValue(disconnected);
  const upload = vi
    .spyOn(syncApi, "initialUpload")
    .mockResolvedValue({ files: 2, path: null, warning: null });
  render(<SyncSettings vaultId="local" />);
  await userEvent.type(
    screen.getByLabelText("Адрес сервера"),
    "https://server.example.test",
  );
  await userEvent.type(screen.getByLabelText("Имя пользователя"), "owner");
  await userEvent.type(
    screen.getByLabelText("Пароль владельца сервера"),
    "synthetic password",
  );
  await userEvent.type(
    screen.getByLabelText("Название нового серверного хранилища"),
    "New remote",
  );
  await userEvent.click(
    screen.getByRole("button", {
      name: "Загрузить локальное хранилище в новое серверное",
    }),
  );
  await screen.findByText("Начальная передача завершена. Файлов: 2");
  expect(upload).toHaveBeenCalledWith(
    expect.objectContaining({
      vaultId: "local",
      name: "New remote",
      password: "synthetic password",
    }),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("Пароль владельца сервера").value,
  ).toBe("");
});
