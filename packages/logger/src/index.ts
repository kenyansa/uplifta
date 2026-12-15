export { createLogger, type Logger, type LoggerOptions } from "./logger.ts";
export { REDACTED, isSensitiveKey, redact, scrubText } from "./redact.ts";
export {
  contextFromAmqpHeaders,
  contextFromHttpHeaders,
  contextFromKafkaHeaders,
  currentSpanId,
  currentTraceId,
  eventTraceId,
  injectAmqpHeaders,
  injectHttpHeaders,
  injectKafkaHeaders,
  type AmqpHeaders,
  type HttpHeaders,
  type KafkaHeaders,
} from "./propagation.ts";
