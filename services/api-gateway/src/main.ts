// Telemetry must start before the modules it instruments are loaded, so
// everything else comes in through the dynamic import.
import { startServiceTelemetry } from "@uplifta/service/telemetry";

const telemetry = startServiceTelemetry({
  service: "api-gateway",
  version: process.env["SERVICE_VERSION"] ?? "dev",
  startsTraces: true,
});
const { start } = await import("./server.ts");
await start(telemetry);
