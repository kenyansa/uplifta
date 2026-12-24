// For Docker's health checks: is the service on this port ready?
export {};

const port = process.argv[2] ?? "";
const response = await fetch(`http://127.0.0.1:${port}/ready`, {
  signal: AbortSignal.timeout(8000),
}).catch(() => undefined);
process.exitCode = response?.ok === true ? 0 : 1;
