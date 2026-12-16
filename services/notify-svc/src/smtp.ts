import { createTransport } from "nodemailer";
import type { Send } from "./emails.ts";

export interface SmtpOptions {
  /** smtp://user:password@host:port */
  url: string;
  from: string;
}

export function smtp({ url, from }: SmtpOptions): { send: Send; close(): void } {
  const { protocol, hostname, port, username, password } = new URL(url);
  const transport = createTransport({
    host: hostname,
    port: Number(port === "" ? "587" : port),
    secure: protocol === "smtps:",
    ...(username === ""
      ? {}
      : { auth: { user: decodeURIComponent(username), pass: decodeURIComponent(password) } }),
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000,
    // Our own text only: an email never reads a file or fetches an address.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const domain = /@([^\s>]+)/.exec(from)?.[1] ?? "uplifta.test";
  return {
    send: async (to, { subject, text, html }, id) => {
      await transport.sendMail({
        from,
        // An object, so that no part of it is read as a second recipient.
        to: { name: "", address: to },
        subject,
        text,
        html,
        messageId: `<${id}@${domain}>`,
      });
    },
    close: () => {
      transport.close();
    },
  };
}
