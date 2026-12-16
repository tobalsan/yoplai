import fs from "node:fs";
import { getByRole, queryByRole } from "@testing-library/dom";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";

const html = fs.readFileSync(new URL("splash.html", import.meta.url), "utf8");

/** A Web Audio stand-in: every node and param accepts anything, and each method call is logged. */
function fakeNode(log: [string, unknown[]][], name = "node"): unknown {
  return new Proxy(function () {}, {
    get: (_target, key) => (typeof key === "symbol" ? undefined : fakeNode(log, key)),
    apply: (_target, _this, args: unknown[]) => {
      log.push([name, args]);
      return fakeNode(log);
    },
    set: () => true,
  });
}

type FakeContext = {
  state: string;
  currentTime: number;
  closed: boolean;
  /** Fires statechange, as a device loss or system sleep would. */
  setState(state: string): void;
};

function fakeAudio({ state = "running", resumes = true } = {}) {
  const log: [string, unknown[]][] = [];
  const contexts: FakeContext[] = [];
  class FakeAudioContext {
    constructor() {
      const listeners: (() => void)[] = [];
      const context: FakeContext & Record<string, unknown> = {
        state,
        currentTime: 0,
        outputLatency: 0.1,
        sampleRate: 48000,
        destination: fakeNode(log),
        closed: false,
        setState(next) {
          context.state = next;
          for (const listener of listeners) listener();
        },
        createBuffer: () => ({ getChannelData: () => new Float32Array(8) }),
        resume: () => (resumes ? Promise.resolve() : new Promise(() => {})),
        close: () => {
          context.closed = true;
          context.setState("closed");
          return Promise.resolve();
        },
        addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
        getOutputTimestamp: undefined,
      };
      contexts.push(context);
      return new Proxy(context, { get: (target, key) => (key in target ? target[key as string] : () => fakeNode(log)) });
    }
  }
  return {
    log,
    contexts,
    FakeAudioContext,
    get context() {
      return contexts.at(-1)!;
    },
  };
}

function openSplash(mode: "splash" | "wait", reducedMotion = false, AudioContext?: unknown) {
  const queue = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  let changeMotion = (_matches: boolean) => {};
  const fade = Promise.withResolvers<void>();
  const getAnimations = vi.fn(() => [{ finished: fade.promise }]);
  const dom = new JSDOM(html, {
    url: `file:///splash.html?mode=${mode}`,
    runScripts: "dangerously",
    beforeParse(window) {
      const motion = Object.assign(new window.EventTarget(), { matches: reducedMotion });
      changeMotion = (matches) => {
        motion.matches = matches;
        motion.dispatchEvent(new window.Event("change"));
      };
      window.matchMedia = (query: string) => query.includes("reduced-motion")
        ? motion
        : { matches: false, addEventListener: vi.fn() };
      window.requestAnimationFrame = (callback: FrameRequestCallback) => {
        queue.set(++frameId, callback);
        return frameId;
      };
      window.cancelAnimationFrame = (id: number) => queue.delete(id);
      window.HTMLElement.prototype.getAnimations = getAnimations;
      if (AudioContext) Object.assign(window, { AudioContext });
    },
  });
  const document = dom.window.document;
  const attr = (id: string, name: string) => document.getElementById(id)?.getAttribute(name);
  return {
    page: document.body,
    stage: document.getElementById("c")!,
    attr,
    /** x of the eyes' translate: 511.5 is looking straight ahead. */
    gaze: () => Number(/^translate\(([-\d.e]+) /.exec(attr("eyesInner", "transform") ?? "")?.[1]),
    finish: (): Promise<void> => dom.window.mageSplash.finish(),
    stats: () => dom.window.mageSplash.stats(),
    frame: (now: number) => {
      const [entry] = queue;
      if (entry) {
        const [id, callback] = entry;
        queue.delete(id);
        callback(now);
      }
    },
    queued: () => queue.size,
    changeMotion,
    getAnimations,
    finishFade: fade.resolve,
    close: () => dom.window.close(),
  };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

it("keeps the logo hidden until the script has placed it, so nothing flashes on launch", () => {
  // Before the script runs, the markup would draw the eyes at raw logo coordinates.
  const css = fs.readFileSync(new URL("splash.css", import.meta.url), "utf8");
  expect(css).toMatch(/#c:not\(\.live\) svg \{ visibility: hidden; \}/);
  expect(new JSDOM(html).window.document.getElementById("c")!.classList.contains("live")).toBe(false);
  for (const reduced of [false, true]) {
    const splash = openSplash("splash", reduced);
    try {
      expect(splash.stage.classList.contains("live")).toBe(true);
    } finally {
      splash.close();
    }
  }
});

it("starts on plain paper and plays the intro into the Mage logo", () => {
  const splash = openSplash("splash");
  try {
    expect(getByRole(splash.page, "img", { name: "Mage" })).toBeTruthy();
    expect(queryByRole(splash.page, "status", { name: "Loading" })).toBeNull();
    // the M starts a full height under the hole line
    expect(splash.attr("mGroup", "transform")).toMatch(/^translate\(0 613\)/);
    expect(splash.attr("mPath", "d")).toMatch(/^M.*Z$/);
    splash.frame(0);
    splash.frame(3400);
    expect(splash.attr("mGroup", "transform")).toMatch(/^translate\([-\d.e]+ [-\d.e]+\) translate\(511.5 818\)/);
    expect(splash.attr("iris", "r")).toBe("5000");
    expect(splash.gaze()).toBe(511.5);
    expect(splash.queued()).toBe(1);
  } finally {
    splash.close();
  }
});

it("plays the rest of the intro, then the iris exit, when the stack is ready during the intro", async () => {
  const splash = openSplash("splash");
  try {
    const finished = vi.fn();
    splash.frame(0);
    const result = splash.finish().then(finished);
    expect(splash.finish()).toBe(splash.finish());
    splash.frame(1000);
    splash.frame(3400);
    expect(splash.attr("iris", "r")).toBe("5000");
    // the exit starts 0.15 s after the intro ends (3.5 s) and closes from 560 to the 182 ring
    splash.frame(3750);
    const closing = Number(splash.attr("iris", "r"));
    expect(closing).toBeLessThan(560);
    expect(closing).toBeGreaterThan(182);
    splash.frame(4000);
    expect(splash.attr("iris", "r")).toBe("182");
    splash.frame(4490);
    await flush();
    expect(finished).not.toHaveBeenCalled();
    splash.frame(4510);
    await result;
    expect(finished).toHaveBeenCalledTimes(1);
    expect(splash.attr("iris", "r")).toBe("0");
    expect(splash.queued()).toBe(0);
  } finally {
    splash.close();
  }
});

it("looks around while waiting, then eases the eyes back and plays the exit when the stack is ready", async () => {
  const splash = openSplash("splash");
  try {
    splash.frame(0);
    splash.frame(3350);
    expect(splash.gaze()).toBe(511.5);
    // 0.95 s into the first waiting loop the eyes look to one side
    splash.frame(4300);
    expect(splash.gaze()).toBeLessThan(511.5 - 30);
    expect(splash.attr("iris", "r")).toBe("5000");
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    expect(splash.finish()).toBe(result);
    splash.frame(4310);
    splash.frame(4700);
    expect(splash.gaze()).toBe(511.5);
    expect(Number(splash.attr("iris", "r"))).toBeLessThan(560);
    splash.frame(5300);
    await flush();
    expect(finished).not.toHaveBeenCalled();
    splash.frame(5320);
    await result;
    expect(finished).toHaveBeenCalledTimes(1);
    expect(splash.attr("iris", "r")).toBe("0");
  } finally {
    splash.close();
  }
});

it("switches which side it looks at first on each waiting loop", () => {
  const splash = openSplash("splash");
  try {
    splash.frame(0);
    splash.frame(4300);
    const first = splash.gaze() - 511.5;
    splash.frame(4300 + 4400);
    const second = splash.gaze() - 511.5;
    expect(Math.sign(first)).toBe(-Math.sign(second));
    expect(Math.abs(second)).toBeCloseTo(Math.abs(first), 0);
  } finally {
    splash.close();
  }
});

it("reports the frame gaps of the animation", () => {
  const splash = openSplash("splash");
  try {
    expect(splash.stats()).toEqual({ frames: 0, medianMs: 0, p95Ms: 0, longFrames: 0 });
    for (const now of [0, 8, 16, 24, 44]) splash.frame(now);
    expect(splash.stats()).toEqual({ frames: 4, medianMs: 8, p95Ms: 20, longFrames: 1 });
  } finally {
    splash.close();
  }
});

it("follows the audio clock, including output latency, and ticks on the waiting blinks and the wink", async () => {
  const audio = fakeAudio();
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  const silent = openSplash("splash");
  try {
    // t = 0 is 0.05 s after the sounds are scheduled; the listener hears 0.1 s late
    audio.context.currentTime = 1.15;
    splash.frame(0);
    silent.frame(0);
    silent.frame(1000);
    expectSamePose(splash, silent);
    const tickAt = (vol: number) => audio.log.filter(([name, [value]]) =>
      name === "exponentialRampToValueAtTime" && Math.abs(Number(value) - 0.16 * vol) < 1e-9);
    expect(tickAt(1)).toHaveLength(1);
    for (let t = 1.2; t < 7.5; t += 0.05) {
      audio.context.currentTime = t;
      splash.frame(0);
    }
    expect(tickAt(0.7)).toHaveLength(3);
    const result = splash.finish();
    for (let t = 7.5; t < 8.8; t += 0.05) {
      audio.context.currentTime = t;
      splash.frame(0);
    }
    await result;
    expect(tickAt(0.8)).toHaveLength(1);
    expect(audio.context.closed).toBe(true);
  } finally {
    splash.close();
    silent.close();
  }
});

it("keeps animating on the frame clock when audio never starts", async () => {
  const audio = fakeAudio({ state: "suspended", resumes: false });
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  try {
    const result = splash.finish();
    splash.frame(0);
    splash.frame(3400);
    splash.frame(4510);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
  } finally {
    splash.close();
  }
});

const numbers = (value: string | null | undefined) => (value ?? "").match(/-?[\d.]+(e-?\d+)?/g)!.map(Number);
function expectSamePose(a: ReturnType<typeof openSplash>, b: ReturnType<typeof openSplash>) {
  for (const id of ["mGroup", "headCut", "eyesInner"]) {
    const actual = numbers(a.attr(id, "transform"));
    const expected = numbers(b.attr(id, "transform"));
    expect(actual).toHaveLength(expected.length);
    actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i], 6));
  }
}

it("resolves finish() on the wall clock when frames stop after it is called", async () => {
  vi.useFakeTimers();
  const splash = openSplash("splash");
  try {
    splash.frame(0);
    splash.frame(1000);
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    // the rest of the intro (2.35 s) + 0.15 s + the 1 s exit + a 0.5 s margin
    vi.advanceTimersByTime(3990);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
    expect(splash.queued()).toBe(0);
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("resolves finish() on the wall clock when it is called before the first frame and no frame ever runs", async () => {
  vi.useFakeTimers();
  const audio = fakeAudio();
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  try {
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    vi.advanceTimersByTime(4990);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
    expect(audio.context.closed).toBe(true);
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("carries on from the same pose on the frame clock when the audio clock freezes", async () => {
  const audio = fakeAudio();
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  const silent = openSplash("splash");
  try {
    audio.context.currentTime = 1.15;
    splash.frame(0);
    splash.frame(100);
    expect(audio.context.closed).toBe(false);
    // still 'running', but no progress for more than 150 ms: the sound stops, the picture stays put
    splash.frame(200);
    expect(audio.context.closed).toBe(true);
    expect(audio.log.some(([name]) => name === "disconnect")).toBe(true);
    silent.frame(0);
    silent.frame(1000);
    expectSamePose(splash, silent);
    splash.frame(1200);
    silent.frame(2000);
    expectSamePose(splash, silent);
    const result = splash.finish();
    splash.frame(1300);
    splash.frame(3710);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
  } finally {
    splash.close();
    silent.close();
  }
});

it("carries on from the same pose on the frame clock when audio is suspended mid-intro", async () => {
  const audio = fakeAudio();
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  const silent = openSplash("splash");
  try {
    audio.context.currentTime = 1.15;
    splash.frame(0);
    audio.context.setState("suspended");
    expect(audio.context.closed).toBe(true);
    splash.frame(5000);
    silent.frame(0);
    silent.frame(1000);
    expectSamePose(splash, silent);
    splash.frame(6000);
    silent.frame(2000);
    expectSamePose(splash, silent);
    const result = splash.finish();
    splash.frame(6100);
    splash.frame(8510);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
  } finally {
    splash.close();
    silent.close();
  }
});

it("closes the audio when reduced motion turns on and starts a new context when it turns off", async () => {
  const audio = fakeAudio();
  const splash = openSplash("splash", false, audio.FakeAudioContext);
  try {
    audio.context.currentTime = 1.15;
    splash.frame(0);
    splash.changeMotion(true);
    expect(audio.contexts).toHaveLength(1);
    expect(audio.contexts[0].closed).toBe(true);
    splash.changeMotion(false);
    expect(audio.contexts).toHaveLength(2);
    expect(audio.contexts[1].closed).toBe(false);
    const result = splash.finish();
    for (let t = 0; t < 1.5; t += 0.05) {
      audio.contexts[1].currentTime = t;
      splash.frame(0);
    }
    await result;
    expect(audio.contexts[1].closed).toBe(true);
  } finally {
    splash.close();
  }
});

it("fades the still logo in and out without motion when reduced motion is on", async () => {
  vi.useFakeTimers();
  const splash = openSplash("splash", true);
  try {
    expect(splash.queued()).toBe(0);
    expect(splash.stage.classList.contains("reduced")).toBe(true);
    expect(getByRole(splash.page, "img", { name: "Mage" })).toBeTruthy();
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    expect(splash.finish()).toBe(result);
    // the fade-in finishes first (0.1 s delay + 0.24 s)
    vi.advanceTimersByTime(499);
    expect(splash.stage.classList.contains("leaving")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(splash.stage.classList.contains("leaving")).toBe(true);
    vi.advanceTimersByTime(219);
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await result;
    expect(finished).toHaveBeenCalledTimes(1);
    expect(splash.queued()).toBe(0);
    expect(splash.stats().frames).toBe(0);
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("stops the animation and shows the still logo when the user enables reduced motion mid-exit", async () => {
  vi.useFakeTimers();
  const splash = openSplash("splash");
  try {
    splash.frame(0);
    const result = splash.finish();
    splash.frame(3400);
    splash.frame(4200);
    expect(Number(splash.attr("iris", "r"))).toBeLessThan(200);
    splash.changeMotion(true);
    expect(splash.queued()).toBe(0);
    expect(splash.stage.classList.contains("reduced")).toBe(true);
    expect(splash.attr("iris", "r")).toBe("5000");
    vi.advanceTimersByTime(500);
    expect(splash.stage.classList.contains("leaving")).toBe(true);
    vi.advanceTimersByTime(220);
    await result;
    // a late change does nothing once the splash is done
    splash.changeMotion(false);
    expect(splash.queued()).toBe(0);
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("goes to the waiting loop, without replaying the intro, when the user turns reduced motion off", async () => {
  vi.useFakeTimers();
  const splash = openSplash("splash", true);
  try {
    splash.changeMotion(false);
    expect(splash.stage.classList.contains("reduced")).toBe(false);
    expect(splash.queued()).toBe(1);
    splash.frame(0);
    expect(splash.attr("mGroup", "transform")).toMatch(/^translate\([-\d.e]+ [-\d.e]+\) translate\(511.5 818\)/);
    splash.frame(950);
    expect(splash.gaze()).toBeLessThan(511.5 - 30);
    splash.changeMotion(true);
    expect(splash.queued()).toBe(0);
    splash.changeMotion(false);
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    // the reduced fade-out timers from before must not fire
    vi.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(splash.stage.classList.contains("leaving")).toBe(false);
    expect(finished).not.toHaveBeenCalled();
    splash.frame(0);
    splash.frame(100);
    splash.frame(1260);
    await result;
    expect(splash.attr("iris", "r")).toBe("0");
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("reveals the loader at 250 ms and waits for its exit", async () => {
  vi.useFakeTimers();
  const splash = openSplash("wait");
  try {
    const loader = getByRole(splash.page, "status", { name: "Loading" });
    expect(queryByRole(splash.page, "img", { name: "Mage" })).toBeNull();
    vi.advanceTimersByTime(249);
    expect(loader.classList.contains("revealed")).toBe(false);
    vi.advanceTimersByTime(1);
    expect(loader.classList.contains("revealed")).toBe(true);
    const finished = vi.fn();
    const result = splash.finish();
    void result.then(finished);
    expect(splash.finish()).toBe(result);
    expect(splash.getAnimations).toHaveBeenCalledOnce();
    await Promise.resolve();
    expect(finished).not.toHaveBeenCalled();
    splash.finishFade();
    await result;
    expect(loader.hidden).toBe(true);
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it("stops the roll and hides without a shrink when the user enables reduced motion", async () => {
  vi.useFakeTimers();
  const splash = openSplash("wait");
  try {
    vi.advanceTimersByTime(250);
    const loader = getByRole(splash.page, "status", { name: "Loading" });
    const track = loader.querySelector<HTMLElement>(".track")!;
    for (let now = 0; now <= 4500; now += 16) splash.frame(now);
    expect(track.style.transform).toMatch(/^translateX\(/);
    splash.changeMotion(true);
    expect(splash.queued()).toBe(0);
    expect(track.style.transform).toBe("");
    splash.frame(4600);
    expect(track.style.transform).toBe("");
    await splash.finish();
    expect(loader.hidden).toBe(true);
    expect(splash.getAnimations).not.toHaveBeenCalled();
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});

it.each([[false, 249], [true, 250]] as const)("hides without an exit with reduced motion %s at %s ms", async (reducedMotion, ms) => {
  vi.useFakeTimers();
  const splash = openSplash("wait", reducedMotion);
  try {
    const loader = getByRole(splash.page, "status", { name: "Loading" });
    vi.advanceTimersByTime(ms);
    expect(loader.classList.contains("revealed")).toBe(reducedMotion);
    if (reducedMotion) expect(splash.queued()).toBe(0);
    await splash.finish();
    vi.advanceTimersByTime(1000);
    expect(loader.hidden).toBe(true);
    expect(loader.classList.contains("revealed")).toBe(reducedMotion);
    expect(splash.getAnimations).not.toHaveBeenCalled();
  } finally {
    splash.close();
    vi.useRealTimers();
  }
});
