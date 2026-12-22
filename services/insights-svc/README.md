# insights-svc

Runs on port 4010, with its own database and role, `insights_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/insights-svc   # needs `npm run infra:up`
npm test -- --project insights-svc     # needs Docker
```

| Path       | Answers                                                         |
| ---------- | --------------------------------------------------------------- |
| `/health`  | the process is up (dependencies not checked)                    |
| `/ready`   | its dependencies are usable; 503 and the failing check when not |
| `/metrics` | Prometheus metrics                                              |

- `src/app.ts`: routes. Each declares Zod schemas for its input and responses, and who may call it (`packages/auth/README.md`).
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.
