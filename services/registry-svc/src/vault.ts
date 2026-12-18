// Personal data goes to vault-svc, and only its tokens stay here (§5.5).
import type { PayoutCountry } from "@uplifta/contracts";
import { HttpProblem } from "@uplifta/service";
import { z } from "zod";

export type PiiKind = "phone" | "account" | "national_id" | "full_name" | "date_of_birth" | "gps";

export interface Vault {
  /** A token for each value, in order. Safe to repeat with one `requestId`. */
  tokenise(
    requestId: string,
    country: PayoutCountry,
    values: readonly { kind: PiiKind; value: string }[],
  ): Promise<string[]>;
}

const answer = z.object({ tokens: z.array(z.object({ kind: z.string(), token: z.string() })) });
const problem = z.object({ code: z.string() });

export function httpVault(options: {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}): Vault {
  const { baseUrl, token, timeoutMs = 10_000 } = options;
  return {
    async tokenise(requestId, country, values) {
      const response = await fetch(`${baseUrl}/tokens`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ request_id: requestId, country, values }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body: unknown = await response.json();
      if (!response.ok) {
        // Its code, never its text: what we sent was personal.
        const code = problem.safeParse(body).data?.code ?? "unknown";
        const message = `vault-svc refused: ${code}`;
        if (code === "invalid_value") throw new HttpProblem(400, code, message);
        if (code === "request_id_reused") throw new HttpProblem(409, "id_conflict", message);
        throw new Error(message);
      }
      const { tokens } = answer.parse(body);
      if (tokens.length !== values.length || tokens.some((t, n) => t.kind !== values[n]?.kind)) {
        throw new Error("vault-svc gave other tokens than asked for");
      }
      return tokens.map((each) => each.token);
    },
  };
}
