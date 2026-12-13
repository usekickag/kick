import { memo, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { Element, Root } from "hast";
import { tokenize } from "@speed-highlight/core";
import type { ShjLanguage } from "@speed-highlight/core";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { MarkdownTable, MessageBubble } from "@kick/ui";
import { artifactHref, artifactRoute, AttachmentStack, isPhoto } from "./attachment-stack";
import styles from "./kick.module.css";

declare module "hast" {
  interface ElementData { attachments?: string[]; firstBubble?: boolean }
}

const attachment = /^Attached file: (uploads\/[\da-f-]{36}\/\d+-[^/]+)$/i;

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
  } catch { /* Leave unavailable links as text. */ }
  return "";
}

// Only load images served by Kick. Remote Markdown images stay as alt text.
function extractAttachments(paragraph: Element, files: Set<string>) {
  const content: Element["children"] = [];
  for (const child of paragraph.children) {
    let path: string | undefined;
    if (child.type === "text") path = attachment.exec(child.value.trim())?.[1];
    if (child.type === "element" && child.tagName === "img") {
      const url = safeLink(String(child.properties.src ?? ""));
      if (url.startsWith(artifactRoute)) {
        const source = new URLSearchParams(url.slice(artifactRoute.length)).get("path");
        if (source && isPhoto(source)) path = source;
      }
    }
    if (path) files.add(path);
    else content.push(child);
  }
  if (content.length === paragraph.children.length) return;
  const spacer = (child: Element["children"][number]) =>
    child.type === "text" ? !child.value.trim() : child.type === "element" && child.tagName === "br";
  const first = content.findIndex(child => !spacer(child));
  paragraph.children = first < 0 ? [] : content.slice(first, content.findLastIndex(child => !spacer(child)) + 1);
}

function separateBlocks() {
  return (tree: Root) => {
    const bubbles: Element[] = [];
    const files = new Set<string>();
    let prose: Element | undefined;
    for (const node of tree.children) {
      if (node.type !== "element") continue;
      if (node.tagName === "p") {
        extractAttachments(node, files);
        if (!node.children.length) continue;
      }
      if (node.tagName === "pre") {
        bubbles.push({ type: "element", tagName: "div", properties: {}, children: [node] });
        prose = undefined;
      } else {
        if (!prose) {
          prose = { type: "element", tagName: "div", properties: {}, children: [] };
          bubbles.push(prose);
        }
        prose.children.push(node);
      }
    }
    if (files.size) bubbles.push({ type: "element", tagName: "figure", properties: {}, children: [],
      data: { attachments: [...files] } });
    if (bubbles[0]) bubbles[0].data = { ...bubbles[0].data, firstBubble: true };
    tree.children = bubbles;
  };
}

const languages = new Map<string, ShjLanguage>([
  ["html", "html"], ["xml", "xml"], ["svg", "xml"], ["css", "css"], ["json", "json"],
  ["javascript", "js"], ["js", "js"], ["typescript", "ts"], ["ts", "ts"],
  ["python", "py"], ["py", "py"], ["sh", "bash"], ["bash", "bash"], ["sql", "sql"],
  ["c", "c"], ["java", "java"], ["go", "go"], ["rust", "rs"], ["yaml", "yaml"],
]);

function CodeBlock({ source, language }: { source: string; language?: ShjLanguage }) {
  const [highlighted, setHighlighted] = useState<ReactNode>(null);
  useEffect(() => {
    if (!language) return;
    let cancelled = false;
    const tokens: ReactNode[] = [];
    void tokenize(source, language, (text, type) => {
      if (!text) return;
      const markup = language === "html" || language === "xml";
      if (type === "kwd" || type === "func" || (markup && type === "var")) {
        tokens.push(<span key={tokens.length} className={styles.codeKeyword}>{text}</span>);
      } else if (type === "str" || type === "class" || type === "num" || type === "bool") {
        const quoted = markup && type === "str" && /^(['"]).*\1$/s.test(text);
        if (quoted) tokens.push(text[0]);
        tokens.push(<span key={tokens.length} className={styles.codeValue}>{quoted ? text.slice(1, -1) : text}</span>);
        if (quoted) tokens.push(text[0]);
      } else tokens.push(text);
    }).then(() => {
      if (!cancelled) setHighlighted(tokens);
    }).catch(() => { /* Keep the original text if tokenization fails. */ });
    return () => { cancelled = true; };
  }, [source, language]);
  return <pre className={styles.codeBlock}><code>{highlighted ?? source}</code></pre>;
}

const components: Components = {
  pre({ node, children }) {
    const code = node?.children[0];
    if (code?.type !== "element" || code.children[0]?.type !== "text") return <pre>{children}</pre>;
    const source = code.children[0].value.replace(/\n$/, "");
    const name = /language-(\S+)/.exec(String(code.properties.className ?? ""))?.[1].toLowerCase();
    const language = name ? languages.get(name) : /^\s*<(?:!doctype html|html\b)/i.test(source) ? "html" : undefined;
    return <CodeBlock key={source} source={source} language={language} />;
  },
  a({ href, children }) {
    if (!href) return <>{children}</>;
    if (href.startsWith(artifactRoute)) return <a href={href} download>{children}</a>;
    return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
  },
  img({ alt }) { return alt ? <span>{alt}</span> : null; },
  table: MarkdownTable,
};

export const MessageContent = memo(function MessageContent({ text, formatted, enter, badge }: {
  text: string; formatted: boolean; enter: boolean; badge?: ReactNode;
}) {
  if (formatted) {
    return <Markdown components={{ ...components,
      div: ({ node, children }) => <MessageBubble formatted enter={enter}
        accessory={node?.data?.firstBubble && badge}>{children}</MessageBubble>,
      figure: ({ node }) => node?.data?.attachments && <>
        <AttachmentStack side="agent" files={node.data.attachments} enter={enter} />
        {node.data.firstBubble && badge}
      </>,
    }}
      remarkPlugins={[remarkGfm, remarkBreaks]} rehypePlugins={[separateBlocks]}
      urlTransform={(url, key) => key === "href" ? safeLink(url) : ""} skipHtml>{text}</Markdown>;
  }
  const files: string[] = [];
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const path = attachment.exec(line)?.[1];
    if (path) files.push(path);
    else lines.push(line);
  }
  const body = lines.join("\n");
  return <>
    {body.trim() ? <MessageBubble tone="user" enter={enter} accessory={badge}>{body}</MessageBubble> : badge}
    {files.length > 0 && <AttachmentStack side="user" files={files} enter={enter} />}
  </>;
});
