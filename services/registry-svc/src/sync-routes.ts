// The API of Uplifta Field's sync (§9.3): phones, records up, files in parts,
// changes down, and what people decide about records that were held.
import type { Access } from "@uplifta/auth";
import { sha256Hex, uuidV7String } from "@uplifta/contracts";
import { HttpProblem, principalOf, requireScope, type App } from "@uplifta/service";
import { z } from "zod";
import type { Dependencies } from "./app.ts";
import {
  activeDeviceOf,
  deviceOf,
  devices,
  registerDevice,
  revokeDevice,
  type Device,
} from "./devices.ts";
import { FILE_TYPES, putUploadPart, startUpload, type FieldFile } from "./field-files.ts";
import { RECORD_FORM, changesFor, isCursor, ownRecord } from "./feed.ts";
import { programmeById } from "./programmes.ts";
import {
  HELD_DECIDERS,
  HOLD_REASONS,
  decideHeld,
  heldRevisions,
  receive,
  type HeldRevision,
  type Outcome,
} from "./sync.ts";
import { PART_BYTES } from "./vault.ts";

const FIELD: Access = { users: ["field_officer"] };
/** Who may revoke any phone: one that is lost should not wait for its officer. */
const REVOKE_ANY = ["admin", "programme_manager", "risk_analyst"] as const;
const DEVICES: Access = { users: ["field_officer", ...REVOKE_ANY] };
const HELD: Access = { users: ["verifier", "programme_manager", "risk_analyst", "auditor"] };
const DECIDE_HELD: Access = {
  users: [...new Set(Object.values(HELD_DECIDERS).flat())],
};

const reason = z.string().trim().min(5).max(500);
const base64 = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "expected base64");
const deviceQuery = z.strictObject({ device_id: uuidV7String });

const deviceView = z.object({
  device_id: z.string(),
  officer_id: z.string(),
  label: z.string(),
  status: z.enum(["active", "revoked"]),
  registered_at: z.string(),
  last_seen_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
});
const showDevice = (device: Device) => ({
  device_id: device.id,
  officer_id: device.officerId,
  label: device.label,
  status: device.status,
  registered_at: device.registeredAt.toISOString(),
  last_seen_at: device.lastSeenAt?.toISOString() ?? null,
  revoked_at: device.revokedAt?.toISOString() ?? null,
});

const outcomeView = z.object({
  revision_id: z.string(),
  outcome: z.enum(["applied", "held", "discarded", "refused", "retry"]),
  revision: z.number().int().optional(),
  hold_reason: z.enum(HOLD_REASONS).optional(),
  problem: z.string().nullable().optional(),
});
const showOutcome = (outcome: Outcome) => ({
  revision_id: outcome.revisionId,
  outcome: outcome.outcome,
  ...(outcome.outcome === "applied" ? { revision: outcome.revision } : {}),
  ...(outcome.outcome === "held"
    ? { hold_reason: outcome.holdReason, problem: outcome.problem }
    : {}),
  ...(outcome.outcome === "refused" ? { problem: outcome.problem } : {}),
});

const fileView = z.object({
  file_id: z.string(),
  kind: z.enum(["photo", "consent_evidence"]),
  size: z.number().int(),
  parts: z.number().int(),
  missing: z.array(z.number().int()),
  complete: z.boolean(),
});
const showFile = (file: FieldFile) => ({
  file_id: file.id,
  kind: file.kind,
  size: file.size,
  parts: file.parts,
  missing: file.missing,
  complete: file.complete,
});

const heldView = z.object({
  revision_id: z.string(),
  record_id: z.string(),
  kind: z.enum(["household", "enrollment"]),
  programme_id: z.string(),
  beneficiary_id: z.string(),
  device_id: z.string(),
  officer_id: z.string(),
  base_revision: z.number().int(),
  current_revision: z.number().int(),
  hold_reason: z.enum(HOLD_REASONS),
  problem: z.string().nullable(),
  recorded_at: z.string(),
  received_at: z.string(),
});
const showHeld = (held: HeldRevision) => ({
  revision_id: held.id,
  record_id: held.recordId,
  kind: held.kind,
  programme_id: held.programmeId,
  beneficiary_id: held.beneficiaryId,
  device_id: held.deviceId,
  officer_id: held.officerId,
  base_revision: held.baseRevision,
  current_revision: held.currentRevision,
  hold_reason: held.holdReason,
  problem: held.problem,
  recorded_at: held.recordedAt.toISOString(),
  received_at: held.receivedAt.toISOString(),
});

const userOf = (request: Parameters<typeof principalOf>[0]) => {
  const principal = principalOf(request);
  if (principal.type !== "user") throw new HttpProblem(403, "forbidden");
  return principal;
};

export function syncRoutes(app: App, dependencies: Dependencies): void {
  const { pool, vault, logger } = dependencies;
  const stores = { pool, vault, logger };

  // While the officer is signed in: the phone's key comes from here on.
  app.post(
    "/devices",
    {
      config: { access: FIELD },
      schema: {
        body: z.strictObject({
          device_id: uuidV7String,
          public_key: z.string().min(40).max(400),
          label: z.string().trim().min(1).max(60),
        }),
        response: { 200: deviceView, 201: deviceView },
      },
    },
    async (request, reply) => {
      const { body } = request;
      const { device, created } = await registerDevice(
        pool,
        { id: body.device_id, publicKey: body.public_key, label: body.label },
        userOf(request).id,
      );
      return reply.code(created ? 201 : 200).send(showDevice(device));
    },
  );

  app.get(
    "/devices",
    {
      config: { access: DEVICES },
      schema: { response: { 200: z.object({ devices: z.array(deviceView) }) } },
    },
    async (request) => {
      const caller = userOf(request);
      const all = caller.roles.some((role) => (REVOKE_ANY as readonly string[]).includes(role));
      return { devices: (await devices(pool, all ? undefined : caller.id)).map(showDevice) };
    },
  );

  app.post(
    "/devices/:id/revoke",
    {
      config: { access: DEVICES },
      schema: {
        params: z.object({ id: uuidV7String }),
        body: z.strictObject({ reason }),
        response: { 200: deviceView },
      },
    },
    async (request) => {
      const caller = userOf(request);
      const device = await revokeDevice(pool, request.params.id, request.body.reason, {
        id: caller.id,
        mayRevokeAny: caller.roles.some((role) => (REVOKE_ANY as readonly string[]).includes(role)),
      });
      return showDevice(device);
    },
  );

  // Each item is signed by the phone. A revoked phone's are kept, for a person.
  app.post(
    "/sync/records",
    {
      config: { access: FIELD },
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: z.strictObject({
          device_id: uuidV7String,
          /** The phone's clock as it sends: how far off it is. */
          device_time: z.iso.datetime(),
          items: z
            .array(
              z.strictObject({
                revision_id: uuidV7String,
                record_id: uuidV7String,
                seq: z.number().int().min(1),
                base_revision: z.number().int().min(0),
                payload: z.string().min(2).max(32_768),
                signature: base64.min(80).max(120),
              }),
            )
            .min(1)
            .max(50),
        }),
        response: { 200: z.object({ outcomes: z.array(outcomeView) }) },
      },
    },
    async (request) => {
      const { body } = request;
      const outcomes = await receive(stores, userOf(request), {
        deviceId: body.device_id,
        deviceTime: new Date(body.device_time),
        items: body.items.map((item) => ({
          revisionId: item.revision_id,
          recordId: item.record_id,
          seq: item.seq,
          baseRevision: item.base_revision,
          payload: item.payload,
          signature: item.signature,
        })),
      });
      return { outcomes: outcomes.map(showOutcome) };
    },
  );

  app.get(
    "/sync/changes",
    {
      config: { access: FIELD },
      schema: {
        querystring: deviceQuery.extend({
          cursor: z.string().refine(isCursor, "expected a cursor this service gave").optional(),
          limit: z.coerce.number().int().min(1).max(1000).default(500),
        }),
        response: {
          200: z.object({
            record_form: z.number().int(),
            server_time: z.string(),
            programmes: z
              .array(
                z.object({
                  programme_id: z.string(),
                  name: z.string(),
                  country: z.string(),
                  template: z.string(),
                  census_required: z.boolean(),
                  announced: z.boolean(),
                  areas: z.array(z.object({ area_id: z.string(), name: z.string() })),
                }),
              )
              .nullable(),
            people: z.array(
              z.object({
                beneficiary_id: z.string(),
                status: z.string(),
                needs_correction: z.boolean(),
                version: z.number().int(),
              }),
            ),
            records: z.array(
              z.object({
                record_id: z.string(),
                kind: z.string(),
                programme_id: z.string(),
                beneficiary_id: z.string(),
                revision: z.number().int(),
                revision_id: z.string().nullable(),
                changes: z.array(
                  z.object({
                    revision_id: z.string(),
                    device_id: z.string(),
                    state: z.string(),
                    hold_reason: z.string().nullable(),
                    problem: z.string().nullable(),
                  }),
                ),
              }),
            ),
            cursor: z.string(),
            more: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      const officer = userOf(request);
      const { query } = request;
      await activeDeviceOf(pool, query.device_id, officer.id);
      await pool.query("UPDATE devices SET last_seen_at = now() WHERE id = $1", [query.device_id]);
      const changes = await changesFor(pool, officer, query.cursor, query.limit);
      return {
        record_form: RECORD_FORM,
        server_time: new Date().toISOString(),
        programmes:
          changes.programmes?.map((p) => ({
            programme_id: p.id,
            name: p.name,
            country: p.country,
            template: p.template,
            census_required: p.censusRequired,
            announced: p.announced,
            areas: p.areas.map((a) => ({ area_id: a.id, name: a.name })),
          })) ?? null,
        people: changes.people.map((p) => ({
          beneficiary_id: p.beneficiaryId,
          status: p.status,
          needs_correction: p.needsCorrection,
          version: p.version,
        })),
        records: changes.records.map((r) => ({
          record_id: r.recordId,
          kind: r.kind,
          programme_id: r.programmeId,
          beneficiary_id: r.beneficiaryId,
          revision: r.revision,
          revision_id: r.revisionId,
          changes: r.changes.map((c) => ({
            revision_id: c.revisionId,
            device_id: c.deviceId,
            state: c.state,
            hold_reason: c.holdReason,
            problem: c.problem,
          })),
        })),
        cursor: changes.cursor,
        more: changes.more,
      };
    },
  );

  // An officer's own record, for another phone of theirs. Personal: never stored on the way.
  app.get(
    "/sync/records/:revision_id",
    {
      config: { access: FIELD },
      schema: {
        params: z.object({ revision_id: uuidV7String }),
        querystring: deviceQuery,
        response: { 200: z.object({ record_id: z.string(), payload: z.string() }) },
      },
    },
    async (request, reply) => {
      const officer = userOf(request);
      const device = await activeDeviceOf(pool, request.query.device_id, officer.id);
      const { payloadToken, recordId } = await ownRecord(
        pool,
        officer.id,
        request.params.revision_id,
      );
      const bytes = await vault.readFile(
        payloadToken,
        `Officer ${officer.id} takes record ${recordId} to phone ${device.id}`,
      );
      return reply
        .header("cache-control", "no-store")
        .send({ record_id: recordId, payload: bytes.toString("utf8") });
    },
  );

  app.post(
    "/sync/files",
    {
      config: { access: FIELD },
      schema: {
        body: z.strictObject({
          device_id: uuidV7String,
          file_id: uuidV7String,
          programme_id: uuidV7String,
          kind: z.enum(["photo", "consent_evidence"]),
          content_type: z.string().min(3).max(100),
          size: z.number().int().min(1),
          sha256: sha256Hex,
        }),
        response: { 200: fileView },
      },
    },
    async (request) => {
      const officer = userOf(request);
      const { body } = request;
      const device = await deviceOf(pool, body.device_id, officer.id);
      const { country } = await programmeById(pool, body.programme_id);
      requireScope(request, { country, programmeId: body.programme_id });
      const types: readonly string[] = FILE_TYPES[body.kind];
      if (!types.includes(body.content_type)) throw new HttpProblem(422, "wrong_content_type");
      const file = await startUpload(stores, device, {
        id: body.file_id,
        programmeId: body.programme_id,
        kind: body.kind,
        contentType: body.content_type,
        size: body.size,
        sha256: body.sha256,
      });
      return showFile(file);
    },
  );

  app.put(
    "/sync/files/:id/parts/:n",
    {
      config: { access: FIELD },
      bodyLimit: Math.ceil((PART_BYTES * 4) / 3) + 1024,
      schema: {
        params: z.object({ id: uuidV7String, n: z.coerce.number().int().min(0).max(1000) }),
        body: z.strictObject({ device_id: uuidV7String, data: base64.min(4) }),
        response: { 200: fileView },
      },
    },
    async (request) => {
      const officer = userOf(request);
      const { params, body } = request;
      const device = await deviceOf(pool, body.device_id, officer.id);
      const file = await putUploadPart(
        stores,
        device,
        params.id,
        params.n,
        Buffer.from(body.data, "base64"),
      );
      return showFile(file);
    },
  );

  app.get(
    "/programmes/:id/held",
    {
      config: { access: HELD },
      schema: {
        params: z.object({ id: uuidV7String }),
        querystring: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: { 200: z.object({ held: z.array(heldView), next: z.string().nullable() }) },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const page = await heldRevisions(pool, { programmeId: id, ...request.query });
      return { held: page.held.map(showHeld), next: page.next };
    },
  );

  app.post(
    "/held/:id/decisions",
    {
      config: { access: DECIDE_HELD },
      schema: {
        params: z.object({ id: uuidV7String }),
        body: z.strictObject({ decision: z.enum(["apply", "discard"]), reason }),
        response: { 200: outcomeView },
      },
    },
    async (request) =>
      showOutcome(await decideHeld(stores, request.params.id, request.body, userOf(request))),
  );
}
