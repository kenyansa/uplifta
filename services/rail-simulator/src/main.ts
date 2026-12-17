// Telemetry must start before the modules it instruments are loaded, so
// everything else comes in through the dynamic import.
import { startServiceTelemetry } from "@uplifta/service/telemetry";

const telemetry = startServiceTelemetry({
  service: "rail-simulator",
  version: process.env["SERVICE_VERSION"] ?? "dev",
});
const { start } = await import("./server.ts");
await start(telemetry);
