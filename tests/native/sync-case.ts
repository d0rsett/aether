import { nativeServer } from "./server-fixture";
import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export function registerSyncCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("desktop server connection persists securely and disconnect preserves files", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-sync-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    const source = "# Local note\nUnchanged local content\n";
    await writeFile(join(vault, "Main.md"), source);
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let app: T | undefined;
    let deviceGate: Promise<void> | null = null;
    let deviceIssued = false;
    let revoked = false;
    const fixture = await nativeServer(root, control, (req, res, response) => {
      if (deviceGate && req.method === "POST" && req.url === "/api/devices") {
        deviceIssued = true;
        void deviceGate.then(() => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        });
        return true;
      }
      if (
        req.method === "DELETE" &&
        req.url?.startsWith("/api/devices/") &&
        response.statusCode === 204
      )
        revoked = true;
      return false;
    });
    try {
      const server = fixture.origin;
      app = await launch(data, join(run, "profile"), false);
      let page = app.page;
      await page.getByRole("button", { name: "Main", exact: true }).click();
      await page.keyboard.press("Control+,");
      let settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings.getByLabel("Адрес сервера", { exact: true }).fill(server);
      await settings
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings
        .getByRole("button", { name: "Получить список хранилищ" })
        .click();
      await expect(
        settings.getByRole("combobox", {
          name: "Серверное хранилище",
          exact: true,
        }),
      ).toBeVisible();
      await settings
        .getByRole("button", { name: "Подключить хранилище", exact: true })
        .click();
      await expect(
        settings
          .getByRole("status")
          .filter({ hasText: "Подключено к серверу" }),
      ).toContainText("Подключено к серверу");
      await expect(settings.getByRole("alert")).toHaveCount(0);

      await page.screenshot({
        path: test.info().outputPath("sync-connected.png"),
      });
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
      const database = await readFile(join(data, "sync/exchange.sqlite3"));
      expect(
        database.includes(Buffer.from("synthetic-acceptance-password")),
      ).toBe(false);
      expect(database.includes(Buffer.from("Bearer "))).toBe(false);
      await stop(app);
      app = undefined;
      app = await launch(data, join(run, "profile"), false);
      page = app.page;
      await page.keyboard.press("Control+,");
      settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await expect(
        settings
          .getByRole("status")
          .filter({ hasText: "Подключено к серверу" }),
      ).toContainText("Подключено к серверу");
      await expect(settings.getByRole("alert")).toHaveCount(0);
      await settings
        .getByRole("button", { name: "Отключить от сервера" })
        .click();
      await expect(
        settings.getByLabel("Адрес сервера", { exact: true }),
      ).toBeVisible();
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(source);
      await expect(settings.getByRole("alert")).toHaveCount(0);
      // Reopening the same path creates a new host session. An earlier registration
      // must roll back rather than attach to the new session just because paths match.
      const localId = await page.evaluate(async () => {
        const runtime = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              args: Record<string, unknown>,
            ) => Promise<{ id: string }>;
          };
        };
        return (await runtime.__TAURI_INTERNALS__.invoke("restore_vault", {}))
          .id;
      });
      let releaseDevice: () => void = () => {};
      deviceGate = new Promise<void>((done) => {
        releaseDevice = done;
      });
      const stale = page.evaluate(
        async ({ server, vault }) => {
          const runtime = window as unknown as {
            __TAURI_INTERNALS__: {
              invoke: (
                command: string,
                args: Record<string, unknown>,
              ) => Promise<unknown>;
            };
          };
          try {
            await runtime.__TAURI_INTERNALS__.invoke("sync_connect", {
              vaultId: vault,
              server,
              username: "fixture",
              password: "synthetic-acceptance-password",
              remoteVault: "vlt_00000000000000000000000000000001",
              label: "Synthetic stale connection",
            });
            return "connected";
          } catch {
            return "stale";
          }
        },
        { server, vault: localId },
      );
      await expect.poll(() => deviceIssued).toBe(true);
      await page.evaluate(async (vault) => {
        const runtime = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              args: Record<string, unknown>,
            ) => Promise<unknown>;
          };
        };
        await runtime.__TAURI_INTERNALS__.invoke("switch_vault", {
          vaultId: vault,
        });
      }, localId);
      releaseDevice();
      expect(await stale).toBe("stale");
      expect(revoked).toBe(true);
      const afterStale = await page.evaluate(async (vault) => {
        const runtime = window as unknown as {
          __TAURI_INTERNALS__: {
            invoke: (
              command: string,
              args: Record<string, unknown>,
            ) => Promise<{ binding: unknown }>;
          };
        };
        return runtime.__TAURI_INTERNALS__.invoke("sync_status", {
          vaultId: vault,
        });
      }, localId);
      expect(afterStale.binding).toBeNull();
    } finally {
      await stop(app);
      await fixture.close();
    }
  });
}
