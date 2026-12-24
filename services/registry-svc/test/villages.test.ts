// The demo's census. What stands out in it has to be what was planted, by the
// rules of vault-svc and risk-svc themselves, and nothing else.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { officerSignals, scoreOf, USUAL, type EnrolledPerson } from "../../risk-svc/src/signals.ts";
import { ALIKE, likeness } from "../../vault-svc/src/alike.ts";
import { normalise, type Kind } from "../../vault-svc/src/fields.ts";
import { DEMO } from "../seed/people.ts";
import { seedRegistry, seedVillages, type Registered } from "../seed/seed.ts";
import { DISHONEST_OFFICER, VILLAGES, type Village } from "../seed/villages.ts";
import { cellOf } from "../src/places.ts";
import { cellToParent } from "h3-js";
import { startHarness } from "./harness.ts";

const everybody = ({ households, planted }: Village) => [...households, ...planted];
const enrolled = (village: Village) =>
  everybody(village).flatMap(({ enrollment, ...household }) =>
    enrollment === null ? [] : [{ ...household, ...enrollment }],
  );
const all = VILLAGES.flatMap(everybody);

describe("the demo's census", () => {
  it("is of 500 households, each in its programme's area and with an id of its own", () => {
    expect(all).toHaveLength(500);
    expect(new Set(all.map(({ id }) => id)).size).toBe(500);
    for (const village of VILLAGES) {
      const cells = new Set(village.area.cells);
      for (const { place } of everybody(village)) {
        expect(cells).toContain(cellToParent(cellOf(place), 7));
      }
      const names = village.households.map(({ fullName }) => fullName);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("has only values that vault-svc takes", () => {
    for (const village of VILLAGES) {
      for (const person of enrolled(village)) {
        const values: [Kind, string][] = [
          ["full_name", person.fullName],
          ["national_id", person.nationalId],
          ["date_of_birth", person.dateOfBirth],
          ["phone", person.phone],
          ["gps", person.place],
        ];
        for (const [kind, value] of values) {
          expect(normalise(kind, value, village.country), `${kind} ${value}`).toBeDefined();
        }
      }
    }
  });

  it("has nobody who looks like another, but those planted", () => {
    const found = VILLAGES.flatMap((village) => {
      const demo = DEMO.find(({ programme }) => programme.id === village.programmeId);
      const people = [
        ...(demo?.people ?? []),
        ...enrolled(village).map((person) => ({ ...person, status: "enrolled" })),
      ];
      return people.flatMap((one, n) =>
        people.slice(n + 1).flatMap((other) => {
          const score = likeness(one, other);
          return score >= ALIKE ? [{ id: other.id, score }] : [];
        }),
      );
    });
    const labels = new Map(
      VILLAGES.flatMap(({ planted }) => planted).map(({ id, fullName }) => [id, fullName]),
    );
    expect(found.filter(({ id }) => !labels.has(id))).toEqual([]);
    const scores = found.map(({ score }) => score);
    // The same ID card, two with their names turned round, and one misspelt.
    expect(scores).toHaveLength(4);
    expect(scores.filter((score) => score === 100)).toHaveLength(3);
  });

  it("points risk-svc to one officer, and to no other", () => {
    const suspected = VILLAGES.flatMap((village) => {
      const people = enrolled(village);
      return [...new Set(people.map(({ officer }) => officer))].filter((officer) => {
        const theirs = people.filter((person) => person.officer === officer);
        const signals = officerSignals(
          theirs.map((person): EnrolledPerson => {
            const others = people.filter(({ id }) => id !== person.id);
            const at = new Date();
            const recordedAt = new Date(at);
            recordedAt.setUTCHours(person.hour, 0, 0, 0);
            return {
              id: person.id,
              country: village.country,
              enrolledAt: at,
              recordedAt,
              samePoint: others.filter(({ place }) => place === person.place).map(({ id }) => id),
              samePhoto: [],
              agentId: person.agentId,
              sharedWith: others.filter(({ phone }) => phone === person.phone).map(({ id }) => id),
            };
          }),
        );
        return scoreOf(signals) >= USUAL.caseFrom;
      });
    });
    expect(suspected).toEqual([DISHONEST_OFFICER]);
  });
});

describe("seeding it", () => {
  let harness: Awaited<ReturnType<typeof startHarness>>;
  const known: Registered[] = [];
  const stores = () => ({
    pool: harness.pool,
    vault: harness.stores.vault,
    logger: harness.logger,
    keepPerson: (person: Registered) => {
      known.push(person);
      return Promise.resolve();
    },
  });
  const count = async (sql: string) =>
    (await harness.pool.query<{ n: number }>(`SELECT count(*)::integer AS n FROM ${sql}`)).rows[0]
      ?.n;
  beforeAll(async () => {
    harness = await startHarness();
    harness.world.looks = true;
    const ledger = { openProgramme: () => Promise.resolve() };
    await seedRegistry({ ...stores(), ledger });
  });
  afterAll(() => harness.close());

  it("goes on where it was cut short, and adds nothing the second time", async () => {
    let calls = 0;
    const { vault } = harness.stores;
    const cut = {
      ...vault,
      tokenise: (...asked: Parameters<typeof vault.tokenise>) =>
        ++calls > 100 ? Promise.reject(new Error("cut short")) : vault.tokenise(...asked),
    };
    await expect(seedVillages({ ...stores(), vault: cut })).rejects.toThrow("cut short");
    const before = (await count("households")) ?? 0;
    expect(before).toBeGreaterThan(0);
    expect(await seedVillages(stores())).toBe(500 - before);
    expect(await seedVillages(stores())).toBe(0);
    expect(await count("households")).toBe(500);
    expect(await count("households WHERE area_id IS NULL")).toBe(0);
    const people = VILLAGES.flatMap(enrolled);
    expect(await count("beneficiaries WHERE enrolled_at IS NOT NULL")).toBe(people.length);
    expect(await count("payout_instruments WHERE sharing_checked_at IS NULL")).toBe(0);
  });

  it("has the service find those who were planted", async () => {
    const { rows } = await harness.pool.query<{ id: string; reasons: string[] }>(
      `SELECT beneficiary_id AS id, array_agg(DISTINCT reason ORDER BY reason) AS reasons
         FROM review_reasons WHERE closed_at IS NULL GROUP BY 1`,
    );
    const reasons = new Map(rows.map(({ id, reasons: why }) => [id, why]));
    const [siaya] = VILLAGES;
    const [sameId, , , samePhone, ...ghosts] = siaya?.planted ?? [];
    // How alike names are is the vault's to say: the test above, and `npm run seed:demo`.
    expect(reasons.get(sameId?.id ?? "")).toEqual(["same_national_id"]);
    expect(reasons.get(samePhone?.id ?? "")).toEqual(["number_shared"]);
    expect(ghosts).toHaveLength(5);
    expect(reasons.get(ghosts[4]?.id ?? "")).toEqual(["number_shared_by_many"]);
    const planted = new Set(VILLAGES.flatMap((village) => village.planted.map(({ id }) => id)));
    expect([...reasons.keys()].filter((id) => !planted.has(id))).toEqual([]);
  });

  it("leaves nobody's data outside the vault, and none of the planted in the ID register", async () => {
    const { rows } = await harness.pool.query<{ row: string }>(
      "SELECT t::text AS row FROM outbox t",
    );
    const sent = rows.map(({ row }) => row).join("\n");
    for (const { fullName, nationalId, phone } of VILLAGES.flatMap(enrolled)) {
      for (const value of [fullName, nationalId, phone]) expect(sent).not.toContain(value);
    }
    const register = new Set(known.map(({ nationalId }) => nationalId));
    const [, , , , ghost] = VILLAGES[0]?.planted ?? [];
    expect(register).not.toContain(ghost?.enrollment?.nationalId);
  });
});
