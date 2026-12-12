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
import styles from "./kick.module.css";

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
  } catch { /* Leave unavailable links as text. */ }
  return "";
}

function AttachmentLink({ path }: { path: string }) {
  return <a href={artifactHref(path)} download>{path.slice(path.lastIndexOf("/") + 1).replace(/^\d+-/, "")}</a>;
}

// Split only top-level code blocks, after Markdown has resolved lists and links.
function separateCodeBlocks() {
  return (tree: Root) => {
    const bubbles: Element[] = [];
    let prose: Element | undefined;
    for (const node of tree.children) {
      if (node.type !== "element") continue;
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
  p({ children }) {
    const path = typeof children === "string" ? attachment.exec(children)?.[1] : undefined;
    return <p>{path ? <AttachmentLink path={path} /> : children}</p>;
  },
  table: MarkdownTable,
};

export const MessageContent = memo(function MessageContent({ text, formatted, enter }: {
  text: string; formatted: boolean; enter: boolean;
}) {
  if (formatted) {
    return <Markdown components={{ ...components, div: ({ children }) =>
      <MessageBubble formatted enter={enter}>{children}</MessageBubble> }}
      remarkPlugins={[remarkGfm, remarkBreaks]} rehypePlugins={[separateCodeBlocks]}
      urlTransform={(url, key) => key === "href" ? safeLink(url) : ""} skipHtml>{text}</Markdown>;
  }
  return <MessageBubble tone="user" enter={enter}>{text.split("\n").map((line, index) => {
    const path = attachment.exec(line)?.[1];
    return <span key={index}>{index > 0 && "\n"}{path ? <AttachmentLink path={path} /> : line}</span>;
  })}</MessageBubble>;
});
