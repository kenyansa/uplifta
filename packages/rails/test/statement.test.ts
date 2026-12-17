import { describe, expect, it } from "vitest";
import { money } from "@uplifta/money";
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
