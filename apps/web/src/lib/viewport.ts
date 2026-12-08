import { createSignal, onCleanup, onMount } from "solid-js";

const query = "(max-width: 768px)";

/** True at phone width, with the same media query as the shell. */
export function useIsPhone() {
  const [phone, setPhone] = createSignal(window.matchMedia?.(query).matches ?? false);
  onMount(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const update = () => setPhone(media.matches);
    update();
    media.addEventListener("change", update);
    onCleanup(() => media.removeEventListener("change", update));
  });
  return phone;
}
