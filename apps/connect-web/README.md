# connect-web

Uplifta Connect: where donors give, and follow their giving (spec §6.1).

```sh
npm run dev -w @uplifta/connect-web      # http://localhost:5171; needs `npm run infra:up` and the services
npx playwright install chromium          # once, for the tests
npx vitest run apps/connect-web          # the journeys in a real browser; needs Docker
npm run test:paypal-fields               # the same with PayPal's real card fields, in its sandbox
```

The services it needs: api-gateway, donation-svc, ledger-svc, risk-svc, signin-svc and notify-svc; `npm run dev` at the root starts them all, and the site. Emails arrive in Mailpit, http://localhost:18025. `test:paypal-fields` also needs the built site running (`npm run build` and `npm run preview`, both `-w @uplifta/connect-web`) and the PayPal keys in `.env`.

- `src/pages/`: one file per page. `src/text.ts` holds all words, ready for a second language.
- `src/api.ts`: calls to the gateway. Every change carries an `Idempotency-Key`. Making a gift keeps the same key when the donor tries again; the other calls act on a gift that exists, and the services' own status checks stop them happening twice.
- `src/session.tsx`: the donor's five-minute token, kept in memory only. The session itself is a cookie that no script can read (ADR-0008).
- `src/card-fields.ts`: loads PayPal's card fields. They are frames of PayPal's own, so card numbers never reach this site.
- `csp.ts`: what the page may load. Scripts come from us and PayPal only. A new outside source must be added here, or the browser blocks it.
- `test/stack.ts`: the real services with stand-ins for PayPal and Safaricom.

Two things PayPal's real fields taught us, which the stand-in now imitates: they draw their own border inside a 62-pixel frame, and they report half a second late that they are filled in.

The site and the API must share one origin, because the session cookie is sent to no other: Vite passes `/api` on to the gateway here.
