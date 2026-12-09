import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ active: false }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => native.active }));

afterEach(() => {
  vi.unstubAllEnvs();
  native.active = false;
  history.replaceState(null, "", "/");
  vi.resetModules();
});

it("opens the standalone browser build without a query flag", async () => {
  vi.stubEnv("AETHER_BROWSER", "1");
  expect((await import("../src/services/environment")).browserServer).toBe(
    true,
  );
});

it("keeps ordinary browser preview opt-in", async () => {
  vi.stubEnv("AETHER_BROWSER", "0");
  expect((await import("../src/services/environment")).browserServer).toBe(
    false,
  );
  history.replaceState(null, "", "/?server=1");
  vi.resetModules();
  expect((await import("../src/services/environment")).browserServer).toBe(
    true,
  );
});

it("keeps the native host on its desktop transport", async () => {
  native.active = true;
  vi.stubEnv("AETHER_BROWSER", "1");
  history.replaceState(null, "", "/?server=1");
  const environment = await import("../src/services/environment");
  expect(environment.desktop).toBe(true);
  expect(environment.browserServer).toBe(false);
});
