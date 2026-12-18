// The only way into the books. Every operation ends in `postEntries`.
import { prepareAudit } from "@uplifta/audit-client";
import { LedgerEntryPostedV1, createEvent, uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import {
  MoneyError,
  add,
  convert,
  equals,
  inverseRate,
  isNegative,
  isZero,
  money,
  negate,
  toMinorString,
  type CurrencyCode,
  type FxRate,
  type Money,
} from "@uplifta/money";
import { enqueueAll, prepare, type OutboxRow } from "@uplifta/outbox";
import { FX_CLEARING, FX_GAIN_LOSS } from "./chart.ts";
import { auditedBy, type Actor } from "./audit.ts";
import { LedgerError } from "./errors.ts";
import { rateById, type RateSnapshot } from "./fx.ts";

export type Side = "debit" | "credit";

export interface Line {
  account: string;
  side: Side;
  /** Always more than zero. */
  amount: Money;
}

/** `amount` from one account to another. Nothing for zero, which is no line. */
export const move = (debit: string, credit: string, amount: Money): Line[] =>
  isZero(amount)
    ? []
    : [
        { account: debit, side: "debit", amount },
        { account: credit, side: "credit", amount },
      ];

export interface Posting {
  /** With sourceId and postingKind: the posting's idempotency key (§5.2). */
  sourceType: string;
  sourceId: string;
  postingKind: string;
  /** The rate used, when the entry converts between currencies; otherwise null. */
  fxRateId: string | null;
  lines: readonly Line[];
}

export interface Entry extends Posting {
  id: string;
  postedAt: Date;
}

export interface Posted {
  entry: Entry;
  /** False when this posting was already booked, and the earlier entry is returned. */
  created: boolean;
}

const signed = (line: Line, positive: Side): Money =>
  line.side === positive ? line.amount : negate(line.amount);

/** Debits minus credits, per currency. */
function netPerCurrency(lines: readonly Line[]): Map<CurrencyCode, Money> {
  const net = new Map<CurrencyCode, Money>();
  for (const line of lines) {
    const { currency } = line.amount;
    net.set(currency, add(net.get(currency) ?? money(0n, currency), signed(line, "debit")));
  }
  return net;
}

/** True when the two amounts are each other's value at this rate, rounded once. */
function matchesRate(a: Money, b: Money, rate: FxRate): boolean {
  const forward = rate.from === a.currency ? rate : inverseRate(rate);
  return (
    equals(convert(a, forward).converted, b) ||
    equals(convert(b, inverseRate(forward)).converted, a)
  );
}

type RateOf = (id: string) => Promise<RateSnapshot | undefined>;

/** Reads each rate once. They never change. */
function ratesIn(db: Queryable): RateOf {
  const read = new Map<string, Promise<RateSnapshot | undefined>>();
  return (id) => {
    const found = read.get(id) ?? rateById(db, id);
    read.set(id, found);
    return found;
  };
}

/**
 * A conversion goes through fx_clearing at its recorded rate (LED-4): what
 * leaves in one currency must be worth what arrives in the other. Rounding
 * differences have their own line, on fx_rounding.
 */
async function checkConversion(rateOf: RateOf, posting: Posting): Promise<void> {
  const currencies = new Set(posting.lines.map((line) => line.amount.currency));
  const clearing = posting.lines.filter((line) => line.account === FX_CLEARING);
  const refuse = (detail: string) => new LedgerError("invalid_conversion", detail);

  if (currencies.size === 1) {
    if (posting.fxRateId !== null) throw refuse("The entry names a rate but converts nothing.");
    // Realising a gain or loss is the one reason to touch fx_clearing alone.
    const known = new Set([FX_CLEARING, FX_GAIN_LOSS]);
    if (clearing.length > 0 && !posting.lines.every((line) => known.has(line.account))) {
      throw refuse("Only a conversion, or fx_gain_loss, may post to fx_clearing.");
    }
    return;
  }
  if (currencies.size > 2) throw refuse("An entry converts between two currencies at most.");
  if (posting.fxRateId === null) throw refuse("A conversion must name its rate.");

  const rate = await rateOf(posting.fxRateId);
  if (rate === undefined) {
    throw new LedgerError("unknown_fx_rate", `There is no rate ${posting.fxRateId}.`);
  }
  if (!currencies.has(rate.from) || !currencies.has(rate.to)) {
    throw refuse(`Rate ${rate.id} is for ${rate.from} and ${rate.to}.`);
  }
  const net = netPerCurrency(clearing);
  const from = net.get(rate.from);
  const to = net.get(rate.to);
  if (from === undefined || to === undefined || !matchesRate(from, negate(to), rate)) {
    throw refuse(`The amounts through fx_clearing are not worth the same at rate ${rate.id}.`);
  }
}

function checkBalanced(lines: readonly Line[]): void {
  const balanced = [...netPerCurrency(lines).values()].every(isZero);
  if (lines.length < 2 || !balanced) {
    throw new LedgerError(
      "unbalanced_entry",
      "An entry needs at least two lines, with debits equal to credits in each currency.",
    );
  }
}

interface EntryRow {
  id: string;
  fx_rate_id: string | null;
  posted_at: Date;
  account_code: string;
  side: Side;
  currency: CurrencyCode;
  amount: bigint;
}
const toLine = (row: EntryRow): Line => ({
  account: row.account_code,
  side: row.side,
  amount: money(row.amount, row.currency),
});

/** One entry with its lines. Undefined: there is none with this id. */
export async function entryById(db: Queryable, id: string): Promise<Entry | undefined> {
  const { rows } = await db.query<
    EntryRow & { source_type: string; source_id: string; posting_kind: string }
  >(
    `SELECT e.id, e.source_type, e.source_id, e.posting_kind, e.fx_rate_id, e.posted_at,
            l.account_code, l.side, l.currency, l.amount
     FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
     WHERE e.id = $1 ORDER BY l.line_no`,
    [id],
  );
  const [first] = rows;
  return (
    first && {
      id: first.id,
      sourceType: first.source_type,
      sourceId: first.source_id,
      postingKind: first.posting_kind,
      fxRateId: first.fx_rate_id,
      postedAt: first.posted_at,
      lines: rows.map(toLine),
    }
  );
}

const keyOf = ({ sourceType, sourceId, postingKind }: Posting) =>
  JSON.stringify([sourceType, sourceId, postingKind]);

const columnsOf = (postings: readonly Posting[]) => [
  postings.map((p) => p.sourceType),
  postings.map((p) => p.sourceId),
  postings.map((p) => p.postingKind),
];

/** The entries already booked under these keys. Refuses one that says something else. */
async function earlierEntries(
  db: Queryable,
  postings: readonly Posting[],
): Promise<Map<string, Entry>> {
  const found = new Map<string, Entry>();
  if (postings.length === 0) return found;
  const { rows } = await db.query<EntryRow & { place: number }>(
    `SELECT k.place::integer AS place, e.id, e.fx_rate_id, e.posted_at,
            l.account_code, l.side, l.currency, l.amount
       FROM unnest($1::text[], $2::text[], $3::text[])
              WITH ORDINALITY AS k (source_type, source_id, posting_kind, place)
       JOIN journal_entries e USING (source_type, source_id, posting_kind)
       JOIN journal_lines l ON l.entry_id = e.id
      ORDER BY k.place, l.line_no`,
    columnsOf(postings),
  );
  const byPlace = Map.groupBy(rows, (row) => row.place);
  for (const [n, posting] of postings.entries()) {
    const its = byPlace.get(n + 1) ?? [];
    const [first] = its;
    if (first === undefined) throw new Error("the conflicting journal entry has no lines");
    const lines = its.map(toLine);
    const same =
      first.fx_rate_id === posting.fxRateId &&
      lines.length === posting.lines.length &&
      lines.every((line, i) => {
        const other = posting.lines[i];
        return (
          line.account === other?.account &&
          line.side === other.side &&
          line.amount.currency === other.amount.currency &&
          equals(line.amount, other.amount)
        );
      });
    const { sourceType, sourceId, postingKind } = posting;
    if (!same) {
      throw new LedgerError(
        "posting_conflict",
        `${sourceType} ${sourceId} already has a different ${postingKind} entry.`,
      );
    }
    found.set(keyOf(posting), {
      sourceType,
      sourceId,
      postingKind,
      fxRateId: first.fx_rate_id,
      lines,
      id: first.id,
      postedAt: first.posted_at,
    });
  }
  return found;
}

/** Whether an entry has been booked under this key. */
export async function isBooked(
  db: Queryable,
  posting: Pick<Posting, "sourceType" | "sourceId" | "postingKind">,
): Promise<boolean> {
  const { rowCount } = await db.query(
    "SELECT FROM journal_entries WHERE source_type = $1 AND source_id = $2 AND posting_kind = $3",
    [posting.sourceType, posting.sourceId, posting.postingKind],
  );
  return rowCount === 1;
}

interface BalanceRow {
  account_code: string;
  currency: CurrencyCode;
  balance: bigint;
  may_overdraw: boolean;
  normal_side: Side;
}

/**
 * Locks balances until the transaction ends, in one fixed order, so those who
 * share accounts queue up and never deadlock. Who books several entries in one
 * transaction locks the balances of all of them first.
 */
export async function lockBalances(
  db: Queryable,
  accounts: readonly { account: string; currency: CurrencyCode }[],
): Promise<BalanceRow[]> {
  const { rows } = await db.query<BalanceRow>(
    `SELECT b.account_code, b.currency, b.balance, b.may_overdraw, a.normal_side
     FROM account_balances b JOIN accounts a ON a.code = b.account_code
     WHERE (b.account_code, b.currency::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))
     ORDER BY b.account_code, b.currency
     FOR UPDATE OF b`,
    [accounts.map((a) => a.account), accounts.map((a) => a.currency)],
  );
  return rows;
}

/** Locks every balance these lines touch, and applies them. */
async function applyToBalances(db: Queryable, lines: readonly Line[]): Promise<void> {
  const key = (account: string, currency: string) => `${account} ${currency}`;
  const touched = new Map(
    lines.map((line) => [key(line.account, line.amount.currency), line] as const),
  );
  const accounts = [...touched.values()];
  const rows = await lockBalances(
    db,
    accounts.map((l) => ({ account: l.account, currency: l.amount.currency })),
  );
  const locked = new Map(rows.map((row) => [key(row.account_code, row.currency), row]));
  for (const [name, line] of touched) {
    if (!locked.has(name)) {
      throw new LedgerError(
        "unknown_account",
        `There is no account ${line.account} open in ${line.amount.currency}.`,
      );
    }
  }

  const updated = rows.map((row) => {
    let balance = money(row.balance, row.currency);
    for (const line of lines) {
      if (line.account === row.account_code && line.amount.currency === row.currency) {
        balance = add(balance, signed(line, row.normal_side));
      }
    }
    if (isNegative(balance) && !row.may_overdraw) {
      throw new LedgerError(
        "insufficient_funds",
        `${row.account_code} does not hold enough ${row.currency}.`,
      );
    }
    return { row, balance };
  });
  await db.query(
    `UPDATE account_balances b SET balance = n.balance, updated_at = now()
     FROM unnest($1::text[], $2::text[], $3::bigint[]) AS n (account_code, currency, balance)
     WHERE b.account_code = n.account_code AND b.currency::text = n.currency`,
    [
      updated.map(({ row }) => row.account_code),
      updated.map(({ row }) => row.currency),
      updated.map(({ balance }) => toMinorString(balance)),
    ],
  );
}

/** What the auditors and everybody else hear of a new entry. */
const tell = (entry: Entry, actor: Actor): OutboxRow[] => [
  prepare(
    LedgerEntryPostedV1,
    createEvent(LedgerEntryPostedV1, {
      occurred_at: entry.postedAt.toISOString(),
      producer: "ledger-svc",
      trace_id: eventTraceId(),
      aggregate_id: entry.id,
      aggregate_version: 1,
      payload: {
        entry_id: entry.id,
        source_type: entry.sourceType,
        source_id: entry.sourceId,
        posting_kind: entry.postingKind,
        fx_rate_id: entry.fxRateId,
        lines: [...entry.lines],
      },
    }),
  ),
  prepareAudit({
    ...auditedBy(actor),
    action: "ledger_entry.posted",
    target: { type: "ledger_entry", id: entry.id },
    before: null,
    after: entry,
  }),
];

/**
 * Books entries inside the caller's transaction: the entries, their lines, the
 * cached balances and the events, all or nothing. Repeating a posting returns
 * the entry already booked; a different one under the same key is refused, and
 * so is everything with it. Balances are locked once for all of them, which is
 * why many together are so much faster than one after another.
 * `actor` is who asked for it, for the audit trail.
 */
export async function postEntries(
  db: Queryable,
  postings: readonly Posting[],
  actor: Actor,
): Promise<Posted[]> {
  if (new Set(postings.map(keyOf)).size !== postings.length) {
    throw new Error("one posting was given twice");
  }
  try {
    const rateOf = ratesIn(db);
    for (const posting of postings) {
      checkBalanced(posting.lines);
      await checkConversion(rateOf, posting);
    }

    // Claims the keys. A posting with the same key in another transaction makes
    // this wait, then finds that one's entry. Always in the same order, so two
    // who want the same keys never wait for each other.
    const wanted = postings.map((posting) => ({ posting, id: uuidV7() }));
    const inserted = await db.query<{ id: string; posted_at: Date }>(
      `INSERT INTO journal_entries (id, source_type, source_id, posting_kind, fx_rate_id)
       SELECT id, source_type, source_id, posting_kind, fx_rate_id
         FROM unnest($1::text[], $2::text[], $3::text[], $4::uuid[], $5::text[])
           AS e (source_type, source_id, posting_kind, id, fx_rate_id)
        ORDER BY source_type, source_id, posting_kind
       ON CONFLICT ON CONSTRAINT journal_entries_posting_key DO NOTHING
       RETURNING id, posted_at`,
      [...columnsOf(postings), wanted.map(({ id }) => id), postings.map((p) => p.fxRateId)],
    );
    const postedAt = new Map(inserted.rows.map((row) => [row.id, row.posted_at]));
    const created = wanted.flatMap(({ posting, id }): Entry[] => {
      const at = postedAt.get(id);
      return at === undefined ? [] : [{ ...posting, id, postedAt: at }];
    });
    const earlier = await earlierEntries(
      db,
      wanted.filter(({ id }) => !postedAt.has(id)).map(({ posting }) => posting),
    );

    if (created.length > 0) {
      const lines = created.flatMap((entry) =>
        entry.lines.map((line, n) => ({ ...line, entryId: entry.id, lineNo: n + 1 })),
      );
      await applyToBalances(db, lines);
      await db.query(
        `INSERT INTO journal_lines (entry_id, line_no, account_code, side, currency, amount)
         SELECT * FROM unnest($1::uuid[], $2::integer[], $3::text[], $4::text[], $5::text[],
                              $6::bigint[])`,
        [
          lines.map((l) => l.entryId),
          lines.map((l) => l.lineNo),
          lines.map((l) => l.account),
          lines.map((l) => l.side),
          lines.map((l) => l.amount.currency),
          lines.map((l) => toMinorString(l.amount)),
        ],
      );
      await enqueueAll(
        db,
        created.flatMap((entry) => tell(entry, actor)),
      );
    }
    const booked = new Map(created.map((entry) => [keyOf(entry), entry]));
    return postings.map((posting) => {
      const key = keyOf(posting);
      const entry = booked.get(key) ?? earlier.get(key);
      if (entry === undefined) throw new Error("a posting is neither booked nor was before");
      return { entry, created: booked.has(key) };
    });
  } catch (error) {
    if (error instanceof MoneyError && error.code === "OUT_OF_RANGE") {
      throw new LedgerError("amount_out_of_range", "The amounts add up to more than can be held.");
    }
    throw error;
  }
}

/** `postEntries` for one. */
export async function postEntry(db: Queryable, posting: Posting, actor: Actor): Promise<Posted> {
  const [posted] = await postEntries(db, [posting], actor);
  if (posted === undefined) throw new Error("nothing was booked");
  return posted;
}

/** Books one entry in a transaction of its own. */
export const post = (pool: Pool, posting: Posting, actor: Actor): Promise<Posted> =>
  withTransaction(pool, (client) => postEntry(client, posting, actor));
