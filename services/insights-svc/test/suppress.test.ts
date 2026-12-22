// The small-group rule of D46, for any groups at all.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { SMALLEST_GROUP, suppress, type Group } from "../src/suppress.ts";

const groups = fc
  .uniqueArray(
    fc.record({ key: fc.constantFrom("KE", "UG", "TZ", "MW", "BW"), beneficiaries: fc.nat(40) }),
    {
      selector: (g) => g.key,
    },
  )
  .map((all): Group[] => all);
const total = (all: readonly Group[]) => all.reduce((n, g) => n + g.beneficiaries, 0);

describe("hiding small groups (D46)", () => {
  it("never shows a group of 1 to 9", () => {
    fc.assert(
      fc.property(groups, (all) => {
        const { hidden } = suppress(all);
        for (const g of all) {
          if (g.beneficiaries > 0 && g.beneficiaries < SMALLEST_GROUP)
            expect(hidden.has(g.key)).toBe(true);
        }
      }),
    );
  });

  it("never lets the total give away fewer than 10 hidden families", () => {
    fc.assert(
      fc.property(groups, (all) => {
        const { hidden, totalHidden } = suppress(all);
        if (totalHidden) return;
        const t = total(all);
        expect(t === 0 || t >= SMALLEST_GROUP).toBe(true);
        // Total minus the shown groups is what is hidden, together.
        const hiddenTogether = total(all.filter((g) => hidden.has(g.key)));
        expect(hiddenTogether === 0 || hiddenTogether >= SMALLEST_GROUP).toBe(true);
      }),
    );
  });

  it("hides no more than it must: nothing when every group is big enough or empty", () => {
    fc.assert(
      fc.property(groups, (all) => {
        const big = all.map((g) => ({
          ...g,
          beneficiaries: g.beneficiaries < SMALLEST_GROUP ? 0 : g.beneficiaries,
        }));
        expect(suppress(big)).toEqual({ hidden: new Set(), totalHidden: false });
      }),
    );
  });

  it("hides the smallest group shown when one hidden group alone would be given away", () => {
    const { hidden, totalHidden } = suppress([
      { key: "KE", beneficiaries: 40 },
      { key: "UG", beneficiaries: 12 },
      { key: "MW", beneficiaries: 3 },
    ]);
    expect([...hidden].sort()).toEqual(["MW", "UG"]);
    expect(totalHidden).toBe(false);
  });

  it("hides the total when it is small, or everything hidden is still fewer than 10", () => {
    expect(suppress([{ key: "MW", beneficiaries: 4 }])).toEqual({
      hidden: new Set(["MW"]),
      totalHidden: true,
    });
    expect(
      suppress([
        { key: "MW", beneficiaries: 4 },
        { key: "BW", beneficiaries: 3 },
      ]),
    ).toEqual({ hidden: new Set(["MW", "BW"]), totalHidden: true });
  });
});
