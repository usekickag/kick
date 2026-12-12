import type { ReactNode } from "react";
import "@fontsource-variable/funnel-sans";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
