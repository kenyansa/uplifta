// Without an SMS provider, texts end where all local email does: in Mailpit, as
// an email to <number>@sms.test.
import type { Send } from "./emails.ts";
import type { SendSms } from "./sms.ts";

export const smsAsEmail =
  (send: Send): SendSms =>
  async (phone, text, id) => {
    const html = text.replace(/[&<>]/g, (character) => `&#${String(character.charCodeAt(0))};`);
    await send(`${phone}@sms.test`, { subject: "SMS", text, html: `<p>${html}</p>` }, id);
    return id;
  };
