/**
 * WMS STOCKA - Módulo de Creación de Envíos en Envíame (Solo Administradores)
 *
 * Permite crear 1 o múltiples pedidos en Envíame directo desde admin.html:
 * - Calcula el peso volumétrico por pedido (volumen m³ × 250 = L×A×H / 4000) y lo compara con el peso físico.
 * - Selecciona por defecto el courier más económico (Starken / Bluexpress / Chilexpress) según el tarifario WMS exacto por kilo.
 * - Permite al admin cambiar el criterio global o elegir manualmente el courier, peso y valor declarado en cada pedido antes de emitir.
 * - Envía en micro-lotes a la Edge Function `create-enviame-order` (validación admin en servidor + anti-duplicados) y sincroniza el WMS en vivo.
 */

import { supabase } from './supabase.js';

const EDGE_FUNCTION_URL = 'https://ejtjfaucnxbikrwjwwdu.supabase.co/functions/v1/create-enviame-order';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVqdGpmYXVjbnhiaWtyd2p3d2R1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk4MzExODUsImV4cCI6MjA5NTQwNzE4NX0.cnuyxOpbqr-182Q3MJFJu0prtFSvwk1RgbiVBhjYUak';

const CARRIER_META = {
  SKN: { code: 'SKN', rateKey: 'starken', name: 'STARKEN', label: 'Starken', service: 'normal', color: '#16a34a' },
  BLX: { code: 'BLX', rateKey: 'bluexpress', name: 'BLUEXPRESS', label: 'Bluexpress', service: 'express', color: '#2563eb' },
  CHX: { code: 'CHX', rateKey: 'chilexpress', name: 'CHILEXPRESS', label: 'Chilexpress', service: 'nextday', color: '#d97706' }
};

function escHtml(v) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(String(v ?? ''));
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtCLP(n) {
  if (n === null || n === undefined || isNaN(Number(n))) return '—';
  return '$' + Math.round(Number(n)).toLocaleString('es-CL');
}

function normComunaKey(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z\s]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return '';
  if (typeof window.resolveComunaAlias === 'function') {
    return window.resolveComunaAlias(cleaned) || cleaned;
  }
  return cleaned;
}

function normCompact(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function buildCleanAddress(addr, comp) {
  const a = String(addr || '').trim();
  const c = String(comp || '').trim();
  if (!c) return { full_address: a, information: '' };
  if (normCompact(a) === normCompact(c)) {
    return { full_address: c.length >= a.length ? c : a, information: '' };
  }
  if (a.toLowerCase().includes(c.toLowerCase())) {
    return { full_address: a, information: '' };
  }
  if (!/\d/.test(a) && /^(calle|av|avda|avenida|pasaje|psje)\b.*\d/i.test(c)) {
    return { full_address: `${c}, ${a}`, information: a };
  }
  if (!/\d/.test(a) && /^\d+/.test(c)) {
    return { full_address: `${a} ${c}`, information: '' };
  }
  return { full_address: `${a}, ${c}`, information: c };
}

function findShippingRateEntry(rawCity) {
  const ratesDb = window.shippingRates || {};
  const key = normComunaKey(rawCity);
  if (!key) return null;
  if (ratesDb[key]) return ratesDb[key];
  const vals = Object.values(ratesDb);
  return vals.find(r => r && normComunaKey(r.comuna) === key) || null;
}

/**
 * Obtiene la tarifa neta exacta de un courier (starken/bluexpress/chilexpress) para un peso en kg.
 * Prioriza `kg_rates` exacto por kilo; si no existe, usa los tramos `rates['0-1'..'15-18']`.
 */
function getCourierNetRateForWeight(rateEntry, rateKey, weightKg) {
  if (!rateEntry) return null;
  const w = Math.max(0.1, Number(weightKg) || 1);

  // 1. Tarifas exactas por kilo (compiladas desde SKN-NOR / CHX-ND / BLX-STD)
  const kgMap = rateEntry.kg_rates && rateEntry.kg_rates[rateKey];
  if (kgMap && typeof kgMap === 'object') {
    const steps = Object.keys(kgMap)
      .map(k => ({ key: k, kg: parseFloat(k), price: Number(kgMap[k]) }))
      .filter(s => !isNaN(s.kg) && !isNaN(s.price) && s.price > 0)
      .sort((a, b) => a.kg - b.kg);

    if (steps.length > 0) {
      const match = steps.find(s => s.kg >= w - 0.0001);
      if (match) return Math.round(match.price);
      const maxStep = steps[steps.length - 1];
      const extraKg = Math.ceil(w - maxStep.kg);
      return Math.round(maxStep.price + Math.max(0, extraKg) * 1000);
    }
  }

  // 2. Fallback a tramos clásicos del tarifario WMS
  const rates = rateEntry.rates || {};
  let bracket = '15-18';
  if (w <= 1.0) bracket = '0-1';
  else if (w <= 3.0) bracket = '1-3';
  else if (w <= 6.0) bracket = '3-6';
  else if (w <= 9.0) bracket = '6-9';
  else if (w <= 12.0) bracket = '9-12';
  else if (w <= 15.0) bracket = '12-15';

  const base = rates[bracket] ? Number(rates[bracket][rateKey]) : NaN;
  if (isNaN(base) || base <= 0) return null;
  if (w > 18.0) {
    return Math.round(base + Math.ceil(w - 18.0) * 1000);
  }
  return Math.round(base);
}

/**
 * Calcula las opciones de courier ordenadas de menor a mayor precio neto para una comuna y peso tarifable.
 */
function computeCourierOptions(rateEntry, weightKg, activeCarrierCodesSet) {
  const options = [];
  for (const code of ['SKN', 'BLX', 'CHX']) {
    const meta = CARRIER_META[code];
    const isEnabled = !activeCarrierCodesSet || activeCarrierCodesSet.size === 0 || activeCarrierCodesSet.has(code);
    const netPrice = getCourierNetRateForWeight(rateEntry, meta.rateKey, weightKg);
    options.push({
      code,
      name: meta.name,
      label: meta.label,
      service: meta.service,
      enabled: isEnabled,
      price: netPrice,
      available: isEnabled && netPrice !== null
    });
  }

  const ranked = options
    .filter(o => o.available)
    .sort((a, b) => a.price - b.price);

  const cheapestCode = ranked.length > 0
    ? ranked[0].code
    : (options.find(o => o.enabled)?.code || 'SKN');

  return { options, ranked, cheapestCode };
}

/**
 * Extrae volumen (m³), peso volumétrico (m³ × 250) y peso físico (kg) de un pedido desde sus ítems y catálogo.
 */
function computeOrderDimensions(order) {
  const rawShopify = order.raw_shopify_data || {};
  const shopifyLineWeightsKg = {};
  if (Array.isArray(rawShopify.line_items)) {
    rawShopify.line_items.forEach(li => {
      const skuKey = String(li.sku || '').trim().toUpperCase();
      const grams = parseFloat(li.grams) || 0;
      if (skuKey && grams > 0) shopifyLineWeightsKg[skuKey] = grams / 1000;
    });
  }

  const activeItems = (Array.isArray(order.order_items) ? order.order_items : []).filter(oi => {
    if (typeof window.isOrderItemEliminated === 'function' && window.isOrderItemEliminated(order, oi)) return false;
    if (oi.products && oi.products.is_virtual) return false;
    return true;
  });

  let totalVolumeM3 = 0;
  let totalPhysicalKg = 0;
  let totalUnits = 0;
  let itemsWithRealVol = 0;
  let itemsWithRealWeight = 0;
  let itemsTotalCount = 0;

  for (const oi of activeItems) {
    const p = oi.products || {};
    const qty = Math.max(1, parseInt(oi.quantity, 10) || 1);
    itemsTotalCount++;
    totalUnits += qty;

    // Volumen unitario en m³ (prioriza columna volumen; si no, largo×ancho×alto o length×width×height en cm)
    let unitVol = parseFloat(p.volumen) || 0;
    if (unitVol <= 0) {
      const l = parseFloat(p.largo) || parseFloat(p.length) || 0;
      const w = parseFloat(p.ancho) || parseFloat(p.width) || 0;
      const h = parseFloat(p.alto) || parseFloat(p.height) || 0;
      if (l > 0 && w > 0 && h > 0) {
        unitVol = (l * w * h) / 1000000;
      }
    }
    if (unitVol > 0) {
      itemsWithRealVol++;
      totalVolumeM3 += qty * unitVol;
    }

    // Peso físico unitario en kg
    let unitWeight = parseFloat(p.weight) || 0;
    if (unitWeight > 50) {
      // Algunos productos importados tienen gramos en weight (ej. 150, 500, 1361)
      unitWeight = unitWeight / 1000;
    }
    const skuUp = String(p.sku || '').trim().toUpperCase();
    if (unitWeight <= 0 && skuUp && shopifyLineWeightsKg[skuUp]) {
      unitWeight = shopifyLineWeightsKg[skuUp];
    }
    if (unitWeight > 0) {
      itemsWithRealWeight++;
      totalPhysicalKg += qty * unitWeight;
    }
  }

  // Fallback peso físico desde raw_shopify_data.total_weight (en gramos)
  const shopifyTotalGrams = parseFloat(rawShopify.total_weight) || 0;
  if (totalPhysicalKg <= 0 && shopifyTotalGrams > 0) {
    totalPhysicalKg = shopifyTotalGrams / 1000;
    itemsWithRealWeight = Math.max(1, itemsWithRealWeight);
  }

  const hasCatalogVolume = itemsWithRealVol > 0 && totalVolumeM3 > 0;
  const allItemsHaveVolume = itemsTotalCount > 0 && itemsWithRealVol === itemsTotalCount;
  const volumetricKg = hasCatalogVolume ? Number((totalVolumeM3 * 250).toFixed(2)) : 0;
  const physicalKg = totalPhysicalKg > 0 ? Number(totalPhysicalKg.toFixed(2)) : 0;

  return {
    totalUnits: totalUnits || Math.max(1, parseInt(order.cantidad, 10) || 1),
    volumeM3: hasCatalogVolume ? Number(totalVolumeM3.toFixed(5)) : 0,
    volumetricKg,
    physicalKg,
    hasCatalogVolume,
    allItemsHaveVolume,
    hasPhysicalWeight: itemsWithRealWeight > 0 && physicalKg > 0
  };
}

function injectModalStyles() {
  if (document.getElementById('wms-enviame-creator-styles')) return;
  const style = document.createElement('style');
  style.id = 'wms-enviame-creator-styles';
  style.textContent = `
    .envc-overlay {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.62);
      backdrop-filter: blur(4px);
      z-index: 9500;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1rem;
    }
    .envc-dialog {
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      border: 1px solid var(--color-border, #cbd5e1);
      border-radius: 14px;
      width: min(1240px, 97vw);
      max-height: 92vh;
      display: flex;
      flex-direction: column;
      box-shadow: 0 24px 48px -12px rgba(15, 23, 42, 0.35);
      overflow: hidden;
    }
    .envc-header {
      padding: 1rem 1.35rem;
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      background: linear-gradient(135deg, rgba(234, 88, 12, 0.09) 0%, rgba(249, 115, 22, 0.03) 100%);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
    }
    .envc-header h3 {
      margin: 0;
      font-size: 1.08rem;
      font-weight: 800;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      color: var(--color-text-main, #0f172a);
    }
    .envc-close-btn {
      background: transparent;
      border: 1px solid var(--color-border, #cbd5e1);
      color: var(--color-text-muted, #64748b);
      border-radius: 8px;
      width: 34px;
      height: 34px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 1.15rem;
    }
    .envc-close-btn:hover {
      background: var(--color-bg, #f1f5f9);
      color: var(--color-text-main, #0f172a);
    }
    .envc-controls {
      padding: 0.85rem 1.35rem;
      background: var(--color-bg, #f8fafc);
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 0.7rem;
      align-items: end;
    }
    .envc-field label {
      display: block;
      font-size: 0.72rem;
      font-weight: 700;
      color: var(--color-text-muted, #64748b);
      margin-bottom: 0.25rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .envc-field select,
    .envc-field input[type="number"] {
      width: 100%;
      box-sizing: border-box;
      padding: 0.42rem 0.6rem;
      font-size: 0.82rem;
      font-weight: 600;
      border-radius: 8px;
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
    }
    .envc-banners {
      padding: 0.55rem 1.35rem 0;
      display: flex;
      flex-direction: column;
      gap: 0.4rem;
    }
    .envc-banner {
      padding: 0.5rem 0.8rem;
      border-radius: 8px;
      font-size: 0.78rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      flex-wrap: wrap;
    }
    .envc-banner--warn {
      background: rgba(245, 158, 11, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.35);
      color: #b45309;
    }
    .envc-banner--info {
      background: rgba(59, 130, 246, 0.1);
      border: 1px solid rgba(59, 130, 246, 0.3);
      color: #1d4ed8;
    }
    .envc-table-wrap {
      flex: 1;
      overflow: auto;
      padding: 0.65rem 1.35rem 1rem;
    }
    .envc-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.79rem;
    }
    .envc-table thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: var(--color-bg, #f1f5f9);
      color: var(--color-text-muted, #475569);
      font-weight: 700;
      text-align: left;
      padding: 0.52rem 0.55rem;
      border-bottom: 1.5px solid var(--color-border, #cbd5e1);
      white-space: nowrap;
      font-size: 0.73rem;
      text-transform: uppercase;
    }
    .envc-table tbody td {
      padding: 0.48rem 0.55rem;
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      vertical-align: middle;
    }
    .envc-table tbody tr.envc-row-disabled {
      opacity: 0.52;
      background: rgba(148, 163, 184, 0.08);
    }
    .envc-table tbody tr.envc-row-rm {
      background: rgba(245, 158, 11, 0.06);
    }
    .envc-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 0.68rem;
      font-weight: 700;
      white-space: nowrap;
    }
    .envc-pill--green { background: rgba(22, 163, 74, 0.13); color: #15803d; }
    .envc-pill--orange { background: rgba(234, 88, 12, 0.13); color: #c2410c; }
    .envc-pill--amber { background: rgba(245, 158, 11, 0.16); color: #b45309; }
    .envc-pill--red { background: rgba(239, 68, 68, 0.14); color: #b91c1c; }
    .envc-pill--blue { background: rgba(37, 99, 235, 0.12); color: #1d4ed8; }
    .envc-pill--muted { background: rgba(100, 116, 139, 0.14); color: #475569; }
    .envc-row-input {
      padding: 0.28rem 0.42rem;
      border-radius: 6px;
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      font-size: 0.78rem;
      font-weight: 600;
      font-family: monospace;
    }
    .envc-row-select {
      padding: 0.3rem 0.45rem;
      border-radius: 6px;
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      font-size: 0.78rem;
      font-weight: 700;
      min-width: 178px;
      cursor: pointer;
    }
    .envc-row-select.is-manual {
      border-color: #2563eb;
      box-shadow: 0 0 0 1px rgba(37, 99, 235, 0.25);
    }
    .envc-footer {
      padding: 0.85rem 1.35rem;
      border-top: 1px solid var(--color-border, #e2e8f0);
      background: var(--color-bg, #f8fafc);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1rem;
      flex-wrap: wrap;
    }
    .envc-summary-chips {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
      font-size: 0.8rem;
    }
    .envc-btn-primary {
      background: linear-gradient(135deg, #ea580c 0%, #f97316 100%);
      color: #ffffff;
      border: none;
      padding: 0.58rem 1.25rem;
      border-radius: 9px;
      font-weight: 700;
      font-size: 0.85rem;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      box-shadow: 0 4px 12px rgba(234, 88, 12, 0.28);
      transition: transform 0.15s, opacity 0.15s;
    }
    .envc-btn-primary:hover:not(:disabled) { transform: translateY(-1px); }
    .envc-btn-primary:disabled { opacity: 0.45; cursor: not-allowed; box-shadow: none; }
    .envc-btn-secondary {
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      border: 1px solid var(--color-border, #cbd5e1);
      padding: 0.55rem 1rem;
      border-radius: 9px;
      font-weight: 600;
      font-size: 0.83rem;
      cursor: pointer;
    }
    .envc-progress-wrap {
      padding: 1.5rem 1.35rem;
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
    }
    .envc-progress-bar-bg {
      width: 100%;
      height: 12px;
      border-radius: 999px;
      background: var(--color-border, #e2e8f0);
      overflow: hidden;
    }
    .envc-progress-bar-fill {
      height: 100%;
      background: linear-gradient(90deg, #ea580c, #f97316);
      width: 0%;
      transition: width 0.25s ease;
    }
    .envc-log-list {
      max-height: 290px;
      overflow-y: auto;
      border: 1px solid var(--color-border, #e2e8f0);
      border-radius: 8px;
      padding: 0.55rem 0.75rem;
      font-size: 0.77rem;
      font-family: monospace;
      background: var(--color-bg, #f8fafc);
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
    }
  `;
  document.head.appendChild(style);
}

async function getFreshAccessToken(forceRefresh = false) {
  let session = null;
  try {
    const { data } = await supabase.auth.getSession();
    session = data?.session || null;
  } catch (e) {
    console.warn('[enviame_order_creator] Error leyendo sesión:', e);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const isExpiringSoon = !session || !session.access_token || (session.expires_at && (session.expires_at - nowSec < 180));

  if (forceRefresh || isExpiringSoon) {
    try {
      const { data: refreshed, error: refErr } = await supabase.auth.refreshSession();
      if (!refErr && refreshed?.session?.access_token) {
        session = refreshed.session;
      }
    } catch (refEx) {
      console.warn('[enviame_order_creator] Error renovando sesión:', refEx);
    }
  }

  if (!session || !session.access_token || !session.user) {
    throw new Error('Tu sesión expiró. Recarga la página e inicia sesión nuevamente.');
  }
  return session;
}

async function verifyAdminSession() {
  const session = await getFreshAccessToken(false);
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('role, comercio')
    .eq('id', session.user.id)
    .maybeSingle();

  const role = String(profile?.role || '').trim().toLowerCase();
  const com = String(profile?.comercio || '').trim().toLowerCase();
  if (error || !profile || (!['admin', 'all', 'superadmin'].includes(role) && com !== 'all')) {
    throw new Error('Acceso restringido: esta función está disponible solo para Administradores.');
  }
  // Releer sesión fresca por si la consulta a profiles disparó una renovación interna
  const freshSession = await getFreshAccessToken(false);
  return freshSession.access_token;
}

async function callCreateEnviameEdge(payloadBody) {
  const doCall = async (token) => {
    const res = await fetch(EDGE_FUNCTION_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'apikey': SUPABASE_ANON_KEY
      },
      body: JSON.stringify(payloadBody)
    });
    const json = await res.json().catch(() => ({}));
    return { res, json };
  };

  let session = await getFreshAccessToken(false);
  let { res, json } = await doCall(session.access_token);

  if (res.status === 401) {
    console.warn('[enviame_order_creator] HTTP 401 recibido; renovando sesión y reintentando...');
    session = await getFreshAccessToken(true);
    ({ res, json } = await doCall(session.access_token));
  }

  return { res, json, accessToken: session.access_token };
}

/**
 * Abre el modal de creación en Envíame para 1 pedido o los pedidos seleccionados en el WMS (Solo Admin).
 */
window.openCreateEnviameOrdersModal = async function(explicitOrderIds = null) {
  injectModalStyles();

  let targetIds = Array.isArray(explicitOrderIds) && explicitOrderIds.length > 0
    ? explicitOrderIds.map(String)
    : Array.from(window.wmsSelectedOrderIds || []).map(String);

  targetIds = [...new Set(targetIds.filter(Boolean))];

  if (targetIds.length === 0) {
    if (typeof Swal !== 'undefined') {
      Swal.fire('Sin pedidos seleccionados', 'Selecciona uno o más pedidos en la tabla para crearlos en Envíame.', 'info');
    } else {
      alert('Selecciona uno o más pedidos primero.');
    }
    return;
  }

  // Loader inicial mientras verificamos rol admin, cargamos ítems/dimensiones e inspeccionamos empresas en Envíame
  if (typeof Swal !== 'undefined') {
    Swal.fire({
      title: 'Preparando envíos para Envíame...',
      html: `<div style="padding:0.75rem 0; font-size:0.86rem; color:var(--color-text-muted);">
        <i class="ri-loader-4-line" style="font-size:2rem; color:#ea580c; display:inline-block; animation:wms-spin 1s linear infinite;"></i>
        <p style="margin:0.55rem 0 0;">Calculando peso volumétrico, tarifas por comuna y verificando configuración de Envíame para <strong>${targetIds.length}</strong> pedido(s)...</p>
      </div>`,
      showConfirmButton: false,
      allowOutsideClick: false
    });
  }

  let accessToken = '';
  try {
    accessToken = await verifyAdminSession();

    // Asegurar que las tarifas actualizadas estén cargadas
    if ((!window.shippingRates || Object.keys(window.shippingRates).length === 0) && typeof window.loadShippingRatesFromSupabase === 'function') {
      await window.loadShippingRatesFromSupabase();
    }

    // 1. Cargar pedidos + order_items + products (largo, ancho, alto, volumen, weight) en chunks de 80
    const fetchedOrders = [];
    for (let i = 0; i < targetIds.length; i += 80) {
      const chunk = targetIds.slice(i, i + 80);
      const { data: rows, error } = await supabase
        .from('orders')
        .select(`
          id, external_order_number, comercio, status, estado_wms, categoria_entrega,
          customer_name, customer_email, customer_phone,
          shipping_address, shipping_complement, shipping_city,
          total_value, cantidad, item, sku,
          enviame_delivery_id, enviame_status, courier, operador, tracking_number, label_url,
          address_validation_status, address_validation_issues,
          raw_shopify_data,
          order_items (
            id, quantity, product_id, tag,
            products (id, name, sku, price, weight, volumen, largo, ancho, alto, length, width, height, is_virtual)
          )
        `)
        .in('id', chunk);

      if (error) throw new Error(`Error consultando pedidos: ${error.message}`);
      if (Array.isArray(rows)) fetchedOrders.push(...rows);
    }

    if (fetchedOrders.length === 0) {
      throw new Error('No se encontraron los pedidos seleccionados en Supabase.');
    }

    // Ordenar igual que la selección o por external_order_number descendente
    fetchedOrders.sort((a, b) => String(b.external_order_number || '').localeCompare(String(a.external_order_number || ''), 'es', { numeric: true }));

    // 2. Consultar en vivo bodegas y couriers habilitados en Envíame para cada comercio del lote
    const uniqueComercios = [...new Set(fetchedOrders.map(o => String(o.comercio || '').trim().toUpperCase()).filter(Boolean))];
    let companiesMeta = {};
    try {
      const { res: inspRes, json: inspJson, accessToken: freshToken } = await callCreateEnviameEdge({
        action: 'inspect_companies',
        comercios: uniqueComercios
      });
      if (freshToken) accessToken = freshToken;
      if (inspRes.ok && inspJson.success && inspJson.companies) {
        companiesMeta = inspJson.companies;
      } else if (inspRes.status === 401 || inspRes.status === 403) {
        throw new Error(inspJson.error || 'Sin permisos de administrador en el servidor.');
      }
    } catch (inspErr) {
      if (/administrador|autorizado|denegado|sesi[oó]n/i.test(String(inspErr.message || ''))) throw inspErr;
      console.warn('[enviame_order_creator] Preflight inspect_companies falló, continuando con datos locales:', inspErr);
    }

    if (typeof Swal !== 'undefined' && Swal.isVisible()) Swal.close();

    // 3. Construir estado inicial de filas
    const state = {
      accessToken,
      globalMode: 'auto_volumetric', // auto_volumetric | force_SKN | force_BLX | force_CHX
      fallbackVolWeightKg: 2.0,      // peso volumétrico base cuando el SKU no tiene cubicaje en catálogo
      declaredWeightMode: 'fixed_1', // fixed_1 (1 kg) | match_calc (peso calculado) | fixed_custom
      declaredWeightCustomKg: 1.0,
      zeroPriceDefault: 100000,
      nPackages: 1,
      allowFallback: true,
      companiesMeta,
      rows: []
    };

    state.rows = fetchedOrders.map(order => {
      const comUpper = String(order.comercio || '').trim().toUpperCase();
      const compInfo = companiesMeta[comUpper] || null;
      const activeCarrierCodesSet = compInfo && Array.isArray(compInfo.carriers) && compInfo.carriers.length > 0
        ? new Set(compInfo.carriers.map(c => String(c.code || '').toUpperCase()))
        : new Set(['SKN', 'BLX', 'CHX']);
      const activeWh = compInfo?.warehouses?.find(w => w.active) || compInfo?.warehouses?.[0] || null;

      const dims = computeOrderDimensions(order);
      const rateEntry = findShippingRateEntry(order.shipping_city);
      const canonicalPlace = rateEntry?.comuna || String(order.shipping_city || '').trim();
      const isRmCoverage = typeof window.isRmCoverage === 'function'
        ? window.isRmCoverage(normComunaKey(canonicalPlace))
        : Boolean(rateEntry?.rates?.['0-1']?.stocka);

      const { full_address, information } = buildCleanAddress(order.shipping_address, order.shipping_complement);

      // Motivo de bloqueo automático (no elegible)
      let blockReason = null;
      const effCat = typeof window.getOrderEffectiveCategoriaEntrega === 'function'
        ? window.getOrderEffectiveCategoriaEntrega(order)
        : String(order.categoria_entrega || '').trim().toUpperCase();

      if (order.enviame_delivery_id) {
        blockReason = `Ya existe en Envíame (ID ${order.enviame_delivery_id})`;
      } else if (effCat === 'RETIRO') {
        blockReason = 'Categoría RETIRO';
      } else if (['Entregado', 'Listo para retiro'].includes(String(order.estado_wms || '').trim())) {
        blockReason = `Estado ${order.estado_wms}`;
      } else if (compInfo && !compInfo.configured) {
        blockReason = 'Comercio sin enviame_id';
      } else if (compInfo && compInfo.configured && (!compInfo.warehouses || compInfo.warehouses.length === 0)) {
        blockReason = compInfo.error || 'Sin bodega activa en Envíame';
      } else if (!canonicalPlace) {
        blockReason = 'Sin comuna de destino';
      } else if (!full_address) {
        blockReason = 'Sin dirección';
      }

      // Valor declarado inicial
      const rawTotal = Math.round(Number(order.total_value) || 0);
      let itemsSum = 0;
      if (rawTotal <= 0 && Array.isArray(order.raw_shopify_data?.line_items)) {
        itemsSum = Math.round(
          order.raw_shopify_data.line_items.reduce((s, li) => s + (Number(li.price) || 0) * (Number(li.quantity) || 1), 0)
        );
      }
      const wasZeroPrice = rawTotal <= 0;
      const initialPrice = rawTotal > 0 ? rawTotal : (itemsSum > 0 ? itemsSum : state.zeroPriceDefault);

      // Peso tarifable inicial en base al peso volumétrico
      const autoTariffKg = dims.hasCatalogVolume
        ? Math.max(0.1, Number(Math.max(dims.volumetricKg, dims.physicalKg).toFixed(2)))
        : Math.max(0.1, Number(Math.max(dims.physicalKg, state.fallbackVolWeightKg).toFixed(2)));

      const courierCalc = computeCourierOptions(rateEntry, autoTariffKg, activeCarrierCodesSet);

      // Alerta de dirección sin numeración (después de unir complemento!)
      const hasAddressNoNumber = !/\d/.test(full_address);

      return {
        order,
        orderId: String(order.id),
        orderNumber: String(order.external_order_number || String(order.id).slice(0, 8)),
        comercio: order.comercio || '',
        comUpper,
        enviameCompanyId: compInfo?.enviame_id || null,
        warehouseCode: activeWh?.code || '',
        warehouseName: activeWh?.name || '',
        activeCarrierCodesSet,
        rateEntry,
        place: canonicalPlace,
        fullAddress: full_address,
        information,
        isRmCoverage,
        hasAddressNoNumber,
        blockReason,
        selected: !blockReason,
        dims,
        tariffWeightKg: autoTariffKg,
        tariffWeightManual: false,
        declaredWeightKg: 1.0,
        declaredWeightManual: false,
        wasZeroPrice,
        itemsSumPrice: itemsSum,
        orderPrice: initialPrice,
        orderPriceManual: false,
        courierCalc,
        chosenCarrierCode: courierCalc.cheapestCode,
        carrierManual: false
      };
    });

    renderCreatorModal(state);
  } catch (err) {
    console.error('[openCreateEnviameOrdersModal]', err);
    if (typeof Swal !== 'undefined') {
      Swal.fire('No se pudo abrir Crear en Envíame', err?.message || String(err), 'error');
    } else {
      alert(err?.message || String(err));
    }
  }
};

function recalculateRow(row, state) {
  if (!row.tariffWeightManual) {
    row.tariffWeightKg = row.dims.hasCatalogVolume
      ? Math.max(0.1, Number(Math.max(row.dims.volumetricKg, row.dims.physicalKg).toFixed(2)))
      : Math.max(0.1, Number(Math.max(row.dims.physicalKg, state.fallbackVolWeightKg).toFixed(2)));
  }

  if (!row.declaredWeightManual) {
    if (state.declaredWeightMode === 'fixed_1') {
      row.declaredWeightKg = 1.0;
    } else if (state.declaredWeightMode === 'fixed_custom') {
      row.declaredWeightKg = Math.max(0.1, Number(state.declaredWeightCustomKg) || 1.0);
    } else {
      row.declaredWeightKg = Math.max(1.0, Number(row.tariffWeightKg) || 1.0);
    }
  }

  if (row.wasZeroPrice && !row.orderPriceManual) {
    row.orderPrice = row.itemsSumPrice > 0 ? row.itemsSumPrice : Math.max(1000, Number(state.zeroPriceDefault) || 100000);
  }

  row.courierCalc = computeCourierOptions(row.rateEntry, row.tariffWeightKg, row.activeCarrierCodesSet);

  if (!row.carrierManual) {
    if (state.globalMode === 'auto_volumetric') {
      row.chosenCarrierCode = row.courierCalc.cheapestCode;
    } else if (state.globalMode.startsWith('force_')) {
      const forced = state.globalMode.replace('force_', '');
      row.chosenCarrierCode = row.activeCarrierCodesSet.has(forced) ? forced : row.courierCalc.cheapestCode;
    }
  }
}

function renderCreatorModal(state) {
  const existing = document.getElementById('wms-enviame-creator-overlay');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'wms-enviame-creator-overlay';
  overlay.className = 'envc-overlay';

  overlay.innerHTML = `
    <div class="envc-dialog" role="dialog" aria-modal="true" aria-label="Crear envíos en Envíame">
      <div class="envc-header">
        <div>
          <h3>
            <i class="ri-send-plane-2-fill" style="color: #ea580c; font-size: 1.25rem;"></i>
            Crear Envíos en Envíame
            <span class="envc-pill envc-pill--orange">Solo Admin</span>
          </h3>
          <div style="font-size: 0.76rem; color: var(--color-text-muted); margin-top: 0.15rem;">
            Selecciona automáticamente el courier más económico según el <strong>peso volumétrico (m³ × 250)</strong> del tarifario WMS. Puedes ajustar el courier, peso o valor en cualquier pedido.
          </div>
        </div>
        <button type="button" class="envc-close-btn" id="envc-btn-close" title="Cerrar"><i class="ri-close-line"></i></button>
      </div>

      <div id="envc-config-view" style="display:flex; flex-direction:column; flex:1; min-height:0;">
        <div class="envc-controls">
          <div class="envc-field" style="grid-column: span 1;">
            <label>Selección de Courier</label>
            <select id="envc-global-mode">
              <option value="auto_volumetric" selected>★ Más económico (Peso volumétrico)</option>
              <option value="force_SKN">Forzar STARKEN (SKN)</option>
              <option value="force_BLX">Forzar BLUEXPRESS (BLX)</option>
              <option value="force_CHX">Forzar CHILEXPRESS (CHX)</option>
            </select>
          </div>
          <div class="envc-field">
            <label title="Peso volumétrico utilizado para cotizar pedidos cuyos SKUs no tengan dimensiones/volumen en catálogo">Peso Vol. Base sin cubicaje (Kg)</label>
            <input type="number" id="envc-fallback-vol-kg" value="${state.fallbackVolWeightKg}" min="0.5" max="30" step="0.5">
          </div>
          <div class="envc-field">
            <label title="Peso que se declarará en el campo weight de la etiqueta/API de Envíame">Peso a declarar en Envíame</label>
            <select id="envc-declared-weight-mode">
              <option value="fixed_1" selected>1 kg fijo (estándar)</option>
              <option value="match_calc">Peso tarifable calculado (mín. 1 kg)</option>
              <option value="fixed_custom">Peso fijo personalizado...</option>
            </select>
          </div>
          <div class="envc-field" id="envc-custom-weight-wrap" style="display:none;">
            <label>Peso fijo Envíame (Kg)</label>
            <input type="number" id="envc-declared-weight-custom" value="1" min="0.1" max="50" step="0.1">
          </div>
          <div class="envc-field">
            <label title="Valor declarado a usar únicamente en pedidos con monto $0 y sin precio de ítems">Valor si monto = $0 (CLP)</label>
            <input type="number" id="envc-zero-price" value="${state.zeroPriceDefault}" min="1000" step="1000">
          </div>
          <div class="envc-field" style="max-width: 110px;">
            <label>Bultos</label>
            <input type="number" id="envc-n-packages" value="${state.nPackages}" min="1" max="20" step="1">
          </div>
          <div style="display:flex; align-items:center; gap:0.45rem; padding-bottom:0.35rem; font-size:0.76rem; font-weight:600; color:var(--color-text-main);">
            <input type="checkbox" id="envc-allow-fallback" checked style="width:15px; height:15px; accent-color:#ea580c; cursor:pointer;">
            <label for="envc-allow-fallback" style="cursor:pointer; margin:0;">Respaldo auto si courier sin cobertura</label>
          </div>
        </div>

        <div id="envc-banners" class="envc-banners"></div>

        <div class="envc-table-wrap">
          <table class="envc-table">
            <thead>
              <tr>
                <th style="width:32px; text-align:center;">
                  <input type="checkbox" id="envc-select-all" style="width:15px; height:15px; accent-color:#ea580c; cursor:pointer;">
                </th>
                <th>Pedido / Comercio</th>
                <th>Comuna y Dirección</th>
                <th>Peso Vol. / Tarifable (Kg)</th>
                <th>Courier (Más Económico por defecto)</th>
                <th style="width:110px;">Valor Decl.</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody id="envc-tbody"></tbody>
          </table>
        </div>

        <div class="envc-footer">
          <div id="envc-summary-chips" class="envc-summary-chips"></div>
          <div style="display:flex; align-items:center; gap:0.65rem;">
            <button type="button" class="envc-btn-secondary" id="envc-btn-cancel">Cancelar</button>
            <button type="button" class="envc-btn-primary" id="envc-btn-submit">
              <i class="ri-send-plane-2-fill"></i>
              <span id="envc-btn-submit-label">Crear en Envíame</span>
            </button>
          </div>
        </div>
      </div>

      <div id="envc-progress-view" class="envc-progress-wrap" style="display:none;"></div>
    </div>
  `;

  document.body.appendChild(overlay);

  const closeModal = () => overlay.remove();
  overlay.querySelector('#envc-btn-close').addEventListener('click', closeModal);
  overlay.querySelector('#envc-btn-cancel').addEventListener('click', closeModal);

  const tbody = overlay.querySelector('#envc-tbody');
  const bannersEl = overlay.querySelector('#envc-banners');
  const summaryEl = overlay.querySelector('#envc-summary-chips');
  const submitBtn = overlay.querySelector('#envc-btn-submit');
  const submitLabel = overlay.querySelector('#envc-btn-submit-label');
  const selectAllCb = overlay.querySelector('#envc-select-all');

  function updateSummaryAndBanners() {
    const eligible = state.rows.filter(r => !r.blockReason);
    const blocked = state.rows.filter(r => r.blockReason);
    const selected = eligible.filter(r => r.selected);
    const rmSelected = selected.filter(r => r.isRmCoverage);
    const noNumSelected = selected.filter(r => r.hasAddressNoNumber);

    const banners = [];
    if (blocked.length > 0) {
      banners.push(`
        <div class="envc-banner envc-banner--info">
          <span><i class="ri-shield-check-line"></i> <strong>${blocked.length}</strong> pedido(s) excluidos automáticamente (ya existen en Envíame, son RETIRO o sin configuración Envíame).</span>
        </div>
      `);
    }
    if (rmSelected.length > 0) {
      banners.push(`
        <div class="envc-banner envc-banner--warn">
          <span><i class="ri-alert-line"></i> Hay <strong>${rmSelected.length}</strong> pedido(s) seleccionados en comunas con cobertura <strong>Stocka RM SameDay</strong>. Verifica si realmente deben enviarse a Envíame.</span>
          <button type="button" id="envc-btn-uncheck-rm" class="envc-btn-secondary" style="padding:0.25rem 0.65rem; font-size:0.74rem;">Deseleccionar comunas RM</button>
        </div>
      `);
    }
    if (noNumSelected.length > 0) {
      banners.push(`
        <div class="envc-banner envc-banner--warn">
          <span><i class="ri-map-pin-line"></i> <strong>${noNumSelected.length}</strong> pedido(s) sin numeración explícita en la dirección (ej. sector rural/parcela). Envíame suele crearlos, pero el courier podría pedir ajuste al imprimir etiqueta.</span>
        </div>
      `);
    }
    bannersEl.innerHTML = banners.join('');

    const uncheckRmBtn = bannersEl.querySelector('#envc-btn-uncheck-rm');
    if (uncheckRmBtn) {
      uncheckRmBtn.addEventListener('click', () => {
        state.rows.forEach(r => { if (r.isRmCoverage) r.selected = false; });
        renderTableRows();
      });
    }

    // Resumen por courier y costo neto estimado
    const byCourier = {};
    let totalNet = 0;
    let missingTariffCount = 0;
    for (const r of selected) {
      const chosenOpt = r.courierCalc.options.find(o => o.code === r.chosenCarrierCode);
      const label = CARRIER_META[r.chosenCarrierCode]?.name || r.chosenCarrierCode;
      byCourier[label] = (byCourier[label] || 0) + 1;
      if (chosenOpt && chosenOpt.price) totalNet += chosenOpt.price;
      else missingTariffCount++;
    }

    const courierChips = Object.entries(byCourier)
      .map(([name, cnt]) => {
        const cls = name === 'STARKEN' ? 'envc-pill--green' : (name === 'BLUEXPRESS' ? 'envc-pill--blue' : 'envc-pill--amber');
        return `<span class="envc-pill ${cls}">${cnt} ${name}</span>`;
      })
      .join('');

    summaryEl.innerHTML = `
      <strong>${selected.length} de ${eligible.length} elegibles</strong>
      ${courierChips}
      <span style="color:var(--color-text-muted);">|</span>
      <span>Costo neto est.: <strong style="color:#ea580c;">${fmtCLP(totalNet)}</strong>${missingTariffCount > 0 ? ` <small style="color:#b45309;">(${missingTariffCount} sin tarifa)</small>` : ''}</span>
    `;

    submitBtn.disabled = selected.length === 0;
    submitLabel.textContent = selected.length === 1
      ? 'Crear 1 envío en Envíame'
      : `Crear ${selected.length} envíos en Envíame`;

    selectAllCb.checked = eligible.length > 0 && selected.length === eligible.length;
    selectAllCb.indeterminate = selected.length > 0 && selected.length < eligible.length;
  }

  function renderTableRows() {
    tbody.innerHTML = state.rows.map((r, idx) => {
      const disabledAttr = r.blockReason ? 'disabled' : '';
      const rowCls = r.blockReason ? 'envc-row-disabled' : (r.isRmCoverage ? 'envc-row-rm' : '');

      const volDetail = r.dims.hasCatalogVolume
        ? `Vol: ${r.dims.volumeM3} m³ → <strong>${r.dims.volumetricKg} kg</strong>${r.dims.physicalKg > 0 ? ` · Fís: ${r.dims.physicalKg} kg` : ''}`
        : `<span style="color:#b45309;"><i class="ri-information-line"></i> Sin cubicaje catálogo${r.dims.physicalKg > 0 ? ` (Fís: ${r.dims.physicalKg} kg)` : ''}</span>`;

      const optionsHtml = r.courierCalc.options.map(opt => {
        const isCheapest = opt.code === r.courierCalc.cheapestCode && opt.available;
        const priceTxt = opt.price !== null ? fmtCLP(opt.price) : 'Sin tarifa';
        const disTxt = !opt.enabled ? ' [Inactivo]' : '';
        const star = isCheapest ? '★ ' : '';
        return `<option value="${opt.code}" ${opt.code === r.chosenCarrierCode ? 'selected' : ''} ${!opt.enabled ? 'disabled' : ''}>${star}${opt.label} (${priceTxt})${disTxt}</option>`;
      }).join('');

      const chosenOpt = r.courierCalc.options.find(o => o.code === r.chosenCarrierCode);
      const isOptimal = chosenOpt && chosenOpt.code === r.courierCalc.cheapestCode && chosenOpt.available;
      const courierHint = r.blockReason
        ? ''
        : (r.carrierManual
            ? `<span class="envc-pill envc-pill--blue" style="margin-top:3px;">Manual${!isOptimal && r.courierCalc.ranked[0] ? ` · Más barata: ${r.courierCalc.ranked[0].label} ${fmtCLP(r.courierCalc.ranked[0].price)}` : ''}</span>`
            : (isOptimal ? `<span class="envc-pill envc-pill--green" style="margin-top:3px;">★ Más económico (${r.tariffWeightKg} kg)</span>` : `<span class="envc-pill envc-pill--amber" style="margin-top:3px;">Sin tarifa en tabla</span>`));

      let statusHtml = '';
      if (r.blockReason) {
        statusHtml = `<span class="envc-pill envc-pill--muted" title="${escHtml(r.blockReason)}">${escHtml(r.blockReason)}</span>`;
      } else {
        const tags = [];
        if (r.isRmCoverage) tags.push(`<span class="envc-pill envc-pill--amber" title="Comuna con cobertura Stocka SameDay RM">RM SameDay</span>`);
        if (r.hasAddressNoNumber) tags.push(`<span class="envc-pill envc-pill--amber" title="Dirección sin numeración explícita">Sin N°</span>`);
        if (r.wasZeroPrice) tags.push(`<span class="envc-pill envc-pill--orange" title="Pedido originalmente en $0">Valor $0→Est.</span>`);
        statusHtml = tags.length > 0
          ? `<div style="display:flex; flex-direction:column; gap:2px;">${tags.join('')}</div>`
          : `<span class="envc-pill envc-pill--green"><i class="ri-check-line"></i> Listo</span>`;
      }

      return `
        <tr class="${rowCls}" data-row-idx="${idx}">
          <td style="text-align:center;">
            <input type="checkbox" class="envc-row-cb" data-idx="${idx}" ${r.selected ? 'checked' : ''} ${disabledAttr} style="width:15px; height:15px; accent-color:#ea580c; cursor:${r.blockReason ? 'not-allowed' : 'pointer'};">
          </td>
          <td>
            <div style="font-weight:800; font-family:monospace; color:var(--color-primary);">${escHtml(r.orderNumber)}</div>
            <div style="font-size:0.72rem; color:var(--color-text-muted);">${escHtml(r.comercio)}${r.warehouseCode ? ` · <span style="font-family:monospace;">${escHtml(r.warehouseCode)}</span>` : ''}</div>
          </td>
          <td style="max-width:260px;">
            <div style="font-weight:700;">${escHtml(r.place || 'Sin comuna')}</div>
            <div style="font-size:0.73rem; color:var(--color-text-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escHtml(r.fullAddress)}">${escHtml(r.fullAddress)}</div>
          </td>
          <td>
            <div style="display:flex; align-items:center; gap:0.35rem;">
              <input type="number" class="envc-row-input envc-row-tariff-kg" data-idx="${idx}" value="${r.tariffWeightKg}" min="0.1" max="50" step="0.1" style="width:66px; text-align:right;" ${disabledAttr} title="Peso volumétrico/tarifable usado para elegir el courier más económico">
              <span style="font-size:0.72rem; color:var(--color-text-muted);">kg</span>
            </div>
            <div style="font-size:0.68rem; color:var(--color-text-muted); margin-top:2px;">${volDetail}</div>
          </td>
          <td>
            <select class="envc-row-select ${r.carrierManual ? 'is-manual' : ''}" data-idx="${idx}" ${disabledAttr}>
              ${optionsHtml}
            </select>
            <div>${courierHint}</div>
          </td>
          <td>
            <input type="number" class="envc-row-input envc-row-price" data-idx="${idx}" value="${r.orderPrice}" min="1000" step="1000" style="width:94px; text-align:right;" ${disabledAttr}>
          </td>
          <td>${statusHtml}</td>
        </tr>
      `;
    }).join('');

    // Wire row listeners
    tbody.querySelectorAll('.envc-row-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        const i = Number(cb.dataset.idx);
        state.rows[i].selected = cb.checked;
        updateSummaryAndBanners();
      });
    });

    tbody.querySelectorAll('.envc-row-tariff-kg').forEach(inp => {
      inp.addEventListener('change', () => {
        const i = Number(inp.dataset.idx);
        const val = Math.max(0.1, parseFloat(inp.value) || 1);
        state.rows[i].tariffWeightKg = Number(val.toFixed(2));
        state.rows[i].tariffWeightManual = true;
        recalculateRow(state.rows[i], state);
        renderTableRows();
      });
    });

    tbody.querySelectorAll('.envc-row-select').forEach(sel => {
      sel.addEventListener('change', () => {
        const i = Number(sel.dataset.idx);
        state.rows[i].chosenCarrierCode = sel.value;
        state.rows[i].carrierManual = true;
        renderTableRows();
      });
    });

    tbody.querySelectorAll('.envc-row-price').forEach(inp => {
      inp.addEventListener('change', () => {
        const i = Number(inp.dataset.idx);
        const val = Math.max(1000, Math.round(parseFloat(inp.value) || 10000));
        state.rows[i].orderPrice = val;
        state.rows[i].orderPriceManual = true;
      });
    });

    updateSummaryAndBanners();
  }

  // Wire global controls
  selectAllCb.addEventListener('change', () => {
    state.rows.forEach(r => { if (!r.blockReason) r.selected = selectAllCb.checked; });
    renderTableRows();
  });

  overlay.querySelector('#envc-global-mode').addEventListener('change', (e) => {
    state.globalMode = e.target.value;
    state.rows.forEach(r => {
      r.carrierManual = false;
      recalculateRow(r, state);
    });
    renderTableRows();
  });

  overlay.querySelector('#envc-fallback-vol-kg').addEventListener('change', (e) => {
    state.fallbackVolWeightKg = Math.max(0.1, parseFloat(e.target.value) || 2.0);
    state.rows.forEach(r => {
      if (!r.dims.hasCatalogVolume) r.tariffWeightManual = false;
      recalculateRow(r, state);
    });
    renderTableRows();
  });

  const declModeEl = overlay.querySelector('#envc-declared-weight-mode');
  const customWWrap = overlay.querySelector('#envc-custom-weight-wrap');
  const customWInput = overlay.querySelector('#envc-declared-weight-custom');

  declModeEl.addEventListener('change', () => {
    state.declaredWeightMode = declModeEl.value;
    customWWrap.style.display = state.declaredWeightMode === 'fixed_custom' ? '' : 'none';
    state.rows.forEach(r => recalculateRow(r, state));
  });
  customWInput.addEventListener('change', () => {
    state.declaredWeightCustomKg = Math.max(0.1, parseFloat(customWInput.value) || 1.0);
    state.rows.forEach(r => recalculateRow(r, state));
  });

  overlay.querySelector('#envc-zero-price').addEventListener('change', (e) => {
    state.zeroPriceDefault = Math.max(1000, Math.round(parseFloat(e.target.value) || 100000));
    state.rows.forEach(r => {
      if (r.wasZeroPrice && !r.orderPriceManual) recalculateRow(r, state);
    });
    renderTableRows();
  });

  overlay.querySelector('#envc-n-packages').addEventListener('change', (e) => {
    state.nPackages = Math.max(1, parseInt(e.target.value, 10) || 1);
  });

  overlay.querySelector('#envc-allow-fallback').addEventListener('change', (e) => {
    state.allowFallback = e.target.checked;
  });

  submitBtn.addEventListener('click', () => executeBatchCreation(overlay, state));

  renderTableRows();
}

async function executeBatchCreation(overlay, state) {
  const selectedRows = state.rows.filter(r => !r.blockReason && r.selected);
  if (selectedRows.length === 0) return;

  const configView = overlay.querySelector('#envc-config-view');
  const progressView = overlay.querySelector('#envc-progress-view');
  const closeBtn = overlay.querySelector('#envc-btn-close');

  configView.style.display = 'none';
  progressView.style.display = 'flex';
  closeBtn.disabled = true;

  progressView.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:1rem;">
      <div style="font-weight:800; font-size:0.98rem; display:flex; align-items:center; gap:0.5rem;">
        <i class="ri-loader-4-line" id="envc-prog-spinner" style="color:#ea580c; font-size:1.3rem; display:inline-block; animation:wms-spin 1s linear infinite;"></i>
        <span id="envc-prog-title">Creando ${selectedRows.length} envío(s) en Envíame...</span>
      </div>
      <span id="envc-prog-counter" style="font-family:monospace; font-weight:800; color:#ea580c;">0 / ${selectedRows.length}</span>
    </div>
    <div class="envc-progress-bar-bg">
      <div class="envc-progress-bar-fill" id="envc-prog-bar"></div>
    </div>
    <div class="envc-log-list" id="envc-log-list"></div>
    <div id="envc-done-actions" style="display:none; justify-content:flex-end; gap:0.65rem; padding-top:0.4rem;">
      <button type="button" class="envc-btn-primary" id="envc-btn-finish"><i class="ri-check-double-line"></i> Finalizar y actualizar tabla</button>
    </div>
  `;

  const progTitle = progressView.querySelector('#envc-prog-title');
  const progCounter = progressView.querySelector('#envc-prog-counter');
  const progBar = progressView.querySelector('#envc-prog-bar');
  const progSpinner = progressView.querySelector('#envc-prog-spinner');
  const logList = progressView.querySelector('#envc-log-list');
  const doneActions = progressView.querySelector('#envc-done-actions');

  const appendLog = (html) => {
    const div = document.createElement('div');
    div.innerHTML = html;
    logList.appendChild(div);
    logList.scrollTop = logList.scrollHeight;
  };

  const CHUNK_SIZE = 4;
  const allResults = [];
  let processed = 0;

  for (let i = 0; i < selectedRows.length; i += CHUNK_SIZE) {
    const chunk = selectedRows.slice(i, i + CHUNK_SIZE);
    const itemsPayload = chunk.map(r => {
      const chosenMeta = CARRIER_META[r.chosenCarrierCode] || CARRIER_META.SKN;
      const fallbacks = r.courierCalc.ranked
        .filter(c => c.code !== chosenMeta.code)
        .map(c => ({ carrier_code: c.code, carrier_service: c.service }));

      const volToSend = r.dims.volumeM3 > 0
        ? r.dims.volumeM3
        : Number(Math.max(0.001, r.tariffWeightKg / 250).toFixed(5));

      return {
        order_id: r.orderId,
        carrier_code: chosenMeta.code,
        carrier_service: chosenMeta.service,
        fallback_carriers: fallbacks,
        allow_fallback: state.allowFallback,
        weight_kg: r.declaredWeightKg,
        volume_m3: volToSend,
        n_packages: state.nPackages,
        order_price_override: r.orderPrice,
        place_override: r.place,
        full_address_override: r.fullAddress,
        information_override: r.information || '',
        warehouse_code_override: r.warehouseCode || undefined
      };
    });

    try {
      const { res, json, accessToken: freshToken } = await callCreateEnviameEdge({
        action: 'create_batch',
        items: itemsPayload
      });
      if (freshToken) state.accessToken = freshToken;
      if (!res.ok || !json.success) {
        throw new Error(json.error || `Error HTTP ${res.status}`);
      }

      for (const itemRes of (json.results || [])) {
        allResults.push(itemRes);
        processed++;
        applySingleResultToWmsMemory(itemRes);

        if (itemRes.status === 'created' || itemRes.status === 'created_fallback') {
          const fbBadge = itemRes.status === 'created_fallback' ? ' <span style="color:#d97706;">[RESPALDO]</span>' : '';
          appendLog(`<span style="color:#16a34a;">✔</span> <strong>${escHtml(itemRes.order_number)}</strong> → ID Envíame <strong>${escHtml(itemRes.delivery_id)}</strong> (${escHtml(itemRes.courier)}${itemRes.service ? '/' + escHtml(itemRes.service) : ''})${fbBadge}`);
        } else if (itemRes.status === 'already_exists') {
          appendLog(`<span style="color:#2563eb;">ℹ</span> <strong>${escHtml(itemRes.order_number)}</strong> → Ya existía en Envíame (ID <strong>${escHtml(itemRes.delivery_id)}</strong>), vinculado al WMS.`);
        } else if (itemRes.status === 'skipped') {
          appendLog(`<span style="color:#64748b;">↷</span> <strong>${escHtml(itemRes.order_number)}</strong> → Omitido: ${escHtml(itemRes.reason || '')}`);
        } else {
          appendLog(`<span style="color:#dc2626;">✖</span> <strong>${escHtml(itemRes.order_number || itemRes.order_id)}</strong> → Error: ${escHtml(itemRes.error || 'Desconocido')}`);
        }
      }
    } catch (chunkErr) {
      for (const r of chunk) {
        processed++;
        allResults.push({ order_id: r.orderId, order_number: r.orderNumber, status: 'failed', error: chunkErr.message });
        appendLog(`<span style="color:#dc2626;">✖</span> <strong>${escHtml(r.orderNumber)}</strong> → Error de red/servidor: ${escHtml(chunkErr.message)}`);
      }
    }

    const pct = Math.min(100, Math.round((processed / selectedRows.length) * 100));
    progCounter.textContent = `${processed} / ${selectedRows.length}`;
    progBar.style.width = `${pct}%`;
  }

  const createdCnt = allResults.filter(r => r.status === 'created' || r.status === 'created_fallback').length;
  const existsCnt = allResults.filter(r => r.status === 'already_exists').length;
  const failedCnt = allResults.filter(r => r.status === 'failed').length;

  progSpinner.style.animation = 'none';
  progSpinner.className = failedCnt === 0 ? 'ri-checkbox-circle-fill' : 'ri-alert-fill';
  progSpinner.style.color = failedCnt === 0 ? '#16a34a' : '#d97706';
  progTitle.textContent = `Proceso finalizado: ${createdCnt} creados${existsCnt ? ` · ${existsCnt} ya existían` : ''}${failedCnt ? ` · ${failedCnt} con error` : ''}`;
  closeBtn.disabled = false;
  doneActions.style.display = 'flex';

  const finishAndRefresh = () => {
    overlay.remove();
    // Desmarcar pedidos creados/vinculados exitosamente
    if (window.wmsSelectedOrderIds instanceof Set) {
      allResults.forEach(r => {
        if (['created', 'created_fallback', 'already_exists'].includes(r.status)) {
          window.wmsSelectedOrderIds.delete(r.order_id);
        }
      });
    }
    if (typeof window.updateWmsBulkActionsBar === 'function') {
      try { window.updateWmsBulkActionsBar(); } catch { /* ignore */ }
    }
    if (typeof window.refreshWmsOrders === 'function') {
      window.refreshWmsOrders(null, 'filtered');
    } else if (typeof window.renderOrdersTable === 'function') {
      window.renderOrdersTable();
    }
  };

  progressView.querySelector('#envc-btn-finish').addEventListener('click', finishAndRefresh);
  closeBtn.onclick = finishAndRefresh;
}

function applySingleResultToWmsMemory(itemRes) {
  if (!itemRes || !itemRes.order_id || !['created', 'created_fallback', 'already_exists'].includes(itemRes.status)) return;

  if (Array.isArray(window.loadedOrders)) {
    const localOrd = window.loadedOrders.find(o => String(o.id) === String(itemRes.order_id));
    if (localOrd) {
      if (itemRes.delivery_id) localOrd.enviame_delivery_id = String(itemRes.delivery_id);
      if (itemRes.status_name) localOrd.enviame_status = itemRes.status_name;
      if (itemRes.courier) localOrd.courier = itemRes.courier;
      if (itemRes.operador) localOrd.operador = itemRes.operador;
      if (itemRes.tracking_number) localOrd.tracking_number = itemRes.tracking_number;
      if (itemRes.tracking_url) localOrd.tracking_url = itemRes.tracking_url;
      if (itemRes.label_url) localOrd.label_url = itemRes.label_url;
      if (typeof window.clearSingleOrderWmsCache === 'function') {
        window.clearSingleOrderWmsCache(localOrd);
      }
    }
  }

  if (itemRes.unifiedShipment && Array.isArray(window.loadedShipments)) {
    const uid = itemRes.unifiedShipment.id;
    const idx = window.loadedShipments.findIndex(s => s && s.id === uid);
    if (idx !== -1) window.loadedShipments[idx] = { ...itemRes.unifiedShipment };
    else window.loadedShipments.unshift({ ...itemRes.unifiedShipment });
  }
}
