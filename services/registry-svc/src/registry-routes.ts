// What the Registry module of Uplifta Admin reads (§2, PLAN 3.8): somebody's
// story, the tokens behind their masked fields, and search by an exact ID or
// phone. Values themselves come from vault-svc alone (D33, ADR-0011).
import { prepareAudit } from "@uplifta/audit-client";
import { inScope, type Access } from "@uplifta/auth";
import { payoutCountry, uuidV7, uuidV7String } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { enqueueAll } from "@uplifta/outbox";
import { HttpProblem, principalOf, requireScope, type App } from "@uplifta/service";
import { z } from "zod";
import { personView, showPerson } from "./kyb-routes.ts";
import { beneficiaryById, type Beneficiary } from "./lifecycle.ts";
import type { Vault } from "./vault.ts";

const LOOK: Access = {
  users: ["field_officer", "verifier", "programme_manager", "risk_analyst", "auditor"],
};
/** Who may reveal anything of somebody: the vault decides which field (`READERS` there). */
const REVEAL: Access = { users: ["field_officer", "verifier", "risk_analyst"] };
/** Who may read ID and phone numbers, and so look people up by them. */
const SEARCH: Access = { users: ["verifier", "risk_analyst"] };
const byId = z.object({ id: uuidV7String });

const historyView = z.object({
  version: z.number().int(),
  action: z.string(),
  actor: z.object({ type: z.enum(["user", "service", "system"]), id: z.string() }),
  status: z.string(),
  previous_status: z.string().nullable(),
  review_reasons: z.array(z.string()),
  reason: z.string().nullable(),
  at: z.string(),
});

const token = z.string().nullable();
const tokensView = z.object({
  full_name: token,
  national_id: token,
  date_of_birth: token,
  /** Where they were enrolled, and where their household was counted. */
  enrolled_place: token,
  household_place: token,
  payout_number: token,
  photos: z.array(z.string()),
  consent_evidence: token,
});

export function registryRoutes(app: App, stores: { pool: Pool; vault: Vault }): void {
  const { pool, vault } = stores;

  app.get(
    "/beneficiaries/:id/history",
    {
      config: { access: LOOK },
      schema: { params: byId, response: { 200: z.object({ history: z.array(historyView) }) } },
    },
    async (request) => {
      const person = await beneficiaryById(pool, request.params.id);
      requireScope(request, person);
      const { rows } = await pool.query<{
        version: number;
        action: string;
        actorType: "user" | "service" | "system";
        actorId: string;
        status: string;
        previousStatus: string | null;
        reviewReasons: string[];
        reason: string | null;
        at: Date;
      }>(
        `SELECT version, action, actor_type AS "actorType", actor_id AS "actorId", status,
                previous_status AS "previousStatus", review_reasons AS "reviewReasons", reason, at
           FROM beneficiary_history WHERE beneficiary_id = $1 ORDER BY at DESC, version DESC`,
        [person.id],
      );
      return {
        history: rows.map((row: (typeof rows)[number]) => ({
          version: row.version,
          action: row.action,
          actor: { type: row.actorType, id: row.actorId },
          status: row.status,
          previous_status: row.previousStatus,
          review_reasons: row.reviewReasons,
          reason: row.reason,
          at: row.at.toISOString(),
        })),
      };
    },
  );

  // Tokens are no personal data: what is behind them, the vault tells only
  // those of its readers who give a reason.
  app.get(
    "/beneficiaries/:id/tokens",
    {
      config: { access: REVEAL },
      schema: { params: byId, response: { 200: tokensView } },
    },
    async (request) => {
      const person = await beneficiaryById(pool, request.params.id);
      requireScope(request, person);
      const { rows } = await pool.query<z.infer<typeof tokensView>>(
        `SELECT b.full_name_token AS full_name, b.national_id_token AS national_id,
                b.date_of_birth_token AS date_of_birth, b.enrolled_location_token AS enrolled_place,
                h.location_token AS household_place,
                (SELECT i.number_token FROM payout_instruments i
                  WHERE i.beneficiary_id = b.id AND i.active) AS payout_number,
                ARRAY(SELECT p.token FROM beneficiary_photos p
                       WHERE p.beneficiary_id = b.id ORDER BY p.checked_at NULLS LAST) AS photos,
                (SELECT c.evidence_token FROM consents c WHERE c.beneficiary_id = b.id
                  ORDER BY c.given_at DESC LIMIT 1) AS consent_evidence
           FROM beneficiaries b LEFT JOIN households h ON h.id = b.household_id
          WHERE b.id = $1`,
        [person.id],
      );
      const [found] = rows;
      if (found === undefined) throw new HttpProblem(404, "beneficiary_not_found");
      return found;
    },
  );

  // A POST, and never stored by the gateway (ADR-0011): the body is the number.
  app.post(
    "/beneficiaries/search",
    {
      config: { access: SEARCH },
      schema: {
        body: z.strictObject({
          country: payoutCountry,
          kind: z.enum(["national_id", "phone"]),
          value: z.string().trim().min(5).max(40),
        }),
        response: { 200: z.object({ beneficiaries: z.array(personView) }) },
      },
    },
    async (request, reply) => {
      const { country, kind, value } = request.body;
      const caller = principalOf(request);
      requireScope(request, { country });
      const tokens = await vault.lookUp(kind, country, value);
      const found = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          kind === "national_id"
            ? "SELECT id FROM beneficiaries WHERE country = $1 AND national_id_token = ANY ($2)"
            : `SELECT DISTINCT beneficiary_id AS id FROM payout_instruments i
                 JOIN beneficiaries b ON b.id = i.beneficiary_id
                WHERE b.country = $1 AND i.number_token = ANY ($2)`,
          [country, tokens],
        );
        const people: Beneficiary[] = [];
        for (const { id } of rows) {
          const person = await beneficiaryById(client, id);
          if (inScope(caller, person)) people.push(person);
        }
        // Who looked for whom, and how many were found; never the number.
        await enqueueAll(client, [
          prepareAudit({
            producer: "registry-svc",
            actor: { type: "user", id: caller.id },
            action: "beneficiary.searched",
            target: { type: "search", id: uuidV7() },
            targetVersion: 1,
            before: null,
            after: { kind, country, found: people.map((person) => person.id) },
          }),
        ]);
        return people;
      });
      return reply.header("cache-control", "no-store").send({
        beneficiaries: found.map(showPerson),
      });
    },
  );
}
