import { expect } from "@playwright/test";
import { spawn, spawnSync } from "node:child_process";
import {
  createServer,
  request,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function nativeServer(
  root: string,
  control: string,
  intercept?: (
    req: IncomingMessage,
    res: ServerResponse,
    upstream: IncomingMessage,
  ) => boolean | Promise<boolean>,
  publicOrigin = "https://native.fixture.test",
  beforeRequest?: (req: IncomingMessage, res: ServerResponse) => boolean,
) {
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
        AETHER_BROWSER_UI_ORIGIN: publicOrigin,
      },
    },
  );
  let port = 0;
  const proxy = createServer((req, res) => {
    if (beforeRequest?.(req, res)) return;
    const upstream = request(
      {
        host: "127.0.0.1",
        port,
        method: req.method,
        path: req.url,
        headers: {
          ...req.headers,
          host: new URL(publicOrigin).host,
          origin: publicOrigin,
        },
      },
      (response) => {
        void (async () => {
          if (await intercept?.(req, res, response)) return;
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(res);
        })().catch(() => res.destroy());
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  const close = async () => {
    if (worker.exitCode === null) {
      await writeFile(join(control, "stop"), "stop");
      await Promise.race([once(worker, "exit"), delay(10000)]);
      if (worker.exitCode === null) {
        worker.kill();
        await once(worker, "exit");
      }
    }
    await log.close();
    proxy.closeAllConnections();
    if (proxy.listening)
      await new Promise<void>((done) => proxy.close(() => done()));
  };
  try {
    await expect
      .poll(async () => {
        if (worker.exitCode !== null)
          throw new Error(await readFile(join(control, "server.log"), "utf8"));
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
    return { origin: `http://127.0.0.1:${address.port}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
