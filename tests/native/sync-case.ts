import { expect, test, type Page } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, writeFile } from "node:fs/promises";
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
    const build = spawnSync(
      "cargo",
      [
        "test",
        "--locked",
        "--offline",
        "-p",
        "aether-server",
        "--lib",
        "--no-run",
        "--message-format=json",
      ],
      { cwd: root, encoding: "utf8", windowsHide: true },
    );
    if (build.status !== 0) throw new Error(build.stderr);
    const artifact = build.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find(
        (row) =>
          row.reason === "compiler-artifact" &&
          row.target.name === "aether_server" &&
          row.profile.test &&
          row.executable,
      );
    if (!artifact) throw new Error("Missing real-server fixture");
    const log = await open(join(control, "server.log"), "w");
    const worker = spawn(
      artifact.executable,
      ["--exact", "acceptance::browser_ui::browser_ui_worker", "--nocapture"],
      {
        cwd: root,
        windowsHide: true,
        stdio: ["ignore", log.fd, log.fd],
        env: {
          ...process.env,
          AETHER_BROWSER_UI_CONTROL: control,
          AETHER_BROWSER_UI_ORIGIN: "https://native.fixture.test",
        },
      },
    );
    let app: T | undefined;
    let port = 0;
    let deviceGate: Promise<void> | null = null;
    let deviceIssued = false;
    let revoked = false;
    // This test-only loopback proxy maps its HTTP origin to the real API's HTTPS origin.
    // It does not weaken the application's production TLS validation.
    const proxy = createServer((req, res) => {
      const upstream = request(
        {
          host: "127.0.0.1",
          port,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            host: "native.fixture.test",
            origin: "https://native.fixture.test",
          },
        },
        (response) => {
          if (
            deviceGate &&
            req.method === "POST" &&
            req.url === "/api/devices"
          ) {
            deviceIssued = true;
            void deviceGate.then(() => {
              res.writeHead(response.statusCode ?? 502, response.headers);
              response.pipe(res);
            });
            return;
          }
          if (
            req.method === "DELETE" &&
            req.url?.startsWith("/api/devices/") &&
            response.statusCode === 204
          )
            revoked = true;
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    });
    try {
      await expect
        .poll(async () => {
          if (worker.exitCode !== null)
            throw new Error(
              await readFile(join(control, "server.log"), "utf8"),
            );
          return readFile(join(control, "address"), "utf8").catch(() => "");
        })
        .not.toBe("");
      port = Number(
        (await readFile(join(control, "address"), "utf8")).trim().split(":")[1],
      );
      proxy.listen(0, "127.0.0.1");
      await once(proxy, "listening");
      const address = proxy.address();
      if (!address || typeof address === "string")
        throw new Error("Missing proxy");
      const server = `http://127.0.0.1:${address.port}`;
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
      await expect(settings.getByRole("status")).toContainText(
        "Подключено к серверу",
      );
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
      await expect(settings.getByRole("status")).toContainText(
        "Подключено к серверу",
      );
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
      if (worker.exitCode === null) {
        await writeFile(join(control, "stop"), "stop");
        await once(worker, "exit");
      }
      await log.close();
      proxy.closeAllConnections();
      await new Promise<void>((done) => proxy.close(() => done()));
    }
  });
}
