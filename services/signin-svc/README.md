# signin-svc

Signs donors in by an emailed link, and nobody else ([ADR-0008](../../docs/adr/0008-donors-sign-in-by-emailed-link.md)).

Runs on port 4012, with its own database and role, `signin_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/signin-svc   # needs `npm run infra:up`
npm test -- --project signin-svc     # needs Docker
```

| Path                                    | Answers                                                         |
| --------------------------------------- | --------------------------------------------------------------- |
| `POST /links`                           | emails a link; the same answer for every address                |
| `POST /session`                         | uses a link up: a session cookie and a five-minute token        |
| `POST /session/refresh`, `/session/end` | the next token, with the cookie; signing out                    |
| `/health`                               | the process is up (dependencies not checked)                    |
| `/ready`                                | its dependencies are usable; 503 and the failing check when not |
| `/metrics`                              | Prometheus metrics                                              |

- `src/sign-in.ts`: the rules for links and sessions.
- `src/app.ts`: routes. Each declares Zod schemas for its input and responses, and who may call it (`packages/auth/README.md`).
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.
