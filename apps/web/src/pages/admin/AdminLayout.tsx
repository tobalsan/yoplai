import { Show, type JSX } from "solid-js";
import { createScrollReveal } from "../../lib/scroll-reveal";

export default function AdminLayout(props: {
  title: string;
  class?: string;
  description?: string;
  children?: JSX.Element;
}) {
  const reveal = createScrollReveal();
  return (
    <>
      <section class={`admin-page ${props.class ?? ""}`} classList={{ scrolling: reveal.scrolling() }} onScroll={reveal.onScroll}>
        <header class="admin-page-header">
          <div>
            <h1>{props.title}</h1>
            <Show when={props.description}><p>{props.description}</p></Show>
          </div>
        </header>
        <div class="admin-page-body">{props.children}</div>
      </section>
      <style>{`
        .admin-page {
          height: 100%;
          overflow: auto;
          padding: 28px;
          /* Scrollbar hidden until the page scrolls, like the chat history list (createScrollReveal). */
          scrollbar-width: thin;
          scrollbar-color: transparent transparent;
          transition: scrollbar-color 300ms ease;
          background:
            radial-gradient(circle at top right, color-mix(in srgb, var(--primary) 10%, transparent), transparent 24%),
            var(--bg-primary);
        }

        .admin-page.scrolling { scrollbar-color: var(--border-default) transparent; }
        /* scrollbar-color inherits; scrollers inside the page keep their own. */
        :where(.admin-page > *) { scrollbar-color: auto; }

        .admin-page-header {
          display: flex;
          align-items: flex-end;
          justify-content: space-between;
          gap: 16px;
          margin-bottom: 24px;
        }

        .admin-page-header h1 {
          margin: 0;
          color: var(--text-primary);
          font-size: clamp(1.6rem, 4vw, 2.2rem);
        }

        .admin-page-header p:last-child {
          margin: 8px 0 0;
          color: var(--text-secondary);
          max-width: 58ch;
        }

        .admin-page-body {
          min-height: 0;
        }

        @media (max-width: 720px) {
          .admin-page {
            padding: 56px 16px 24px;
          }

          .admin-page-header {
            flex-direction: column;
            align-items: flex-start;
          }
        }
      `}</style>
    </>
  );
}
