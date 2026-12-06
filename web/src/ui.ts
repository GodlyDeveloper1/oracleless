// Visual components: dot-matrix skyline, ring gauge, word reveal, scroll reveal, countdown.
const YELLOW = "#ffd400";
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Draw an account's bytes as a dot-matrix skyline. Each byte is one column of
 * dots whose height follows the byte's value; the watched field is yellow.
 */
export function skyline(canvas: HTMLCanvasElement, data: Uint8Array, field: { offset: number; width: number } | null, opts: { max?: number; rows?: number; delay?: number } = {}) {
  if (!canvas || !canvas.isConnected) return () => {};
  const n = Math.max(1, Math.min(data.length, opts.max ?? 165));
  const rows = opts.rows ?? 22;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);
  const cw = W / n, rh = H / rows;
  const r = Math.max(1, Math.min(cw, rh) * 0.32);
  const heights = Array.from({ length: n }, (_, i) => (data[i] === 0 ? 0 : Math.max(1, Math.round((data[i] / 255) * rows))));
  const inField = (i: number) => !!field && i >= field.offset && i < field.offset + field.width;
  const start = performance.now() + (opts.delay ?? 0);
  const dur = reduce() ? 1 : 1500;
  let raf = 0;
  const frame = (t: number) => {
    ctx.clearRect(0, 0, W, H);
    const k = Math.max(0, Math.min(1, (t - start) / dur));
    for (let i = 0; i < n; i++) {
      const local = Math.max(0, Math.min(1, k * 1.6 - (i / n) * 0.6));
      const e = 1 - Math.pow(1 - local, 3);
      const h = Math.round(heights[i] * e);
      const x = i * cw + cw / 2;
      for (let j = 0; j < rows; j++) {
        const y = H - j * rh - rh / 2;
        const lit = j < h;
        if (inField(i)) ctx.fillStyle = lit ? YELLOW : "rgba(255,212,0,0.16)";
        else ctx.fillStyle = lit ? "rgba(255,255,255,0.78)" : "rgba(255,255,255,0.07)";
        ctx.beginPath(); ctx.arc(x, y, lit ? r : r * 0.7, 0, Math.PI * 2); ctx.fill();
      }
    }
    if (k < 1) raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
  return () => cancelAnimationFrame(raf);
}

/** Ring gauge: blue arc for YES, red remainder for NO. */
export function ring(p: number, label = "YES") {
  const R = 84, C = 2 * Math.PI * R;
  const pct = Math.round(p * 100);
  return `<svg class="ring" viewBox="0 0 200 200" role="img" aria-label="YES ${pct}%, NO ${100 - pct}%">
    <circle class="bg" cx="100" cy="100" r="${R}"/>
    <circle class="fg" cx="100" cy="100" r="${R}" stroke-dasharray="${C}" stroke-dashoffset="${C}" data-target="${C * (1 - p)}" transform="rotate(-90 100 100)"/>
    <text x="100" y="104" text-anchor="middle" font-size="46" font-weight="200" letter-spacing="-2">${pct}%</text>
    <text x="100" y="130" text-anchor="middle" font-size="12" font-weight="700" opacity=".7">${label}</text>
  </svg>`;
}
export function animateRings(root: ParentNode = document) {
  requestAnimationFrame(() => requestAnimationFrame(() =>
    root.querySelectorAll<SVGCircleElement>(".ring .fg").forEach(c => c.setAttribute("stroke-dashoffset", c.dataset.target!))));
}

/** Split a headline into words that rise in one orchestrated sequence. */
export function words(text: string, base = 0) {
  return text.split(" ").map((w, i) => `<span class="w"><span style="animation-delay:${base + i * 70}ms">${w}</span></span>`).join(" ");
}

/** Fade elements in as they scroll into view. */
export function reveals(root: ParentNode = document) {
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add("on"); io.unobserve(e.target); } }), { threshold: 0.15 });
  root.querySelectorAll(".reveal").forEach(el => io.observe(el));
}

export function countUp(el: HTMLElement, to: number, digits: number, suffix = "") {
  const start = performance.now(); const dur = reduce() ? 1 : 1500;
  const tick = (t: number) => {
    const k = Math.min(1, (t - start) / dur); const e = 1 - Math.pow(1 - k, 4);
    el.textContent = (to * e).toLocaleString("en-US", { maximumFractionDigits: digits }) + suffix;
    if (k < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/** Live countdown into an element; returns a stop function. */
export function countdown(el: HTMLElement, endTs: number) {
  const draw = () => {
    let s = Math.max(0, endTs - Math.floor(Date.now() / 1000));
    const d = Math.floor(s / 86400); s %= 86400;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const p = (v: number) => String(v).padStart(2, "0");
    el.innerHTML = d ? `${d}<small>d</small> ${p(h)}<small>h</small> ${p(m)}<small>m</small>` : `${p(h)}:${p(m)}:${p(sec)}`;
  };
  draw();
  const t = setInterval(draw, 1000);
  return () => clearInterval(t);
}

export const LOGO = `<svg width="30" height="22" viewBox="0 0 30 22" aria-hidden="true">${[0, 1, 2, 3, 4].map(c => [0, 1, 2, 3].map(r => {
  const h = [2, 4, 3, 4, 1][c]; const lit = r < h; const y = 19 - r * 5.5;
  return `<circle cx="${3 + c * 6}" cy="${y}" r="2.2" fill="${lit ? (c === 3 ? YELLOW : "#fff") : "rgba(255,255,255,.18)"}"/>`;
}).join("")).join("")}</svg>`;
