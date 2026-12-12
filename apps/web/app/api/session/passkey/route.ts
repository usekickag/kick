import { isIP } from "node:net";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  advancePasskey,
  beginPasskey,
  passkeyAccount,
  passkeyCredential,
  passkeyIds,
  passkeyTimeout,
  savePasskey,
  takePasskey,
} from "../../../../lib/passkeys.ts";
import {
  activeSession,
  browserConfig,
  credentials,
  readSessionJson,
  sessionCookie,
  sessionJson,
  startSession,
} from "../../../../lib/session.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const passkeyAlgorithms = [-7, -257]; // ES256 and RS256

export async function POST(request: Request) {
  const config = browserConfig(request);
  if (!config) return sessionJson({ error: "Origin is not allowed" }, 403);
  const auth = credentials();
  if (!auth) return sessionJson({ error: "Browser sign-in is unavailable. Check Kick’s server configuration." }, 503);
  const { origin, hostname: rpID } = config.origin;
  if (isIP(rpID.replace(/^\[|\]$/g, "")) || (!config.secure && rpID !== "localhost" && !rpID.endsWith(".localhost"))) {
    if (!process.env.KICK_WEB_ORIGIN?.trim() && (rpID === "127.0.0.1" || rpID === "[::1]")) {
      const local = new URL("/sign-in", config.origin);
      local.hostname = "localhost";
      return sessionJson({ signInUrl: local.href }, 409);
    }
    return sessionJson({ error: "Use localhost or an HTTPS domain to sign in with a passkey." }, 400);
  }

  const body = (await readSessionJson(request, 64 * 1024)) as
    | { action?: string; response?: unknown }
    | null
    | undefined;
  const action = body?.action;
  if (
    action !== "register-options" &&
    action !== "register-verify" &&
    action !== "login-options" &&
    action !== "login-verify"
  ) {
    return sessionJson({ error: "Choose a passkey action." }, 400);
  }
  const ceremony = action.startsWith("register") ? "register" : "login";
  const session = ceremony === "register" ? activeSession(request, auth.configKey) : undefined;
  if (ceremony === "register" && !session) {
    return sessionJson({ error: "Sign in before adding a passkey." }, 401);
  }
  const userID = passkeyAccount(auth.configKey, rpID);
  const account = userID.toString("base64url");

  if (action === "register-options" || action === "login-options") {
    const enrolled = passkeyIds(account);
    if (action === "login-options" && enrolled.length === 0) {
      return sessionJson({ error: "Sign in with your password first, then open Account and choose Add Passkey." }, 409);
    }
    const options =
      action === "register-options"
        ? await generateRegistrationOptions({
            rpName: "Kick",
            rpID,
            userID,
            userName: "Kick",
            timeout: passkeyTimeout,
            attestationType: "none",
            excludeCredentials: enrolled,
            authenticatorSelection: { residentKey: "required", userVerification: "required" },
            supportedAlgorithmIDs: passkeyAlgorithms,
          })
        : await generateAuthenticationOptions({ rpID, timeout: passkeyTimeout, userVerification: "required" });
    return sessionJson(
      options,
      200,
      beginPasskey(request, config.secure, {
        ceremony,
        challenge: options.challenge,
        origin,
        account,
        session,
      }),
    );
  }

  const { entry, clear } = takePasskey(request, config.secure);
  if (
    !entry ||
    entry.ceremony !== ceremony ||
    entry.origin !== origin ||
    entry.account !== account ||
    entry.session !== session
  ) {
    return sessionJson({ error: "This passkey request expired. Try again." }, 400, clear);
  }
  const checks = {
    expectedChallenge: entry.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  };

  if (action === "register-verify") {
    const verification = await verifyRegistrationResponse({
      ...checks,
      response: body?.response as RegistrationResponseJSON,
      supportedAlgorithmIDs: passkeyAlgorithms,
    }).catch(() => undefined);
    if (!verification?.verified || session?.abort.signal.aborted || credentials()?.configKey !== auth.configKey) {
      return sessionJson({ error: "Kick couldn’t add this passkey. Try again." }, 400, clear);
    }
    if (!savePasskey(account, verification.registrationInfo.credential)) {
      return sessionJson({ error: "This passkey is already set up." }, 409, clear);
    }
    return sessionJson({ verified: true }, 200, clear);
  }

  const response = body?.response as AuthenticationResponseJSON | undefined;
  const credential =
    typeof response?.id === "string" && response.response?.userHandle === account
      ? passkeyCredential(account, response.id)
      : undefined;
  const verification =
    credential &&
    (await verifyAuthenticationResponse({
      ...checks,
      response: response!,
      credential,
    }).catch(() => undefined));
  if (
    !credential ||
    !verification?.verified ||
    credentials()?.configKey !== auth.configKey ||
    !advancePasskey(account, credential, verification.authenticationInfo.newCounter)
  ) {
    return sessionJson({ error: "Kick couldn’t verify this passkey. Try again or use your password." }, 401, clear);
  }
  return sessionJson({ authenticated: true }, 200, clear, sessionCookie(config, startSession(request, auth.configKey)));
}
