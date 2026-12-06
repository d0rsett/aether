import { expect, it, vi } from "vitest";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { clientLink } from "./native/multi-client-link";
import { multiClientFixture } from "./native/multi-client-fixture";

const rollback = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./native/browser-front", () => ({
  browserFront: async () => ({
    origin: "https://owned.fixture.test",
    close: rollback,
    attach: vi.fn(),
  }),
}));
vi.mock("./native/server-fixture", () => ({
  nativeServer: async () => {
    throw Error("Fixture startup failure");
  },
}));

it("keeps absolute and authority-form requests inside the owned network boundary", async () => {
  let ownedRequests = 0,
    escapedRequests = 0;
  const owned = createServer((_req, res) => {
    ownedRequests++;
    res.end("Owned response");
  });
  const probe = createServer((_req, res) => {
    escapedRequests++;
    res.end("Unexpected forwarding");
  });
  const listen = async (server: ReturnType<typeof createServer>) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Listener missing");
    return `http://127.0.0.1:${address.port}`;
  };
  const origin = await listen(owned),
    outside = await listen(probe),
    link = await clientLink(origin);
  const status = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const url = new URL(link.origin);
      const req = request(
        { hostname: url.hostname, port: url.port, path, method: "GET" },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.once("error", reject);
      req.end();
    });
  try {
    expect(await status(outside + "/escape")).toBe(400);
    expect(await status("//" + new URL(outside).host + "/escape")).toBe(400);
    expect(escapedRequests).toBe(0);
    expect(ownedRequests).toBe(0);
    expect(await status("/api/health")).toBe(200);
    expect(ownedRequests).toBe(1);
  } finally {
    await link.close();
    for (const server of [owned, probe]) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }
});

it("closes an acquired browser front when real-server acquisition fails", async () => {
  await expect(
    multiClientFixture("unused-root", "unused-control"),
  ).rejects.toThrow("Failed to acquire owned multi-client fixture");
  expect(rollback).toHaveBeenCalledOnce();
});
