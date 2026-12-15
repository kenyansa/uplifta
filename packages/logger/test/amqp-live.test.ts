// Trace context across a real RabbitMQ broker (the deferred half of the 0.5
// proof; Kafka is proven live in @uplifta/inbox). This file starts its own
// container, so the other logger tests stay fast.
import { readFileSync } from "node:fs";
import { ROOT_CONTEXT, context, trace } from "@opentelemetry/api";
import { RabbitMQContainer, type StartedRabbitMQContainer } from "@testcontainers/rabbitmq";
import { connect, type ChannelModel } from "amqplib";
import { afterAll, beforeAll, expect, it } from "vitest";
import { contextFromAmqpHeaders, injectAmqpHeaders } from "../src/index.ts";
import { exporter, tracer } from "./tracing.ts";

// The base image of infra/rabbitmq/Dockerfile (the stack adds only the
// delayed-message plugin, which propagation does not need).
const RABBITMQ_IMAGE = "rabbitmq:4.2.9-management-alpine";

let broker: StartedRabbitMQContainer | undefined;
let connection: ChannelModel | undefined;

beforeAll(async () => {
  // Slow to boot when other test projects start their containers at the same time.
  broker = await new RabbitMQContainer(RABBITMQ_IMAGE).withStartupTimeout(150_000).start();
  connection = await connect(broker.getAmqpUrl());
}, 200_000);

afterAll(async () => {
  await connection?.close();
  await broker?.stop();
});

it("uses the stack's RabbitMQ base image", () => {
  const dockerfile = readFileSync(
    new URL("../../../infra/rabbitmq/Dockerfile", import.meta.url),
    "utf8",
  );
  expect(dockerfile).toMatch(new RegExp(`^FROM ${RABBITMQ_IMAGE.replace(/\./g, "\\.")}$`, "m"));
});

it("a trace started by the publisher continues in the consumer, through the broker", async () => {
  if (connection === undefined) throw new Error("no broker connection");
  const channel = await connection.createChannel();
  const { queue } = await channel.assertQueue("", { exclusive: true });

  const sent = tracer.startActiveSpan("dispatch payout", (span) => {
    channel.sendToQueue(queue, Buffer.from("payout.submit"), {
      headers: injectAmqpHeaders({ "x-attempt": 1 }),
    });
    span.end();
    return span.spanContext();
  });

  // Consume outside any span, as a separate worker would.
  const received = await context.with(ROOT_CONTEXT, async () => {
    expect(trace.getActiveSpan()).toBeUndefined();
    const headers = await new Promise<Record<string, unknown>>((resolve) => {
      void channel.consume(queue, (message) => {
        if (message === null) return;
        channel.ack(message);
        resolve(message.properties.headers ?? {});
      });
    });
    return context.with(contextFromAmqpHeaders(headers), () =>
      tracer.startActiveSpan("handle payout.submit", (span) => {
        span.end();
        return { headers, spanContext: span.spanContext() };
      }),
    );
  });

  expect(received.headers["x-attempt"]).toBe(1); // existing headers survive
  expect(received.spanContext.traceId).toBe(sent.traceId);
  const handled = exporter.getFinishedSpans().find((s) => s.name === "handle payout.submit");
  expect(handled?.parentSpanContext?.spanId).toBe(sent.spanId);
  await channel.close();
});
