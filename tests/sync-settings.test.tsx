import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SyncSettings } from "../src/components/settings/SyncSettings";
import { syncApi, type SyncStatus } from "../src/services/api";
import { setLocale } from "../src/i18n";
const disconnected: SyncStatus = {
  connectionFailure: null,
  phase: "local",
  reconciliation: null,
  scan: null,
  scanError: false,
  queue: null,
  binding: null,
  pending: 0,
  credentialAvailable: false,
  initialUploadPending: false,
};
beforeEach(() => {
  localStorage.removeItem("aether.sync.login.v1");
  vi.spyOn(syncApi, "savedLogin").mockResolvedValue(false);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setLocale("ru");
  localStorage.removeItem("aether.sync.login.v1");
});

it("chooses a source vault without losing the server login fields", async () => {
  vi.spyOn(syncApi, "status").mockResolvedValue(disconnected);
  const choose = vi.fn(async () => {});
  const view = render(<SyncSettings onChooseVault={choose} />);
  await userEvent.click(
    screen.getByRole("button", { name: "Выбрать локальное хранилище" }),
  );
  expect(choose).toHaveBeenCalledOnce();
  view.rerender(
    <SyncSettings
      vaultId="first"
      vault={{ id: "first", name: "First", path: "C:/synthetic/First" }}
      onChooseVault={choose}
    />,
  );
  await userEvent.type(
    screen.getByLabelText("Адрес сервера"),
    "https://synthetic.test",
  );
  await userEvent.type(
    screen.getByLabelText("Имя пользователя", { exact: true }),
    "owner",
  );
  await userEvent.type(
    screen.getByLabelText("Пароль владельца сервера"),
    "synthetic-password",
  );
  view.rerender(
    <SyncSettings
      vaultId="second"
      vault={{ id: "second", name: "Second", path: "C:/synthetic/Second" }}
      onChooseVault={choose}
    />,
  );
  expect(screen.getByLabelText("Адрес сервера")).toHaveProperty(
    "value",
    "https://synthetic.test",
  );
  expect(screen.getByLabelText("Пароль владельца сервера")).toHaveProperty(
    "value",
    "synthetic-password",
  );
  expect(screen.getByText("C:/synthetic/Second")).toBeTruthy();
  expect(
    screen.getByLabelText("Название нового серверного хранилища"),
  ).toHaveProperty("value", "Second");
});

it.each([
  ["local", "Локально"],
  ["connecting", "Подключение"],
  ["syncing", "Обмен"],
  ["ready", "Готово к обмену"],
  ["offline", "Нет сети"],
  ["paused", "Пауза"],
  ["conflict", "Конфликт"],
  ["error", "Ошибка"],
] as const)("shows the %s connection phase", async (phase, label) => {
  vi.spyOn(syncApi, "status").mockResolvedValue({ ...disconnected, phase });
  render(<SyncSettings vaultId="local" />);
  expect(await screen.findByText(label, { exact: true })).toBeTruthy();
});

it("keeps recovery issues and held versions visible with human explanations", async () => {
  vi.spyOn(syncApi, "status").mockResolvedValue({
    ...disconnected,
    phase: "conflict",
    credentialAvailable: true,
    pending: 2,
    binding: {
      id: "id",
      localPath: "local",
      folderIdentity: "folder",
      server: "https://synthetic.test",
      ownerId: "owner",
      deviceId: "device",
      vaultId: "remote",
      epoch: "epoch",
      name: "Synthetic",
      connected: true,
    },
    queue: { held: 3, paused: false, pending: 2, prepared: 0, head: null },
    reconciliation: {
      runId: "run",
      epochChanged: true,
      complete: false,
      remaining: 1,
      issues: [
        { path: "Local.md", reason: "missing_server_file" },
        { path: "Unknown.md", reason: "untracked_server_file" },
      ],
    },
  });
  render(<SyncSettings vaultId="local" />);
  expect(await screen.findByText(/Версий для проверки/)).toBeTruthy();
  expect(
    screen.getByText("Операций в очереди").closest(".settings-row")
      ?.textContent,
  ).toContain("2");
  expect(screen.getByText(/Сверка ожидает продолжения/)).toBeTruthy();
  expect(
    screen.getByText(/Local.md — Файл отсутствует в серверном снимке/),
  ).toBeTruthy();
  expect(
    screen.getByText(/Unknown.md — Серверный файл не сопоставлен/),
  ).toBeTruthy();
});

it("ignores a completed queue action from a prior vault generation", async () => {
  const connected: SyncStatus = {
    ...disconnected,
    phase: "ready",
    credentialAvailable: true,
    binding: {
      id: "id",
      localPath: "first",
      folderIdentity: "folder",
      server: "https://synthetic.test",
      ownerId: "owner",
      deviceId: "device",
      vaultId: "remote",
      epoch: "epoch",
      name: "Synthetic",
      connected: true,
    },
    queue: { held: 0, paused: false, pending: 0, prepared: 0, head: null },
  };
  vi.spyOn(syncApi, "status").mockImplementation(async (id) =>
    id === "first" ? connected : disconnected,
  );
  let release: () => void = () => {};
  vi.spyOn(syncApi, "queueControl").mockImplementation(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const view = render(<SyncSettings vaultId="first" />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Приостановить обмен" }),
  );
  view.rerender(<SyncSettings vaultId="second" />);
  await screen.findByText("Локально", { exact: true });
  await act(async () => {
    release();
  });
  expect(screen.queryByText(/Подключено к серверу/)).toBeNull();
  expect(screen.getByText("Локально", { exact: true })).toBeTruthy();
});

it("polls scan status without overlapping requests and ignores the prior vault response", async () => {
  vi.useFakeTimers();
  let release: (status: SyncStatus) => void = () => {};
  const status = vi.spyOn(syncApi, "status").mockImplementation(async (id) => {
    if (id === "first")
      return new Promise((done) => {
        release = done;
      });
    return disconnected;
  });
  const view = render(<SyncSettings vaultId="first" />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(status).toHaveBeenCalledTimes(1);
  view.rerender(<SyncSettings vaultId="second" />);
  await act(async () => {
    release({ ...disconnected, scanError: true });
  });
  expect(
    screen.queryByText(/Не удалось проверить сохранённые файлы/),
  ).toBeNull();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(status).toHaveBeenCalledTimes(3);
  view.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(status).toHaveBeenCalledTimes(3);
});

it.each([
  ["missing", "Missing.md", "Файл отсутствует", "ru"],
  ["untracked", "New.md", "Файл ещё не связан с серверной версией", "ru"],
  ["untracked", "New.md", "File is not linked to a server version yet", "en"],
] as const)(
  "explains %s scan issues in %s without claiming text is corrupt",
  async (kind, path, label, locale) => {
    setLocale(locale);
    vi.spyOn(syncApi, "status").mockResolvedValue({
      ...disconnected,
      binding: {
        id: "id",
        localPath: "local",
        folderIdentity: "folder",
        server: "https://synthetic.test",
        ownerId: "owner",
        deviceId: "device",
        vaultId: "remote",
        epoch: "epoch",
        name: "Synthetic",
        connected: true,
      },
      credentialAvailable: true,
      scan: {
        captured: 0,
        settling: 0,
        issues: [{ path, kind }],
      },
    });
    render(<SyncSettings vaultId="local" />);
    expect((await screen.findByRole("alert")).textContent).toContain(
      `${path} — ${label}`,
    );
  },
);

it("pauses, resumes and permits a manual retry without sending a note implicitly", async () => {
  let paused = false;
  vi.spyOn(syncApi, "status").mockImplementation(async () => ({
    ...disconnected,
    credentialAvailable: true,
    binding: {
      id: "synthetic",
      localPath: "local",
      folderIdentity: "folder",
      server: "https://synthetic.test",
      ownerId: "owner",
      deviceId: "device",
      vaultId: "remote",
      epoch: "epoch",
      name: "Synthetic",
      connected: true,
    },
    pending: 2,
    queue: {
      held: 0,
      paused,
      prepared: 1,
      pending: 1,
      head: {
        operationId: "operation",
        phase: "unknown",
        attempts: 2,
        nextAttemptAt: null,
        failure: "temporary",
      },
    },
  }));
  const control = vi
    .spyOn(syncApi, "queueControl")
    .mockImplementation(async (_, action) => {
      if (action !== "retry") paused = action === "pause";
    });
  const note = vi.spyOn(syncApi, "note");
  render(<SyncSettings vaultId="local" />);
  await userEvent.click(
    await screen.findByRole("button", { name: "Приостановить обмен" }),
  );
  expect(
    (
      screen.getByRole("button", {
        name: "Разрешить повтор сейчас",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  await userEvent.click(
    await screen.findByRole("button", { name: "Возобновить обмен" }),
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Разрешить повтор сейчас" }),
  );
  expect(control.mock.calls).toEqual([
    ["local", "pause"],
    ["local", "resume"],
    ["local", "retry"],
  ]);
  expect(note).not.toHaveBeenCalled();
});
it("keeps the password when server registration fails", async () => {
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
    rememberPassword: true,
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
  ).toBe("private password");
});
it("reuses a saved system credential without putting a password into preferences", async () => {
  localStorage.setItem(
    "aether.sync.login.v1",
    JSON.stringify({
      server: "https://saved.example.test",
      username: "owner",
      rememberPassword: true,
    }),
  );
  vi.spyOn(syncApi, "status").mockResolvedValue(disconnected);
  vi.mocked(syncApi.savedLogin).mockResolvedValue(true);
  const list = vi.spyOn(syncApi, "vaults").mockResolvedValue([]);
  const forget = vi.spyOn(syncApi, "forgetLogin").mockResolvedValue();
  render(<SyncSettings vaultId="local" />);
  await screen.findByPlaceholderText("Пароль сохранён в системном хранилище");
  await userEvent.click(
    screen.getByRole("button", { name: "Получить список хранилищ" }),
  );
  expect(list).toHaveBeenCalledWith({
    server: "https://saved.example.test",
    username: "owner",
    password: "",
    rememberPassword: true,
  });
  expect(
    JSON.parse(localStorage.getItem("aether.sync.login.v1") ?? "null"),
  ).not.toHaveProperty("password");
  await userEvent.click(
    screen.getByRole("button", { name: "Забыть сохранённый пароль" }),
  );
  expect(forget).toHaveBeenCalledWith("https://saved.example.test", "owner");
  await waitFor(() =>
    expect(
      screen.queryByPlaceholderText("Пароль сохранён в системном хранилище"),
    ).toBeNull(),
  );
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
    ...disconnected,
    queue: null,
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
    .mockRejectedValueOnce(new Error("Synthetic connection failure"))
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
  await screen.findByRole("alert");
  expect(
    screen.getByLabelText<HTMLInputElement>("Пароль владельца сервера").value,
  ).toBe("synthetic password");
  expect(
    screen.queryByText("Начальная передача завершена. Файлов: 2"),
  ).toBeNull();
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
