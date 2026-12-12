import { marked } from "marked";
import DOMPurify from "dompurify";

type Rpc = { jsonrpc: string; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; data?: { reason?: string } } };
type FileInfo = { uri: string; fileId: string; filename: string; mimeType: string; size: number; title?: string };
const content = document.querySelector<HTMLElement>("main")!;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
let nextId = 0;
let reportFrame: HTMLIFrameElement | undefined;
let reportMinHeight = 40;
let fullscreen = false;
let pdfFile: FileInfo | undefined;
let lastHeight = 0;
let renderGeneration = 0;
let disposed = false;
function post(message: Rpc) { window.parent.postMessage(message, "*"); }
function notify(method: string, params: Record<string, unknown> = {}) { post({ jsonrpc: "2.0", method, params }); }
function request(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("File request timed out")); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    post({ jsonrpc: "2.0", id, method, params });
  });
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function csvTable(text: string): DocumentFragment {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { field += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n" || char === "\r")) {
      row.push(field); field = "";
      if (char !== ",") {
        rows.push(row); row = [];
        if (char === "\r" && text[index + 1] === "\n") index++;
      }
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const table = document.createElement("table");
  for (const [index, fields] of rows.slice(0, 500).entries()) {
    const tr = table.insertRow();
    for (const value of fields) {
      const cell = document.createElement(index === 0 ? "th" : "td");
      if (index === 0) cell.setAttribute("scope", "col");
      cell.textContent = value; tr.append(cell);
    }
  }
  const fragment = document.createDocumentFragment();
  fragment.append(table);
  if (rows.length > 500) {
    const note = document.createElement("p");
    note.textContent = "Showing the first 500 rows.";
    fragment.append(note);
  }
  return fragment;
}
function mimeType(file: FileInfo): string {
  const explicit = file.mimeType?.split(";")[0].trim().toLowerCase();
  if (explicit && explicit !== "application/octet-stream") return explicit;
  const ext = file.filename?.split(".").at(-1)?.toLowerCase() ?? "";
  const types: Record<string, string> = { pdf: "application/pdf", html: "text/html", htm: "text/html", md: "text/markdown", markdown: "text/markdown", json: "application/json", csv: "text/csv", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
  return types[ext] || (/^(txt|log|[cm]?[jt]sx?|py|rb|sh|bash|css|xml|ya?ml|toml|sql|rs|go|java|c|cpp|h)$/.test(ext) ? "text/plain" : explicit || "application/octet-stream");
}
function card(file: FileInfo, mime: string) {
  const name = document.createElement("strong");
  name.textContent = file.filename;
  const details = document.createElement("p");
  const unit = file.size >= 1024 * 1024 ? "MB" : file.size >= 1024 ? "KB" : "B";
  const size = unit === "MB" ? (file.size / (1024 * 1024)).toFixed(1) : unit === "KB" ? (file.size / 1024).toFixed(1) : file.size;
  details.textContent = `${mime} — ${size} ${unit}`;
  content.replaceChildren(name, details);
}
// Runs in the opaque report document; it has no access to viewer RPC.
function reportBridge() {
  function height() {
    const body = document?.body;
    if (!body) return;
    const style = getComputedStyle(body);
    const margin = (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
    window.parent.postMessage({ type: "yoplai-file-height", height: Math.max(body.scrollHeight, body.offsetHeight) + margin }, "*");
  }
  document.addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href") || "";
    if (href.startsWith("#")) {
      try {
        const id = decodeURIComponent(href.slice(1));
        if (!id) window.scrollTo(0, 0);
        else (document.getElementById(id) || document.getElementsByName(id)[0])?.scrollIntoView();
      } catch { /* Invalid fragments do nothing. */ }
      return;
    }
    try {
      const url = new URL(href);
      if (url.protocol === "http:" || url.protocol === "https:") window.parent.postMessage({ type: "yoplai-file-link", url: url.href }, "*");
    } catch { /* Relative and unsupported links do nothing. */ }
  }, true);
  function observe() {
    height();
    if (typeof ResizeObserver !== "undefined") new ResizeObserver(height).observe(document.body);
    new MutationObserver(height).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", observe, { once: true }); else observe();
  window.addEventListener("load", height);
  window.addEventListener("resize", height);
}
function reportMermaid() {
  const script = document.createElement("script");
  script.src = "https://cdn.jsdelivr.net/npm/pele@1.9.0/dist/pele.global.js";
  script.onload = () => {
    const pele = (globalThis as unknown as { pele: { mount: (element: HTMLElement, source: string, options: { zoom: boolean; onError: () => void }) => { result: unknown; destroy: () => void } } }).pele;
    for (const code of document.querySelectorAll("pre > code.language-mermaid")) {
      const pre = code.parentElement!;
      const mount = document.createElement("div");
      pre.before(mount);
      try {
        const diagram = pele.mount(mount, code.textContent || "", { zoom: false, onError: () => {} });
        const svg = mount.querySelector("svg");
        if (!diagram.result || !svg) { diagram.destroy(); mount.remove(); continue; }
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", "Mermaid diagram");
        pre.remove();
      } catch { mount.remove(); }
    }
  };
  document.head.append(script);
}
async function reportPdf() {
  const data = new Promise<Uint8Array>((resolve) => {
    function receive(event: MessageEvent) {
      if (event.source !== window.parent || event.data?.type !== "yoplai-file-pdf" || !(event.data.data instanceof ArrayBuffer)) return;
      window.removeEventListener("message", receive);
      resolve(new Uint8Array(event.data.data));
    }
    window.addEventListener("message", receive);
  });
  const fallback = () => window.parent.postMessage({ type: "yoplai-file-fallback" }, "*");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pdfjs = await Promise.race([
      (async () => {
        const workerUrl = "https://cdn.jsdelivr.net/npm/pdfjs-dist@5.4.624/build/pdf.worker.mjs";
        const libraryUrl = "https://cdn.jsdelivr.net/npm/pdfjs-dist@5.4.624/build/pdf.mjs";
        (globalThis as unknown as { pdfjsWorker: unknown }).pdfjsWorker = await import(workerUrl);
        return import(libraryUrl);
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("PDF library timed out")), 10_000); }),
    ]);
    clearTimeout(timer);
    const pdf = await pdfjs.getDocument({ data: await data, isEvalSupported: false, useWasm: false, useWorkerFetch: false, stopAtErrors: true }).promise;
    if (pdf.numPages > 50) {
      const note = document.createElement("p");
      note.textContent = `Showing the first 50 of ${pdf.numPages} pages. Download the file for all pages.`;
      document.body.append(note);
    }
    const pages = document.createElement("div");
    document.body.append(pages);
    let renderedWidth = 0;
    let rendering = false;
    async function renderPages() {
      if (rendering) return;
      rendering = true;
      try {
        while (renderedWidth !== document.documentElement.clientWidth) {
          renderedWidth = document.documentElement.clientWidth;
          for (const canvas of pages.querySelectorAll("canvas")) { canvas.width = 0; canvas.height = 0; }
          pages.replaceChildren();
          for (let number = 1; number <= Math.min(50, pdf.numPages); number++) {
            const page = await pdf.getPage(number);
            const viewport = page.getViewport({ scale: renderedWidth * devicePixelRatio / page.getViewport({ scale: 1 }).width });
            const canvas = document.createElement("canvas");
            canvas.width = Math.ceil(viewport.width);
            canvas.height = Math.ceil(viewport.height);
            canvas.style.cssText = "display:block;width:100%;height:auto;margin-bottom:12px";
            canvas.setAttribute("role", "button");
            canvas.tabIndex = 0;
            canvas.setAttribute("aria-label", `Open page ${number} of ${pdf.numPages} in the viewer`);
            const openPage = () => window.parent.postMessage({ type: "yoplai-file-open", page: number }, "*");
            canvas.addEventListener("click", openPage);
            canvas.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openPage(); } });
            pages.append(canvas);
            await page.render({ canvas, viewport }).promise;
            if (renderedWidth !== document.documentElement.clientWidth) break;
          }
        }
      } catch { fallback(); }
      finally { rendering = false; }
    }
    new ResizeObserver(() => { void renderPages(); }).observe(document.documentElement);
    await renderPages();
  } catch { clearTimeout(timer); fallback(); }
}
function markdownBody(text: string): string {
  const template = document.createElement("template");
  template.content.append(DOMPurify.sanitize(marked.parse(text, { async: false }), {
    USE_PROFILES: { html: true, mathMl: true, svg: true, svgFilters: true },
    FORBID_ATTR: ["srcset", "style"],
    FORBID_TAGS: ["picture", "source", "style", "template"],
    RETURN_DOM_FRAGMENT: true,
  }));
  for (const image of template.content.querySelectorAll("img")) {
    const src = image.getAttribute("src") ?? "";
    // The sandboxed file preview has no local file URL; embedded images still work.
    if (/^data:image\//i.test(src)) continue;
    const filename = (src.split(/[?#]/, 1)[0] ?? "").split("/").filter(Boolean).at(-1) ?? "";
    let label = filename;
    try { label = decodeURIComponent(filename); } catch { /* Keep the original label. */ }
    image.replaceWith(image.alt.trim() || label);
  }
  // SVG resource references may point to the diagram itself or embedded images, not other files.
  for (const element of template.content.querySelectorAll("svg, svg *")) {
    if (element.localName === "a") continue;
    for (const attribute of ["href", "xlink:href"]) {
      const href = element.getAttribute(attribute)?.trim();
      if (href !== undefined && !href.startsWith("#") && !/^data:image\//i.test(href)) {
        element.removeAttribute(attribute);
      }
    }
  }
  return template.innerHTML;
}
function reportPage(kind: "html" | "markdown" | "pdf", body: string): string {
  const page = new DOMParser().parseFromString(kind === "html" ? body : '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body></body></html>', "text/html");
  if (kind !== "html") {
    page.body.innerHTML = body;
    const style = page.createElement("style");
    style.textContent = `
:root{color-scheme:light dark;--bg-surface:#fff;--text-primary:#111827;--text-secondary:#4b5563;--border-subtle:#e5e7eb;--link:#2563eb}
@media(prefers-color-scheme:dark){:root{--bg-surface:#1a1a1a;--text-primary:#fff;--text-secondary:#b6b6b6;--border-subtle:#1f2937;--link:#93c5fd}}
*{box-sizing:border-box}html,body{margin:0;min-width:0}body{padding:16px;font:14px/1.6 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:var(--text-primary);background:var(--bg-surface);overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}h1,h2,h3{line-height:1.25;text-wrap:balance;margin:1.5em 0 .5em}h1{font-size:24px}h2{font-size:20px}h3{font-size:16px}body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}p{max-width:75ch}a{color:var(--link);text-underline-offset:3px}a:focus-visible{outline:2px solid var(--link);outline-offset:4px}pre,code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}pre{margin:0;white-space:pre-wrap;tab-size:4}img,svg{display:block;max-width:100%;height:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums;max-width:100%}th,td{padding:8px 12px;border-bottom:1px solid var(--border-subtle);text-align:left;white-space:pre-wrap}th{font-weight:600}small{color:var(--text-secondary)}::selection{background:var(--link);color:var(--bg-surface)}
`;
    page.head.append(style);
  }
  const policy = page.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  const resources = "https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com";
  const markdown = kind === "markdown";
  const styles = markdown ? "'unsafe-inline'" : `'unsafe-inline' ${resources}`;
  const images = markdown ? "data:" : `data: ${resources}`;
  const fonts = markdown ? "data:" : resources;
  policy.content = `default-src 'none'; script-src 'unsafe-inline' ${resources}; style-src ${styles}; img-src ${images}; font-src ${fonts}; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
  const bridge = page.createElement("script");
  bridge.textContent = `(${reportBridge.toString()})()`;
  page.head.prepend(policy, bridge);
  if (markdown && page.querySelector("pre > code.language-mermaid")) {
    const script = page.createElement("script");
    script.textContent = `(${reportMermaid.toString()})()`;
    page.body.append(script);
  }
  if (kind === "pdf") {
    page.body.style.padding = "0";
    const pageStyle = page.createElement("style");
    pageStyle.textContent = "canvas{cursor:zoom-in}canvas:focus-visible{outline:2px solid var(--link);outline-offset:-2px}";
    page.head.append(pageStyle);
    const script = page.createElement("script");
    script.textContent = `(${reportPdf.toString()})()`;
    page.body.append(script);
  }
  return "<!doctype html>" + page.documentElement.outerHTML;
}
async function render(value: unknown) {
  const file = object(object(value).structuredContent) as FileInfo;
  if (typeof file.uri !== "string") return;
  const generation = ++renderGeneration;
  reportFrame = undefined;
  pdfFile = undefined;
  content.textContent = "Loading file…";
  try {
    const resource = object(await request("resources/read", { uri: file.uri }));
    if (generation !== renderGeneration) return;
    const item = object(Array.isArray(resource.contents) ? resource.contents[0] : undefined);
    const mime = mimeType(file);
    if (mime === "application/pdf" && typeof item.blob !== "string") { card(file, mime); return; }
    const textType = mime.startsWith("text/") || /^(application\/(json|javascript|x-javascript|xml|yaml|x-yaml|sql|toml|x-sh|typescript))$/.test(mime) || /\+(json|xml)$/.test(mime);
    if (!textType && !["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"].includes(mime)) { card(file, mime); return; }
    if (mime === "text/html" || mime === "application/xhtml+xml" || mime === "application/pdf" || mime === "text/markdown") {
      const frame = document.createElement("iframe");
      frame.title = file.title || file.filename;
      frame.setAttribute("sandbox", "allow-scripts");
      reportMinHeight = mime === "text/html" || mime === "application/xhtml+xml" ? 300 : 40;
      frame.style.height = fullscreen ? "100%" : `${reportMinHeight}px`;
      if (mime === "application/pdf" && typeof item.blob === "string") {
        pdfFile = file;
        const data = Uint8Array.from(atob(item.blob), (char) => char.charCodeAt(0)).buffer;
        frame.addEventListener("load", () => frame.contentWindow?.postMessage({ type: "yoplai-file-pdf", data }, "*", [data]), { once: true });
      }
      let kind: "html" | "markdown" | "pdf" = "html";
      if (mime === "application/pdf") kind = "pdf";
      else if (mime === "text/markdown") kind = "markdown";
      const text = String(item.text ?? "");
      const body = kind === "markdown" ? markdownBody(text) : text;
      frame.srcdoc = reportPage(kind, body);
      content.replaceChildren(frame);
      reportFrame = frame;
      return;
    }
    if (mime === "text/csv") {
      content.replaceChildren(csvTable(String(item.text ?? "")));
      return;
    }
    if (mime.startsWith("image/")) {
      const image = document.createElement("img");
      image.alt = file.title || file.filename;
      const encoded = typeof item.blob === "string" ? item.blob : btoa(Array.from(new TextEncoder().encode(String(item.text ?? "")), (byte) => String.fromCharCode(byte)).join(""));
      image.src = `data:${mime};base64,${encoded}`;
      if (mime === "image/svg+xml") { content.replaceChildren(image); return; }
      // The zoomable viewer lives in the host page: the image is a button that asks the host to open it.
      const open = document.createElement("button");
      open.type = "button";
      open.className = "open-viewer";
      open.setAttribute("aria-label", `Open ${file.title || file.filename}`);
      open.addEventListener("click", () => notify("yoplai/open-viewer"));
      open.append(image);
      content.replaceChildren(open);
      return;
    }
    const pre = document.createElement("pre");
    let text = typeof item.text === "string" ? item.text : "";
    if (mime === "application/json" || mime.endsWith("+json")) {
      try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Invalid JSON remains readable. */ }
    }
    pre.textContent = text;
    content.replaceChildren(pre);
  } catch (error) {
    if (generation !== renderGeneration) return;
    if (object(object(error).data).reason === "too_large") card(file, mimeType(file));
    else content.textContent = "Could not read this file. Send it again to retry.";
  } finally { if (generation === renderGeneration) sizeChanged(); }
}
function clampHeight(measured: number, minimum: number) {
  return Math.max(minimum, Math.min(800, Math.ceil(measured)));
}
function sizeChanged(measured = Math.max(content.scrollHeight, content.offsetHeight)) {
  if (disposed || fullscreen) return;
  const height = clampHeight(measured, reportFrame ? reportMinHeight : 40);
  if (height !== lastHeight) { lastHeight = height; notify("ui/notifications/size-changed", { height }); }
}
const sizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => sizeChanged()) : undefined;
sizeObserver?.observe(content);
function openLink(raw: string) {
  if (disposed) return;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") void request("ui/open-link", { url: url.href }).catch(() => {});
  } catch { /* Relative links and non-HTTP schemes stay inside the report. */ }
}
window.addEventListener("message", (event: MessageEvent) => {
  if (!reportFrame || event.source !== reportFrame.contentWindow) return;
  const message = object(event.data);
  if (message.type === "yoplai-file-fallback" && pdfFile) {
    const file = pdfFile;
    reportFrame = undefined; pdfFile = undefined;
    card(file, mimeType(file)); sizeChanged();
    return;
  }
  if (message.type === "yoplai-file-height" && typeof message.height === "number" && Number.isFinite(message.height)) {
    if (fullscreen) return;
    const height = clampHeight(message.height, reportMinHeight);
    reportFrame.style.height = `${height}px`;
    sizeChanged(height);
  } else if (message.type === "yoplai-file-link" && typeof message.url === "string") openLink(message.url);
  else if (message.type === "yoplai-file-open" && typeof message.page === "number" && Number.isInteger(message.page) && message.page > 0 && !disposed) notify("yoplai/open-viewer", { page: message.page });
});
window.addEventListener("message", (event: MessageEvent) => {
  if (disposed || event.source !== window.parent || event.data?.jsonrpc !== "2.0") return;
  const message = event.data as Rpc;
  if (typeof message.id === "number" && !message.method) {
    const call = pending.get(message.id);
    if (!call) return;
    clearTimeout(call.timer); pending.delete(message.id);
    if (message.error) call.reject(message.error); else call.resolve(message.result);
  } else if (message.method === "ui/notifications/tool-result") { void render(message.params); }
  else if (message.method === "ui/resource-teardown" && message.id !== undefined) {
    post({ jsonrpc: "2.0", id: message.id, result: {} });
    disposed = true; renderGeneration++; reportFrame = undefined; sizeObserver?.disconnect();
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error("View closed")); }
    pending.clear();
  }
});
void request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "Yoplai file viewer", version: "1" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } }).then((result) => {
  fullscreen = object(object(result).hostContext).displayMode === "fullscreen";
  document.documentElement.classList.toggle("fullscreen", fullscreen);
  notify("ui/notifications/initialized");
}).catch(() => { if (!disposed) content.textContent = "File viewer could not connect. Reload to retry."; });
