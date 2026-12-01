const VS = `attribute vec2 a; varying vec2 v; void main(){ v = a*.5+.5; gl_Position = vec4(a,0.,1.); }`;
const FS = `
precision highp float;
varying vec2 v;
uniform vec2 uRes; uniform float uT; uniform float uDark;
uniform vec3 uC1; uniform vec3 uC2; uniform vec3 uC3;

// Nova: a liquid core with no shell that swells and wobbles. Three tilted orbits
// of light (atom / galaxy arms) sweep around it, each with a bright head and a
// fading tail, so the silhouette is drawn by moving energy rather than a circle.
mat2 rot(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec4 nova(vec2 p, float t){
  p /= .95 + .04*sin(t*2.1);
  float r = length(p);
  float r0 = r;
  float px = 2.2/uRes.y;
  // core: same liquid colour + light band as the original orb, edge feathered a touch
  vec2 q = p*1.5;
  q += .38*vec2(sin(2.1*q.y + t*1.3), sin(1.8*q.x - t*1.1));
  q += .22*vec2(sin(3.4*q.y - t*.9 + 1.), sin(2.9*q.x + t*1.5 + 2.));
  float f1 = .5 + .5*sin(q.x*2.3 + t*.8);
  float f2 = .5 + .5*sin(q.y*2.7 - t*1.05 + 1.3);
  vec3 cc = mix(mix(uC1, uC2, f1), uC3, f2*.75);
  float band = q.y - .26*sin(q.x*2.6 + t*1.9);
  float rib = exp(-band*band*14.);
  float ang = atan(p.y, p.x);
  float size = .52 + .06*sin(t*1.7) + .035*sin(t*2.9 + 1.);          // core swells and shrinks on two beats
  vec2 w = p + .07*vec2(sin(p.y*5. + t*2.3), sin(p.x*4.6 - t*2.));     // domain warp: the outline bulges and dents
  float wang = atan(w.y, w.x);
  float cr = size + .055*sin(wang*2. + t*1.6) + .04*sin(wang*3. - t*2.3) + .02*sin(wang*5. + t*3.1);
  r = length(w);   // core edge breathes unevenly
  float coreA = 1. - smoothstep(cr - .1, cr + px, r);
  cc = mix(cc, vec3(1.), rib*mix(.45, .6, uDark));
  cc = mix(cc, vec3(1.), exp(-r*r*14.)*mix(.15, .35, uDark));       // hot centre
  // orbits
  vec3 lc = vec3(0.); float la = 0.;
  for (int i = 0; i < 3; i++){
    float fi = float(i);
    vec2 o = rot(fi*2.094 + t*(.35 + .12*fi)) * p;                    // tilt slowly precesses
    float minor = .62 + .3*sin(t*.9 + fi*2.3);                        // ring opens and closes, never flat: silhouette stays round
    vec2 e = vec2(o.x, o.y/minor);
    float R = .74 + .06*sin(t*1.3 + fi*1.7);
    float le = max(length(e), 1e-3);
    float d = abs(le - R) / max(length(vec2(e.x, e.y/minor))/le, 1e-3);   // true distance to the ellipse (1st order)
    float th = mix(.03, .035, uDark) + px*.6;
    float theta = atan(e.y, e.x);
    float head = pow(.5 + .5*cos(theta - t*(2.4 + .5*fi) - fi*2.), 5.);   // bright travelling head, long tail
    float k = exp(-d*d/(th*th))*(.12 + .88*head) + .18*exp(-d*d/(th*th*5.))*head;
    vec3 c = i == 0 ? uC1 : (i == 1 ? uC2 : uC3);
    c = mix(c, mix(c*.85, vec3(1.), uDark), head*.6);                  // heads burn white on dark
    lc += c*k; la += k;
  }
  float a = clamp(la, 0., 1.)*(1. - smoothstep(.86, 1., r0));     // never touches the box
  vec3 l = lc/max(la, 1e-3);
  vec3 rgb = l*a + cc*coreA*(1. - a*.85);
  float A = clamp(a + coreA*(1. - a), 0., 1.);
  return vec4(rgb, A);
}

void main(){
  vec2 p = v*2. - 1.;
  gl_FragColor = nova(p, uT);
}`;

const size = 256;
const fallback = [
  [59 / 255, 130 / 255, 246 / 255],
  [1, 132 / 255, 75 / 255],
  [0, 191 / 255, 216 / 255],
];

function createRenderer() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: false });
  if (!gl) return null;

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
  };
  const program = gl.createProgram();
  if (!program) return null;
  const vertex = compile(gl.VERTEX_SHADER, VS);
  const fragment = compile(gl.FRAGMENT_SHADER, FS);
  if (vertex && fragment) {
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
  }
  if (vertex) gl.deleteShader(vertex);
  if (fragment) gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "a");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const resolution = uniform("uRes");
  const time = uniform("uT");
  const darkMode = uniform("uDark");
  const [c1, c2, c3] = ["uC1", "uC2", "uC3"].map(uniform);
  gl.clearColor(0, 0, 0, 0);
  return {
    canvas,
    draw(width: number, height: number, seconds: number, dark: boolean, colors: number[][]) {
      gl.viewport(0, 0, width, height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(resolution, width, height);
      gl.uniform1f(time, seconds);
      gl.uniform1f(darkMode, Number(dark));
      gl.uniform3fv(c1, colors[0]);
      gl.uniform3fv(c2, colors[1]);
      gl.uniform3fv(c3, colors[2]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
  };
}

let probeContext: CanvasRenderingContext2D | null | undefined;
function resolveColors(list: HTMLElement) {
  if (!window.CSS?.supports?.("color", "oklch(from #3b82f6 calc(l + .1) c calc(h + 155))")) return fallback;
  probeContext ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!probeContext) return fallback;
  const context = probeContext;
  const probe = document.createElement("span");
  probe.hidden = true;
  list.append(probe);
  try {
    return ["--e1", "--e2", "--e3"].map((property) => {
      probe.style.color = `var(${property})`;
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = window.getComputedStyle(probe).color;
      context.fillRect(0, 0, 1, 1);
      const pixel = context.getImageData(0, 0, 1, 1).data;
      return [pixel[0] / 255, pixel[1] / 255, pixel[2] / 255];
    });
  } finally {
    probe.remove();
  }
}

type Target = { list: HTMLElement; context: CanvasRenderingContext2D; seed: number; still?: string };
const targets = new Map<HTMLCanvasElement, Target>();
const palettes = new Map<HTMLElement, { colors: number[][]; time: number }>();
let renderer: ReturnType<typeof createRenderer> | undefined;
let frame: number | undefined;
let motion: MediaQueryList | undefined;
let themeObserver: MutationObserver | undefined;
let resizeObserver: ResizeObserver | undefined;

function requestFrame() {
  if (frame === undefined && targets.size) frame = window.requestAnimationFrame(drawFrame);
}

function drawFrame(now: number) {
  frame = undefined;
  if (!renderer) return;
  const dark = document.documentElement.dataset.theme === "dark";
  const reduced = motion?.matches ?? false;
  const dpr = window.devicePixelRatio || 1;
  const scrollBoxes = new Map<HTMLElement, DOMRect>();
  for (const [canvas, target] of targets) {
    const { list, context, seed } = target;
    let box = scrollBoxes.get(list);
    if (!box) {
      box = list.getBoundingClientRect();
      scrollBoxes.set(list, box);
    }
    // Rects share a coordinate space even when the sidebar is zoomed.
    const rect = canvas.getBoundingClientRect();
    if (rect.bottom <= box.top || rect.top >= box.bottom || rect.right <= box.left || rect.left >= box.right) continue;
    const width = Math.min(size, Math.round(canvas.clientWidth * dpr));
    const height = Math.min(size, Math.round(canvas.clientHeight * dpr));
    if (!width || !height) continue;
    let palette = palettes.get(list);
    if (!palette || now - palette.time >= 500) {
      palette = { colors: resolveColors(list), time: now };
      palettes.set(list, palette);
    }
    const still = reduced ? `${width}:${height}:${dark}:${palette.colors.join()}` : undefined;
    if (reduced && target.still === still) continue;
    target.still = still;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    renderer.draw(width, height, reduced ? 1.3 : now / 1000 + seed, dark, palette.colors);
    context.clearRect(0, 0, width, height);
    context.drawImage(renderer.canvas, 0, size - height, width, height, 0, 0, width, height);
  }
  if (!reduced) requestFrame();
}

function refreshStillFrame() {
  if (motion?.matches) requestFrame();
}

export function registerNova(canvas: HTMLCanvasElement, list: HTMLElement) {
  if (renderer === undefined) renderer = createRenderer();
  const context = renderer && canvas.getContext("2d");
  if (!context) {
    canvas.classList.add("nova-static");
    return () => {};
  }
  if (!targets.size) {
    motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    motion?.addEventListener?.("change", requestFrame);
    window.addEventListener("scroll", refreshStillFrame, true);
    window.addEventListener("resize", refreshStillFrame);
    themeObserver = new MutationObserver(() => {
      palettes.clear();
      refreshStillFrame();
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    if (typeof ResizeObserver !== "undefined") resizeObserver = new ResizeObserver(refreshStillFrame);
  }
  if (![...targets.values()].some((target) => target.list === list)) resizeObserver?.observe(list);
  targets.set(canvas, { context, list, seed: Math.random() * 100 });
  requestFrame();
  return () => {
    targets.delete(canvas);
    if (![...targets.values()].some((target) => target.list === list)) {
      palettes.delete(list);
      resizeObserver?.unobserve(list);
    }
    if (targets.size) return;
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    motion?.removeEventListener?.("change", requestFrame);
    window.removeEventListener("scroll", refreshStillFrame, true);
    window.removeEventListener("resize", refreshStillFrame);
    themeObserver?.disconnect();
    resizeObserver?.disconnect();
    resizeObserver = undefined;
  };
}
