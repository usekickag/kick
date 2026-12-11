import type { ReactNode } from "react";
import { Workspace } from "../../components/kick/workspace";

export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return <Workspace>{children}</Workspace>;
}
