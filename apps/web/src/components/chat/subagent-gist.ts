import { marked, type Token, type Tokens } from "marked";
import type { FeedItem } from "@yoplai/shared/types";

function plainText(tokens: Token[], separator = ""): string {
  return tokens.map((token) => {
    if (token.type === "list") return token.items.map((item: Tokens.ListItem) => plainText(item.tokens, "\n")).join("\n");
    if (token.type === "space" || token.type === "br") return "\n";
    if (token.type === "html") return "";
    if ("tokens" in token && token.tokens) return plainText(token.tokens, token.type === "blockquote" ? "\n" : "");
    return "text" in token ? token.text : "";
  }).join(separator);
}

export function subagentGist({ error, status, text }: Pick<Extract<FeedItem, { kind: "subagent" }>, "error" | "status" | "text">): string {
  const failure = status === "error" && error?.trim();
  const output = plainText(marked.lexer(failure || text), "\n").trim();
  const line = failure ? output : output.split(/\r?\n/, 1)[0]!;
  const plain = line.replace(/\s+/g, " ");
  const sentence = failure ? plain : plain.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? plain;
  return Array.from(sentence).slice(0, 200).join("").trimEnd();
}

export function subagentSummary(text: string): string {
  const paragraph = marked.lexer(text).find((token) => token.type === "paragraph");
  return paragraph ? plainText([paragraph]).replace(/\s+/g, " ").trim() : "";
}
