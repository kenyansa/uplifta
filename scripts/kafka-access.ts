// Writes who may use which topic where Terraform reads it (ADR-0016):
//   npm run aws:kafka-access
// scripts/aws-production.test.ts fails while the file is behind the table.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { format } from "prettier";
import { kafkaAccess } from "./lib/kafka-access.ts";

const file = join(import.meta.dirname, "../infra/aws/production-shape/kafka-access.json");
writeFileSync(
  file,
  await format(JSON.stringify(kafkaAccess()), { parser: "json", printWidth: 100 }),
);
process.stdout.write(`Wrote ${file}\n`);
