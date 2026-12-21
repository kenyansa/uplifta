import { PAYOUT_CURRENCY, RAILS } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { simulatedRails } from "../src/simulator.ts";
import { parseCsv, parseStatement } from "../src/statement.ts";
import { StatementError } from "../src/types.ts";

describe("CSV", () => {
  it.each([
    [
      "a,b\r\n1,2\r\n",
      [
        ["a", "b"],
        ["1", "2"],
      ],
    ],
    [
      "a,b\n1,2",
      [
        ["a", "b"],
        ["1", "2"],
      ],
    ],
    ['"x, y","say ""hi""","two\nlines"\n', [["x, y", 'say "hi"', "two\nlines"]]],
    [
      "a,\n,b\n",
      [
        ["a", ""],
        ["", "b"],
      ],
    ],
    ["a,", [["a", ""]]],
    ["\uFEFFa\n", [["a"]]],
    ["", []],
  ])("%j", (text, rows) => {
    expect(parseCsv(text)).toEqual(rows);
  });

  it.each(['"never closed', 'a"b,c', '"a"b,c'])("%j is not CSV", (text) => {
    expect(() => parseCsv(text)).toThrow(StatementError);
  });
});

describe("a statement", () => {
  const columns = { railId: "Id", reference: "Ref", amount: "Amount", at: "Time" };
  const read = (file: string, utcOffsetHours?: number) =>
    parseStatement(file, "mpesa-ke", "KES", {
      ...columns,
      ...(utcOffsetHours === undefined ? {} : { utcOffsetHours }),
    });

  it("is read by the names of its columns, with local times", () => {
    const file = "Time,Name,Amount,Ref,Id\n2026-12-17 01:30:00,Jane,1300.50,r1,ABC\n";
    expect(read(file, 3)).toEqual([
      {
        railId: "ABC",
        reference: "r1",
        amount: money(130_050n, "KES"),
        at: new Date("2026-12-16T22:30:00Z"),
      },
    ]);
    expect(read(file.replace("2026-12-17 01:30:00", "2026-12-17T01:30:00+03:00"))).toHaveLength(1);
  });

  it.each([
    ["no such column", "Time,Amount,Ref\n"],
    ["a missing cell", "Id,Ref,Amount,Time\nA,r,1.00\n"],
    ["no id", "Id,Ref,Amount,Time\n,r,1.00,2026-12-17T00:00:00Z\n"],
    ["not an amount", "Id,Ref,Amount,Time\nA,r,1e3,2026-12-17T00:00:00Z\n"],
    ["too many decimals", "Id,Ref,Amount,Time\nA,r,1.005,2026-12-17T00:00:00Z\n"],
    ["money that came in", "Id,Ref,Amount,Time\nA,r,-1.00,2026-12-17T00:00:00Z\n"],
    ["not a time", "Id,Ref,Amount,Time\nA,r,1.00,yesterday\n"],
    ["a time of nowhere", "Id,Ref,Amount,Time\nA,r,1.00,2026-12-17 00:00:00\n"],
    ["a good line before a bad one", "Id,Ref,Amount,Time\nA,r,1.00,2026-12-17T00:00:00Z\nB,r,x,\n"],
  ])("with %s is refused whole", (_what, file) => {
    expect(() => read(file)).toThrow(StatementError);
  });

  it("an error names the line, not what is in it", () => {
    const file = "Id,Ref,Amount,Time\nA,Jane Doe,oops,2026-12-17T00:00:00Z\n";
    expect(() => read(file)).toThrow("line 2 of the mpesa-ke statement: not an amount");
  });
});

describe("a statement written for a rail (D39)", () => {
  const rails = simulatedRails({
    baseUrl: "http://127.0.0.1:1",
    secret: "s".repeat(32),
    callbackBaseUrl: "http://127.0.0.1:1",
  });
  const second = 1000;
  // Its clocks show whole seconds, between 2020 and 2040.
  const at = fc
    .integer({ min: Date.UTC(2020, 0, 1) / second, max: Date.UTC(2040, 0, 1) / second })
    .map((seconds) => new Date(seconds * second));

  it.each([...rails.values()].map((rail) => [rail.rail, rail]))(
    "of %s is read back as it was written",
    (name, rail) => {
      const currency = PAYOUT_CURRENCY[RAILS[name].country];
      const line = fc.record({
        // Commas and quotes too: CSV has to keep them.
        railId: fc.string({ minLength: 1, maxLength: 20 }).filter((id) => id.trim() === id),
        reference: fc.uuid(),
        amount: fc.bigInt({ min: 1n, max: 10n ** 12n }).map((minor) => money(minor, currency)),
        at,
      });
      fc.assert(
        fc.property(fc.array(line, { maxLength: 30 }), (lines) => {
          expect(rail.parseStatement(rail.writeStatement(lines))).toEqual(lines);
        }),
      );
    },
  );

  it("of a day starts at midnight by the rail's clocks", () => {
    const mpesa = rails.get("mpesa-ke");
    expect(mpesa?.statementDay("2027-01-15")).toEqual([
      new Date("2027-01-14T21:00:00Z"),
      new Date("2027-01-15T21:00:00Z"),
    ]);
    expect(() => mpesa?.statementDay("15 January")).toThrow(StatementError);
  });
});
