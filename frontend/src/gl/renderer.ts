// Minimal WebGL2 renderer: instanced rects (bands, shares, strips) and points (raw rows).
//
// Coordinates: CSS pixels, origin top-left. X is time in ms *relative to a
// per-buffer origin*; the CPU passes u_xo = bufferOrigin − viewStart in float64
// precision, so float32 on the GPU never sees absolute epoch values.
//
// Rect y "spaces" (per instance):
//   0  data values [y0, y1], mapped through the track's y range (optional signed log)
//   1  normalised track units [0, 1]
//   2  pixels up from the track bottom
//   3  data value y0 as centre line, y1 = thickness in px
//   4  normalised value y0 as centre line, y1 = thickness in px

const RECT_VS = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_rect;
layout(location=2) in vec4 a_color;
layout(location=3) in float a_space;
uniform float u_xo;
uniform float u_msPerPx;
uniform vec4 u_track;   // x, y, w, h (css px)
uniform vec2 u_yr;
uniform float u_log;
uniform vec2 u_canvas;
uniform float u_alpha;
out vec4 v_color;
float slog(float v) { return sign(v) * log(1.0 + abs(v)); }
float ymap(float v) { float t = u_log > 0.5 ? slog(v) : v; return (t - u_yr.x) / (u_yr.y - u_yr.x); }
void main() {
  float x0 = (u_xo + a_rect.x) / u_msPerPx;
  float x1 = (u_xo + a_rect.y) / u_msPerPx;
  if (x1 - x0 < 1.0) x1 = x0 + 1.0;
  float px = u_track.x + clamp(mix(x0, x1, a_corner.x), -10.0, u_track.z + 10.0);
  float top = u_track.y;
  float h = u_track.w;
  float py;
  if (a_space < 0.5) {
    float t = mix(clamp(ymap(a_rect.z), -0.05, 1.05), clamp(ymap(a_rect.w), -0.05, 1.05), a_corner.y);
    py = top + h * (1.0 - t);
  } else if (a_space < 1.5) {
    py = top + h * (1.0 - mix(a_rect.z, a_rect.w, a_corner.y));
  } else if (a_space < 2.5) {
    py = top + h - mix(a_rect.z, a_rect.w, a_corner.y);
  } else if (a_space < 3.5) {
    float t = clamp(ymap(a_rect.z), -0.05, 1.05);
    py = top + h * (1.0 - t) + (a_corner.y - 0.5) * a_rect.w;
  } else {
    py = top + h * (1.0 - a_rect.z) + (a_corner.y - 0.5) * a_rect.w;
  }
  gl_Position = vec4(px / u_canvas.x * 2.0 - 1.0, 1.0 - py / u_canvas.y * 2.0, 0.0, 1.0);
  v_color = vec4(a_color.rgb, a_color.a * u_alpha);
}`;

const FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o;
void main() { o = vec4(v_color.rgb * v_color.a, v_color.a); }`;

const POINT_VS = `#version 300 es
layout(location=0) in float a_x;
layout(location=1) in float a_y;
uniform float u_xo;
uniform float u_msPerPx;
uniform vec4 u_track;
uniform vec2 u_yr;
uniform float u_log;
uniform vec2 u_canvas;
uniform float u_alpha;
uniform float u_mode;     // 0 numeric, 1 categorical, 2 boolean, 3 null ticks
uniform float u_k;
uniform vec4 u_color;
uniform vec3 u_palette[10];
uniform float u_size;
out vec4 v_color;
float slog(float v) { return sign(v) * log(1.0 + abs(v)); }
void main() {
  float px = u_track.x + (u_xo + a_x) / u_msPerPx;
  float t;
  vec3 c = u_color.rgb;
  if (u_mode < 0.5) {
    float v = u_log > 0.5 ? slog(a_y) : a_y;
    t = clamp((v - u_yr.x) / (u_yr.y - u_yr.x), -0.03, 1.03);
  } else if (u_mode < 1.5) {
    t = (a_y + 0.5) / (u_k + 1.0);
    c = a_y > u_k - 0.5 ? u_palette[9] : u_palette[int(min(a_y, 8.0))];
  } else if (u_mode < 2.5) {
    t = a_y * 0.7 + 0.15;  // true near the top, false near the bottom: exactly two lanes
    c = a_y > 0.5 ? u_color.rgb : vec3(0.45, 0.47, 0.52);
  } else {
    t = 0.0;
  }
  float py = u_mode > 2.5 ? u_track.y + u_track.w - 2.0 : u_track.y + u_track.w * (1.0 - t);
  gl_Position = vec4(px / u_canvas.x * 2.0 - 1.0, 1.0 - py / u_canvas.y * 2.0, 0.0, 1.0);
  gl_PointSize = u_size;
  v_color = vec4(c, u_color.a * u_alpha);
}`;

const POINT_FS = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = dot(d, d);
  if (r > 0.25) discard;
  float a = v_color.a * smoothstep(0.25, 0.12, r);
  o = vec4(v_color.rgb * a, a);
}`;

export const RECT_STRIDE = 9; // x0 x1 y0 y1 r g b a space

export interface RectHandle {
  vao: WebGLVertexArrayObject;
  buf: WebGLBuffer;
  count: number;
}
export interface PointHandle {
  vao: WebGLVertexArrayObject;
  bufs: WebGLBuffer[];
  count: number;
}

export interface DrawParams {
  xo: number;
  msPerPx: number;
  track: [number, number, number, number];
  yr: [number, number];
  log?: boolean;
  alpha?: number;
}

export interface PointParams extends DrawParams {
  mode: 0 | 1 | 2 | 3;
  k?: number;
  color: [number, number, number, number];
  size: number;
}

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const mk = (type: number, src: string) => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader error");
    return s;
  };
  const p = gl.createProgram()!;
  gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link error");
  return p;
}

export const PALETTE: [number, number, number][] = [
  [0.38, 0.62, 0.98],
  [0.96, 0.62, 0.26],
  [0.36, 0.8, 0.55],
  [0.92, 0.36, 0.45],
  [0.7, 0.52, 0.95],
  [0.95, 0.85, 0.35],
  [0.3, 0.8, 0.85],
  [0.95, 0.55, 0.8],
  [0.6, 0.7, 0.4],
  [0.5, 0.52, 0.58], // other
];

/**
 * Category colours in the timeline: muted, so they sit at the same visual weight as the numeric bands.
 * Index 0 is the most frequent category and gets a neutral slate: the usual state recedes, changes show as colour.
 */
export const CAT_PALETTE: [number, number, number][] = [
  [0.33, 0.37, 0.44], // most frequent
  [0.8, 0.58, 0.33],
  [0.42, 0.66, 0.5],
  [0.78, 0.42, 0.46],
  [0.6, 0.51, 0.8],
  [0.78, 0.72, 0.42],
  [0.38, 0.66, 0.7],
  [0.78, 0.53, 0.68],
  [0.56, 0.62, 0.43],
  [0.27, 0.28, 0.32], // other
];

export class Gl {
  gl: WebGL2RenderingContext;
  private rect: WebGLProgram;
  private point: WebGLProgram;
  private quad: WebGLBuffer;
  private uR: Record<string, WebGLUniformLocation | null> = {};
  private uP: Record<string, WebGLUniformLocation | null> = {};
  width = 1;
  height = 1;
  dpr = 1;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext("webgl2", { antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error("WebGL2 not available");
    this.gl = gl;
    this.rect = compile(gl, RECT_VS, FS);
    this.point = compile(gl, POINT_VS, POINT_FS);
    for (const n of ["u_xo", "u_msPerPx", "u_track", "u_yr", "u_log", "u_canvas", "u_alpha"]) {
      this.uR[n] = gl.getUniformLocation(this.rect, n);
      this.uP[n] = gl.getUniformLocation(this.point, n);
    }
    for (const n of ["u_mode", "u_k", "u_color", "u_palette", "u_size"]) this.uP[n] = gl.getUniformLocation(this.point, n);
    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.point);
    gl.uniform3fv(this.uP.u_palette, new Float32Array(CAT_PALETTE.flat()));
  }

  resize(cssW: number, cssH: number) {
    const dpr = window.devicePixelRatio || 1;
    const c = this.gl.canvas as HTMLCanvasElement;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    c.style.width = `${cssW}px`;
    c.style.height = `${cssH}px`;
    this.width = cssW;
    this.height = cssH;
    this.dpr = dpr;
  }

  clear(rgba: [number, number, number, number] = [0, 0, 0, 0]) {
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clearColor(...rgba);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Clip drawing to a CSS-pixel rectangle. */
  scissor(x: number, y: number, w: number, h: number) {
    const gl = this.gl;
    const d = this.dpr;
    gl.enable(gl.SCISSOR_TEST);
    const sx = Math.max(0, Math.floor(x * d));
    const sy = Math.max(0, Math.floor((this.height - y - h) * d));
    gl.scissor(sx, sy, Math.max(0, Math.ceil(w * d)), Math.max(0, Math.ceil(h * d)));
  }

  rects(data: Float32Array): RectHandle {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const S = RECT_STRIDE * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, S, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, S, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, S, 32);
    gl.vertexAttribDivisor(3, 1);
    gl.bindVertexArray(null);
    return { vao, buf, count: data.length / RECT_STRIDE };
  }

  points(x: Float32Array, y: Float32Array): PointHandle {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const bufs = [x, y].map((arr, i) => {
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 1, gl.FLOAT, false, 0, 0);
      return b;
    });
    gl.bindVertexArray(null);
    return { vao, bufs, count: x.length };
  }

  deleteRects(h: RectHandle) {
    this.gl.deleteBuffer(h.buf);
    this.gl.deleteVertexArray(h.vao);
  }

  deletePoints(h: PointHandle) {
    h.bufs.forEach((b) => this.gl.deleteBuffer(b));
    this.gl.deleteVertexArray(h.vao);
  }

  private common(u: Record<string, WebGLUniformLocation | null>, p: DrawParams) {
    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform1f(u.u_xo, p.xo);
    gl.uniform1f(u.u_msPerPx, p.msPerPx);
    gl.uniform4f(u.u_track, ...p.track);
    const [lo, hi] = p.yr[1] - p.yr[0] === 0 ? [p.yr[0] - 1, p.yr[1] + 1] : p.yr;
    gl.uniform2f(u.u_yr, lo, hi);
    gl.uniform1f(u.u_log, p.log ? 1 : 0);
    gl.uniform2f(u.u_canvas, this.width, this.height);
    gl.uniform1f(u.u_alpha, p.alpha ?? 1);
  }

  drawRects(h: RectHandle, p: DrawParams) {
    if (!h.count) return;
    const gl = this.gl;
    gl.useProgram(this.rect);
    this.common(this.uR, p);
    gl.bindVertexArray(h.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, h.count);
    gl.bindVertexArray(null);
  }

  drawPoints(h: PointHandle, p: PointParams) {
    if (!h.count) return;
    const gl = this.gl;
    gl.useProgram(this.point);
    this.common(this.uP, p);
    gl.uniform1f(this.uP.u_mode, p.mode);
    gl.uniform1f(this.uP.u_k, p.k ?? 0);
    gl.uniform4f(this.uP.u_color, ...p.color);
    gl.uniform1f(this.uP.u_size, p.size * this.dpr);
    gl.bindVertexArray(h.vao);
    gl.drawArrays(gl.POINTS, 0, h.count);
    gl.bindVertexArray(null);
  }
}

/** Little helper to build rect instance arrays. */
export class RectBuilder {
  private a: number[] = [];
  push(x0: number, x1: number, y0: number, y1: number, c: [number, number, number], alpha: number, space: number) {
    this.a.push(x0, x1, y0, y1, c[0], c[1], c[2], alpha, space);
  }
  build(): Float32Array {
    return new Float32Array(this.a);
  }
  get length() {
    return this.a.length / RECT_STRIDE;
  }
}
