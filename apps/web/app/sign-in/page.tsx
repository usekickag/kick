import { credentials } from "../../lib/session";
import { SignIn } from "./sign-in";

export const dynamic = "force-dynamic";

async function displayName() {
  const fallback = process.env.KICK_WEB_ACCOUNT_NAME?.trim() || "user";
  const auth = credentials();
  if (!auth) return fallback;
  try {
    const url = new URL("/profile/name", process.env.KICK_WORKER_URL || "http://127.0.0.1:4311");
    const response = await fetch(url, {
      headers: { authorization: "Bearer " + auth.apiToken }, cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(1500),
    });
    if (response.ok) return (await response.json()).username || fallback;
  } catch {
    // Keep sign-in available while the worker starts.
  }
  return fallback;
}

export default async function SignInPage() {
  return <SignIn accountName={await displayName()} />;
}
