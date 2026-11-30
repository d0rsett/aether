import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app/App";
import { api, desktop, errorMessage } from "../src/services/api";
import { capabilities } from "../src/services/environment";
import { windowHost } from "../src/services/host";
import { subscribeKnowledge } from "../src/services/events";

const probe = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => probe);
vi.mock("../src/services/desktop", () => {
  throw new Error("Native adapter must not load in preview");
});

afterEach(() => {
  cleanup();
  probe.isTauri.mockReturnValue(false);
  localStorage.clear();
});

it("rejects file operations clearly without IPC or a synthetic successful save", async () => {
  expect(desktop).toBe(false);
  expect(windowHost).toBeNull();
  expect(Object.values(capabilities).every((value) => value === false)).toBe(
    true,
  );
  await expect(api.save("v", "Note.md", "draft", "r1")).rejects.toEqual({
    code: "UnsupportedEnvironment",
  });
  await expect(api.choose()).rejects.toEqual({
    code: "UnsupportedEnvironment",
  });
  expect(errorMessage({ code: "UnsupportedEnvironment" })).toBe(
    "Эта функция доступна в desktop-приложении.",
  );
  const changed = vi.fn(),
    failed = vi.fn();
  subscribeKnowledge("v", changed, failed)();
  expect(changed).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  expect(probe.invoke).not.toHaveBeenCalled();
});

it("does not change transports after startup even if the environment probe changes", async () => {
  probe.isTauri.mockReturnValue(true);
  await expect(api.read("v", "Note.md")).rejects.toEqual({
    code: "UnsupportedEnvironment",
  });
  expect(probe.invoke).not.toHaveBeenCalled();
  expect(windowHost).toBeNull();
});

it("renders the real browser shell without loading the native adapter or native chrome", () => {
  render(<App />);
  expect(screen.queryByRole("group", { name: "Управление окном" })).toBeNull();
  expect(screen.getByText(/Предпросмотр интерфейса/)).toBeTruthy();
  expect(probe.invoke).not.toHaveBeenCalled();
});
