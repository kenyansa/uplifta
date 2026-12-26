// Who may write and who may read each Kafka topic (ADR-0016). The brokers'
// rules, locally and on AWS, are made from this table and from nothing else:
// what is not in it is refused.
import { TOPICS, type Topic } from "./event.ts";

interface TopicAccess {
  writers: readonly string[];
  readers: readonly string[];
}

export const TOPIC_ACCESS: Readonly<Record<Topic, TopicAccess>> = {
  "donation.events": {
    writers: ["donation-svc"],
    readers: ["ledger-svc", "risk-svc", "notify-svc", "insights-svc"],
  },
  "ledger.entries": { writers: ["ledger-svc"], readers: ["recon-svc", "insights-svc"] },
  "allocation.events": { writers: ["ledger-svc"], readers: ["insights-svc"] },
  "registry.beneficiary.events": {
    writers: ["registry-svc"],
    readers: ["risk-svc", "insights-svc"],
  },
  // Nobody uses it yet: phones sync over HTTP.
  "field.sync.events": { writers: [], readers: [] },
  "payout.batch.events": { writers: ["payout-svc"], readers: [] },
  "payout.transfer.events": {
    writers: ["payout-svc"],
    readers: ["risk-svc", "recon-svc", "notify-svc", "insights-svc"],
  },
  "risk.decisions": { writers: ["risk-svc"], readers: ["insights-svc"] },
  "recon.exceptions": { writers: ["recon-svc"], readers: ["insights-svc"] },
  "grievance.events": { writers: ["registry-svc"], readers: [] },
  // The broker cannot see in whose name an audit event is: any of these could
  // write one in another's (the threat model's S13).
  "audit.events": {
    writers: [
      "donation-svc",
      "ledger-svc",
      "risk-svc",
      "payout-svc",
      "registry-svc",
      "vault-svc",
      "recon-svc",
      "rail-simulator",
      "signin-svc",
    ],
    readers: ["audit-svc"],
  },
};

/** Where a service sets aside what it cannot take. Only people read these. */
export const deadLetterTopicOf = (service: string): string => `dlq.${service}`;

export interface KafkaRights {
  writes: string[];
  reads: string[];
  /** It may join only groups whose name begins so. Undefined: none at all. */
  groups: string | undefined;
}

/** All that a service may do in Kafka. */
export function kafkaRightsOf(service: string): KafkaRights {
  const reads = TOPICS.filter((topic) => TOPIC_ACCESS[topic].readers.includes(service));
  const writes: string[] = TOPICS.filter((topic) => TOPIC_ACCESS[topic].writers.includes(service));
  if (reads.length > 0) writes.push(deadLetterTopicOf(service));
  return { writes, reads, groups: reads.length > 0 ? service : undefined };
}

const named = (role: keyof TopicAccess) =>
  TOPICS.flatMap((topic) => [...TOPIC_ACCESS[topic][role]]);
/** The services that consume events, in alphabetical order. */
export const KAFKA_CONSUMERS: readonly string[] = [...new Set(named("readers"))].sort();
/** The services that use Kafka at all, in alphabetical order. */
export const KAFKA_SERVICES: readonly string[] = [
  ...new Set([...named("writers"), ...named("readers")]),
].sort();
/** Every topic there is, dead letters included. */
export const ALL_TOPICS: readonly string[] = [...TOPICS, ...KAFKA_CONSUMERS.map(deadLetterTopicOf)];
