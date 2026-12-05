/**
 * The preview compositor's shaders (docs/05 §8.4, Appendix A). WebGL2 / GLSL ES 3.00, compiled once.
 *
 * Every transition is the numpy reference engine/tests/xfade_ref.py (= FFmpeg's vf_xfade.c and
 * vf_avgblur.c on 8-bit 4:4:4) written again: the maths runs in **8-bit BT.709 limited YUV** (RGB →
 * YUV rounded, the formula in float32, truncated like C's float → uint8, back to RGB), as xfade does
 * on yuv444p. Whatever can be computed once per frame on the CPU with exact float32 bits is: the
 * progress p, wipe / slide offsets, smoothstep weights, the pixelize / zoom sample indices (a small
 * R32F lookup texture), the blur sizes and whip radii (gl.ts transUniforms). The GPU keeps only the
 * per-pixel work: fetches, mixes, hypot / atan2, the box sums.
 *
 * Orientation rule: texel row 0 = picture top everywhere (uploads and every FBO pass address pixels
 * top-down); only the present pass to the canvas flips y.
 *
 * Integer wrap never uses GLSL `%` with a negative operand (undefined): slide offsets stay in
 * [−N, 2N), so one add or subtract wraps them.
 */

/** Transition ops of the uber-shader (`u_op`). */
export const OP = {
  COPY: 0,
  FADE: 1,
  DIP: 2,
  WIPE: 3,
  SHIFT: 4,
  SMOOTH: 5,
  CIRCLE: 6,
  RADIAL: 7,
  PIXEL: 8,
  ZOOM: 9,
  FLASH: 10,
  HBLUR: 11,
  WHIP: 12,
} as const;

/** Box sums use row prefix sums of this radix: ⌈log_R W⌉ passes (R = 4: 6 passes at 1920 px). */
export const PREFIX_RADIX = 4;

/** BT.709 (Kr 0.2126, Kb 0.0722), as xfade_ref.py's rgb_to_yuv709 / yuv709_to_rgb. */
const KR = 0.2126;
const KB = 0.0722;
const KG = 1 - KR - KB;
const f = (x: number) => {
  const s = x.toPrecision(17);
  return /[.e]/.test(s) ? s : `${s}.0`;
};

const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

const float KR = ${f(KR)};
const float KB = ${f(KB)};
const float KG = ${f(KG)};

/** RGB (unorm texel) → BT.709 limited YUV, whole levels, rounded and clipped (xfade_ref rgb_to_yuv709). */
vec3 yuvOf(vec4 c) {
  vec3 rgb = floor(c.rgb * 255.0 + 0.5) / 255.0;
  float y = KR * rgb.r + KG * rgb.g + KB * rgb.b;
  float u = (rgb.b - y) / ${f(2 * (1 - KB))};
  float v = (rgb.r - y) / ${f(2 * (1 - KR))};
  return clamp(floor(vec3(16.0 + 219.0 * y, 128.0 + 224.0 * u, 128.0 + 224.0 * v) + 0.5), 0.0, 255.0);
}

/** BT.709 limited YUV levels → RGB unorm, rounded and clipped (xfade_ref yuv709_to_rgb). */
vec4 rgbOf(vec3 yuv) {
  float y = (yuv.x - 16.0) / 219.0;
  float u = (yuv.y - 128.0) / 224.0;
  float v = (yuv.z - 128.0) / 224.0;
  float r = y + ${f(2 * (1 - KR))} * v;
  float b = y + ${f(2 * (1 - KB))} * u;
  float g = (y - KR * r - KB * b) / KG;
  return vec4(clamp(floor(vec3(r, g, b) * 255.0 + 0.5), 0.0, 255.0) / 255.0, 1.0);
}

/** vf_xfade.c smoothstep (GLSL's formula, written out so no driver shortcut changes it). */
float ss(float e0, float e1, float x) {
  float t = clamp((x - e0) / (e1 - e0), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

/** Wraps an index known to lie in [−n, 2n) into [0, n). */
int wrapi(int v, int n) {
  return v < 0 ? v + n : (v >= n ? v - n : v);
}
`;

/** One full-screen triangle, no attributes. */
export const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/**
 * Pass 1: each layer sampled from its source texture through the plan's crop into a canvas-sized
 * RGBA8 target (the twin of the export's "crop + scale to out"). Mode 0 = black (Y 16 after the
 * conversion: limited black), 1 = bilinear through the crop, 2 = exact texels (a crop the same size
 * as the output: the parity harness and posters drawn 1:1).
 */
export const LAYER_FS = `${COMMON}
uniform sampler2D u_texA;
uniform sampler2D u_texB;
uniform int u_modeA;
uniform int u_modeB;
uniform vec4 u_uvA;
uniform vec4 u_uvB;
uniform ivec2 u_offA;
uniform ivec2 u_offB;
uniform vec2 u_size;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;

vec4 layerA(ivec2 px) {
  if (u_modeA == 0) return vec4(0.0, 0.0, 0.0, 1.0);
  if (u_modeA == 2) return vec4(texelFetch(u_texA, u_offA + px, 0).rgb, 1.0);
  return vec4(texture(u_texA, u_uvA.xy + (vec2(px) + 0.5) / u_size * u_uvA.zw).rgb, 1.0);
}
vec4 layerB(ivec2 px) {
  if (u_modeB == 0) return vec4(0.0, 0.0, 0.0, 1.0);
  if (u_modeB == 2) return vec4(texelFetch(u_texB, u_offB + px, 0).rgb, 1.0);
  return vec4(texture(u_texB, u_uvB.xy + (vec2(px) + 0.5) / u_size * u_uvB.zw).rgb, 1.0);
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  o0 = layerA(px);
  o1 = layerB(px);
}
`;

/** Shared by the transition and prefix passes: layer fetches in YUV and the slide / cover geometry. */
const FETCH = `
uniform sampler2D u_A;
uniform sampler2D u_B;
uniform ivec2 u_dim;
uniform int u_axis;
uniform int u_z;
uniform int u_flip;

vec3 A(ivec2 q) { return yuvOf(texelFetch(u_A, q, 0)); }
vec3 B(ivec2 q) { return yuvOf(texelFetch(u_B, q, 0)); }

/** slide* (cover = 0: both move) and cover* (cover = 1: B moves over a still A) at pixel px. */
vec3 shiftAt(ivec2 px, int cover) {
  int n = u_axis == 0 ? u_dim.x : u_dim.y;
  int c = u_axis == 0 ? px.x : px.y;
  int zx = c + u_z;
  int zz = wrapi(zx, n);
  ivec2 q = u_axis == 0 ? ivec2(zz, px.y) : ivec2(px.x, zz);
  if (zx >= 0 && zx < n) return B(q);
  return cover == 1 ? A(px) : A(q);
}
`;

/**
 * Pass 2: the uber-shader (u_op). Output = the transition frame as RGB of truncated YUV levels.
 * HBLUR and WHIP read the row prefix sums of pass 3 (u_SA / u_SB: RGBA32F, whole numbers).
 */
export const TRANS_FS = `${COMMON}
${FETCH}
uniform sampler2D u_lut;
uniform sampler2D u_SA;
uniform sampler2D u_SB;
uniform int u_op;
uniform float u_p;
uniform float u_w;
uniform float u_s1;
uniform float u_s2;
uniform vec3 u_bgA;
uniform vec3 u_bgB;
uniform int u_grays;
uniform vec3 u_flash;
uniform int u_phase;
uniform float u_cz;
uniform float u_cq;
uniform float u_roff;
uniform int u_size;
uniform int u_rx;
uniform int u_ry;
uniform int u_swap;
out vec4 o;

/** Inclusive row prefix sum at (x, y); 0 left of the row. */
vec3 SA(int x, int y) { return x < 0 ? vec3(0.0) : texelFetch(u_SA, ivec2(x, y), 0).rgb; }
vec3 SB(int x, int y) { return x < 0 ? vec3(0.0) : texelFetch(u_SB, ivec2(x, y), 0).rgb; }

/** avgblur's clamp-to-edge box sum of one row, columns [x − rx, x + rx]. */
vec3 rowBox(int x, int y) {
  int W = u_dim.x;
  int lo = x - u_rx;
  int hi = x + u_rx;
  int a = max(lo, 0);
  int b = min(hi, W - 1);
  vec3 s = SA(b, y) - SA(a - 1, y);
  if (lo < 0) s += float(-lo) * SA(0, y);
  if (hi > W - 1) s += float(hi - (W - 1)) * (SA(W - 1, y) - SA(W - 2, y));
  return s;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  int W = u_dim.x;
  int H = u_dim.y;
  float p = u_p;
  vec3 r;
  if (u_op == ${OP.FADE}) {
    vec3 a = A(px);
    vec3 b = B(px);
    r = a * p + b * (1.0 - p);
  } else if (u_op == ${OP.DIP}) {
    vec3 a = A(px);
    vec3 b = B(px);
    vec3 bgA = u_grays == 1 ? vec3(a.x, 128.0, 128.0) : u_bgA;
    vec3 bgB = u_grays == 1 ? vec3(b.x, 128.0, 128.0) : u_bgB;
    vec3 m1 = a * u_s1 + bgA * (1.0 - u_s1);
    vec3 m2 = bgB * u_s2 + b * (1.0 - u_s2);
    r = m1 * p + m2 * (1.0 - p);
  } else if (u_op == ${OP.WIPE}) {
    int c = u_axis == 0 ? px.x : px.y;
    bool past = c > u_z;
    r = (past != (u_flip == 1)) ? B(px) : A(px);
  } else if (u_op == ${OP.SHIFT}) {
    r = shiftAt(px, u_flip);
  } else if (u_op == ${OP.SMOOTH}) {
    float s = (1.0 + float(px.x) / float(W)) - p * 2.0;
    float m = ss(0.0, 1.0, s);
    r = B(px) * m + A(px) * (1.0 - m);
  } else if (u_op == ${OP.CIRCLE}) {
    int dx = px.x - W / 2;
    int dy = px.y - H / 2;
    float d = sqrt(float(dx * dx + dy * dy));
    float m = ss(0.0, 1.0, d / u_cz + u_cq);
    vec3 a = A(px);
    vec3 b = B(px);
    r = u_flip == 0 ? a * m + b * (1.0 - m) : b * m + a * (1.0 - m);
  } else if (u_op == ${OP.RADIAL}) {
    int dx = px.x - W / 2;
    int dy = px.y - H / 2;
    float ang = (dx == 0 && dy == 0) ? 0.0 : atan(float(dx), float(dy));
    float m = ss(0.0, 1.0, ang - u_roff);
    r = B(px) * m + A(px) * (1.0 - m);
  } else if (u_op == ${OP.PIXEL}) {
    ivec2 q = ivec2(int(texelFetch(u_lut, ivec2(px.x, 0), 0).r), int(texelFetch(u_lut, ivec2(px.y, 1), 0).r));
    r = A(q) * p + B(q) * (1.0 - p);
  } else if (u_op == ${OP.ZOOM}) {
    ivec2 q = ivec2(int(texelFetch(u_lut, ivec2(px.x, 0), 0).r), int(texelFetch(u_lut, ivec2(px.y, 1), 0).r));
    vec3 zv = u_swap == 1 ? B(q) : A(q);
    vec3 b = u_swap == 1 ? A(px) : B(px);
    r = zv * u_w + b * (1.0 - u_w);
  } else if (u_op == ${OP.FLASH}) {
    r = u_phase == 0 ? A(px) * p + u_flash * (1.0 - p) : u_flash * p + B(px) * (1.0 - p);
  } else if (u_op == ${OP.HBLUR}) {
    int e = min(px.x + u_size, W);
    float cnt = float(e - px.x);
    vec3 ma = (SA(e - 1, px.y) - SA(px.x - 1, px.y)) / cnt;
    vec3 mb = (SB(e - 1, px.y) - SB(px.x - 1, px.y)) / cnt;
    r = ma * p + mb * (1.0 - p);
  } else if (u_op == ${OP.WHIP}) {
    // avgblur's vertical pass: rows y − ry … y + ry (ry ≤ 1), clamped; unrolled (no loop).
    vec3 s = rowBox(px.x, px.y);
    if (u_ry >= 1) {
      s += rowBox(px.x, max(px.y - 1, 0));
      s += rowBox(px.x, min(px.y + 1, H - 1));
    }
    float area = float((2 * u_rx + 1) * (2 * u_ry + 1));
    r = floor((s + 0.5) / area);
  } else {
    r = A(px);
  }
  o = rgbOf(clamp(trunc(r), 0.0, 255.0));
}
`;

/**
 * Pass 3: row prefix sums (radix ${PREFIX_RADIX} Hillis–Steele): out(x) = Σ_j in(x − j·stride), j < R.
 * Three compiled variants (no runtime branch between them: software rasterisers such as SwiftShader
 * run every branch of a shader under a lane mask, so one shader holding all three cost 5 × more):
 * - "blur": the first pass reads the layers as YUV levels (out0 = A, out1 = B);
 * - "whip": the first pass reads the slide frame as YUV levels (out0; out1 unused);
 * - "next": later passes read the last sums (u_P0, u_P1).
 * Sums of whole levels stay exact in float32 (≤ 255 × 1920 < 2²⁴).
 */
export type PrefixVariant = "blur" | "whip" | "next";

export function prefixFs(variant: PrefixVariant): string {
  const in0 = variant === "next" ? "texelFetch(u_P0, q, 0).rgb" : variant === "whip" ? "shiftAt(q, 0)" : "A(q)";
  const in1 = variant === "next" ? "texelFetch(u_P1, q, 0).rgb" : variant === "whip" ? "vec3(0.0)" : "B(q)";
  return `${COMMON}
${FETCH}
uniform sampler2D u_P0;
uniform sampler2D u_P1;
uniform int u_stride;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec3 s0 = vec3(0.0);
  vec3 s1 = vec3(0.0);
  for (int j = 0; j < ${PREFIX_RADIX}; j++) {
    int x = px.x - j * u_stride;
    if (x < 0) break;
    ivec2 q = ivec2(x, px.y);
    s0 += ${in0};
    s1 += ${in1};
  }
  o0 = vec4(s0, 1.0);
  o1 = vec4(s1, 1.0);
}
`;
}

/** The last pass: the result to the canvas, rows flipped (canvas row 0 is the bottom). */
export const PRESENT_FS = `${COMMON}
uniform sampler2D u_src;
uniform ivec2 u_dim;
out vec4 o;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  o = vec4(texelFetch(u_src, ivec2(px.x, u_dim.y - 1 - px.y), 0).rgb, 1.0);
}
`;

// ------------------------------------------------------------------------------------------- T4

/**
 * T4 layer pass (docs/05 §9.1 "Preview"): one picture layer drawn with blending over what the target
 * holds (black first), crop → colour → transform → composite:
 * - crop: the layer's source rect on its texture (`u_uv`; bilinear, clamped half a texel inside the
 *   rect, so nothing outside the crop bleeds in), or exact texels (mode 2: a 1:1 parity frame);
 * - colour on whole 8-bit levels, as the export's gbrp chain: lutrgb table (row 0 of `u_curves`), the
 *   colorchannelmixer terms (rows 1 … 9, lrint'ed, summed and clipped), then lut3d trilinear on an
 *   RGBA32F 3D texture by hand (8 texelFetch, float32 as vf_lut3d.c, truncated) blended at strength
 *   (truncated, top = the look);
 * - transform: the box `u_rect` (target px, top-left + size of the unrotated box), turned clockwise
 *   by the angle about its centre (`u_rot` = cos, sin); rounded corners `u_radius` px;
 * - composite: alpha = trunc(255 × opacity) / 255 × corner coverage (GL blending SRC_ALPHA).
 */
export const LAYER2_FS = `${COMMON}
precision highp sampler3D;
uniform sampler2D u_tex;
uniform int u_mode;
uniform vec4 u_uv;
uniform vec4 u_uvClamp;
uniform ivec2 u_off;
uniform vec4 u_rect;
uniform vec2 u_rot;
uniform float u_alpha;
uniform float u_radius;
uniform int u_color;
uniform sampler2D u_curves;
uniform sampler3D u_lut;
uniform int u_lutSize;
uniform float u_strength;
out vec4 o;

float tab(int row, float v) { return texelFetch(u_curves, ivec2(int(v), row), 0).r; }
vec3 L3(int r, int g, int b) { return texelFetch(u_lut, ivec3(r, g, b), 0).rgb; }

vec3 colorOf(vec3 c) {
  c = vec3(tab(0, c.r), tab(0, c.g), tab(0, c.b));
  c = clamp(vec3(tab(1, c.r) + tab(2, c.g) + tab(3, c.b),
                 tab(4, c.r) + tab(5, c.g) + tab(6, c.b),
                 tab(7, c.r) + tab(8, c.g) + tab(9, c.b)), 0.0, 255.0);
  if (u_color == 2) {
    float mx = float(u_lutSize - 1);
    vec3 s = clamp((c * (1.0 / 255.0)) * mx, 0.0, mx);
    ivec3 p = ivec3(s);
    ivec3 n = min(p + 1, ivec3(u_lutSize - 1));
    vec3 d = s - vec3(p);
    vec3 c00 = mix(L3(p.x, p.y, p.z), L3(n.x, p.y, p.z), d.x);
    vec3 c10 = mix(L3(p.x, n.y, p.z), L3(n.x, n.y, p.z), d.x);
    vec3 c01 = mix(L3(p.x, p.y, n.z), L3(n.x, p.y, n.z), d.x);
    vec3 c11 = mix(L3(p.x, n.y, n.z), L3(n.x, n.y, n.z), d.x);
    vec3 v = mix(mix(c00, c10, d.y), mix(c01, c11, d.y), d.z);
    v = clamp(trunc(v * 255.0), 0.0, 255.0);
    c = trunc(v * u_strength + c * (1.0 - u_strength));
  }
  return c;
}

void main() {
  vec2 pc = gl_FragCoord.xy;
  vec2 hs = u_rect.zw * 0.5;
  vec2 d = pc - (u_rect.xy + hs);
  vec2 l = vec2(u_rot.x * d.x + u_rot.y * d.y, -u_rot.y * d.x + u_rot.x * d.y) + hs;
  float cov = 1.0;
  if (u_rot.y != 0.0) {
    // A turned box: its edges cover partly (ffmpeg rotate blends the fill colour in bilinearly).
    float e = min(min(l.x, l.y), min(u_rect.z - l.x, u_rect.w - l.y));
    cov = clamp(e + 0.5, 0.0, 1.0);
    if (cov <= 0.0) discard;
    l = clamp(l, vec2(0.0), u_rect.zw - 0.001);
  } else if (l.x < 0.0 || l.y < 0.0 || l.x >= u_rect.z || l.y >= u_rect.w) discard;
  if (u_radius > 0.0) {
    vec2 q = abs(l - hs) - (hs - u_radius);
    float sd = length(max(q, 0.0)) - u_radius;
    cov = min(cov, clamp(0.5 - sd, 0.0, 1.0));
    if (cov <= 0.0) discard;
  }
  vec3 rgb;
  if (u_mode == 2) rgb = texelFetch(u_tex, u_off + ivec2(l), 0).rgb;
  else rgb = texture(u_tex, clamp(u_uv.xy + l / u_rect.zw * u_uv.zw, u_uvClamp.xy, u_uvClamp.zw)).rgb;
  vec3 c = floor(rgb * 255.0 + 0.5);
  if (u_color > 0) c = colorOf(c);
  o = vec4(c / 255.0, u_alpha * cov);
}
`;

/** T4 effect ops of FX_FS (`u_op`). */
export const FXOP = { SHAKE: 1, RGB: 2 } as const;

/**
 * T4 single-pass effects on the composited picture (docs/05 §9.1):
 * - SHAKE: the picture scaled to sw × sh (bilinear) and cropped W × H at (x, y): the export's fixed
 *   `scale` + `crop` x / y by sendcmd;
 * - RGB: rgbashift rh = +d, bh = −d, edge smear (red right, blue left; on gbrp, exact).
 */
export const FX_FS = `${COMMON}
uniform sampler2D u_src;
uniform int u_op;
uniform ivec2 u_dim;
uniform vec2 u_big;
uniform vec2 u_off;
uniform int u_d;
out vec4 o;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  if (u_op == ${FXOP.SHAKE}) {
    o = vec4(texture(u_src, (vec2(px) + 0.5 + u_off) / u_big).rgb, 1.0);
  } else {
    int W = u_dim.x;
    float r = texelFetch(u_src, ivec2(clamp(px.x - u_d, 0, W - 1), px.y), 0).r;
    float g = texelFetch(u_src, px, 0).g;
    float b = texelFetch(u_src, ivec2(clamp(px.x + u_d, 0, W - 1), px.y), 0).b;
    o = vec4(r, g, b, 1.0);
  }
}
`;

/**
 * T4 blur and glow (avgblur, one integer 2-D box, clamp to edge, floor; xfade_ref.avgblur) in two
 * exact passes: H sums rows [x − rx, x + rx] into RGBA32F (whole levels), V sums those over
 * [y − ry, y + ry] and floors by the area. Input `u_in`: 0 = RGB (to YUV levels), 1 = YUV levels
 * stored as level / 255, 2 = glow highlights: Y' = (int)clip((Y − 255t) / (1 − t), 0, 255) (lutyuv),
 * chroma 0. Output `u_out`: 0 = YUV levels / 255 (the next pass), 1 = RGB, 2 = glow: Y + (min(255,
 * Y + G) − Y) × amount truncated (blend addition, luma only) over `u_orig`.
 */
export const BLURH_FS = `${COMMON}
uniform sampler2D u_src;
uniform int u_in;
uniform int u_r;
uniform float u_t;
uniform ivec2 u_dim;
out vec4 o;
vec3 lv(ivec2 q) {
  vec4 c = texelFetch(u_src, q, 0);
  if (u_in == 1) return floor(c.rgb * 255.0 + 0.5);
  vec3 y = yuvOf(c);
  if (u_in == 2) return vec3(trunc(clamp((y.x - 255.0 * u_t) / (1.0 - u_t), 0.0, 255.0)), 0.0, 0.0);
  return y;
}
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec3 s = vec3(0.0);
  for (int i = -u_r; i <= u_r; i++) s += lv(ivec2(clamp(px.x + i, 0, u_dim.x - 1), px.y));
  o = vec4(s, 1.0);
}
`;

export const BLURV_FS = `${COMMON}
uniform sampler2D u_sums;
uniform sampler2D u_orig;
uniform int u_out;
uniform int u_r;
uniform int u_rx;
uniform float u_amount;
uniform ivec2 u_dim;
out vec4 o;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec3 s = vec3(0.0);
  for (int i = -u_r; i <= u_r; i++) s += texelFetch(u_sums, ivec2(px.x, clamp(px.y + i, 0, u_dim.y - 1)), 0).rgb;
  float area = float((2 * u_rx + 1) * (2 * u_r + 1));
  vec3 m = floor((s + 0.5) / area);
  if (u_out == 0) o = vec4(m / 255.0, 1.0);
  else if (u_out == 1) o = rgbOf(m);
  else {
    vec3 y = yuvOf(texelFetch(u_orig, px, 0));
    y.x = trunc(y.x + (min(255.0, y.x + m.x) - y.x) * u_amount);
    o = rgbOf(y);
  }
}
`;
