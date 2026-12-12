'use strict';

/**
 * Minimal canvas charts — zero dependencies.
 * drawChart(canvas, { series: [{ data, color, label, dashed }], yMax, yFormat, height })
 * - devicePixelRatio-aware, redraws on resize via ResizeObserver (owned per canvas).
 * - data: array of numbers (null = gap).
 */

const ChartRegistry = new Map(); // canvas -> last spec

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function drawChart(canvas, spec) {
  ChartRegistry.set(canvas, spec);
  renderChart(canvas);
  if (!canvas.__chartObs) {
    const obs = new ResizeObserver(() => renderChart(canvas));
    obs.observe(canvas.parentElement || canvas);
    canvas.__chartObs = obs;
  }
}

function renderChart(canvas) {
  const spec = ChartRegistry.get(canvas);
  if (!spec) return;
  const parent = canvas.parentElement;
  const cssW = Math.max(parent ? parent.clientWidth : canvas.clientWidth, 80);
  const cssH = spec.height || 140;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const padL = 44, padR = 10, padT = 10, padB = 18;
  const w = cssW - padL - padR;
  const h = cssH - padT - padB;
  const gridColor = cssVar('--border', '#30363d') + '88';
  const textColor = cssVar('--text-muted', '#8b949e');
  const font = '11px ui-monospace, Consolas, monospace';

  // y scale
  let yMax = spec.yMax;
  if (yMax == null) {
    let m = 0;
    for (const s of spec.series || []) for (const v of s.data || []) if (v != null && v > m) m = v;
    yMax = m > 0 ? m * 1.15 : 1;
  }
  const n = Math.max(...(spec.series || []).map((s) => (s.data || []).length), 2);
  const xAt = (i) => padL + (n <= 1 ? 0 : (i / (n - 1)) * w);
  const yAt = (v) => padT + h - (Math.min(v, yMax) / yMax) * h;

  // grid + y labels
  ctx.font = font;
  ctx.strokeStyle = gridColor;
  ctx.fillStyle = textColor;
  ctx.lineWidth = 1;
  const rows = 3;
  for (let r = 0; r <= rows; r++) {
    const v = (yMax / rows) * r;
    const y = yAt(v);
    ctx.beginPath();
    ctx.moveTo(padL, y + 0.5);
    ctx.lineTo(padL + w, y + 0.5);
    ctx.stroke();
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(spec.yFormat ? spec.yFormat(v) : Math.round(v), padL - 6, y);
  }

  // series
  for (const s of spec.series || []) {
    const data = s.data || [];
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width || 1.5;
    ctx.setLineDash(s.dashed ? [4, 3] : []);
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v == null) { started = false; continue; }
      const x = xAt(i), y = yAt(v);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    // area fill (subtle) for the first series when requested
    if (s.fill && data.length) {
      ctx.globalAlpha = 0.08;
      ctx.fillStyle = s.color;
      ctx.beginPath();
      started = false;
      let firstX = 0;
      for (let i = 0; i < data.length; i++) {
        const v = data[i];
        if (v == null) continue;
        const x = xAt(i), y = yAt(v);
        if (!started) { ctx.moveTo(x, padT + h); ctx.lineTo(x, y); firstX = x; started = true; }
        else ctx.lineTo(x, y);
      }
      if (started) {
        const lastX = xAt(data.length - 1);
        ctx.lineTo(lastX, padT + h);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
  }

  // legend
  if (spec.series && spec.series.length > 1) {
    ctx.font = font;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    let lx = padL + 4;
    for (const s of spec.series) {
      if (!s.label) continue;
      ctx.fillStyle = s.color;
      ctx.fillRect(lx, padT + 2, 8, 2);
      ctx.fillStyle = textColor;
      ctx.fillText(s.label, lx + 12, padT - 3);
      lx += 24 + ctx.measureText(s.label).width;
    }
  }
}

// Tiny inline sparkline (for table rows / compact cards)
function drawSpark(canvas, data, color, height = 28) {
  drawChart(canvas, {
    height,
    series: [{ data, color, fill: true }],
    yFormat: () => '',
  });
}