import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import fixtures from "../fixtures/protocol/v1.json";
import {
  decodeProtocol,
  encodeProtocol,
  MAX_JSON_BYTES,
  PROTOCOL_VERSION,
  ProtocolDecodeError,
} from "../src/protocol/codec";

describe("shared Rust/TypeScript protocol fixtures", () => {
  it("pins the wire version independently of the application version", () => {
    expect(fixtures.protocolVersion).toBe(PROTOCOL_VERSION);
  });
  for (const fixture of fixtures.valid) {
    it(`accepts and roundtrips ${fixture.name}`, () => {
      const parsed = decodeProtocol(JSON.stringify(fixture.envelope));
      expect(parsed).toEqual(fixture.envelope);
      expect(JSON.parse(encodeProtocol(parsed))).toEqual(fixture.envelope);
      expect(decodeProtocol(encodeProtocol(parsed))).toEqual(parsed);
      if (parsed.message.type === "operation") {
        for (const change of parsed.message.changes) {
          if (
            (change.kind === "create" ||
              change.kind === "update" ||
              change.kind === "rename") &&
            change.content?.kind === "inline"
          ) {
            const bytes = Buffer.from(change.content.base64, "base64");
            expect(bytes.length).toBe(change.content.byteLength);
            expect(createHash("sha256").update(bytes).digest("hex")).toBe(
              change.content.sha256,
            );
          }
        }
      }
    });
  }
  for (const fixture of fixtures.invalid) {
    it(`rejects ${fixture.name}`, () => {
      expect(() =>
        decodeProtocol(JSON.stringify(fixture.envelope)),
      ).toThrowError(ProtocolDecodeError);
      try {
        decodeProtocol(JSON.stringify(fixture.envelope));
      } catch (error) {
        expect(error).toHaveProperty("code", fixture.error);
      }
    });
  }
  for (const fixture of fixtures.invalidJson) {
    it(`rejects ${fixture.name}`, () => {
      expect(() => decodeProtocol(fixture.json)).toThrowError(
        ProtocolDecodeError,
      );
    });
  }
  it("aligns integral numeric spellings with Rust without numeric revision coercion", () => {
    const parsed = decodeProtocol(
      '{"protocolVersion":1e0,"message":{"type":"error","error":{"code":"rate_limited","retryAfterMs":1.0}}}',
    );
    expect(parsed.message).toEqual({
      type: "error",
      error: { code: "rate_limited", retryAfterMs: 1 },
    });
  });
  it("rejects an oversized body before parsing", () => {
    expect(() => decodeProtocol(" ".repeat(MAX_JSON_BYTES + 1))).toThrowError(
      ProtocolDecodeError,
    );
  });
});
