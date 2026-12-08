import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BrowserClient,
  inlineContent,
  prepareUpload,
} from "../src/services/browser/client";
import { filePage } from "../src/services/browser/contracts";
import type { Message } from "../src/protocol/types";
import { decodeProtocol } from "../src/protocol/codec";

const origin = "https://aether.example.test";
const owner = "own_00000000000000000000000000000001";
const device = "dev_00000000000000000000000000000001";
const file = "fil_00000000000000000000000000000001";
const vault = {
  id: "vlt_00000000000000000000000000000001",
  name: "Fixture",
  epoch: "epc_00000000000000000000000000000001",
} as const;
const csrf = "a".repeat(64);
const session = { ownerId: owner, deviceId: device, expiresAt: 2000000000 };
const json = (value: unknown, status = 200) => Response.json(value, { status });
const signedIn = () => json({ identity: session, csrfToken: csrf });

for (const transition of ["session", "vault"] as const) {
  it(`cancels a held attachment plan before publication after a ${transition} change`, async () => {
    let complete: ((response: Response) => void) | undefined;
    const planning = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    let plans = 0,
      writes = 0,
      logins = 0;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/api/auth/login")) {
        logins++;
        return json({
          identity: {
            ...session,
            deviceId:
              logins === 1 ? device : "dev_00000000000000000000000000000002",
          },
          csrfToken: csrf,
        });
      }
      if (path.endsWith("/api/auth/logout") || init?.method === "PUT")
        return new Response(null, { status: 204 });
      if (path.endsWith("/attachment-plan")) {
        plans++;
        return planning;
      }
      writes++;
      throw Error("Unexpected stale publication");
    });
    const client = new BrowserClient(origin, fetcher, () => csrf);
    await client.login("fixture", "password");
    const pending = client.importAttachments(
      vault,
      file,
      [{ name: "sound.mp3", data: btoa("ID3 attachment") }],
      false,
    );
    await vi.waitFor(() => expect(plans).toBe(1));
    if (transition === "session") {
      await client.logout();
      await client.login("fixture", "new session");
    } else client.cancelAttachmentImports();
    complete?.(json({ path: "sound.mp3", link: "![[sound.mp3]]" }));
    await expect(pending).rejects.toMatchObject({ code: "stale_session" });
    expect(writes).toBe(0);
  });
}
beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("queries authenticated knowledge and rejects malformed search and graph responses", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(
      json({
        hits: [{ path: "Notes/A.md", title: "A", snippet: "needle" }],
        hasMore: false,
      }),
    )
    .mockResolvedValueOnce(
      json({
        nodes: [{ path: "A.md", title: "A" }],
        edges: [["A.md", "Missing.md"]],
      }),
    )
    .mockResolvedValueOnce(
      json({
        hits: [{ path: "../private.md", title: "invalid", snippet: "" }],
        hasMore: false,
      }),
    );
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const query = {
    text: "needle",
    path: "",
    tag: "",
    property: "",
    value: "",
    offset: 0,
  };
  expect((await client.search(vault.id, query)).hits[0].path).toBe(
    "Notes/A.md",
  );
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
    kind: "search",
    query,
  });
  expect(fetcher.mock.calls[1][1]?.headers).toMatchObject({
    "X-CSRF-Token": csrf,
  });
  await expect(client.graph(vault.id)).rejects.toMatchObject({
    code: "invalid_response",
  });
  await expect(client.search(vault.id, query)).rejects.toThrow();
});

it("replays a shared-settings save after a lost response without creating another operation", async () => {
  const writes: string[] = [];
  const settings = {
    schemaVersion: 1,
    attachmentFolderPath: "Shared",
    useMarkdownLinks: true,
    newLinkFormat: "relative",
  } as const;
  const transport = vi.fn<typeof fetch>(async (input, options) => {
    const path = String(input);
    if (path.endsWith("/login")) return signedIn();
    if (path.endsWith("/api/vaults")) return json({ vaults: [vault] });
    if (path.endsWith("/settings"))
      return json({
        source: "default",
        revision: null,
        file: null,
        settings: { ...settings, attachmentFolderPath: "/" },
      });
    if (!path.endsWith("/operations")) throw Error("Unexpected route");
    const body = String(options?.body);
    writes.push(body);
    const operation = decodeProtocol(body).message;
    if (operation.type !== "operation") throw Error("Operation expected");
    const change = operation.changes[0];
    if (change.kind !== "create") throw Error("Create expected");
    if (writes.length === 1) throw new TypeError("Lost response");
    return json({
      protocolVersion: 2,
      message: {
        type: "operation_result",
        vaultId: vault.id,
        deviceId: device,
        operationId: operation.operationId,
        outcome: {
          status: "committed",
          group: {
            groupId: operation.groupId,
            operationId: operation.operationId,
            deviceId: device,
            cursor: { epoch: vault.epoch, sequence: "1" },
            files: [
              {
                kind: "live",
                fileId: change.fileId,
                path: change.path,
                revision: "1",
                sha256: change.content.sha256,
                byteLength: change.content.byteLength,
              },
            ],
          },
        },
      },
    });
  });
  const client = new BrowserClient(origin, transport, () => csrf);
  await client.login("fixture", "password");
  await expect(
    client.savePortableSettings(vault.id, settings, null),
  ).rejects.toThrow("Lost response");
  expect(await client.savePortableSettings(vault.id, settings, null)).toMatch(
    /^[a-f0-9]{64}$/,
  );
  expect(writes).toHaveLength(2);
  expect(writes[1]).toBe(writes[0]);
});

it("retries the same binary upload with CSRF and rejects mutated or oversized bytes before sending", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockRejectedValueOnce(new TypeError("lost reply"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const input = new TextEncoder().encode("ID3 synthetic attachment");
  const prepared = await prepareUpload(input);
  input.fill(0);
  await expect(client.upload(vault.id, prepared)).rejects.toThrow("lost reply");
  await client.upload(vault.id, prepared);
  const first = fetcher.mock.calls[1],
    second = fetcher.mock.calls[2];
  expect(String(first[0])).toBe(
    `${origin}/api/uploads/${vault.id}/${prepared.uploadId}`,
  );
  expect(String(second[0])).toBe(String(first[0]));
  expect(first[1]).toMatchObject({
    method: "PUT",
    credentials: "same-origin",
    redirect: "error",
  });
  expect(new Headers(first[1]?.headers).get("x-csrf-token")).toBe(csrf);
  expect(new Headers(first[1]?.headers).get("x-content-sha256")).toBe(
    prepared.sha256,
  );
  const sent = first[1]?.body;
  if (!(sent instanceof ArrayBuffer)) throw Error("fixture binary body");
  expect(new Uint8Array(sent)).toEqual(prepared.bytes);
  expect(second[1]?.body).toEqual(first[1]?.body);
  prepared.bytes.fill(0);
  await expect(client.upload(vault.id, prepared)).rejects.toMatchObject({
    code: "invalid_request",
  });
  await expect(
    prepareUpload(new Uint8Array(25 * 1024 * 1024 + 1)),
  ).rejects.toMatchObject({ code: "attachment_too_large" });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("keeps grouped attachment and note requests identical and validates every returned state", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(signedIn());
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const upload = await prepareUpload(
    new TextEncoder().encode("ID3 attachment"),
  );
  const content = await inlineContent("![[sound.mp3]]");
  const attachmentId = "fil_00000000000000000000000000000002";
  const prepared = client.prepareFiles(vault, [
    {
      kind: "create",
      fileId: attachmentId,
      path: "sound.mp3",
      content: {
        kind: "upload",
        uploadId: upload.uploadId,
        sha256: upload.sha256,
        byteLength: upload.byteLength,
      },
    },
    { kind: "update", fileId: file, expectedRevision: "1", content },
  ]);
  const operation = decodeProtocol(prepared.body).message;
  if (operation.type !== "operation") throw Error("fixture operation");
  await expect(client.write(prepared)).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(fetcher).toHaveBeenCalledOnce();
  fetcher.mockRejectedValueOnce(new TypeError("lost reply"));
  await expect(client.writeFiles(prepared)).rejects.toThrow("lost reply");
  const message: Message = {
    type: "operation_result",
    vaultId: vault.id,
    deviceId: device,
    operationId: operation.operationId,
    outcome: {
      status: "committed",
      group: {
        groupId: operation.groupId,
        operationId: operation.operationId,
        deviceId: device,
        cursor: { epoch: vault.epoch, sequence: "2" },
        files: [
          {
            kind: "live",
            fileId: attachmentId,
            path: "sound.mp3",
            revision: "1",
            sha256: upload.sha256,
            byteLength: upload.byteLength,
          },
          {
            kind: "live",
            fileId: file,
            path: "A.md",
            revision: "2",
            sha256: content.sha256,
            byteLength: content.byteLength,
          },
        ],
      },
    },
  };
  fetcher.mockResolvedValueOnce(json({ protocolVersion: 2, message }));
  expect(await client.writeFiles(prepared)).toHaveLength(2);
  expect(fetcher.mock.calls[1][1]?.body).toBe(fetcher.mock.calls[2][1]?.body);
  if (message.outcome.status !== "committed") throw Error("fixture receipt");
  const corrupted = structuredClone(message);
  if (corrupted.outcome.status !== "committed") throw Error("fixture receipt");
  corrupted.outcome.group.files[0] = {
    ...corrupted.outcome.group.files[0],
    kind: "live",
    sha256: "0".repeat(64),
    byteLength: upload.byteLength,
  };
  fetcher.mockResolvedValueOnce(
    json({ protocolVersion: 2, message: corrupted }),
  );
  await expect(client.writeFiles(prepared)).rejects.toMatchObject({
    code: "invalid_response",
  });
});

it("rejects malformed UTF-16 instead of silently replacing user text during encoding", async () => {
  await expect(inlineContent("broken \ud800")).rejects.toMatchObject({
    code: "unsupported_note",
  });
  expect((await inlineContent("\ufeffValid 😀\r\n")).byteLength).toBe(
    new TextEncoder().encode("\ufeffValid 😀\r\n").length,
  );
});

it("resolves attachment identity, verifies received bytes and rejects a raced server head", async () => {
  const content = await inlineContent("ID3 synthetic attachment");
  const state = {
    kind: "live",
    fileId: file,
    path: "sound.mp3",
    revision: "1",
    sha256: content.sha256,
    byteLength: content.byteLength,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(json(state))
    .mockResolvedValueOnce(new Response("ID3 synthetic attachment"))
    .mockResolvedValueOnce(json(state))
    .mockResolvedValueOnce(new Response("ID3 different attachment"));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  expect(await client.media(vault.id, file, "sound.mp3", true)).toEqual({
    mime: "audio/mpeg",
    data: content.base64,
  });
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({
    fileId: file,
    target: "sound.mp3",
    wiki: true,
  });
  await expect(
    client.media(vault.id, file, "sound.mp3", true),
  ).rejects.toMatchObject({ code: "invalid_response" });
});

it("keeps secrets out of browser storage and sends session cookies/CSRF without redirects", async () => {
  const saved = vi.spyOn(Storage.prototype, "setItem");
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(json({ vaults: [vault] }));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  expect(await client.login("fixture", "synthetic password")).toEqual(session);
  expect(await client.vaults()).toEqual([vault]);
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    method: "POST",
  });
  expect(
    new Headers(fetcher.mock.calls[0][1]?.headers).has("Authorization"),
  ).toBe(false);
  expect(saved).not.toHaveBeenCalled();
});

it("requires HTTPS and rejects malformed identity or duplicate/unordered file pages", async () => {
  const fetcher = vi.fn<typeof fetch>();
  await expect(
    new BrowserClient("http://localhost", fetcher).login("u", "p"),
  ).rejects.toMatchObject({ code: "https_required" });
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValueOnce(
    json({ identity: { ...session, ownerId: "../owner" }, csrfToken: csrf }),
  );
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await expect(client.login("u", "p")).rejects.toThrow();
  expect(client.session).toBeNull();
  const content = await inlineContent("note");
  const state = {
    kind: "live",
    fileId: file,
    path: "A.md",
    revision: "1",
    sha256: content.sha256,
    byteLength: 4,
  };
  expect(() =>
    filePage({
      files: [state, state],
      cursor: { epoch: vault.epoch, sequence: "1" },
      nextAfter: file,
      hasMore: false,
    }),
  ).toThrow();
});

it("imports only confirmed attachments and replays an unknown publication without replanning its identity", async () => {
  let plans = 0,
    writes = 0;
  const bodies: string[] = [],
    uploadIds: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/auth/login")) return signedIn();
    if (init?.method === "PUT") {
      uploadIds.push(url);
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/attachment-plan")) {
      plans++;
      return json({ path: "Media/sound.mp3", link: "![[Media/sound.mp3]]" });
    }
    bodies.push(String(init?.body));
    const operation = decodeProtocol(String(init?.body)).message;
    if (operation.type !== "operation") throw Error("fixture operation");
    writes++;
    if (writes === 1) throw new TypeError("lost committed reply");
    const message: Message = {
      type: "operation_result",
      vaultId: vault.id,
      deviceId: device,
      operationId: operation.operationId,
      outcome: {
        status: "committed",
        group: {
          groupId: operation.groupId,
          operationId: operation.operationId,
          deviceId: device,
          cursor: { epoch: vault.epoch, sequence: "2" },
          files: operation.changes.map((change) => {
            if (change.kind !== "create")
              throw Error(
                "Only attachments are published before explicit note save",
              );
            return {
              kind: "live",
              fileId: change.fileId,
              path: change.path,
              revision: "1",
              sha256: change.content.sha256,
              byteLength: change.content.byteLength,
            };
          }),
        },
      },
    };
    return json({ protocolVersion: 2, message });
  });
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const files = [{ name: "sound.mp3", data: btoa("ID3 synthetic attachment") }];
  await expect(
    client.importAttachments(vault, file, files, false),
  ).rejects.toThrow("lost committed reply");
  expect(await client.importAttachments(vault, file, files, false)).toEqual([
    { path: "Media/sound.mp3", link: "![[Media/sound.mp3]]" },
  ]);
  expect(plans).toBe(1);
  expect(bodies[1]).toBe(bodies[0]);
  expect(uploadIds[1]).toBe(uploadIds[0]);
});

it("loads one coherent snapshot and preserves BOM/CRLF rather than racing current bytes", async () => {
  const text = "\ufeff# Note\r\n";
  const content = await inlineContent(text);
  const state = {
    kind: "live",
    fileId: file,
    path: "A.md",
    revision: "7",
    sha256: content.sha256,
    byteLength: content.byteLength,
  } as const;
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(json({ state, base64: content.base64 }));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  expect(await client.read(vault.id, file)).toEqual({ state, text });
  expect(String(fetcher.mock.calls[1][0])).toBe(
    `${origin}/api/vaults/${vault.id}/files/${file}/note`,
  );
});

it("waits for pending login before sending logout with its CSRF token", async () => {
  let release: (value: Response) => void = () => {};
  const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      release = resolve;
    }),
  );
  const client = new BrowserClient(origin, fetcher, () => csrf);
  const pending = client.login("fixture", "password");
  const logout = client.logout();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
  release(signedIn());
  await pending;
  await logout;
  expect(
    new Headers(fetcher.mock.calls[1][1]?.headers).get("X-CSRF-Token"),
  ).toBe(csrf);
  expect(String(fetcher.mock.calls[1][0])).toBe(`${origin}/api/auth/logout`);
  expect(client.session).toBeNull();
});

it("restores CSRF only from its browser cookie and expires a rejected session visibly", async () => {
  vi.spyOn(document, "cookie", "get").mockReturnValue(
    `__Host-aether_csrf=${csrf}`,
  );
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(json(session))
    .mockResolvedValueOnce(json({ error: { code: "unauthenticated" } }, 401));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  const expired = vi.fn();
  client.onExpired = expired;
  await client.restore();
  await expect(client.files(vault)).rejects.toMatchObject({
    code: "unauthenticated",
    status: 401,
  });
  expect(
    new Headers(fetcher.mock.calls[1][1]?.headers).get("X-CSRF-Token"),
  ).toBe(csrf);
  expect(expired).toHaveBeenCalledOnce();
  expect(client.session).toBeNull();
});

it("never mixes catalog pages from different snapshots", async () => {
  const content = await inlineContent("note");
  const state = {
    kind: "live",
    fileId: file,
    path: "A.md",
    revision: "1",
    sha256: content.sha256,
    byteLength: 4,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(
      json({
        files: [state],
        cursor: { epoch: vault.epoch, sequence: "1" },
        nextAfter: file,
        hasMore: true,
      }),
    )
    .mockResolvedValueOnce(
      json({
        files: [],
        cursor: { epoch: vault.epoch, sequence: "2" },
        nextAfter: null,
        hasMore: false,
      }),
    );
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  await expect(client.files(vault)).rejects.toMatchObject({
    code: "catalog_changed",
  });
  expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual({
    after: file,
    through: { epoch: vault.epoch, sequence: "1" },
  });
});

it("retries the same prepared operation after a lost response and checks committed identity/content", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(signedIn());
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const content = await inlineContent("save\r\n");
  const prepared = client.prepare(vault, {
    kind: "update",
    fileId: file,
    expectedRevision: "1",
    content,
  });
  const operation = decodeProtocol(prepared.body).message;
  if (operation.type !== "operation") throw new Error("operation missing");
  fetcher.mockRejectedValueOnce(new TypeError("connection lost"));
  await expect(client.write(prepared)).rejects.toThrow("connection lost");
  const result: Message = {
    type: "operation_result",
    vaultId: vault.id,
    deviceId: device,
    operationId: operation.operationId,
    outcome: {
      status: "committed",
      group: {
        groupId: operation.groupId,
        operationId: operation.operationId,
        deviceId: device,
        cursor: { epoch: vault.epoch, sequence: "2" },
        files: [
          {
            kind: "live",
            fileId: file,
            path: "A.md",
            revision: "2",
            sha256: content.sha256,
            byteLength: content.byteLength,
          },
        ],
      },
    },
  };
  fetcher.mockResolvedValueOnce(json({ protocolVersion: 2, message: result }));
  expect((await client.write(prepared)).revision).toBe("2");
  expect(fetcher.mock.calls[1][1]?.body).toBe(fetcher.mock.calls[2][1]?.body);
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await client.logout();
  await expect(client.write(prepared)).rejects.toMatchObject({
    code: "operation_session_changed",
  });
});

it("rejects corrupted snapshot bytes and bounds streaming JSON before parsing", async () => {
  const content = await inlineContent("good");
  const state = {
    kind: "live",
    fileId: file,
    path: "A.md",
    revision: "1",
    sha256: content.sha256,
    byteLength: 4,
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(json({ state, base64: btoa("evil") }))
    .mockResolvedValueOnce(new Response(" ".repeat(2 * 1024 * 1024 + 1)));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  await expect(client.read(vault.id, file)).rejects.toMatchObject({
    code: "invalid_response",
  });
  await expect(client.vaults()).rejects.toMatchObject({
    code: "response_too_large",
  });
});

it("keeps prepared bytes immutable and refuses delete/groups before any server side effect", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(signedIn());
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  const content = await inlineContent("before");
  const change = {
    kind: "update",
    fileId: file,
    expectedRevision: "1",
    content,
  } as const;
  const prepared = client.prepare(vault, change);
  const body = prepared.body;
  content.base64 = btoa("mutated");
  expect(prepared.body).toBe(body);
  const parsed = JSON.parse(body);
  parsed.message.changes = [
    { kind: "delete", fileId: file, expectedRevision: "1" },
  ];
  await expect(
    client.write({ body: JSON.stringify(parsed) }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  parsed.message.changes = [change, change];
  await expect(
    client.write({ body: JSON.stringify(parsed) }),
  ).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledOnce();
});

it("retains a session when network logout fails so the user can retry its revocation", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockRejectedValueOnce(new TypeError("network down"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  await expect(client.logout()).rejects.toThrow("network down");
  expect(client.session).toEqual(session);
  await client.logout();
  expect(client.session).toBeNull();
  expect(
    new Headers(fetcher.mock.calls[2][1]?.headers).get("X-CSRF-Token"),
  ).toBe(csrf);
});

it("validates journal identity, cursor and fence while sending cookie CSRF", async () => {
  const after = { epoch: vault.epoch, sequence: "1" },
    through = { epoch: vault.epoch, sequence: "1" };
  const page = {
    type: "journal_page",
    vaultId: vault.id,
    after,
    through,
    next: after,
    hasMore: false,
    groups: [],
  };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(signedIn())
    .mockResolvedValueOnce(json({ protocolVersion: 2, message: page }))
    .mockResolvedValueOnce(
      json({
        protocolVersion: 2,
        message: { ...page, vaultId: "vlt_00000000000000000000000000000002" },
      }),
    )
    .mockResolvedValueOnce(
      json({
        protocolVersion: 2,
        message: {
          ...page,
          after: { ...after, sequence: "0" },
          next: { ...after, sequence: "0" },
          through: { ...after, sequence: "0" },
        },
      }),
    );
  const client = new BrowserClient(origin, fetcher, () => csrf);
  await client.login("fixture", "password");
  expect(await client.journal(vault, after, through)).toEqual(page);
  expect(
    new Headers(fetcher.mock.calls[1][1]?.headers).get("X-CSRF-Token"),
  ).toBe(csrf);
  expect(
    decodeProtocol(String(fetcher.mock.calls[1][1]?.body)).message,
  ).toMatchObject({ type: "journal_request", after, through });
  await expect(client.journal(vault, after, through)).rejects.toMatchObject({
    code: "invalid_response",
  });
  await expect(client.journal(vault, after, through)).rejects.toMatchObject({
    code: "invalid_response",
  });
});
