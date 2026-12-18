/**
 * ============================================================================
 * WMS STOCKA — Dashboard Admin 2.0: Módulo de Comparativa por Mes Calendario
 * Archivo: js/admin_dashboard_monthly.js
 * ============================================================================
 * Provee analítica comparativa por mes calendario (Ene, Feb, ..., Dic):
 *  - Total pedidos procesados, unidades, ritmo diario y proyección de cierre
 *  - Comparativa directa Mes A vs Mes B seleccionable
 *  - Evolución mensual por Courier, Plataforma/Canal, Top Comercios y Sucursal
 *  - Toggle Volumen (#) vs Participación (% Mix 100%)
 *  - Matriz ejecutiva Comercio × Mes Calendario con buscador y ordenamiento
 * ============================================================================
 */

import supabase from './supabase.js';

const AD2M_TIMEZONE = 'America/Santiago';
const AD2M_CACHE_TTL_MS = 300000; // 5 minutos
const AD2M_MONTH_SHORT = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
const AD2M_MONTH_FULL = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

const AD2M_COURIER_META = {
  optiroute: { label: 'Stocka X / Optiroute', color: '#8b5cf6' },
  bluex:     { label: 'Blue Express / Envíame', color: '#2563eb' },
  alpha:     { label: 'Alpha Group (RM)', color: '#0ea5e9' },
  meli:      { label: 'Mercado Envíos / Flex', color: '#eab308' },
  starken:   { label: 'Starken / Chilexpress', color: '#f97316' },
  retiro:    { label: 'Retiro en Sucursal', color: '#10b981' },
  other:     { label: 'Otros / Marketplaces', color: '#64748b' }
};

const AD2M_BRANCH_META = {
  NUNOA:    { label: 'Sucursal Ñuñoa', color: '#2563eb' },
  LA_REINA: { label: 'Sucursal La Reina', color: '#8b5cf6' },
  RECOLETA: { label: 'Sucursal Recoleta', color: '#10b981' },
  CENTRAL:  { label: 'Hub Bodega Central', color: '#f59e0b' },
  OTHER:    { label: 'Sin asignar / Otra', color: '#64748b' }
};

const AD2M_PALETTE = [
  '#2563eb', '#10b981', '#8b5cf6', '#f59e0b', '#0ea5e9',
  '#ef4444', '#ec4899', '#14b8a6', '#6366f1', '#64748b'
];

const ad2mCache = new Map();
const ad2mCharts = {};

export const ad2MonthlyState = {
  horizon: '6',          // '6' | '12' | 'ytd' | '18'
  monthA: '',            // 'YYYY-MM'
  monthB: '',            // 'YYYY-MM'
  shareMode: 'count',    // 'count' | 'pct'
  totalLineMode: 'units',// 'units' | 'daily'
  merchantChartType: 'line', // 'line' | 'bar'
  matrixSearch: '',
  matrixSort: 'monthA_desc', // 'monthA_desc' | 'total_desc' | 'growth_desc' | 'drop_desc'
  data: null,
  source: '',
  truncated: false,
  loadMs: 0,
  isLoading: false,
  reqSeq: 0
};

// ============================================================================
// HELPERS
// ============================================================================

function mEsc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function mFmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('es-CL');
}

function mFmtDec(n, dec = 1) {
  return (Number(n) || 0).toLocaleString('es-CL', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  });
}

function mChileNowParts() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: AD2M_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const parts = fmt.formatToParts(new Date());
  const map = {};
  parts.forEach(p => { if (p.type !== 'literal') map[p.type] = p.value; });
  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    ym: `${map.year}-${map.month}`
  };
}

function mFmtYmShort(ym, isCurrent = false) {
  if (!ym || ym.length < 7) return ym || '';
  const yy = ym.slice(2, 4);
  const mm = parseInt(ym.slice(5, 7), 10) - 1;
  return `${AD2M_MONTH_SHORT[mm] || mm + 1} ${yy}${isCurrent ? '*' : ''}`;
}

function mFmtYmFull(ym, isCurrent = false) {
  if (!ym || ym.length < 7) return ym || '';
  const yyyy = ym.slice(0, 4);
  const mm = parseInt(ym.slice(5, 7), 10) - 1;
  return `${AD2M_MONTH_FULL[mm] || mm + 1} ${yyyy}${isCurrent ? ' (en curso)' : ''}`;
}

function mDeltaBadge(curr, prev) {
  const c = Number(curr) || 0;
  const p = Number(prev) || 0;
  if (p === 0 && c === 0) return '<span class="ad2-pill ad2-pill-neutral">0%</span>';
  if (p === 0) return '<span class="ad2-pill ad2-pill-primary">Nuevo</span>';
  const pct = ((c - p) / p) * 100;
  if (Math.abs(pct) < 0.1) return '<span class="ad2-pill ad2-pill-neutral">0,0%</span>';
  const up = pct > 0;
  return `<span class="ad2-pill ${up ? 'ad2-pill-success' : 'ad2-pill-danger'} ad2-tabular">${up ? '+' : ''}${pct.toFixed(1).replace('.', ',')}%</span>`;
}

function mResolveMonthsCount(horizon) {
  if (horizon === 'ytd') {
    const now = mChileNowParts();
    return Math.max(2, now.month);
  }
  const n = parseInt(horizon, 10);
  return Number.isFinite(n) ? Math.max(2, Math.min(24, n)) : 6;
}

function mGetTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  return {
    isDark,
    text: isDark ? '#f8fafc' : '#0f172a',
    muted: isDark ? '#94a3b8' : '#475569',
    grid: isDark ? 'rgba(148, 163, 184, 0.14)' : 'rgba(148, 163, 184, 0.22)',
    tooltipBg: isDark ? '#1e293b' : '#0f172a',
    tooltipBorder: isDark ? '#334155' : '#1e293b'
  };
}

export function clearMonthlyCache() {
  ad2mCache.clear();
}

export function destroyMonthlyCharts() {
  Object.keys(ad2mCharts).forEach(k => {
    try {
      if (ad2mCharts[k] && typeof ad2mCharts[k].destroy === 'function') {
        ad2mCharts[k].destroy();
      }
    } catch (_) {}
    delete ad2mCharts[k];
  });
}

// ============================================================================
// DATA FETCH (RPC SERVER-SIDE + FALLBACK PAGINADO SI NO EXISTE EL SQL AÚN)
// ============================================================================

function mShiftMonthYm(baseYear, baseMonth, deltaMonths) {
  const d = new Date(Date.UTC(baseYear, (baseMonth - 1) + deltaMonths, 15));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const daysInMonth = new Date(Date.UTC(y, d.getUTCMonth() + 1, 0)).getUTCDate();
  return { ym: `${y}-${m}`, daysInMonth };
}

function mClassifyStage(st, wmsSt) {
  if (['cancelado', 'anulado'].includes(st) || ['cancelado', 'anulado'].includes(wmsSt)) return 'cancelled';
  if (['entregado', 'retirado'].includes(st) || wmsSt === 'entregado') return 'delivered';
  if (['despachado', 'en tránsito', 'en transito'].includes(st) || wmsSt === 'despachado') return 'dispatched';
  if (['preparado', 'listo para retiro'].includes(st) || ['pickeado', 'listo para retiro'].includes(wmsSt)) return 'ready';
  if (['en preparación', 'en preparacion'].includes(st) || ['en preparación', 'en preparacion'].includes(wmsSt)) return 'in_prep';
  return 'to_process';
}

function mClassifyCourier(cText) {
  if (/optiroute|stocka\s*x|flota|reparto|sameday|same day|nextday|next day/.test(cText)) return 'optiroute';
  if (/alpha/.test(cText)) return 'alpha';
  if (/blue|\bbx\b|enviame|envíame/.test(cText)) return 'bluex';
  if (/mercado|meli|flex|urbano/.test(cText)) return 'meli';
  if (/starken|chilexpress|correos/.test(cText)) return 'starken';
  if (/retiro|sucursal|pickup|pick up|tienda/.test(cText)) return 'retiro';
  return 'other';
}

function mClassifyChannel(platText) {
  if (/shopify/.test(platText)) return 'Shopify';
  if (/mercado|meli/.test(platText)) return 'Mercado Libre';
  if (/woocommerce|\bwoo\b/.test(platText)) return 'WooCommerce';
  if (/falabella/.test(platText)) return 'Falabella';
  if (/paris/.test(platText)) return 'Paris';
  if (/jumpseller/.test(platText)) return 'Jumpseller';
  if (/walmart/.test(platText)) return 'Walmart';
  if (/ripley/.test(platText)) return 'Ripley';
  if (/tiendanube/.test(platText)) return 'Tiendanube';
  if (/manual|inversa|li-|pos-|vta-|punto de venta/.test(platText)) return 'Manual / POS';
  return 'Otros';
}

function mClassifyBranch(raw) {
  const n = String(raw || '').toLowerCase();
  if (n.includes('ñuñoa') || n.includes('nunoa')) return 'NUNOA';
  if (n.includes('reina')) return 'LA_REINA';
  if (n.includes('recoleta')) return 'RECOLETA';
  if (n.includes('central') || n.includes('hub')) return 'CENTRAL';
  return 'OTHER';
}

async function fetchMonthlyData(monthsCount, comercio, branch) {
  const isDemo = typeof window.isDemoMode === 'function' && window.isDemoMode();

  // 1. Intentar RPC server-side (sin tope de filas, rápido)
  if (!isDemo && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('get_admin_dashboard_v2_monthly_comparison', {
        p_months: monthsCount,
        p_comercio: comercio || null,
        p_branch: branch || 'ALL'
      });
      if (!error && data && Array.isArray(data.months)) {
        return { data, source: 'rpc', truncated: false };
      }
    } catch (rpcErr) {
      console.warn('[AdminDashboardMonthly] RPC mensual no disponible, usando fallback paginado:', rpcErr?.message || rpcErr);
    }
  }

  // 2. Fallback paginado (hasta 15.000 órdenes)
  const nowCl = mChileNowParts();
  const gridMonths = [];
  for (let i = monthsCount - 1; i >= 0; i--) {
    const info = mShiftMonthYm(nowCl.year, nowCl.month, -i);
    gridMonths.push({
      ym: info.ym,
      days_in_month: info.daysInMonth,
      elapsed_days: i === 0 ? Math.max(1, nowCl.day) : info.daysInMonth,
      is_current: i === 0,
      orders: 0,
      units: 0,
      delivered: 0,
      dispatched: 0,
      active_orders: 0,
      active_merchants: 0,
      cancelled: 0,
      _merchSet: new Set()
    });
  }
  const monthByYm = new Map(gridMonths.map(m => [m.ym, m]));
  const startIso = `${gridMonths[0].ym}-01T02:00:00.000Z`;

  const cols = 'status, estado_wms, created_at, cantidad, comercio, courier, operador, shipping_method, categoria_entrega, external_platform, origen, sucursal_pickeo, external_order_number';
  const rows = [];
  let truncated = false;
  for (let page = 0; page < 15; page++) {
    let q = supabase
      .from('orders')
      .select(cols)
      .gte('created_at', startIso)
      .order('created_at', { ascending: false })
      .range(page * 1000, page * 1000 + 999);
    if (comercio) q = q.eq('comercio', comercio);
    const { data, error } = await q;
    if (error) break;
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < 1000) break;
    if (page === 14) truncated = true;
  }

  const ymFmt = new Intl.DateTimeFormat('en-CA', { timeZone: AD2M_TIMEZONE, year: 'numeric', month: '2-digit' });
  const courierAcc = new Map();
  const channelAcc = new Map();
  const branchAcc = new Map();
  const merchantTotals = new Map();
  const merchantMonthlyAcc = new Map();

  for (const o of rows) {
    const dt = new Date(o.created_at);
    if (isNaN(dt.getTime())) continue;
    const ym = ymFmt.format(dt).slice(0, 7);
    const mSlot = monthByYm.get(ym);
    if (!mSlot) continue;

    const bKey = mClassifyBranch(o.sucursal_pickeo);
    if (branch && branch !== 'ALL' && bKey !== branch) continue;

    const st = String(o.status || '').toLowerCase().trim();
    const wmsSt = String(o.estado_wms || '').toLowerCase().trim();
    const stage = mClassifyStage(st, wmsSt);
    if (stage === 'cancelled') {
      mSlot.cancelled++;
      continue;
    }

    const qty = Math.max(1, Number(o.cantidad) || 1);
    const commRaw = String(o.comercio || '').trim() || 'Sin Comercio';
    const commNorm = commRaw.toUpperCase();

    mSlot.orders++;
    mSlot.units += qty;
    mSlot._merchSet.add(commNorm);
    if (stage === 'delivered') mSlot.delivered++;
    else if (stage === 'dispatched') mSlot.dispatched++;
    else mSlot.active_orders++;

    const cText = `${o.courier || ''} ${o.operador || ''} ${o.shipping_method || ''} ${o.categoria_entrega || ''} ${o.external_platform || ''} ${o.origen || ''}`.toLowerCase();
    const platText = `${o.external_platform || ''} ${o.origen || ''} ${o.external_order_number || ''}`.toLowerCase();

    const ck = mClassifyCourier(cText);
    const cMapKey = `${ym}|${ck}`;
    if (!courierAcc.has(cMapKey)) courierAcc.set(cMapKey, { ym, key: ck, orders: 0, delivered: 0 });
    const cObj = courierAcc.get(cMapKey);
    cObj.orders++;
    if (stage === 'delivered') cObj.delivered++;

    const ch = mClassifyChannel(platText);
    const chKey = `${ym}|${ch}`;
    if (!channelAcc.has(chKey)) channelAcc.set(chKey, { ym, channel: ch, orders: 0 });
    channelAcc.get(chKey).orders++;

    const bMapKey = `${ym}|${bKey}`;
    if (!branchAcc.has(bMapKey)) branchAcc.set(bMapKey, { ym, branch: bKey, orders: 0 });
    branchAcc.get(bMapKey).orders++;

    if (!merchantTotals.has(commNorm)) {
      merchantTotals.set(commNorm, { norm: commNorm, comercio: commRaw, total_orders: 0, total_units: 0 });
    }
    const mt = merchantTotals.get(commNorm);
    mt.total_orders++;
    mt.total_units += qty;

    const mmKey = `${ym}|${commNorm}`;
    if (!merchantMonthlyAcc.has(mmKey)) merchantMonthlyAcc.set(mmKey, { ym, norm: commNorm, orders: 0, units: 0 });
    const mmo = merchantMonthlyAcc.get(mmKey);
    mmo.orders++;
    mmo.units += qty;
  }

  const topMerchants = Array.from(merchantTotals.values())
    .sort((a, b) => b.total_orders - a.total_orders)
    .slice(0, 40);
  const topNormMap = new Map(topMerchants.map(t => [t.norm, t.comercio]));

  const byMerchantMonth = [];
  merchantMonthlyAcc.forEach(v => {
    const display = topNormMap.get(v.norm);
    if (display) byMerchantMonth.push({ ym: v.ym, comercio: display, orders: v.orders, units: v.units });
  });

  const cleanMonths = gridMonths.map(({ _merchSet, ...rest }) => ({
    ...rest,
    active_merchants: _merchSet.size
  }));

  return {
    data: {
      months_requested: monthsCount,
      current_ym: nowCl.ym,
      days_elapsed_current: Math.max(1, nowCl.day),
      days_in_current_month: cleanMonths[cleanMonths.length - 1]?.days_in_month || 30,
      months: cleanMonths,
      by_courier_month: Array.from(courierAcc.values()),
      by_channel_month: Array.from(channelAcc.values()),
      by_branch_month: Array.from(branchAcc.values()),
      top_merchants: topMerchants.map(({ norm, ...rest }) => rest),
      by_merchant_month: byMerchantMonth
    },
    source: 'paginated',
    truncated
  };
}

// ============================================================================
// CARGA Y RENDERIZADO PRINCIPAL DE LA PESTAÑA
// ============================================================================

export async function loadAndRenderMonthlyTab(container, { branch = 'ALL', comercio = '', force = false } = {}) {
  if (!container) return;
  const monthsCount = mResolveMonthsCount(ad2MonthlyState.horizon);
  const cacheKey = `${monthsCount}|${branch}|${comercio}`;

  const cached = !force ? ad2mCache.get(cacheKey) : null;
  if (cached && (Date.now() - cached.ts) < AD2M_CACHE_TTL_MS) {
    ad2MonthlyState.data = cached.data;
    ad2MonthlyState.source = cached.source;
    ad2MonthlyState.truncated = cached.truncated;
    ad2MonthlyState.loadMs = cached.loadMs;
    ensureSelectedCompareMonths();
    renderMonthlyView(container);
    return;
  }

  const seq = ++ad2MonthlyState.reqSeq;
  ad2MonthlyState.isLoading = true;
  destroyMonthlyCharts();

  container.innerHTML = `
    <div class="ad2-skeleton-grid" style="margin-bottom: 1rem;">
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
    </div>
    <div class="ad2-panel" style="padding: 2.2rem; text-align: center; color: var(--color-text-muted);">
      <i class="ri-loader-4-line ri-spin" style="font-size: 1.5rem; color: var(--color-primary);"></i>
      <div style="margin-top: 0.45rem; font-size: 0.85rem; font-weight: 600;">Calculando comparativa por mes calendario (${monthsCount} meses)...</div>
    </div>
  `;

  try {
    const t0 = performance.now();
    const res = await fetchMonthlyData(monthsCount, comercio, branch);
    if (seq !== ad2MonthlyState.reqSeq) return;

    const loadMs = Math.round(performance.now() - t0);
    ad2mCache.set(cacheKey, { ts: Date.now(), ...res, loadMs });

    ad2MonthlyState.data = res.data;
    ad2MonthlyState.source = res.source;
    ad2MonthlyState.truncated = res.truncated;
    ad2MonthlyState.loadMs = loadMs;

    ensureSelectedCompareMonths();
    renderMonthlyView(container);
  } catch (err) {
    console.error('[AdminDashboardMonthly] Error cargando comparativa mensual:', err);
    if (seq === ad2MonthlyState.reqSeq) {
      container.innerHTML = `
        <div class="ad2-panel" style="padding: 2rem; text-align: center;">
          <i class="ri-error-warning-line" style="font-size: 2rem; color: var(--color-danger);"></i>
          <h4 style="margin: 0.5rem 0 0.25rem;">Error al calcular la comparativa mensual</h4>
          <p style="margin: 0 0 1rem; font-size: 0.82rem; color: var(--color-text-muted);">${mEsc(err.message || 'Error inesperado')}</p>
          <button type="button" class="btn btn-primary btn-sm" onclick="window.ad2MonthlyReload(true)">Reintentar</button>
        </div>
      `;
    }
  } finally {
    ad2MonthlyState.isLoading = false;
  }
}

function ensureSelectedCompareMonths() {
  const months = ad2MonthlyState.data?.months || [];
  if (months.length === 0) return;
  const ymList = months.map(m => m.ym);

  if (!ad2MonthlyState.monthA || !ymList.includes(ad2MonthlyState.monthA)) {
    ad2MonthlyState.monthA = ymList[ymList.length - 1];
  }
  if (!ad2MonthlyState.monthB || !ymList.includes(ad2MonthlyState.monthB) || ad2MonthlyState.monthB === ad2MonthlyState.monthA) {
    const idxA = ymList.indexOf(ad2MonthlyState.monthA);
    ad2MonthlyState.monthB = idxA > 0 ? ymList[idxA - 1] : (ymList.length > 1 ? ymList[ymList.length - 2] : ymList[0]);
  }
}

// ============================================================================
// CONSTRUCCIÓN DE HTML + MATRIZ
// ============================================================================

export function renderMonthlyView(container) {
  if (!container || !ad2MonthlyState.data) return;
  destroyMonthlyCharts();

  const d = ad2MonthlyState.data;
  const months = d.months || [];
  if (months.length === 0) {
    container.innerHTML = '<div class="ad2-panel"><div class="ad2-empty">No hay datos de órdenes para el rango de meses seleccionado.</div></div>';
    return;
  }

  const mMap = new Map(months.map(m => [m.ym, m]));
  const mA = mMap.get(ad2MonthlyState.monthA) || months[months.length - 1];
  const mB = mMap.get(ad2MonthlyState.monthB) || months[Math.max(0, months.length - 2)];

  const dailyRateA = mA.elapsed_days > 0 ? (mA.orders / mA.elapsed_days) : 0;
  const dailyRateB = mB.elapsed_days > 0 ? (mB.orders / mB.elapsed_days) : 0;
  const projectedA = mA.is_current && mA.elapsed_days > 0
    ? Math.round((mA.orders / mA.elapsed_days) * mA.days_in_month)
    : null;

  const avgUdsPerOrderA = mA.orders > 0 ? (mA.units / mA.orders) : 0;
  const closeRateA = mA.orders > 0 ? (((mA.delivered + mA.dispatched) / mA.orders) * 100) : 0;

  const totalRangeOrders = months.reduce((a, m) => a + (m.orders || 0), 0);
  const fullMonths = months.filter(m => !m.is_current && m.orders > 0);
  const avgMonthlyOrders = fullMonths.length > 0
    ? Math.round(fullMonths.reduce((a, m) => a + m.orders, 0) / fullMonths.length)
    : Math.round(totalRangeOrders / Math.max(1, months.length));
  const bestMonth = [...months].sort((a, b) => (b.orders || 0) - (a.orders || 0))[0];

  const monthsDesc = [...months].reverse();
  const hasTwoClosed = months.filter(m => !m.is_current).length >= 2;

  // Preparar comparativas Mes A vs Mes B por Courier y por Plataforma
  const courierAB = buildCourierComparisonRows(d.by_courier_month || [], mA.ym, mB.ym, mA.orders);
  const channelAB = buildChannelComparisonRows(d.by_channel_month || [], mA.ym, mB.ym, mA.orders);
  const branchAB = buildBranchComparisonRows(d.by_branch_month || [], mA.ym, mB.ym, mA.orders);

  container.innerHTML = `
    <!-- Barra de Controles de Comparativa Mensual -->
    <div class="ad2-monthly-controls">
      <div class="ad2-monthly-group">
        <span class="ad2-pill ${ad2MonthlyState.source === 'rpc' ? 'ad2-pill-success' : 'ad2-pill-warning'}">
          <i class="ri-calendar-2-line"></i> ${ad2MonthlyState.source === 'rpc' ? `RPC Mensual (${ad2MonthlyState.loadMs} ms)` : 'Fallback Paginado (15k)'}
        </span>

        <select class="ad2-select" style="height: 32px;" onchange="window.ad2MonthlySetHorizon(this.value)" title="Cantidad de meses calendario">
          <option value="6" ${ad2MonthlyState.horizon === '6' ? 'selected' : ''}>Últimos 6 meses</option>
          <option value="12" ${ad2MonthlyState.horizon === '12' ? 'selected' : ''}>Últimos 12 meses</option>
          <option value="ytd" ${ad2MonthlyState.horizon === 'ytd' ? 'selected' : ''}>Año actual (Ene–Hoy)</option>
          <option value="18" ${ad2MonthlyState.horizon === '18' ? 'selected' : ''}>Últimos 18 meses</option>
        </select>

        <span style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); margin-left: 0.25rem;">Comparar:</span>
        <select class="ad2-select" style="height: 32px;" onchange="window.ad2MonthlySetCompare('A', this.value)" title="Mes principal (A)">
          ${monthsDesc.map(m => `<option value="${m.ym}" ${m.ym === mA.ym ? 'selected' : ''}>${mFmtYmFull(m.ym, m.is_current)}</option>`).join('')}
        </select>
        <span style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted);">vs</span>
        <select class="ad2-select" style="height: 32px;" onchange="window.ad2MonthlySetCompare('B', this.value)" title="Mes de referencia (B)">
          ${monthsDesc.map(m => `<option value="${m.ym}" ${m.ym === mB.ym ? 'selected' : ''}>${mFmtYmFull(m.ym, m.is_current)}</option>`).join('')}
        </select>

        ${hasTwoClosed ? `
          <button type="button" class="btn btn-outline btn-sm" style="height: 32px; font-size: 0.72rem; padding: 0 0.6rem; font-weight: 700;" onclick="window.ad2MonthlySelectLastTwoClosed()" title="Comparar los últimos 2 meses calendario cerrados completos">
            2 meses cerrados
          </button>
        ` : ''}
      </div>

      <div class="ad2-monthly-group">
        <span style="font-size: 0.72rem; color: var(--color-text-muted); font-weight: 600;">Desgloses:</span>
        <div class="ad2-seg-group">
          <button type="button" class="ad2-seg-btn ${ad2MonthlyState.shareMode === 'count' ? 'active' : ''}" onclick="window.ad2MonthlySetShareMode('count')">Volumen (#)</button>
          <button type="button" class="ad2-seg-btn ${ad2MonthlyState.shareMode === 'pct' ? 'active' : ''}" onclick="window.ad2MonthlySetShareMode('pct')">Mix (%)</button>
        </div>
      </div>
    </div>

    ${ad2MonthlyState.source !== 'rpc' ? `
      <div class="ad2-action-strip" style="border-left: 3px solid var(--color-warning);">
        <i class="ri-information-line" style="color: var(--color-warning); font-size: 1.05rem;"></i>
        <span style="font-size: 0.78rem;">
          Mostrando vista paginada (tope 15.000 órdenes). Para histórico mensual completo sin límite y carga instantánea, ejecuta <code>supabase_schema_admin_dashboard_v2_monthly.sql</code> en Supabase SQL Editor.
        </span>
      </div>
    ` : ''}

    <!-- Fila 1: 4 KPIs Comparativos Mes A vs Mes B -->
    <section class="ad2-kpi-grid-4">
      <div class="ad2-kpi-card" style="--ad2-tone: var(--color-primary);">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-shopping-bag-3-line" style="color: var(--color-primary);"></i> Pedidos ${mFmtYmShort(mA.ym, mA.is_current)}</span>
          ${mDeltaBadge(mA.orders, mB.orders)}
        </div>
        <div class="ad2-kpi-value ad2-tabular">${mFmtInt(mA.orders)}</div>
        <div class="ad2-kpi-sub">
          <span>vs ${mFmtYmShort(mB.ym)}: <strong>${mFmtInt(mB.orders)}</strong></span>
          <span>${mFmtDec(dailyRateA, 1)} ped/día ${mA.is_current && projectedA ? `· <strong style="color: var(--color-primary);">Proy. ~${mFmtInt(projectedA)}</strong>` : `(vs ${mFmtDec(dailyRateB, 1)}/d)`}</span>
        </div>
      </div>

      <div class="ad2-kpi-card" style="--ad2-tone: #7c3aed;">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-stack-line" style="color: #7c3aed;"></i> Unidades ${mFmtYmShort(mA.ym, mA.is_current)}</span>
          ${mDeltaBadge(mA.units, mB.units)}
        </div>
        <div class="ad2-kpi-value ad2-tabular">${mFmtInt(mA.units)}</div>
        <div class="ad2-kpi-sub">
          <span>vs ${mFmtYmShort(mB.ym)}: <strong>${mFmtInt(mB.units)}</strong></span>
          <span>Prom: <strong>${mFmtDec(avgUdsPerOrderA, 2)}</strong> uds/ped</span>
        </div>
      </div>

      <div class="ad2-kpi-card" style="--ad2-tone: var(--color-success);">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-store-3-line" style="color: var(--color-success);"></i> Comercios Activos (${mFmtYmShort(mA.ym)})</span>
          ${mDeltaBadge(mA.active_merchants, mB.active_merchants)}
        </div>
        <div class="ad2-kpi-value ad2-tabular">${mFmtInt(mA.active_merchants)}</div>
        <div class="ad2-kpi-sub">
          <span>Avance despacho: <strong style="color: var(--color-success);">${mFmtDec(closeRateA, 1)}%</strong></span>
          <span>Cancelados: <strong>${mFmtInt(mA.cancelled)}</strong></span>
        </div>
      </div>

      <div class="ad2-kpi-card" style="--ad2-tone: #0ea5e9;">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-trophy-line" style="color: #0ea5e9;"></i> Mejor Mes del Rango</span>
          <span class="ad2-pill ad2-pill-primary">${mFmtYmShort(bestMonth.ym, bestMonth.is_current)}</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular">${mFmtInt(bestMonth.orders)}</div>
        <div class="ad2-kpi-sub">
          <span>Prom. mensual: <strong>${mFmtInt(avgMonthlyOrders)}</strong></span>
          <span>Total ${months.length}m: <strong>${mFmtInt(totalRangeOrders)}</strong></span>
        </div>
      </div>
    </section>

    <!-- Fila 2: Gráfica Maestra Total Pedidos por Mes Calendario -->
    <section class="ad2-panel">
      <div class="ad2-panel-head">
        <div>
          <h3 class="ad2-panel-title"><i class="ri-bar-chart-grouped-line" style="color: var(--color-primary);"></i> Total Pedidos Procesados por Mes Calendario</h3>
          <p class="ad2-panel-sub">Desglose mensual de entregados, en tránsito, en cola${months.some(m => m.is_current) ? ' y proyección lineal al cierre del mes en curso (*)' : ''}</p>
        </div>
        <div class="ad2-seg-group">
          <button type="button" class="ad2-seg-btn ${ad2MonthlyState.totalLineMode === 'units' ? 'active' : ''}" onclick="window.ad2MonthlySetTotalLine('units')">Línea: Unidades</button>
          <button type="button" class="ad2-seg-btn ${ad2MonthlyState.totalLineMode === 'daily' ? 'active' : ''}" onclick="window.ad2MonthlySetTotalLine('daily')">Línea: Ped/Día</button>
        </div>
      </div>
      <div class="ad2-panel-body">
        <div class="ad2-chart-box-lg"><canvas id="ad2-chart-m-total"></canvas></div>
      </div>
    </section>

    <!-- Fila 3: Comparativa Mensual por Courier y por Plataforma -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-truck-line" style="color: var(--color-primary);"></i> Comparativa Mensual por Courier</h3>
            <p class="ad2-panel-sub">${ad2MonthlyState.shareMode === 'pct' ? 'Participación porcentual (% Mix 100%)' : 'Volumen de pedidos'} por operador logístico mes a mes</p>
          </div>
          <span class="ad2-pill ad2-pill-neutral">${mFmtYmShort(mA.ym)} vs ${mFmtYmShort(mB.ym)}</span>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box"><canvas id="ad2-chart-m-couriers"></canvas></div>
          <div class="ad2-subbox" style="padding: 0.45rem 0.65rem;">
            <table class="ad2-mini-table">
              <thead>
                <tr>
                  <th>Courier</th>
                  <th class="num">${mFmtYmShort(mA.ym, mA.is_current)}</th>
                  <th class="num">${mFmtYmShort(mB.ym, mB.is_current)}</th>
                  <th class="num">Var. %</th>
                  <th class="num">Share A</th>
                </tr>
              </thead>
              <tbody>
                ${courierAB.map(r => `
                  <tr>
                    <td style="font-weight: 700;">
                      <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${r.color};margin-right:0.35rem;"></span>${mEsc(r.label)}
                    </td>
                    <td class="num"><strong>${mFmtInt(r.a)}</strong></td>
                    <td class="num" style="color: var(--color-text-muted);">${mFmtInt(r.b)}</td>
                    <td class="num">${mDeltaBadge(r.a, r.b)}</td>
                    <td class="num" style="color: var(--color-text-muted);">${mFmtDec(r.shareA, 1)}%</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-shopping-cart-2-line" style="color: #7c3aed;"></i> Comparativa Mensual por Plataforma / Canal</h3>
            <p class="ad2-panel-sub">${ad2MonthlyState.shareMode === 'pct' ? 'Participación porcentual (% Mix 100%)' : 'Volumen de pedidos'} por origen de venta mes a mes</p>
          </div>
          <span class="ad2-pill ad2-pill-neutral">${mFmtYmShort(mA.ym)} vs ${mFmtYmShort(mB.ym)}</span>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box"><canvas id="ad2-chart-m-channels"></canvas></div>
          <div class="ad2-subbox" style="padding: 0.45rem 0.65rem;">
            <table class="ad2-mini-table">
              <thead>
                <tr>
                  <th>Plataforma</th>
                  <th class="num">${mFmtYmShort(mA.ym, mA.is_current)}</th>
                  <th class="num">${mFmtYmShort(mB.ym, mB.is_current)}</th>
                  <th class="num">Var. %</th>
                  <th class="num">Share A</th>
                </tr>
              </thead>
              <tbody>
                ${channelAB.map(r => `
                  <tr>
                    <td style="font-weight: 700;">
                      <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${r.color};margin-right:0.35rem;"></span>${mEsc(r.label)}
                    </td>
                    <td class="num"><strong>${mFmtInt(r.a)}</strong></td>
                    <td class="num" style="color: var(--color-text-muted);">${mFmtInt(r.b)}</td>
                    <td class="num">${mDeltaBadge(r.a, r.b)}</td>
                    <td class="num" style="color: var(--color-text-muted);">${mFmtDec(r.shareA, 1)}%</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <!-- Fila 4: Evolución Top Comercios + Comparativa por Sucursal -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-line-chart-line" style="color: var(--color-success);"></i> Evolución Mensual — Top 6 Comercios</h3>
            <p class="ad2-panel-sub">Trayectoria mes a mes de las cuentas con mayor volumen del rango</p>
          </div>
          <div class="ad2-seg-group">
            <button type="button" class="ad2-seg-btn ${ad2MonthlyState.merchantChartType === 'line' ? 'active' : ''}" onclick="window.ad2MonthlySetMerchantChartType('line')">Líneas</button>
            <button type="button" class="ad2-seg-btn ${ad2MonthlyState.merchantChartType === 'bar' ? 'active' : ''}" onclick="window.ad2MonthlySetMerchantChartType('bar')">Barras Apiladas</button>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box-lg"><canvas id="ad2-chart-m-merchants"></canvas></div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-5">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-building-2-line" style="color: #0ea5e9;"></i> Comparativa Mensual por Sucursal</h3>
            <p class="ad2-panel-sub">Distribución de pedidos procesados por bodega</p>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box-sm"><canvas id="ad2-chart-m-branches"></canvas></div>
          <div class="ad2-subbox" style="padding: 0.45rem 0.65rem;">
            <table class="ad2-mini-table">
              <thead>
                <tr>
                  <th>Sucursal</th>
                  <th class="num">${mFmtYmShort(mA.ym, mA.is_current)}</th>
                  <th class="num">${mFmtYmShort(mB.ym, mB.is_current)}</th>
                  <th class="num">Var. %</th>
                </tr>
              </thead>
              <tbody>
                ${branchAB.map(r => `
                  <tr>
                    <td style="font-weight: 700;">
                      <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${r.color};margin-right:0.35rem;"></span>${mEsc(r.label)}
                    </td>
                    <td class="num"><strong>${mFmtInt(r.a)}</strong></td>
                    <td class="num" style="color: var(--color-text-muted);">${mFmtInt(r.b)}</td>
                    <td class="num">${mDeltaBadge(r.a, r.b)}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <!-- Fila 5: Matriz Ejecutiva Comercio × Mes Calendario -->
    <section class="ad2-panel">
      <div class="ad2-panel-head">
        <div>
          <h3 class="ad2-panel-title"><i class="ri-table-line" style="color: var(--color-primary);"></i> Matriz de Pedidos por Comercio × Mes Calendario</h3>
          <p class="ad2-panel-sub">Comparación mes a mes de los principales comercios (hasta 40 cuentas) con variación ${mFmtYmShort(mA.ym)} vs ${mFmtYmShort(mB.ym)}</p>
        </div>
        <div class="ad2-monthly-group">
          <div style="position: relative;">
            <i class="ri-search-line" style="position: absolute; left: 0.6rem; top: 50%; transform: translateY(-50%); color: var(--color-text-muted); font-size: 0.8rem;"></i>
            <input type="text" id="ad2-m-matrix-search" class="ad2-search-input" placeholder="Buscar comercio..." value="${mEsc(ad2MonthlyState.matrixSearch)}" oninput="window.ad2MonthlySetMatrixSearch(this.value)" />
          </div>
          <select class="ad2-select" style="height: 32px;" onchange="window.ad2MonthlySetMatrixSort(this.value)">
            <option value="monthA_desc" ${ad2MonthlyState.matrixSort === 'monthA_desc' ? 'selected' : ''}>Ordenar: Mayor ${mFmtYmShort(mA.ym)}</option>
            <option value="total_desc" ${ad2MonthlyState.matrixSort === 'total_desc' ? 'selected' : ''}>Ordenar: Total Rango</option>
            <option value="growth_desc" ${ad2MonthlyState.matrixSort === 'growth_desc' ? 'selected' : ''}>Ordenar: Mayor Crecimiento %</option>
            <option value="drop_desc" ${ad2MonthlyState.matrixSort === 'drop_desc' ? 'selected' : ''}>Ordenar: Mayor Caída %</option>
          </select>
        </div>
      </div>
      <div class="ad2-panel-body" style="padding: 0;" id="ad2-m-matrix-container">
        ${buildMerchantMatrixTableHtml(d, mA, mB)}
      </div>
    </section>
  `;

  requestAnimationFrame(() => drawAllMonthlyCharts(d));
}

function buildCourierComparisonRows(rows, ymA, ymB, totalA) {
  const byKey = new Map();
  rows.forEach(r => {
    if (r.ym !== ymA && r.ym !== ymB) return;
    if (!byKey.has(r.key)) byKey.set(r.key, { key: r.key, a: 0, b: 0 });
    const obj = byKey.get(r.key);
    if (r.ym === ymA) obj.a += (r.orders || 0);
    if (r.ym === ymB) obj.b += (r.orders || 0);
  });
  return Array.from(byKey.values())
    .sort((x, y) => (y.a - x.a) || (y.b - x.b))
    .map(r => {
      const meta = AD2M_COURIER_META[r.key] || AD2M_COURIER_META.other;
      return {
        ...r,
        label: meta.label,
        color: meta.color,
        shareA: totalA > 0 ? (r.a / totalA) * 100 : 0
      };
    });
}

function buildChannelComparisonRows(rows, ymA, ymB, totalA) {
  const totalsAll = new Map();
  rows.forEach(r => totalsAll.set(r.channel, (totalsAll.get(r.channel) || 0) + (r.orders || 0)));
  const ordered = Array.from(totalsAll.entries()).sort((a, b) => b[1] - a[1]).map(e => e[0]);
  const colorMap = new Map(ordered.map((ch, idx) => [ch, AD2M_PALETTE[idx % AD2M_PALETTE.length]]));

  const byCh = new Map();
  rows.forEach(r => {
    if (r.ym !== ymA && r.ym !== ymB) return;
    if (!byCh.has(r.channel)) byCh.set(r.channel, { label: r.channel, a: 0, b: 0, color: colorMap.get(r.channel) || '#64748b' });
    const obj = byCh.get(r.channel);
    if (r.ym === ymA) obj.a += (r.orders || 0);
    if (r.ym === ymB) obj.b += (r.orders || 0);
  });
  return Array.from(byCh.values())
    .sort((x, y) => (y.a - x.a) || (y.b - x.b))
    .slice(0, 7)
    .map(r => ({ ...r, shareA: totalA > 0 ? (r.a / totalA) * 100 : 0 }));
}

function buildBranchComparisonRows(rows, ymA, ymB, totalA) {
  const byBr = new Map();
  rows.forEach(r => {
    if (r.ym !== ymA && r.ym !== ymB) return;
    if (!byBr.has(r.branch)) byBr.set(r.branch, { key: r.branch, a: 0, b: 0 });
    const obj = byBr.get(r.branch);
    if (r.ym === ymA) obj.a += (r.orders || 0);
    if (r.ym === ymB) obj.b += (r.orders || 0);
  });
  return Array.from(byBr.values())
    .sort((x, y) => (y.a - x.a) || (y.b - x.b))
    .map(r => {
      const meta = AD2M_BRANCH_META[r.key] || AD2M_BRANCH_META.OTHER;
      return { ...r, label: meta.label, color: meta.color, shareA: totalA > 0 ? (r.a / totalA) * 100 : 0 };
    });
}

function buildMerchantMatrixTableHtml(d, mA, mB) {
  const months = d.months || [];
  const topMerchants = d.top_merchants || [];
  const byMM = d.by_merchant_month || [];

  const lookup = new Map();
  byMM.forEach(r => lookup.set(`${r.comercio}|${r.ym}`, r.orders || 0));

  const q = String(ad2MonthlyState.matrixSearch || '').trim().toLowerCase();
  let rows = topMerchants
    .filter(m => !q || String(m.comercio || '').toLowerCase().includes(q))
    .map(m => {
      const valA = lookup.get(`${m.comercio}|${mA.ym}`) || 0;
      const valB = lookup.get(`${m.comercio}|${mB.ym}`) || 0;
      const pct = valB > 0 ? ((valA - valB) / valB) * 100 : (valA > 0 ? 999 : 0);
      return {
        comercio: m.comercio,
        total_orders: m.total_orders || 0,
        valA,
        valB,
        pct
      };
    });

  const sortMode = ad2MonthlyState.matrixSort;
  if (sortMode === 'total_desc') {
    rows.sort((a, b) => b.total_orders - a.total_orders);
  } else if (sortMode === 'growth_desc') {
    rows.sort((a, b) => {
      const pa = a.valB >= 5 ? a.pct : -9999;
      const pb = b.valB >= 5 ? b.pct : -9999;
      return pb - pa;
    });
  } else if (sortMode === 'drop_desc') {
    rows.sort((a, b) => {
      const pa = a.valB >= 5 ? a.pct : 9999;
      const pb = b.valB >= 5 ? b.pct : 9999;
      return pa - pb;
    });
  } else {
    rows.sort((a, b) => (b.valA - a.valA) || (b.total_orders - a.total_orders));
  }

  if (rows.length === 0) {
    return '<div class="ad2-empty">No se encontraron comercios que coincidan con el filtro.</div>';
  }

  return `
    <div class="ad2-table-wrap">
      <table class="ad2-table ad2-matrix-table">
        <thead>
          <tr>
            <th class="sticky-col">Comercio</th>
            ${months.map(m => `<th class="num" style="${m.ym === mA.ym ? 'color: var(--color-primary);' : ''}">${mFmtYmShort(m.ym, m.is_current)}</th>`).join('')}
            <th class="num">Total</th>
            <th class="num">${mFmtYmShort(mA.ym)} vs ${mFmtYmShort(mB.ym)}</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(r => `
            <tr>
              <td class="sticky-col" style="font-weight: 700;" title="${mEsc(r.comercio)}">${mEsc(r.comercio)}</td>
              ${months.map(m => {
                const v = lookup.get(`${r.comercio}|${m.ym}`) || 0;
                const isSelected = m.ym === mA.ym;
                return `<td class="num" style="${isSelected ? 'font-weight: 700; color: var(--color-text-main);' : (v === 0 ? 'color: var(--color-text-muted); opacity: 0.55;' : '')}">${v > 0 ? mFmtInt(v) : '—'}</td>`;
              }).join('')}
              <td class="num"><strong>${mFmtInt(r.total_orders)}</strong></td>
              <td class="num">${mDeltaBadge(r.valA, r.valB)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

// ============================================================================
// GRÁFICAS CHART.JS POR MES CALENDARIO
// ============================================================================

export function drawAllMonthlyCharts(dataOverride = null) {
  if (typeof Chart === 'undefined') return;
  const d = dataOverride || ad2MonthlyState.data;
  if (!d || !Array.isArray(d.months) || d.months.length === 0) return;

  destroyMonthlyCharts();
  const th = mGetTheme();

  drawMonthlyTotalChart(d, th);
  drawMonthlyCourierChart(d, th);
  drawMonthlyChannelChart(d, th);
  drawMonthlyMerchantsChart(d, th);
  drawMonthlyBranchChart(d, th);
}

function drawMonthlyTotalChart(d, th) {
  const ctx = document.getElementById('ad2-chart-m-total');
  if (!ctx) return;

  const months = d.months;
  const labels = months.map(m => mFmtYmShort(m.ym, m.is_current));
  const delivered = months.map(m => m.delivered || 0);
  const dispatched = months.map(m => m.dispatched || 0);
  const active = months.map(m => m.active_orders || 0);
  const projectedExtra = months.map(m => {
    if (!m.is_current || !m.elapsed_days || m.elapsed_days >= m.days_in_month) return 0;
    const projTotal = Math.round((m.orders / m.elapsed_days) * m.days_in_month);
    return Math.max(0, projTotal - m.orders);
  });

  const isDaily = ad2MonthlyState.totalLineMode === 'daily';
  const lineValues = months.map(m => isDaily
    ? +(m.orders / Math.max(1, m.elapsed_days)).toFixed(1)
    : (m.units || 0));

  const datasets = [
    { label: 'Entregados', data: delivered, backgroundColor: '#10b981', stack: 'ord', borderRadius: 2, yAxisID: 'y' },
    { label: 'En Tránsito', data: dispatched, backgroundColor: '#0ea5e9', stack: 'ord', borderRadius: 2, yAxisID: 'y' },
    { label: 'En Proceso / Cola', data: active, backgroundColor: '#f59e0b', stack: 'ord', borderRadius: 2, yAxisID: 'y' }
  ];

  if (projectedExtra.some(v => v > 0)) {
    datasets.push({
      label: 'Proyección Cierre Mes Actual',
      data: projectedExtra,
      backgroundColor: 'rgba(37, 99, 235, 0.22)',
      borderColor: '#2563eb',
      borderWidth: 1.5,
      borderDash: [4, 4],
      stack: 'ord',
      borderRadius: 4,
      yAxisID: 'y'
    });
  }

  datasets.push({
    type: 'line',
    label: isDaily ? 'Ritmo (ped/día)' : 'Unidades Procesadas',
    data: lineValues,
    borderColor: '#7c3aed',
    backgroundColor: '#7c3aed',
    borderWidth: 2.3,
    tension: 0.28,
    pointRadius: 3.5,
    pointHoverRadius: 5,
    yAxisID: 'y1'
  });

  ad2mCharts.total = new Chart(ctx, {
    type: 'bar',
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'end', labels: { color: th.muted, boxWidth: 10, font: { size: 11, weight: '600' } } },
        tooltip: {
          backgroundColor: th.tooltipBg,
          borderColor: th.tooltipBorder,
          borderWidth: 1,
          callbacks: {
            afterTitle: (items) => {
              const m = months[items[0]?.dataIndex];
              if (!m) return '';
              const rate = (m.orders / Math.max(1, m.elapsed_days)).toFixed(1);
              return `Total real: ${mFmtInt(m.orders)} ped. (${rate}/día · ${m.elapsed_days}/${m.days_in_month}d)`;
            },
            label: (c) => {
              if (c.dataset.yAxisID === 'y1') {
                return isDaily ? `${c.dataset.label}: ${mFmtDec(c.parsed.y, 1)} ped/día` : `${c.dataset.label}: ${mFmtInt(c.parsed.y)} uds`;
              }
              return `${c.dataset.label}: ${mFmtInt(c.parsed.y)} ped.`;
            }
          }
        }
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: th.muted, font: { size: 11, weight: '600' } } },
        y: { stacked: true, beginAtZero: true, grid: { color: th.grid }, ticks: { color: th.muted, font: { size: 11 } } },
        y1: {
          position: 'right',
          beginAtZero: true,
          grid: { display: false },
          ticks: {
            color: '#7c3aed',
            font: { size: 11 },
            callback: v => isDaily ? `${v}/d` : mFmtInt(v)
          }
        }
      }
    }
  });
}

function buildStackedMonthlyDatasets(months, rawRows, groupKeyField, orderedGroups, metaResolver, isPctMode) {
  const ymTotals = new Map(months.map(m => [m.ym, m.orders || 0]));
  const lookup = new Map();
  rawRows.forEach(r => {
    const k = `${r.ym}|${r[groupKeyField]}`;
    lookup.set(k, (lookup.get(k) || 0) + (r.orders || 0));
  });

  return orderedGroups.map((grp, idx) => {
    const meta = metaResolver(grp, idx);
    const data = months.map(m => {
      const val = lookup.get(`${m.ym}|${grp}`) || 0;
      if (!isPctMode) return val;
      const tot = ymTotals.get(m.ym) || 0;
      return tot > 0 ? +((val / tot) * 100).toFixed(1) : 0;
    });
    return {
      label: meta.label,
      data,
      backgroundColor: meta.color,
      stack: 's',
      borderRadius: 2
    };
  });
}

function drawStackedComparisonBar(canvasId, chartKey, months, datasets, isPctMode, th) {
  const ctx = document.getElementById(canvasId);
  if (!ctx) return;

  ad2mCharts[chartKey] = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: months.map(m => mFmtYmShort(m.ym, m.is_current)),
      datasets
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'start', labels: { color: th.muted, boxWidth: 9, font: { size: 10.5, weight: '600' } } },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: {
            label: c => isPctMode
              ? `${c.dataset.label}: ${mFmtDec(c.parsed.y, 1)}%`
              : `${c.dataset.label}: ${mFmtInt(c.parsed.y)} ped.`
          }
        }
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: th.muted, font: { size: 10.5 } } },
        y: {
          stacked: true,
          beginAtZero: true,
          max: isPctMode ? 100 : undefined,
          grid: { color: th.grid },
          ticks: {
            color: th.muted,
            font: { size: 10.5 },
            callback: v => isPctMode ? `${v}%` : mFmtInt(v)
          }
        }
      }
    }
  });
}

function drawMonthlyCourierChart(d, th) {
  const totals = new Map();
  (d.by_courier_month || []).forEach(r => totals.set(r.key, (totals.get(r.key) || 0) + (r.orders || 0)));
  const ordered = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]).map(e => e[0]);
  const isPct = ad2MonthlyState.shareMode === 'pct';
  const datasets = buildStackedMonthlyDatasets(
    d.months, d.by_courier_month || [], 'key', ordered,
    k => AD2M_COURIER_META[k] || AD2M_COURIER_META.other,
    isPct
  );
  drawStackedComparisonBar('ad2-chart-m-couriers', 'couriers', d.months, datasets, isPct, th);
}

function drawMonthlyChannelChart(d, th) {
  const totals = new Map();
  (d.by_channel_month || []).forEach(r => totals.set(r.channel, (totals.get(r.channel) || 0) + (r.orders || 0)));
  const orderedAll = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]).map(e => e[0]);
  const top6 = orderedAll.slice(0, 6);
  const topSet = new Set(top6);

  // Agrupar cola larga en 'Otros'
  const normalizedRows = (d.by_channel_month || []).map(r => ({
    ym: r.ym,
    channel: topSet.has(r.channel) ? r.channel : 'Otros',
    orders: r.orders || 0
  }));
  const finalGroups = [...top6];
  if (orderedAll.length > 6 && !topSet.has('Otros')) finalGroups.push('Otros');

  const isPct = ad2MonthlyState.shareMode === 'pct';
  const datasets = buildStackedMonthlyDatasets(
    d.months, normalizedRows, 'channel', finalGroups,
    (ch, idx) => ({ label: ch, color: AD2M_PALETTE[idx % AD2M_PALETTE.length] }),
    isPct
  );
  drawStackedComparisonBar('ad2-chart-m-channels', 'channels', d.months, datasets, isPct, th);
}

function drawMonthlyMerchantsChart(d, th) {
  const ctx = document.getElementById('ad2-chart-m-merchants');
  if (!ctx) return;

  const months = d.months;
  const top6 = (d.top_merchants || []).slice(0, 6).map(m => m.comercio);
  const lookup = new Map();
  (d.by_merchant_month || []).forEach(r => lookup.set(`${r.comercio}|${r.ym}`, r.orders || 0));

  const isBar = ad2MonthlyState.merchantChartType === 'bar';
  const datasets = top6.map((comm, idx) => {
    const col = AD2M_PALETTE[idx % AD2M_PALETTE.length];
    const data = months.map(m => lookup.get(`${comm}|${m.ym}`) || 0);
    if (isBar) {
      return { label: comm, data, backgroundColor: col, stack: 'm', borderRadius: 2 };
    }
    return {
      label: comm,
      data,
      borderColor: col,
      backgroundColor: col,
      borderWidth: 2.2,
      tension: 0.28,
      fill: false,
      pointRadius: 3,
      pointHoverRadius: 5
    };
  });

  if (isBar && top6.length > 0) {
    const othersData = months.map((m, mIdx) => {
      const sumTop = datasets.reduce((acc, ds) => acc + (ds.data[mIdx] || 0), 0);
      return Math.max(0, (m.orders || 0) - sumTop);
    });
    if (othersData.some(v => v > 0)) {
      datasets.push({ label: 'Resto de Comercios', data: othersData, backgroundColor: '#94a3b8', stack: 'm', borderRadius: 2 });
    }
  }

  ad2mCharts.merchants = new Chart(ctx, {
    type: isBar ? 'bar' : 'line',
    data: {
      labels: months.map(m => mFmtYmShort(m.ym, m.is_current)),
      datasets
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'start', labels: { color: th.muted, boxWidth: 10, font: { size: 11, weight: '600' } } },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: { label: c => `${c.dataset.label}: ${mFmtInt(c.parsed.y)} ped.` }
        }
      },
      scales: {
        x: { stacked: isBar, grid: { display: false }, ticks: { color: th.muted, font: { size: 11 } } },
        y: { stacked: isBar, beginAtZero: true, grid: { color: th.grid }, ticks: { color: th.muted, font: { size: 11 } } }
      }
    }
  });
}

function drawMonthlyBranchChart(d, th) {
  const totals = new Map();
  (d.by_branch_month || []).forEach(r => totals.set(r.branch, (totals.get(r.branch) || 0) + (r.orders || 0)));
  const ordered = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]).map(e => e[0]);
  const isPct = ad2MonthlyState.shareMode === 'pct';
  const datasets = buildStackedMonthlyDatasets(
    d.months, d.by_branch_month || [], 'branch', ordered,
    b => AD2M_BRANCH_META[b] || AD2M_BRANCH_META.OTHER,
    isPct
  );
  drawStackedComparisonBar('ad2-chart-m-branches', 'branches', d.months, datasets, isPct, th);
}

// ============================================================================
// CONTROLES INTERACTIVOS GLOBALES
// ============================================================================

window.ad2MonthlySetHorizon = function(val) {
  ad2MonthlyState.horizon = val || '6';
  ad2MonthlyState.monthA = '';
  ad2MonthlyState.monthB = '';
  if (typeof window.ad2MonthlyReload === 'function') window.ad2MonthlyReload(false);
};

window.ad2MonthlySetCompare = function(slot, ym) {
  if (slot === 'A') ad2MonthlyState.monthA = ym;
  else ad2MonthlyState.monthB = ym;
  const el = document.getElementById('ad2-tab-content');
  if (el) renderMonthlyView(el);
};

window.ad2MonthlySelectLastTwoClosed = function() {
  const closed = (ad2MonthlyState.data?.months || []).filter(m => !m.is_current);
  if (closed.length >= 2) {
    ad2MonthlyState.monthA = closed[closed.length - 1].ym;
    ad2MonthlyState.monthB = closed[closed.length - 2].ym;
    const el = document.getElementById('ad2-tab-content');
    if (el) renderMonthlyView(el);
  }
};

window.ad2MonthlySetShareMode = function(mode) {
  ad2MonthlyState.shareMode = mode === 'pct' ? 'pct' : 'count';
  const el = document.getElementById('ad2-tab-content');
  if (el) renderMonthlyView(el);
};

window.ad2MonthlySetTotalLine = function(mode) {
  ad2MonthlyState.totalLineMode = mode === 'daily' ? 'daily' : 'units';
  const el = document.getElementById('ad2-tab-content');
  if (el) renderMonthlyView(el);
};

window.ad2MonthlySetMerchantChartType = function(type) {
  ad2MonthlyState.merchantChartType = type === 'bar' ? 'bar' : 'line';
  const el = document.getElementById('ad2-tab-content');
  if (el) renderMonthlyView(el);
};

window.ad2MonthlySetMatrixSearch = function(query) {
  ad2MonthlyState.matrixSearch = String(query || '');
  const box = document.getElementById('ad2-m-matrix-container');
  const d = ad2MonthlyState.data;
  if (!box || !d) return;
  const mMap = new Map((d.months || []).map(m => [m.ym, m]));
  const mA = mMap.get(ad2MonthlyState.monthA) || d.months[d.months.length - 1];
  const mB = mMap.get(ad2MonthlyState.monthB) || d.months[Math.max(0, d.months.length - 2)];
  box.innerHTML = buildMerchantMatrixTableHtml(d, mA, mB);
};

window.ad2MonthlySetMatrixSort = function(sortMode) {
  ad2MonthlyState.matrixSort = sortMode || 'monthA_desc';
  const box = document.getElementById('ad2-m-matrix-container');
  const d = ad2MonthlyState.data;
  if (!box || !d) return;
  const mMap = new Map((d.months || []).map(m => [m.ym, m]));
  const mA = mMap.get(ad2MonthlyState.monthA) || d.months[d.months.length - 1];
  const mB = mMap.get(ad2MonthlyState.monthB) || d.months[Math.max(0, d.months.length - 2)];
  box.innerHTML = buildMerchantMatrixTableHtml(d, mA, mB);
};
