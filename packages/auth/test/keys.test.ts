import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  formatPublicKeys,
  generateServiceKey,
  parsePrivateKey,
  parsePublicKeys,
} from "../src/index.ts";

describe("service keys", () => {
  it("public ones survive the trip through an environment variable", () => {
    const text = formatPublicKeys([
      ["payout-svc", generateServiceKey()],
      ["recon-svc", generateServiceKey()],
    ]);
    expect(text).not.toMatch(/\s/);
    expect([...parsePublicKeys(text).keys()]).toEqual(["payout-svc", "recon-svc"]);
  });

  it("errors never show a private key", () => {
    const broken = generateServiceKey().slice(4);
    expect(() => parsePrivateKey(broken)).toThrow("a service's private key cannot be read");
    const { privateKey } = generateKeyPairSync("x25519");
    const other = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    expect(() => parsePrivateKey(other)).toThrow(/Ed25519/);
  });

  it("a list with an unknown, repeated or broken entry is refused whole", () => {
    const good = formatPublicKeys([["payout-svc", generateServiceKey()]]);
    expect(() => parsePublicKeys("")).toThrow();
    expect(() => parsePublicKeys(`${good},${good}`)).toThrow(/once/);
    expect(() => parsePublicKeys(good.replace("payout", "refund"))).toThrow(/once/);
    expect(() => parsePublicKeys(`${good},recon-svc:AAAA`)).toThrow(/recon-svc/);
    // A private key pasted where a public one belongs must not be accepted.
    expect(() => parsePublicKeys(`recon-svc:${generateServiceKey()}`)).toThrow(/recon-svc/);
  });
});
