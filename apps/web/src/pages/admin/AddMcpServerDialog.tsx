import { Show, createUniqueId, onCleanup, onMount } from "solid-js";
import { Button } from "../../components/ui/Button";

export function AddMcpServerDialog(props: {
  where: string;
  singleUser: boolean;
  busy: boolean;
  disabled: boolean;
  error?: string;
  recovery: () => void;
  listUnknown: boolean;
  onClose: () => void;
  onAdd: (draft: { url: string; displayName: string; description: string }) => void;
}) {
  const title = createUniqueId();
  const description = createUniqueId();
  let dialog!: HTMLDivElement;
  let url!: HTMLInputElement;
  const close = () => { if (!props.busy) props.onClose(); };

  function handleKey(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
    if (event.key === "Tab") {
      const fields = dialog.querySelectorAll<HTMLElement>("input:not(:disabled), button:not(:disabled)");
      const first = fields[0];
      const last = fields[fields.length - 1];
      const active = document.activeElement;
      if (!dialog.contains(active) || (event.shiftKey ? active === first : active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  }

  onMount(() => {
    const opener = document.activeElement;
    url.focus();
    document.addEventListener("keydown", handleKey);
    onCleanup(() => {
      document.removeEventListener("keydown", handleKey);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    });
  });

  return (
    <div class="mcp-ext-dialog-backdrop" onClick={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <div ref={dialog} class="mcp-ext-dialog mcps-dialog" role="dialog" aria-modal="true" aria-labelledby={title} aria-describedby={description}>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (props.disabled) return;
          const values = new FormData(event.currentTarget);
          props.onAdd({
            url: String(values.get("url") ?? "").trim(),
            displayName: String(values.get("name") ?? ""),
            description: String(values.get("description") ?? ""),
          });
        }}>
          <div class="mcps-dialog-header">
            <h2 id={title}>Add MCP server</h2>
            <p id={description}>Every agent on {props.where} can turn it on. {props.singleUser ? "Connect it from the agent's page." : "People connect their own account."}</p>
          </div>
          <label>Server URL<input ref={url} name="url" type="url" required placeholder="https://mcp.example.com/mcp" /></label>
          <label><span>Name <span class="mcps-optional">· optional</span></span><input name="name" type="text" maxLength={100} placeholder="e.g. Atlassian" /></label>
          <label><span>Description <span class="mcps-optional">· optional</span></span><input name="description" type="text" maxLength={500} placeholder="What it gives agents access to" /></label>
          <Show when={props.error}>{(error) => <p class="top-error" role="alert">{error()}</p>}</Show>
          <Show when={props.listUnknown}>
            <p class="top-error" role="alert">The server list could not be read after the error, and the change may have happened. Read the list before you change it again. <button type="button" disabled={props.busy} onClick={props.recovery}>Read list</button></p>
          </Show>
          <div class="mcp-ext-dialog-actions">
            <Button disabled={props.busy} onClick={close}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={props.disabled}>{props.busy ? "Adding…" : "Add server"}</Button>
          </div>
        </form>
      </div>
    </div>
  );
}
