// A small service in its own process, started the way every service starts:
// telemetry first, then the rest through a dynamic import.
import { startServiceTelemetry } from "../../src/telemetry.ts";

const telemetry = startServiceTelemetry({ service: "fixture-svc", version: "1" });
const { start } = await import("./service-server.ts");
await start(telemetry);
