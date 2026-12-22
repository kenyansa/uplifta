# Sandbox accounts

Uplifta talks to real provider sandboxes where one exists, and to the rail simulator otherwise (CLAUDE.md §8.4). Nothing here moves real money. Details were checked on 2026-12-15. Items marked **(unconfirmed)** come from third parties: correct them once you can see the provider's own docs.

## How to use this page

1. Create each account below. Start with the ones that may need approval: Airtel, then Vodacom.
2. Put the keys in `.env`, never in `.env.example` or anywhere else in the repository.
3. Run `npm run sandbox:check`.

| Result           | Meaning                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| ok               | The sandbox accepted the keys                                                                               |
| pending approval | The sandbox answered 403: it knows the key but does not allow it yet. Stay on the simulator                 |
| failed           | The keys were refused, or there was no answer. A new account that is not active yet can also look like this |
| not set up       | A key is missing from `.env`                                                                                |

The check only calls sandboxes, refuses any Africa's Talking username but `sandbox`, and never prints a key. For MTN it creates a throwaway sandbox API user each time.

| Provider         | Used for                                | First needed   | Approval for the sandbox                             |
| ---------------- | --------------------------------------- | -------------- | ---------------------------------------------------- |
| PayPal           | Donor cards                             | step 1.6       | None                                                 |
| Safaricom Daraja | Kenya: donations and payouts            | steps 1.7, 2.7 | None (unconfirmed)                                   |
| MTN MoMo         | Uganda payouts                          | step 2.8       | None; confirm the email within 24 hours              |
| Africa's Talking | SMS and USSD                            | steps 2.9, 4.3 | None                                                 |
| Airtel Africa    | Kenya, Uganda, Tanzania, Malawi payouts | step 4.2       | Sources disagree: none, or a few weeks (unconfirmed) |
| Vodacom M-Pesa   | Tanzania payouts                        | step 4.2       | About a day                                          |

## PayPal (donor cards)

1. Sign up or log in at <https://developer.paypal.com/dashboard/> with your real details.
2. Under **Sandbox accounts**, create a **Business** account with the country **United Kingdom**. The country decides which cards and currencies work.
3. Under **Apps & Credentials**, in **Sandbox** mode, create an app linked to that business account.
4. Copy its client ID and secret to `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`.
5. In the app's settings, switch on **Vault**, for monthly gifts.
6. Leave `PAYPAL_WEBHOOK_ID` empty. `npm run tunnel` creates the webhook and fills it in.

- **Callbacks:** webhooks to a public HTTPS URL on port 443, signed. The webhook ID is needed to verify the signature. Deliveries are retried up to 25 times over 3 days. Events from PayPal's webhook simulator cannot be verified through its API.
- **Limits:**
  - A UK business takes Visa, Mastercard and Amex in GBP, USD, EUR, JPY, CAD, AUD and CHF. **KES is not supported**, so KES gifts use M-Pesa.
  - Checked on 2026-12-15: card payments complete in all seven currencies, a full refund works, KES is refused, and so is JPY with decimals.
  - `PAYEE_NOT_ENABLED_FOR_CARD_PROCESSING` means the keys log in, but the business account behind the app cannot take cards.
  - Declines are triggered by a code in the cardholder name, e.g. `CCREJECT-BANK_ERROR`.
  - Saving cards for monthly gifts needs **Vault** switched on in the app's settings. Without it PayPal answers `NOT_AUTHORIZED`.
  - Seen on 2026-12-15, and what `npm run test:paypal` checks:
    - **A declined card looks like success at first glance**: the order is `COMPLETED`, and only its capture says `DECLINED`.
    - **PayPal takes the money while a 3-D Secure question is still open**, if asked. The order is then `CREATED` and has no `authentication_result`; without a question it is `APPROVED`.
    - The 3-D Secure test page accepts the code `1234`. Card `4868719166101368` asks for it, `4868719460707704` passes without.
    - A good request is now and then answered with a 500. Repeating it with the same `PayPal-Request-Id` is safe.
    - A second payment with the same `invoice_id` is refused (`DUPLICATE_INVOICE_ID`).
    - PayPal keeps its fee when a gift is refunded.
    - A card has no fingerprint, only its first digits (BIN), last four, brand and expiry.
    - **Disputes about card payments cannot be created through the API**, only by a buyer who paid with a PayPal account. Our dispute handling is tested against a stand-in built from PayPal's documentation.
    - The sandbox account holds USD, so PayPal converts other currencies on arrival. The ledger books what the donor gave; the difference shows when PayPal pays out.

## Safaricom Daraja (Kenya)

1. Sign up at <https://developer.safaricom.co.ke> and confirm the email. The docs need two-factor login (unconfirmed).
2. In **My Apps**, create a sandbox app and tick every sandbox product, at least _Lipa na M-Pesa Sandbox_ (donations) and _M-Pesa Sandbox_ (payouts).
3. Copy the app's keys to `DARAJA_CONSUMER_KEY` and `DARAJA_CONSUMER_SECRET`.
4. From the portal's **test credentials** page, copy the shortcode, passkey, initiator name and initiator password to `DARAJA_SHORTCODE`, `DARAJA_PASSKEY`, `DARAJA_INITIATOR_NAME` and `DARAJA_INITIATOR_PASSWORD`. The check does not test these four; `npm run test:daraja` and `npm run test:daraja-payouts` do.
5. Leave `DARAJA_B2C_SHORTCODE` empty: payouts then come from Safaricom's test number `600992`. The shortcode for donations cannot pay out.

- **Callbacks:** results arrive only by callback, at URLs sent with each request. Use HTTPS. Developers report that "mpesa" in the path is rejected; for payouts it is not (seen on 2026-12-17).
- **Limits:**
  - Access tokens last one hour.
  - The B2C payout URL is `/mpesa/b2c/v3/paymentrequest`. It takes our own `OriginatorConversationID`, which prevents double payment and works for status queries (§8.3).
  - The docs give that ID as under 20 characters. Our UUIDs of 36 are accepted.
  - The test values are shortcode `174379` for donations and phone `254708374149`. **Uplifta sends prompts to that number only**: any other may belong to somebody, and developers report that sandbox prompts reach real phones and take real money (unconfirmed).
  - Seen on 2026-12-16 with M-Pesa Express (STK push), and partly checked by `npm run test:daraja`:
    - **The test number never pays.** Prompts end as `1032`, "cancelled by user", or since 2026-12-17 as `1037`, "cannot be reached". A paid gift is therefore tested against a stand-in built from Safaricom's documentation.
    - **A repeated request prompts the donor again.** Two requests with the same `AccountReference` were both accepted. Sent at the same moment to one phone, neither ever ended: the status stayed `4999`, "still under processing".
    - **Callbacks are not signed.** They come as a plain POST, so our callback address holds a secret for each gift.
    - **`CheckoutRequestID` ends with the payer's phone number.** We store it encrypted and never log it. `MerchantRequestID` is harmless.
    - The status query tells neither amount nor receipt, only a result code. For an id it does not know it answers HTTP 500.
    - A callback address that does not exist is accepted; an empty one is refused. So are an amount of zero and a malformed number, but **an amount with cents is accepted**. We send whole shillings only.
    - No fee is reported anywhere. The ledger books none; what Safaricom charges has to come from its statement.
  - Seen on 2026-12-17 with payouts (B2C), and partly checked by `npm run test:daraja-payouts`:
    - **Payouts to the test number succeed**, with a receipt, a name ("John Doe") and a fee of KES 33.60 in the status answer. `600992` and `600984` can pay out; `174379` cannot (`2001`).
    - **The password is encrypted with the old sandbox certificate**, `apicrypt.safaricom.co.ke`, which ran out in 2016. The newer one, `sandbox.safaricom.co.ke`, gives `2001`. Safaricom's links to both are dead; ours comes from two published client libraries that have the same one, and it only works because Safaricom has its private key.
    - **The status query calls our reference `OriginalConversationID`.** With `OriginatorConversationID`, as when paying, it answers HTTP 500.
    - In its answer the id on top belongs to the question; the payment's is among the parameters. An unknown payment is result `2033`.
    - A payment that failed shows as `Cancelled`, and still has a receipt number.
    - **Results take from 2 seconds to over a minute.** One request of the twenty in a batch got an HTTP 500, and had never arrived, as the status query said.
    - A reference sent again is refused (HTTP 500, `500.002.1001`), and is paid once.
    - Amounts with cents are paid. The least is KES 10. Zero is accepted and then fails (`2020`).
  - Seen on 2026-12-17 with reversals, and checked by `npm run test:daraja`:
    - **The amount is ignored**: all of the payment goes back.
    - **Our own reference is ignored**, and the status query goes on saying `Completed`. But a payment is reversed only once: after that the result is `R000001`, "already reversed". So asking again is safe.
    - `R000002`: no such payment. `2012`: it cannot be reversed, such as one that was declined.
    - The test number never pays a prompt, so there is nothing to reverse on the donation shortcode. The test uses `/mpesa/c2b/v1/simulate` on `600992` instead.
  - A developer reports that the sandbox's status query calls paid gifts failed (unconfirmed). The callback therefore decides, and the query is only for when none came.

## MTN MoMo (Uganda)

1. Sign up at <https://momodeveloper.mtn.com/signup>. The activation link expires after 24 hours; after that you need a new account.
2. On **Products**, subscribe to **Disbursements** and **Collection**.
3. From your profile, copy each product's **primary key** to `MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY` and `MTN_MOMO_COLLECTION_SUBSCRIPTION_KEY`. Both are free. Payouts use only the first.

4. Run `npm run mtn:user`. It makes the API user and key that payouts need and saves them as `MTN_MOMO_API_USER` and `MTN_MOMO_API_KEY`. There is nothing to copy for them. Run again, it keeps a user that still works.

- **Callbacks:**
  - The callback host is fixed when the API user is created, and must match exactly: subdomains are not accepted. Each new tunnel address would need a new API user, so payouts use no callbacks here: we ask for the status.
  - A callback is sent **once, with no retry**. MTN says to poll the status as well. Accept both `PUT` and `POST`.
  - MTN's callback page says the sandbox accepts only HTTPS; its FAQ says HTTP. With HTTPS they arrive.
- **Limits:**
  - The only sandbox currency is **EUR**, so a payout of UGX 150,000 is sent as EUR 150,000, and the amount it reports is read back as shillings. The target environment is `sandbox`.
  - `X-Reference-Id` must be a **version 4** UUID. Our event IDs are version 7, so payout attempts use `randomUUID()`.
  - Payouts to these numbers give fixed outcomes; any other number succeeds:

| Number        | Payout outcome      | Number        | Payout outcome            |
| ------------- | ------------------- | ------------- | ------------------------- |
| `46733123450` | Failed              | `46733123457` | Payee not found           |
| `46733123451` | Rejected            | `46733123458` | Not allowed               |
| `46733123452` | Expired             | `46733123459` | Wrong target environment  |
| `46733123453` | Ongoing             | `46733123460` | Invalid callback host     |
| `46733123454` | Delayed             | `46733123461` | Invalid currency          |
| `46733123455` | Not enough funds    | `46733123462` | Internal processing error |
| `46733123456` | Payer limit reached | `46733123463` | Service unavailable       |

In our sandbox rail, a beneficiary with the number `+256 770 123 450` to `463` is paid to the test number with the same ending. Everybody else is paid to `256000000000`, which is nobody's and succeeds.

- Seen on 2026-12-17, and what `npm run test:mtn-payouts` checks:
  - **An API user sees only its own payments.** Another one gets "not found" for a payment that was made, but cannot use its reference again either (409). So `payout-svc` saves which account sent an attempt, and asks from that one only.
  - The payment is always taken (202, empty body). Its outcome comes a moment later. "Delayed" was still pending after some seconds, and paid when asked a few minutes later. "Ongoing" was still pending after several minutes.
  - "Failed" gives the reason `INTERNAL_PROCESSING_ERROR`, "Rejected" `APPROVAL_REJECTED`. The reason is a plain string, not an object with a code.
  - Refusals about ourselves (currency, callback host, target environment) are HTTP 500 with a code, and the payment is then unknown to MTN. A bad token is 401, an amount of 0 or a reference that is not version 4 is 400, all with an empty body.
  - The sandbox sent its callbacks by `POST`, within a second or two.
  - `basicuserinfo` has `given_name` and `family_name`, no `name`; everybody is "Sand Box". For `46733123450` it answers 500, but `active` says 404. So we ask `active` first.
  - Tokens last an hour. Thirty payments at once were all taken.

## Airtel Africa (Kenya, Uganda, Tanzania, Malawi)

1. Sign up at <https://developers.airtel.africa> and create an application.
2. Request the **Disbursement** product for Kenya, Uganda, Tanzania and Malawi. Add **Collection** if one product is not accepted alone.
3. Copy the client ID and secret to `AIRTEL_CLIENT_ID` and `AIRTEL_CLIENT_SECRET`.
4. Note which countries you were given; this page needs updating with the answer.

- **Callbacks:** one public HTTPS URL, set on the application in the portal, so it must be changed there for every new tunnel address (unconfirmed).
- **Limits:**
  - Tokens last one hour, and each call needs `X-Country` and `X-Currency` headers (unconfirmed).
  - Disbursements also need a PIN encrypted with a public key, both from the portal (unconfirmed). Step 4.2 adds the variables.

## Vodacom M-Pesa Open API (Tanzania)

1. Sign up at <https://openapiportal.m-pesa.com/sign-up>.
2. Create an application for **Tanzania** with the B2C and transaction-status products. Set the longest session lifetime offered.
3. Copy the **sandbox** API key to `VODACOM_MPESA_API_KEY`, and the **sandbox** public key to `VODACOM_MPESA_PUBLIC_KEY`, on one line without the `BEGIN` and `END` lines.

- **Callbacks:** none. A payment is paid or refused while we wait, so nothing needs a public address.
- **Limits:**
  - Calls need a session key, obtained with the API key encrypted by the public key (RSA, PKCS#1 v1.5). The session key is sent encrypted in the same way.
  - The sandbox pays only service provider code `000000` to customer number `000000000001`. In our sandbox rail every payment goes to that number.

- Seen on 2026-12-21, and what `npm run test:vodacom-payouts` checks:
  - **A payment is paid at once**: HTTP 201, `INS-0`, with a transaction id. The same reference again is HTTP 409 `INS-10` "Duplicate Transaction", so how the first went counts.
  - **References are 32 hex characters, without dashes**: a UUID as it is written is HTTP 400 `INS-28`. We send ours without its dashes, and read it back with them from statements. `input_TransactionReference` takes 1 to 20 characters (`INS-17`).
  - Another customer number is `INS-999` "Invalid Use Case"; a number that is not one is `INS-2051`; another service provider code is `INS-13`. An amount of 0, a decimal, or a hundred million was taken all the same: our own checks are what stop them.
  - A session key that it does not know is HTTP 400 with `{"output_error": "Bad Session Key"}`, not 401. A new session works at once.
  - **The status query answers every question `INS-999` "Invalid Use Case"**, for our reference, for its transaction id and for payments that never were. So in the sandbox a payment whose answer was lost is never found out by asking: it goes to manual review, as §8.3 says of an unknown that stays unknown.

## Africa's Talking (SMS and USSD)

1. Sign up at <https://account.africastalking.com> and choose **Go to Sandbox App**.
2. Under **Settings → API key**, create a key and copy it to `AFRICASTALKING_API_KEY`.
3. Leave `AFRICASTALKING_USERNAME` as `sandbox`. It is the same for everyone.

- **Callbacks:** set in the dashboard, so they must be changed there for every new tunnel address. `npm run tunnel` prints the two that beneficiaries need (PLAN 4.3); they hold a secret, made from `BENEFICIARY_CALLBACK_SECRET`, because Africa's Talking signs nothing.
- **The beneficiary's USSD menu:**
  1. Run `npm run infra:up` and `npm run dev`, then `npm run tunnel`.
  2. In the sandbox app, under **USSD → Create Channel**, pick a free channel number and paste the **USSD callback** address. The code to dial is `*384*` and your number, like `*384*12345#`; put it in `.env` as `BENEFICIARY_USSD_CODE`, so that payment messages name it.
  3. Under **SMS → SMS Callback URLs → Incoming Messages**, paste the **Incoming SMS** address. Text messages to the sandbox's short code become grievances.
  4. Open the simulator, enter the phone of a beneficiary of the demo, and dial the code. The demo's made-up numbers are refused by the simulator, so use `+254708374149`: in the demo it is a Kenyan's payout number.
- **To see the messages:** open <https://simulator.africastalking.com:1517>, enter `+254708374149` (or your `SMS_SANDBOX_PHONE`) and choose SMS (unconfirmed: the page could not be reached from the command line). Set `SMS_PROVIDER=africastalking` in `.env` first; without it, messages go to Mailpit.
- **Limits:** messages reach the simulator in the dashboard, not real phones. A USSD session lasts about 20 seconds per screen; our answers take one call to the registry, and one more to file.
- **What it did** (seen on 2026-12-17):
  - Nearly everything is HTTP 201, refusals too. `statusCode` in the answer tells: 101 is sent, 403 a number that cannot be.
  - An empty message or a missing number is HTTP 400, a wrong key or user 401, both in plain text.
  - An unknown sender name gets `InvalidSenderId` and no recipients.
  - It takes real number ranges of Kenya, Uganda, Malawi and Botswana, and refuses the demo's made-up ones. So all our messages go to one phone, Safaricom's test number.
  - It does not notice repeats: the same message sent twice arrives twice, whatever `Idempotency-Key` says.

## Callbacks: the tunnel

```sh
npm run tunnel            # public address for the api-gateway (port 4000)
npm run tunnel -- 4005    # or for another port
```

It prints an `https://....trycloudflare.com` address and saves it as `PUBLIC_CALLBACK_BASE_URL` in `.env`. Press Ctrl+C to stop; the address is then removed again. It needs Docker, but no Cloudflare account.

- **The address is new each time.** `npm run tunnel` tells PayPal by itself. Anything registered with another provider (Airtel, Africa's Talking) has to be updated.
- **Sometimes Cloudflare never publishes the address** (seen on 2026-12-15, several times; it worked the next morning). The script says so after two minutes; try again later.
- If new addresses become a nuisance, a Cloudflare account with a domain gives a fixed one.
- **The whole port is public while it runs.** Stop it when you are done.
- Cloudflare offers it for testing only, with no uptime promise. A missed callback must never matter anyway: that is what status queries are for (§8.3).

## Sources

- PayPal, from its own docs: [cards and currencies](https://developer.paypal.com/expanded/eligibility), [sandbox accounts](https://developer.paypal.com/sandbox-testing/accounts), [test cards](https://developer.paypal.com/credit-card-number-generator), [webhooks](https://developer.paypal.com/api/rest/webhooks/rest/)
- MTN, from its own portal: [sandbox test numbers](https://momodeveloper.mtn.com/api-documentation/testing), [callbacks](https://momodeveloper.mtn.com/api-documentation/callback), [FAQ](https://momodeveloper.mtn.com/faqs), [getting started](https://momodeveloper.mtn.com/api-documentation/getting-started)
- Daraja: a [copy of Safaricom's docs](https://github.com/JacksCodeVault/mpesa-daraja-mcp/tree/e875f3b350a0119c928c623c4e0cdd8999a5d329/daraja_docs_v3/docs); third-party [set-up guide](https://mctaba.com/learn/mpesa/daraja-sandbox-setup) and [notes on Daraja 3.0](https://dev.to/ronnyabuto/what-daraja-30-actually-changed-for-developers-and-what-it-did-not-3ek4)
- Airtel, third-party: [Kenya guide](https://mctaba.com/learn/mpesa/airtel-money-integration-kenya), [Tanzania guide](https://mctaba.com/learn/tanzania/airtel-money-api-integration-tanzania)
- Vodacom, third-party: [Go client](https://github.com/Golang-Tanzania/mpesa), [Tanzania guide](https://mctaba.com/learn/tanzania/integrate-mpesa-vodacom-tanzania)
- Africa's Talking: [its Node.js SDK](https://unpkg.com/africastalking@0.8.0/README.md)
- Cloudflare: [quick tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
- The address and refusal format of every login endpoint: tested directly with invalid keys.
