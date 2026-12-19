import { createUniqueId, JSX, Show, splitProps } from "solid-js";
import "./Field.css";

type TextFieldProps = {
  label: string;
  error?: string;
  id?: string;
} & JSX.InputHTMLAttributes<HTMLInputElement>;

export function TextField(props: TextFieldProps) {
  const [local, rest] = splitProps(props, ["label", "error", "id"]);
  const id = createUniqueId();

  return (
    <label class="ui-field">
      <span class="ui-field__label">{local.label}</span>
      <input
        class="ui-field__input"
        classList={{ "ui-field__input--error": Boolean(local.error) }}
        type="text"
        id={local.id ?? id}
        {...rest}
      />
      <Show when={local.error}>
        {(message) => <span class="ui-field__error" role="alert">{message()}</span>}
      </Show>
    </label>
  );
}

type TextAreaFieldProps = {
  label: string;
  error?: string;
  id?: string;
} & JSX.TextareaHTMLAttributes<HTMLTextAreaElement>;

export function TextAreaField(props: TextAreaFieldProps) {
  const [local, rest] = splitProps(props, ["label", "error", "id"]);
  const id = createUniqueId();

  return (
    <label class="ui-field">
      <span class="ui-field__label">{local.label}</span>
      <textarea
        class="ui-field__input ui-field__textarea"
        classList={{ "ui-field__input--error": Boolean(local.error) }}
        id={local.id ?? id}
        {...rest}
      />
      <Show when={local.error}>
        {(message) => <span class="ui-field__error" role="alert">{message()}</span>}
      </Show>
    </label>
  );
}
