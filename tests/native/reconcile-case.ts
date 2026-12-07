import { expect, test, type Page } from "@playwright/test";
import { mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { nativeServer } from "./server-fixture";
import type { SyncStatus } from "../../src/services/api";

export function registerReconcileCase<T extends { page: Page }>(
  launch: (data: string, profile: string, relations: boolean) => Promise<T>,
  stop: (app: T | undefined) => Promise<void>,
) {
  test("full reconciliation preserves drafts across pruning, epoch changes and device revocation", async () => {
    const root = resolve(import.meta.dirname, "../..");
    const run = await mkdtemp(join(root, ".build-cache/native-reconcile-"));
    const vault = join(run, "Native-MVP"),
      data = join(run, "data"),
      control = join(run, "control"),
      profile = join(run, "profile");
    await Promise.all([mkdir(vault), mkdir(data), mkdir(control)]);
    const original = "# Main\nOriginal saved note\n";
    await writeFile(join(vault, "Main.md"), original);
    await writeFile(join(vault, "Other.md"), "# Other\nOriginal second note\n");
    await writeFile(
      join(data, "settings.json"),
      JSON.stringify({ lastVault: vault }),
    );
    let bearer = "",
      vaultId = "",
      deviceId = "",
      epoch = "";
    const files = new Map<string, string>();
    let hold = false,
      held = false,
      release: () => void = () => {},
      revokedReplies = 0;
    const fixture = await nativeServer(
      root,
      control,
      async (req, res, upstream) => {
        if (req.headers.authorization) bearer = req.headers.authorization;
        if (upstream.statusCode === 401) revokedReplies++;
        if (
          req.method === "POST" &&
          req.url === "/api/operations" &&
          upstream.statusCode === 200
        ) {
          const chunks: Buffer[] = [];
          for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
          const bytes = Buffer.concat(chunks),
            body = JSON.parse(bytes.toString("utf8"));
          vaultId = body.message.vaultId;
          deviceId = body.message.deviceId;
          if (body.message.outcome.status === "committed") {
            const group = body.message.outcome.group;
            epoch = group.cursor.epoch;
            for (const file of group.files) files.set(file.path, file.fileId);
          }
          res.writeHead(upstream.statusCode, upstream.headers);
          res.end(bytes);
          return true;
        }
        if (
          hold &&
          req.url?.startsWith("/api/snapshots/") &&
          req.url.includes("/files/")
        ) {
          hold = false;
          held = true;
          await new Promise<void>((done) => {
            release = done;
          });
        }
        return false;
      },
    );
    const command = async (action: object) => {
      const id = randomUUID();
      const temporary = join(control, "sync-command.tmp");
      await writeFile(temporary, JSON.stringify({ id, vaultId, action }));
      await rename(temporary, join(control, "sync-command.json"));
      await expect
        .poll(async () => {
          try {
            const result = JSON.parse(
              await readFile(join(control, "sync-done.json"), "utf8"),
            );
            if (result.id === id) {
              epoch = result.epoch;
              return true;
            }
          } catch {
            /* The fixture publishes its acknowledgement atomically. */
          }
          return false;
        })
        .toBe(true);
    };
    const remoteEdit = async (path: string, text: string) => {
      const fileId = files.get(path);
      expect(fileId).toBeTruthy();
      const headers = { Authorization: bearer };
      const stateResponse = await fetch(
        `${fixture.origin}/api/vaults/${vaultId}/files/${fileId}`,
        { headers },
      );
      expect(stateResponse.status).toBe(200);
      const state = await stateResponse.json(),
        bytes = Buffer.from(text);
      const response = await fetch(fixture.origin + "/api/operations", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          protocolVersion: 2,
          message: {
            type: "operation",
            vaultId,
            deviceId,
            epoch,
            operationId: "op_" + randomUUID().replaceAll("-", ""),
            groupId: "grp_" + randomUUID().replaceAll("-", ""),
            changes: [
              {
                kind: "update",
                fileId,
                expectedRevision: state.revision,
                content: {
                  kind: "inline",
                  base64: bytes.toString("base64"),
                  sha256: createHash("sha256").update(bytes).digest("hex"),
                  byteLength: bytes.length,
                },
              },
            ],
          },
        }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).message.outcome.status).toBe("committed");
    };
    let app: T | undefined;
    try {
      app = await launch(data, profile, false);
      let page = app.page;
      await page.getByRole("button", { name: "Other", exact: true }).click();
      await page.getByRole("button", { name: "Main", exact: true }).click();
      await page.keyboard.press("Control+,");
      let settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await settings
        .getByLabel("Адрес сервера", { exact: true })
        .fill(fixture.origin);
      await settings
        .getByLabel("Имя пользователя", { exact: true })
        .fill("fixture");
      await settings
        .getByLabel("Пароль владельца сервера", { exact: true })
        .fill("synthetic-acceptance-password");
      await settings
        .getByLabel("Название нового серверного хранилища", { exact: true })
        .fill("Full reconciliation");
      await settings
        .getByRole("button", {
          name: "Загрузить локальное хранилище в новое серверное",
          exact: true,
        })
        .click();
      await expect(
        settings.getByText("Начальная передача завершена. Файлов: 2"),
      ).toBeVisible();
      const persisted: unknown = JSON.parse(
        await readFile(join(data, "settings.json"), "utf8"),
      );
      if (
        !persisted ||
        typeof persisted !== "object" ||
        !("lastVault" in persisted) ||
        typeof persisted.lastVault !== "string"
      )
        throw new Error("Missing canonical test vault");
      const canonical = persisted.lastVault;
      const status = () =>
        page.evaluate(async (vaultId) => {
          const runtime = window as unknown as {
            __TAURI_INTERNALS__: {
              invoke: (
                command: string,
                input: { vaultId: string },
              ) => Promise<SyncStatus>;
            };
          };
          return runtime.__TAURI_INTERNALS__.invoke("sync_status", { vaultId });
        }, canonical);
      const exchange = async () => {
        await page
          .getByRole("button", { name: "Действия с заметкой", exact: true })
          .click();
        await page
          .getByRole("button", {
            name: "Обменять заметку с сервером",
            exact: true,
          })
          .click();
      };
      const settled = () =>
        expect(
          page.getByRole("button", {
            name: "Действия с заметкой",
            exact: true,
          }),
        ).toBeEnabled();
      await page.keyboard.press("Escape");
      await remoteEdit("Other.md", "# Other\nReceived through full snapshot\n");
      await command({ kind: "trimJournal" });
      hold = true;
      await exchange();
      await expect.poll(() => held).toBe(true);
      let editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.click();
      await editor.press("Control+End");
      await page.keyboard.insertText("Typed while receiving snapshot");
      release();
      await settled();
      await expect
        .poll(() => readFile(join(vault, "Other.md"), "utf8"))
        .toContain("Received through full snapshot");
      await expect(editor).toContainText("Typed while receiving snapshot");
      await editor.press("Control+z");
      await expect(editor).not.toContainText("Typed while receiving snapshot");
      await editor.press("Control+y");
      await expect(editor).toContainText("Typed while receiving snapshot");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(original);
      await page.keyboard.press("Control+s");
      await expect
        .poll(() => readFile(join(vault, "Main.md"), "utf8"))
        .toContain("Typed while receiving snapshot");
      await command({ kind: "rotateEpoch" });
      const changedEpoch = epoch;
      await exchange();
      await settled();
      let conflict = page.getByRole("dialog", {
        name: "Версии заметки расходятся",
      });
      await expect(conflict).toBeVisible();
      await expect.poll(async () => (await status()).queue?.held).toBe(1);
      expect((await status()).binding?.epoch).toBe(changedEpoch);
      await stop(app);
      app = undefined;
      app = await launch(data, profile, false);
      page = app.page;
      expect((await status()).queue?.held).toBe(1);
      expect((await status()).binding?.epoch).toBe(changedEpoch);
      await exchange();
      await settled();
      conflict = page.getByRole("dialog", {
        name: "Версии заметки расходятся",
      });
      await conflict
        .getByRole("button", {
          name: "Сохранить мой текст для отправки",
          exact: true,
        })
        .click();
      await expect(conflict).toHaveCount(0);
      await exchange();
      await settled();
      await expect.poll(async () => (await status()).queue?.held).toBe(0);
      const received = await fetch(
        `${fixture.origin}/api/vaults/${vaultId}/files/${files.get("Main.md")}/content`,
        { headers: { Authorization: bearer } },
      );
      expect(received.status).toBe(200);
      expect(await received.text()).toContain("Typed while receiving snapshot");
      const saved = await readFile(join(vault, "Main.md"), "utf8");
      await command({ kind: "revokeDevice", device: deviceId });
      editor = page.getByRole("textbox", { name: "Markdown-редактор" });
      await editor.click();
      await editor.press("Control+End");
      await page.keyboard.insertText("Offline draft after revocation");
      await exchange();
      await settled();
      await expect.poll(async () => (await status()).phase).toBe("error");
      expect((await status()).queue?.paused).toBe(true);
      expect(revokedReplies).toBeGreaterThan(0);
      await expect
        .poll(() =>
          page.evaluate(
            (id) => localStorage.getItem(`aether.workspace.v1:${id}`),
            canonical,
          ),
        )
        .toContain("Offline draft after revocation");
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(saved);
      await stop(app);
      app = undefined;
      app = await launch(data, profile, false);
      page = app.page;
      await expect(
        page.getByRole("textbox", { name: "Markdown-редактор" }),
      ).toContainText("Offline draft after revocation");
      expect((await status()).phase).toBe("error");
      expect((await status()).queue?.paused).toBe(true);
      await page.keyboard.press("Control+,");
      settings = page.getByRole("dialog", { name: "Настройки" });
      await settings
        .getByRole("button", { name: "Синхронизация", exact: true })
        .click();
      await expect(settings.getByText("Ошибка", { exact: true })).toBeVisible();
      await expect(
        settings.getByText(
          /Доступ устройства отклонён. Файлы и черновики сохранены/,
        ),
      ).toBeVisible();
      await page.screenshot({ path: join(run, "revoked-device.png") });
      expect(await readFile(join(vault, "Main.md"), "utf8")).toBe(saved);
    } finally {
      release();
      try {
        if (app)
          await app.page.evaluate(async () => {
            const runtime = window as unknown as {
              __TAURI_INTERNALS__: {
                invoke: (
                  command: string,
                  input?: { vaultId: string },
                ) => Promise<unknown>;
              };
            };
            const rows =
              await runtime.__TAURI_INTERNALS__.invoke("list_vaults");
            if (
              !Array.isArray(rows) ||
              rows.length !== 1 ||
              typeof rows[0]?.id !== "string"
            )
              throw new Error("Unexpected isolated fixture vaults");
            await runtime.__TAURI_INTERNALS__.invoke("sync_disconnect", {
              vaultId: rows[0].id,
            });
          });
      } finally {
        try {
          await stop(app);
        } finally {
          await fixture.close();
        }
      }
    }
  });
}
