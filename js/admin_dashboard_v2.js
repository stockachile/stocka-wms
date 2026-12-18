/**
 * ============================================================================
 * WMS STOCKA — Dashboard Operativo & Ejecutivo Admin 2.0 (Por Pestañas)
 * Archivo: js/admin_dashboard_v2.js
 * ============================================================================
 * Pestañas:
 *   1. Resumen 360°      — KPIs maestros, tendencia diaria + SLA, embudo y cortes,
 *                          top comercios con detector churn, pulso cobranza (solo
 *                          autorizados) o canales/fricción, multibodega y couriers.
 *   2. Operación & SLA   — Ritmo horario entrantes vs pickeados (cortes 13:00 y
 *                          16:30), cuellos de botella, productividad Sistema Picker
 *                          en vivo y próximos ingresos en andén.
 *   3. Finanzas & m³     — RESTRINGIDO exclusivamente a:
 *                          stockachile@gmail.com y kyria.op@stocka.cl
 *                          Facturación 6 meses, aging cartera, morosidad, cobros
 *                          extra, comprobantes por aprobar, fuga m³ y curva diaria m³.
 *   4. Cartera & Churn   — Mapa burbuja retención/churn, embudo comercial (leads →
 *                          onboarding → activos → zona roja), mix canales y
 *                          centro de fricción postventa + CSAT/NPS.
 * ============================================================================
 */

import supabase from './supabase.js';
import {
  loadAndRenderMonthlyTab,
  drawAllMonthlyCharts,
  destroyMonthlyCharts,
  clearMonthlyCache
} from './admin_dashboard_monthly.js?v=1.0.0';

const AD2_FINANCE_ALLOWED_EMAILS = new Set([
  'stockachile@gmail.com',
  'kyria.op@stocka.cl'
]);

const AD2_PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const AD2_PICKER_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';
const AD2_CENTRAL_WH_ID = 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
const AD2_TIMEZONE = 'America/Santiago';
const AD2_CACHE_TTL_MS = 180000; // 3 minutos
const AD2_PAGE_SIZE = 1000;
const AD2_MAX_ORDER_PAGES = 15; // Hasta 15.000 órdenes en fallback paginado

const AD2_PICKER_COMPLETED = new Set([
  'COMPLETADO',
  'COMPLETADO-ASISTIDO',
  'LISTO PARA RETIRO'
]);

const AD2_SYSTEM_PICKERS = new Set([
  '', '-', 'SISTEMA', 'SYSTEM', 'TEST', 'NULL', 'UNDEFINED', 'N/A'
]);

const AD2_MONTH_MAP = {
  ENERO: 1, FEBRERO: 2, MARZO: 3, ABRIL: 4, MAYO: 5, JUNIO: 6,
  JULIO: 7, AGOSTO: 8, SEPTIEMBRE: 9, OCTUBRE: 10, NOVIEMBRE: 11, DICIEMBRE: 12
};

const AD2_COURIER_META = {
  optiroute: { label: 'Stocka X / Optiroute', color: '#8b5cf6', icon: 'ri-route-line' },
  bluex:     { label: 'Blue Express / Envíame', color: '#2563eb', icon: 'ri-truck-line' },
  alpha:     { label: 'Alpha Group (RM)', color: '#0ea5e9', icon: 'ri-send-plane-2-line' },
  meli:      { label: 'Mercado Envíos / Flex', color: '#eab308', icon: 'ri-flashlight-line' },
  starken:   { label: 'Starken / Chilexpress', color: '#f97316', icon: 'ri-compass-3-line' },
  retiro:    { label: 'Retiro en Sucursal', color: '#10b981', icon: 'ri-store-3-line' },
  other:     { label: 'Otros / Marketplaces', color: '#64748b', icon: 'ri-box-3-line' }
};

const AD2_CHANNEL_COLORS = [
  '#2563eb', '#eab308', '#8b5cf6', '#10b981', '#0ea5e9',
  '#f97316', '#ec4899', '#14b8a6', '#6366f1', '#64748b'
];

const AD2_BRANCH_META = {
  NUNOA:    { name: 'Sucursal Ñuñoa', short: 'Ñuñoa', color: '#2563eb', icon: 'ri-store-2-line' },
  LA_REINA: { name: 'Sucursal La Reina', short: 'La Reina', color: '#8b5cf6', icon: 'ri-building-4-line' },
  RECOLETA: { name: 'Sucursal Recoleta', short: 'Recoleta', color: '#10b981', icon: 'ri-community-line' },
  CENTRAL:  { name: 'Hub Bodega Central', short: 'Hub Central', color: '#f59e0b', icon: 'ri-archive-drawer-line' }
};

let ad2PickerClient = null;
let ad2ThemeObserver = null;
const ad2Charts = {};
const ad2MemCache = new Map();

const ad2State = {
  activeTab: 'overview', // 'overview' | 'ops' | 'finance' | 'crm'
  days: 30,              // 1 | 7 | 30 | 90
  branch: 'ALL',         // 'ALL' | 'NUNOA' | 'LA_REINA' | 'RECOLETA' | 'CENTRAL'
  comercio: '',          // '' (todos) o nombre de comercio
  financePeriodId: '',   // periodo activo seleccionado en pestaña Finanzas
  financeTaxMode: 'gross', // 'gross' | 'net'
  isFinanceAuthorized: false,
  authEmail: '',
  comerciosList: [],
  data: null,
  lastLoadedAt: null,
  fromCache: false,
  isLoading: false,
  requestSeq: 0
};

// ============================================================================
// UTILIDADES DE FORMATO, FECHAS CHILE Y SEGURIDAD
// ============================================================================

function ad2Esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function ad2FmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString('es-CL');
}

function ad2FmtDec(n, dec = 1) {
  return (Number(n) || 0).toLocaleString('es-CL', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  });
}

function ad2FmtCLP(n) {
  const val = Math.round(Number(n) || 0);
  return '$' + val.toLocaleString('es-CL');
}

function ad2FmtCLPCompact(n) {
  const val = Number(n) || 0;
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1000000) return `${sign}$${(abs / 1000000).toFixed(1).replace('.', ',')}M`;
  if (abs >= 1000) return `${sign}$${Math.round(abs / 1000).toLocaleString('es-CL')}k`;
  return `${sign}$${Math.round(abs).toLocaleString('es-CL')}`;
}

function ad2ApplyTax(rawGross) {
  const v = Number(rawGross) || 0;
  if (ad2State.financeTaxMode === 'net') return Math.round(v / 1.19);
  return Math.round(v);
}

const ad2ChileFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: AD2_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
});

function ad2ChileParts(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const parts = ad2ChileFmt.formatToParts(d);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  let hour = parseInt(map.hour, 10);
  if (hour === 24) hour = 0;
  const minute = parseInt(map.minute, 10) || 0;
  return {
    ymd: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute
  };
}

function ad2AddDaysYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function ad2FmtShortDay(ymd) {
  if (!ymd || ymd.length < 10) return ymd || '';
  const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const mm = parseInt(ymd.slice(5, 7), 10) - 1;
  const dd = ymd.slice(8, 10);
  return `${dd} ${months[mm] || ''}`;
}

function ad2NormBranchKey(rawName, whId) {
  if (whId === AD2_CENTRAL_WH_ID) return 'CENTRAL';
  const n = String(rawName || '').toLowerCase();
  if (n.includes('ñuñoa') || n.includes('nunoa')) return 'NUNOA';
  if (n.includes('reina')) return 'LA_REINA';
  if (n.includes('recoleta')) return 'RECOLETA';
  if (n.includes('central') || n.includes('hub') || n.includes('principal')) return 'CENTRAL';
  return 'OTHER';
}

function ad2ParsePeriodYM(p) {
  if (!p) return { year: 0, month: 0 };
  if (p.period_year && p.period_month) {
    return { year: Number(p.period_year), month: Number(p.period_month) };
  }
  const parts = String(p.name || '').trim().toUpperCase().split(/\s+/);
  const month = AD2_MONTH_MAP[parts[0]] || 1;
  const year = parseInt(parts[1], 10) || 2026;
  return { year, month };
}

function ad2BuildDeltaBadge(curr, prev, invertGood = false) {
  const c = Number(curr) || 0;
  const p = Number(prev) || 0;
  if (p === 0 && c === 0) return '<span class="ad2-pill ad2-pill-neutral">0%</span>';
  if (p === 0) return '<span class="ad2-pill ad2-pill-primary">Nuevo</span>';
  const pct = ((c - p) / p) * 100;
  if (Math.abs(pct) < 0.1) return '<span class="ad2-pill ad2-pill-neutral">0,0%</span>';
  const isUp = pct > 0;
  const isGood = invertGood ? !isUp : isUp;
  const cls = isGood ? 'ad2-pill-success' : 'ad2-pill-danger';
  const sign = isUp ? '+' : '';
  return `<span class="ad2-pill ${cls} ad2-tabular">${sign}${pct.toFixed(1).replace('.', ',')}%</span>`;
}

async function ad2ResolveFinanceAuth() {
  let email = '';
  try {
    const { data } = await supabase.auth.getSession();
    email = data?.session?.user?.email || '';
  } catch (e) {
    console.warn('[AdminDashboardV2] Aviso leyendo sesión auth:', e);
  }
  if (!email) {
    email = window.currentAdminProfile?.email ||
            window.currentAdminUser?.email ||
            window.currentUserProfile?.email || '';
  }
  const norm = String(email || '').trim().toLowerCase();
  const authorized = AD2_FINANCE_ALLOWED_EMAILS.has(norm);
  ad2State.authEmail = norm;
  ad2State.isFinanceAuthorized = authorized;
  if (!authorized && ad2State.activeTab === 'finance') {
    ad2State.activeTab = 'overview';
  }
  return authorized;
}

function ad2GetPickerClient() {
  if (typeof window.getPickerSupabaseClient === 'function') {
    return window.getPickerSupabaseClient();
  }
  if (ad2PickerClient) return ad2PickerClient;
  if (window.supabase && typeof window.supabase.createClient === 'function') {
    ad2PickerClient = window.supabase.createClient(AD2_PICKER_URL, AD2_PICKER_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }
  return ad2PickerClient;
}

async function ad2SafeQuery(promiseOrFn, fallbackValue = []) {
  try {
    const res = await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
    if (res && res.error) {
      return { data: fallbackValue, error: res.error };
    }
    return { data: res?.data ?? fallbackValue, error: null };
  } catch (err) {
    return { data: fallbackValue, error: err };
  }
}

// ============================================================================
// CARGA DE DATOS (RPC + FALLBACK PAGINADO SIN TRUNCAR A 1.000)
// ============================================================================

async function ad2FetchOrdersSummary(days, comercio, branch) {
  const isDemo = typeof window.isDemoMode === 'function' && window.isDemoMode();

  // 1. Intentar RPC server-side (sin límite 1.000, ultrarrápido)
  if (!isDemo && typeof supabase.rpc === 'function') {
    try {
      const { data, error } = await supabase.rpc('get_admin_dashboard_v2_orders_summary', {
        p_days: days,
        p_comercio: comercio || null,
        p_branch: branch || 'ALL'
      });
      if (!error && data && typeof data === 'object' && Array.isArray(data.daily_series)) {
        return { summary: data, source: 'rpc', truncated: false };
      }
    } catch (rpcErr) {
      console.warn('[AdminDashboardV2] RPC no disponible, usando consulta paginada:', rpcErr?.message || rpcErr);
    }
  }

  // 2. Fallback paginado completo (sin truncar a 1.000)
  const todayCl = ad2ChileParts(new Date()).ymd;
  const currStartYmd = days === 1 ? todayCl : ad2AddDaysYmd(todayCl, -(days - 1));
  const prevStartYmd = ad2AddDaysYmd(currStartYmd, -days);
  // 02:00Z siempre precede a 00:00 Chile tanto en UTC-3 (verano) como UTC-4 (invierno)
  const fetchStartIso = `${prevStartYmd}T02:00:00.000Z`;

  const scalarCols = 'id, status, estado_wms, created_at, cantidad, comercio, courier, operador, shipping_method, categoria_entrega, external_platform, origen, sucursal_pickeo, external_order_number';
  const rows = [];
  let truncated = false;

  for (let page = 0; page < AD2_MAX_ORDER_PAGES; page++) {
    const from = page * AD2_PAGE_SIZE;
    const to = from + AD2_PAGE_SIZE - 1;
    let q = supabase
      .from('orders')
      .select(scalarCols)
      .gte('created_at', fetchStartIso)
      .order('created_at', { ascending: false })
      .range(from, to);
    if (comercio) q = q.eq('comercio', comercio);

    const { data, error } = await q;
    if (error) {
      console.warn('[AdminDashboardV2] Error paginando orders:', error.message || error);
      break;
    }
    const batch = Array.isArray(data) ? data : [];
    rows.push(...batch);
    if (batch.length < AD2_PAGE_SIZE) break;
    if (page === AD2_MAX_ORDER_PAGES - 1) truncated = true;
  }

  return {
    summary: ad2AggregateOrdersClientSide(rows, days, branch, todayCl, currStartYmd, prevStartYmd),
    source: 'paginated',
    truncated
  };
}

function ad2ClassifyOrderStage(st, wmsSt) {
  if (['cancelado', 'anulado'].includes(st) || ['cancelado', 'anulado'].includes(wmsSt)) return 'cancelled';
  if (['entregado', 'retirado'].includes(st) || wmsSt === 'entregado') return 'delivered';
  if (['despachado', 'en tránsito', 'en transito'].includes(st) || wmsSt === 'despachado') return 'dispatched';
  if (['preparado', 'listo para retiro'].includes(st) || ['pickeado', 'listo para retiro'].includes(wmsSt)) return 'ready';
  if (['en preparación', 'en preparacion'].includes(st) || ['en preparación', 'en preparacion'].includes(wmsSt)) return 'in_prep';
  return 'to_process';
}

function ad2ClassifyCourier(cText) {
  if (/optiroute|stocka\s*x|flota|reparto|sameday|same day|nextday|next day/.test(cText)) return 'optiroute';
  if (/alpha/.test(cText)) return 'alpha';
  if (/blue|\bbx\b|enviame|envíame/.test(cText)) return 'bluex';
  if (/mercado|meli|flex|urbano/.test(cText)) return 'meli';
  if (/starken|chilexpress|correos/.test(cText)) return 'starken';
  if (/retiro|sucursal|pickup|pick up|tienda/.test(cText)) return 'retiro';
  return 'other';
}

function ad2ClassifyChannel(platText) {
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

function ad2AggregateOrdersClientSide(rows, days, branchFilter, todayCl, currStartYmd, prevStartYmd) {
  const nowMs = Date.now();
  const h24Ms = 24 * 3600 * 1000;

  const dailyMap = new Map();
  for (let i = 0; i < days; i++) {
    const d = ad2AddDaysYmd(currStartYmd, i);
    dailyMap.set(d, { day: d, curr: 0, prev: 0, done: 0 });
  }
  const hourlyToday = Array.from({ length: 24 }, (_, hour) => ({ hour, incoming: 0 }));

  const pipeline = {
    to_process: 0, in_prep: 0, ready: 0, dispatched: 0, delivered: 0,
    overdue_24h: 0, no_stock: 0, manual_pending: 0
  };
  const sla = {
    today_total: 0, today_done: 0,
    sameday_cutoff_total: 0, sameday_cutoff_done: 0,
    courier_cutoff_total: 0, courier_cutoff_done: 0,
    period_eligible: 0, period_on_time: 0
  };

  let currentTotal = 0;
  let prevTotal = 0;
  let currentUnits = 0;
  let cancelledTotal = 0;

  const merchantMap = new Map();
  const courierMap = new Map();
  const channelMap = new Map();
  const branchMap = new Map();

  for (const o of rows) {
    const parts = ad2ChileParts(o.created_at);
    if (!parts) continue;

    const bKey = ad2NormBranchKey(o.sucursal_pickeo, null);
    if (branchFilter && branchFilter !== 'ALL' && bKey !== branchFilter) continue;

    const st = String(o.status || '').toLowerCase().trim();
    const wmsSt = String(o.estado_wms || '').toLowerCase().trim();
    const stage = ad2ClassifyOrderStage(st, wmsSt);

    const isCurr = parts.ymd >= currStartYmd && parts.ymd <= todayCl;
    const isPrev = parts.ymd >= prevStartYmd && parts.ymd < currStartYmd;
    if (!isCurr && !isPrev) continue;

    if (stage === 'cancelled') {
      if (isCurr) cancelledTotal++;
      continue;
    }

    const commRaw = String(o.comercio || '').trim() || 'Sin Comercio';
    const commNorm = commRaw.toUpperCase();
    if (!merchantMap.has(commNorm)) {
      merchantMap.set(commNorm, { comercio: commRaw, current_orders: 0, prev_orders: 0, active_orders: 0, units: 0 });
    }
    const mEntry = merchantMap.get(commNorm);

    if (isPrev) {
      prevTotal++;
      mEntry.prev_orders++;
      const mappedDay = ad2AddDaysYmd(parts.ymd, days);
      const dSlot = dailyMap.get(mappedDay);
      if (dSlot) dSlot.prev++;
      continue;
    }

    // Current period
    currentTotal++;
    const qty = Math.max(1, Number(o.cantidad) || 1);
    currentUnits += qty;
    mEntry.current_orders++;
    mEntry.units += qty;

    const isDone = stage === 'ready' || stage === 'dispatched' || stage === 'delivered';
    const isActive = stage === 'to_process' || stage === 'in_prep' || stage === 'ready';
    if (isActive) mEntry.active_orders++;

    if (pipeline[stage] !== undefined) pipeline[stage]++;
    if (st === 'sin stock' || wmsSt === 'sin stock') pipeline.no_stock++;

    const createdMs = new Date(o.created_at).getTime();
    if ((stage === 'to_process' || stage === 'in_prep') && (nowMs - createdMs > h24Ms)) {
      pipeline.overdue_24h++;
    }

    const cText = `${o.courier || ''} ${o.operador || ''} ${o.shipping_method || ''} ${o.categoria_entrega || ''} ${o.external_platform || ''} ${o.origen || ''}`.toLowerCase();
    const platText = `${o.external_platform || ''} ${o.origen || ''} ${o.external_order_number || ''}`.toLowerCase();

    if (wmsSt === 'en procesamiento' && /manual|inversa|li-/.test(platText)) {
      pipeline.manual_pending++;
    }

    // Daily series
    const dSlot = dailyMap.get(parts.ymd);
    if (dSlot) {
      dSlot.curr++;
      if (isDone) dSlot.done++;
    }

    // SLA metrics
    if (nowMs - createdMs > h24Ms) {
      sla.period_eligible++;
      if (isDone) sla.period_on_time++;
    }
    if (parts.ymd === todayCl) {
      sla.today_total++;
      if (isDone) sla.today_done++;
      hourlyToday[parts.hour].incoming++;

      const isSameDay = /sameday|same day|flex|optiroute|stocka\s*x|alpha/.test(cText);
      if (isSameDay && parts.hour < 13) {
        sla.sameday_cutoff_total++;
        if (isDone) sla.sameday_cutoff_done++;
      }
      if (parts.hour < 16 || (parts.hour === 16 && parts.minute < 30)) {
        sla.courier_cutoff_total++;
        if (isDone) sla.courier_cutoff_done++;
      }
    }

    // Couriers
    const ck = ad2ClassifyCourier(cText);
    if (!courierMap.has(ck)) courierMap.set(ck, { key: ck, total: 0, delivered: 0, in_transit: 0, active: 0 });
    const cObj = courierMap.get(ck);
    cObj.total++;
    if (stage === 'delivered') cObj.delivered++;
    else if (stage === 'dispatched') cObj.in_transit++;
    else if (isActive) cObj.active++;

    // Channels
    const ch = ad2ClassifyChannel(platText);
    channelMap.set(ch, (channelMap.get(ch) || 0) + 1);

    // Branch
    if (!branchMap.has(bKey)) branchMap.set(bKey, { branch: bKey, period_orders: 0, active_orders: 0 });
    const bObj = branchMap.get(bKey);
    bObj.period_orders++;
    if (isActive) bObj.active_orders++;
  }

  return {
    days,
    today_cl: todayCl,
    current_total: currentTotal,
    prev_total: prevTotal,
    current_units: currentUnits,
    cancelled_total: cancelledTotal,
    pipeline,
    sla,
    daily_series: Array.from(dailyMap.values()),
    hourly_today: hourlyToday,
    by_merchant: Array.from(merchantMap.values())
      .sort((a, b) => (b.current_orders - a.current_orders) || (b.prev_orders - a.prev_orders))
      .slice(0, 80),
    by_courier: Array.from(courierMap.values()),
    by_channel: Array.from(channelMap.entries())
      .map(([channel, total]) => ({ channel, total }))
      .sort((a, b) => b.total - a.total),
    by_branch: Array.from(branchMap.values())
  };
}

async function ad2FetchInventoryAndBranches(comercio, branchFilter) {
  const [whRes, activeInvRes] = await Promise.all([
    ad2SafeQuery(() => supabase.from('warehouses').select('id, name, comuna').order('name'), []),
    ad2SafeQuery(async () => {
      const all = [];
      for (let page = 0; page < 10; page++) {
        const from = page * 1000;
        const { data, error } = await supabase
          .from('inventory')
          .select('product_id, warehouse_id, quantity, committed_quantity')
          .or('quantity.gt.0,committed_quantity.gt.0')
          .range(from, from + 999);
        if (error) return { data: all, error };
        const batch = Array.isArray(data) ? data : [];
        all.push(...batch);
        if (batch.length < 1000) break;
      }
      return { data: all, error: null };
    }, [])
  ]);

  const warehouses = whRes.data || [];
  const whNameById = {};
  warehouses.forEach(w => { if (w?.id) whNameById[w.id] = w.name || 'Bodega'; });

  const activeInv = activeInvRes.data || [];
  const activeProductIds = [...new Set(activeInv.map(i => i.product_id).filter(Boolean))];

  const productCols = 'id, sku, name, comercio, stock_critico, volumen, length, width, height, is_virtual';
  const prodPromises = [];
  for (let i = 0; i < activeProductIds.length; i += 500) {
    const chunk = activeProductIds.slice(i, i + 500);
    let q = supabase.from('products').select(productCols).in('id', chunk);
    if (comercio) q = q.eq('comercio', comercio);
    prodPromises.push(ad2SafeQuery(q, []));
  }
  let critQ = supabase.from('products').select(productCols).gt('stock_critico', 0).limit(600);
  if (comercio) critQ = critQ.eq('comercio', comercio);
  prodPromises.push(ad2SafeQuery(critQ, []));

  const prodChunks = await Promise.all(prodPromises);
  const productsMap = {};
  prodChunks.forEach(r => {
    (r.data || []).forEach(p => { if (p?.id) productsMap[p.id] = p; });
  });

  const branches = {
    NUNOA:    { key: 'NUNOA', ...AD2_BRANCH_META.NUNOA, units: 0, available: 0, volume: 0, skusSet: new Set() },
    LA_REINA: { key: 'LA_REINA', ...AD2_BRANCH_META.LA_REINA, units: 0, available: 0, volume: 0, skusSet: new Set() },
    RECOLETA: { key: 'RECOLETA', ...AD2_BRANCH_META.RECOLETA, units: 0, available: 0, volume: 0, skusSet: new Set() },
    CENTRAL:  { key: 'CENTRAL', ...AD2_BRANCH_META.CENTRAL, units: 0, available: 0, volume: 0, skusSet: new Set() }
  };

  const productInvMap = {};
  const volumeByCommerce = {};
  let centralStockUnits = 0;
  let centralStockSkus = 0;

  activeInv.forEach(inv => {
    const prod = productsMap[inv.product_id];
    if (!prod) return;
    if (comercio && prod.comercio !== comercio) return;

    const rawWhName = whNameById[inv.warehouse_id] || 'Bodega Central';
    const bKey = ad2NormBranchKey(rawWhName, inv.warehouse_id);
    const qty = Number(inv.quantity || 0);
    const comm = Number(inv.committed_quantity || 0);
    const unitVol = parseFloat(prod.volumen || 0) || 0;

    if (inv.warehouse_id === AD2_CENTRAL_WH_ID && qty > 0) {
      centralStockUnits += qty;
      centralStockSkus++;
    }

    if (branches[bKey]) {
      branches[bKey].units += qty;
      branches[bKey].available += (qty - comm);
      branches[bKey].volume += qty * unitVol;
      if (qty > 0 && prod.sku) branches[bKey].skusSet.add(prod.sku);
    }

    if (branchFilter && branchFilter !== 'ALL' && bKey !== branchFilter) return;

    if (!productInvMap[prod.id]) productInvMap[prod.id] = { quantity: 0, committed: 0 };
    productInvMap[prod.id].quantity += qty;
    productInvMap[prod.id].committed += comm;

    if (qty > 0 && prod.comercio) {
      const cNorm = String(prod.comercio).trim().toUpperCase();
      volumeByCommerce[cNorm] = (volumeByCommerce[cNorm] || 0) + (qty * unitVol);
    }
  });

  let totalStock = 0;
  let totalCommitted = 0;
  let availableStock = 0;
  let totalVolume = 0;
  let lowStockCount = 0;
  const missingDimVolProducts = [];

  Object.values(productsMap).forEach(prod => {
    if (comercio && prod.comercio !== comercio) return;
    const inv = productInvMap[prod.id] || { quantity: 0, committed: 0 };
    const qty = inv.quantity;
    const comm = inv.committed;
    const avail = qty - comm;
    const vol = parseFloat(prod.volumen || 0) || 0;

    totalStock += qty;
    totalCommitted += comm;
    availableStock += avail;
    totalVolume += qty * vol;

    if (prod.is_virtual !== true) {
      const isCrit = (prod.stock_critico || 0) > 0 && avail <= prod.stock_critico;
      const isInsuff = comm > 0 && avail <= 0;
      if (isCrit || isInsuff) lowStockCount++;

      if (qty > 0) {
        const hasDims = (prod.length || 0) > 0 && (prod.width || 0) > 0 && (prod.height || 0) > 0;
        if (!hasDims && !(vol > 0)) {
          missingDimVolProducts.push({
            id: prod.id,
            sku: prod.sku,
            name: prod.name,
            comercio: prod.comercio,
            quantity: qty
          });
        }
      }
    }
  });

  // Mantener compatibilidad con modales existentes en admin.js
  window.adminMissingDimVolProducts = missingDimVolProducts;

  return {
    warehouses,
    whNameById,
    branches,
    volumeByCommerce,
    totalStock,
    totalCommitted,
    availableStock,
    totalVolume,
    lowStockCount,
    missingDimVolProducts,
    centralStockUnits,
    centralStockSkus
  };
}

async function ad2FetchPickerLiveToday(branchFilter) {
  const empty = {
    available: false,
    pickedToday: 0,
    unitsToday: 0,
    activeQueueCount: 0,
    activePickersCount: 0,
    picksPerHour: 0,
    pickedByHour: Array(24).fill(0),
    leaderboard: []
  };

  const client = ad2GetPickerClient();
  if (!client) return empty;

  try {
    const todayYmd = ad2ChileParts(new Date()).ymd;
    // 02:00Z siempre precede a 00:00 Chile tanto en UTC-3 como UTC-4; luego filtramos por parts.ymd === todayYmd
    const startIso = `${todayYmd}T02:00:00.000Z`;

    const [logsRes, activeRes] = await Promise.all([
      ad2SafeQuery(() => client
        .from('history_logs')
        .select('id, created_at, sucursal, pedido, estado, items_summary, picker')
        .gte('created_at', startIso)
        .order('created_at', { ascending: true })
        .limit(4000), []),
      ad2SafeQuery(() => client
        .from('active_orders')
        .select('id, sucursal, order_number, comercio, operator, is_priority')
        .limit(2000), [])
    ]);

    const logs = logsRes.data || [];
    const activeRows = activeRes.data || [];

    const filteredActive = activeRows.filter(r => {
      if (branchFilter === 'ALL') return true;
      return ad2NormBranchKey(r.sucursal, null) === branchFilter;
    });

    const pickedByHour = Array(24).fill(0);
    const uniqueCompletedOrders = new Set();
    const pickerStats = new Map();
    let totalUnits = 0;
    let firstScanMs = Infinity;
    let lastScanMs = 0;

    logs.forEach(row => {
      const parts = ad2ChileParts(row.created_at);
      if (!parts || parts.ymd !== todayYmd) return;

      const bKey = ad2NormBranchKey(row.sucursal, null);
      if (branchFilter !== 'ALL' && bKey !== branchFilter) return;

      const estado = String(row.estado || '').trim().toUpperCase();
      const pickerRaw = String(row.picker || '').trim();
      const pickerNorm = pickerRaw.toUpperCase();
      const isSystem = AD2_SYSTEM_PICKERS.has(pickerNorm);
      const tsMs = new Date(row.created_at).getTime();

      if (!isSystem && !isNaN(tsMs)) {
        if (tsMs < firstScanMs) firstScanMs = tsMs;
        if (tsMs > lastScanMs) lastScanMs = tsMs;

        if (!pickerStats.has(pickerNorm)) {
          pickerStats.set(pickerNorm, {
            name: pickerRaw,
            branch: AD2_BRANCH_META[bKey]?.short || row.sucursal || 'General',
            ordersSet: new Set(),
            units: 0,
            timestamps: []
          });
        }
        pickerStats.get(pickerNorm).timestamps.push(tsMs);
      }

      if (AD2_PICKER_COMPLETED.has(estado)) {
        const orderKey = `${String(row.pedido || row.id).trim().toUpperCase()}`;
        if (!uniqueCompletedOrders.has(orderKey)) {
          uniqueCompletedOrders.add(orderKey);
          pickedByHour[parts.hour]++;

          let qty = 1;
          const summaryStr = String(row.items_summary || '');
          const matches = summaryStr.match(/(?:x|×)\s*(\d+)/gi);
          if (matches && matches.length > 0) {
            qty = matches.reduce((acc, m) => acc + (parseInt(m.replace(/[^\d]/g, ''), 10) || 1), 0);
          }
          totalUnits += qty;

          if (!isSystem && pickerStats.has(pickerNorm)) {
            const pObj = pickerStats.get(pickerNorm);
            pObj.ordersSet.add(orderKey);
            pObj.units += qty;
          }
        }
      }
    });

    const leaderboard = Array.from(pickerStats.values()).map(p => {
      p.timestamps.sort((a, b) => a - b);
      let idleMin = 0;
      for (let i = 1; i < p.timestamps.length; i++) {
        const gapMin = (p.timestamps[i] - p.timestamps[i - 1]) / 60000;
        if (gapMin >= 15 && gapMin <= 180) idleMin += Math.round(gapMin);
      }
      const spanHours = p.timestamps.length >= 2
        ? Math.max(0.5, (p.timestamps[p.timestamps.length - 1] - p.timestamps[0]) / 3600000)
        : 1;
      const ordersCount = p.ordersSet.size;
      return {
        name: p.name,
        branch: p.branch,
        orders: ordersCount,
        units: p.units,
        perHour: +(ordersCount / spanHours).toFixed(1),
        idleMin
      };
    })
      .filter(p => p.orders > 0)
      .sort((a, b) => b.orders - a.orders)
      .slice(0, 8);

    const activeSpanHours = (lastScanMs > firstScanMs)
      ? Math.max(1, (lastScanMs - firstScanMs) / 3600000)
      : 1;

    return {
      available: true,
      pickedToday: uniqueCompletedOrders.size,
      unitsToday: totalUnits,
      activeQueueCount: filteredActive.length,
      activePickersCount: leaderboard.length,
      picksPerHour: +(uniqueCompletedOrders.size / activeSpanHours).toFixed(1),
      pickedByHour,
      leaderboard
    };
  } catch (err) {
    console.warn('[AdminDashboardV2] Sistema Picker no disponible:', err?.message || err);
    return empty;
  }
}

async function ad2FetchOperationalSignals(comercio) {
  const incEnabled = window.STOCKA_INCIDENCIAS_MODULE_ENABLED === true;

  let decQ = supabase
    .from('stock_declarations')
    .select('id, title, status, quantity_declared, volume_declared, estimated_arrival_type, estimated_arrival_date, estimated_arrival_period, created_at, comercio, warehouse_id, warehouses(id, name)')
    .order('created_at', { ascending: false })
    .limit(60);
  if (comercio) decQ = decQ.eq('comercio', comercio);

  let ticketsQ = supabase
    .from('tickets')
    .select('id, comercio, subject, category, priority, status, created_at')
    .in('status', ['abierto', 'en_proceso'])
    .order('created_at', { ascending: false })
    .limit(120);
  if (comercio) ticketsQ = ticketsQ.eq('comercio', comercio);

  let rmaQ = supabase
    .from('reverse_logistics')
    .select('id, comercio, status, workflow_status, tipo, tipo_movimiento, created_at')
    .order('created_at', { ascending: false })
    .limit(150);
  if (comercio) rmaQ = rmaQ.eq('comercio', comercio);

  const queries = [
    ad2SafeQuery(decQ, []),
    ad2SafeQuery(ticketsQ, []),
    ad2SafeQuery(rmaQ, []),
    ad2SafeQuery(() => supabase.from('envios_alertas_admin').select('pedido_referencia, tipo_alerta').limit(200), []),
    ad2SafeQuery(() => supabase.from('quote_leads').select('id, status, created_at').limit(300), []),
    ad2SafeQuery(() => supabase.from('onboarding_requests').select('id, status, nombre_fantasia, created_at').in('status', ['pending', 'pending_contract']).limit(100), []),
    ad2SafeQuery(() => supabase.from('v_comercios_config').select('nombre'), []),
    ad2SafeQuery(() => supabase.from('survey_responses').select('id, rating_score, nps_score, nps_category, completed_at').order('completed_at', { ascending: false }).limit(200), []),
    incEnabled
      ? ad2SafeQuery(() => {
          let iq = supabase.from('incidencias').select('id, comercio, title, severity, status, created_at').eq('status', 'pendiente').limit(100);
          if (comercio) iq = iq.eq('comercio', comercio);
          return iq;
        }, [])
      : Promise.resolve({ data: [], error: null })
  ];

  const [decRes, tktRes, rmaRes, shipAlertRes, leadsRes, onbRes, commRes, survRes, incRes] = await Promise.all(queries);

  const allDecs = decRes.data || [];
  const activeInbound = allDecs.filter(d => !['Recibido Conforme', 'Recibido con Incidencias', 'Completada', 'Cancelado'].includes(d.status));

  const allOpenTickets = tktRes.data || [];
  const redzoneTickets = allOpenTickets.filter(t => String(t.subject || '').toUpperCase().startsWith('[SOLICITUD DE BAJA]'));
  const supportTickets = allOpenTickets.filter(t => !String(t.subject || '').toUpperCase().startsWith('[SOLICITUD DE BAJA]'));
  const urgentTickets = supportTickets.filter(t => ['urgente', 'alta'].includes(String(t.priority || '').toLowerCase()));

  const activeRmas = (rmaRes.data || []).filter(r => {
    const st = String(r.status || '').toLowerCase();
    const wf = String(r.workflow_status || '').toLowerCase();
    return !['completado', 'cerrado', 'cancelado', 'rechazado', 'resuelto'].includes(st) &&
           !['completado', 'cerrado', 'cancelado', 'rechazado'].includes(wf);
  });

  const shipAlerts = shipAlertRes.data || [];
  const openLeads = (leadsRes.data || []).filter(l => {
    const st = String(l.status || 'nuevo').toLowerCase();
    return !['convertido', 'descartado', 'perdido', 'cerrado'].includes(st);
  });
  const pendingOnboarding = onbRes.data || [];
  const configuredMerchantsCount = (commRes.data || []).length;

  const surveyRows = survRes.data || [];
  const rated = surveyRows.filter(s => s.rating_score !== null && s.rating_score !== undefined && Number(s.rating_score) > 0);
  const avgCsat = rated.length > 0
    ? +(rated.reduce((acc, s) => acc + Number(s.rating_score), 0) / rated.length).toFixed(2)
    : null;
  const npsRows = surveyRows.filter(s => s.nps_score !== null && s.nps_score !== undefined);
  let npsScore = null;
  if (npsRows.length > 0) {
    const prom = npsRows.filter(s => Number(s.nps_score) >= 9).length;
    const detr = npsRows.filter(s => Number(s.nps_score) <= 6).length;
    npsScore = Math.round(((prom - detr) / npsRows.length) * 100);
  }

  return {
    activeInbound,
    inboundTotalM3: activeInbound.reduce((a, d) => a + (parseFloat(d.volume_declared || 0) || 0), 0),
    supportTickets,
    urgentTicketsCount: urgentTickets.length,
    redzoneTickets,
    activeRmas,
    shipAlertsCount: shipAlerts.length,
    openIncidencias: incRes.data || [],
    incidenciasEnabled: incEnabled,
    openLeadsCount: openLeads.length,
    pendingOnboarding,
    configuredMerchantsCount,
    avgCsat,
    npsScore,
    surveyCount: surveyRows.length
  };
}

// ============================================================================
// BLOQUE FINANCIERO (SOLO EJECUTADO SI isFinanceAuthorized === true)
// ============================================================================

async function ad2FetchFinanceBundle(comercio) {
  if (!ad2State.isFinanceAuthorized) return null;

  const thirtyDaysAgo = ad2AddDaysYmd(ad2ChileParts(new Date()).ymd, -29);

  const [periodsRes, mappingsRes, reportsRes, statusRes, extraRes, volDailyRes] = await Promise.all([
    ad2SafeQuery(() => supabase.from('billing_periods').select('id, name, period_month, period_year, status'), []),
    ad2SafeQuery(() => supabase.from('billing_mappings').select('comercio_nombre, billing_name'), []),
    ad2SafeQuery(() => {
      let q = supabase.from('payment_reports').select('id, period_id, comercio, monto, servicio, status, created_at').eq('status', 'pendiente');
      if (comercio) q = q.ilike('comercio', comercio);
      return q;
    }, []),
    ad2SafeQuery(() => supabase.from('commerce_billing_status').select('comercio, al_dia').eq('al_dia', false), []),
    ad2SafeQuery(() => {
      let q = supabase.from('extra_billing_charges').select('id, comercio, monto, status, fecha, periodo_id').eq('status', 'pendiente');
      if (comercio) q = q.ilike('comercio', comercio);
      return q;
    }, []),
    ad2SafeQuery(() => {
      let q = supabase
        .from('comercios_volumen_diario')
        .select('fecha, comercio, volumen')
        .gte('fecha', thirtyDaysAgo)
        .order('fecha', { ascending: true })
        .limit(6000);
      if (comercio) q = q.ilike('comercio', comercio);
      return q;
    }, [])
  ]);

  const sortedPeriods = [...(periodsRes.data || [])].sort((a, b) => {
    const ya = ad2ParsePeriodYM(a);
    const yb = ad2ParsePeriodYM(b);
    return (yb.year - ya.year) || (yb.month - ya.month);
  });

  const last6Periods = sortedPeriods.slice(0, 6);
  const last6Ids = last6Periods.map(p => p.id);

  let records = [];
  if (last6Ids.length > 0) {
    const recRes = await ad2SafeQuery(() => {
      let q = supabase
        .from('billing_records')
        .select('id, period_id, comercio, fecha_limite, fecha_limite_enviame, desglose_fulfillment, total_fulfillment, abono_fulfillment, pago_fulfillment, factura_fulfillment, enviame, abono_enviame, pago_enviame, factura_enviame, observation_status, observation_status_enviame')
        .in('period_id', last6Ids)
        .limit(3000);
      if (comercio) q = q.ilike('comercio', comercio);
      return q;
    }, []);
    records = recRes.data || [];
  }

  // Seleccionar periodo por defecto
  if (!ad2State.financePeriodId || !sortedPeriods.some(p => p.id === ad2State.financePeriodId)) {
    const activeP = sortedPeriods.find(p => p.status === 'activo') || sortedPeriods[0];
    ad2State.financePeriodId = activeP ? activeP.id : '';
  }

  // Mapeo de holdings
  const mappingByCommerce = {};
  (mappingsRes.data || []).forEach(m => {
    if (m?.comercio_nombre && m?.billing_name) {
      mappingByCommerce[String(m.comercio_nombre).trim().toUpperCase()] = String(m.billing_name).trim();
    }
  });

  // Serie diaria volumen m³ (últimos 30d)
  const volByDate = new Map();
  (volDailyRes.data || []).forEach(r => {
    if (!r?.fecha) return;
    volByDate.set(r.fecha, (volByDate.get(r.fecha) || 0) + (parseFloat(r.volumen || 0) || 0));
  });
  const dailyVolumeSeries = Array.from(volByDate.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([fecha, volumen]) => ({ fecha, volumen: +volumen.toFixed(2) }));

  return {
    periods: sortedPeriods,
    last6Periods,
    records,
    mappingByCommerce,
    pendingReports: reportsRes.data || [],
    pausedCommerces: statusRes.data || [],
    pendingExtraCharges: extraRes.data || [],
    dailyVolumeSeries
  };
}

function ad2ClassifyBillingAging(pendAmount, pagoStatus, fechaLimite) {
  if (pendAmount <= 0 || ['Recibido', 'aprobado', 'Sin movimientos', 'incobrable'].includes(pagoStatus)) {
    return { isPending: false, isOverdue: false, bucket: null, daysLate: 0 };
  }
  const todayYmd = ad2ChileParts(new Date()).ymd;
  const todayMs = new Date(`${todayYmd}T12:00:00Z`).getTime();

  if (!fechaLimite) {
    const forcedOverdue = pagoStatus === 'Atrasado';
    return {
      isPending: true,
      isOverdue: forcedOverdue,
      bucket: forcedOverdue ? 'over_1_7' : 'due_plus',
      daysLate: forcedOverdue ? 1 : 0
    };
  }

  const dueMs = new Date(`${String(fechaLimite).slice(0, 10)}T12:00:00Z`).getTime();
  const diffDays = Math.round((todayMs - dueMs) / 86400000); // >0 vencido, <=0 por vencer

  if (diffDays > 0 || pagoStatus === 'Atrasado') {
    const late = Math.max(1, diffDays);
    const bucket = late > 15 ? 'over_15' : (late >= 8 ? 'over_8_15' : 'over_1_7');
    return { isPending: true, isOverdue: true, bucket, daysLate: late };
  }

  const daysUntil = Math.abs(diffDays);
  const bucket = daysUntil <= 3 ? 'due_3' : (daysUntil <= 7 ? 'due_7' : 'due_plus');
  return { isPending: true, isOverdue: false, bucket, daysLate: 0 };
}

function ad2ComputeFinanceAnalytics(finBundle, periodId) {
  if (!finBundle) return null;
  const targetId = periodId || finBundle.periods[0]?.id || '';
  const records = (finBundle.records || []).filter(r => r.period_id === targetId);
  const pausedSet = new Set((finBundle.pausedCommerces || []).map(s => String(s.comercio || '').trim().toUpperCase()));

  let fulfFact = 0, envFact = 0, fulfRec = 0, envRec = 0, overdueAmt = 0, inTimeAmt = 0;
  let invoicesPending = 0, obsPending = 0;

  const aging = {
    over_15:  { label: 'Vencido +15d', color: '#b91c1c', amount: 0, count: 0 },
    over_8_15:{ label: 'Vencido 8–15d', color: '#ef4444', amount: 0, count: 0 },
    over_1_7: { label: 'Vencido 1–7d', color: '#fb7185', amount: 0, count: 0 },
    due_3:    { label: 'Vence ≤ 3d', color: '#f59e0b', amount: 0, count: 0 },
    due_7:    { label: 'Vence 4–7d', color: '#0ea5e9', amount: 0, count: 0 },
    due_plus: { label: 'Vence +7d / S.Plazo', color: '#6366f1', amount: 0, count: 0 }
  };

  const commerceStatusMap = new Map();

  records.forEach(r => {
    const tf = Math.max(0, Number(r.total_fulfillment) || 0);
    const af = Math.max(0, Number(r.abono_fulfillment) || 0);
    const pf = Math.max(0, tf - af);

    const te = Math.max(0, Number(r.enviame) || 0);
    const ae = Math.max(0, Number(r.abono_enviame) || 0);
    const pe = Math.max(0, te - ae);

    fulfFact += tf;
    envFact += te;
    fulfRec += Math.min(tf, af);
    envRec += Math.min(te, ae);

    if (tf > 0 && ['Facturar', 'Esperando'].includes(r.factura_fulfillment)) invoicesPending++;
    if (te > 0 && ['Facturar', 'Esperando'].includes(r.factura_enviame)) invoicesPending++;
    if (r.observation_status === 'pendiente') obsPending++;
    if (r.observation_status_enviame === 'pendiente') obsPending++;

    const cName = String(r.comercio || '').trim();
    const cNorm = cName.toUpperCase();
    if (!commerceStatusMap.has(cNorm)) {
      commerceStatusMap.set(cNorm, {
        comercio: cName,
        fact: 0,
        pend: 0,
        overdue: 0,
        maxDaysLate: 0,
        isPaused: pausedSet.has(cNorm)
      });
    }
    const cObj = commerceStatusMap.get(cNorm);
    cObj.fact += (tf + te);
    cObj.pend += (pf + pe);

    [[pf, r.pago_fulfillment, r.fecha_limite], [pe, r.pago_enviame, r.fecha_limite_enviame]].forEach(([pend, st, due]) => {
      const ag = ad2ClassifyBillingAging(pend, st, due);
      if (!ag.isPending) return;
      if (aging[ag.bucket]) {
        aging[ag.bucket].amount += pend;
        aging[ag.bucket].count++;
      }
      if (ag.isOverdue) {
        overdueAmt += pend;
        cObj.overdue += pend;
        if (ag.daysLate > cObj.maxDaysLate) cObj.maxDaysLate = ag.daysLate;
      } else {
        inTimeAmt += pend;
      }
    });
  });

  const totalFact = fulfFact + envFact;
  const totalRec = fulfRec + envRec;
  const collectedPct = totalFact > 0 ? +((totalRec / totalFact) * 100).toFixed(1) : 0;

  const topOverdue = Array.from(commerceStatusMap.values())
    .filter(c => c.overdue > 0)
    .sort((a, b) => b.overdue - a.overdue)
    .slice(0, 6);

  // Tendencia últimos 6 periodos (cronológico ascendente)
  const sixMonthSeries = [...(finBundle.last6Periods || [])].reverse().map(p => {
    const pRecs = (finBundle.records || []).filter(r => r.period_id === p.id);
    let f = 0, e = 0, rec = 0;
    pRecs.forEach(r => {
      const tf = Math.max(0, Number(r.total_fulfillment) || 0);
      const te = Math.max(0, Number(r.enviame) || 0);
      f += tf;
      e += te;
      rec += Math.min(tf, Math.max(0, Number(r.abono_fulfillment) || 0)) +
             Math.min(te, Math.max(0, Number(r.abono_enviame) || 0));
    });
    const tot = f + e;
    return {
      id: p.id,
      name: p.name,
      shortName: String(p.name || '').replace(/(\w{3})\w+\s+(\d{4})/, (_, m, y) => `${m} ${y.slice(2)}`),
      fulfillment: f,
      enviame: e,
      total: tot,
      collectedPct: tot > 0 ? +((rec / tot) * 100).toFixed(1) : 0
    };
  });

  // Periodo previo para MoM
  const currIdx = (finBundle.periods || []).findIndex(p => p.id === targetId);
  const prevPeriod = currIdx >= 0 ? finBundle.periods[currIdx + 1] : null;
  let prevTotalFact = 0;
  if (prevPeriod) {
    (finBundle.records || [])
      .filter(r => r.period_id === prevPeriod.id)
      .forEach(r => {
        prevTotalFact += Math.max(0, Number(r.total_fulfillment) || 0) + Math.max(0, Number(r.enviame) || 0);
      });
  }

  const pendingExtraAmount = (finBundle.pendingExtraCharges || []).reduce((acc, c) => acc + (Number(c.monto) || 0), 0);

  return {
    periodId: targetId,
    periodObj: (finBundle.periods || []).find(p => p.id === targetId) || null,
    fulfFact,
    envFact,
    totalFact,
    prevTotalFact,
    fulfRec,
    envRec,
    totalRec,
    collectedPct,
    overdueAmt,
    inTimeAmt,
    invoicesPending,
    obsPending,
    aging,
    topOverdue,
    commerceStatusMap,
    sixMonthSeries,
    pendingReportsCount: (finBundle.pendingReports || []).length,
    pausedCommercesCount: (finBundle.pausedCommerces || []).length,
    pendingExtraCount: (finBundle.pendingExtraCharges || []).length,
    pendingExtraAmount
  };
}

// ============================================================================
// DESTRUCTOR Y TEMA DE CHART.JS
// ============================================================================

function ad2DestroyCharts() {
  Object.keys(ad2Charts).forEach(k => {
    try {
      if (ad2Charts[k] && typeof ad2Charts[k].destroy === 'function') {
        ad2Charts[k].destroy();
      }
    } catch (e) {}
    delete ad2Charts[k];
  });
  destroyMonthlyCharts();
}

function ad2GetChartTheme() {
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

function ad2EnsureThemeObserver() {
  if (ad2ThemeObserver) return;
  ad2ThemeObserver = new MutationObserver(() => {
    if (!document.getElementById('ad2-tab-content')) return;
    if (ad2State.activeTab === 'monthly') {
      drawAllMonthlyCharts();
    } else if (ad2State.data) {
      ad2RenderChartsForActiveTab();
    }
  });
  ad2ThemeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  });
}

// ============================================================================
// NAVEGACIÓN A MÓDULOS DE ADMIN
// ============================================================================

window.ad2Navigate = function(viewName) {
  if (!viewName) return;
  const nav = document.querySelector(`.nav-item[data-view="${viewName}"]`);
  if (nav) nav.click();
};

window.ad2SetTab = function(tabKey) {
  if (tabKey === 'finance' && !ad2State.isFinanceAuthorized) {
    tabKey = 'overview';
  }
  ad2State.activeTab = tabKey;
  document.querySelectorAll('.ad2-tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.ad2Tab === tabKey);
  });
  const periodSel = document.getElementById('ad2-period-select');
  if (periodSel) {
    periodSel.style.opacity = tabKey === 'monthly' ? '0.5' : '1';
    periodSel.disabled = tabKey === 'monthly';
  }
  ad2RenderActiveTabBody();
};

window.ad2MonthlyReload = function(force = false) {
  const contentEl = document.getElementById('ad2-tab-content');
  if (!contentEl) return;
  return loadAndRenderMonthlyTab(contentEl, {
    branch: ad2State.branch,
    comercio: ad2State.comercio,
    force
  });
};

window.ad2SetFinancePeriod = function(periodId) {
  if (!ad2State.isFinanceAuthorized) return;
  ad2State.financePeriodId = periodId;
  ad2RenderActiveTabBody();
};

window.ad2SetFinanceTaxMode = function(mode) {
  if (!ad2State.isFinanceAuthorized) return;
  ad2State.financeTaxMode = mode === 'net' ? 'net' : 'gross';
  ad2RenderActiveTabBody();
};

// ============================================================================
// RENDERIZADO PRINCIPAL Y POR PESTAÑA
// ============================================================================

export async function renderAdminDashboardV2(forceRefresh = false) {
  if (window._suppressDashboardForOrderPage || window._activeSingleOrderPageId) {
    return;
  }
  const appContent = document.getElementById('app-content');
  if (!appContent) return;

  ad2EnsureThemeObserver();
  await ad2ResolveFinanceAuth();

  // Cargar lista de comercios desde caché o Supabase
  const cachedCom = typeof window.getDashboardCache === 'function'
    ? window.getDashboardCache('admin_comercios_v1', 300000)
    : null;
  if (Array.isArray(cachedCom?.data) && cachedCom.data.length > 0) {
    ad2State.comerciosList = cachedCom.data;
  }

  // Renderizar carcasa inicial (0ms)
  ad2RenderShell(appContent);

  // Poblar selector de comercios en paralelo si no estaba en caché
  if (ad2State.comerciosList.length === 0 || forceRefresh) {
    ad2SafeQuery(() => supabase.from('v_comercios_config').select('nombre').order('nombre', { ascending: true }), [])
      .then(res => {
        if (Array.isArray(res.data) && res.data.length > 0) {
          ad2State.comerciosList = res.data;
          if (typeof window.setDashboardCache === 'function') {
            window.setDashboardCache('admin_comercios_v1', res.data);
          }
          const sel = document.getElementById('admin-dashboard-commerce-select');
          if (sel) {
            const cur = sel.value;
            sel.innerHTML = `<option value="">-- Todos los Comercios --</option>` +
              res.data.map(c => `<option value="${ad2Esc(c.nombre)}">${ad2Esc(c.nombre)}</option>`).join('');
            if (cur) sel.value = cur;
          }
        }
      });
  }

  await ad2LoadAndRender(forceRefresh);
}

function ad2RenderShell(container) {
  const periodLabelMap = { 1: 'Hoy (En vivo)', 7: 'Últimos 7 días', 30: 'Últimos 30 días', 90: 'Últimos 90 días' };

  container.innerHTML = `
    <div class="ad2-wrapper" id="ad2-dashboard-root">
      <header class="ad2-header-card">
        <div class="ad2-header-top">
          <div class="ad2-title-block">
            <div class="ad2-badge-row">
              <span class="ad2-pill ad2-pill-primary"><i class="ri-radar-line"></i> Torre Ejecutiva 2.0</span>
              <span id="ad2-source-pill" class="ad2-pill ad2-pill-neutral">Sincronizando...</span>
            </div>
            <h2 class="ad2-title">Dashboard Admin WMS STOCKA</h2>
            <p class="ad2-subtitle">KPIs en vivo de fulfillment, SLA de cortes, picking multibodega y retención de cartera.</p>
          </div>

          <div class="ad2-controls">
            <select id="ad2-period-select" class="ad2-select" title="Rango temporal" ${ad2State.activeTab === 'monthly' ? 'disabled style="opacity:0.5;"' : ''}>
              ${[1, 7, 30, 90].map(d => `<option value="${d}" ${ad2State.days === d ? 'selected' : ''}>${periodLabelMap[d]}</option>`).join('')}
            </select>

            <select id="ad2-branch-select" class="ad2-select" title="Sucursal física">
              <option value="ALL" ${ad2State.branch === 'ALL' ? 'selected' : ''}>Todas las sucursales</option>
              <option value="NUNOA" ${ad2State.branch === 'NUNOA' ? 'selected' : ''}>Sucursal Ñuñoa</option>
              <option value="LA_REINA" ${ad2State.branch === 'LA_REINA' ? 'selected' : ''}>Sucursal La Reina</option>
              <option value="RECOLETA" ${ad2State.branch === 'RECOLETA' ? 'selected' : ''}>Sucursal Recoleta</option>
              <option value="CENTRAL" ${ad2State.branch === 'CENTRAL' ? 'selected' : ''}>Hub Bodega Central</option>
            </select>

            <select id="admin-dashboard-commerce-select" class="ad2-select" style="min-width: 195px; max-width: 240px;" title="Filtrar por comercio">
              <option value="">-- Todos los Comercios --</option>
              ${ad2State.comerciosList.map(c => `<option value="${ad2Esc(c.nombre)}" ${ad2State.comercio === c.nombre ? 'selected' : ''}>${ad2Esc(c.nombre)}</option>`).join('')}
            </select>

            <button type="button" class="btn btn-primary btn-sm" style="height: 36px; padding: 0 0.85rem; font-size: 0.78rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.35rem; border-radius: 8px;"
              onclick="window.openInventoryCoverageModule ? window.openInventoryCoverageModule(document.getElementById('admin-dashboard-commerce-select')?.value || '') : window.ad2Navigate('inventory_coverage_admin')">
              <i class="ri-pulse-line"></i> Cobertura 30d
            </button>

            <button type="button" id="ad2-refresh-btn" class="ad2-icon-btn" title="Refrescar métricas desde Supabase">
              <i class="ri-refresh-line"></i>
            </button>
          </div>
        </div>

        <div class="ad2-tabs-bar">
          <div class="ad2-tabs-list" role="tablist">
            <button type="button" class="ad2-tab-btn ${ad2State.activeTab === 'overview' ? 'active' : ''}" data-ad2-tab="overview" onclick="window.ad2SetTab('overview')">
              <i class="ri-dashboard-3-line"></i> Resumen 360°
            </button>
            <button type="button" class="ad2-tab-btn ${ad2State.activeTab === 'ops' ? 'active' : ''}" data-ad2-tab="ops" onclick="window.ad2SetTab('ops')">
              <i class="ri-pulse-line"></i> Operación &amp; SLA
              <span id="ad2-badge-ops" class="ad2-tab-badge" style="display:none;">0</span>
            </button>
            <button type="button" class="ad2-tab-btn ${ad2State.activeTab === 'monthly' ? 'active' : ''}" data-ad2-tab="monthly" onclick="window.ad2SetTab('monthly')">
              <i class="ri-calendar-2-line"></i> Comparativa Mensual
            </button>
            ${ad2State.isFinanceAuthorized ? `
              <button type="button" class="ad2-tab-btn ${ad2State.activeTab === 'finance' ? 'active' : ''}" data-ad2-tab="finance" onclick="window.ad2SetTab('finance')">
                <i class="ri-funds-box-line"></i> Finanzas &amp; m³
                <span id="ad2-badge-fin" class="ad2-tab-badge danger" style="display:none;">0</span>
              </button>
            ` : ''}
            <button type="button" class="ad2-tab-btn ${ad2State.activeTab === 'crm' ? 'active' : ''}" data-ad2-tab="crm" onclick="window.ad2SetTab('crm')">
              <i class="ri-group-line"></i> Cartera &amp; Churn
              <span id="ad2-badge-crm" class="ad2-tab-badge danger" style="display:none;">0</span>
            </button>
          </div>

          <div class="ad2-meta-strip" id="ad2-meta-strip">
            <span><i class="ri-time-line"></i> Cargando datos...</span>
          </div>
        </div>
      </header>

      <div id="ad2-tab-content">
        <div class="ad2-skeleton-grid">
          <div class="ad2-skeleton-box"></div>
          <div class="ad2-skeleton-box"></div>
          <div class="ad2-skeleton-box"></div>
          <div class="ad2-skeleton-box"></div>
          <div class="ad2-skeleton-box"></div>
          <div class="ad2-skeleton-box"></div>
        </div>
      </div>
    </div>
  `;

  // Wire filters
  document.getElementById('ad2-period-select')?.addEventListener('change', e => {
    ad2State.days = parseInt(e.target.value, 10) || 30;
    ad2LoadAndRender(false);
  });
  document.getElementById('ad2-branch-select')?.addEventListener('change', e => {
    ad2State.branch = e.target.value || 'ALL';
    if (ad2State.activeTab === 'monthly') {
      ad2State.data = null;
      window.ad2MonthlyReload(false);
    } else {
      ad2LoadAndRender(false);
    }
  });
  document.getElementById('admin-dashboard-commerce-select')?.addEventListener('change', e => {
    ad2State.comercio = e.target.value || '';
    if (ad2State.activeTab === 'monthly') {
      ad2State.data = null;
      window.ad2MonthlyReload(false);
    } else {
      ad2LoadAndRender(false);
    }
  });
  document.getElementById('ad2-refresh-btn')?.addEventListener('click', () => {
    ad2MemCache.clear();
    clearMonthlyCache();
    if (typeof window.clearDashboardCache === 'function') {
      window.clearDashboardCache('admin_comercios_v1');
    }
    if (ad2State.activeTab === 'monthly') {
      ad2State.data = null;
      window.ad2MonthlyReload(true);
    } else {
      ad2LoadAndRender(true);
    }
  });
}

async function ad2LoadAndRender(forceRefresh = false) {
  const contentEl = document.getElementById('ad2-tab-content');
  if (!contentEl) return;

  const cacheKey = `${ad2State.days}|${ad2State.branch}|${ad2State.comercio}|${ad2State.isFinanceAuthorized ? 'F1' : 'F0'}`;
  const cached = !forceRefresh ? ad2MemCache.get(cacheKey) : null;
  if (cached && (Date.now() - cached.ts) < AD2_CACHE_TTL_MS) {
    ad2State.data = cached.data;
    ad2State.lastLoadedAt = cached.ts;
    ad2State.fromCache = true;
    ad2UpdateHeaderIndicators();
    ad2RenderActiveTabBody();
    return;
  }

  const seq = ++ad2State.requestSeq;
  ad2State.isLoading = true;
  const refreshIcon = document.querySelector('#ad2-refresh-btn i');
  if (refreshIcon) refreshIcon.classList.add('ri-spin');

  contentEl.innerHTML = `
    <div class="ad2-skeleton-grid" style="margin-bottom: 1rem;">
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
      <div class="ad2-skeleton-box"></div>
    </div>
    <div class="ad2-panel" style="padding: 2rem; text-align: center; color: var(--color-text-muted);">
      <i class="ri-loader-4-line ri-spin" style="font-size: 1.5rem; color: var(--color-primary);"></i>
      <div style="margin-top: 0.45rem; font-size: 0.85rem; font-weight: 600;">Consolidando métricas en vivo de WMS STOCKA...</div>
    </div>
  `;

  try {
    const t0 = performance.now();
    const [ordersPack, invData, pickerData, opsSignals, financeBundle] = await Promise.all([
      ad2FetchOrdersSummary(ad2State.days, ad2State.comercio, ad2State.branch),
      ad2FetchInventoryAndBranches(ad2State.comercio, ad2State.branch),
      ad2FetchPickerLiveToday(ad2State.branch),
      ad2FetchOperationalSignals(ad2State.comercio),
      ad2State.isFinanceAuthorized ? ad2FetchFinanceBundle(ad2State.comercio) : Promise.resolve(null)
    ]);

    if (seq !== ad2State.requestSeq) return; // Descartar respuesta obsoleta

    const bundle = {
      orders: ordersPack.summary,
      ordersSource: ordersPack.source,
      ordersTruncated: ordersPack.truncated,
      inv: invData,
      picker: pickerData,
      ops: opsSignals,
      finance: financeBundle,
      loadMs: Math.round(performance.now() - t0)
    };

    const nowTs = Date.now();
    ad2MemCache.set(cacheKey, { ts: nowTs, data: bundle });
    ad2State.data = bundle;
    ad2State.lastLoadedAt = nowTs;
    ad2State.fromCache = false;

    ad2UpdateHeaderIndicators();
    ad2RenderActiveTabBody();
  } catch (err) {
    console.error('[AdminDashboardV2] Error cargando métricas:', err);
    if (seq === ad2State.requestSeq && contentEl) {
      contentEl.innerHTML = `
        <div class="ad2-panel" style="padding: 2rem; text-align: center;">
          <i class="ri-error-warning-line" style="font-size: 2rem; color: var(--color-danger);"></i>
          <h4 style="margin: 0.5rem 0 0.25rem;">Error al consolidar métricas del dashboard</h4>
          <p style="margin: 0 0 1rem; font-size: 0.82rem; color: var(--color-text-muted);">${ad2Esc(err.message || 'Error inesperado')}</p>
          <button type="button" class="btn btn-primary btn-sm" onclick="window.refreshAdminDashboardV2(true)">Reintentar</button>
        </div>
      `;
    }
  } finally {
    ad2State.isLoading = false;
    if (refreshIcon) refreshIcon.classList.remove('ri-spin');
  }
}

function ad2UpdateHeaderIndicators() {
  const d = ad2State.data;
  if (!d) return;

  const sourcePill = document.getElementById('ad2-source-pill');
  if (sourcePill) {
    const modeTxt = d.ordersSource === 'rpc' ? 'RPC En Vivo' : 'Consulta Paginada';
    sourcePill.className = 'ad2-pill ad2-pill-success';
    sourcePill.innerHTML = `<i class="ri-database-2-line"></i> ${modeTxt} (${d.loadMs} ms)`;
  }

  const metaEl = document.getElementById('ad2-meta-strip');
  if (metaEl && ad2State.lastLoadedAt) {
    const hhmm = new Date(ad2State.lastLoadedAt).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
    metaEl.innerHTML = `
      <span><i class="ri-time-line"></i> Actualizado ${hhmm}${ad2State.fromCache ? ' (caché)' : ''}</span>
      ${d.ordersTruncated ? '<span class="ad2-pill ad2-pill-warning" title="Ejecuta supabase_schema_admin_dashboard_v2.sql para agregación sin tope">Tope 15k filas</span>' : ''}
    `;
  }

  // Badges en pestañas
  const overdue = d.orders?.pipeline?.overdue_24h || 0;
  const opsBadge = document.getElementById('ad2-badge-ops');
  if (opsBadge) {
    opsBadge.style.display = overdue > 0 ? 'inline-block' : 'none';
    opsBadge.textContent = overdue;
  }

  const finBadge = document.getElementById('ad2-badge-fin');
  if (finBadge && ad2State.isFinanceAuthorized && d.finance) {
    const pendReports = (d.finance.pendingReports || []).length;
    finBadge.style.display = pendReports > 0 ? 'inline-block' : 'none';
    finBadge.textContent = pendReports;
  }

  const churnCount = (d.orders?.by_merchant || []).filter(m => m.prev_orders >= 5 && ((m.current_orders - m.prev_orders) / m.prev_orders) <= -0.25).length;
  const crmBadge = document.getElementById('ad2-badge-crm');
  if (crmBadge) {
    const alerts = churnCount + (d.ops?.redzoneTickets?.length || 0);
    crmBadge.style.display = alerts > 0 ? 'inline-block' : 'none';
    crmBadge.textContent = alerts;
  }
}

function ad2RenderActiveTabBody() {
  const contentEl = document.getElementById('ad2-tab-content');
  if (!contentEl) return;

  if (ad2State.activeTab === 'monthly') {
    ad2DestroyCharts();
    return loadAndRenderMonthlyTab(contentEl, {
      branch: ad2State.branch,
      comercio: ad2State.comercio,
      force: false
    });
  }

  if (!ad2State.data) {
    ad2LoadAndRender(false);
    return;
  }

  ad2DestroyCharts();
  const d = ad2State.data;
  const finStats = ad2State.isFinanceAuthorized && d.finance
    ? ad2ComputeFinanceAnalytics(d.finance, ad2State.financePeriodId)
    : null;

  if (ad2State.activeTab === 'ops') {
    contentEl.innerHTML = ad2BuildOpsTabHtml(d);
  } else if (ad2State.activeTab === 'finance' && ad2State.isFinanceAuthorized) {
    contentEl.innerHTML = ad2BuildFinanceTabHtml(d, finStats);
  } else if (ad2State.activeTab === 'crm') {
    contentEl.innerHTML = ad2BuildCrmTabHtml(d);
  } else {
    ad2State.activeTab = 'overview';
    contentEl.innerHTML = ad2BuildOverviewTabHtml(d, finStats);
  }

  requestAnimationFrame(() => ad2RenderChartsForActiveTab(finStats));
}

// ============================================================================
// FRANJA COMPACTA DE ACCIÓN HOY (SIN CALENDARIO NI SEMÁFORO DE INTEGRACIONES)
// ============================================================================

function ad2BuildActionStripHtml(d, finStats) {
  const chips = [];
  const pipe = d.orders.pipeline || {};

  if (pipe.overdue_24h > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip danger" onclick="window.ad2Navigate('orders_admin')">
        <i class="ri-alarm-warning-fill"></i> <strong>${ad2FmtInt(pipe.overdue_24h)}</strong> pedidos &gt;24h sin despachar
      </button>
    `);
  }

  if (ad2State.isFinanceAuthorized && finStats && finStats.pendingReportsCount > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip warning" onclick="window.ad2Navigate('billing_admin')">
        <i class="ri-bill-line"></i> <strong>${finStats.pendingReportsCount}</strong> comprobantes por aprobar
      </button>
    `);
  }

  if (d.ops.shipAlertsCount > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip warning" onclick="window.ad2Navigate('orders_admin')">
        <i class="ri-truck-line"></i> <strong>${d.ops.shipAlertsCount}</strong> alertas envíos (duplicados / sin mov.)
      </button>
    `);
  }

  if (d.ops.redzoneTickets.length > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip danger" onclick="window.ad2Navigate('redzone_admin')">
        <i class="ri-close-circle-fill"></i> <strong>${d.ops.redzoneTickets.length}</strong> solicitudes de baja activas
      </button>
    `);
  }

  if (d.inv.centralStockUnits > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip warning" onclick="window.ad2Navigate('reassign_admin')">
        <i class="ri-arrow-left-right-line"></i> Hub Central: <strong>${ad2FmtInt(d.inv.centralStockUnits)} uds</strong> por derivar
      </button>
    `);
  }

  if (d.inv.missingDimVolProducts.length > 0) {
    chips.push(`
      <button type="button" class="ad2-action-chip warning" onclick="window.showMissingDimensionsModal && window.showMissingDimensionsModal()">
        <i class="ri-ruler-2-line"></i> <strong>${d.inv.missingDimVolProducts.length}</strong> SKUs con stock sin medidas
      </button>
    `);
  }

  if (chips.length === 0) return '';

  return `
    <div class="ad2-action-strip">
      <span class="ad2-action-label"><i class="ri-flashlight-fill" style="color: var(--color-danger);"></i> Acción Hoy</span>
      ${chips.join('')}
    </div>
  `;
}

// ============================================================================
// PESTAÑA 1: RESUMEN 360°
// ============================================================================

function ad2BuildOverviewTabHtml(d, finStats) {
  const ord = d.orders;
  const pipe = ord.pipeline || {};
  const sla = ord.sla || {};
  const activeQueue = (pipe.to_process || 0) + (pipe.in_prep || 0) + (pipe.ready || 0);
  const slaPct = sla.period_eligible > 0
    ? +((sla.period_on_time / sla.period_eligible) * 100).toFixed(1)
    : (sla.today_total > 0 ? +((sla.today_done / sla.today_total) * 100).toFixed(1) : 100);

  const sameDayPct = sla.sameday_cutoff_total > 0
    ? Math.round((sla.sameday_cutoff_done / sla.sameday_cutoff_total) * 100)
    : 100;
  const sameDayPending = Math.max(0, (sla.sameday_cutoff_total || 0) - (sla.sameday_cutoff_done || 0));

  const courierPct = sla.courier_cutoff_total > 0
    ? Math.round((sla.courier_cutoff_done / sla.courier_cutoff_total) * 100)
    : 100;
  const courierPending = Math.max(0, (sla.courier_cutoff_total || 0) - (sla.courier_cutoff_done || 0));

  const frictionTotal = d.ops.supportTickets.length + d.ops.activeRmas.length +
    d.ops.redzoneTickets.length + (d.ops.incidenciasEnabled ? d.ops.openIncidencias.length : 0);

  const periodTag = ad2State.days === 1 ? 'Hoy' : `${ad2State.days}d`;

  // KPI #3: Financiero si está autorizado; si NO, Stock Crítico Operativo
  const kpi3Html = (ad2State.isFinanceAuthorized && finStats) ? `
    <div class="ad2-kpi-card clickable" style="--ad2-tone: #7c3aed;" onclick="window.ad2SetTab('finance')">
      <div class="ad2-kpi-head">
        <span class="ad2-kpi-label"><i class="ri-funds-box-line" style="color: #7c3aed;"></i> Facturación (${ad2Esc(finStats.periodObj?.name || 'Mes')})</span>
        <span class="ad2-pill ad2-pill-success ad2-tabular">${finStats.collectedPct}% cobr.</span>
      </div>
      <div class="ad2-kpi-value ad2-tabular">${ad2FmtCLPCompact(ad2ApplyTax(finStats.totalFact))}</div>
      <div class="ad2-kpi-sub">
        <span>Vencido: <strong style="color: var(--color-danger);">${ad2FmtCLPCompact(ad2ApplyTax(finStats.overdueAmt))}</strong></span>
        <span>${finStats.pendingReportsCount} pagos pend.</span>
      </div>
    </div>
  ` : `
    <div class="ad2-kpi-card clickable" style="--ad2-tone: var(--color-danger);" onclick="window.openInventoryCoverageModule ? window.openInventoryCoverageModule('${ad2Esc(ad2State.comercio)}') : window.ad2Navigate('inventory_coverage_admin')">
      <div class="ad2-kpi-head">
        <span class="ad2-kpi-label"><i class="ri-error-warning-line" style="color: var(--color-danger);"></i> Stock Crítico / Alerta</span>
        <span class="ad2-pill ${d.inv.lowStockCount > 0 ? 'ad2-pill-danger' : 'ad2-pill-success'}">${d.inv.lowStockCount > 0 ? 'Revisar' : 'OK'}</span>
      </div>
      <div class="ad2-kpi-value ad2-tabular">${ad2FmtInt(d.inv.lowStockCount)}</div>
      <div class="ad2-kpi-sub">
        <span>Disp: <strong>${ad2FmtInt(d.inv.availableStock)}</strong> uds</span>
        <span>Comp: ${ad2FmtInt(d.inv.totalCommitted)}</span>
      </div>
    </div>
  `;

  // Embudo 5 etapas
  const totalForBar = Math.max(1, ord.current_total);
  const funnelStages = [
    { label: '1. Por Procesar', sub: 'Cola recepción', val: pipe.to_process || 0, color: '#f59e0b' },
    { label: '2. En Preparación', sub: 'Mesón / picking', val: pipe.in_prep || 0, color: '#2563eb' },
    { label: '3. Listos en Andén', sub: 'Esperando retiro', val: pipe.ready || 0, color: '#8b5cf6' },
    { label: '4. En Tránsito', sub: 'En ruta courier', val: pipe.dispatched || 0, color: '#06b6d4' },
    { label: '5. Entregados', sub: 'Ciclo cerrado', val: pipe.delivered || 0, color: '#10b981' }
  ];

  // Top Comercios con detector Churn
  const merchants = (ord.by_merchant || []).slice(0, 8);
  const churnRiskCount = (ord.by_merchant || []).filter(m => m.prev_orders >= 5 && ((m.current_orders - m.prev_orders) / m.prev_orders) <= -0.25).length;

  const branchOrderMap = {};
  (ord.by_branch || []).forEach(b => { branchOrderMap[b.branch] = b; });

  // Couriers ordenados
  const totalCourierOrders = (ord.by_courier || []).reduce((acc, c) => acc + (c.total || 0), 0) || 1;
  const sortedCouriers = [...(ord.by_courier || [])].sort((a, b) => b.total - a.total);

  // Panel derecho fila 3: Cobranza (autorizados) o Canales + Ingresos (no autorizados)
  const row3RightHtml = (ad2State.isFinanceAuthorized && finStats) ? `
    <div class="ad2-panel ad2-col-5">
      <div class="ad2-panel-head">
        <div>
          <h3 class="ad2-panel-title"><i class="ri-pie-chart-2-line" style="color: #7c3aed;"></i> Pulso de Cobranza &amp; Facturación</h3>
          <p class="ad2-panel-sub">${ad2Esc(finStats.periodObj?.name || 'Periodo activo')} · Fulfillment + Envíame</p>
        </div>
        <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2SetTab('finance')">
          Ver Finanzas <i class="ri-arrow-right-line"></i>
        </button>
      </div>
      <div class="ad2-panel-body">
        <div class="ad2-donut-grid">
          <div class="ad2-chart-box-sm"><canvas id="ad2-chart-billing-donut"></canvas></div>
          <div style="display: flex; flex-direction: column; gap: 0.55rem; font-size: 0.78rem;">
            <div style="display: flex; justify-content: space-between; align-items: center;">
              <span style="display: inline-flex; align-items: center; gap: 0.4rem;"><span style="width:9px;height:9px;border-radius:50%;background:#10b981;"></span>Recaudado</span>
              <strong class="ad2-tabular">${ad2FmtCLPCompact(ad2ApplyTax(finStats.totalRec))} (${finStats.collectedPct}%)</strong>
            </div>
            <div style="display: flex; justify-content: space-between; align-items: center;">
              <span style="display: inline-flex; align-items: center; gap: 0.4rem;"><span style="width:9px;height:9px;border-radius:50%;background:#f59e0b;"></span>Por vencer / Espera</span>
              <strong class="ad2-tabular">${ad2FmtCLPCompact(ad2ApplyTax(finStats.inTimeAmt))}</strong>
            </div>
            <div style="display: flex; justify-content: space-between; align-items: center;">
              <span style="display: inline-flex; align-items: center; gap: 0.4rem;"><span style="width:9px;height:9px;border-radius:50%;background:#ef4444;"></span>Vencido / Moroso</span>
              <strong class="ad2-tabular" style="color: var(--color-danger);">${ad2FmtCLPCompact(ad2ApplyTax(finStats.overdueAmt))}</strong>
            </div>
            <div style="border-top: 1px dashed var(--color-border); padding-top: 0.45rem; display: flex; justify-content: space-between; color: var(--color-text-muted); font-size: 0.74rem;">
              <span>Mix Fulf / Envíame</span>
              <strong style="color: var(--color-text-main);">${finStats.totalFact > 0 ? Math.round((finStats.fulfFact / finStats.totalFact) * 100) : 0}% / ${finStats.totalFact > 0 ? Math.round((finStats.envFact / finStats.totalFact) * 100) : 0}%</strong>
            </div>
          </div>
        </div>

        <div class="ad2-subbox" style="display: flex; flex-direction: column; gap: 0.4rem;">
          <div style="font-size: 0.7rem; font-weight: 800; text-transform: uppercase; color: var(--color-text-muted); display: flex; justify-content: space-between;">
            <span>Mayores saldos vencidos</span>
            <a href="#" onclick="event.preventDefault(); window.ad2Navigate('billing_admin')" style="color: var(--color-primary); text-decoration: none;">Gestionar →</a>
          </div>
          ${finStats.topOverdue.length === 0
            ? '<div style="font-size: 0.78rem; color: var(--color-success); font-weight: 600;"><i class="ri-checkbox-circle-line"></i> Sin saldos vencidos en este periodo.</div>'
            : finStats.topOverdue.slice(0, 3).map(c => `
                <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.78rem;">
                  <span style="font-weight: 600;">${ad2Esc(c.comercio)} <span style="color: var(--color-text-muted); font-weight: 400;">(${c.isPaused ? 'Pausado · ' : ''}${c.maxDaysLate}d)</span></span>
                  <strong class="ad2-tabular" style="color: var(--color-danger);">${ad2FmtCLP(ad2ApplyTax(c.overdue))}</strong>
                </div>
              `).join('')}
        </div>
      </div>
    </div>
  ` : `
    <div class="ad2-panel ad2-col-5">
      <div class="ad2-panel-head">
        <div>
          <h3 class="ad2-panel-title"><i class="ri-store-3-line" style="color: var(--color-primary);"></i> Mix de Canales &amp; Fricción Activa</h3>
          <p class="ad2-panel-sub">Origen de pedidos (${periodTag}) y casos abiertos</p>
        </div>
        <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2SetTab('crm')">
          Ver Cartera <i class="ri-arrow-right-line"></i>
        </button>
      </div>
      <div class="ad2-panel-body">
        <div class="ad2-donut-grid">
          <div class="ad2-chart-box-sm"><canvas id="ad2-chart-channels-mini"></canvas></div>
          <div style="display: flex; flex-direction: column; gap: 0.45rem; font-size: 0.78rem;">
            ${(ord.by_channel || []).slice(0, 5).map((ch, idx) => {
              const pct = ord.current_total > 0 ? Math.round((ch.total / ord.current_total) * 100) : 0;
              return `
                <div style="display: flex; justify-content: space-between; align-items: center;">
                  <span style="display: inline-flex; align-items: center; gap: 0.4rem;"><span style="width:9px;height:9px;border-radius:50%;background:${AD2_CHANNEL_COLORS[idx % AD2_CHANNEL_COLORS.length]};"></span>${ad2Esc(ch.channel)}</span>
                  <strong class="ad2-tabular">${ad2FmtInt(ch.total)} (${pct}%)</strong>
                </div>
              `;
            }).join('')}
          </div>
        </div>
        <div class="ad2-subbox" style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem; text-align: center;">
          <div style="cursor:pointer;" onclick="window.ad2Navigate('tickets_admin')">
            <div style="font-size: 0.68rem; color: var(--color-text-muted);">Tickets</div>
            <div style="font-size: 1.05rem; font-weight: 800;">${d.ops.supportTickets.length}</div>
          </div>
          <div style="cursor:pointer;" onclick="window.ad2Navigate('returns_admin')">
            <div style="font-size: 0.68rem; color: var(--color-text-muted);">RMAs Activos</div>
            <div style="font-size: 1.05rem; font-weight: 800;">${d.ops.activeRmas.length}</div>
          </div>
          <div style="cursor:pointer;" onclick="window.ad2Navigate('declarations_admin')">
            <div style="font-size: 0.68rem; color: var(--color-text-muted);">Ingresos Andén</div>
            <div style="font-size: 1.05rem; font-weight: 800; color: var(--color-primary);">${d.ops.activeInbound.length}</div>
          </div>
        </div>
      </div>
    </div>
  `;

  return `
    ${ad2BuildActionStripHtml(d, finStats)}

    <!-- 6 KPIs Maestros -->
    <section class="ad2-kpi-grid">
      <div class="ad2-kpi-card clickable" style="--ad2-tone: var(--color-primary);" onclick="window.ad2Navigate('orders_admin')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-shopping-bag-3-line" style="color: var(--color-primary);"></i> Pedidos (${periodTag})</span>
          ${ad2BuildDeltaBadge(ord.current_total, ord.prev_total)}
        </div>
        <div class="ad2-kpi-value ad2-tabular">${ad2FmtInt(ord.current_total)}</div>
        <div class="ad2-kpi-sub">
          <span>En cola activa: <strong style="color: var(--color-text-main);">${ad2FmtInt(activeQueue)}</strong></span>
          <span>Hoy: <strong>${ad2FmtInt(sla.today_total || 0)}</strong></span>
        </div>
      </div>

      <div class="ad2-kpi-card clickable" style="--ad2-tone: var(--color-success);" onclick="window.ad2SetTab('ops')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-shield-check-line" style="color: var(--color-success);"></i> Cumplimiento SLA</span>
          <span class="ad2-pill ${slaPct >= 92 ? 'ad2-pill-success' : slaPct >= 85 ? 'ad2-pill-warning' : 'ad2-pill-danger'}">${slaPct >= 92 ? 'Saludable' : 'Vigilar'}</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular" style="color: ${slaPct >= 92 ? 'var(--color-success)' : 'var(--color-warning)'};">${ad2FmtDec(slaPct, 1)}%</div>
        <div class="ad2-kpi-sub">
          <span>Atraso &gt;24h: <strong style="color: ${pipe.overdue_24h > 0 ? 'var(--color-danger)' : 'var(--color-success)'};">${ad2FmtInt(pipe.overdue_24h || 0)}</strong></span>
          <span>Corte 13h: <strong>${sameDayPct}%</strong></span>
        </div>
      </div>

      ${kpi3Html}

      <div class="ad2-kpi-card clickable" style="--ad2-tone: #4f46e5;" onclick="window.ad2Navigate('inventory_admin')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-box-3-line" style="color: #4f46e5;"></i> Cubicaje Físico</span>
          <span class="ad2-pill ${d.inv.missingDimVolProducts.length > 0 ? 'ad2-pill-warning' : 'ad2-pill-success'}">${d.inv.missingDimVolProducts.length} sin m³</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular">${ad2FmtDec(d.inv.totalVolume, 1)} <span style="font-size: 0.9rem; font-weight: 600; color: var(--color-text-muted);">m³</span></div>
        <div class="ad2-kpi-sub">
          <span>Stock disp: <strong>${ad2FmtInt(d.inv.availableStock)}</strong></span>
          <span>Físico: ${ad2FmtInt(d.inv.totalStock)}</span>
        </div>
      </div>

      <div class="ad2-kpi-card clickable" style="--ad2-tone: #0ea5e9;" onclick="window.ad2Navigate('picker_kpis_admin')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-bar-chart-grouped-line" style="color: #0ea5e9;"></i> Ritmo Picking Hoy</span>
          <span class="ad2-pill ad2-pill-primary">${d.picker.activePickersCount} pickers</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular">${d.picker.available ? `${ad2FmtDec(d.picker.picksPerHour, 1)} <span style="font-size: 0.85rem; font-weight: 600; color: var(--color-text-muted);">ped/h</span>` : '—'}</div>
        <div class="ad2-kpi-sub">
          <span>Pickeados hoy: <strong>${ad2FmtInt(d.picker.pickedToday)}</strong></span>
          <span>Cola Picker: <strong>${ad2FmtInt(d.picker.activeQueueCount)}</strong></span>
        </div>
      </div>

      <div class="ad2-kpi-card clickable" style="--ad2-tone: ${frictionTotal > 0 ? 'var(--color-danger)' : 'var(--color-success)'};" onclick="window.ad2SetTab('crm')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-customer-service-2-line" style="color: var(--color-danger);"></i> Centro de Fricción</span>
          <span class="ad2-pill ${d.ops.redzoneTickets.length > 0 ? 'ad2-pill-danger' : 'ad2-pill-neutral'}">${d.ops.redzoneTickets.length} bajas</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular">${ad2FmtInt(frictionTotal)}</div>
        <div class="ad2-kpi-sub">
          <span>${d.ops.supportTickets.length} tickets · ${d.ops.activeRmas.length} RMA</span>
          ${d.ops.urgentTicketsCount > 0 ? `<strong style="color: var(--color-danger);">${d.ops.urgentTicketsCount} urg.</strong>` : '<span>Sin urgentes</span>'}
        </div>
      </div>
    </section>

    <!-- Fila 2: Curva Diaria de Pedidos + Embudo & Cortes -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-line-chart-line" style="color: var(--color-primary);"></i> Evolución Diaria de Pedidos vs Periodo Anterior &amp; % Avance</h3>
            <p class="ad2-panel-sub">Volumen real sin truncar (${ad2FmtInt(ord.current_total)} actuales vs ${ad2FmtInt(ord.prev_total)} periodo previo)</p>
          </div>
          <span class="ad2-pill ad2-pill-neutral">${ad2FmtInt(ord.current_units || 0)} unidades</span>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box"><canvas id="ad2-chart-orders-trend"></canvas></div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-5">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-flow-chart" style="color: var(--color-primary);"></i> Embudo Fulfillment &amp; Cortes del Día</h3>
            <p class="ad2-panel-sub">Avance en vivo de pedidos del periodo y cortes horarios Chile</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2Navigate('orders_admin')">
            Pedidos <i class="ri-arrow-right-line"></i>
          </button>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-cutoff-grid">
            <div class="ad2-subbox">
              <div style="display: flex; justify-content: space-between; font-size: 0.76rem; font-weight: 700; margin-bottom: 0.35rem;">
                <span>Corte SameDay 13:00</span>
                <span class="ad2-tabular" style="color: ${sameDayPct >= 90 ? 'var(--color-success)' : 'var(--color-warning)'};">${sameDayPct}%</span>
              </div>
              <div class="ad2-progress-track"><div class="ad2-progress-fill" style="width: ${sameDayPct}%; background: ${sameDayPct >= 90 ? '#10b981' : '#f59e0b'};"></div></div>
              <div style="font-size: 0.7rem; color: var(--color-text-muted); margin-top: 0.3rem;">${sameDayPending} pendientes de ${sla.sameday_cutoff_total || 0}</div>
            </div>
            <div class="ad2-subbox">
              <div style="display: flex; justify-content: space-between; font-size: 0.76rem; font-weight: 700; margin-bottom: 0.35rem;">
                <span>Corte Courier 16:30</span>
                <span class="ad2-tabular" style="color: ${courierPct >= 85 ? 'var(--color-primary)' : 'var(--color-warning)'};">${courierPct}%</span>
              </div>
              <div class="ad2-progress-track"><div class="ad2-progress-fill" style="width: ${courierPct}%; background: #2563eb;"></div></div>
              <div style="font-size: 0.7rem; color: var(--color-text-muted); margin-top: 0.3rem;">${courierPending} pendientes de ${sla.courier_cutoff_total || 0}</div>
            </div>
          </div>

          <div style="display: flex; flex-direction: column; gap: 0.55rem;">
            ${funnelStages.map(st => {
              const pct = Math.min(100, Math.max(st.val > 0 ? 5 : 0, Math.round((st.val / totalForBar) * 100)));
              return `
                <div>
                  <div style="display: flex; justify-content: space-between; font-size: 0.78rem; margin-bottom: 0.22rem;">
                    <span><strong>${st.label}</strong> <span style="color: var(--color-text-muted); font-size: 0.72rem;">· ${st.sub}</span></span>
                    <strong class="ad2-tabular">${ad2FmtInt(st.val)}</strong>
                  </div>
                  <div class="ad2-progress-track">
                    <div class="ad2-progress-fill" style="width: ${pct}%; background: ${st.color};"></div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    </section>

    <!-- Fila 3: Top Comercios + Cobranza (o Canales/Fricción) -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-trophy-line" style="color: var(--color-primary);"></i> Top Comercios &amp; Detector de Variación (${periodTag})</h3>
            <p class="ad2-panel-sub">Volumen de pedidos comparado contra el periodo anterior para anticipar fugas</p>
          </div>
          ${churnRiskCount > 0 ? `<span class="ad2-pill ad2-pill-danger">${churnRiskCount} caen &gt;25%</span>` : '<span class="ad2-pill ad2-pill-success">Cartera estable</span>'}
        </div>
        <div class="ad2-panel-body" style="padding: 0;">
          ${merchants.length === 0 ? '<div class="ad2-empty">Sin pedidos registrados en este periodo.</div>' : `
            <div class="ad2-table-wrap">
              <table class="ad2-table">
                <thead>
                  <tr>
                    <th>Comercio</th>
                    <th class="num">Pedidos</th>
                    <th class="num">Var. Periodo</th>
                    <th class="num">En Cola</th>
                    <th class="num">Vol. m³</th>
                    ${ad2State.isFinanceAuthorized ? '<th class="num">Cobranza</th>' : '<th class="num">Unidades</th>'}
                  </tr>
                </thead>
                <tbody>
                  ${merchants.map(m => {
                    const norm = String(m.comercio || '').trim().toUpperCase();
                    const volM3 = d.inv.volumeByCommerce[norm] || 0;
                    let finCell = `<td class="num">${ad2FmtInt(m.units || 0)}</td>`;
                    if (ad2State.isFinanceAuthorized && finStats) {
                      const mappedName = (d.finance?.mappingByCommerce?.[norm] || m.comercio).toUpperCase();
                      const cFin = finStats.commerceStatusMap.get(mappedName) || finStats.commerceStatusMap.get(norm);
                      let badge = '<span class="ad2-pill ad2-pill-neutral">—</span>';
                      if (cFin) {
                        if (cFin.isPaused) badge = '<span class="ad2-pill ad2-pill-danger">Pausado</span>';
                        else if (cFin.overdue > 0) badge = '<span class="ad2-pill ad2-pill-danger">Atrasado</span>';
                        else if (cFin.pend > 0) badge = '<span class="ad2-pill ad2-pill-warning">Pendiente</span>';
                        else badge = '<span class="ad2-pill ad2-pill-success">Al día</span>';
                      }
                      finCell = `<td class="num">${badge}</td>`;
                    }
                    return `
                      <tr>
                        <td style="font-weight: 700;">${ad2Esc(m.comercio)}</td>
                        <td class="num"><strong>${ad2FmtInt(m.current_orders)}</strong></td>
                        <td class="num">${ad2BuildDeltaBadge(m.current_orders, m.prev_orders)}</td>
                        <td class="num">${m.active_orders > 0 ? `<strong style="color: var(--color-primary);">${ad2FmtInt(m.active_orders)}</strong>` : '0'}</td>
                        <td class="num" style="color: var(--color-text-muted);">${ad2FmtDec(volM3, 2)} m³</td>
                        ${finCell}
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          `}
        </div>
      </div>

      ${row3RightHtml}
    </section>

    <!-- Fila 4: Ocupación Multibodega + Rendimiento Couriers -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-building-2-line" style="color: var(--color-primary);"></i> Ocupación Física (m³) y Carga por Sucursal</h3>
            <p class="ad2-panel-sub">Existencias, cubicaje y pedidos activos en cada bodega</p>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-branch-grid">
            ${Object.values(d.inv.branches).map(br => {
              const ordInfo = branchOrderMap[br.key] || { active_orders: 0, period_orders: 0 };
              const shareVol = d.inv.totalVolume > 0 ? Math.round((br.volume / d.inv.totalVolume) * 100) : 0;
              const isCentral = br.key === 'CENTRAL';
              return `
                <div class="ad2-subbox" style="border-left: 3px solid ${br.color}; display: flex; flex-direction: column; gap: 0.4rem;">
                  <div style="display: flex; justify-content: space-between; align-items: center;">
                    <span style="font-size: 0.76rem; font-weight: 800; display: inline-flex; align-items: center; gap: 0.3rem;"><i class="${br.icon}" style="color: ${br.color};"></i> ${br.name}</span>
                    <span class="ad2-tabular" style="font-size: 0.78rem; font-weight: 800; color: ${br.color};">${ad2FmtDec(br.volume, 2)} m³</span>
                  </div>
                  <div class="ad2-progress-track"><div class="ad2-progress-fill" style="width: ${Math.max(br.volume > 0 ? 4 : 0, shareVol)}%; background: ${br.color};"></div></div>
                  <div style="display: flex; justify-content: space-between; font-size: 0.72rem; color: var(--color-text-muted);">
                    <span><strong style="color: var(--color-text-main);">${ad2FmtInt(br.units)}</strong> uds · ${br.skusSet.size} SKUs</span>
                    ${isCentral && br.units > 0
                      ? `<a href="#" onclick="event.preventDefault(); window.ad2Navigate('reassign_admin')" style="color: #d97706; font-weight: 700; text-decoration: none;">Derivar →</a>`
                      : `<span>Picking: <strong style="color: var(--color-primary);">${ad2FmtInt(ordInfo.active_orders)}</strong></span>`
                    }
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-truck-fill" style="color: var(--color-primary);"></i> Desempeño por Operador Logístico (${periodTag})</h3>
            <p class="ad2-panel-sub">Participación de envíos y tasa de entrega/despacho por courier</p>
          </div>
          <span class="ad2-pill ad2-pill-neutral">${ad2FmtInt(ord.current_total)} envíos</span>
        </div>
        <div class="ad2-panel-body">
          ${sortedCouriers.length === 0 ? '<div class="ad2-empty">Sin datos de couriers en el rango seleccionado.</div>' : `
            <div style="display: flex; flex-direction: column; gap: 0.7rem;">
              ${sortedCouriers.map(c => {
                const meta = AD2_COURIER_META[c.key] || AD2_COURIER_META.other;
                const sharePct = Math.round((c.total / totalCourierOrders) * 100);
                const donePct = c.total > 0 ? Math.round(((c.delivered + c.in_transit) / c.total) * 100) : 0;
                const delivPct = c.total > 0 ? Math.round((c.delivered / c.total) * 100) : 0;
                return `
                  <div>
                    <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.79rem; margin-bottom: 0.22rem; gap: 0.5rem; flex-wrap: wrap;">
                      <span style="font-weight: 700; display: inline-flex; align-items: center; gap: 0.35rem;"><i class="${meta.icon}" style="color: ${meta.color};"></i> ${meta.label}</span>
                      <span class="ad2-tabular" style="font-size: 0.74rem; color: var(--color-text-muted);">
                        <strong style="color: var(--color-text-main);">${ad2FmtInt(c.total)}</strong> (${sharePct}%) ·
                        <strong style="color: var(--color-success);">${donePct}% desp.</strong> · ${delivPct}% entr.
                      </span>
                    </div>
                    <div class="ad2-progress-track">
                      <div class="ad2-progress-fill" style="width: ${Math.max(c.total > 0 ? 4 : 0, sharePct)}%; background: ${meta.color};"></div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `}
        </div>
      </div>
    </section>
  `;
}

// ============================================================================
// PESTAÑA 2: OPERACIÓN & SLA EN VIVO
// ============================================================================

function ad2BuildOpsTabHtml(d) {
  const pipe = d.orders.pipeline || {};
  const sla = d.orders.sla || {};
  const pk = d.picker;

  return `
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-8">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-timer-flash-line" style="color: var(--color-primary);"></i> Ritmo Horario Hoy: Entrantes vs Pickeados (Cortes 13:00 y 16:30)</h3>
            <p class="ad2-panel-sub">Compara ingresos en WMS contra pedidos completados en Sistema Picker hora a hora</p>
          </div>
          <div style="display: flex; gap: 0.4rem;">
            <span class="ad2-pill ad2-pill-accent">Entrantes hoy: ${ad2FmtInt(sla.today_total || 0)}</span>
            <span class="ad2-pill ad2-pill-success">Pickeados hoy: ${ad2FmtInt(pk.pickedToday || 0)}</span>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box-lg"><canvas id="ad2-chart-hourly-cutoff"></canvas></div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-4">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-alert-line" style="color: var(--color-danger);"></i> Cuellos de Botella en Vivo</h3>
            <p class="ad2-panel-sub">Frenos operativos que requieren resolución</p>
          </div>
        </div>
        <div class="ad2-panel-body" style="gap: 0.65rem;">
          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('orders_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">Pedidos atrasados &gt;24h</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">En recepción o preparación sin despacho</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.2rem; font-weight: 800; color: ${pipe.overdue_24h > 0 ? 'var(--color-danger)' : 'var(--color-success)'};">${ad2FmtInt(pipe.overdue_24h || 0)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('orders_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">Pedidos Sin Stock</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Bloqueados por falta de inventario</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.2rem; font-weight: 800; color: ${pipe.no_stock > 0 ? 'var(--color-warning)' : 'var(--color-text-main)'};">${ad2FmtInt(pipe.no_stock || 0)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.goToManualOrdersManager ? window.goToManualOrdersManager('${ad2Esc(ad2State.comercio)}') : window.ad2Navigate('orders_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">Manuales en Procesamiento</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Esperando validación administrativa</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.2rem; font-weight: 800; color: ${pipe.manual_pending > 0 ? 'var(--color-warning)' : 'var(--color-text-main)'};">${ad2FmtInt(pipe.manual_pending || 0)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('orders_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">Alertas Envíos Unificados</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Multi-despachado o sin movimiento</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.2rem; font-weight: 800; color: ${d.ops.shipAlertsCount > 0 ? 'var(--color-danger)' : 'var(--color-success)'};">${ad2FmtInt(d.ops.shipAlertsCount)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('reassign_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">Stock en Hub Central</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">${d.inv.centralStockSkus} SKUs pendientes de derivar</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.1rem; font-weight: 800; color: ${d.inv.centralStockUnits > 0 ? 'var(--color-warning)' : 'var(--color-success)'};">${ad2FmtInt(d.inv.centralStockUnits)}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="ad2-grid-12">
      <!-- Productividad Pickers Hoy -->
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-user-star-line" style="color: #0ea5e9;"></i> Productividad Equipo Picking &amp; Packing (Hoy)</h3>
            <p class="ad2-panel-sub">Datos en vivo desde Sistema Picker · ${ad2FmtInt(pk.unitsToday)} unidades pickeadas hoy</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2Navigate('picker_kpis_admin')">
            Abrir KPIs Picker <i class="ri-arrow-right-line"></i>
          </button>
        </div>
        <div class="ad2-panel-body" style="padding: 0;">
          ${!pk.available ? '<div class="ad2-empty">No se pudo conectar con la base de datos de Sistema Picker.</div>' :
            pk.leaderboard.length === 0 ? '<div class="ad2-empty">Aún no hay pedidos pickeados registrados hoy en el filtro actual.</div>' : `
            <div class="ad2-table-wrap">
              <table class="ad2-table">
                <thead>
                  <tr>
                    <th>Operador</th>
                    <th>Sucursal</th>
                    <th class="num">Pedidos</th>
                    <th class="num">Unidades</th>
                    <th class="num">Ped / Hora</th>
                    <th class="num">T. Muerto (&ge;15m)</th>
                  </tr>
                </thead>
                <tbody>
                  ${pk.leaderboard.map(op => {
                    const idleCls = op.idleMin >= 45 ? 'ad2-pill-danger' : op.idleMin >= 25 ? 'ad2-pill-warning' : 'ad2-pill-success';
                    return `
                      <tr>
                        <td style="font-weight: 700;">${ad2Esc(op.name)}</td>
                        <td style="color: var(--color-text-muted);">${ad2Esc(op.branch)}</td>
                        <td class="num"><strong>${ad2FmtInt(op.orders)}</strong></td>
                        <td class="num">${ad2FmtInt(op.units)}</td>
                        <td class="num" style="color: var(--color-primary); font-weight: 800;">${ad2FmtDec(op.perHour, 1)}</td>
                        <td class="num"><span class="ad2-pill ${idleCls}">${op.idleMin} min</span></td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          `}
        </div>
      </div>

      <!-- Próximos Ingresos en Andén (Lista operativa, sin calendario) -->
      <div class="ad2-panel ad2-col-5">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-inbox-archive-line" style="color: #7c3aed;"></i> Próximos Ingresos en Andén</h3>
            <p class="ad2-panel-sub">${d.ops.activeInbound.length} declaraciones activas · ${ad2FmtDec(d.ops.inboundTotalM3, 2)} m³ entrantes</p>
          </div>
          <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2Navigate('declarations_admin')">
            Ver Todos <i class="ri-arrow-right-line"></i>
          </button>
        </div>
        <div class="ad2-panel-body" style="gap: 0.55rem;">
          ${d.ops.activeInbound.length === 0
            ? '<div class="ad2-empty">No hay ingresos de stock pendientes en andén.</div>'
            : d.ops.activeInbound.slice(0, 5).map(dec => {
                let eta = 'Por confirmar';
                if (dec.estimated_arrival_type === 'exact' && dec.estimated_arrival_date) {
                  const pts = String(dec.estimated_arrival_date).split('-');
                  eta = pts.length === 3 ? `${pts[2]}/${pts[1]}/${pts[0]}` : dec.estimated_arrival_date;
                } else if (dec.estimated_arrival_period) {
                  eta = dec.estimated_arrival_period;
                }
                const whName = dec.warehouses?.name || d.inv.whNameById[dec.warehouse_id] || 'Por asignar';
                const vol = parseFloat(dec.volume_declared || 0) || 0;
                const badgeCls = String(dec.status || '').includes('Conteo') ? 'ad2-pill-warning' : 'ad2-pill-primary';
                return `
                  <div class="ad2-subbox" style="display: flex; flex-direction: column; gap: 0.25rem;">
                    <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
                      <span style="font-size: 0.78rem; font-weight: 700;">${ad2Esc(dec.comercio || 'Comercio')} <span style="font-weight: 400; color: var(--color-text-muted);">· ${ad2Esc(whName)}</span></span>
                      <span class="ad2-pill ${badgeCls}">${ad2Esc(dec.status || 'Declarada')}</span>
                    </div>
                    <div style="font-size: 0.77rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${ad2Esc(dec.title)}">${ad2Esc(dec.title)}</div>
                    <div style="display: flex; justify-content: space-between; font-size: 0.71rem; color: var(--color-text-muted);">
                      <span>ETA: <strong style="color: var(--color-text-main);">${ad2Esc(eta)}</strong></span>
                      <span class="ad2-tabular">${ad2FmtInt(dec.quantity_declared || 0)} uds · <strong>${ad2FmtDec(vol, 2)} m³</strong></span>
                    </div>
                  </div>
                `;
              }).join('')}
        </div>
      </div>
    </section>
  `;
}

// ============================================================================
// PESTAÑA 3: FINANZAS, COBRANZA & m³ (RESTRINGIDA A CORREOS AUTORIZADOS)
// ============================================================================

function ad2BuildFinanceTabHtml(d, finStats) {
  if (!ad2State.isFinanceAuthorized) {
    return '<div class="ad2-panel"><div class="ad2-empty">Acceso restringido.</div></div>';
  }
  if (!d.finance || !finStats) {
    return '<div class="ad2-panel"><div class="ad2-empty">No hay periodos de facturación disponibles.</div></div>';
  }

  const periods = d.finance.periods || [];
  const dailyVol = d.finance.dailyVolumeSeries || [];
  const volFirst = dailyVol.length > 0 ? dailyVol[0].volumen : 0;
  const volLast = dailyVol.length > 0 ? dailyVol[dailyVol.length - 1].volumen : d.inv.totalVolume;
  const volDelta = volLast - volFirst;

  return `
    <!-- Barra Contextual Financiera -->
    <div class="ad2-action-strip" style="justify-content: space-between;">
      <div style="display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;">
        <span class="ad2-pill ad2-pill-accent"><i class="ri-lock-2-line"></i> Acceso Financiero Autorizado</span>
        <select class="ad2-select" style="height: 32px;" onchange="window.ad2SetFinancePeriod(this.value)">
          ${periods.map(p => `<option value="${ad2Esc(p.id)}" ${p.id === finStats.periodId ? 'selected' : ''}>${ad2Esc(p.name)} (${ad2Esc(String(p.status || '').toUpperCase())})</option>`).join('')}
        </select>
        <div class="ad2-seg-group">
          <button type="button" class="ad2-seg-btn ${ad2State.financeTaxMode === 'gross' ? 'active' : ''}" onclick="window.ad2SetFinanceTaxMode('gross')">Bruto (IVA incl.)</button>
          <button type="button" class="ad2-seg-btn ${ad2State.financeTaxMode === 'net' ? 'active' : ''}" onclick="window.ad2SetFinanceTaxMode('net')">Neto</button>
        </div>
      </div>
      <button type="button" class="btn btn-primary btn-sm" style="font-size: 0.75rem; padding: 0.35rem 0.8rem;" onclick="window.ad2Navigate('billing_admin')">
        <i class="ri-bill-line"></i> Ir a Facturación Completa
      </button>
    </div>

    <!-- 4 KPIs Financieros -->
    <section class="ad2-kpi-grid-4">
      <div class="ad2-kpi-card" style="--ad2-tone: var(--color-primary);">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-money-dollar-circle-line" style="color: var(--color-primary);"></i> Facturado (${ad2Esc(finStats.periodObj?.name || 'Mes')})</span>
          ${ad2BuildDeltaBadge(finStats.totalFact, finStats.prevTotalFact)}
        </div>
        <div class="ad2-kpi-value ad2-tabular">${ad2FmtCLP(ad2ApplyTax(finStats.totalFact))}</div>
        <div class="ad2-kpi-sub">
          <span>Fulf: <strong>${ad2FmtCLPCompact(ad2ApplyTax(finStats.fulfFact))}</strong></span>
          <span>Envíame: <strong>${ad2FmtCLPCompact(ad2ApplyTax(finStats.envFact))}</strong></span>
        </div>
      </div>

      <div class="ad2-kpi-card" style="--ad2-tone: var(--color-success);">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-checkbox-circle-line" style="color: var(--color-success);"></i> Tasa de Recaudación</span>
          <span class="ad2-pill ad2-pill-success">${ad2FmtCLPCompact(ad2ApplyTax(finStats.totalRec))}</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular" style="color: var(--color-success);">${ad2FmtDec(finStats.collectedPct, 1)}%</div>
        <div class="ad2-kpi-sub">
          <span>Por vencer: <strong>${ad2FmtCLPCompact(ad2ApplyTax(finStats.inTimeAmt))}</strong></span>
          <span>${finStats.pendingReportsCount} comprob. pend.</span>
        </div>
      </div>

      <div class="ad2-kpi-card clickable" style="--ad2-tone: var(--color-danger);" onclick="window.ad2Navigate('billing_admin')">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-alarm-warning-line" style="color: var(--color-danger);"></i> Cartera Vencida Real</span>
          <span class="ad2-pill ad2-pill-danger">${finStats.pausedCommercesCount} pausados</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular" style="color: var(--color-danger);">${ad2FmtCLP(ad2ApplyTax(finStats.overdueAmt))}</div>
        <div class="ad2-kpi-sub">
          <span>Mora: <strong>${finStats.totalFact > 0 ? ad2FmtDec((finStats.overdueAmt / finStats.totalFact) * 100, 1) : '0,0'}%</strong></span>
          <span>${finStats.topOverdue.length} cuentas vencidas</span>
        </div>
      </div>

      <div class="ad2-kpi-card clickable" style="--ad2-tone: var(--color-warning);" onclick="window.showMissingDimensionsModal && window.showMissingDimensionsModal()">
        <div class="ad2-kpi-head">
          <span class="ad2-kpi-label"><i class="ri-ruler-2-line" style="color: var(--color-warning);"></i> Fuga de Bodegaje (m³)</span>
          <span class="ad2-pill ad2-pill-warning">Corregir</span>
        </div>
        <div class="ad2-kpi-value ad2-tabular" style="color: var(--color-warning);">${ad2FmtInt(d.inv.missingDimVolProducts.length)} <span style="font-size: 0.85rem; color: var(--color-text-muted);">SKUs</span></div>
        <div class="ad2-kpi-sub">
          <span>Stock &gt; 0 sin dimensiones</span>
          <span>Vol. actual: <strong>${ad2FmtDec(d.inv.totalVolume, 1)} m³</strong></span>
        </div>
      </div>
    </section>

    <!-- Evolución 6 Meses + Aging de Cartera -->
    <section class="ad2-grid-12">
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-bar-chart-2-line" style="color: var(--color-primary);"></i> Evolución de Facturación (Últimos 6 Periodos) &amp; % Recaudado</h3>
            <p class="ad2-panel-sub">Comparativa mensual de Fulfillment vs Envíame junto con la efectividad de cobro</p>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box"><canvas id="ad2-chart-fin-6m"></canvas></div>
        </div>
      </div>

      <div class="ad2-panel ad2-col-5">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-hourglass-2-fill" style="color: var(--color-warning);"></i> Aging de Cartera &amp; Gestión Tributaria</h3>
            <p class="ad2-panel-sub">Tramos de vencimiento del periodo seleccionado</p>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box-sm"><canvas id="ad2-chart-fin-aging"></canvas></div>
          <div class="ad2-subbox" style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.5rem; text-align: center;">
            <div>
              <div style="font-size: 0.68rem; color: var(--color-text-muted);">Facturas x emitir</div>
              <div class="ad2-tabular" style="font-size: 1rem; font-weight: 800; color: var(--color-primary);">${finStats.invoicesPending}</div>
            </div>
            <div>
              <div style="font-size: 0.68rem; color: var(--color-text-muted);">Obs. pendientes</div>
              <div class="ad2-tabular" style="font-size: 1rem; font-weight: 800; color: var(--color-warning);">${finStats.obsPending}</div>
            </div>
            <div>
              <div style="font-size: 0.68rem; color: var(--color-text-muted);">Cobros extra pend.</div>
              <div class="ad2-tabular" style="font-size: 1rem; font-weight: 800;">${ad2FmtCLPCompact(ad2ApplyTax(finStats.pendingExtraAmount))}</div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- Evolución Diaria Volumen Facturable m³ -->
    <section class="ad2-panel">
      <div class="ad2-panel-head">
        <div>
          <h3 class="ad2-panel-title"><i class="ri-stack-line" style="color: #7c3aed;"></i> Evolución Diaria de Cubicaje Facturable (m³ — Últimos 30 días)</h3>
          <p class="ad2-panel-sub">Basado en registro diario automático 01:00 AM Chile (<code>comercios_volumen_diario</code>)</p>
        </div>
        <div style="display: flex; align-items: center; gap: 0.5rem;">
          ${dailyVol.length >= 2 ? `<span class="ad2-pill ${volDelta >= 0 ? 'ad2-pill-success' : 'ad2-pill-warning'} ad2-tabular">${volDelta >= 0 ? '+' : ''}${ad2FmtDec(volDelta, 1)} m³ en 30d</span>` : ''}
          <button type="button" class="btn btn-outline btn-sm" style="font-size: 0.74rem; padding: 0.28rem 0.65rem;" onclick="window.ad2Navigate('volumen_diario_admin')">
            Detalle m³ <i class="ri-arrow-right-line"></i>
          </button>
        </div>
      </div>
      <div class="ad2-panel-body">
        ${dailyVol.length === 0
          ? '<div class="ad2-empty">No hay registros diarios en <code>comercios_volumen_diario</code> para el filtro actual.</div>'
          : '<div class="ad2-chart-box-sm"><canvas id="ad2-chart-fin-m3"></canvas></div>'}
      </div>
    </section>
  `;
}

// ============================================================================
// PESTAÑA 4: CARTERA, CHURN & FRICCIÓN
// ============================================================================

function ad2BuildCrmTabHtml(d) {
  const ord = d.orders;
  const activeMerchantsCount = (ord.by_merchant || []).filter(m => m.current_orders > 0).length;
  const totalConfigured = d.ops.configuredMerchantsCount || activeMerchantsCount;
  const activeRate = totalConfigured > 0 ? Math.round((activeMerchantsCount / totalConfigured) * 100) : 0;

  const atRiskMerchants = (ord.by_merchant || [])
    .filter(m => m.prev_orders >= 5)
    .map(m => ({ ...m, pct: ((m.current_orders - m.prev_orders) / m.prev_orders) * 100 }))
    .filter(m => m.pct <= -20)
    .sort((a, b) => a.pct - b.pct);

  return `
    <section class="ad2-grid-12">
      <!-- Mapa de Retención y Churn -->
      <div class="ad2-panel ad2-col-7">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-radar-line" style="color: var(--color-danger);"></i> Mapa de Retención y Riesgo de Churn (Volumen vs Variación %)</h3>
            <p class="ad2-panel-sub">Tamaño de burbuja = m³ almacenados · Comercios bajo -20% en zona roja de alerta temprana</p>
          </div>
          <span class="ad2-pill ${atRiskMerchants.length > 0 ? 'ad2-pill-danger' : 'ad2-pill-success'}">${atRiskMerchants.length} en riesgo</span>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-chart-box-lg"><canvas id="ad2-chart-crm-churn"></canvas></div>
        </div>
      </div>

      <!-- Embudo Comercial y Ciclo de Vida -->
      <div class="ad2-panel ad2-col-5">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-seedling-line" style="color: var(--color-success);"></i> Ciclo de Vida Comercial &amp; Cartera</h3>
            <p class="ad2-panel-sub">Pipeline desde cotización hasta operación activa y bajas</p>
          </div>
        </div>
        <div class="ad2-panel-body" style="gap: 0.65rem;">
          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('leads_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">1. Leads Activos (Central CRM)</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Prospectos nuevos y en seguimiento</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.25rem; font-weight: 800; color: #2563eb;">${ad2FmtInt(d.ops.openLeadsCount)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('onboarding_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">2. Solicitudes de Alta (Onboarding)</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Pendientes de aprobación o firma contrato</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.25rem; font-weight: 800; color: #7c3aed;">${ad2FmtInt(d.ops.pendingOnboarding.length)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" onclick="window.ad2Navigate('merchants_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">3. Comercios Activos con Pedidos</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">De ${ad2FmtInt(totalConfigured)} configurados (${activeRate}% actividad)</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.25rem; font-weight: 800; color: var(--color-success);">${ad2FmtInt(activeMerchantsCount)}</span>
          </div>

          <div class="ad2-bottleneck-row clickable" style="border-left: 4px solid var(--color-danger);" onclick="window.ad2Navigate('redzone_admin')">
            <div>
              <div style="font-size: 0.82rem; font-weight: 700;">4. Zona Roja — Solicitudes de Baja</div>
              <div style="font-size: 0.72rem; color: var(--color-text-muted);">Término de servicio en curso</div>
            </div>
            <span class="ad2-tabular" style="font-size: 1.25rem; font-weight: 800; color: var(--color-danger);">${ad2FmtInt(d.ops.redzoneTickets.length)}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="ad2-grid-12">
      <!-- Mix de Canales de Venta (sin semáforo de integraciones) -->
      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-shopping-cart-2-line" style="color: var(--color-primary);"></i> Mix de Canales de Venta</h3>
            <p class="ad2-panel-sub">Distribución real de órdenes por plataforma de origen</p>
          </div>
        </div>
        <div class="ad2-panel-body">
          <div class="ad2-donut-grid">
            <div class="ad2-chart-box-sm"><canvas id="ad2-chart-crm-channels"></canvas></div>
            <div style="display: flex; flex-direction: column; gap: 0.5rem; font-size: 0.79rem;">
              ${(ord.by_channel || []).slice(0, 7).map((ch, idx) => {
                const pct = ord.current_total > 0 ? Math.round((ch.total / ord.current_total) * 100) : 0;
                return `
                  <div style="display: flex; justify-content: space-between; align-items: center;">
                    <span style="display: inline-flex; align-items: center; gap: 0.4rem; font-weight: 600;">
                      <span style="width:9px;height:9px;border-radius:50%;background:${AD2_CHANNEL_COLORS[idx % AD2_CHANNEL_COLORS.length]};"></span>
                      ${ad2Esc(ch.channel)}
                    </span>
                    <span class="ad2-tabular"><strong>${ad2FmtInt(ch.total)}</strong> <span style="color: var(--color-text-muted);">(${pct}%)</span></span>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        </div>
      </div>

      <!-- Centro de Fricción Postventa & Satisfacción -->
      <div class="ad2-panel ad2-col-6">
        <div class="ad2-panel-head">
          <div>
            <h3 class="ad2-panel-title"><i class="ri-customer-service-2-line" style="color: var(--color-danger);"></i> Centro de Fricción Postventa &amp; Encuestas</h3>
            <p class="ad2-panel-sub">Soporte, devoluciones RMA y pulso de satisfacción</p>
          </div>
          <div style="display: flex; gap: 0.35rem;">
            ${d.ops.avgCsat !== null ? `<span class="ad2-pill ad2-pill-success">CSAT ${ad2FmtDec(d.ops.avgCsat, 1)} / 5</span>` : ''}
            ${d.ops.npsScore !== null ? `<span class="ad2-pill ad2-pill-primary">NPS ${d.ops.npsScore}</span>` : ''}
          </div>
        </div>
        <div class="ad2-panel-body">
          <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.65rem; text-align: center;">
            <div class="ad2-subbox" style="cursor:pointer;" onclick="window.ad2Navigate('tickets_admin')">
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">Tickets Abiertos</div>
              <div class="ad2-tabular" style="font-size: 1.3rem; font-weight: 800; margin: 0.15rem 0;">${d.ops.supportTickets.length}</div>
              <div style="font-size: 0.7rem; font-weight: 700; color: ${d.ops.urgentTicketsCount > 0 ? 'var(--color-danger)' : 'var(--color-success)'};">${d.ops.urgentTicketsCount} alta/urg.</div>
            </div>
            <div class="ad2-subbox" style="cursor:pointer;" onclick="window.ad2Navigate('returns_admin')">
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">Logística Inversa</div>
              <div class="ad2-tabular" style="font-size: 1.3rem; font-weight: 800; margin: 0.15rem 0;">${d.ops.activeRmas.length}</div>
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">RMAs activos</div>
            </div>
            <div class="ad2-subbox" style="cursor:pointer;" onclick="window.ad2Navigate('surveys_admin')">
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">Resp. Encuestas</div>
              <div class="ad2-tabular" style="font-size: 1.3rem; font-weight: 800; margin: 0.15rem 0;">${d.ops.surveyCount}</div>
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">${d.ops.avgCsat !== null ? `Prom. ${ad2FmtDec(d.ops.avgCsat, 1)}★` : 'Sin rating'}</div>
            </div>
          </div>

          <div class="ad2-subbox" style="display: flex; flex-direction: column; gap: 0.45rem;">
            <div style="font-size: 0.7rem; font-weight: 800; text-transform: uppercase; color: var(--color-text-muted); display: flex; justify-content: space-between;">
              <span>Últimos tickets abiertos</span>
              <a href="#" onclick="event.preventDefault(); window.ad2Navigate('tickets_admin')" style="color: var(--color-primary); text-decoration: none;">Ir a Tickets →</a>
            </div>
            ${d.ops.supportTickets.length === 0
              ? '<div style="font-size: 0.78rem; color: var(--color-success); font-weight: 600;"><i class="ri-checkbox-circle-line"></i> Sin tickets abiertos pendientes.</div>'
              : d.ops.supportTickets.slice(0, 4).map(t => {
                  const pr = String(t.priority || 'media').toLowerCase();
                  const pCls = pr === 'urgente' || pr === 'alta' ? 'ad2-pill-danger' : 'ad2-pill-warning';
                  return `
                    <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; font-size: 0.77rem;">
                      <span style="min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                        <strong>${ad2Esc(t.comercio || 'Comercio')}</strong> · ${ad2Esc(t.subject)}
                      </span>
                      <span class="ad2-pill ${pCls}" style="text-transform: capitalize;">${ad2Esc(pr)}</span>
                    </div>
                  `;
                }).join('')}
          </div>
        </div>
      </div>
    </section>
  `;
}

// ============================================================================
// RENDERIZADO DE GRÁFICAS CHART.JS
// ============================================================================

function ad2RenderChartsForActiveTab(precomputedFinStats = null) {
  if (typeof Chart === 'undefined' || !ad2State.data) return;
  ad2DestroyCharts();

  const d = ad2State.data;
  const th = ad2GetChartTheme();
  const finStats = precomputedFinStats || (ad2State.isFinanceAuthorized && d.finance
    ? ad2ComputeFinanceAnalytics(d.finance, ad2State.financePeriodId)
    : null);

  if (ad2State.activeTab === 'overview') {
    ad2DrawOrdersTrendChart(d.orders.daily_series || [], th);
    if (ad2State.isFinanceAuthorized && finStats) {
      ad2DrawBillingDonutChart(finStats, th);
    } else {
      ad2DrawChannelDonutChart('ad2-chart-channels-mini', d.orders.by_channel || [], th);
    }
  } else if (ad2State.activeTab === 'ops') {
    ad2DrawHourlyCutoffChart(d.orders.hourly_today || [], d.picker.pickedByHour || [], th);
  } else if (ad2State.activeTab === 'finance' && ad2State.isFinanceAuthorized && finStats) {
    ad2DrawFinance6MChart(finStats.sixMonthSeries || [], th);
    ad2DrawFinanceAgingChart(finStats.aging || {}, th);
    ad2DrawFinanceM3Chart(d.finance?.dailyVolumeSeries || [], th);
  } else if (ad2State.activeTab === 'crm') {
    ad2DrawChurnBubbleChart(d.orders.by_merchant || [], d.inv.volumeByCommerce || {}, th);
    ad2DrawChannelDonutChart('ad2-chart-crm-channels', d.orders.by_channel || [], th);
  }
}

function ad2DrawOrdersTrendChart(series, th) {
  const ctx = document.getElementById('ad2-chart-orders-trend');
  if (!ctx || !series.length) return;

  const labels = series.map(s => ad2FmtShortDay(s.day));
  const currData = series.map(s => s.curr || 0);
  const prevData = series.map(s => s.prev || 0);
  const slaData = series.map(s => (s.curr > 0 ? Math.round((s.done / s.curr) * 100) : null));

  ad2Charts.ordersTrend = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Periodo Actual',
          data: currData,
          borderColor: '#2563eb',
          backgroundColor: 'rgba(37, 99, 235, 0.14)',
          borderWidth: 2.4,
          fill: true,
          tension: 0.32,
          pointRadius: series.length > 35 ? 0 : 2.5,
          pointHoverRadius: 5,
          yAxisID: 'y'
        },
        {
          label: 'Periodo Anterior',
          data: prevData,
          borderColor: th.muted,
          borderDash: [5, 5],
          borderWidth: 1.6,
          fill: false,
          tension: 0.32,
          pointRadius: 0,
          pointHoverRadius: 4,
          yAxisID: 'y'
        },
        {
          label: '% Avance / Despacho',
          data: slaData,
          borderColor: '#10b981',
          borderWidth: 1.8,
          fill: false,
          tension: 0.25,
          spanGaps: true,
          pointRadius: 0,
          pointHoverRadius: 4,
          yAxisID: 'y1'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          position: 'top',
          align: 'end',
          labels: { color: th.muted, boxWidth: 10, font: { size: 11, weight: '600' } }
        },
        tooltip: {
          backgroundColor: th.tooltipBg,
          borderColor: th.tooltipBorder,
          borderWidth: 1,
          callbacks: {
            label: (c) => c.datasetIndex === 2
              ? `${c.dataset.label}: ${c.parsed.y ?? 0}%`
              : `${c.dataset.label}: ${ad2FmtInt(c.parsed.y)} ped.`
          }
        }
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: th.muted, maxTicksLimit: 10, font: { size: 11 } }
        },
        y: {
          beginAtZero: true,
          grid: { color: th.grid },
          ticks: { color: th.muted, font: { size: 11 } }
        },
        y1: {
          position: 'right',
          min: 0,
          max: 100,
          grid: { display: false },
          ticks: { color: '#10b981', font: { size: 11 }, callback: v => `${v}%` }
        }
      }
    }
  });
}

function ad2DrawBillingDonutChart(finStats, th) {
  const ctx = document.getElementById('ad2-chart-billing-donut');
  if (!ctx) return;

  const rec = ad2ApplyTax(finStats.totalRec);
  const inTime = ad2ApplyTax(finStats.inTimeAmt);
  const overdue = ad2ApplyTax(finStats.overdueAmt);

  ad2Charts.billingDonut = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: ['Recaudado', 'Por vencer / Espera', 'Vencido / Moroso'],
      datasets: [{
        data: [rec, inTime, overdue],
        backgroundColor: ['#10b981', '#f59e0b', '#ef4444'],
        borderWidth: 0,
        hoverOffset: 5
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '66%',
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: { label: c => `${c.label}: ${ad2FmtCLP(c.parsed)}` }
        }
      }
    }
  });
}

function ad2DrawChannelDonutChart(canvasId, channels, th) {
  const ctx = document.getElementById(canvasId);
  if (!ctx || !channels.length) return;

  const top = channels.slice(0, 7);
  ad2Charts[canvasId] = new Chart(ctx, {
    type: 'doughnut',
    data: {
      labels: top.map(c => c.channel),
      datasets: [{
        data: top.map(c => c.total),
        backgroundColor: top.map((_, i) => AD2_CHANNEL_COLORS[i % AD2_CHANNEL_COLORS.length]),
        borderWidth: 0,
        hoverOffset: 5
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '64%',
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: { label: c => `${c.label}: ${ad2FmtInt(c.parsed)} pedidos` }
        }
      }
    }
  });
}

function ad2DrawHourlyCutoffChart(hourlyIncoming, pickedByHour, th) {
  const ctx = document.getElementById('ad2-chart-hourly-cutoff');
  if (!ctx) return;

  const startHr = 8;
  const endHr = 20;
  const labels = [];
  const incoming = [];
  const picked = [];
  const incMap = {};
  hourlyIncoming.forEach(h => { incMap[h.hour] = h.incoming || 0; });

  for (let h = startHr; h <= endHr; h++) {
    labels.push(`${String(h).padStart(2, '0')}:00`);
    incoming.push(incMap[h] || 0);
    picked.push(pickedByHour[h] || 0);
  }

  const cutoffLinesPlugin = {
    id: 'ad2CutoffLines',
    afterDatasetsDraw(chart) {
      const { ctx: c, chartArea, scales: { x } } = chart;
      if (!chartArea || !x) return;
      const markers = [
        { pos: 13 - startHr, label: 'Corte SameDay 13:00', color: '#f59e0b' },
        { pos: 16.5 - startHr, label: 'Corte Courier 16:30', color: '#ef4444' }
      ];
      c.save();
      markers.forEach(mk => {
        const px = x.getPixelForValue(mk.pos);
        if (px < chartArea.left || px > chartArea.right) return;
        c.strokeStyle = mk.color;
        c.lineWidth = 1.6;
        c.setLineDash([4, 4]);
        c.beginPath();
        c.moveTo(px, chartArea.top);
        c.lineTo(px, chartArea.bottom);
        c.stroke();
        c.setLineDash([]);
        c.fillStyle = mk.color;
        c.font = '700 10px Inter, system-ui, sans-serif';
        c.textAlign = 'center';
        c.fillText(mk.label, px, chartArea.top - 6);
      });
      c.restore();
    }
  };

  ad2Charts.hourlyCutoff = new Chart(ctx, {
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          label: 'Pedidos Entrantes (WMS)',
          data: incoming,
          backgroundColor: '#7c3aed',
          borderRadius: 4
        },
        {
          label: 'Pedidos Pickeados (Picker)',
          data: picked,
          backgroundColor: '#10b981',
          borderRadius: 4
        }
      ]
    },
    plugins: [cutoffLinesPlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      layout: { padding: { top: 20 } },
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'bottom', labels: { color: th.muted, boxWidth: 10, font: { size: 11 } } },
        tooltip: { backgroundColor: th.tooltipBg }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: th.muted, font: { size: 11 } } },
        y: { beginAtZero: true, grid: { color: th.grid }, ticks: { color: th.muted, font: { size: 11 } } }
      }
    }
  });
}

function ad2DrawFinance6MChart(series, th) {
  const ctx = document.getElementById('ad2-chart-fin-6m');
  if (!ctx || !series.length) return;

  ad2Charts.fin6m = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: series.map(s => s.shortName),
      datasets: [
        {
          label: 'Fulfillment',
          data: series.map(s => ad2ApplyTax(s.fulfillment)),
          backgroundColor: '#2563eb',
          stack: 'rev',
          borderRadius: 3,
          yAxisID: 'y'
        },
        {
          label: 'Envíame',
          data: series.map(s => ad2ApplyTax(s.enviame)),
          backgroundColor: '#06b6d4',
          stack: 'rev',
          borderRadius: 4,
          yAxisID: 'y'
        },
        {
          type: 'line',
          label: '% Recaudado',
          data: series.map(s => s.collectedPct),
          borderColor: '#10b981',
          backgroundColor: '#10b981',
          borderWidth: 2.2,
          tension: 0.25,
          pointRadius: 3.5,
          yAxisID: 'y1'
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top', align: 'end', labels: { color: th.muted, boxWidth: 10, font: { size: 11 } } },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: {
            label: c => c.datasetIndex === 2
              ? `${c.dataset.label}: ${c.parsed.y}%`
              : `${c.dataset.label}: ${ad2FmtCLP(c.parsed.y)}`
          }
        }
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: th.muted, font: { size: 11 } } },
        y: {
          stacked: true,
          beginAtZero: true,
          grid: { color: th.grid },
          ticks: { color: th.muted, font: { size: 11 }, callback: v => ad2FmtCLPCompact(v) }
        },
        y1: {
          position: 'right',
          min: 0,
          max: 100,
          grid: { display: false },
          ticks: { color: '#10b981', font: { size: 11 }, callback: v => `${v}%` }
        }
      }
    }
  });
}

function ad2DrawFinanceAgingChart(agingObj, th) {
  const ctx = document.getElementById('ad2-chart-fin-aging');
  if (!ctx) return;

  const entries = Object.values(agingObj);
  ad2Charts.finAging = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: entries.map(e => e.label),
      datasets: [{
        label: 'Saldo',
        data: entries.map(e => ad2ApplyTax(e.amount)),
        backgroundColor: entries.map(e => e.color),
        borderRadius: 5
      }]
    },
    options: {
      indexAxis: 'y',
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: {
            label: c => {
              const item = entries[c.dataIndex];
              return `${ad2FmtCLP(c.parsed.x)} (${item?.count || 0} cobros)`;
            }
          }
        }
      },
      scales: {
        x: { grid: { color: th.grid }, ticks: { color: th.muted, font: { size: 10 }, callback: v => ad2FmtCLPCompact(v) } },
        y: { grid: { display: false }, ticks: { color: th.text, font: { size: 11, weight: '600' } } }
      }
    }
  });
}

function ad2DrawFinanceM3Chart(series, th) {
  const ctx = document.getElementById('ad2-chart-fin-m3');
  if (!ctx || !series.length) return;

  ad2Charts.finM3 = new Chart(ctx, {
    type: 'line',
    data: {
      labels: series.map(s => ad2FmtShortDay(s.fecha)),
      datasets: [{
        label: 'Volumen Facturable (m³)',
        data: series.map(s => s.volumen),
        borderColor: '#7c3aed',
        backgroundColor: 'rgba(124, 58, 237, 0.14)',
        borderWidth: 2.4,
        fill: true,
        tension: 0.3,
        pointRadius: 2.5
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: { label: c => `Cubicaje: ${ad2FmtDec(c.parsed.y, 2)} m³` }
        }
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: th.muted, maxTicksLimit: 12, font: { size: 11 } } },
        y: { grid: { color: th.grid }, ticks: { color: th.muted, font: { size: 11 }, callback: v => `${v} m³` } }
      }
    }
  });
}

function ad2DrawChurnBubbleChart(merchants, volByCommerce, th) {
  const ctx = document.getElementById('ad2-chart-crm-churn');
  if (!ctx) return;

  const points = merchants
    .filter(m => m.current_orders > 0 || m.prev_orders >= 5)
    .slice(0, 25)
    .map(m => {
      const mom = m.prev_orders > 0
        ? Math.max(-100, Math.min(100, +(((m.current_orders - m.prev_orders) / m.prev_orders) * 100).toFixed(1)))
        : 25;
      const vol = volByCommerce[String(m.comercio || '').trim().toUpperCase()] || 0;
      const r = Math.max(5, Math.min(18, 5 + Math.sqrt(vol) * 1.9));
      return {
        x: m.current_orders,
        y: mom,
        r,
        label: m.comercio,
        prev: m.prev_orders,
        vol
      };
    });

  const riskZonePlugin = {
    id: 'ad2ChurnRiskZone',
    beforeDatasetsDraw(chart) {
      const { ctx: c, chartArea, scales: { y } } = chart;
      if (!chartArea || !y) return;
      const yRisk = Math.max(chartArea.top, Math.min(chartArea.bottom, y.getPixelForValue(-20)));
      c.save();
      c.fillStyle = 'rgba(239, 68, 68, 0.08)';
      c.fillRect(chartArea.left, yRisk, chartArea.right - chartArea.left, chartArea.bottom - yRisk);
      c.fillStyle = '#ef4444';
      c.font = '700 10px Inter, system-ui, sans-serif';
      c.textAlign = 'right';
      c.fillText('ZONA ALERTA CHURN (< -20%)', chartArea.right - 8, chartArea.bottom - 8);
      c.restore();
    }
  };

  ad2Charts.churnBubble = new Chart(ctx, {
    type: 'bubble',
    data: {
      datasets: [{
        label: 'Comercios',
        data: points,
        backgroundColor: points.map(p => p.y <= -20 ? 'rgba(239, 68, 68, 0.72)' : p.y < 5 ? 'rgba(245, 158, 11, 0.72)' : 'rgba(16, 185, 129, 0.72)'),
        borderColor: points.map(p => p.y <= -20 ? '#dc2626' : p.y < 5 ? '#d97706' : '#059669'),
        borderWidth: 1.5
      }]
    },
    plugins: [riskZonePlugin],
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: th.tooltipBg,
          callbacks: {
            label: c => {
              const p = c.raw;
              return [
                `${p.label}`,
                `Pedidos: ${ad2FmtInt(p.x)} (Ant: ${ad2FmtInt(p.prev)})`,
                `Variación: ${p.y > 0 ? '+' : ''}${p.y}%`,
                `Volumen: ${ad2FmtDec(p.vol, 2)} m³`
              ];
            }
          }
        }
      },
      scales: {
        x: {
          beginAtZero: true,
          title: { display: true, text: 'Pedidos del Periodo', color: th.muted, font: { size: 11, weight: '600' } },
          grid: { color: th.grid },
          ticks: { color: th.muted, font: { size: 11 } }
        },
        y: {
          min: -100,
          max: 100,
          title: { display: true, text: 'Variación % vs Periodo Ant.', color: th.muted, font: { size: 11, weight: '600' } },
          grid: { color: th.grid },
          ticks: { color: th.muted, font: { size: 11 }, callback: v => `${v > 0 ? '+' : ''}${v}%` }
        }
      }
    }
  });
}

// Exponer globales compatibles con admin.js
window.renderAdminDashboardV2 = renderAdminDashboardV2;
window.refreshAdminDashboardV2 = function(force = true, selectedCommerce) {
  if (typeof selectedCommerce === 'string') {
    ad2State.comercio = selectedCommerce;
    const sel = document.getElementById('admin-dashboard-commerce-select');
    if (sel) sel.value = selectedCommerce;
  }
  if (force) {
    ad2MemCache.clear();
    clearMonthlyCache();
  }
  if (!document.getElementById('ad2-tab-content')) {
    return renderAdminDashboardV2(force);
  }
  if (ad2State.activeTab === 'monthly') {
    ad2State.data = null;
    return window.ad2MonthlyReload(force);
  }
  return ad2LoadAndRender(force);
};
window.isAdminDashboardFinanceAuthorized = function() {
  return Boolean(ad2State.isFinanceAuthorized);
};
