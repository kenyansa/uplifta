import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { REDACTED, isSensitiveKey, redact, scrubText } from "../src/index.ts";

describe("isSensitiveKey", () => {
  it.each([
    "phone",
    "phoneNumber",
    "PHONE_NUMBER",
    "beneficiary_phone",
    "msisdn",
    "national_id",
    "nationalId",
    "national-id-number",
    "id_number",
    "nin",
    "full_name",
    "firstName",
    "last_name",
    "surname",
    "account_name",
    "date_of_birth",
    "dob",
    "gps",
    "latitude",
    "email",
    "donorEmail",
    "card_number",
    "pan",
    "cvv",
    "password",
    "dbPassword",
    "client_secret",
    "apiKey",
    "authorization",
    "cookie",
    "token",
    "access_token",
    "pin",
  ])("treats %j as sensitive", (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    "name", // queue, service and programme names
    "phone_token", // vault tokens are what we are meant to log
    "national_id_token",
    "beneficiary_id",
    "trace_id",
    "span",
    "company",
    "amount_minor",
    "currency",
    "status",
    "service",
  ])("does not treat %j as sensitive", (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe("redact (structured values)", () => {
  it("redacts sensitive keys at any depth, including inside arrays", () => {
    expect(
      redact({
        beneficiary: {
          national_id: "12345678",
          phone: "+254712345678",
          phone_token: "tok_phone_1",
        },
        recipients: [{ msisdn: "254712345678" }],
        status: "verified",
      }),
    ).toEqual({
      beneficiary: { national_id: REDACTED, phone: REDACTED, phone_token: "tok_phone_1" },
      recipients: [{ msisdn: REDACTED }],
      status: "verified",
    });
  });

  it("scrubs PII inside the values of keys that are not sensitive", () => {
    expect(redact({ note: "call him on 0712345678" })).toEqual({
      note: "call him on [REDACTED:phone]",
    });
  });

  it("does not modify the caller's object", () => {
    const input = { phone: "+254712345678", nested: { email: "a@b.co" } };
    const copy = structuredClone(input);
    redact(input);
    expect(input).toEqual(copy);
  });

  it("serialises bigint amounts as strings instead of crashing JSON", () => {
    expect(redact({ amount: 5000n })).toEqual({ amount: "5000" });
  });

  it("handles circular references and very deep objects", () => {
    const a: Record<string, unknown> = { id: 1 };
    a["self"] = a;
    expect(redact(a)).toEqual({ id: 1, self: "[Circular]" });
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i++) deep = { child: deep };
    expect(JSON.stringify(redact(deep))).toContain("[Truncated]");
  });

  it("serialises errors with their message and stack scrubbed", () => {
    const error = new Error("payout to +254712345678 failed");
    const out = redact(error) as { type: string; message: string; stack: string };
    expect(out.type).toBe("Error");
    expect(out.message).toBe("payout to [REDACTED:phone] failed");
    expect(out.stack).not.toContain("712345678");
  });
});

describe("scrubText (free text)", () => {
  it.each([
    ["+254712345678", "phone"],
    ["+254 712 345 678", "phone"],
    ["254712345678", "phone"],
    ["0712345678", "phone"],
    ["0712 345 678", "phone"],
    ["+256772123456", "phone"],
    ["+255754123456", "phone"],
    ["+265888123456", "phone"],
    ["0991234567", "phone"],
    ["+26771234567", "phone"],
    ["+44 7700 900123", "phone"],
    ["jane.doe@example.org", "email"],
    ["4242 4242 4242 4242", "card"],
    ["4000056655665556", "card"],
    ["CM9001012345AB", "national_id"],
    ["19900101-12345-00001-23", "national_id"],
    ["Bearer abc.def-ghi", "secret"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", "secret"],
    ["sk_test_51HxYz", "secret"],
    ["whsec_abc123", "secret"],
  ])("redacts %j as %s", (pii, kind) => {
    const out = scrubText(`before ${pii} after`);
    expect(out).toBe(
      `before ${kind === "secret" && pii.startsWith("Bearer") ? "Bearer " : ""}[REDACTED:${kind}] after`,
    );
  });

  it.each([
    "trace 4bf92f3577b34da6a3ce929d0e0e4736",
    "event 01939e4c-7b2a-7c3d-9e8f-0a1b2c3d4e5f",
    "amount 5000 GBP",
    "batch of 100000 transfers",
    "2026-12-14T19:42:02.613Z",
    "card ending 4242",
    "tok_phone_8f3a9c",
    "4242 4242 4242 4241", // fails Luhn: not a card number
  ])("leaves %j alone", (text) => {
    expect(scrubText(text)).toBe(text);
  });

  it("property: an East African mobile number never survives, in any common format", () => {
    const local = fc.tuple(
      fc.constantFrom("07", "01", "06", "08", "09"),
      fc.stringMatching(/^[0-9]{8}$/),
    );
    const country = fc.constantFrom("254", "255", "256", "265");
    fc.assert(
      fc.property(
        local,
        country,
        fc.constantFrom("e164", "msisdn", "local", "spaced"),
        ([prefix, rest], cc, style) => {
          const subscriber = prefix.slice(1) + rest; // 9 digits
          const number =
            style === "e164"
              ? `+${cc}${subscriber}`
              : style === "msisdn"
                ? `${cc}${subscriber}`
                : style === "local"
                  ? `${prefix}${rest}`
                  : `${prefix}${rest.slice(0, 2)} ${rest.slice(2, 5)} ${rest.slice(5)}`;
          const out = scrubText(`pay ${number} now`);
          expect(out).not.toContain(rest.slice(-6));
          expect(out).toContain("[REDACTED:phone]");
        },
      ),
    );
  });

  it("property: hex and UUID identifiers are never mangled", () => {
    fc.assert(
      fc.property(fc.uuid(), fc.stringMatching(/^[0-9a-f]{32}$/), (uuid, hex) => {
        const text = `event ${uuid} trace ${hex}`;
        expect(scrubText(text)).toBe(text);
      }),
    );
  });
});
