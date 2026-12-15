// npm run -s token -- <demo user>
//
// Signs in to the local Keycloak as a demo user and prints their access
// token, for calling the gateway by hand. It lasts five minutes.
//
//   curl -H "Authorization: Bearer $(npm run -s token -- auditor)" localhost:4000/api/audit/verify
import { oneTimeCode, signIn } from "./lib/keycloak.ts";

const [username, ...extra] = process.argv.slice(2);
const { DEMO_USER_PASSWORD: password = "", DEMO_USER_OTP_SECRET: otpSecret = "" } = process.env;

try {
  if (username === undefined || extra.length > 0) {
    throw new Error("usage: npm run -s token -- <demo user>|code   (e.g. auditor, finance-maker)");
  }
  if (username === "code") {
    // The one-time code of every demo user, to sign in by hand in a browser.
    process.stdout.write(`${oneTimeCode(otpSecret)}\n`);
  } else {
    const donor = username === "donor";
    const { access_token } = await signIn({
      issuer: "http://localhost:8180/realms/uplifta",
      client: donor ? "connect-web" : "admin-web",
      redirectUri: `http://localhost:${donor ? "5171" : "5172"}/auth/callback`,
      username,
      password,
      otpSecret,
      waitForNextCode: true,
    });
    process.stdout.write(`${access_token}\n`);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
