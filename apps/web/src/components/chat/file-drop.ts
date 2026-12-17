import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";

type DropZone = "history" | "composer" | "attach";

export function createFileDrop(options: {
  root: () => HTMLElement | undefined;
  canAttach: () => boolean;
  onFiles: (files: FileList) => void;
  refusal: () => string;
  onRefusal: (message: string) => void;
  composerSelector?: string;
}) {
  const [isFileDragActive, setIsFileDragActive] = createSignal(false);
  const [activeDropZone, setActiveDropZone] = createSignal<DropZone | null>(null);
  let fileDragDepth = 0;

  const isFileDragEvent = (event: DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes("Files");

  const getDropZone = (target: EventTarget | null): DropZone | null => {
    const element = target instanceof Element ? target : null;
    if (!element) return null;
    if (element.closest(".attach-btn")) return "attach";
    if (element.closest(options.composerSelector ?? ".input-pill, .input-area")) {
      return "composer";
    }
    if (element.closest(".messages")) return "history";
    return null;
  };

  const resetFileDragState = () => {
    fileDragDepth = 0;
    setIsFileDragActive(false);
    setActiveDropZone(null);
  };

  const updateDropZoneFromEvent = (event: DragEvent) => {
    setActiveDropZone(getDropZone(event.target));
  };

  createEffect(() => {
    if (options.canAttach()) return;
    resetFileDragState();
  });

  createEffect(() => {
    const root = options.root();
    if (!root) return;

    const handleRootDragEnter = (event: Event) => {
      const dragEvent = event as DragEvent;
      if (!isFileDragEvent(dragEvent) || !options.canAttach()) return;
      dragEvent.preventDefault();
      fileDragDepth += 1;
      setIsFileDragActive(true);
      updateDropZoneFromEvent(dragEvent);
    };

    const handleRootDragOver = (event: Event) => {
      const dragEvent = event as DragEvent;
      if (!isFileDragEvent(dragEvent)) return;
      if (!options.canAttach()) return;
      dragEvent.preventDefault();
      if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = "copy";
      setIsFileDragActive(true);
      updateDropZoneFromEvent(dragEvent);
    };

    const handleRootDragLeave = (event: Event) => {
      const dragEvent = event as DragEvent;
      if (!isFileDragEvent(dragEvent) || fileDragDepth === 0) return;
      fileDragDepth = Math.max(0, fileDragDepth - 1);
      if (fileDragDepth === 0) resetFileDragState();
    };

    const handleRootDrop = (event: Event) => {
      const dragEvent = event as DragEvent;
      if (!isFileDragEvent(dragEvent)) return;
      dragEvent.preventDefault();
      const files = dragEvent.dataTransfer?.files;
      const dropError = options.refusal();
      resetFileDragState();
      if (dropError) {
        options.onRefusal(dropError);
        return;
      }
      if (!options.canAttach() || !files?.length) return;
      options.onFiles(files);
    };

    root.addEventListener("dragenter", handleRootDragEnter, true);
    root.addEventListener("dragover", handleRootDragOver, true);
    root.addEventListener("dragleave", handleRootDragLeave, true);
    root.addEventListener("drop", handleRootDrop, true);
    onCleanup(() => {
      root.removeEventListener("dragenter", handleRootDragEnter, true);
      root.removeEventListener("dragover", handleRootDragOver, true);
      root.removeEventListener("dragleave", handleRootDragLeave, true);
      root.removeEventListener("drop", handleRootDrop, true);
    });
  });

  const fileDropHint = createMemo(() => {
    if (!isFileDragActive()) return "";
    if (activeDropZone() === "history") return "Drop files into the chat.";
    if (activeDropZone() === "composer") {
      return "Drop files to attach them to your next message.";
    }
    if (activeDropZone() === "attach") return "Drop files on + to attach.";
    return "Drop files to attach them.";
  });

  return { isFileDragActive, activeDropZone, fileDropHint };
}
