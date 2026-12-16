// Signing donors in by an emailed link (ADR-0008). Every secret is 256 random
// bits, so a plain hash of it is enough to store: there is nothing to guess.
import { createHash, randomBytes } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { Sealer } from "@uplifta/service";

const PRODUCER = "signin-svc";
export const LINK_MINUTES = 15;
export const SESSION_DAYS = 30;
/** More would let anyone fill a stranger's mailbox with our emails. */
export const LINKS_PER_HOUR = 5;
/** Two tabs, or a lost answer, may use a session's last secret once more this soon. */
export const GRACE_SECONDS = 30;

export interface Engine {
  pool: Pool;
  /** For email addresses. */
  sealer: Sealer;
  /** Where the website is: the only place our links lead to. */
  siteUrl: string;
  /** Sends the link. Throws if the email could not be handed over. */
  deliver: (email: string, link: string) => Promise<void>;
}

export interface Donor {
  id: string;
  email: string;
}

const newSecret = () => randomBytes(32).toString("base64url");
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

async function audit(
  db: Queryable,
  action: string,
  donorId: string,
  target: { type: string; id: string },
  version = 1,
): Promise<void> {
  await recordAudit(db, {
    producer: PRODUCER,
    actor: { type: "user", id: donorId },
    action,
    target,
    targetVersion: version,
    before: null,
    after: { id: target.id, action },
  });
}

/**
 * Emails a link, unless this address was sent too many already. The caller is
 * not told which: the answer must say nothing about an address.
 */
export async function requestLink(engine: Engine, email: string, next: string): Promise<boolean> {
  const { pool, sealer, siteUrl } = engine;
  const address = email.toLowerCase();
  const index = sealer.index(address);
  const secret = newSecret();
  const allowed = await withTransaction(pool, async (client) => {
    // One at a time for an address, or requests sent together would all be counted as the first.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [index]);
    const { rowCount } = await client.query(
      `INSERT INTO links (id, secret_hash, email_index, email_sealed, expires_at)
       SELECT $1, $2, $3, $4, now() + make_interval(mins => $5)
       WHERE (SELECT count(*) FROM links
              WHERE email_index = $3 AND created_at > now() - interval '1 hour') < $6`,
      [uuidV7(), hash(secret), index, sealer.seal(address), LINK_MINUTES, LINKS_PER_HOUR],
    );
    return rowCount === 1;
  });
  if (!allowed) return false;
  // After the "#": browsers keep that part to themselves, so no server logs it.
  const link = new URL("/sign-in", siteUrl);
  link.hash = new URLSearchParams({ link: secret, next }).toString();
  await engine.deliver(address, link.href);
  return true;
}

export interface Session {
  donor: Donor;
  /** For the cookie. Undefined: the browser has a newer one already. */
  secret: string | undefined;
}

/** Uses a link up. Undefined: it is unknown, used or too old. */
export async function startSession(
  engine: Engine,
  linkSecret: string,
): Promise<Session | undefined> {
  const { pool, sealer } = engine;
  return withTransaction(pool, async (client) => {
    const { rows: links } = await client.query<{ email_index: string; email_sealed: string }>(
      `UPDATE links SET used_at = now()
       WHERE secret_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING email_index, email_sealed`,
      [hash(linkSecret)],
    );
    const [link] = links;
    if (link === undefined) return undefined;

    const fresh = uuidV7();
    const { rows: accounts } = await client.query<{ id: string }>(
      `INSERT INTO accounts (id, email_index, email_sealed) VALUES ($1, $2, $3)
       ON CONFLICT (email_index) DO UPDATE SET email_index = excluded.email_index RETURNING id`,
      [fresh, link.email_index, link.email_sealed],
    );
    const id = accounts[0]?.id ?? "";
    if (id === fresh) await audit(client, "donor.registered", id, { type: "donor", id });

    const secret = newSecret();
    const sessionId = uuidV7();
    await client.query(
      `INSERT INTO sessions (id, account_id, expires_at)
       VALUES ($1, $2, now() + make_interval(days => $3))`,
      [sessionId, id, SESSION_DAYS],
    );
    await addSecret(client, sessionId, secret);
    await audit(client, "donor.signed_in", id, { type: "session", id: sessionId });
    return { donor: { id, email: sealer.open(link.email_sealed) }, secret };
  });
}

interface SessionRow {
  id: string;
  account_id: string;
  email_sealed: string;
  current: boolean;
  in_grace: boolean;
}

const addSecret = (db: Queryable, sessionId: string, secret: string) =>
  db.query("INSERT INTO session_secrets (secret_hash, session_id) VALUES ($1, $2)", [
    hash(secret),
    sessionId,
  ]);

/** Finds a session by any secret it has had, and locks it before looking at that secret. */
async function lockSession(db: Queryable, secret: string): Promise<SessionRow | undefined> {
  const { rows } = await db.query<Omit<SessionRow, "current" | "in_grace">>(
    `SELECT s.id, s.account_id, a.email_sealed
     FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.id = (SELECT session_id FROM session_secrets WHERE secret_hash = $1)
       AND s.ended_at IS NULL AND s.expires_at > now()
     FOR UPDATE OF s`,
    [hash(secret)],
  );
  const [session] = rows;
  if (session === undefined) return undefined;
  // Only now: whoever held the lock may have replaced it.
  const { rows: secrets } = await db.query<{ current: boolean; in_grace: boolean }>(
    `SELECT replaced_at IS NULL AS current,
            coalesce(replaced_at > now() - make_interval(secs => $2), false) AS in_grace
     FROM session_secrets WHERE secret_hash = $1`,
    [hash(secret), GRACE_SECONDS],
  );
  return secrets[0] && { ...session, ...secrets[0] };
}

async function end(db: Queryable, row: SessionRow, reason: "signed_out" | "copied") {
  await db.query("UPDATE sessions SET ended_at = now(), end_reason = $2 WHERE id = $1", [
    row.id,
    reason,
  ]);
  const action = reason === "copied" ? "donor.session_copied" : "donor.signed_out";
  await audit(db, action, row.account_id, { type: "session", id: row.id }, 2);
}

/**
 * Renews a session: its secret is good for one renewal. One that was already
 * replaced is a copy in someone else's hands, and ends the session for both.
 */
export async function renewSession(engine: Engine, secret: string): Promise<Session | undefined> {
  return withTransaction(engine.pool, async (client) => {
    const row = await lockSession(client, secret);
    if (row === undefined) return undefined;
    const donor = { id: row.account_id, email: engine.sealer.open(row.email_sealed) };
    if (row.current) {
      const next = newSecret();
      await client.query(
        "UPDATE session_secrets SET replaced_at = now() WHERE session_id = $1 AND replaced_at IS NULL",
        [row.id],
      );
      await addSecret(client, row.id, next);
      return { donor, secret: next };
    }
    if (row.in_grace) return { donor, secret: undefined };
    await end(client, row, "copied");
    return undefined;
  });
}

export async function endSession(engine: Engine, secret: string): Promise<void> {
  await withTransaction(engine.pool, async (client) => {
    const row = await lockSession(client, secret);
    if (row !== undefined) await end(client, row, "signed_out");
  });
}

/** Nothing here is needed once it can no longer be used. */
export async function prune(pool: Pool): Promise<void> {
  await pool.query("DELETE FROM links WHERE expires_at < now() - interval '1 day'");
  await pool.query(
    "DELETE FROM sessions WHERE least(expires_at, ended_at) < now() - interval '7 days'",
  );
}
