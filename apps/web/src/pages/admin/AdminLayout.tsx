import { Show, type JSX } from "solid-js";

export default function AdminLayout(props: {
  title: string;
  class?: string;
  description?: string;
  children?: JSX.Element;
}) {
  return (
    <>
      <section class={`admin-page ${props.class ?? ""}`}>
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
          background:
            radial-gradient(circle at top right, color-mix(in srgb, var(--accent) 10%, transparent), transparent 24%),
            var(--bg-primary);
        }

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
