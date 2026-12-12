import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { MarkdownTable } from "@kick/ui";

const attachment = /^Attached file: (uploads\/[\da-f-]{36}\/\d+-[^/]+)$/i;
const artifactRoute = "/api/kick/artifacts?";
const artifactHref = (path: string) => artifactRoute + new URLSearchParams({ path });

function safeLink(value: string) {
  if (value.startsWith(artifactRoute)) {
    const path = new URLSearchParams(value.slice(artifactRoute.length)).get("path");
    if (path && !path.startsWith("/") && !/[\\\p{Cc}]/u.test(path) && !path.split("/").includes("..")) {
      return artifactHref(path);
    }
    return "";
  }
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    /* Leave unavailable links as text. */
  }
  return "";
}

function AttachmentLink({ path }: { path: string }) {
  return (
    <a href={artifactHref(path)} download>
      {path.slice(path.lastIndexOf("/") + 1).replace(/^\d+-/, "")}
    </a>
  );
}

const components: Components = {
  a({ href, children }) {
    if (!href) return <>{children}</>;
    if (href.startsWith(artifactRoute))
      return (
        <a href={href} download>
          {children}
        </a>
      );
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img({ alt }) {
    return alt ? <span>{alt}</span> : null;
  },
  p({ children }) {
    const path = typeof children === "string" ? attachment.exec(children)?.[1] : undefined;
    return <p>{path ? <AttachmentLink path={path} /> : children}</p>;
  },
  table: MarkdownTable,
};

export function MessageContent({ text, formatted }: { text: string; formatted: boolean }) {
  if (formatted) {
    return (
      <Markdown
        components={components}
        remarkPlugins={[remarkGfm, remarkBreaks]}
        urlTransform={(url, key) => (key === "href" ? safeLink(url) : "")}
        skipHtml
      >
        {text}
      </Markdown>
    );
  }
  return text.split("\n").map((line, index) => {
    const path = attachment.exec(line)?.[1];
    return (
      <span key={index}>
        {index > 0 && "\n"}
        {path ? <AttachmentLink path={path} /> : line}
      </span>
    );
  });
}
