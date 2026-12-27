// npm run demo:tamper
//
// Shows that the audit chain gives a changed row away (§15). It changes a row
// in a copy of the trail, in a database of its own that is dropped afterwards.
// The trail itself is only read: a chain broken for a demo would stay broken.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createPool } from "@uplifta/db";
import { fileAnchorStore } from "../services/audit-svc/src/anchors.ts";
import { verifyChain } from "../services/audit-svc/src/verify.ts";

const root = join(import.meta.dirname, "..");
const copy = `audit_tamper_${randomBytes(4).toString("hex")}`;
const print = (line: string) => process.stdout.write(`${line}\n`);

/** In Postgres's container, as its administrator. */
function inPostgres(script: string): void {
  const { status, stderr } = spawnSync(
    "docker",
    [
      ...["compose", "--env-file", ".env", "-f", "infra/docker-compose.yml"],
      ...["exec", "-T", "postgres", "bash", "-euo", "pipefail", "-c", script],
    ],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] },
  );
  if (status !== 0) throw new Error(`Postgres refused: ${stderr}`);
}

const url = new URL("postgres://postgres@127.0.0.1:55432");
url.password = process.env["POSTGRES_PASSWORD"] ?? "";
url.pathname = copy;

try {
  inPostgres(
    `createdb -U postgres ${copy}
     pg_dump -U postgres --no-owner --no-acl --table=audit_events audit_svc |
       sed '/CREATE TRIGGER/,/;$/d' | psql -U postgres -q -v ON_ERROR_STOP=1 ${copy}`,
  );
  const pool = createPool({ url: url.href, applicationName: "demo-tamper" });
  // The chain alone gives it away. The saved anchors are for one rewritten as a whole.
  const none = { ...fileAnchorStore(""), list: () => Promise.resolve([]) };
  try {
    const before = await verifyChain(pool, none);
    if (!before.intact) throw new Error("the trail is broken already: see docs/runbooks/alerts.md");
    print(`A copy of the audit trail: ${String(before.checkedRows)} rows, and the chain is whole.`);

    const { rows } = await pool.query<{ seq: string; action: string; reason: string }>(
      `UPDATE audit_events SET reason = 'nothing to see here'
        WHERE seq = (SELECT max(seq) FROM audit_events WHERE action = 'payout_batch.approved')
       RETURNING seq, action, reason`,
    );
    const [changed] = rows;
    if (changed === undefined) throw new Error("no batch was approved yet: run the demo first");
    print(`Somebody with every right in the database changes row ${changed.seq}, an approval.`);

    const { firstBreak } = await verifyChain(pool, none);
    if (firstBreak?.reason !== "row_changed" || firstBreak.seq !== BigInt(changed.seq)) {
      throw new Error("THE CHANGE WAS NOT FOUND");
    }
    print(`The check finds it: row ${String(firstBreak.seq)} no longer matches its hash.`);
  } finally {
    await pool.end();
  }
} finally {
  inPostgres(`dropdb -U postgres --if-exists --force ${copy}`);
}
print("The copy is gone. The trail itself was only read.");
