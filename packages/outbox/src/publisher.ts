import {
  ProduceAcks,
  Producer,
  stringSerializers,
  type ConnectionOptions,
} from "@platformatic/kafka";

/** One outbox row, ready to send. */
export interface OutboxMessage {
  eventId: string;
  eventType: string;
  topic: string;
  key: string;
  /** The wire event as JSON. */
  value: string;
  headers: Record<string, string>;
}

/** Sends a batch and resolves only once the broker has acknowledged all of it. */
export interface Publisher {
  publish(messages: readonly OutboxMessage[]): Promise<void>;
}

export interface KafkaPublisherOptions {
  brokers: string[];
  /** How to sign in (ADR-0016). Undefined: the broker asks nobody. */
  sasl?: ConnectionOptions["sasl"];
  tls?: ConnectionOptions["tls"];
  clientId: string;
}

/**
 * Publishes to Kafka with an idempotent producer and acks from all in-sync
 * replicas, so an acknowledged message is durable and a producer retry does
 * not duplicate it. Topics are never created implicitly: a wrong topic name
 * fails instead of quietly making a new topic.
 */
export function kafkaPublisher(
  options: KafkaPublisherOptions,
): Publisher & { close(): Promise<void> } {
  const producer = new Producer({
    clientId: options.clientId,
    bootstrapBrokers: options.brokers,
    ...(options.sasl === undefined ? {} : { sasl: options.sasl }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    serializers: stringSerializers,
    idempotent: true,
    acks: ProduceAcks.ALL,
    autocreateTopics: false,
  });
  return {
    async publish(messages) {
      if (messages.length === 0) return;
      await producer.send({
        messages: messages.map((m) => ({
          topic: m.topic,
          key: m.key,
          value: m.value,
          headers: { ...m.headers, event_id: m.eventId, event_type: m.eventType },
        })),
      });
    },
    async close() {
      await producer.close();
    },
  };
}
