import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decrypt, encrypt, hashPassword, parseKey, verifyPassword } from "./crypto.ts";

describe("crypto", () => {
  it("round-trips AES-GCM and rejects tampering", () => {
    const key = randomBytes(32);
    const blob = encrypt(key, "s3cret");
    expect(blob).not.toContain("s3cret");
    expect(decrypt(key, blob)).toBe("s3cret");
    const [iv, tag, ct] = blob.split(".");
    const flipped = `${iv}.${tag}.${ct?.slice(0, -2)}AA`;
    expect(() => decrypt(key, flipped)).toThrow();
    expect(() => decrypt(randomBytes(32), blob)).toThrow();
  });

  it("verifies scrypt hashes", () => {
    const h = hashPassword("a long password");
    expect(verifyPassword("a long password", h)).toBe(true);
    expect(verifyPassword("wrong", h)).toBe(false);
    expect(verifyPassword("x", "garbage")).toBe(false);
  });

  it("requires a 32-byte key", () => {
    expect(() => parseKey(Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    expect(parseKey(randomBytes(32).toString("base64"))).toHaveLength(32);
  });
});
