import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";

async function passkeyRequest<T>(action: string, credential?: unknown): Promise<T | undefined> {
  const response = await fetch("/api/session/passkey", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, response: credential }),
  });
  if (response.ok) return await response.json() as T;
  const error = await response.json().catch(() => undefined) as { error?: string; signInUrl?: string } | undefined;
  if (error?.signInUrl) {
    window.location.assign(error.signInUrl);
    return;
  }
  throw new Error(error?.error ?? "Kick couldn’t complete the passkey request. Try again.");
}

export async function runPasskeyCeremony(register: boolean) {
  if (!browserSupportsWebAuthn()) throw new Error("Passkeys need a supported browser on localhost or HTTPS.");
  try {
    if (register) {
      const optionsJSON = await passkeyRequest<PublicKeyCredentialCreationOptionsJSON>("register-options");
      if (!optionsJSON) return false;
      const credential = await startRegistration({ optionsJSON });
      return Boolean(await passkeyRequest("register-verify", credential));
    }
    const optionsJSON = await passkeyRequest<PublicKeyCredentialRequestOptionsJSON>("login-options");
    if (!optionsJSON) return false;
    const credential = await startAuthentication({ optionsJSON });
    return Boolean(await passkeyRequest("login-verify", credential));
  } catch (issue) {
    if (issue instanceof Error && ["NotAllowedError", "AbortError"].includes(issue.name)) return false;
    throw issue;
  }
}
