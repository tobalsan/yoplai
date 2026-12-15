import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import { isProfileEmail, profileFieldErrors } from "@yoplai/shared/local-profile";
import { useLocalProfile } from "../api/local-profile";
import { UserAvatar } from "../components/UserAvatar";

export function ProfileStep(props: { busy: boolean; onSave: (name: string, email: string) => void }) {
  const profile = useLocalProfile();
  const [draftName, setName] = createSignal<string>();
  const [draftEmail, setEmail] = createSignal<string>();
  const name = () => draftName() ?? profile()?.name ?? "";
  const email = () => draftEmail() ?? profile()?.email ?? "";
  const [nameError, setNameError] = createSignal(false);
  const [emailError, setEmailError] = createSignal(false);
  const [gravatar, setGravatar] = createSignal<string>();
  let nameInput!: HTMLInputElement;
  let emailInput!: HTMLInputElement;

  createEffect(() => {
    const value = email().trim().toLowerCase();
    setGravatar(undefined);
    if (!isProfileEmail(value) || !globalThis.crypto?.subtle) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
        if (!active) return;
        const hash = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
        setGravatar(`https://gravatar.com/avatar/${hash}?s=256&d=404`);
      } catch {
        // Keep the decorative icon if hashing is unavailable.
      }
    }, 350);
    onCleanup(() => { active = false; clearTimeout(timer); });
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (props.busy) return;
    const validName = !!name().trim();
    const validEmail = isProfileEmail(email());
    setNameError(!validName);
    setEmailError(!validEmail);
    if (!validName) nameInput.focus();
    else if (!validEmail) emailInput.focus();
    else props.onSave(name().trim(), email().trim());
  }

  return <>
    <UserAvatar iconFallback image={profile()?.photoUrl} fallbackImage={gravatar()} class="setup-profile-avatar" />
    <h1>What should your agents call you?</h1>
    <form class="setup-profile-form" noValidate onSubmit={submit}>
      <label>Name
        <input ref={nameInput} autocomplete="name" value={name()} disabled={props.busy}
          aria-invalid={nameError()} aria-describedby="setup-profile-name-error"
          onInput={(event) => {
            setName(event.currentTarget.value);
            if (nameError()) setNameError(!name().trim());
          }} />
      </label>
      <div id="setup-profile-name-error" role="status" class="setup-profile-error">
        {nameError() ? profileFieldErrors.name : ""}
      </div>
      <label>Email
        <input ref={emailInput} type="email" autocomplete="email" placeholder="name@example.com" value={email()} disabled={props.busy}
          aria-invalid={emailError()} aria-describedby={emailError() ? "setup-profile-email-error" : "setup-profile-email-help"}
          onInput={(event) => {
            setEmail(event.currentTarget.value);
            if (emailError()) setEmailError(!isProfileEmail(email()));
          }} onBlur={() => { if (email().trim()) setEmailError(!isProfileEmail(email())); }} />
      </label>
      <div id="setup-profile-email-error" role="status" class="setup-profile-error">
        {emailError() ? profileFieldErrors.email : ""}
      </div>
      <Show when={!emailError()}>
        <p id="setup-profile-email-help">If this email has a Gravatar, it becomes your photo.</p>
      </Show>
      <button class="setup-primary" type="submit" disabled={props.busy}>Continue</button>
    </form>
  </>;
}
