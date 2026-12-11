import { SignIn } from "./sign-in";

export const dynamic = "force-dynamic";

export default function SignInPage() {
  return <SignIn accountName={process.env.KICK_WEB_ACCOUNT_NAME?.trim() || "Username"} />;
}
