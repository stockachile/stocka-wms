/**
 * js/cartpaper_3d_viewer.js
 * Visor 3D interactivo (Canvas 2D con proyección 3D y ordenamiento topológico exacto)
 * para mostrar cómo embalar los productos dentro de una caja Cartpaper en WMS STOCKA.
 * Sin dependencias externas, carga instantánea y soporte light/dark mode.
 */

const SKU_COLOR_PALETTE = [
  '#2563eb', // Azul
  '#10b981', // Esmeralda
  '#8b5cf6', // Violeta
  '#f59e0b', // Ámbar
  '#ec4899', // Fucsia
  '#06b6d4', // Cian
  '#ef4444', // Rojo coral
  '#84cc16', // Lima
  '#6366f1', // Índigo
  '#f97316', // Naranja
  '#14b8a6', // Turquesa
  '#a855f7'  // Púrpura
];

function escapeHtmlSafe(str) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isDarkModeActive() {
  const html = document.documentElement;
  if (html.getAttribute('data-theme') === 'dark' || html.classList.contains('dark')) return true;
  if (document.body && (document.body.classList.contains('dark-mode') || document.body.classList.contains('dark'))) return true;
  try {
    const surface = getComputedStyle(html).getPropertyValue('--color-surface').trim();
    if (surface.startsWith('#') && surface.length >= 7) {
      const r = parseInt(surface.slice(1, 3), 16);
      const g = parseInt(surface.slice(3, 5), 16);
      const b = parseInt(surface.slice(5, 7), 16);
      return (r * 0.299 + g * 0.587 + b * 0.114) < 120;
    }
  } catch (_) {}
  return false;
}

function shadeHex(hex, factor) {
  const clean = (hex || '#2563eb').replace('#', '');
  const n = parseInt(clean, 16);
  const r = Math.max(0, Math.min(255, Math.round(((n >> 16) & 255) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(((n >> 8) & 255) * factor)));
  const b = Math.max(0, Math.min(255, Math.round((n & 255) * factor)));
  return `rgb(${r},${g},${b})`;
}

function assignPlacementColors(placements) {
  const skuMap = new Map();
  let nextIdx = 0;
  return (placements || []).map((pl, idx) => {
    const skuKey = String(pl.sku || `item-${idx}`).trim().toUpperCase();
    if (!skuMap.has(skuKey)) {
      skuMap.set(skuKey, { color: SKU_COLOR_PALETTE[nextIdx % SKU_COLOR_PALETTE.length], count: 0 });
      nextIdx++;
    }
    const entry = skuMap.get(skuKey);
    const unitOrdinal = entry.count++;
    // Ligera variación tonal cuando hay múltiples unidades del mismo SKU para distinguirlas
    const tintStep = unitOrdinal % 3 === 0 ? 1 : (unitOrdinal % 3 === 1 ? 0.9 : 1.08);
    return {
      ...pl,
      _pos: idx + 1,
      _baseColor: entry.color,
      _tint: tintStep
    };
  });
}

function getCuboidFaces(x0, y0, z0, x1, y1, z1) {
  return [
    { name: 'top',    normal: [0, 0, 1],  center: [(x0 + x1) / 2, (y0 + y1) / 2, z1], shade: 1.12, verts: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] },
    { name: 'bottom', normal: [0, 0, -1], center: [(x0 + x1) / 2, (y0 + y1) / 2, z0], shade: 0.62, verts: [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]] },
    { name: 'front',  normal: [0, -1, 0], center: [(x0 + x1) / 2, y0, (z0 + z1) / 2], shade: 0.92, verts: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]] },
    { name: 'back',   normal: [0, 1, 0],  center: [(x0 + x1) / 2, y1, (z0 + z1) / 2], shade: 0.78, verts: [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]] },
    { name: 'right',  normal: [1, 0, 0],  center: [x1, (y0 + y1) / 2, (z0 + z1) / 2], shade: 0.84, verts: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]] },
    { name: 'left',   normal: [-1, 0, 0], center: [x0, (y0 + y1) / 2, (z0 + z1) / 2], shade: 0.72, verts: [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]] }
  ];
}

function isFaceVisible(face, eyePos) {
  const vx = eyePos[0] - face.center[0];
  const vy = eyePos[1] - face.center[1];
  const vz = eyePos[2] - face.center[2];
  return (vx * face.normal[0] + vy * face.normal[1] + vz * face.normal[2]) > 0;
}

function sortCuboidsBackToFront(cuboids, basis, boxCenter) {
  const n = cuboids.length;
  const adj = Array.from({ length: n }, () => []);
  const indeg = new Array(n).fill(0);
  const E = basis.eyePos;
  const eps = 0.05;

  function addEdge(behind, front) {
    adj[behind].push(front);
    indeg[front]++;
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const A = cuboids[i];
      const B = cuboids[j];
      let ordered = false;

      if (A.x1 <= B.x0 + eps) {
        if (E[0] >= B.x0) { addEdge(i, j); ordered = true; }
        else if (E[0] <= A.x1) { addEdge(j, i); ordered = true; }
      } else if (B.x1 <= A.x0 + eps) {
        if (E[0] >= A.x0) { addEdge(j, i); ordered = true; }
        else if (E[0] <= B.x1) { addEdge(i, j); ordered = true; }
      }

      if (!ordered) {
        if (A.y1 <= B.y0 + eps) {
          if (E[1] >= B.y0) { addEdge(i, j); ordered = true; }
          else if (E[1] <= A.y1) { addEdge(j, i); ordered = true; }
        } else if (B.y1 <= A.y0 + eps) {
          if (E[1] >= A.y0) { addEdge(j, i); ordered = true; }
          else if (E[1] <= B.y1) { addEdge(i, j); ordered = true; }
        }
      }

      if (!ordered) {
        if (A.z1 <= B.z0 + eps) {
          if (E[2] >= B.z0) { addEdge(i, j); ordered = true; }
          else if (E[2] <= A.z1) { addEdge(j, i); ordered = true; }
        } else if (B.z1 <= A.z0 + eps) {
          if (E[2] >= A.z0) { addEdge(j, i); ordered = true; }
          else if (E[2] <= B.z1) { addEdge(i, j); ordered = true; }
        }
      }
    }
  }

  const depths = cuboids.map(c => {
    const cx = (c.x0 + c.x1) / 2 - boxCenter[0];
    const cy = (c.y0 + c.y1) / 2 - boxCenter[1];
    const cz = (c.z0 + c.z1) / 2 - boxCenter[2];
    return cx * basis.eyeDir[0] + cy * basis.eyeDir[1] + cz * basis.eyeDir[2];
  });

  const result = [];
  const visited = new Array(n).fill(false);

  while (result.length < n) {
    let best = -1;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && indeg[i] === 0) {
        if (best === -1 || depths[i] < depths[best]) best = i;
      }
    }
    if (best === -1) {
      for (let i = 0; i < n; i++) {
        if (!visited[i] && (best === -1 || depths[i] < depths[best])) best = i;
      }
    }
    visited[best] = true;
    result.push(cuboids[best]);
    for (const nxt of adj[best]) indeg[nxt]--;
  }

  return result;
}

function pointInPoly(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x, yi = pts[i].y;
    const xj = pts[j].x, yj = pts[j].y;
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-6) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Monta un visor 3D interactivo de cubicaje dentro de un elemento contenedor.
 * @param {HTMLElement} container
 * @param {{ box: Object, placements: Array, orderNum?: string, subtitle?: string, weightSummary?: string, onFocusItem?: Function }} initialData
 * @returns {{ update: Function, focusItem: Function, destroy: Function }}
 */
export function mountCartpaperBox3DViewer(container, initialData) {
  if (!container) return { update() {}, focusItem() {}, destroy() {} };

  const uid = `cp3d_${Math.random().toString(36).slice(2, 8)}`;

  container.innerHTML = `
    <div id="${uid}" style="border: 1px solid var(--color-border, #e2e8f0); border-radius: 10px; background: var(--color-surface, #ffffff); overflow: hidden;">
      <!-- Barra superior de controles -->
      <div style="padding: 0.5rem 0.75rem; background: var(--color-bg, #f8fafc); border-bottom: 1px solid var(--color-border, #e2e8f0); display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 0.45rem; font-size: 0.78rem; font-weight: 800; color: var(--color-text-main, #0f172a);">
          <i class="ri-3d-cube-sphere-line" style="color: var(--color-primary, #2563eb); font-size: 1rem;"></i>
          <span>Vista 3D de Embalaje</span>
          <span class="cp3d-box-tag" style="font-family: monospace; font-size: 0.72rem; font-weight: 700; padding: 0.1rem 0.45rem; border-radius: 5px; background: var(--color-surface, #fff); border: 1px solid var(--color-border, #cbd5e1); color: var(--color-text-main, #0f172a);"></span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
          <button type="button" data-preset="iso" class="cp3d-btn cp3d-preset" style="padding: 0.2rem 0.5rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-primary, #2563eb); background: var(--color-primary, #2563eb); color: #fff; cursor: pointer;">3D</button>
          <button type="button" data-preset="top" class="cp3d-btn cp3d-preset" style="padding: 0.2rem 0.5rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-border, #cbd5e1); background: var(--color-surface, #fff); color: var(--color-text-main, #0f172a); cursor: pointer;">Arriba</button>
          <button type="button" data-preset="front" class="cp3d-btn cp3d-preset" style="padding: 0.2rem 0.5rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-border, #cbd5e1); background: var(--color-surface, #fff); color: var(--color-text-main, #0f172a); cursor: pointer;">Frente</button>
          <button type="button" data-preset="side" class="cp3d-btn cp3d-preset" style="padding: 0.2rem 0.5rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-border, #cbd5e1); background: var(--color-surface, #fff); color: var(--color-text-main, #0f172a); cursor: pointer;">Lado</button>
          <button type="button" class="cp3d-btn cp3d-explode" title="Separar unidades para inspeccionar capas internas" style="padding: 0.2rem 0.52rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-border, #cbd5e1); background: var(--color-surface, #fff); color: var(--color-text-main, #0f172a); cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;">
            <i class="ri-drag-move-2-line"></i> Explotar
          </button>
          <button type="button" class="cp3d-btn cp3d-download" title="Descargar imagen PNG del esquema 3D" style="padding: 0.2rem 0.5rem; font-size: 0.71rem; font-weight: 700; border-radius: 5px; border: 1px solid var(--color-border, #cbd5e1); background: var(--color-surface, #fff); color: var(--color-text-main, #0f172a); cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;">
            <i class="ri-download-2-line"></i> PNG
          </button>
        </div>
      </div>

      <!-- Cuerpo: Canvas 3D + Panel secuencia paso a paso -->
      <div style="display: grid; grid-template-columns: minmax(280px, 1.45fr) minmax(220px, 1fr); gap: 0; align-items: stretch;">
        <!-- Viewport 3D -->
        <div style="position: relative; height: 290px; background: var(--color-surface, #fff); border-right: 1px solid var(--color-border, #e2e8f0); overflow: hidden;">
          <canvas class="cp3d-canvas" style="width: 100%; height: 100%; display: block; cursor: grab; touch-action: none; user-select: none;"></canvas>

          <!-- Tooltip flotante de ítem enfocado -->
          <div class="cp3d-hover-pill" style="display: none; pointer-events: none; position: absolute; top: 8px; left: 8px; right: 118px; padding: 0.28rem 0.55rem; border-radius: 6px; background: rgba(15, 23, 42, 0.86); color: #ffffff; font-size: 0.71rem; line-height: 1.3; backdrop-filter: blur(4px); box-shadow: 0 2px 8px rgba(0,0,0,0.18);"></div>

          <!-- Hint de rotación -->
          <div style="pointer-events: none; position: absolute; top: 8px; right: 8px; padding: 0.16rem 0.45rem; border-radius: 5px; background: var(--color-bg, rgba(248,250,252,0.88)); border: 1px solid var(--color-border, #e2e8f0); color: var(--color-text-muted, #64748b); font-size: 0.65rem; font-weight: 600;">
            <i class="ri-360-line"></i> Arrastra 360°
          </div>

          <!-- Leyenda ejes -->
          <div class="cp3d-axes-pill" style="pointer-events: none; position: absolute; bottom: 8px; left: 8px; display: inline-flex; align-items: center; gap: 0.5rem; padding: 0.16rem 0.5rem; border-radius: 5px; background: var(--color-bg, rgba(248,250,252,0.9)); border: 1px solid var(--color-border, #e2e8f0); color: var(--color-text-muted, #64748b); font-size: 0.66rem; font-family: monospace;"></div>
        </div>

        <!-- Panel derecho: Secuencia de embalaje -->
        <div style="display: flex; flex-direction: column; height: 290px; background: var(--color-bg, #f8fafc);">
          <div style="padding: 0.5rem 0.65rem; border-bottom: 1px solid var(--color-border, #e2e8f0); background: var(--color-surface, #fff); display: flex; flex-direction: column; gap: 0.35rem;">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.35rem;">
              <span style="font-size: 0.72rem; font-weight: 800; color: var(--color-text-main, #0f172a);">Secuencia de embalaje</span>
              <div style="display: inline-flex; align-items: center; gap: 0.4rem;">
                <span class="cp3d-step-label" style="font-family: monospace; font-size: 0.7rem; color: var(--color-text-muted, #64748b); font-weight: 700;"></span>
                <button type="button" class="cp3d-play" style="padding: 0.16rem 0.5rem; border-radius: 5px; border: none; background: var(--color-primary, #2563eb); color: #fff; font-size: 0.69rem; font-weight: 700; cursor: pointer;">▶ Animar</button>
              </div>
            </div>
            <input type="range" class="cp3d-slider" min="1" max="1" value="1" style="width: 100%; accent-color: var(--color-primary, #2563eb); cursor: pointer; margin: 0;" />
          </div>
          <div class="cp3d-list" style="flex: 1; overflow-y: auto; padding: 0.45rem; display: flex; flex-direction: column; gap: 0.3rem;"></div>
        </div>
      </div>
    </div>
  `;

  const root = container.querySelector(`#${uid}`);
  const canvas = root.querySelector('.cp3d-canvas');
  const ctx = canvas.getContext('2d');
  const boxTagEl = root.querySelector('.cp3d-box-tag');
  const hoverPillEl = root.querySelector('.cp3d-hover-pill');
  const axesPillEl = root.querySelector('.cp3d-axes-pill');
  const stepLabelEl = root.querySelector('.cp3d-step-label');
  const sliderEl = root.querySelector('.cp3d-slider');
  const playBtn = root.querySelector('.cp3d-play');
  const explodeBtn = root.querySelector('.cp3d-explode');
  const downloadBtn = root.querySelector('.cp3d-download');
  const listEl = root.querySelector('.cp3d-list');
  const presetBtns = Array.from(root.querySelectorAll('.cp3d-preset'));

  const PRESETS = {
    iso:   { yaw: 0.56, pitch: 0.56 },
    top:   { yaw: 0.0,  pitch: 1.48 },
    front: { yaw: 0.0,  pitch: 0.14 },
    side:  { yaw: 1.57, pitch: 0.18 }
  };

  let destroyed = false;
  let rafId = null;
  let playTimer = null;
  let hitPolygons = [];
  let cachedFitExtent = { horiz: 25, vert: 20 };

  const state = {
    box: { length: 30, width: 20, height: 15, dimsLabel: '30×20×15 cm' },
    placements: [],
    orderNum: '',
    subtitle: '',
    weightSummary: '',
    onFocusItem: initialData?.onFocusItem || null,
    yaw: PRESETS.iso.yaw,
    pitch: PRESETS.iso.pitch,
    targetYaw: PRESETS.iso.yaw,
    targetPitch: PRESETS.iso.pitch,
    visibleCount: 0,
    exploded: false,
    explodeFactor: 0,
    hoveredPos: null,
    selectedPos: null,
    dragging: false,
    pointerMoved: false,
    lastX: 0,
    lastY: 0,
    dropProgress: []
  };

  function getBoxDims() {
    const b = state.box || {};
    return {
      lx: Math.max(1, parseFloat(b.length) || 20),
      ly: Math.max(1, parseFloat(b.width) || 20),
      lz: Math.max(1, parseFloat(b.height) || 15)
    };
  }

  function getCameraBasis(yaw, pitch, boxCenter, perspDist) {
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const eyeDir = [cp * sy, -cp * cy, sp];
    const right = [cy, sy, 0];
    const up = [-sp * sy, sp * cy, cp];
    const eyePos = [
      boxCenter[0] + eyeDir[0] * perspDist,
      boxCenter[1] + eyeDir[1] * perspDist,
      boxCenter[2] + eyeDir[2] * perspDist
    ];
    return { eyeDir, right, up, eyePos };
  }

  function computeFitExtents() {
    const { lx, ly, lz } = getBoxDims();
    const boxCenter = [lx / 2, ly / 2, lz / 2];
    const diag = Math.hypot(lx, ly, lz);
    const perspDist = Math.max(120, diag * 4.6);
    const flap = Math.min(5.2, Math.max(2.2, Math.min(lx, ly) * 0.22));
    const flapLift = flap * 0.62;

    // Puntos extremos de la caja + solapas abiertas para garantizar encuadre constante sin recorte
    const samplePts = [
      [0, 0, 0], [lx, 0, 0], [lx, ly, 0], [0, ly, 0],
      [-flap, -flap, lz + flapLift], [lx + flap, -flap, lz + flapLift],
      [lx + flap, ly + flap, lz + flapLift], [-flap, ly + flap, lz + flapLift]
    ];

    let maxR = 1;
    let maxU = 1;
    const testAngles = [
      [0.56, 0.56], [1.35, 0.56], [2.35, 0.56], [0, 1.48], [0, 0.14], [1.57, 0.18]
    ];
    for (const [ty, tp] of testAngles) {
      const b = getCameraBasis(ty, tp, boxCenter, perspDist);
      for (const pt of samplePts) {
        const dx = pt[0] - boxCenter[0];
        const dy = pt[1] - boxCenter[1];
        const dz = pt[2] - boxCenter[2];
        const depth = dx * b.eyeDir[0] + dy * b.eyeDir[1] + dz * b.eyeDir[2];
        const f = perspDist / Math.max(30, perspDist - depth);
        const rx = Math.abs((dx * b.right[0] + dy * b.right[1] + dz * b.right[2]) * f);
        const ry = Math.abs((dx * b.up[0] + dy * b.up[1] + dz * b.up[2]) * f);
        if (rx > maxR) maxR = rx;
        if (ry > maxU) maxU = ry;
      }
    }
    cachedFitExtent = { horiz: maxR * 1.12, vert: maxU * 1.18 };
  }

  function updateHoverHud() {
    const pos = state.hoveredPos || state.selectedPos;
    if (typeof state.onFocusItem === 'function') {
      state.onFocusItem(pos);
    }
    if (!pos) {
      hoverPillEl.style.display = 'none';
      return;
    }
    const pl = state.placements.find(p => p._pos === pos);
    if (!pl) {
      hoverPillEl.style.display = 'none';
      return;
    }
    const wTag = pl.weightKg > 0 ? ` · ${Number(pl.weightKg).toFixed(2)} kg` : '';
    hoverPillEl.style.display = 'block';
    hoverPillEl.innerHTML = `
      <span style="display:inline-block; width:8px; height:8px; border-radius:2px; background:${pl._baseColor}; margin-right:4px; vertical-align:middle;"></span>
      <strong>#${pl._pos}</strong> ${escapeHtmlSafe(pl.name || pl.sku)}
      <span style="opacity:0.82; font-family:monospace; margin-left:4px;">${pl.lx}×${pl.ly}×${pl.lz} cm · (${pl.x},${pl.y},${pl.z})${wTag}</span>
    `;
  }

  function refreshListStyles() {
    const focusPos = state.hoveredPos || state.selectedPos;
    listEl.querySelectorAll('[data-pos]').forEach(row => {
      const pos = Number(row.getAttribute('data-pos'));
      const visible = pos <= state.visibleCount;
      const focused = focusPos === pos;
      row.style.opacity = visible ? '1' : '0.36';
      row.style.borderColor = focused ? 'var(--color-primary, #2563eb)' : 'var(--color-border, #e2e8f0)';
      row.style.background = focused ? 'rgba(37, 99, 235, 0.08)' : 'var(--color-surface, #fff)';
    });
  }

  function renderItemsList() {
    if (!state.placements.length) {
      listEl.innerHTML = `<div style="padding:1rem; text-align:center; font-size:0.74rem; color:var(--color-text-muted);">Sin unidades posicionadas</div>`;
      return;
    }
    listEl.innerHTML = state.placements.map(pl => {
      const wBadge = pl.weightKg > 0 ? ` · ${Number(pl.weightKg).toFixed(2)}kg` : '';
      return `
        <button type="button" data-pos="${pl._pos}" style="width:100%; text-align:left; padding:0.32rem 0.45rem; border-radius:6px; border:1px solid var(--color-border, #e2e8f0); background:var(--color-surface, #fff); cursor:pointer; display:flex; align-items:center; gap:0.42rem; transition: all 0.14s;">
          <span style="width:19px; height:19px; border-radius:4px; flex-shrink:0; display:inline-flex; align-items:center; justify-content:center; font-size:0.65rem; font-weight:800; color:#fff; background:${pl._baseColor}; font-family:monospace;">${pl._pos}</span>
          <div style="min-width:0; flex:1;">
            <div style="font-size:0.72rem; font-weight:700; color:var(--color-text-main, #0f172a); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtmlSafe(pl.name || pl.sku)}">
              ${escapeHtmlSafe(pl.name || pl.sku)}
            </div>
            <div style="font-size:0.66rem; font-family:monospace; color:var(--color-text-muted, #64748b); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
              ${pl.lx}×${pl.ly}×${pl.lz}cm · (${pl.x},${pl.y},${pl.z})${wBadge}
            </div>
          </div>
        </button>
      `;
    }).join('');

    listEl.querySelectorAll('[data-pos]').forEach(btn => {
      const pos = Number(btn.getAttribute('data-pos'));
      btn.addEventListener('mouseenter', () => {
        state.hoveredPos = pos;
        updateHoverHud();
        refreshListStyles();
        requestDraw();
      });
      btn.addEventListener('mouseleave', () => {
        state.hoveredPos = null;
        updateHoverHud();
        refreshListStyles();
        requestDraw();
      });
      btn.addEventListener('click', () => {
        state.selectedPos = (state.selectedPos === pos) ? null : pos;
        if (state.selectedPos && state.visibleCount < pos) {
          setVisibleCount(pos, true);
        }
        updateHoverHud();
        refreshListStyles();
        requestDraw();
      });
    });

    refreshListStyles();
  }

  function stopPlayback() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    playBtn.textContent = '▶ Animar';
  }

  function setVisibleCount(n, animateNew = false) {
    const total = state.placements.length;
    const clamped = Math.max(0, Math.min(total, n));
    const prev = state.visibleCount;
    state.visibleCount = clamped;
    sliderEl.value = String(Math.max(1, clamped));
    stepLabelEl.textContent = `${clamped} / ${total} unid.`;

    for (let i = 0; i < total; i++) {
      if (animateNew && i >= prev && i < clamped) {
        state.dropProgress[i] = 0;
      } else if (i < clamped) {
        state.dropProgress[i] = 1;
      }
    }
    refreshListStyles();
    startAnimationLoop();
  }

  function drawPoly(context, pts, fill, stroke, lineWidth = 1, dash = []) {
    context.beginPath();
    context.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) context.lineTo(pts[i].x, pts[i].y);
    context.closePath();
    if (fill) {
      context.fillStyle = fill;
      context.fill();
    }
    if (stroke) {
      context.setLineDash(dash);
      context.strokeStyle = stroke;
      context.lineWidth = lineWidth;
      context.lineJoin = 'round';
      context.stroke();
      context.setLineDash([]);
    }
  }

  function renderScene(targetCtx, width, height, opts = {}) {
    const { lx, ly, lz } = getBoxDims();
    const boxCenter = [lx / 2, ly / 2, lz / 2];
    const diag = Math.hypot(lx, ly, lz);
    const perspDist = Math.max(120, diag * 4.6);
    const dark = opts.forceLight ? false : isDarkModeActive();

    const cx = width * 0.5;
    const cy = height * (opts.headerOffset ? 0.56 : 0.54);
    const scale = Math.min(
      (width * 0.45) / Math.max(1, cachedFitExtent.horiz),
      (height * (opts.headerOffset ? 0.40 : 0.44)) / Math.max(1, cachedFitExtent.vert)
    );

    const basis = getCameraBasis(state.yaw, state.pitch, boxCenter, perspDist);
    const proj = (pt) => {
      const dx = pt[0] - boxCenter[0];
      const dy = pt[1] - boxCenter[1];
      const dz = pt[2] - boxCenter[2];
      const depth = dx * basis.eyeDir[0] + dy * basis.eyeDir[1] + dz * basis.eyeDir[2];
      const factor = perspDist / Math.max(30, perspDist - depth);
      const rx = dx * basis.right[0] + dy * basis.right[1] + dz * basis.right[2];
      const ry = dx * basis.up[0] + dy * basis.up[1] + dz * basis.up[2];
      return {
        x: cx + rx * scale * factor,
        y: cy - ry * scale * factor,
        depth
      };
    };

    // Sombra suave bajo la caja
    const shadowVerts = [
      [0, 0, -0.35], [lx, 0, -0.35], [lx, ly, -0.35], [0, ly, -0.35]
    ].map(proj);
    drawPoly(targetCtx, shadowVerts, dark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(15, 23, 42, 0.08)', null);

    // Caras de la caja (sin tapa superior porque está abierta para embalar)
    const boxFaces = getCuboidFaces(0, 0, 0, lx, ly, lz).filter(f => f.name !== 'top');
    const backWalls = [];
    const frontWalls = [];
    boxFaces.forEach(f => {
      if (isFaceVisible(f, basis.eyePos)) frontWalls.push(f);
      else backWalls.push(f);
    });

    // 1. Paredes traseras y piso interior de cartón corrugado
    const kraftBack = dark
      ? { bottom: '#7b5c3b', back: '#6b4e30', left: '#5f4429', front: '#674b2e', right: '#5a4026' }
      : { bottom: '#e4c59e', back: '#dab689', left: '#d0a97a', front: '#d7b284', right: '#cba374' };
    const kraftStroke = dark ? 'rgba(226, 188, 142, 0.44)' : 'rgba(120, 74, 30, 0.46)';

    backWalls.forEach(f => {
      drawPoly(targetCtx, f.verts.map(proj), kraftBack[f.name], kraftStroke, 1.1);
    });

    // Cuadrícula guía de 5 cm en el piso interior
    if (basis.eyePos[2] > 0) {
      const gridStep = Math.max(5, Math.round(Math.max(lx, ly) / 8 / 5) * 5);
      targetCtx.strokeStyle = dark ? 'rgba(255, 224, 186, 0.14)' : 'rgba(120, 74, 30, 0.16)';
      targetCtx.lineWidth = 0.8;
      for (let gx = gridStep; gx < lx; gx += gridStep) {
        const p1 = proj([gx, 0, 0.05]);
        const p2 = proj([gx, ly, 0.05]);
        targetCtx.beginPath(); targetCtx.moveTo(p1.x, p1.y); targetCtx.lineTo(p2.x, p2.y); targetCtx.stroke();
      }
      for (let gy = gridStep; gy < ly; gy += gridStep) {
        const p1 = proj([0, gy, 0.05]);
        const p2 = proj([lx, gy, 0.05]);
        targetCtx.beginPath(); targetCtx.moveTo(p1.x, p1.y); targetCtx.lineTo(p2.x, p2.y); targetCtx.stroke();
      }
    }

    // Solapas abiertas de la caja de cartón
    const flapDepth = Math.min(5.0, Math.max(2.2, Math.min(lx, ly) * 0.21));
    const flapLift = flapDepth * 0.62;
    const allFlaps = [
      { side: 'back',  verts: [[0, ly, lz], [lx, ly, lz], [lx, ly + flapDepth, lz + flapLift], [0, ly + flapDepth, lz + flapLift]] },
      { side: 'front', verts: [[0, 0, lz], [lx, 0, lz], [lx, -flapDepth, lz + flapLift], [0, -flapDepth, lz + flapLift]] },
      { side: 'left',  verts: [[0, 0, lz], [0, ly, lz], [-flapDepth * 0.8, ly, lz + flapLift], [-flapDepth * 0.8, 0, lz + flapLift]] },
      { side: 'right', verts: [[lx, 0, lz], [lx, ly, lz], [lx + flapDepth * 0.8, ly, lz + flapLift], [lx + flapDepth * 0.8, 0, lz + flapLift]] }
    ];
    const backFlapFill = dark ? 'rgba(138, 102, 66, 0.65)' : 'rgba(212, 171, 122, 0.72)';
    const frontFlapFill = dark ? 'rgba(166, 126, 84, 0.22)' : 'rgba(212, 171, 122, 0.26)';

    allFlaps.forEach(fl => {
      if (backWalls.some(w => w.name === fl.side)) {
        drawPoly(targetCtx, fl.verts.map(proj), backFlapFill, kraftStroke, 1);
      }
    });

    // 2. Cuboides de productos ordenados exactamente atrás -> adelante
    const ef = state.explodeFactor;
    const activeItems = state.placements.slice(0, state.visibleCount).map((pl, idx) => {
      const dp = state.dropProgress[idx] != null ? state.dropProgress[idx] : 1;
      const drop = 1 - dp;
      const easeDrop = drop * drop * (lz * 1.15 + 4);
      const cxItem = pl.x + pl.lx / 2;
      const cyItem = pl.y + pl.ly / 2;
      const expX = (cxItem - boxCenter[0]) * 0.22 * ef;
      const expY = (cyItem - boxCenter[1]) * 0.26 * ef;
      const expZ = (pl.z * 0.52 + (pl.z > 0.1 ? lz * 0.28 : 0.4)) * ef;
      const pad = Math.min(0.16, Math.min(pl.lx, pl.ly, pl.lz) * 0.04);
      return {
        ...pl,
        x0: pl.x + expX + pad,
        y0: pl.y + expY + pad,
        z0: pl.z + expZ + easeDrop + pad,
        x1: pl.x + pl.lx + expX - pad,
        y1: pl.y + pl.ly + expY - pad,
        z1: pl.z + pl.lz + expZ + easeDrop - pad,
        alpha: Math.min(1, dp * 1.4 + 0.15)
      };
    });

    const sortedCuboids = sortCuboidsBackToFront(activeItems, basis, boxCenter);
    const focusPos = opts.ignoreFocus ? null : (state.hoveredPos || state.selectedPos);
    const nextHitPolys = [];

    sortedCuboids.forEach(c => {
      const isFocused = focusPos === c._pos;
      const dimmed = focusPos !== null && !isFocused;
      const faces = getCuboidFaces(c.x0, c.y0, c.z0, c.x1, c.y1, c.z1);
      const visibleFaces = faces.filter(f => isFaceVisible(f, basis.eyePos));

      targetCtx.save();
      targetCtx.globalAlpha = (dimmed ? 0.30 : 1.0) * c.alpha;

      visibleFaces.forEach(f => {
        const pts = f.verts.map(proj);
        const fill = shadeHex(c._baseColor, f.shade * c._tint * (isFocused ? 1.12 : 1));
        const stroke = isFocused
          ? (dark ? '#ffffff' : '#0f172a')
          : shadeHex(c._baseColor, 0.52);
        drawPoly(targetCtx, pts, fill, stroke, isFocused ? 1.85 : 0.9);
        nextHitPolys.push({ pos: c._pos, pts });
      });

      // Etiqueta #Pos en la cara superior (si hay espacio suficiente o si está enfocado)
      const labelFace = visibleFaces.find(f => f.name === 'top') || visibleFaces[0];
      if (labelFace && !dimmed) {
        const pts2d = labelFace.verts.map(proj);
        const minX = Math.min(...pts2d.map(p => p.x));
        const maxX = Math.max(...pts2d.map(p => p.x));
        const minY = Math.min(...pts2d.map(p => p.y));
        const maxY = Math.max(...pts2d.map(p => p.y));
        const span = Math.min(maxX - minX, maxY - minY);

        if (isFocused || span >= 16 || state.placements.length <= 10) {
          const center2d = proj(labelFace.center);
          targetCtx.globalAlpha = c.alpha;
          const r = state.placements.length > 9 ? 10 : 9;
          targetCtx.fillStyle = isFocused ? 'rgba(15, 23, 42, 0.92)' : 'rgba(15, 23, 42, 0.72)';
          targetCtx.beginPath();
          targetCtx.arc(center2d.x, center2d.y, r, 0, Math.PI * 2);
          targetCtx.fill();
          targetCtx.strokeStyle = 'rgba(255,255,255,0.88)';
          targetCtx.lineWidth = 1;
          targetCtx.stroke();

          targetCtx.fillStyle = '#ffffff';
          targetCtx.font = '700 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
          targetCtx.textAlign = 'center';
          targetCtx.textBaseline = 'middle';
          targetCtx.fillText(`#${c._pos}`, center2d.x, center2d.y + 0.5);
        }
      }

      targetCtx.restore();
    });

    if (!opts.skipHitUpdate) {
      hitPolygons = nextHitPolys;
    }

    // 3. Paredes frontales translúcidas (efecto corte transparente para ver el interior)
    const frontGlassFill = dark ? 'rgba(220, 178, 128, 0.10)' : 'rgba(196, 152, 102, 0.13)';
    const frontEdgeStroke = dark ? 'rgba(234, 196, 148, 0.65)' : 'rgba(146, 86, 30, 0.66)';

    frontWalls.forEach(f => {
      drawPoly(targetCtx, f.verts.map(proj), frontGlassFill, frontEdgeStroke, 1.25);
    });

    allFlaps.forEach(fl => {
      if (frontWalls.some(w => w.name === fl.side)) {
        drawPoly(targetCtx, fl.verts.map(proj), frontFlapFill, frontEdgeStroke, 0.9, [3, 3]);
      }
    });

    // 4. Cotas dimensionales externas (Largo, Ancho, Alto)
    const tagBg = dark ? 'rgba(15, 23, 42, 0.85)' : 'rgba(255, 255, 255, 0.9)';
    const tagText = dark ? '#f1f5f9' : '#1e293b';
    const tagBorder = dark ? 'rgba(148, 163, 184, 0.35)' : 'rgba(148, 163, 184, 0.6)';
    const margin = Math.max(2.2, diag * 0.065);

    function drawDimTag(p3d, text) {
      const pt = proj(p3d);
      targetCtx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      const w = targetCtx.measureText(text).width + 10;
      const h = 16;
      targetCtx.fillStyle = tagBg;
      targetCtx.strokeStyle = tagBorder;
      targetCtx.lineWidth = 1;
      targetCtx.beginPath();
      if (typeof targetCtx.roundRect === 'function') {
        targetCtx.roundRect(pt.x - w / 2, pt.y - h / 2, w, h, 4);
      } else {
        targetCtx.rect(pt.x - w / 2, pt.y - h / 2, w, h);
      }
      targetCtx.fill();
      targetCtx.stroke();
      targetCtx.fillStyle = tagText;
      targetCtx.textAlign = 'center';
      targetCtx.textBaseline = 'middle';
      targetCtx.fillText(text, pt.x, pt.y + 0.5);
    }

    const ptX = proj([lx / 2, -margin, 0]);
    const ptY = proj([lx + margin * 1.15, ly / 2, 0]);
    // Ubicar la cota de altura (Z) en la arista vertical lateral más despejada para evitar solapes en cualquier ángulo
    const zCandidates = [
      [-margin * 1.15, 0, lz / 2],
      [lx + margin * 1.15, ly, lz / 2],
      [-margin * 1.15, ly, lz / 2]
    ];
    let bestZPt3d = zCandidates[0];
    let bestZDist = -1;
    for (const cand of zCandidates) {
      const p2 = proj(cand);
      const minD = Math.min(
        Math.hypot(p2.x - ptX.x, p2.y - ptX.y),
        Math.hypot(p2.x - ptY.x, p2.y - ptY.y)
      );
      if (minD > bestZDist) {
        bestZDist = minD;
        bestZPt3d = cand;
      }
    }

    drawDimTag([lx / 2, -margin, 0], `${lx} cm`);
    drawDimTag([lx + margin * 1.15, ly / 2, 0], `${ly} cm`);
    drawDimTag(bestZPt3d, `${lz} cm`);
  }

  function draw() {
    if (destroyed) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);
    renderScene(ctx, rect.width, rect.height);
    ctx.restore();
  }

  function startAnimationLoop() {
    if (rafId || destroyed) return;
    function tick() {
      if (destroyed) {
        rafId = null;
        return;
      }
      let needsMore = false;
      const dy = state.targetYaw - state.yaw;
      const dp = state.targetPitch - state.pitch;
      if (Math.abs(dy) > 0.002 || Math.abs(dp) > 0.002) {
        state.yaw += dy * 0.18;
        state.pitch += dp * 0.18;
        needsMore = true;
      } else {
        state.yaw = state.targetYaw;
        state.pitch = state.targetPitch;
      }

      const targetExp = state.exploded ? 1 : 0;
      const de = targetExp - state.explodeFactor;
      if (Math.abs(de) > 0.005) {
        state.explodeFactor += de * 0.18;
        needsMore = true;
      } else {
        state.explodeFactor = targetExp;
      }

      for (let i = 0; i < state.dropProgress.length; i++) {
        if (state.dropProgress[i] < 1) {
          state.dropProgress[i] = Math.min(1, state.dropProgress[i] + 0.09);
          needsMore = true;
        }
      }

      draw();
      if (needsMore) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = null;
      }
    }
    rafId = requestAnimationFrame(tick);
  }

  function requestDraw() {
    if (!rafId) startAnimationLoop();
  }

  // Interacción con puntero (rotación 360° + hover/selección)
  canvas.addEventListener('pointerdown', (e) => {
    state.dragging = true;
    state.pointerMoved = false;
    state.lastX = e.clientX;
    state.lastY = e.clientY;
    canvas.style.cursor = 'grabbing';
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
  });

  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    if (state.dragging) {
      const dx = e.clientX - state.lastX;
      const dy = e.clientY - state.lastY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) state.pointerMoved = true;
      state.lastX = e.clientX;
      state.lastY = e.clientY;
      state.targetYaw -= dx * 0.012;
      state.targetPitch = Math.max(-0.35, Math.min(1.48, state.targetPitch + dy * 0.012));
      state.yaw = state.targetYaw;
      state.pitch = state.targetPitch;
      draw();
      return;
    }

    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let hit = null;
    for (let i = hitPolygons.length - 1; i >= 0; i--) {
      if (pointInPoly(mx, my, hitPolygons[i].pts)) {
        hit = hitPolygons[i].pos;
        break;
      }
    }
    if (hit !== state.hoveredPos) {
      state.hoveredPos = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      updateHoverHud();
      refreshListStyles();
      draw();
    }
  });

  canvas.addEventListener('pointerup', (e) => {
    if (!state.dragging) return;
    state.dragging = false;
    canvas.style.cursor = state.hoveredPos ? 'pointer' : 'grab';
    try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}

    if (!state.pointerMoved) {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      let hit = null;
      for (let i = hitPolygons.length - 1; i >= 0; i--) {
        if (pointInPoly(mx, my, hitPolygons[i].pts)) {
          hit = hitPolygons[i].pos;
          break;
        }
      }
      state.selectedPos = (hit && state.selectedPos === hit) ? null : hit;
      updateHoverHud();
      refreshListStyles();
      draw();
    }
  });

  canvas.addEventListener('pointerleave', () => {
    if (!state.dragging && state.hoveredPos !== null) {
      state.hoveredPos = null;
      updateHoverHud();
      refreshListStyles();
      draw();
    }
  });

  // Botones de cámara
  presetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = PRESETS[btn.getAttribute('data-preset')];
      if (!preset) return;
      state.targetYaw = preset.yaw;
      state.targetPitch = preset.pitch;
      presetBtns.forEach(b => {
        const active = b === btn;
        b.style.background = active ? 'var(--color-primary, #2563eb)' : 'var(--color-surface, #fff)';
        b.style.color = active ? '#fff' : 'var(--color-text-main, #0f172a)';
        b.style.borderColor = active ? 'var(--color-primary, #2563eb)' : 'var(--color-border, #cbd5e1)';
      });
      startAnimationLoop();
    });
  });

  // Botón vista explotada
  explodeBtn.addEventListener('click', () => {
    state.exploded = !state.exploded;
    explodeBtn.style.background = state.exploded ? 'var(--color-primary, #2563eb)' : 'var(--color-surface, #fff)';
    explodeBtn.style.color = state.exploded ? '#fff' : 'var(--color-text-main, #0f172a)';
    explodeBtn.style.borderColor = state.exploded ? 'var(--color-primary, #2563eb)' : 'var(--color-border, #cbd5e1)';
    startAnimationLoop();
  });

  // Descargar PNG limpio con encabezado de pedido, caja y peso
  downloadBtn.addEventListener('click', () => {
    const expW = 920;
    const expH = 600;
    const off = document.createElement('canvas');
    off.width = expW;
    off.height = expH;
    const octx = off.getContext('2d');
    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, expW, expH);

    // Encabezado
    octx.fillStyle = '#0f172a';
    octx.font = '800 18px system-ui, -apple-system, sans-serif';
    const title = `Cubicaje 3D ${state.orderNum ? `— Pedido ${state.orderNum}` : ''} (${state.box?.dimsLabel || ''})`;
    octx.fillText(title, 24, 34);

    if (state.weightSummary) {
      octx.fillStyle = '#475569';
      octx.font = '600 13px system-ui, -apple-system, sans-serif';
      octx.fillText(state.weightSummary, 24, 56);
    }

    renderScene(octx, expW, expH - 30, { forceLight: true, skipHitUpdate: true, ignoreFocus: true, headerOffset: true });

    const link = document.createElement('a');
    const safeOrder = String(state.orderNum || 'pedido').replace(/[^a-zA-Z0-9_-]/g, '');
    link.download = `cubicaje-3d-${safeOrder}.png`;
    link.href = off.toDataURL('image/png');
    link.click();
  });

  // Slider y animación paso a paso
  sliderEl.addEventListener('input', (e) => {
    stopPlayback();
    setVisibleCount(Number(e.target.value), true);
  });

  playBtn.addEventListener('click', () => {
    if (playTimer) {
      stopPlayback();
      return;
    }
    if (state.placements.length <= 1) return;
    playBtn.textContent = '■ Detener';
    setVisibleCount(1, true);
    const intervalMs = state.placements.length > 10 ? 480 : 780;
    playTimer = setInterval(() => {
      if (state.visibleCount >= state.placements.length) {
        stopPlayback();
        return;
      }
      setVisibleCount(state.visibleCount + 1, true);
    }, intervalMs);
  });

  const resizeObs = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => draw())
    : null;
  if (resizeObs) resizeObs.observe(canvas);

  function update(data) {
    stopPlayback();
    state.box = data?.box || state.box;
    state.placements = assignPlacementColors(data?.placements || []);
    state.orderNum = data?.orderNum != null ? data.orderNum : state.orderNum;
    state.subtitle = data?.subtitle || '';
    state.weightSummary = data?.weightSummary || '';
    state.hoveredPos = null;
    state.selectedPos = null;
    state.visibleCount = state.placements.length;
    state.dropProgress = state.placements.map(() => 1);

    const { lx, ly, lz } = getBoxDims();
    boxTagEl.textContent = state.subtitle
      ? `${state.subtitle} · ${lx}×${ly}×${lz} cm`
      : `${lx}×${ly}×${lz} cm`;
    axesPillEl.innerHTML = `<span><strong>X</strong> ${lx}cm</span><span><strong>Y</strong> ${ly}cm</span><span><strong>Z</strong> ${lz}cm</span>`;

    const maxSteps = Math.max(1, state.placements.length);
    sliderEl.min = '1';
    sliderEl.max = String(maxSteps);
    sliderEl.value = String(maxSteps);
    sliderEl.disabled = state.placements.length <= 1;
    playBtn.disabled = state.placements.length <= 1;
    playBtn.style.opacity = state.placements.length <= 1 ? '0.45' : '1';
    stepLabelEl.textContent = `${state.placements.length} / ${state.placements.length} unid.`;

    computeFitExtents();
    renderItemsList();
    updateHoverHud();
    requestAnimationFrame(() => draw());
  }

  function focusItem(pos) {
    state.hoveredPos = pos || null;
    updateHoverHud();
    refreshListStyles();
    draw();
  }

  function destroy() {
    destroyed = true;
    stopPlayback();
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (resizeObs) {
      try { resizeObs.disconnect(); } catch (_) {}
    }
  }

  update(initialData || {});

  return { update, focusItem, destroy };
}

window.mountCartpaperBox3DViewer = mountCartpaperBox3DViewer;
