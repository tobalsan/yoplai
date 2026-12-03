import { createSignal, onCleanup } from "solid-js";

/**
 * Scrollbar that stays hidden until the list scrolls, then fades out 700 ms after it stops,
 * like the chat history list. Pair with the `scroll-reveal` CSS rules of the list.
 */
export function createScrollReveal() {
  const [scrolling, setScrolling] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onScroll = () => {
    setScrolling(true);
    clearTimeout(timer);
    timer = setTimeout(() => setScrolling(false), 700);
  };
  onCleanup(() => clearTimeout(timer));
  return { scrolling, onScroll };
}
