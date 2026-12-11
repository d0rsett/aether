// Real HTTPS browser acceptance, using only owned fixture processes and synthetic data.
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:https";
import { request as httpRequest } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  open,
  stat,
  unlink,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, join, extname, sep } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { attachmentAcceptance } from "./browser-attachments.mjs";
import { canvasAcceptance } from "./browser-canvas.mjs";
import { sharedSettingsAcceptance } from "./browser-shared-settings.mjs";

const root = resolve(import.meta.dirname, "..");
await mkdir(join(root, ".build-cache"), { recursive: true });
const results = await mkdtemp(join(root, ".build-cache/browser-ui-"));
const control = join(results, "control");
await mkdir(control);
function command(file, args, options = {}) {
  const result = spawnSync(file, args, {
    cwd: root,
    windowsHide: true,
    encoding: "utf8",
    ...options,
  });
  if (result.error || result.status !== 0)
    throw new Error(
      `${file} failed: ${result.error?.message ?? result.stderr}`,
    );
  return result.stdout;
}
const build = command("cargo", [
  "test",
  "--locked",
  "--offline",
  "-p",
  "aether-server",
  "--lib",
  "--no-run",
  "--message-format=json",
]);
const artifacts = build
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line))
  .filter(
    (row) =>
      row.reason === "compiler-artifact" &&
      row.target.name === "aether_server" &&
      row.profile.test &&
      row.executable,
  );
if (artifacts.length !== 1)
  throw new Error("Expected exactly one server library test executable");
command(process.execPath, [
  join(root, "node_modules/vite/bin/vite.js"),
  "build",
  "--mode",
  "browser",
  "--outDir",
  "dist/browser",
]);
const cert = join(results, "cert.pem"),
  key = join(results, "key.pem");
if (process.platform === "win32") {
  command(
    "pwsh",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `
    $ErrorActionPreference='Stop'
    $rsa=[Security.Cryptography.RSA]::Create(2048)
    $request=[Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $san=[Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddDnsName('localhost'); $san.AddIpAddress([Net.IPAddress]::Parse('127.0.0.1'))
    $request.CertificateExtensions.Add($san.Build())
    $certificate=$request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(1))
    [IO.File]::WriteAllText($env:AETHER_TEST_CERT,$certificate.ExportCertificatePem())
    [IO.File]::WriteAllText($env:AETHER_TEST_KEY,$rsa.ExportPkcs8PrivateKeyPem())
    $certificate.Dispose(); $rsa.Dispose()
  `,
    ],
    { env: { ...process.env, AETHER_TEST_CERT: cert, AETHER_TEST_KEY: key } },
  );
} else {
  command("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=IP:127.0.0.1,DNS:localhost",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
}
let backend = null,
  worker = null,
  workerLog = null,
  browser = null;
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};
const dist = resolve(root, "dist/browser");
let externalRequests = 0;
const proxy = createServer(
  { key: await readFile(key), cert: await readFile(cert) },
  async (req, res) => {
    if (req.url === "/external-fixture.png") {
      externalRequests++;
      if (req.headers.cookie || req.headers.referer) {
        res.writeHead(400);
        res.end("Unexpected credentials or referrer");
        return;
      }
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==",
          "base64",
        ),
      );
      return;
    }
    if (req.url?.startsWith("/api/")) {
      if (!backend) {
        res.writeHead(503);
        res.end();
        return;
      }
      const upstream = httpRequest(
        {
          hostname: "127.0.0.1",
          port: backend.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
      return;
    }
    try {
      const pathname = decodeURIComponent(
        new URL(req.url ?? "/", "https://localhost").pathname,
      );
      const file = resolve(
        dist,
        pathname === "/" ? "index.html" : `.${pathname}`,
      );
      if (!file.startsWith(dist + sep) || !(await stat(file)).isFile())
        throw new Error("Not found");
      res.writeHead(200, {
        "Content-Type": mime[extname(file)] ?? "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(await readFile(file));
    } catch {
      res.writeHead(404);
      res.end();
    }
  },
);
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const address = proxy.address();
if (!address || typeof address === "string")
  throw new Error("Listener missing");
const origin = `https://127.0.0.1:${address.port}`;
let fixtureNumber = 0;
async function waitFor(test, description) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    if (await test()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${description}`);
}
async function startFixture() {
  fixtureNumber++;
  const directory = join(control, String(fixtureNumber));
  await mkdir(directory);
  workerLog = await open(join(directory, "worker.log"), "w");
  worker = spawn(
    artifacts[0].executable,
    ["--exact", "acceptance::browser_ui::browser_ui_worker", "--nocapture"],
    {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", workerLog.fd, workerLog.fd],
      env: {
        ...process.env,
        AETHER_BROWSER_UI_CONTROL: directory,
        AETHER_BROWSER_UI_ORIGIN: origin,
      },
    },
  );
  await waitFor(async () => {
    if (worker.exitCode !== null)
      throw new Error(
        `Fixture exited: ${await readFile(join(directory, "worker.log"), "utf8")}`,
      );
    return existsSync(join(directory, "address"));
  }, "fixture listener");
  const [host, port] = (await readFile(join(directory, "address"), "utf8"))
    .trim()
    .split(":");
  backend = { host, port: Number(port) };
  return directory;
}
async function stopFixture() {
  if (worker && worker.exitCode === null) {
    await writeFile(join(control, String(fixtureNumber), "stop"), "stop");
    await Promise.race([once(worker, "exit"), delay(12000)]);
    if (worker.exitCode === null) {
      worker.kill();
      await once(worker, "exit");
    }
  }
  worker = null;
  backend = null;
  await workerLog?.close();
  workerLog = null;
}
const password = "synthetic-acceptance-password";
const vault = "vlt_00000000000000000000000000000001";
const file = "fil_00000000000000000000000000000001";
async function login(page, secret = password) {
  await page.getByLabel("Имя пользователя", { exact: true }).fill("fixture");
  await page.getByLabel("Пароль", { exact: true }).fill(secret);
  await page.getByRole("button", { name: "Войти", exact: true }).click();
}
async function openA(page) {
  await page.getByLabel("Хранилище", { exact: true }).selectOption(vault);
  await page
    .getByRole("navigation", { name: "Список заметок" })
    .getByRole("button", { name: "A.md", exact: true })
    .click();
}
const editor = (page) =>
  page.locator(".browser-editor-panel:not([hidden]) .cm-content");
async function append(page, text) {
  await editor(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText(text);
}
async function snapshot(page) {
  const response = await page.request.get(
    `${origin}/api/vaults/${vault}/files/${file}/note`,
  );
  expect(response.status()).toBe(200);
  return response.json();
}
const errors = [];
try {
  const directory = await startFixture();
  browser = await chromium.launch({
    channel: process.env.AETHER_BROWSER_CHANNEL ?? "chrome",
    headless: true,
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  await page.waitForLoadState("networkidle");
  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  await login(page, "incorrect synthetic password");
  await expect(page.getByRole("alert")).toContainText("Проверьте имя и пароль");
  await login(page);
  await openA(page);
  await expect(editor(page)).toContainText("Before");
  await expect(
    page.getByRole("navigation", { name: "Обратные ссылки", exact: true }),
  ).toContainText("Guide.md");
  const search = page.getByRole("searchbox", { name: "Поиск по хранилищу" });
  await search.fill("Guide");
  await expect(
    page.getByRole("navigation", { name: "Результаты поиска" }),
  ).toContainText("Guide.md");
  await search.fill("");
  await append(page, "\nUnsaved while graph is open");
  await page.getByRole("button", { name: "Граф связей", exact: true }).click();
  const graphDialog = page.getByRole("dialog", {
    name: "Граф связей",
    exact: true,
  });
  await expect(graphDialog.locator('[data-node="A.md"]')).toBeVisible();
  await expect(graphDialog.locator('[data-node="Guide.md"]')).toBeVisible();
  await page.screenshot({ path: join(results, "knowledge-graph.png") });
  await graphDialog
    .getByRole("button", { name: "Закрыть диалог", exact: true })
    .click();
  await expect(editor(page)).toContainText("Unsaved while graph is open");
  await editor(page).click();
  await page.keyboard.press("Control+z");
  await expect(editor(page)).not.toContainText("Unsaved while graph is open");
  await canvasAcceptance({ page, results });
  await sharedSettingsAcceptance({ page, results });
  await page
    .getByRole("navigation", { name: "Список заметок", exact: true })
    .getByRole("button", { name: "External.md", exact: true })
    .click();
  await page.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  const externalLoad = page.getByRole("button", {
    name: "Загрузить изображение",
    exact: true,
  });
  await expect(externalLoad).toBeVisible();
  expect(externalRequests).toBe(0);
  await externalLoad.click();
  await expect(
    page.getByRole("img", { name: "External fixture", exact: true }),
  ).toBeVisible();
  expect(externalRequests).toBe(1);
  await page
    .getByRole("button", { name: "Скрыть внешнее вложение", exact: true })
    .click();
  await expect(
    page.getByRole("img", { name: "External fixture", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Исходник", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Список заметок", exact: true })
    .getByRole("button", { name: "A.md", exact: true })
    .click();
  const ownerA = (
    await (await page.request.get(`${origin}/api/auth/session`)).json()
  ).ownerId;
  await append(page, "\nBrowser save");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере");
  expect(
    Buffer.from((await snapshot(page)).base64, "base64").toString("utf8"),
  ).toContain("Browser save");

  await page
    .getByRole("button", { name: "Новая заметка", exact: true })
    .click();
  await page.getByLabel("Путь заметки", { exact: true }).fill("New browser.md");
  await page.getByRole("button", { name: "Создать", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await append(page, "Created through browser");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере");
  const tree = await (
    await page.request.post(`${origin}/api/vaults/${vault}/tree`, {
      headers: {
        Origin: origin,
        "X-CSRF-Token": (await context.cookies()).find(
          (c) => c.name === "__Host-aether_csrf",
        ).value,
      },
      data: {},
    })
  ).json();
  const created = tree.files.find((file) => file.path === "New browser.md");
  expect(created).toBeTruthy();
  const createdNote = await (
    await page.request.get(
      `${origin}/api/vaults/${vault}/files/${created.fileId}/note`,
    )
  ).json();
  expect(Buffer.from(createdNote.base64, "base64").toString("utf8")).toBe(
    "Created through browser",
  );
  const large = '"'.repeat(1024 * 1024);
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try {
        return original.call(this, key, value);
      } catch (error) {
        globalThis.__draftStorageFailure = {
          name: error.name,
          characters: value.length,
        };
        throw error;
      }
    };
  });
  await editor(page).click();
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText(large);
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере", {
    timeout: 20000,
  });
  await editor(page).click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText("x");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере", {
    timeout: 20000,
  });
  await page
    .getByRole("navigation", { name: "Список заметок" })
    .getByRole("button", { name: "A.md", exact: true })
    .click();
  await append(page, "\nEncrypted recovery sentinel");
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  const storedRows = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("aether.browser.recovery.v1", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction("records", "readonly"),
            store = tx.objectStore("records"),
            keys = store.getAllKeys(),
            values = store.getAll();
          tx.onerror = () => reject(tx.error);
          tx.oncomplete = () => {
            db.close();
            resolve(
              keys.result.map((key, index) => ({
                key,
                value: values.result[index],
              })),
            );
          };
        };
      }),
  );
  expect(storedRows.length).toBeGreaterThan(0);
  const storage = JSON.stringify(storedRows);
  expect(storage).not.toContain("Encrypted recovery sentinel");
  expect(storage).not.toContain(password);
  // Exercise compatibility with ciphertext produced by the initial localStorage format.
  await page.evaluate(
    (rows) =>
      new Promise((resolve, reject) => {
        for (const row of rows) localStorage.setItem(row.key, row.value);
        const request = indexedDB.open("aether.browser.recovery.v1", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result,
            tx = db.transaction("records", "readwrite");
          tx.objectStore("records").clear();
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    storedRows,
  );
  await login(page);
  await openA(page);
  await page
    .getByRole("button", { name: /Восстановить черновик/ })
    .first()
    .click();
  await expect(editor(page)).toContainText("Encrypted recovery sentinel");
  await page
    .getByLabel("Хранилище", { exact: true })
    .selectOption("vlt_00000000000000000000000000000002");
  await expect(
    page.getByRole("navigation", { name: "Список заметок" }),
  ).not.toContainText("A.md");
  await openA(page);
  await page
    .getByRole("button", { name: /Восстановить черновик/ })
    .first()
    .click();
  await expect(editor(page)).toContainText("Encrypted recovery sentinel");
  await page
    .getByRole("navigation", { name: "Список заметок" })
    .getByRole("button", { name: "Guide.md", exact: true })
    .click();
  await page.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "Встроенная заметка: B.md", exact: true }),
  ).toContainText("keep-b");
  await expect(
    page.getByRole("article", { name: "Предпросмотр заметки" }),
  ).toContainText("Заметка или цель ссылки не найдена.");
  await page.getByRole("link", { name: "A#Before", exact: true }).click();
  await expect(page.getByRole("tab", { name: /A.md/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("button", { name: "Исходник", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Выйти", exact: true }),
  ).toBeEnabled();
  await page.getByRole("tab", { name: /A.md/ }).focus();
  await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: /Guide.md/ })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(page.getByRole("tab", { name: /A.md/ })).toBeFocused();
  await append(page, "\nUndo survives preview and locale");
  await page.getByRole("button", { name: "Сменить язык" }).click();
  await expect(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toBeVisible();
  await expect(editor(page)).toContainText("Undo survives preview and locale");
  await page.screenshot({
    path: join(results, "english.png"),
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Switch language" }).click();
  await page.getByRole("button", { name: "Предпросмотр", exact: true }).click();
  await expect(
    page.getByRole("article", { name: "Предпросмотр заметки" }),
  ).toContainText("Undo survives preview and locale");
  await page.getByRole("button", { name: "Исходник", exact: true }).click();
  await editor(page).click();
  await page.keyboard.press("Control+z");
  await expect(editor(page)).not.toContainText(
    "Undo survives preview and locale",
  );
  await page.keyboard.press("Control+y");
  await expect(editor(page)).toContainText("Undo survives preview and locale");
  await page.screenshot({
    path: join(results, "desktop.png"),
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Сменить тему" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.screenshot({
    path: join(results, "light.png"),
    fullPage: true,
    animations: "disabled",
  });
  await page.getByRole("button", { name: "Сменить тему" }).click();
  await page.setViewportSize({ width: 560, height: 800 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(560);
  await expect(
    page.getByRole("button", { name: "Сохранить", exact: true }),
  ).toBeInViewport();
  await expect(editor(page)).toBeInViewport();
  await page.screenshot({
    path: join(results, "narrow.png"),
    fullPage: true,
    animations: "disabled",
  });
  const other = await context.newPage();
  await other.goto(`${origin}/?server=1`);
  await expect(
    other.getByRole("button", { name: "Выйти", exact: true }),
  ).toBeVisible();
  await other.getByRole("button", { name: "Выйти", exact: true }).click();
  await login(other);
  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  await other.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    other.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  expect((await other.request.get(`${origin}/api/auth/session`)).status()).toBe(
    401,
  );
  await other.close();
  await stopFixture();
  const nextDirectory = await startFixture();
  await login(page);
  await openA(page);
  const ownerB = (
    await (await page.request.get(`${origin}/api/auth/session`)).json()
  ).ownerId;
  expect(ownerB).not.toBe(ownerA);
  await expect(
    page.getByRole("region", { name: "Восстановление черновика" }),
  ).toHaveCount(0);
  await expect(editor(page)).not.toContainText("Encrypted recovery sentinel");
  await append(page, "\nExpired session recovery");
  // Expire the real session after Save has started, before the server receives it.
  await page.route(
    "**/api/operations",
    async (route) => {
      await writeFile(join(nextDirectory, "expire"), "expire");
      await waitFor(
        () => existsSync(join(nextDirectory, "expired")),
        "in-flight session expiry",
      );
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  await login(page);
  await openA(page);
  await page
    .getByRole("button", { name: /Восстановить черновик/ })
    .first()
    .click();
  await expect(editor(page)).toContainText("Expired session recovery");
  await page
    .getByRole("button", { name: "Сравнить с сервером", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: "Использовать эту ревизию, сохранив мой текст",
    })
    .click();
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере");
  expect(
    Buffer.from((await snapshot(page)).base64, "base64").toString("utf8"),
  ).toContain("Expired session recovery");
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    globalThis.__restoreDraftStorage = () => {
      IDBObjectStore.prototype.put = original;
      delete globalThis.__restoreDraftStorage;
    };
    IDBObjectStore.prototype.put = function () {
      throw new DOMException(
        "Synthetic denied browser storage",
        "QuotaExceededError",
      );
    };
  });
  await append(page, "\nMemory guard recovery");
  await unlink(join(nextDirectory, "expired"));
  await writeFile(join(nextDirectory, "expire"), "expire");
  await waitFor(
    () => existsSync(join(nextDirectory, "expired")),
    "second session expiry",
  );
  // Background synchronization can observe expiry before this explicit refresh.
  const refreshAfterExpiry = page.getByRole("button", {
    name: "Обновить список",
    exact: true,
  });
  const expiredLogin = page.getByRole("heading", {
    name: "Вход в веб-редактор",
  });
  if (!(await expiredLogin.isVisible())) {
    await refreshAfterExpiry.click({ trial: true }).catch(async (error) => {
      if (!(await expiredLogin.isVisible())) throw error;
    });
    if (!(await expiredLogin.isVisible())) await refreshAfterExpiry.click();
  }

  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("только в памяти");
  expect(
    await page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
  await page.evaluate(() => globalThis.__restoreDraftStorage());
  await login(page);
  await expect(editor(page)).toContainText("Memory guard recovery");
  await page.getByRole("button", { name: "Сохранить", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Сохранено на сервере");
  await append(page, "\nOrphaned recovery sentinel");
  const beforeDelete = await snapshot(page),
    who = await (await page.request.get(`${origin}/api/auth/session`)).json();
  const cookie = (await context.cookies()).find(
    (c) => c.name === "__Host-aether_csrf",
  );
  expect(cookie).toBeTruthy();
  const deletion = await page.request.post(`${origin}/api/operations`, {
    headers: { Origin: origin, "X-CSRF-Token": cookie.value },
    data: {
      protocolVersion: 2,
      message: {
        type: "operation",
        vaultId: vault,
        deviceId: who.deviceId,
        operationId: `op_${crypto.randomUUID().replaceAll("-", "")}`,
        groupId: `grp_${crypto.randomUUID().replaceAll("-", "")}`,
        epoch: "epc_00000000000000000000000000000001",
        changes: [
          {
            kind: "delete",
            fileId: file,
            expectedRevision: beforeDelete.state.revision,
          },
        ],
      },
    },
  });
  expect(deletion.status()).toBe(200);
  expect((await deletion.json()).message.outcome.status).toBe("committed");
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Вход в веб-редактор" }),
  ).toBeVisible();
  await login(page);
  await page.getByLabel("Хранилище", { exact: true }).selectOption(vault);
  await expect(
    page
      .getByRole("navigation", { name: "Список заметок" })
      .getByRole("button", { name: "A.md", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Черновики хранилища", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: /^A.md —/ }).first(),
  ).toBeVisible();
  const retainedBeforeDelete = await page
    .getByRole("button", { name: /^A.md —/ })
    .count();
  await page
    .getByRole("button", { name: /^A.md —/ })
    .first()
    .click();
  await expect(page.getByLabel("Текст черновика")).toHaveValue(
    /Orphaned recovery sentinel/,
  );
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Скачать Markdown" }).click();
  const download = await downloading;
  await download.saveAs(join(results, "recovered.md"));
  expect(await readFile(join(results, "recovered.md"), "utf8")).toContain(
    "Orphaned recovery sentinel",
  );
  await page.getByRole("button", { name: "Удалить этот черновик" }).click();
  await page
    .getByRole("button", { name: "Подтвердить удаление копии" })
    .click();
  await expect(page.getByRole("button", { name: /^A.md —/ })).toHaveCount(
    retainedBeforeDelete - 1,
  );
  await expect(page.getByLabel("Текст черновика")).toHaveCount(0);
  // A fresh fixture gives this failure path its own real authentication budget.
  await stopFixture();
  await startFixture();
  const setupContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const setupPage = await setupContext.newPage();
  setupPage.on("pageerror", (error) => errors.push(error.message));
  await setupPage.goto(`${origin}/?server=1`);
  await setupPage.waitForLoadState("networkidle");
  await setupPage.evaluate(() => {
    const original = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function () {
      IDBFactory.prototype.open = original;
      throw new DOMException(
        "Injected recovery setup failure",
        "SecurityError",
      );
    };
  });
  await login(setupPage);
  await expect(setupPage.getByRole("alert")).toContainText(
    "Не удалось сохранить черновик",
  );
  expect(
    (await setupPage.request.get(`${origin}/api/auth/session`)).status(),
  ).toBe(401);
  await login(setupPage);
  await openA(setupPage);
  await append(setupPage, "\nRecovered after storage setup failure");
  await setupPage
    .getByRole("button", { name: "Сохранить", exact: true })
    .click();
  await expect(setupPage.getByRole("status")).toContainText(
    "Сохранено на сервере",
  );
  expect(
    Buffer.from((await snapshot(setupPage)).base64, "base64").toString("utf8"),
  ).toContain("Recovered after storage setup failure");
  expect(errors).toEqual([]);

  // Keep the new scenarios in a separate fixture so existing login budgets stay meaningful.
  await stopFixture();
  await startFixture();
  {
    const isolated = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await isolated.newPage();
    await page.goto(origin + "/?server=1");
    await login(page);
    await openA(page);
    // A second independent session writes through the same real HTTPS server.
    const remoteContext = await browser.newContext({ ignoreHTTPSErrors: true });
    const remotePage = await remoteContext.newPage();
    await remotePage.goto(origin + "/?server=1");
    await login(remotePage);
    await openA(remotePage);
    await append(remotePage, "\nIncoming clean update");
    await remotePage
      .getByRole("button", { name: "Сохранить", exact: true })
      .click();
    await expect(editor(page)).toContainText("Incoming clean update", {
      timeout: 15000,
    });

    await page.route("**/api/journal", (route) => route.abort("failed"));
    await append(remotePage, "\nMissed while disconnected");
    await remotePage
      .getByRole("button", { name: "Сохранить", exact: true })
      .click();
    await expect(
      page.getByText(
        "Не удалось связаться с сервером. Текст остаётся в редакторе. Повторите действие после восстановления соединения.",
        { exact: true },
      ),
    ).toBeVisible({ timeout: 15000 });
    await expect(editor(page)).not.toContainText("Missed while disconnected");
    await page.unroute("**/api/journal");
    await expect(editor(page)).toContainText("Missed while disconnected", {
      timeout: 15000,
    });
    await append(page, "\nProtected local typing");
    await append(remotePage, "\nIncoming conflicting update");
    await remotePage
      .getByRole("button", { name: "Сохранить", exact: true })
      .click();
    await expect(
      page.getByText(
        "На сервере заметка изменилась или удалена. Ваш текст сохранён в редакторе. Сравните с сервером.",
        { exact: true },
      ),
    ).toBeVisible({ timeout: 15000 });
    await expect(editor(page)).toContainText("Protected local typing");
    await expect(editor(page)).not.toContainText("Incoming conflicting update");

    await page
      .getByRole("button", { name: "Сравнить с сервером", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toContainText(
      "Incoming conflicting update",
    );
    await page
      .getByRole("button", {
        name: "Использовать эту ревизию, сохранив мой текст",
        exact: true,
      })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(page.getByRole("status")).toContainText(
      "Сохранено на сервере",
    );
    // Hold a real render response until another note is active.
    await page
      .getByRole("navigation", { name: "Список заметок" })
      .getByRole("button", { name: "Guide.md", exact: true })
      .click();
    let releaseRender;
    const renderGate = new Promise((resolve) => {
      releaseRender = resolve;
    });
    let renderStarted = false;
    let renderFinished = false;
    await page.route(
      "**/api/vaults/*/render",
      async (route) => {
        const response = await route.fetch();
        renderStarted = true;
        await renderGate;
        await route.fulfill({ response });
        renderFinished = true;
      },
      { times: 1 },
    );
    await page
      .getByRole("button", { name: "Предпросмотр", exact: true })
      .click();
    await expect.poll(() => renderStarted).toBe(true);
    await page.getByRole("tab", { name: /A.md/ }).click();
    await expect(
      page.getByRole("article", { name: "Предпросмотр заметки" }),
    ).toContainText("Protected local typing");
    releaseRender();
    await expect.poll(() => renderFinished).toBe(true);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    await expect(
      page.getByRole("article", { name: "Предпросмотр заметки" }),
    ).toContainText("Protected local typing");
    await expect(
      page.getByRole("article", { name: "Предпросмотр заметки" }),
    ).not.toContainText("Встраивание недоступно");
    await expect(page.getByRole("tab", { name: /A.md/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.getByRole("button", { name: "Исходник", exact: true }).click();

    // A failed explicit save must survive a complete page reload through encrypted recovery.
    const beforeOffline = await snapshot(page);
    await page.route("**/api/operations", (route) => route.abort("failed"));
    await append(page, "\nOffline reload recovery sentinel");
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Не удалось связаться с сервером",
    );
    expect((await snapshot(page)).state.revision).toBe(
      beforeOffline.state.revision,
    );
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Выйти", exact: true }),
    ).toBeVisible();
    await openA(page);
    await page
      .getByRole("button", { name: /Восстановить черновик/ })
      .first()
      .click();
    await expect(editor(page)).toContainText(
      "Offline reload recovery sentinel",
    );
    await page.unroute("**/api/operations");
    await page
      .getByRole("button", { name: "Сравнить с сервером", exact: true })
      .click();
    await page
      .getByRole("button", {
        name: "Использовать эту ревизию, сохранив мой текст",
        exact: true,
      })
      .click();
    await page.getByRole("button", { name: "Сохранить", exact: true }).click();
    await expect(page.getByRole("status")).toContainText(
      "Сохранено на сервере",
    );
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Выйти", exact: true }),
    ).toBeVisible();
    await openA(page);
    await expect(editor(page)).toContainText(
      "Offline reload recovery sentinel",
    );
    await attachmentAcceptance({
      page,
      origin,
      vault,
      file,
      results,
      editor,
      snapshot,
      append,
    });
    await remoteContext.close();
    await isolated.close();
  }
  await writeFile(
    join(results, "result.json"),
    JSON.stringify(
      {
        passed: true,
        scenarios: [
          "authorized search, backlinks and graph with unsaved editor preservation",
          "Canvas creation, explicit save, extension preservation and shared note undo/redo",
          "portable attachment settings save and reopen",
          "explicit external HTTPS image fetch without cookies or referrer",
          "attachment lost-reply replay, mapped insertion, undo, explicit save and authenticated preview",
          "login rejection",
          "save",
          "save and reopen after reload",
          "late preview response after note switch",
          "failed save and encrypted recovery after reload",
          "journal clean update between independent sessions",
          "journal preserves dirty text on remote update",
          "journal catch-up after interrupted polling",
          "create",
          "large escaped 1 MiB note saves",
          "legacy encrypted recovery compatibility",
          "locale/preview changes preserve undo",
          "encrypted logout recovery",
          "vault isolation",
          "preview/link navigation",
          "cross-tab logout",
          "owner isolation",
          "session expiry during save and recovery",
          "injected browser storage failure with unload guard",
          "orphan recovery after server deletion",
          "storage setup failure revokes session and retries without reload",
        ],
        screenshots: [
          "desktop.png",
          "english.png",
          "light.png",
          "narrow.png",
          "knowledge-graph.png",
          "canvas.png",
          "shared-settings.png",
        ],
      },
      null,
      2,
    ),
  );
  console.log(`Browser HTTPS acceptance passed. Artifacts: ${results}`);
} catch (error) {
  if (browser) {
    for (const context of browser.contexts())
      for (const page of context.pages()) {
        const storageFailure = await page
          .evaluate(() => globalThis.__draftStorageFailure ?? null)
          .catch(() => null);
        if (storageFailure) {
          await writeFile(
            join(results, "storage-failure.json"),
            JSON.stringify(storageFailure),
          );
          console.error("Browser storage failure:", storageFailure);
        }
        await page
          .screenshot({ path: join(results, "failure.png") })
          .catch(() => {});
        await writeFile(
          join(results, "failure.html"),
          await page.content().catch(() => ""),
        );
      }
  }
  console.error(`Browser acceptance failed; artifacts: ${results}`);
  throw error;
} finally {
  await browser?.close();
  await stopFixture();
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  await unlink(key);
  await unlink(cert);
}
