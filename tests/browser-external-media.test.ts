import { expect, it, vi } from "vitest";
import { browserExternalMedia } from "../src/services/browser/externalMedia";

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]);
it("fetches external media directly without credentials, redirects or a referrer", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(png, { headers: { "Content-Type": "image/png" } }),
    );
  const result = await browserExternalMedia(
    "https://example.test/image",
    "image",
    new AbortController().signal,
    transport,
  );
  expect(result.mime).toBe("image/png");
  expect(transport.mock.calls[0][1]).toMatchObject({
    credentials: "omit",
    redirect: "error",
    mode: "cors",
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
});
it("rejects insecure URLs, credentials, active formats, misleading signatures and oversized streams", async () => {
  const signal = new AbortController().signal;
  const transport = vi.fn<typeof fetch>();
  for (const target of [
    "http://example.test/a.png",
    "https://user:secret@example.test/a.png",
  ])
    await expect(
      browserExternalMedia(target, "image", signal, transport),
    ).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
  for (const [mime, bytes] of [
    ["image/svg+xml", "<svg/>"],
    ["text/html", "<script/>"],
    ["image/png", "<html/>"],
  ] as const) {
    transport.mockResolvedValueOnce(
      new Response(bytes, { headers: { "Content-Type": mime } }),
    );
    await expect(
      browserExternalMedia(
        "https://example.test/image",
        "image",
        signal,
        transport,
      ),
    ).rejects.toThrow();
  }
  transport.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1));
          controller.close();
        },
      }),
      { headers: { "Content-Type": "image/png" } },
    ),
  );
  await expect(
    browserExternalMedia(
      "https://example.test/image",
      "image",
      signal,
      transport,
    ),
  ).rejects.toThrow("размер");
});
it("propagates cancellation and explains browser CORS failures", async () => {
  const controller = new AbortController();
  const transport = vi
    .fn<typeof fetch>()
    .mockImplementation(async (_input, options) => {
      return new Promise((_resolve, reject) =>
        options?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        ),
      );
    });
  const pending = browserExternalMedia(
    "https://example.test/image",
    "image",
    controller.signal,
    transport,
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  transport.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await expect(
    browserExternalMedia(
      "https://example.test/image",
      "image",
      new AbortController().signal,
      transport,
    ),
  ).rejects.toThrow("CORS");
});
