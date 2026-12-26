import type { KafkaConnection } from "./config.ts";

/**
 * Signs in to MSK with the task's own role: there is no password (ADR-0016).
 * A token lasts a quarter of an hour, so each new connection gets its own.
 */
export const iamSignIn = (region: string): Pick<KafkaConnection, "sasl" | "tls"> => ({
  sasl: {
    mechanism: "OAUTHBEARER",
    token: async () => {
      // Loaded only on AWS: it brings much of the AWS SDK with it.
      const { generateAuthToken } = await import("aws-msk-iam-sasl-signer-js");
      return (await generateAuthToken({ region })).token;
    },
  },
  tls: {},
});
