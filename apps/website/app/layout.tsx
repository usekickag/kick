import type { ReactNode } from "react";
import "@fontsource-variable/funnel-display";
import "@fontsource-variable/funnel-sans";

export const metadata = {
  title: "Kick — Gets things done like a magic wand",
  description: "An easy self-hosted AI agent that runs on your server.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body style={{ margin: 0, background: "#fafafa" }}>{children}</body></html>;
}
