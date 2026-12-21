// Officers' phones (§9.3). Each makes a key pair of its own and signs every
// record with it; we keep only the public half. A lost phone is revoked, and
// what it still sends is kept aside for a person.
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";

/** More would mean phones nobody keeps track of. */
export const MAX_ACTIVE_DEVICES = 3;

export interface Device {
  id: string;
  officerId: string;
  publicKey: string;
  label: string;
  status: "active" | "revoked";
  lastSeq: number;
  clockAheadMs: number;
  registeredAt: Date;
  lastSeenAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
}
const DEVICE = `id, officer_id AS "officerId", public_key AS "publicKey", label, status,
  last_seq::int AS "lastSeq", clock_ahead_ms::int AS "clockAheadMs", registered_at AS "registeredAt",
  last_seen_at AS "lastSeenAt", revoked_at AS "revokedAt", revoked_by AS "revokedBy"`;

const keyFrom = (base64: string): KeyObject =>
  createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" });

/** An ECDSA P-256 public key, as base64 of its DER form: what WebCrypto makes on any phone. */
export function isDeviceKey(base64: string): boolean {
  try {
    const key = keyFrom(base64);
    return (
      key.asymmetricKeyType === "ec" &&
      key.asymmetricKeyDetails?.namedCurve === "prime256v1" &&
      Buffer.from(base64, "base64").toString("base64") === base64
    );
  } catch {
    return false;
  }
}

export const sha256Of = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");

export interface SignedRevision {
  deviceId: string;
  seq: number;
  revisionId: string;
  recordId: string;
  baseRevision: number;
  /** The record, exactly as the phone wrote it. */
  payload: string;
}
/** What a phone signs for each change of a record. The phone builds the same text. */
export const signedText = (item: SignedRevision): string =>
  [
    "uplifta-field-record:v1",
    item.deviceId,
    String(item.seq),
    item.revisionId,
    item.recordId,
    String(item.baseRevision),
    sha256Of(item.payload),
  ].join("\n");

/** WebCrypto signs as r and s side by side, 64 bytes. */
export function isSignedBy(device: Device, item: SignedRevision, signature: string): boolean {
  try {
    return verify(
      "sha256",
      Buffer.from(signedText(item)),
      { key: keyFrom(device.publicKey), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64"),
    );
  } catch {
    return false;
  }
}

export async function findDevice(
  db: Queryable,
  id: string,
  lock = false,
): Promise<Device | undefined> {
  const { rows } = await db.query<Device>(
    `SELECT ${DEVICE} FROM devices WHERE id = $1 ${lock ? "FOR UPDATE" : ""}`,
    [id],
  );
  return rows[0];
}

/** The officer's own phone, active or not. Anybody else's is not there for them. */
export async function deviceOf(db: Queryable, id: string, officer: string, lock = false) {
  const device = await findDevice(db, id, lock);
  if (device?.officerId !== officer) throw new HttpProblem(404, "device_not_found");
  return device;
}

/** Active only: a revoked phone is told so, and gets nothing more. */
export async function activeDeviceOf(db: Queryable, id: string, officer: string) {
  const device = await deviceOf(db, id, officer);
  if (device.status !== "active") throw new HttpProblem(403, "device_revoked");
  return device;
}

export async function devices(db: Queryable, officer?: string): Promise<Device[]> {
  const { rows } = await db.query<Device>(
    `SELECT ${DEVICE} FROM devices WHERE $1::text IS NULL OR officer_id = $1
      ORDER BY officer_id, registered_at`,
    [officer ?? null],
  );
  return rows;
}

const auditable = ({ id, officerId, label, status }: Device) => ({
  id,
  officer_id: officerId,
  label,
  status,
});

/** Safe to repeat with one id and key. The officer must be signed in to do it. */
export async function registerDevice(
  pool: Pool,
  { id, publicKey, label }: { id: string; publicKey: string; label: string },
  officer: string,
): Promise<{ device: Device; created: boolean }> {
  if (!isDeviceKey(publicKey)) throw new HttpProblem(422, "not_a_device_key");
  return withTransaction(pool, async (client) => {
    // One at a time per officer, so that the limit holds.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('devices:' || $1))", [officer]);
    const known = await findDevice(client, id);
    if (known !== undefined) {
      if (known.officerId !== officer || known.publicKey !== publicKey) {
        throw new HttpProblem(409, "device_conflict", "This id is another phone's.");
      }
      return { device: known, created: false };
    }
    const active = (await devices(client, officer)).filter((d) => d.status === "active");
    if (active.length >= MAX_ACTIVE_DEVICES) {
      throw new HttpProblem(409, "too_many_devices", "Revoke a phone that is no longer used.");
    }
    const { rowCount } = await client.query(
      `INSERT INTO devices (id, officer_id, public_key, label, status)
       VALUES ($1, $2, $3, $4, 'active') ON CONFLICT (public_key) DO NOTHING`,
      [id, officer, publicKey, label],
    );
    if (rowCount === 0) throw new HttpProblem(409, "device_conflict", "This key is another's.");
    const device = await deviceOf(client, id, officer);
    await recordAudit(client, {
      producer: "registry-svc",
      actor: { type: "user", id: officer },
      action: "device.registered",
      target: { type: "device", id },
      before: null,
      after: auditable(device),
    });
    return { device, created: true };
  });
}

/** For good: a found phone gets a new key. What it sends from now on waits for a person. */
export async function revokeDevice(
  pool: Pool,
  id: string,
  reason: string,
  by: { id: string; mayRevokeAny: boolean },
): Promise<Device> {
  return withTransaction(pool, async (client) => {
    const device = await findDevice(client, id, true);
    if (device === undefined || (!by.mayRevokeAny && device.officerId !== by.id)) {
      throw new HttpProblem(404, "device_not_found");
    }
    if (device.status === "revoked") return device;
    await client.query(
      `UPDATE devices SET status = 'revoked', revoked_at = now(), revoked_by = $2,
              revoke_reason = $3
        WHERE id = $1 AND status = 'active'`,
      [id, by.id, reason],
    );
    const after = await deviceOf(client, id, device.officerId);
    await recordAudit(client, {
      producer: "registry-svc",
      actor: { type: "user", id: by.id },
      action: "device.revoked",
      target: { type: "device", id },
      before: auditable(device),
      after: auditable(after),
      reason,
    });
    return after;
  });
}
