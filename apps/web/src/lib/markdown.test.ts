// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown";

describe("renderMarkdown", () => {
  it("keeps literal link labels, titles and destinations in their DOM fields", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown(
      '[<b>Orchard</b>](https://example.invalid/path?fruit=pear&size=small "A \\"small\\" orchard")',
    );
    const link = container.querySelector("a");

    expect(link?.textContent).toBe("<b>Orchard</b>");
    expect(link?.querySelector("b")).toBeNull();
    expect(link?.getAttribute("title")).toBe('A "small" orchard');
    expect(link?.getAttribute("href")).toBe("https://example.invalid/path?fruit=pear&size=small");
  });

  it("preserves image attributes and treats filename fallbacks as text", () => {
    const container = document.createElement("div");
    const source = '![**Small** "pear"](https://example.invalid/small%20pear.png "A \\"small\\" pear")';
    container.innerHTML = renderMarkdown(source);
    const image = container.querySelector("img");
    expect(image?.getAttribute("alt")).toBe('Small "pear"');
    expect(image?.getAttribute("title")).toBe('A "small" pear');
    expect(image?.getAttribute("src")).toBe("https://example.invalid/small%20pear.png");

    const filename = "%3Cb%3Epear%3C%2Fb%3E.png";
    const emptyAlt = `![](https://example.invalid/${filename} "A \\"small\\" pear")`;
    container.innerHTML = renderMarkdown(emptyAlt, {
      rewriteHref: () => '/assets/pear.png?size="small"&color=green',
    });
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("<b>pear</b>.png");
    expect(link?.getAttribute("href")).toBe('/assets/pear.png?size="small"&color=green');
    expect(link?.getAttribute("title")).toBe('A "small" pear');

    container.innerHTML = renderMarkdown(`${emptyAlt} [](/api/media/download/${filename})`, { filesAsText: true });
    expect(container.querySelector("a, img, b")).toBeNull();
    expect(container.textContent?.trim()).toBe("<b>pear</b>.png <b>pear</b>.png");
  });

  it("preserves Markdown character references in links and images", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown([
      '[R&amp;D](https://example.invalid/?p=1&amp;q=2 "R&amp;D")',
      '![R&amp;D](https://example.invalid/plot.png?p=1&amp;q=2 "R&amp;D")',
    ].join(" "));
    const link = container.querySelector("a");
    expect(link?.textContent).toBe("R&D");
    expect(link?.getAttribute("title")).toBe("R&D");
    expect(link?.getAttribute("href")).toBe("https://example.invalid/?p=1&q=2");
    const image = container.querySelector("img");
    expect(image?.getAttribute("alt")).toBe("R&D");
    expect(image?.getAttribute("title")).toBe("R&D");
    expect(image?.getAttribute("src")).toBe("https://example.invalid/plot.png?p=1&q=2");

    container.innerHTML = renderMarkdown([
      "[Plot](https://example.invalid/?p=1&amp;q=2)",
      "![](https://example.invalid/plot.png?p=1&amp;q=2)",
    ].join(" "), { rewriteHref: (href) => href });
    expect([...container.querySelectorAll("a")].map((anchor) => anchor.getAttribute("href"))).toEqual([
      "https://example.invalid/?p=1&q=2",
      "https://example.invalid/plot.png?p=1&q=2",
    ]);
  });

  it("renders a media-download destination expressed with Markdown references as text", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown("[Orchard map](/api/media&#47;download/map.pdf)", { filesAsText: true });

    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent?.trim()).toBe("Orchard map");
  });

  it("renders raw HTML from agent text literally without truncating later content", () => {
    const html = renderMarkdown(
      "Format: **<title>** · <source> · one line why it matters.\nEverything after this line remains visible."
    );
    const container = document.createElement("div");
    container.innerHTML = html;

    expect(container.querySelector("title")).toBeNull();
    expect(container.textContent).toContain("<title>");
    expect(container.textContent).toContain("Everything after this line remains visible.");
  });

  it("does not render executable raw HTML", () => {
    const container = document.createElement("div");
    container.innerHTML = renderMarkdown('<script>alert("xss")</script>');

    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain('<script>alert("xss")</script>');
  });
});
