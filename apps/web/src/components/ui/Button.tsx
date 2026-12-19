import { Icon, type IconName } from "./Icon";
import { JSX, Show, splitProps } from "solid-js";

type ButtonProps = {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm";
  loading?: boolean;
  loadingLabel?: string;
  icon?: IconName;
  children: JSX.Element;
} & JSX.ButtonHTMLAttributes<HTMLButtonElement>;

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "loading", "loadingLabel", "icon", "children", "classList"]);
  const variant = () => local.variant ?? "secondary";

  return (
    <>
      <button
        type="button"
        class="ui-button"
        classList={{
          ...local.classList,
          "ui-button--sm": local.size === "sm",
          "ui-button--primary": variant() === "primary",
          "ui-button--secondary": variant() === "secondary",
          "ui-button--danger": variant() === "danger",
          "ui-button--ghost": variant() === "ghost",
        }}
        {...rest}
      >
        <Show when={local.icon}>
          {(name) => <Icon name={name()} aria-hidden="true" />}
        </Show>
        {local.loading ? (local.loadingLabel ?? "…") : local.children}
      </button>
      <style>{`
        .ui-button {
          border: 1px solid var(--line-control);
          border-radius: 8px;
          background: var(--raised);
          color: var(--ink);
          padding: 7px 12px;
          font-size: 13px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-family: inherit;
        }

        .ui-button--sm {
          height: 28px;
          padding: 0 10px;
          font-size: var(--type-xs);
          border-radius: var(--r-md);
        }

        .ui-button:focus-visible {
          outline: 2px solid var(--focus-ring);
          outline-offset: 2px;
        }

        .ui-button:disabled {
          cursor: not-allowed;
          opacity: 0.5;
        }

        .ui-button:disabled,
        .ui-button--primary:disabled {
          filter: grayscale(0.6);
        }

        .ui-button--primary {
          border-color: transparent;
          background: var(--primary);
          color: var(--on-ink);
        }

        .ui-button--primary:hover:not(:disabled) {
          background: color-mix(in srgb, var(--primary) 85%, var(--on-ink));
        }

        .ui-button--danger {
          border-color: transparent;
          background: var(--danger);
          color: var(--on-danger);
        }

        .ui-button--ghost {
          border: none;
          background: transparent;
          color: var(--ink-muted);
        }

        .ui-button--ghost:hover:not(:disabled) {
          background: var(--hover);
        }
      `}</style>
    </>
  );
}
