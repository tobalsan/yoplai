// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { registerNova } from "./nova";

it("shares one WebGL context, stops after disposal, and paints a single still frame under reduced motion", () => {
  const draw = vi.fn();
  const blit = vi.fn();
  const webgl: Partial<WebGLRenderingContext> = {
    createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
    createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true,
    deleteShader() {}, useProgram() {}, createBuffer: () => ({}), bindBuffer() {}, bufferData() {},
    getAttribLocation: () => 0, enableVertexAttribArray() {}, vertexAttribPointer() {},
    getUniformLocation: () => ({}), clearColor() {}, viewport() {}, clear() {}, uniform1f() {},
    uniform2f() {}, uniform3fv() {}, drawArrays: draw,
  };
  const createWebgl = vi.fn(() => webgl);
  const context2d: Partial<CanvasRenderingContext2D> = { clearRect() {}, drawImage: blit };
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    (kind) => kind === "webgl" ? createWebgl() as WebGLRenderingContext : context2d as CanvasRenderingContext2D
  );
  const motion = new EventTarget() as MediaQueryList;
  Object.defineProperty(motion, "matches", { value: false, writable: true });
  vi.stubGlobal("matchMedia", () => motion);

  const frames = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => {
    frames.set(++lastId, fn);
    return lastId;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  function paint() {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((fn) => fn(100));
  }
  const list = document.body.appendChild(document.createElement("div"));
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 200));
  function row(top: number) {
    const canvas = list.appendChild(document.createElement("canvas"));
    const bounds = new DOMRect(100, top, 24, 24);
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(bounds);
    Object.defineProperties(canvas, { clientWidth: { value: 24 }, clientHeight: { value: 24 } });
    return canvas;
  }
  const a = row(10);
  const b = row(40);
  const outside = row(220);
  const dispose: (() => void)[] = [];
  try {
    dispose.push(registerNova(a, list), registerNova(b, list), registerNova(outside, list));
    expect(createWebgl).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(1);
    paint();
    expect(blit).toHaveBeenCalledTimes(2);
    dispose.splice(0).forEach((remove) => remove());
    expect(frames.size).toBe(0);

    Object.defineProperty(motion, "matches", { value: true });
    draw.mockClear();
    dispose.push(registerNova(a, list));
    paint();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
    window.dispatchEvent(new Event("resize"));
    paint();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(createWebgl).toHaveBeenCalledTimes(1);
  } finally {
    dispose.forEach((remove) => remove());
    list.remove();
    requestFrame.mockRestore();
    cancelFrame.mockRestore();
    context.mockRestore();
    vi.unstubAllGlobals();
  }
});
