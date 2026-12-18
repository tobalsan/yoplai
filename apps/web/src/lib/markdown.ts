import { marked, type Tokens } from "marked";
import DOMPurify from "dompurify";

type RenderMarkdownOptions = {
  copyCode?: boolean;
  filesAsText?: boolean;
  preserveCodeWhitespace?: boolean;
  breaks?: boolean;
  stripFrontmatter?: boolean;
  stripFirstHeading?: boolean;
  rewriteHref?: (href: string) => string | null;
};

function normalizeHref(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["href", "url", "src", "link", "raw"]) {
      const value = obj[key];
      if (typeof value === "string") return value;
    }
  }
  return String(raw);
}

function escapeHtml(text: string, preserveReferences = false): string {
  return text
    .replace(preserveReferences ? /&(?!(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);)/gi : /&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function titleAttribute(title: string | null | undefined): string {
  return title ? ` title="${escapeHtml(title, true)}"` : "";
}

function linkHtml(escapedHref: string, title: string | null | undefined, escapedLabel: string): string {
  return `<a href="${escapedHref}"${titleAttribute(title)} target="_blank" rel="noopener noreferrer">${escapedLabel}</a>`;
}

function getFilenameFromHref(raw: string): string {
  const cleaned = raw.split(/[?#]/)[0] ?? "";
  const last = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function isSameOriginImage(src: string): boolean {
  if (!src.trim()) return false;
  try {
    const url = new URL(src, document.baseURI);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === window.location.origin;
  } catch {
    return false;
  }
}

function isMediaDownload(href: string): boolean {
  try {
    return /\/api\/media\/download(?:\/|$)/.test(decodeURIComponent(new URL(href, "https://shared.invalid").pathname));
  } catch {
    return false;
  }
}

function markdownHref(href: string): string {
  if (!href.includes("&")) return href;
  const decoder = document.createElement("textarea");
  decoder.innerHTML = escapeHtml(href, true);
  return decoder.value;
}

function stripMarkdownMeta(
  content: string,
  options?: Pick<RenderMarkdownOptions, "stripFrontmatter" | "stripFirstHeading">
): string {
  let next = content;
  if (options?.stripFrontmatter) {
    next = next.replace(/^\s*---[\s\S]*?\n---\s*\n?/, "");
  }
  if (options?.stripFirstHeading) {
    next = next.replace(/^\s*#\s+.+\n+/, "");
  }
  return next;
}

export function renderMarkdown(
  content: string,
  options?: RenderMarkdownOptions
): string {
  const renderer = new marked.Renderer();

  renderer.html = ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text);

  if (options?.copyCode || options?.preserveCodeWhitespace) {
    renderer.code = ({ text, raw }: Tokens.Code) => {
      const opening = raw.match(/^ {0,3}(`{3,}|~{3,})[^\n]*\n/);
      if (opening) {
        const body = raw.slice(opening[0].length);
        const fence = opening[1];
        const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*(?:\\n)?$`, "m").exec(body);
        text = closing ? body.slice(0, closing.index) : body;
      }
      const code = `<pre><code>${escapeHtml(text)}</code></pre>`;
      return options.copyCode
        ? `<div class="chat-code-block"><button type="button" class="copy-button" aria-label="Copy code" title="Copy code" data-copy-code="${escapeHtml(JSON.stringify(text))}"><span aria-live="polite">⧉</span></button>${code}</div>`
        : code;
    };
  }

  renderer.link = ({ href, title, text }: Tokens.Link) => {
    const rawHref = normalizeHref(href) ?? "";
    const destination = markdownHref(rawHref);
    if (options?.filesAsText && isMediaDownload(destination)) return escapeHtml(text || getFilenameFromHref(destination));
    const rewrittenHref = options?.rewriteHref?.(rawHref) ?? rawHref;
    const escapedLabel = text.trim()
      ? escapeHtml(text, true)
      : escapeHtml(getFilenameFromHref(destination || rewrittenHref || ""));
    return linkHtml(escapeHtml(rewrittenHref === rawHref ? destination : rewrittenHref), title, escapedLabel);
  };

  renderer.image = function ({ href, text, title, tokens }: Tokens.Image) {
    const rawHref = normalizeHref(href) ?? "";
    const destination = markdownHref(rawHref);
    const alt = escapeHtml(tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text, true);
    const filename = escapeHtml(getFilenameFromHref(destination));
    const label = alt.trim() ? alt : filename;
    if (options?.filesAsText) return label;
    const rewrittenHref = options?.rewriteHref?.(rawHref) ?? rawHref;
    const resolvedHref = rewrittenHref === rawHref ? destination : rewrittenHref;
    if (options?.rewriteHref) return linkHtml(escapeHtml(resolvedHref), title, filename);

    let src: string;
    try {
      // Match Marked's URL encoding without double-encoding existing percent escapes.
      src = encodeURI(resolvedHref).replace(/%25/g, "%");
    } catch {
      return label;
    }
    if (!isSameOriginImage(resolvedHref) || !isSameOriginImage(src)) return label;
    return `<img src="${escapeHtml(src)}" alt="${alt}"${titleAttribute(title)}>`;
  };

  const html = marked.parse(
    stripMarkdownMeta(content, {
      stripFrontmatter: options?.stripFrontmatter,
      stripFirstHeading: options?.stripFirstHeading,
    }),
    {
      breaks: options?.breaks ?? true,
      async: false,
      renderer,
    }
  ) as string;

  const template = document.createElement("template");
  template.content.append(DOMPurify.sanitize(html, {
    ADD_ATTR: ["target", "rel"],
    FORBID_ATTR: ["srcset"],
    FORBID_TAGS: ["picture", "source"],
    RETURN_DOM_FRAGMENT: true,
  }));
  for (const image of template.content.querySelectorAll("img")) {
    const src = image.getAttribute("src") ?? "";
    if (!isSameOriginImage(src)) image.replaceWith(image.alt.trim() || getFilenameFromHref(src));
  }
  for (const link of template.content.querySelectorAll("a")) {
    if (!link.getAttribute("href")?.trim()) link.replaceWith(...link.childNodes);
  }
  return template.innerHTML;
}
