import { useEffect, useRef } from 'react'
import { cnm } from '@/utils/style'

export type Palette = 'sky' | 'mint' | 'warm'

/** Five stops: base, sky, mint, sand, cobalt accent. */
const palettes: Record<Palette, Array<string>> = {
  sky: ['#E4EAFF', '#CDE7FF', '#CFF3E4', '#F6E7C8', '#1E40C8'],
  mint: ['#E4F6EE', '#CFF3E4', '#CDE7FF', '#E4EAFF', '#1E40C8'],
  warm: ['#F6E7C8', '#E4EAFF', '#CDE7FF', '#CFF3E4', '#1E40C8'],
}

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)

const SCALE = 5
const SPEED = 0.15
const FADE = [0.1, 0.82] as const
const STILL_T = 6

const VERT = `#version 300 es
void main(){
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const FRAG = `#version 300 es
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform vec2 uFade;
uniform vec3 uC[5];
out vec4 o;
float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p){
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.02 + vec2(17.1, 9.2); a *= 0.5; }
  return v;
}
void main(){
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = vec2(uv.x * uRes.x / uRes.y, uv.y) * 2.0;
  float t = uTime * ${SPEED};
  vec2 q = vec2(fbm(p + vec2(0.0, t)), fbm(p + vec2(5.2, 1.3) - t));
  float n = fbm(p + 1.6 * q + vec2(t, -t));
  vec3 c = uC[0];
  c = mix(c, uC[1], smoothstep(0.35, 0.55, n));
  c = mix(c, uC[2], smoothstep(0.45, 0.65, q.x));
  c = mix(c, uC[3], smoothstep(0.5, 0.72, q.y) * 0.9);
  c = mix(c, uC[4], 0.28 * smoothstep(0.55, 0.78, n) * smoothstep(0.4, 0.0, uv.y));
  float k = 1.0 - smoothstep(uFade.x, uFade.y, uv.y + (n - 0.5) * 0.2);
  vec3 col = mix(vec3(1.0), c, k);
  col += (hash(gl_FragCoord.xy + fract(uTime)) - 0.5) / 255.0;
  o = vec4(col, 1.0);
}`

type Draw = {
  frame: (t: number) => void
  resize: (w: number, h: number) => void
}

function gl2(canvas: HTMLCanvasElement, colors: Array<string>): Draw | null {
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false })
  if (!gl) return null
  const sh = (type: number, src: string) => {
    const s = gl.createShader(type)
    if (!s) return null
    gl.shaderSource(s, src)
    gl.compileShader(s)
    return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null
  }
  const vs = sh(gl.VERTEX_SHADER, VERT)
  const fs = sh(gl.FRAGMENT_SHADER, FRAG)
  const prog = gl.createProgram()
  if (!vs || !fs) return null
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null
  gl.useProgram(prog)
  gl.uniform3fv(
    gl.getUniformLocation(prog, 'uC'),
    new Float32Array(colors.flatMap(rgb)),
  )
  gl.uniform2f(gl.getUniformLocation(prog, 'uFade'), FADE[0], FADE[1])
  const uRes = gl.getUniformLocation(prog, 'uRes')
  const uTime = gl.getUniformLocation(prog, 'uTime')
  return {
    resize: (w, h) => {
      canvas.width = w
      canvas.height = h
      gl.viewport(0, 0, w, h)
      gl.uniform2f(uRes, w, h)
    },
    frame: (t) => {
      gl.uniform1f(uTime, t)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    },
  }
}

/** Canvas 2D fallback: drifting radial blobs, same fade toward the top. */
function ctx2d(canvas: HTMLCanvasElement, colors: Array<string>): Draw | null {
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  let w = 1
  let h = 1
  const blobs = [
    [1, 0.15, 1, 0.6, 0.07],
    [2, 0.8, 1, 0.55, 0.05],
    [3, 0.55, 1.05, 0.55, 0.06],
    [1, 0.4, 0.8, 0.45, 0.04],
  ] as const
  return {
    resize: (nw, nh) => {
      canvas.width = w = nw
      canvas.height = h = nh
    },
    frame: (t) => {
      ctx.fillStyle = colors[0]
      ctx.fillRect(0, 0, w, h)
      blobs.forEach(([ci, x, y, r, s], i) => {
        const cx = (x + Math.sin(t * s + i) * 0.1) * w
        const cy = (y + Math.cos(t * s + i) * 0.08) * h
        const rad = r * Math.max(w, h)
        const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad)
        g.addColorStop(0, colors[ci])
        g.addColorStop(1, `${colors[ci]}00`)
        ctx.fillStyle = g
        ctx.fillRect(0, 0, w, h)
      })
      const fade = ctx.createLinearGradient(0, 0, 0, h)
      fade.addColorStop(0, '#ffffff')
      fade.addColorStop(0.2, '#ffffffcc')
      fade.addColorStop(1, '#ffffff00')
      ctx.fillStyle = fade
      ctx.fillRect(0, 0, w, h)
    },
  }
}

/**
 * Aave style airbrush: an fbm gradient drawn at 1/5 size and upscaled by CSS,
 * densest at the bottom. Pauses off screen and in hidden tabs; one still frame for reduced motion.
 */
export function Airbrush({
  palette = 'sky',
  className,
}: {
  palette?: Palette
  className?: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const colors = palettes[palette]
    const draw = gl2(canvas, colors) ?? ctx2d(canvas, colors)
    if (!draw) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)')
    let t = STILL_T
    let raf = 0
    let last = 0
    let visible = false

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick)
      if (now - last < 33) return
      t += (now - last) / 1000
      last = now
      draw.frame(t)
    }
    const sync = () => {
      const run = visible && !reduce.matches && !document.hidden
      if (run && !raf) {
        last = performance.now()
        raf = requestAnimationFrame(tick)
      } else if (!run && raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
    }
    const resize = () => {
      const r = canvas.getBoundingClientRect()
      draw.resize(
        Math.max(1, Math.ceil(r.width / SCALE)),
        Math.max(1, Math.ceil(r.height / SCALE)),
      )
      draw.frame(t)
    }

    const ro = new ResizeObserver(resize)
    ro.observe(canvas)
    const io = new IntersectionObserver(([e]) => {
      visible = e.isIntersecting
      sync()
    })
    io.observe(canvas)
    reduce.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    resize()
    return () => {
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      io.disconnect()
      reduce.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [palette])

  return (
    <canvas
      ref={ref}
      aria-hidden
      data-airbrush
      className={cnm('absolute inset-0 -z-10 size-full dark:hidden', className)}
    />
  )
}
