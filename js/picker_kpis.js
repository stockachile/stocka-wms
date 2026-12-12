/**
 * ============================================================================
 * WMS STOCKA — Centro de KPIs de Picking & Packing (Sistema Picker)
 * Archivo: js/picker_kpis.js
 * ============================================================================
 * Analítica ejecutiva y operativa directa sobre la base de datos del Sistema
 * Picker: rendimiento real por usuario, volumen de pedidos/unidades, horarios
 * de actividad (Gantt diario + Mapa de Calor), detección de tiempos muertos
 * con umbral configurable, complejidad por comercio, calidad/retrabajo y
 * monitoreo de cola activa en vivo.
 */

const PK_PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PK_PICKER_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';
const PK_TIMEZONE = 'America/Santiago';
const PK_CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutos en memoria
const PK_PAGE_SIZE = 1000;
const PK_MAX_PAGES = 60; // Hasta 60.000 eventos de seguridad

const PK_COMPLETED_STATUSES = new Set([
  'COMPLETADO',
  'COMPLETADO-ASISTIDO',
  'LISTO PARA RETIRO'
]);

const PK_SYSTEM_PICKERS = new Set([
  '',
  '-',
  'SISTEMA',
  'SYSTEM',
  'TEST',
  'NULL',
  'UNDEFINED',
  'N/A'
]);

const PK_DAY_NAMES = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const PK_MONTH_NAMES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];
const PK_AVATAR_PALETTE = [
  '#2563eb', '#7c3aed', '#059669', '#d97706', '#dc2626',
  '#0891b2', '#4f46e5', '#db2777', '#0d9488', '#ea580c'
];

const pkCache = new Map();
const pkCharts = {};
let pkGanttTooltips = [];

const pkState = {
  preset: '7d', // 'today' | 'yesterday' | '7d' | '14d' | '30d' | 'month' | 'custom'
  dateFrom: '',
  dateTo: '',
  sucursal: 'ALL',
  operator: 'ALL',
  comercio: 'ALL',
  agenda: 'ALL',
  includeAdmins: true,
  idleThresholdMin: 15, // 10 | 15 | 20 | 30
  activeTab: 'overview', // 'overview' | 'operators' | 'schedules' | 'quality' | 'live_queue' | 'events'
  selectedGanttDay: '',
  calendarMode: 'monthly', // 'monthly' | 'matrix'
  calendarUser: 'AUTO', // 'AUTO' | 'ALL_TEAM' | opNorm
  calendarMonth: '', // 'YYYY-MM'
  heatmapMetric: 'orders', // 'orders' | 'scans' | 'pickers'
  idleFilterCategory: 'ALL', // 'ALL' | 'short' | 'lunch' | 'long'
  operatorSortBy: 'completedOrders',
  operatorSortDir: 'desc',
  operatorSearch: '',
  commerceSortBy: 'orders',
  commerceSortDir: 'desc',
  commerceSearch: '',
  exceptionFilter: 'ALL',
  queueBranchFilter: 'ALL',
  queueStatusFilter: 'ALL',
  queueSearch: '',
  eventsSearch: '',
  eventsStatusFilter: 'ALL',
  eventsPage: 1,
  eventsPageSize: 50,
  // Datos crudos cargados
  rawUsers: [],
  rawLogsCurrent: [],
  rawLogsPrev: [],
  rawOrdersMetaMap: new Map(),
  rawActiveOrders: [],
  rawPickups: [],
  rawStockRequests: [],
  hasComparison: false,
  truncatedWarning: false,
  lastLoadedAt: null,
  loadDurationMs: 0,
  isLoading: false,
  // Resultados analíticos computados
  analytics: null
};

// ============================================================================
// UTILIDADES DE FORMATO, FECHAS CHILE (DST-SAFE) Y SANEAMIENTO
// ============================================================================

function pkEscape(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pkFmtInt(n) {
  return (Math.round(Number(n) || 0)).toLocaleString('es-CL');
}

function pkFmtDec(n, dec = 1) {
  return (Number(n) || 0).toLocaleString('es-CL', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec
  });
}

function pkNormKey(str) {
  return String(str || '')
    .trim()
    .toUpperCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

function pkNormOrder(raw) {
  return String(raw || '').trim().replace(/^#/, '').toUpperCase();
}

function pkGetInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function pkGetAvatarColor(name) {
  const s = pkNormKey(name);
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash) + s.charCodeAt(i);
    hash |= 0;
  }
  return PK_AVATAR_PALETTE[Math.abs(hash) % PK_AVATAR_PALETTE.length];
}

const pkChilePartsFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: PK_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

function pkGetChileParts(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return null;
  const parts = pkChilePartsFmt.formatToParts(d);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  let hour = parseInt(map.hour, 10);
  if (hour === 24) hour = 0;
  const minute = parseInt(map.minute, 10);
  const second = parseInt(map.second, 10);
  const ymd = `${map.year}-${map.month}-${map.day}`;
  // Día de la semana (0 = Lun ... 6 = Dom)
  const [yy, mm, dd] = ymd.split('-').map(Number);
  const utcMid = new Date(Date.UTC(yy, mm - 1, dd, 12, 0, 0));
  const dow = (utcMid.getUTCDay() + 6) % 7;
  return {
    ymd,
    year: yy,
    month: mm,
    day: dd,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute + second / 60,
    dow,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    hhmmss: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`,
    ms: d.getTime()
  };
}

function pkChileYmdNow(offsetDays = 0) {
  const nowParts = pkGetChileParts(new Date());
  const [y, m, d] = nowParts.ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function pkShiftYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function pkDaysBetweenYmd(fromYmd, toYmd) {
  const [y1, m1, d1] = fromYmd.split('-').map(Number);
  const [y2, m2, d2] = toYmd.split('-').map(Number);
  const a = Date.UTC(y1, m1 - 1, d1);
  const b = Date.UTC(y2, m2 - 1, d2);
  return Math.max(1, Math.round((b - a) / 86400000) + 1);
}

function pkEnumerateYmdRange(fromYmd, toYmd) {
  const list = [];
  if (!fromYmd || !toYmd || fromYmd > toYmd) return list;
  const total = Math.min(400, pkDaysBetweenYmd(fromYmd, toYmd));
  for (let i = 0; i < total; i++) {
    list.push(pkShiftYmd(fromYmd, i));
  }
  return list;
}

function pkGetDowFromYmd(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return (dt.getUTCDay() + 6) % 7; // 0=Lun .. 6=Dom
}

function pkGetMonthBoundsYmd(ym) {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    firstYmd: `${y}-${String(m).padStart(2, '0')}-01`,
    lastYmd: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    daysInMonth: lastDay,
    year: y,
    month: m
  };
}

function pkShiftMonth(ym, deltaMonths) {
  const [y, m] = ym.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Convierte una fecha local de Chile YYYY-MM-DD (00:00:00 o 23:59:59.999) a ISO UTC exacto respetando DST
function pkChileDateBoundaryToUtcIso(ymd, isEnd = false) {
  const [y, m, d] = ymd.split('-').map(Number);
  const targetH = isEnd ? 23 : 0;
  const targetM = isEnd ? 59 : 0;
  const targetS = isEnd ? 59 : 0;
  const targetMs = isEnd ? 999 : 0;

  // Aproximación inicial UTC-3 (Chile verano)
  let guess = Date.UTC(y, m - 1, d, targetH + 3, targetM, targetS, targetMs);
  for (let i = 0; i < 3; i++) {
    const p = pkGetChileParts(new Date(guess));
    const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const desiredAsUtc = Date.UTC(y, m - 1, d, targetH, targetM, targetS);
    const diff = desiredAsUtc - localAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess).toISOString();
}

function pkFmtShortDate(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}`;
}

function pkFmtFullDate(ymd) {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-').map(Number);
  const utcMid = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const dow = PK_DAY_NAMES[(utcMid.getUTCDay() + 6) % 7];
  return `${dow} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}/${y}`;
}

function pkFmtDurationMin(totalMin) {
  const m = Math.max(0, Math.round(Number(totalMin) || 0));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

function pkFmtDurationSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r > 0 ? `${m}m ${r}s` : `${m}m`;
  }
  return pkFmtDurationMin(s / 60);
}

function pkFmtHours(sec) {
  const h = (Number(sec) || 0) / 3600;
  if (h < 1) return `${Math.round(h * 60)} min`;
  return `${pkFmtDec(h, 1)} h`;
}

function pkFmtMinuteOfDay(minOfDay) {
  if (minOfDay === null || minOfDay === undefined || isNaN(minOfDay)) return '—';
  const clamped = Math.max(0, Math.min(1439, Math.round(minOfDay)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function pkMedian(arr) {
  if (!arr || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function pkParseItemsSummary(summary) {
  const text = String(summary || '').trim();
  if (!text) return { units: 0, lines: 0 };
  const matches = [...text.matchAll(/\((\d+)\s*\/\s*(\d+)\)/g)];
  if (matches.length === 0) return { units: 1, lines: 1 };
  let units = 0;
  for (const m of matches) {
    const total = parseInt(m[2], 10) || parseInt(m[1], 10) || 1;
    units += total;
  }
  return { units: Math.max(1, units), lines: matches.length };
}

function pkCalcDelta(curr, prev, invertBetter = false) {
  if (!pkState.hasComparison || prev === null || prev === undefined || prev === 0) return null;
  const pct = ((curr - prev) / Math.abs(prev)) * 100;
  const isPositive = pct > 0.5;
  const isNegative = pct < -0.5;
  let cls = 'neutral';
  if (isPositive) cls = invertBetter ? 'down' : 'up';
  else if (isNegative) cls = invertBetter ? 'up' : 'down';
  const arrow = isPositive ? '▲' : (isNegative ? '▼' : '•');
  return { pct, cls, text: `${arrow} ${Math.abs(pct).toFixed(1)}%` };
}

function pkGetPickerClient() {
  if (typeof window.getPickerSupabaseClient === 'function') {
    const c = window.getPickerSupabaseClient();
    if (c) return c;
  }
  if (!window.__pkFallbackSupabase && window.supabase && typeof window.supabase.createClient === 'function') {
    window.__pkFallbackSupabase = window.supabase.createClient(PK_PICKER_URL, PK_PICKER_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }
  return window.__pkFallbackSupabase || null;
}

// ============================================================================
// CAPA DE DATOS (PAGINACIÓN PARALELA INDEXADA + RPC + FALLBACK + CACHÉ)
// ============================================================================

async function pkFetchAllPaginated(buildQuery, maxPages = PK_MAX_PAGES) {
  const firstRes = await buildQuery().range(0, PK_PAGE_SIZE - 1);
  if (firstRes.error) throw firstRes.error;
  const rows = [...(firstRes.data || [])];
  if (rows.length < PK_PAGE_SIZE) {
    return { rows, truncated: false };
  }

  let page = 1;
  let done = false;
  let truncated = false;
  const BATCH_CONCURRENCY = 4;

  while (!done && page < maxPages) {
    const batchPages = [];
    for (let i = 0; i < BATCH_CONCURRENCY && (page + i) < maxPages; i++) {
      batchPages.push(page + i);
    }
    const results = await Promise.all(
      batchPages.map(p => buildQuery().range(p * PK_PAGE_SIZE, (p + 1) * PK_PAGE_SIZE - 1))
    );
    for (const r of results) {
      if (r.error) throw r.error;
      const chunk = r.data || [];
      rows.push(...chunk);
      if (chunk.length < PK_PAGE_SIZE) {
        done = true;
      }
    }
    page += batchPages.length;
  }

  if (!done && page >= maxPages) {
    truncated = true;
  }
  return { rows, truncated };
}

async function pkFetchOrdersMeta(client, startIso, endIso) {
  const metaMap = new Map();
  const putMeta = (row) => {
    if (!row || !row.order_number) return;
    const norm = pkNormOrder(row.order_number);
    const entry = {
      order_number: row.order_number,
      comercio: (row.comercio || '').trim() || 'Sin comercio',
      sucursal: (row.sucursal || '').trim() || '',
      queued_at: row.queued_at || row.created_at || null,
      archived_at: row.archived_at || null,
      total_units: Number(row.total_units) || 0,
      total_lines: Number(row.total_lines) || 0,
      sheet_status: row.sheet_status || '',
      operator: row.operator || '',
      deleted_by: row.deleted_by || null,
      is_priority: Boolean(row.is_priority),
      has_picking_requests: Boolean(row.has_picking_requests),
      platform: row.platform || '',
      shipping_method: row.shipping_method || '',
      order_sla: row.order_sla || ''
    };
    metaMap.set(norm, entry);
    metaMap.set(String(row.order_number).trim().toUpperCase(), entry);
  };

  try {
    const { rows } = await pkFetchAllPaginated(
      () => client.rpc('get_picker_kpi_orders_meta', { p_start: startIso, p_end: endIso }),
      30
    );
    rows.forEach(putMeta);
    return metaMap;
  } catch (rpcErr) {
    console.warn('[PickerKPIs] Fallback directo a archived_orders/active_orders:', rpcErr?.message);
    const bufStart = new Date(new Date(startIso).getTime() - 2 * 86400000).toISOString();
    const bufEnd = new Date(new Date(endIso).getTime() + 5 * 86400000).toISOString();
    const [activeRes, archivedRes] = await Promise.all([
      pkFetchAllPaginated(() => client
        .from('active_orders')
        .select('order_number, comercio, sucursal, created_at, quantity, sheet_status, operator, is_priority, has_picking_requests, platform, shipping_method, order_sla')
        .order('id', { ascending: true }), 10),
      pkFetchAllPaginated(() => client
        .from('archived_orders')
        .select('order_number, comercio, sucursal, created_at, archived_at, quantity, sheet_status, operator, deleted_by, is_priority, platform, shipping_method, order_sla')
        .gte('archived_at', bufStart)
        .lte('archived_at', bufEnd)
        .order('archive_id', { ascending: true }), 30)
    ]);

    const agg = new Map();
    const ingest = (r) => {
      const k = pkNormOrder(r.order_number);
      if (!k) return;
      if (!agg.has(k)) {
        agg.set(k, {
          order_number: r.order_number,
          comercio: r.comercio || '',
          sucursal: r.sucursal || '',
          queued_at: r.created_at || null,
          archived_at: r.archived_at || null,
          total_units: 0,
          total_lines: 0,
          sheet_status: r.sheet_status || '',
          operator: r.operator || '',
          deleted_by: r.deleted_by || null,
          is_priority: false,
          has_picking_requests: false,
          platform: r.platform || '',
          shipping_method: r.shipping_method || '',
          order_sla: r.order_sla || ''
        });
      }
      const cur = agg.get(k);
      if (!cur.comercio && r.comercio) cur.comercio = r.comercio;
      if (!cur.sucursal && r.sucursal) cur.sucursal = r.sucursal;
      if (r.created_at && (!cur.queued_at || r.created_at < cur.queued_at)) cur.queued_at = r.created_at;
      if (r.archived_at && (!cur.archived_at || r.archived_at > cur.archived_at)) cur.archived_at = r.archived_at;
      cur.total_units += Math.max(0, Number(r.quantity) || 1);
      cur.total_lines += 1;
      if (r.is_priority) cur.is_priority = true;
      if (r.has_picking_requests) cur.has_picking_requests = true;
    };
    (activeRes.rows || []).forEach(ingest);
    (archivedRes.rows || []).forEach(ingest);
    agg.forEach(putMeta);
    return metaMap;
  }
}

async function pkLoadRangeData(forceRefresh = false) {
  const client = pkGetPickerClient();
  if (!client) throw new Error('No se pudo inicializar el cliente Supabase del Sistema Picker.');

  const fromYmd = pkState.dateFrom;
  const toYmd = pkState.dateTo;
  const rangeDays = pkDaysBetweenYmd(fromYmd, toYmd);
  const wantComparison = rangeDays <= 14;
  const cacheKey = `${fromYmd}__${toYmd}`;

  const cached = pkCache.get(cacheKey);
  if (!forceRefresh && cached && (Date.now() - cached.ts < PK_CACHE_TTL_MS)) {
    Object.assign(pkState, {
      rawUsers: cached.users,
      rawLogsCurrent: cached.logsCurrent,
      rawLogsPrev: cached.logsPrev,
      rawOrdersMetaMap: cached.metaMap,
      rawActiveOrders: cached.activeOrders,
      rawPickups: cached.pickups,
      rawStockRequests: cached.stockRequests,
      hasComparison: cached.hasComparison,
      truncatedWarning: cached.truncatedWarning,
      lastLoadedAt: new Date(cached.ts),
      loadDurationMs: cached.loadMs
    });
    return;
  }

  const t0 = performance.now();
  const currStartIso = pkChileDateBoundaryToUtcIso(fromYmd, false);
  const currEndIso = pkChileDateBoundaryToUtcIso(toYmd, true);
  const prevFromYmd = pkShiftYmd(fromYmd, -rangeDays);
  const fetchStartIso = wantComparison
    ? pkChileDateBoundaryToUtcIso(prevFromYmd, false)
    : currStartIso;

  const [
    usersRes,
    logsRes,
    metaMap,
    activeRes,
    pickupsRes,
    stockReqRes
  ] = await Promise.all([
    client.from('picker_users').select('rut, name, role, created_at').order('name'),
    pkFetchAllPaginated(() => client
      .from('history_logs')
      .select('id, created_at, sucursal, pedido, estado, items_summary, comentarios, agenda, courier, picker')
      .gte('created_at', fetchStartIso)
      .lte('created_at', currEndIso)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
    ),
    pkFetchOrdersMeta(client, currStartIso, currEndIso),
    pkFetchAllPaginated(() => client
      .from('active_orders')
      .select('id, created_at, sucursal, order_number, agenda, quantity, sku, name, client_name, tracking, operator, sheet_status, observation, comercio, is_priority, priority_reason, priority_at, has_picking_requests, picking_requests_confirmed, platform, shipping_method, order_sla')
      .order('created_at', { ascending: true }), 10),
    client
      .from('sucursal_pickups')
      .select('id, comercio, pedido, estado_pedido, sucursal, picker_entrega, fecha_preparacion, fecha_retiro, hora_retiro, created_at, updated_at')
      .gte('created_at', currStartIso)
      .lte('created_at', currEndIso)
      .order('created_at', { ascending: false })
      .limit(2000),
    client
      .from('stock_requests')
      .select('id, fecha, solicitante, destino, estado, preparador, fecha_cierre, items')
      .gte('fecha', currStartIso)
      .lte('fecha', currEndIso)
      .order('fecha', { ascending: false })
      .limit(1000)
  ]);

  if (usersRes.error) console.warn('[PickerKPIs] Aviso picker_users:', usersRes.error.message);
  if (pickupsRes.error) console.warn('[PickerKPIs] Aviso sucursal_pickups:', pickupsRes.error.message);
  if (stockReqRes.error) console.warn('[PickerKPIs] Aviso stock_requests:', stockReqRes.error.message);

  const currStartMs = new Date(currStartIso).getTime();
  const logsCurrent = [];
  const logsPrev = [];

  for (const row of (logsRes.rows || [])) {
    const ts = new Date(row.created_at).getTime();
    if (isNaN(ts)) continue;
    if (ts >= currStartMs) logsCurrent.push(row);
    else if (wantComparison) logsPrev.push(row);
  }

  const loadMs = Math.round(performance.now() - t0);
  const payload = {
    ts: Date.now(),
    loadMs,
    users: usersRes.data || [],
    logsCurrent,
    logsPrev,
    metaMap,
    activeOrders: activeRes.rows || [],
    pickups: pickupsRes.data || [],
    stockRequests: stockReqRes.data || [],
    hasComparison: wantComparison && logsPrev.length > 0,
    truncatedWarning: Boolean(logsRes.truncated)
  };
  pkCache.set(cacheKey, payload);

  Object.assign(pkState, {
    rawUsers: payload.users,
    rawLogsCurrent: payload.logsCurrent,
    rawLogsPrev: payload.logsPrev,
    rawOrdersMetaMap: payload.metaMap,
    rawActiveOrders: payload.activeOrders,
    rawPickups: payload.pickups,
    rawStockRequests: payload.stockRequests,
    hasComparison: payload.hasComparison,
    truncatedWarning: payload.truncatedWarning,
    lastLoadedAt: new Date(payload.ts),
    loadDurationMs: loadMs
  });
}

// ============================================================================
// MOTOR ANALÍTICO (CÁLCULO DE KPIs, RENDIMIENTO, HORARIOS Y TIEMPOS MUERTOS)
// ============================================================================

function pkBuildUserDirectory(rawUsers) {
  const byNorm = new Map();
  const firstNameIndex = new Map();
  (rawUsers || []).forEach(u => {
    const cleanName = String(u.name || '').trim();
    if (!cleanName) return;
    const norm = pkNormKey(cleanName);
    const entry = {
      norm,
      displayName: cleanName,
      role: String(u.role || 'picker').toLowerCase(),
      rut: u.rut || ''
    };
    byNorm.set(norm, entry);
    const first = norm.split(' ')[0];
    if (first && first.length >= 3) {
      if (!firstNameIndex.has(first)) firstNameIndex.set(first, entry);
    }
  });
  return { byNorm, firstNameIndex };
}

function pkResolveOperatorInfo(rawName, userDir) {
  const trimmed = String(rawName || '').trim();
  const norm = pkNormKey(trimmed);
  if (PK_SYSTEM_PICKERS.has(norm)) return null;
  if (userDir.byNorm.has(norm)) return userDir.byNorm.get(norm);
  // Coincidencia flexible por primer nombre (ej. "victor", "flavio", "fran" en stock_requests)
  if (norm.split(' ').length === 1 && norm.length >= 3) {
    if (userDir.firstNameIndex.has(norm)) return userDir.firstNameIndex.get(norm);
    for (const [fn, entry] of userDir.firstNameIndex.entries()) {
      if (fn.startsWith(norm) || norm.startsWith(fn)) return entry;
    }
  }
  return {
    norm,
    displayName: trimmed,
    role: 'picker',
    rut: ''
  };
}

const PK_MAX_INTRA_SHIFT_GAP_SEC = 4 * 3600; // Brechas > 4h se tratan como cambio de turno/jornada dividida, no tiempo muerto intra-turno

function pkClassifyIdleGap(gapSec, startMin, endMin) {
  const durMin = gapSec / 60;
  const midMin = (startMin + endMin) / 2;
  if (gapSec > PK_MAX_INTRA_SHIFT_GAP_SEC) {
    return { key: 'shift_split', label: 'Cambio de turno (>4h)', cls: 'pk-seg-idle-shift', pill: 'pk-pill-neutral', isShiftSplit: true };
  }
  // Posible colación: 28 a 78 minutos cuyo punto medio cae entre 12:45 y 15:45 Chile
  if (durMin >= 28 && durMin <= 78 && midMin >= (12 * 60 + 45) && midMin <= (15 * 60 + 45)) {
    return { key: 'lunch', label: 'Posible colación', cls: 'pk-seg-idle-lunch', pill: 'pk-pill-accent', isShiftSplit: false };
  }
  if (durMin >= 45) {
    return { key: 'long', label: 'Inactividad prolongada', cls: 'pk-seg-idle-long', pill: 'pk-pill-danger', isShiftSplit: false };
  }
  return { key: 'short', label: 'Pausa / Brecha', cls: 'pk-seg-idle-short', pill: 'pk-pill-warning', isShiftSplit: false };
}

function pkComputePeriodMetrics(rawLogs, userDir, metaMap, options = {}) {
  const {
    sucursalFilter = 'ALL',
    operatorFilter = 'ALL',
    comercioFilter = 'ALL',
    agendaFilter = 'ALL',
    includeAdmins = true,
    idleThresholdMin = 15,
    pickups = [],
    stockRequests = [],
    collectDetails = true
  } = options;

  const idleThresholdSec = idleThresholdMin * 60;
  const availableSucursales = new Set();
  const availableOperators = new Map();
  const availableComercios = new Set();
  const availableAgendas = new Set();

  // Paso 1: Enriquecer y filtrar eventos
  const filteredEvents = [];
  for (const row of rawLogs) {
    const opInfo = pkResolveOperatorInfo(row.picker, userDir);
    if (!opInfo) continue;

    const sucursal = String(row.sucursal || '').trim() || 'Sin sucursal';
    if (pkNormKey(sucursal) === 'TEST') continue;

    const orderNorm = pkNormOrder(row.pedido);
    const meta = metaMap.get(orderNorm) || metaMap.get(String(row.pedido || '').trim().toUpperCase()) || null;
    const comercio = meta?.comercio || 'Sin comercio';
    const agenda = String(row.agenda || '').trim() || 'Sin agenda';
    const courier = String(row.courier || '').trim() || '-';

    availableSucursales.add(sucursal);
    availableOperators.set(opInfo.norm, opInfo);
    if (comercio !== 'Sin comercio') availableComercios.add(comercio);
    if (agenda !== '-' && agenda !== 'Sin agenda') availableAgendas.add(agenda);

    if (!includeAdmins && opInfo.role === 'admin') continue;
    if (sucursalFilter !== 'ALL' && sucursal !== sucursalFilter) continue;
    if (operatorFilter !== 'ALL' && opInfo.norm !== operatorFilter) continue;
    if (comercioFilter !== 'ALL' && comercio !== comercioFilter) continue;
    if (agendaFilter !== 'ALL' && agenda !== agendaFilter) continue;

    const ch = pkGetChileParts(row.created_at);
    if (!ch) continue;

    const estadoRaw = String(row.estado || '').trim();
    const estadoUp = estadoRaw.toUpperCase();
    const comment = String(row.comentarios || '').trim();
    const commentLow = comment.toLowerCase();

    const isCompleted = PK_COMPLETED_STATUSES.has(estadoUp);
    const isAssisted = estadoUp === 'COMPLETADO-ASISTIDO';
    const isAnulacion = estadoUp === 'PENDIENTE' && commentLow.startsWith('anulación:');
    const isObs = estadoUp === 'PENDIENTE (OBS)';
    const isDerivado = estadoUp === 'DERIVADO';
    const isSolicitud = estadoUp === 'SOLICITUD PARCIAL' || estadoUp === 'SOLICITUD VERIFICADA';
    const isSolicitudVerified = estadoUp === 'SOLICITUD VERIFICADA';
    const isRetirado = estadoUp === 'RETIRADO';
    const isLote = commentLow.includes('modo lote') || commentLow.includes('scanner lote');
    const isMobile = commentLow.includes('vía mobile') || commentLow.includes('via mobile');

    filteredEvents.push({
      id: row.id,
      ts: ch.ms,
      ymd: ch.ymd,
      hour: ch.hour,
      minuteOfDay: ch.minuteOfDay,
      dow: ch.dow,
      hhmm: ch.hhmm,
      hhmmss: ch.hhmmss,
      sucursal,
      pedido: String(row.pedido || '').trim(),
      orderNorm,
      estado: estadoRaw,
      estadoUp,
      pickerNorm: opInfo.norm,
      pickerName: opInfo.displayName,
      pickerRole: opInfo.role,
      comercio,
      agenda,
      courier,
      items_summary: row.items_summary || '',
      comentarios: comment,
      meta,
      isCompleted,
      isAssisted,
      isAnulacion,
      isObs,
      isDerivado,
      isSolicitud,
      isSolicitudVerified,
      isRetirado,
      isLote,
      isMobile
    });
  }

  // Asegurar orden cronológico exacto
  filteredEvents.sort((a, b) => (a.ts - b.ts) || (a.id - b.id));

  // Paso 2: Agregar por Pedido único (para cero doble conteo de pedidos, unidades, complejidad y calidad)
  const ordersMap = new Map();
  for (const ev of filteredEvents) {
    if (!ev.orderNorm) continue;
    let ord = ordersMap.get(ev.orderNorm);
    if (!ord) {
      ord = {
        orderNorm: ev.orderNorm,
        pedido: ev.pedido,
        comercio: ev.comercio,
        sucursal: ev.sucursal,
        agenda: ev.agenda,
        courier: ev.courier,
        meta: ev.meta,
        events: [],
        pickersSet: new Set(),
        firstTs: ev.ts,
        firstYmd: ev.ymd,
        lastTs: ev.ts,
        completed: false,
        completedTs: null,
        completedYmd: null,
        completedHour: null,
        completedDow: null,
        completedByNorm: null,
        completedByName: null,
        completedEstado: null,
        completedSummary: '',
        hasAssisted: false,
        hasAnulacion: false,
        hasObs: false,
        hasDerivado: false,
        hasSolicitud: false,
        hasLote: false,
        hasMobile: false,
        hasRetirado: false,
        exceptionNotes: []
      };
      ordersMap.set(ev.orderNorm, ord);
    }
    ord.events.push(ev);
    if (!ev.isRetirado) ord.pickersSet.add(ev.pickerNorm);
    if (ev.ts < ord.firstTs) { ord.firstTs = ev.ts; ord.firstYmd = ev.ymd; }
    if (ev.ts > ord.lastTs) ord.lastTs = ev.ts;
    if (ev.isCompleted) {
      ord.completed = true;
      ord.completedTs = ev.ts;
      ord.completedYmd = ev.ymd;
      ord.completedHour = ev.hour;
      ord.completedDow = ev.dow;
      ord.completedByNorm = ev.pickerNorm;
      ord.completedByName = ev.pickerName;
      ord.completedEstado = ev.estado;
      ord.completedSummary = ev.items_summary || ord.completedSummary;
    }
    if (ev.isAssisted) { ord.hasAssisted = true; ord.exceptionNotes.push(`Asistido (${ev.pickerName}): ${ev.comentarios || '-'}`); }
    if (ev.isAnulacion) { ord.hasAnulacion = true; ord.exceptionNotes.push(`Anulación (${ev.pickerName}): ${ev.comentarios || '-'}`); }
    if (ev.isObs) { ord.hasObs = true; ord.exceptionNotes.push(`Obs (${ev.pickerName}): ${ev.comentarios || '-'}`); }
    if (ev.isDerivado) { ord.hasDerivado = true; ord.exceptionNotes.push(`Derivado (${ev.pickerName}): ${ev.comentarios || '-'}`); }
    if (ev.isSolicitud) ord.hasSolicitud = true;
    if (ev.isLote) ord.hasLote = true;
    if (ev.isMobile) ord.hasMobile = true;
    if (ev.isRetirado) ord.hasRetirado = true;
  }

  // Enriquecer cada pedido con unidades, líneas, tiempo de ciclo multi-ítem, lead time en cola y complejidad
  let completedOrdersCount = 0;
  let totalUnits = 0;
  let totalLines = 0;
  let firstPassCleanCount = 0;
  let assistedCount = 0;
  let anulacionCount = 0;
  let obsCount = 0;
  let derivadoCount = 0;
  let solicitudEspCount = 0;
  let modoLoteCount = 0;
  let mobileCount = 0;
  let multiPickerCount = 0;

  const multiItemCyclesSec = [];
  const queueLeadTimesMin = [];
  const complexityBuckets = {
    mono: { key: 'mono', label: 'Mono-unidad (1 unid)', orders: 0, units: 0, cycles: [] },
    multi_same: { key: 'multi_same', label: '1 SKU · Multi-unidad', orders: 0, units: 0, cycles: [] },
    multi_sku: { key: 'multi_sku', label: 'Multi-SKU (2–4 líneas)', orders: 0, units: 0, cycles: [] },
    complex: { key: 'complex', label: 'Complejo (5+ líneas)', orders: 0, units: 0, cycles: [] }
  };

  const commerceMap = new Map();
  const sucursalMap = new Map();
  const agendaMap = new Map();
  const courierMap = new Map();
  const dailyMap = new Map();
  const exceptionsList = [];

  // Heatmap 7 días x 24 horas
  const heatmap = Array.from({ length: 7 }, () =>
    Array.from({ length: 24 }, () => ({ orders: 0, scans: 0, pickers: new Set() }))
  );
  const hourlyOrders = Array(24).fill(0);
  const hourlyScans = Array(24).fill(0);
  const hourlyPickersByDay = Array.from({ length: 24 }, () => new Map()); // hr -> Map(ymd -> Set(picker))

  for (const ev of filteredEvents) {
    heatmap[ev.dow][ev.hour].scans += 1;
    heatmap[ev.dow][ev.hour].pickers.add(ev.pickerNorm);
    hourlyScans[ev.hour] += 1;
    if (!hourlyPickersByDay[ev.hour].has(ev.ymd)) hourlyPickersByDay[ev.hour].set(ev.ymd, new Set());
    hourlyPickersByDay[ev.hour].get(ev.ymd).add(ev.pickerNorm);

    if (!dailyMap.has(ev.ymd)) {
      dailyMap.set(ev.ymd, { ymd: ev.ymd, orders: 0, units: 0, scans: 0, activeSec: 0, idleSec: 0, pickers: new Set() });
    }
    const dRec = dailyMap.get(ev.ymd);
    dRec.scans += 1;
    dRec.pickers.add(ev.pickerNorm);
  }

  for (const ord of ordersMap.values()) {
    const parsed = pkParseItemsSummary(ord.completedSummary || ord.events[ord.events.length - 1]?.items_summary);
    const units = (ord.meta && ord.meta.total_units > 0) ? ord.meta.total_units : Math.max(1, parsed.units);
    const lines = (ord.meta && ord.meta.total_lines > 0) ? ord.meta.total_lines : Math.max(1, parsed.lines);
    ord.units = units;
    ord.lines = lines;
    ord.isMultiPicker = ord.pickersSet.size > 1;
    ord.hasFriction = ord.hasAssisted || ord.hasAnulacion || ord.hasObs || ord.hasDerivado;

    // Tiempo de ejecución en pedidos con >= 2 eventos de pickeo el mismo día (< 60 min)
    ord.cycleSec = null;
    if (ord.completed && ord.completedTs) {
      const pickEvs = ord.events.filter(e => !e.isRetirado && e.ts <= ord.completedTs);
      if (pickEvs.length >= 2) {
        const diffSec = (ord.completedTs - pickEvs[0].ts) / 1000;
        if (diffSec > 0 && diffSec <= 3600) {
          ord.cycleSec = diffSec;
          multiItemCyclesSec.push(diffSec);
        }
      }
    }

    // Tiempo en cola (Lead Time desde ingreso a Picker -> Completado)
    ord.leadTimeMin = null;
    if (ord.completed && ord.completedTs && ord.meta?.queued_at) {
      const qMs = new Date(ord.meta.queued_at).getTime();
      if (!isNaN(qMs) && ord.completedTs > qMs) {
        const diffMin = (ord.completedTs - qMs) / 60000;
        if (diffMin > 0 && diffMin < 30 * 24 * 60) {
          ord.leadTimeMin = diffMin;
          queueLeadTimesMin.push(diffMin);
        }
      }
    }

    if (ord.hasAssisted) assistedCount++;
    if (ord.hasAnulacion) anulacionCount++;
    if (ord.hasObs) obsCount++;
    if (ord.hasDerivado) derivadoCount++;
    if (ord.hasSolicitud) solicitudEspCount++;
    if (ord.hasLote) modoLoteCount++;
    if (ord.hasMobile) mobileCount++;
    if (ord.isMultiPicker) multiPickerCount++;

    if (collectDetails && (ord.hasFriction || ord.isMultiPicker)) {
      exceptionsList.push({
        pedido: ord.pedido,
        orderNorm: ord.orderNorm,
        comercio: ord.comercio,
        sucursal: ord.sucursal,
        ymd: ord.completedYmd || ord.firstYmd,
        hhmm: pkGetChileParts(ord.lastTs)?.hhmm || '',
        pickers: Array.from(ord.pickersSet).map(n => userDir.byNorm.get(n)?.displayName || n),
        hasAssisted: ord.hasAssisted,
        hasAnulacion: ord.hasAnulacion,
        hasObs: ord.hasObs,
        hasDerivado: ord.hasDerivado,
        isMultiPicker: ord.isMultiPicker,
        units: ord.units,
        notes: ord.exceptionNotes.slice(0, 3).join(' · ') || (ord.isMultiPicker ? 'Intervenido por múltiples pickers' : '')
      });
    }

    if (!ord.completed) continue;

    completedOrdersCount++;
    totalUnits += units;
    totalLines += lines;
    if (!ord.hasFriction) firstPassCleanCount++;

    // Complejidad
    const cBucket = (units === 1 && lines === 1)
      ? complexityBuckets.mono
      : (lines === 1 && units > 1)
        ? complexityBuckets.multi_same
        : (lines <= 4)
          ? complexityBuckets.multi_sku
          : complexityBuckets.complex;
    cBucket.orders += 1;
    cBucket.units += units;
    if (ord.cycleSec !== null) cBucket.cycles.push(ord.cycleSec);

    // Diaria + Horaria + Heatmap
    if (ord.completedYmd && dailyMap.has(ord.completedYmd)) {
      const dRec = dailyMap.get(ord.completedYmd);
      dRec.orders += 1;
      dRec.units += units;
    }
    if (ord.completedDow !== null && ord.completedHour !== null) {
      heatmap[ord.completedDow][ord.completedHour].orders += 1;
      hourlyOrders[ord.completedHour] += 1;
    }

    // Por Comercio
    if (!commerceMap.has(ord.comercio)) {
      commerceMap.set(ord.comercio, {
        comercio: ord.comercio,
        orders: 0,
        units: 0,
        lines: 0,
        leadTimes: [],
        cycles: [],
        issues: 0,
        priorityCount: 0,
        sucursalCounts: {}
      });
    }
    const cm = commerceMap.get(ord.comercio);
    cm.orders += 1;
    cm.units += units;
    cm.lines += lines;
    if (ord.leadTimeMin !== null) cm.leadTimes.push(ord.leadTimeMin);
    if (ord.cycleSec !== null) cm.cycles.push(ord.cycleSec);
    if (ord.hasFriction) cm.issues += 1;
    if (ord.meta?.is_priority) cm.priorityCount += 1;
    cm.sucursalCounts[ord.sucursal] = (cm.sucursalCounts[ord.sucursal] || 0) + 1;

    // Por Sucursal
    if (!sucursalMap.has(ord.sucursal)) {
      sucursalMap.set(ord.sucursal, {
        sucursal: ord.sucursal,
        orders: 0,
        units: 0,
        lines: 0,
        leadTimes: [],
        issues: 0,
        pickers: new Set()
      });
    }
    const sm = sucursalMap.get(ord.sucursal);
    sm.orders += 1;
    sm.units += units;
    sm.lines += lines;
    if (ord.leadTimeMin !== null) sm.leadTimes.push(ord.leadTimeMin);
    if (ord.hasFriction) sm.issues += 1;
    if (ord.completedByNorm) sm.pickers.add(ord.completedByNorm);

    // Por Agenda & Courier
    agendaMap.set(ord.agenda, (agendaMap.get(ord.agenda) || 0) + 1);
    courierMap.set(ord.courier, (courierMap.get(ord.courier) || 0) + 1);
  }

  // Paso 3: Jornadas, Horarios de Actividad y Tiempos Muertos por Operario y por Día
  // Agrupar eventos por (pickerNorm -> ymd -> events[])
  const eventsByOpDay = new Map();
  for (const ev of filteredEvents) {
    if (!eventsByOpDay.has(ev.pickerNorm)) eventsByOpDay.set(ev.pickerNorm, new Map());
    const byDay = eventsByOpDay.get(ev.pickerNorm);
    if (!byDay.has(ev.ymd)) byDay.set(ev.ymd, []);
    byDay.get(ev.ymd).push(ev);
  }

  // Contar retiros entregados y reposiciones por operario
  const pickupsByOp = new Map();
  for (const pk of (pickups || [])) {
    if (String(pk.estado_pedido || '').toUpperCase() !== 'ENTREGADO') continue;
    const opInfo = pkResolveOperatorInfo(pk.picker_entrega, userDir);
    if (!opInfo) continue;
    pickupsByOp.set(opInfo.norm, (pickupsByOp.get(opInfo.norm) || 0) + 1);
  }
  const stockReqByOp = new Map();
  for (const sr of (stockRequests || [])) {
    if (!['COMPLETADO', 'PARCIAL'].includes(String(sr.estado || '').toUpperCase())) continue;
    const opInfo = pkResolveOperatorInfo(sr.preparador, userDir);
    if (!opInfo) continue;
    stockReqByOp.set(opInfo.norm, (stockReqByOp.get(opInfo.norm) || 0) + 1);
  }

  // Mapa de pedidos completados por operario (desde ordersMap para evitar duplicados)
  const completedOrdersByOp = new Map();
  const completedOrdersByOpDay = new Map();
  for (const ord of ordersMap.values()) {
    if (!ord.completed || !ord.completedByNorm) continue;
    const opKey = ord.completedByNorm;
    if (!completedOrdersByOp.has(opKey)) completedOrdersByOp.set(opKey, []);
    completedOrdersByOp.get(opKey).push(ord);

    const dayKey = `${opKey}__${ord.completedYmd}`;
    if (!completedOrdersByOpDay.has(dayKey)) completedOrdersByOpDay.set(dayKey, []);
    completedOrdersByOpDay.get(dayKey).push(ord);
  }

  let teamActiveSec = 0;
  let teamIdleSec = 0;
  let teamWindowSec = 0;
  const teamActiveGapsSec = [];
  const allIdleGaps = [];
  const dailyGanttMap = new Map(); // ymd -> [ { pickerNorm, pickerName, ... } ]
  const operatorsList = [];

  for (const [opNorm, byDayMap] of eventsByOpDay.entries()) {
    const firstDayEv = byDayMap.values().next().value[0];
    const opName = firstDayEv.pickerName;
    const opRole = firstDayEv.pickerRole;

    let totalScans = 0;
    let totalWindowSec = 0;
    let totalActiveSec = 0;
    let totalIdleSec = 0;
    let idleGapsCount = 0;
    let longIdleCount = 0;
    let lunchIdleCount = 0;
    let solicitudVerifiedCount = 0;
    let retiradoEventsCount = 0;
    const sucursalCount = {};
    const activeGapsSec = [];
    const startMins = [];
    const endMins = [];
    const dailyBreakdown = [];
    const opIdleGaps = [];

    const sortedDays = Array.from(byDayMap.keys()).sort();
    for (const ymd of sortedDays) {
      const evs = byDayMap.get(ymd);
      evs.sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
      totalScans += evs.length;

      for (const e of evs) {
        sucursalCount[e.sucursal] = (sucursalCount[e.sucursal] || 0) + 1;
        if (e.isSolicitudVerified) solicitudVerifiedCount++;
        if (e.isRetirado) retiradoEventsCount++;
      }

      const firstEv = evs[0];
      const lastEv = evs[evs.length - 1];
      startMins.push(firstEv.minuteOfDay);
      endMins.push(lastEv.minuteOfDay);

      const rawSpanSec = Math.max(45, (lastEv.ts - firstEv.ts) / 1000);
      let dayActiveSec = 0;
      let dayIdleSec = 0;
      let dayGapsCount = 0;

      const blocks = [];
      const dayGaps = [];
      let curBlock = {
        startTs: firstEv.ts,
        endTs: firstEv.ts,
        startMin: firstEv.minuteOfDay,
        endMin: firstEv.minuteOfDay,
        scans: 1,
        completedSet: new Set(firstEv.isCompleted ? [firstEv.orderNorm] : [])
      };

      for (let i = 1; i < evs.length; i++) {
        const prev = evs[i - 1];
        const curr = evs[i];
        const gapSec = Math.max(0, (curr.ts - prev.ts) / 1000);

        if (gapSec >= idleThresholdSec) {
          // Cerrar bloque activo anterior (con crédito mínimo de 25s si fue 1 evento aislado)
          const blockDur = Math.max(25, (curBlock.endTs - curBlock.startTs) / 1000 + 15);
          curBlock.durationSec = blockDur;
          curBlock.completedOrders = curBlock.completedSet.size;
          blocks.push(curBlock);
          dayActiveSec += blockDur;

          // Registrar brecha (si > 4h se muestra en Gantt como separación de turno, sin inflar tiempo muerto intra-jornada)
          const cat = pkClassifyIdleGap(gapSec, prev.minuteOfDay, curr.minuteOfDay);
          if (!cat.isShiftSplit) {
            dayIdleSec += gapSec;
            dayGapsCount++;
            if (cat.key === 'long') longIdleCount++;
            if (cat.key === 'lunch') lunchIdleCount++;
          }

          const gapObj = {
            ymd,
            pickerNorm: opNorm,
            pickerName: opName,
            pickerRole: opRole,
            sucursal: prev.sucursal,
            startTs: prev.ts,
            endTs: curr.ts,
            startMin: prev.minuteOfDay,
            endMin: curr.minuteOfDay,
            startHhmm: prev.hhmm,
            endHhmm: curr.hhmm,
            durationSec: gapSec,
            durationMin: gapSec / 60,
            category: cat,
            prevOrder: prev.pedido,
            nextOrder: curr.pedido
          };
          dayGaps.push(gapObj);
          if (!cat.isShiftSplit) {
            opIdleGaps.push(gapObj);
            allIdleGaps.push(gapObj);
          }

          // Iniciar nuevo bloque activo
          curBlock = {
            startTs: curr.ts,
            endTs: curr.ts,
            startMin: curr.minuteOfDay,
            endMin: curr.minuteOfDay,
            scans: 1,
            completedSet: new Set(curr.isCompleted ? [curr.orderNorm] : [])
          };
        } else {
          if (gapSec > 0) {
            activeGapsSec.push(gapSec);
            teamActiveGapsSec.push(gapSec);
          }
          curBlock.endTs = curr.ts;
          curBlock.endMin = curr.minuteOfDay;
          curBlock.scans += 1;
          if (curr.isCompleted) curBlock.completedSet.add(curr.orderNorm);
        }
      }

      // Cerrar último bloque activo del día
      const lastBlockDur = Math.max(25, (curBlock.endTs - curBlock.startTs) / 1000 + 15);
      curBlock.durationSec = lastBlockDur;
      curBlock.completedOrders = curBlock.completedSet.size;
      blocks.push(curBlock);
      dayActiveSec += lastBlockDur;

      // Ventana operativa efectiva = tiempo activo + tiempos muertos intra-turno (excluye sueño/cambio de turno >4h)
      const dayWindowSec = Math.max(45, dayActiveSec + dayIdleSec);
      const dayEffPct = dayWindowSec > 0 ? Math.min(100, (dayActiveSec / dayWindowSec) * 100) : 100;

      const dayCompletedOrds = completedOrdersByOpDay.get(`${opNorm}__${ymd}`) || [];
      const dayUnits = dayCompletedOrds.reduce((acc, o) => acc + o.units, 0);
      const dayOrdersPerHr = dayActiveSec >= 300 ? (dayCompletedOrds.length / (dayActiveSec / 3600)) : null;

      totalWindowSec += dayWindowSec;
      totalActiveSec += dayActiveSec;
      totalIdleSec += dayIdleSec;
      idleGapsCount += dayGapsCount;

      // Acumular tiempos diarios del equipo
      if (dailyMap.has(ymd)) {
        const dRec = dailyMap.get(ymd);
        dRec.activeSec += dayActiveSec;
        dRec.idleSec += dayIdleSec;
      }

      const dayRow = {
        ymd,
        pickerNorm: opNorm,
        pickerName: opName,
        pickerRole: opRole,
        sucursal: firstEv.sucursal,
        firstHhmm: firstEv.hhmm,
        lastHhmm: lastEv.hhmm,
        startMin: firstEv.minuteOfDay,
        endMin: lastEv.minuteOfDay,
        windowSec: dayWindowSec,
        activeSec: dayActiveSec,
        idleSec: dayIdleSec,
        efficiencyPct: dayEffPct,
        scans: evs.length,
        completedOrders: dayCompletedOrds.length,
        units: dayUnits,
        ordersPerActiveHour: dayOrdersPerHr,
        idleGapsCount: dayGapsCount,
        blocks,
        idleGaps: dayGaps
      };
      dailyBreakdown.push(dayRow);

      if (collectDetails) {
        if (!dailyGanttMap.has(ymd)) dailyGanttMap.set(ymd, []);
        dailyGanttMap.get(ymd).push(dayRow);
      }
    }

    teamActiveSec += totalActiveSec;
    teamIdleSec += totalIdleSec;
    teamWindowSec += totalWindowSec;

    const opCompleted = completedOrdersByOp.get(opNorm) || [];
    const opUnits = opCompleted.reduce((acc, o) => acc + o.units, 0);
    const opLines = opCompleted.reduce((acc, o) => acc + o.lines, 0);
    const opCycles = opCompleted.map(o => o.cycleSec).filter(v => v !== null);
    const opClean = opCompleted.filter(o => !o.hasFriction).length;
    const opAssisted = opCompleted.filter(o => o.hasAssisted).length;
    const opObs = opCompleted.filter(o => o.hasObs).length;
    const opAnul = opCompleted.filter(o => o.hasAnulacion).length;

    // Top comercios y agendas del operario
    const opComMap = {};
    const opAgMap = {};
    for (const o of opCompleted) {
      opComMap[o.comercio] = (opComMap[o.comercio] || 0) + 1;
      opAgMap[o.agenda] = (opAgMap[o.agenda] || 0) + 1;
    }

    const mainSucursal = Object.entries(sucursalCount).sort((a, b) => b[1] - a[1])[0]?.[0] || '—';
    const avgStartMin = startMins.length > 0 ? startMins.reduce((a, b) => a + b, 0) / startMins.length : null;
    const avgEndMin = endMins.length > 0 ? endMins.reduce((a, b) => a + b, 0) / endMins.length : null;
    const effPct = totalWindowSec > 0 ? Math.min(100, (totalActiveSec / totalWindowSec) * 100) : 100;
    const activeHrs = totalActiveSec / 3600;
    const ordersPerHr = totalActiveSec >= 300 ? (opCompleted.length / activeHrs) : (activeHrs > 0 ? opCompleted.length / activeHrs : 0);
    const unitsPerHr = totalActiveSec >= 300 ? (opUnits / activeHrs) : (activeHrs > 0 ? opUnits / activeHrs : 0);

    operatorsList.push({
      norm: opNorm,
      displayName: opName,
      role: opRole,
      mainSucursal,
      daysActive: sortedDays.length,
      completedOrders: opCompleted.length,
      sharePct: completedOrdersCount > 0 ? (opCompleted.length / completedOrdersCount) * 100 : 0,
      units: opUnits,
      lines: opLines,
      avgUnitsPerOrder: opCompleted.length > 0 ? opUnits / opCompleted.length : 0,
      scans: totalScans,
      avgStartMin,
      avgEndMin,
      totalWindowSec,
      totalActiveSec,
      totalIdleSec,
      efficiencyPct: effPct,
      idleGapsCount,
      longIdleCount,
      lunchIdleCount,
      ordersPerActiveHour: ordersPerHr,
      unitsPerActiveHour: unitsPerHr,
      lowSampleRate: totalActiveSec < 900, // Menos de 15 min activos
      medianActiveGapSec: pkMedian(activeGapsSec),
      medianMultiItemCycleSec: pkMedian(opCycles),
      firstPassPct: opCompleted.length > 0 ? (opClean / opCompleted.length) * 100 : 100,
      assistedCount: opAssisted,
      obsCount: opObs,
      anulacionCount: opAnul,
      solicitudVerifiedCount,
      pickupsDelivered: Math.max(pickupsByOp.get(opNorm) || 0, retiradoEventsCount),
      stockRequestsDone: stockReqByOp.get(opNorm) || 0,
      topCommerces: Object.entries(opComMap).sort((a, b) => b[1] - a[1]).slice(0, 6),
      topAgendas: Object.entries(opAgMap).sort((a, b) => b[1] - a[1]).slice(0, 6),
      dailyBreakdown: dailyBreakdown.sort((a, b) => b.ymd.localeCompare(a.ymd)),
      idleGaps: opIdleGaps.sort((a, b) => b.durationSec - a.durationSec)
    });
  }

  // Ordenar filas de Gantt por pedidos completados desc
  for (const [, rows] of dailyGanttMap.entries()) {
    rows.sort((a, b) => b.completedOrders - a.completedOrders || b.scans - a.scans);
  }
  allIdleGaps.sort((a, b) => b.durationSec - a.durationSec);

  // Serie diaria completa ordenada cronológicamente (incluye días calendario con 0 actividad para detectar brechas)
  const allRangeDays = (options.rangeFromYmd && options.rangeToYmd)
    ? pkEnumerateYmdRange(options.rangeFromYmd, options.rangeToYmd)
    : Array.from(dailyMap.keys()).sort();

  const dailySeries = allRangeDays.map(ymd => {
    const d = dailyMap.get(ymd);
    if (!d) {
      return {
        ymd,
        orders: 0,
        units: 0,
        scans: 0,
        activeSec: 0,
        idleSec: 0,
        pickers: new Set(),
        pickersCount: 0,
        activeHours: 0,
        idleHours: 0,
        ordersPerHr: 0
      };
    }
    return {
      ...d,
      pickersCount: d.pickers.size,
      activeHours: d.activeSec / 3600,
      idleHours: d.idleSec / 3600,
      ordersPerHr: d.activeSec >= 300 ? d.orders / (d.activeSec / 3600) : 0
    };
  });

  const activeDaysCount = dailySeries.filter(d => d.orders > 0 || d.scans > 0).length;

  // Curva horaria (0..23)
  const hourlyCurve = Array.from({ length: 24 }, (_, hr) => {
    const dayMap = hourlyPickersByDay[hr];
    let avgPickers = 0;
    if (dayMap.size > 0) {
      let sum = 0;
      dayMap.forEach(s => { sum += s.size; });
      avgPickers = sum / dayMap.size;
    }
    return {
      hour: hr,
      label: `${String(hr).padStart(2, '0')}:00`,
      orders: hourlyOrders[hr],
      scans: hourlyScans[hr],
      avgPickers
    };
  });

  // Comercios
  const commercesList = Array.from(commerceMap.values()).map(cm => ({
    comercio: cm.comercio,
    orders: cm.orders,
    sharePct: completedOrdersCount > 0 ? (cm.orders / completedOrdersCount) * 100 : 0,
    units: cm.units,
    lines: cm.lines,
    avgUnits: cm.orders > 0 ? cm.units / cm.orders : 0,
    avgLines: cm.orders > 0 ? cm.lines / cm.orders : 0,
    medianLeadMin: pkMedian(cm.leadTimes),
    medianCycleSec: pkMedian(cm.cycles),
    issues: cm.issues,
    issueRatePct: cm.orders > 0 ? (cm.issues / cm.orders) * 100 : 0,
    priorityCount: cm.priorityCount,
    mainSucursal: Object.entries(cm.sucursalCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || '—'
  }));

  // Sucursales
  const sucursalesList = Array.from(sucursalMap.values()).map(sm => ({
    sucursal: sm.sucursal,
    orders: sm.orders,
    sharePct: completedOrdersCount > 0 ? (sm.orders / completedOrdersCount) * 100 : 0,
    units: sm.units,
    avgUnits: sm.orders > 0 ? sm.units / sm.orders : 0,
    medianLeadMin: pkMedian(sm.leadTimes),
    issues: sm.issues,
    issueRatePct: sm.orders > 0 ? (sm.issues / sm.orders) * 100 : 0,
    pickersCount: sm.pickers.size
  })).sort((a, b) => b.orders - a.orders);

  const agendasList = Array.from(agendaMap.entries())
    .map(([agenda, orders]) => ({ agenda, orders, sharePct: completedOrdersCount > 0 ? (orders / completedOrdersCount) * 100 : 0 }))
    .sort((a, b) => b.orders - a.orders);

  const couriersList = Array.from(courierMap.entries())
    .map(([courier, orders]) => ({ courier, orders, sharePct: completedOrdersCount > 0 ? (orders / completedOrdersCount) * 100 : 0 }))
    .sort((a, b) => b.orders - a.orders);

  const complexityList = Object.values(complexityBuckets).map(b => ({
    key: b.key,
    label: b.label,
    orders: b.orders,
    sharePct: completedOrdersCount > 0 ? (b.orders / completedOrdersCount) * 100 : 0,
    units: b.units,
    avgUnits: b.orders > 0 ? b.units / b.orders : 0,
    medianCycleSec: pkMedian(b.cycles)
  }));

  const teamActiveHours = teamActiveSec / 3600;
  const teamIdleHours = teamIdleSec / 3600;
  const teamEffPct = teamWindowSec > 0 ? Math.min(100, (teamActiveSec / teamWindowSec) * 100) : 100;
  const teamOrdersPerActiveHr = teamActiveHours > 0 ? completedOrdersCount / teamActiveHours : 0;
  const teamUnitsPerActiveHr = teamActiveHours > 0 ? totalUnits / teamActiveHours : 0;

  const kpis = {
    completedOrders: completedOrdersCount,
    ordersPerActiveDay: activeDaysCount > 0 ? completedOrdersCount / activeDaysCount : 0,
    activeDaysCount,
    totalUnits,
    totalLines,
    avgUnitsPerOrder: completedOrdersCount > 0 ? totalUnits / completedOrdersCount : 0,
    avgLinesPerOrder: completedOrdersCount > 0 ? totalLines / completedOrdersCount : 0,
    totalScans: filteredEvents.length,
    activeOperatorsCount: operatorsList.length,
    teamActiveSec,
    teamIdleSec,
    teamWindowSec,
    teamActiveHours,
    teamIdleHours,
    teamEfficiencyPct: teamEffPct,
    ordersPerActiveHour: teamOrdersPerActiveHr,
    unitsPerActiveHour: teamUnitsPerActiveHr,
    medianActiveGapSec: pkMedian(teamActiveGapsSec),
    medianMultiItemCycleSec: pkMedian(multiItemCyclesSec),
    medianQueueLeadTimeMin: pkMedian(queueLeadTimesMin),
    firstPassYieldPct: completedOrdersCount > 0 ? (firstPassCleanCount / completedOrdersCount) * 100 : 100,
    assistedCount,
    anulacionCount,
    obsCount,
    derivadoCount,
    solicitudEspCount,
    modoLoteCount,
    mobileCount,
    multiPickerCount,
    idleGapsTotalCount: allIdleGaps.length,
    longIdleTotalCount: allIdleGaps.filter(g => g.category.key === 'long').length,
    pickupsTotal: (pickups || []).length,
    pickupsDelivered: (pickups || []).filter(p => String(p.estado_pedido || '').toUpperCase() === 'ENTREGADO').length,
    pickupsPending: (pickups || []).filter(p => String(p.estado_pedido || '').toUpperCase() === 'LISTO PARA RETIRO').length,
    stockRequestsTotal: (stockRequests || []).length,
    stockRequestsCompleted: (stockRequests || []).filter(s => String(s.estado || '').toUpperCase() === 'COMPLETADO').length
  };

  return {
    kpis,
    filteredEvents,
    ordersMap,
    operatorsList,
    dailySeries,
    dailyGanttMap,
    allIdleGaps,
    heatmap,
    hourlyCurve,
    complexityList,
    commercesList,
    sucursalesList,
    agendasList,
    couriersList,
    exceptionsList: exceptionsList.sort((a, b) => b.ymd.localeCompare(a.ymd)),
    availableFilters: {
      sucursales: Array.from(availableSucursales).sort(),
      operators: Array.from(availableOperators.values()).sort((a, b) => a.displayName.localeCompare(b.displayName)),
      comercios: Array.from(availableComercios).sort(),
      agendas: Array.from(availableAgendas).sort()
    }
  };
}

function pkComputeLiveQueue(rawActiveOrders) {
  const nowMs = Date.now();
  const grouped = new Map();

  for (const row of (rawActiveOrders || [])) {
    if (!row || !row.order_number) continue;
    const key = pkNormOrder(row.order_number);
    let item = grouped.get(key);
    if (!item) {
      item = {
        orderNorm: key,
        order_number: row.order_number,
        comercio: (row.comercio || '').trim() || 'Sin comercio',
        sucursal: (row.sucursal || '').trim() || 'Sin sucursal',
        agenda: (row.agenda || '').trim() || '-',
        sheet_status: (row.sheet_status || '').trim() || 'Pendiente',
        operator: (row.operator || '').trim() || '',
        observation: (row.observation || '').trim() || '',
        client_name: (row.client_name || '').trim() || '',
        platform: (row.platform || '').trim() || '',
        created_at: row.created_at,
        createdMs: row.created_at ? new Date(row.created_at).getTime() : nowMs,
        units: 0,
        lines: 0,
        is_priority: false,
        priority_reason: '',
        has_picking_requests: false,
        picking_requests_confirmed: true
      };
      grouped.set(key, item);
    }
    item.units += Math.max(0, Number(row.quantity) || 1);
    item.lines += 1;
    if (row.created_at) {
      const ms = new Date(row.created_at).getTime();
      if (!isNaN(ms) && ms < item.createdMs) {
        item.createdMs = ms;
        item.created_at = row.created_at;
      }
    }
    if (row.is_priority) {
      item.is_priority = true;
      if (row.priority_reason) item.priority_reason = row.priority_reason;
    }
    if (row.has_picking_requests) {
      item.has_picking_requests = true;
      if (!row.picking_requests_confirmed) item.picking_requests_confirmed = false;
    }
    if (row.observation && !item.observation) item.observation = row.observation.trim();
  }

  const allOrders = [];
  const branchesMap = new Map();
  const aging = { lt2h: 0, h2to6: 0, h6to24: 0, gt24h: 0 };
  let totalPhysicalPending = 0;
  let totalPartialStuck = 0;
  let totalObsPending = 0;
  let totalPriorityPending = 0;
  let totalCompletedUnarchived = 0;
  let totalVirtualHub = 0;

  for (const ord of grouped.values()) {
    ord.ageHours = Math.max(0, (nowMs - ord.createdMs) / 3600000);
    const stUp = ord.sheet_status.toUpperCase();
    const isCompleted = stUp === 'COMPLETADO' || stUp === 'COMPLETADO-ASISTIDO' || stUp === 'LISTO PARA RETIRO';
    const isVirtual = pkNormKey(ord.sucursal).includes('VIRTUAL');
    ord.isCompleted = isCompleted;
    ord.isVirtual = isVirtual;
    ord.isPartial = stUp === 'PARCIAL';
    ord.isObs = stUp.includes('OBS');

    if (!branchesMap.has(ord.sucursal)) {
      branchesMap.set(ord.sucursal, {
        sucursal: ord.sucursal,
        isVirtual,
        pending: 0,
        partial: 0,
        obs: 0,
        completed: 0,
        priority: 0,
        unitsPending: 0,
        gt24h: 0
      });
    }
    const br = branchesMap.get(ord.sucursal);
    if (isCompleted) {
      br.completed++;
      totalCompletedUnarchived++;
    } else {
      br.pending++;
      br.unitsPending += ord.units;
      if (ord.isPartial) br.partial++;
      if (ord.isObs) br.obs++;
      if (ord.is_priority) br.priority++;
      if (ord.ageHours >= 24) br.gt24h++;

      if (isVirtual) {
        totalVirtualHub++;
      } else {
        totalPhysicalPending++;
        if (ord.isPartial) totalPartialStuck++;
        if (ord.isObs) totalObsPending++;
        if (ord.is_priority) totalPriorityPending++;
        if (ord.ageHours < 2) aging.lt2h++;
        else if (ord.ageHours < 6) aging.h2to6++;
        else if (ord.ageHours < 24) aging.h6to24++;
        else aging.gt24h++;
      }
    }

    // Score de criticidad para ordenar la tabla en vivo
    ord.urgencyScore = (ord.is_priority ? 10000 : 0)
      + (ord.isObs ? 5000 : 0)
      + (ord.isPartial ? 3000 : 0)
      + (ord.has_picking_requests && !ord.picking_requests_confirmed ? 1500 : 0)
      + (isVirtual ? -2000 : 0)
      + (isCompleted ? -9000 : 0)
      + Math.min(999, ord.ageHours * 5);

    allOrders.push(ord);
  }

  allOrders.sort((a, b) => b.urgencyScore - a.urgencyScore);

  const branches = Array.from(branchesMap.values()).sort((a, b) => {
    if (a.isVirtual !== b.isVirtual) return a.isVirtual ? 1 : -1;
    return b.pending - a.pending;
  });

  return {
    allOrders,
    branches,
    aging,
    totalPhysicalPending,
    totalPartialStuck,
    totalObsPending,
    totalPriorityPending,
    totalCompletedUnarchived,
    totalVirtualHub
  };
}

function pkGenerateInsights(curr, liveQueue) {
  const insights = [];
  const { kpis, hourlyCurve, operatorsList, commercesList, allIdleGaps } = curr;

  // 1. Franja horaria pico
  const peakHr = [...hourlyCurve].sort((a, b) => b.orders - a.orders)[0];
  if (peakHr && peakHr.orders > 0 && kpis.completedOrders > 0) {
    const peakPct = (peakHr.orders / kpis.completedOrders) * 100;
    const nextHr = `${String((peakHr.hour + 1) % 24).padStart(2, '0')}:00`;
    insights.push({
      color: '#2563eb',
      icon: 'ri-time-line',
      html: `<strong>Hora pico de operación:</strong> Entre las <strong>${peakHr.label} y ${nextHr}</strong> se concentra el <strong>${pkFmtDec(peakPct, 1)}%</strong> de los pedidos completados (${pkFmtInt(peakHr.orders)} ped., promedio ${pkFmtDec(peakHr.avgPickers, 1)} pickers activos).`
    });
  }

  // 2. Mejor ritmo efectivo (con muestra >= 20 min activos)
  const qualifiedOps = operatorsList.filter(o => o.totalActiveSec >= 1200 && o.completedOrders >= 5);
  const fastestOp = [...qualifiedOps].sort((a, b) => b.ordersPerActiveHour - a.ordersPerActiveHour)[0];
  if (fastestOp) {
    insights.push({
      color: '#10b981',
      icon: 'ri-flashlight-line',
      html: `<strong>Mayor velocidad efectiva:</strong> <strong>${pkEscape(fastestOp.displayName)}</strong> lidera con <strong>${pkFmtDec(fastestOp.ordersPerActiveHour, 1)} ped/h activa</strong> (${pkFmtDec(fastestOp.unitsPerActiveHour, 1)} unid/h) y ${pkFmtDec(fastestOp.efficiencyPct, 0)}% de aprovechamiento de jornada.`
    });
  }

  // 3. Alerta de tiempos muertos
  const longGaps = allIdleGaps.filter(g => g.category.key === 'long');
  if (kpis.teamIdleHours > 0) {
    const worstEffOp = [...qualifiedOps].sort((a, b) => a.efficiencyPct - b.efficiencyPct)[0];
    const extra = worstEffOp && worstEffOp.efficiencyPct < 75
      ? ` Mayor brecha en <strong>${pkEscape(worstEffOp.displayName)}</strong> (${pkFmtDec(worstEffOp.efficiencyPct, 0)}% activo).`
      : '';
    insights.push({
      color: longGaps.length > 0 ? '#f59e0b' : '#6366f1',
      icon: 'ri-pause-circle-line',
      html: `<strong>Tiempos muertos (&ge;${pkState.idleThresholdMin} min):</strong> Se detectaron <strong>${pkFmtInt(kpis.idleGapsTotalCount)} pausas</strong> (${pkFmtHours(kpis.teamIdleSec)} totales; ${pkFmtInt(longGaps.length)} prolongadas &ge;45m).${extra}`
    });
  }

  // 4. Comercio más complejo / intensivo en unidades
  const heavyCommerce = [...commercesList].filter(c => c.orders >= 5 && c.comercio !== 'Sin comercio')
    .sort((a, b) => b.avgUnits - a.avgUnits)[0];
  if (heavyCommerce) {
    insights.push({
      color: '#7c3aed',
      icon: 'ri-stack-line',
      html: `<strong>Comercio más complejo de preparar:</strong> <strong>${pkEscape(heavyCommerce.comercio)}</strong> promedia <strong>${pkFmtDec(heavyCommerce.avgUnits, 1)} unid/pedido</strong> (${pkFmtDec(heavyCommerce.avgLines, 1)} SKUs/ped en ${pkFmtInt(heavyCommerce.orders)} pedidos).`
    });
  }

  // 5. Alerta de cola en vivo
  if (liveQueue && (liveQueue.totalPriorityPending > 0 || liveQueue.totalObsPending > 0 || liveQueue.aging.gt24h > 0)) {
    const parts = [];
    if (liveQueue.totalPriorityPending > 0) parts.push(`<strong>${liveQueue.totalPriorityPending} prioritarios</strong>`);
    if (liveQueue.totalObsPending > 0) parts.push(`<strong>${liveQueue.totalObsPending} con observación</strong>`);
    if (liveQueue.totalPartialStuck > 0) parts.push(`<strong>${liveQueue.totalPartialStuck} parciales abiertos</strong>`);
    if (liveQueue.aging.gt24h > 0) parts.push(`<strong>${liveQueue.aging.gt24h} con &gt;24h en cola</strong>`);
    insights.push({
      color: '#ef4444',
      icon: 'ri-alarm-warning-line',
      html: `<strong>Atención en Cola Activa hoy:</strong> ${parts.join(' · ')} en bodegas físicas (${pkFmtInt(liveQueue.totalPhysicalPending)} pendientes totales).`
    });
  }

  return insights.slice(0, 4);
}

function pkRecomputeAnalytics() {
  const userDir = pkBuildUserDirectory(pkState.rawUsers);
  const curr = pkComputePeriodMetrics(pkState.rawLogsCurrent, userDir, pkState.rawOrdersMetaMap, {
    sucursalFilter: pkState.sucursal,
    operatorFilter: pkState.operator,
    comercioFilter: pkState.comercio,
    agendaFilter: pkState.agenda,
    includeAdmins: pkState.includeAdmins,
    idleThresholdMin: pkState.idleThresholdMin,
    pickups: pkState.rawPickups,
    stockRequests: pkState.rawStockRequests,
    rangeFromYmd: pkState.dateFrom,
    rangeToYmd: pkState.dateTo,
    collectDetails: true
  });

  let prevKpis = null;
  if (pkState.hasComparison && pkState.rawLogsPrev.length > 0) {
    const prev = pkComputePeriodMetrics(pkState.rawLogsPrev, userDir, pkState.rawOrdersMetaMap, {
      sucursalFilter: pkState.sucursal,
      operatorFilter: pkState.operator,
      comercioFilter: pkState.comercio,
      agendaFilter: pkState.agenda,
      includeAdmins: pkState.includeAdmins,
      idleThresholdMin: pkState.idleThresholdMin,
      collectDetails: false
    });
    prevKpis = prev.kpis;
  }

  const liveQueue = pkComputeLiveQueue(pkState.rawActiveOrders);
  const insights = pkGenerateInsights(curr, liveQueue);

  // Seleccionar día por defecto para Gantt: último día con operación multi-usuario (si existe), o el más reciente
  const availableDays = Array.from(curr.dailyGanttMap.keys()).sort();
  if (!pkState.selectedGanttDay || !curr.dailyGanttMap.has(pkState.selectedGanttDay)) {
    let bestDay = availableDays.length > 0 ? availableDays[availableDays.length - 1] : '';
    if (availableDays.length > 1 && pkState.preset !== 'today' && pkState.preset !== 'yesterday') {
      for (let i = availableDays.length - 1; i >= 0; i--) {
        const rows = curr.dailyGanttMap.get(availableDays[i]) || [];
        if (rows.length >= 2) {
          bestDay = availableDays[i];
          break;
        }
      }
    }
    pkState.selectedGanttDay = bestDay;
  }

  // Sincronizar mes por defecto del calendario al mes final del rango cargado
  const defaultMonth = (pkState.dateTo || pkChileYmdNow(0)).slice(0, 7);
  if (!pkState.calendarMonth) {
    pkState.calendarMonth = defaultMonth;
  }

  pkState.analytics = {
    ...curr,
    prevKpis,
    liveQueue,
    insights,
    availableDays,
    userDir
  };
}

// ============================================================================
// UTILIDADES DE GRÁFICOS CHART.JS (LIGHT/DARK THEME-AWARE)
// ============================================================================

function pkDestroyAllCharts() {
  for (const key of Object.keys(pkCharts)) {
    if (pkCharts[key] && typeof pkCharts[key].destroy === 'function') {
      pkCharts[key].destroy();
    }
    delete pkCharts[key];
  }
}

function pkChartColors() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  return {
    text: isDark ? '#94a3b8' : '#475569',
    title: isDark ? '#f8fafc' : '#0f172a',
    grid: isDark ? 'rgba(148, 163, 184, 0.12)' : 'rgba(15, 23, 42, 0.08)',
    tooltipBg: isDark ? '#0f172a' : '#1e293b'
  };
}

function pkRenderChart(canvasId, config) {
  if (typeof Chart === 'undefined') return;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  if (pkCharts[canvasId]) {
    pkCharts[canvasId].destroy();
  }
  pkCharts[canvasId] = new Chart(canvas.getContext('2d'), config);
}

// ============================================================================
// TOOLTIP FLOTANTE PARA GANTT
// ============================================================================

function pkEnsureTooltip() {
  let el = document.getElementById('pk-floating-tooltip');
  if (!el) {
    el = document.createElement('div');
    el.id = 'pk-floating-tooltip';
    el.className = 'pk-tooltip';
    document.body.appendChild(el);
  }
  return el;
}

function pkRegisterTip(html) {
  const idx = pkGanttTooltips.length;
  pkGanttTooltips.push(html);
  return idx;
}

window.pkShowGanttTip = function(evt, idx) {
  const htmlContent = pkGanttTooltips[idx];
  if (!htmlContent) return;
  window.pkShowTooltip(evt, htmlContent);
};

window.pkShowTooltip = function(evt, htmlContent) {
  const tip = pkEnsureTooltip();
  tip.innerHTML = htmlContent;
  tip.style.display = 'block';
  const pad = 14;
  const rect = tip.getBoundingClientRect();
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  if (x + rect.width > window.innerWidth - 10) x = evt.clientX - rect.width - pad;
  if (y + rect.height > window.innerHeight - 10) y = evt.clientY - rect.height - pad;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
};

window.pkHideTooltip = function() {
  const tip = document.getElementById('pk-floating-tooltip');
  if (tip) tip.style.display = 'none';
};

// ============================================================================
// RENDERIZADO PRINCIPAL Y DE SUB-VISTAS
// ============================================================================

function pkSetPresetDates(preset) {
  pkState.preset = preset;
  const today = pkChileYmdNow(0);
  if (preset === 'today') {
    pkState.dateFrom = today;
    pkState.dateTo = today;
  } else if (preset === 'yesterday') {
    const yest = pkChileYmdNow(-1);
    pkState.dateFrom = yest;
    pkState.dateTo = yest;
  } else if (preset === '7d') {
    pkState.dateFrom = pkChileYmdNow(-6);
    pkState.dateTo = today;
  } else if (preset === '14d') {
    pkState.dateFrom = pkChileYmdNow(-13);
    pkState.dateTo = today;
  } else if (preset === '30d') {
    pkState.dateFrom = pkChileYmdNow(-29);
    pkState.dateTo = today;
  } else if (preset === 'month') {
    pkState.dateFrom = today.slice(0, 8) + '01';
    pkState.dateTo = today;
  }
}

function pkRenderHeaderHtml() {
  const a = pkState.analytics;
  const livePending = a?.liveQueue?.totalPhysicalPending ?? '—';
  const livePriority = a?.liveQueue?.totalPriorityPending ?? 0;
  const loadedAtStr = pkState.lastLoadedAt
    ? pkGetChileParts(pkState.lastLoadedAt)?.hhmmss || ''
    : '';

  const sucursalesOpts = (a?.availableFilters?.sucursales || []).map(s =>
    `<option value="${pkEscape(s)}" ${pkState.sucursal === s ? 'selected' : ''}>${pkEscape(s)}</option>`
  ).join('');

  const operatorsOpts = (a?.availableFilters?.operators || []).map(o =>
    `<option value="${pkEscape(o.norm)}" ${pkState.operator === o.norm ? 'selected' : ''}>${pkEscape(o.displayName)} (${o.role === 'admin' ? 'Admin' : 'Picker'})</option>`
  ).join('');

  const comerciosOpts = (a?.availableFilters?.comercios || []).map(c =>
    `<option value="${pkEscape(c)}" ${pkState.comercio === c ? 'selected' : ''}>${pkEscape(c)}</option>`
  ).join('');

  const agendasOpts = (a?.availableFilters?.agendas || []).map(ag =>
    `<option value="${pkEscape(ag)}" ${pkState.agenda === ag ? 'selected' : ''}>${pkEscape(ag)}</option>`
  ).join('');

  const presets = [
    { id: 'today', label: 'Hoy' },
    { id: 'yesterday', label: 'Ayer' },
    { id: '7d', label: '7 días' },
    { id: '14d', label: '14 días' },
    { id: '30d', label: '30 días' },
    { id: 'month', label: 'Mes actual' }
  ];

  return `
    <div class="pk-header-card">
      <div class="pk-header-top">
        <div class="pk-title-block">
          <div class="pk-badge-row">
            <span class="pk-pill pk-pill-success"><span class="pk-live-dot"></span> Conectado a Sistema Picker</span>
            <span class="pk-pill pk-pill-primary"><i class="ri-inbox-unarchive-line"></i> Cola física en vivo: ${pkFmtInt(livePending)} ped.</span>
            ${livePriority > 0 ? `<span class="pk-pill pk-pill-danger"><i class="ri-fire-line"></i> ${livePriority} urgentes</span>` : ''}
            ${loadedAtStr ? `<span class="pk-pill pk-pill-neutral"><i class="ri-time-line"></i> Act. ${loadedAtStr} (${pkState.loadDurationMs}ms)</span>` : ''}
          </div>
          <h2 class="pk-main-title"><i class="ri-bar-chart-grouped-line" style="color: var(--color-primary);"></i> KPIs Operativos — Picking &amp; Packing</h2>
          <p class="pk-main-subtitle">Control integral de productividad por operario, ritmos reales de preparación, jornadas activas, detección de tiempos muertos, complejidad por comercio y salud de la cola en bodegas.</p>
        </div>

        <div class="pk-header-actions">
          <button type="button" class="pk-btn pk-btn-danger" onclick="window.pkOpenPdfModal('current_tab')" title="Abrir constructor PDF (por secciones, pestañas o expediente por usuario)">
            <i class="ri-file-pdf-2-line"></i> Descargar PDF
          </button>
          <button type="button" class="pk-btn pk-btn-success" onclick="window.pkExportExcel()" title="Descargar reporte multi-hoja en Excel">
            <i class="ri-file-excel-2-line"></i> Exportar Excel
          </button>
          <button type="button" class="pk-btn pk-btn-primary" onclick="window.pkRefreshData(true)" ${pkState.isLoading ? 'disabled' : ''}>
            <i class="ri-refresh-line ${pkState.isLoading ? 'ri-spin' : ''}"></i> Actualizar
          </button>
        </div>
      </div>

      <div class="pk-controls-stack">
        <div class="pk-date-row">
          <div class="pk-preset-group" role="group" aria-label="Rango rápido de fechas">
            ${presets.map(p => `
              <button type="button" class="pk-preset-btn ${pkState.preset === p.id ? 'active' : ''}" onclick="window.pkSelectPreset('${p.id}')">
                ${p.label}
              </button>
            `).join('')}
          </div>

          <div class="pk-custom-dates">
            <input type="date" id="pk-date-from" class="pk-date-input" value="${pkEscape(pkState.dateFrom)}" aria-label="Fecha desde">
            <span style="color: var(--color-text-muted); font-size: 0.78rem; font-weight: 600;">a</span>
            <input type="date" id="pk-date-to" class="pk-date-input" value="${pkEscape(pkState.dateTo)}" aria-label="Fecha hasta">
            <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkApplyCustomDates()">
              <i class="ri-calendar-check-line"></i> Aplicar
            </button>
          </div>
        </div>

        <div class="pk-filters-grid">
          <div class="pk-filter-field">
            <label><i class="ri-building-2-line"></i> Sucursal</label>
            <select class="pk-select" onchange="window.pkSetFilter('sucursal', this.value)">
              <option value="ALL">Todas las sucursales</option>
              ${sucursalesOpts}
            </select>
          </div>

          <div class="pk-filter-field">
            <label><i class="ri-user-3-line"></i> Operario Picker</label>
            <select class="pk-select" onchange="window.pkSetFilter('operator', this.value)">
              <option value="ALL">Todos los usuarios</option>
              ${operatorsOpts}
            </select>
          </div>

          <div class="pk-filter-field">
            <label><i class="ri-store-2-line"></i> Comercio</label>
            <select class="pk-select" onchange="window.pkSetFilter('comercio', this.value)">
              <option value="ALL">Todos los comercios</option>
              ${comerciosOpts}
            </select>
          </div>

          <div class="pk-filter-field">
            <label><i class="ri-truck-line"></i> Agenda</label>
            <select class="pk-select" onchange="window.pkSetFilter('agenda', this.value)">
              <option value="ALL">Todas las agendas</option>
              ${agendasOpts}
            </select>
          </div>

          <div class="pk-filter-field">
            <label title="Intervalo mínimo sin escaneos dentro de la misma jornada para considerarlo tiempo muerto"><i class="ri-timer-flash-line"></i> Umbral Tiempo Muerto</label>
            <select class="pk-select" onchange="window.pkSetFilter('idleThresholdMin', Number(this.value))">
              <option value="10" ${pkState.idleThresholdMin === 10 ? 'selected' : ''}>&ge; 10 min sin actividad</option>
              <option value="15" ${pkState.idleThresholdMin === 15 ? 'selected' : ''}>&ge; 15 min (recomendado)</option>
              <option value="20" ${pkState.idleThresholdMin === 20 ? 'selected' : ''}>&ge; 20 min sin actividad</option>
              <option value="30" ${pkState.idleThresholdMin === 30 ? 'selected' : ''}>&ge; 30 min sin actividad</option>
            </select>
          </div>

          <div class="pk-filter-field">
            <label><i class="ri-shield-user-line"></i> Roles</label>
            <label class="pk-toggle-chip" title="Incluir o excluir usuarios con rol Admin en Picker (ej. apoyos en pickeo)">
              <input type="checkbox" ${pkState.includeAdmins ? 'checked' : ''} onchange="window.pkSetFilter('includeAdmins', this.checked)">
              <span>Incluir Admins</span>
            </label>
          </div>
        </div>
      </div>
    </div>
  `;
}

function pkRenderTabsHtml() {
  const a = pkState.analytics;
  const opsCount = a?.operatorsList?.length || 0;
  const gapsCount = a?.allIdleGaps?.length || 0;
  const exCount = a?.exceptionsList?.length || 0;
  const qCount = a?.liveQueue?.totalPhysicalPending || 0;
  const evCount = a?.filteredEvents?.length || 0;

  const tabs = [
    { id: 'overview', icon: 'ri-dashboard-3-line', label: 'Resumen Ejecutivo', badge: null },
    { id: 'operators', icon: 'ri-team-line', label: 'Rendimiento por Usuario', badge: opsCount },
    { id: 'schedules', icon: 'ri-time-line', label: 'Horarios y Tiempos Muertos', badge: gapsCount },
    { id: 'quality', icon: 'ri-shield-check-line', label: 'Picking, Packing y Calidad', badge: exCount > 0 ? exCount : null },
    { id: 'live_queue', icon: 'ri-pulse-line', label: 'Cola en Vivo', badge: qCount },
    { id: 'events', icon: 'ri-file-list-3-line', label: 'Auditoría de Escaneos', badge: pkFmtInt(evCount) }
  ];

  return `
    <div class="pk-tabs-bar" role="tablist">
      <div class="pk-tabs-list">
        ${tabs.map(t => `
          <button type="button" role="tab" aria-selected="${pkState.activeTab === t.id}" class="pk-tab-btn ${pkState.activeTab === t.id ? 'active' : ''}" onclick="window.pkSwitchTab('${t.id}')">
            <i class="${t.icon}"></i>
            <span>${t.label}</span>
            ${t.badge !== null ? `<span class="pk-tab-badge">${t.badge}</span>` : ''}
          </button>
        `).join('')}
      </div>
      <button type="button" class="pk-btn pk-btn-sm pk-btn-pdf-ghost" onclick="window.pkExportPdfCurrentTab()" title="Descargar PDF inmediato con todas las secciones de esta pestaña">
        <i class="ri-file-pdf-2-line"></i> PDF de esta pestaña
      </button>
    </div>
  `;
}

function pkPdfBtn(sectionId, label = 'PDF') {
  return `<button type="button" class="pk-btn pk-btn-sm pk-btn-pdf-ghost" onclick="window.pkExportPdfSection('${sectionId}')" title="Descargar solo esta sección en PDF"><i class="ri-file-pdf-2-line"></i> ${label}</button>`;
}

// --- TAB 1: RESUMEN EJECUTIVO ---
function pkRenderOverviewTab() {
  const a = pkState.analytics;
  const { kpis, prevKpis, insights, operatorsList, sucursalesList, agendasList } = a;

  const dOrders = pkCalcDelta(kpis.completedOrders, prevKpis?.completedOrders);
  const dUnits = pkCalcDelta(kpis.totalUnits, prevKpis?.totalUnits);
  const dRate = pkCalcDelta(kpis.ordersPerActiveHour, prevKpis?.ordersPerActiveHour);
  const dEff = pkCalcDelta(kpis.teamEfficiencyPct, prevKpis?.teamEfficiencyPct);
  const dLead = pkCalcDelta(kpis.medianQueueLeadTimeMin, prevKpis?.medianQueueLeadTimeMin, true);
  const dFpy = pkCalcDelta(kpis.firstPassYieldPct, prevKpis?.firstPassYieldPct);

  const renderDelta = (d) => d ? `<span class="pk-delta ${d.cls}" title="Comparación vs período anterior equivalente">${d.text}</span>` : '';

  const top5Ops = [...operatorsList]
    .sort((x, y) => y.completedOrders - x.completedOrders)
    .slice(0, 5);
  const maxOpOrders = top5Ops[0]?.completedOrders || 1;

  return `
    ${pkState.truncatedWarning ? `
      <div class="pk-methodology-note" style="border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.08);">
        <i class="ri-error-warning-line" style="color: #d97706;"></i>
        <div><strong>Aviso de volumen:</strong> El rango seleccionado supera los ${pkFmtInt(PK_MAX_PAGES * PK_PAGE_SIZE)} eventos de escaneo. Reduce el rango de fechas para un análisis 100% exhaustivo.</div>
      </div>
    ` : ''}

    <!-- 6 KPI Hero Cards -->
    <div class="pk-kpi-grid">
      <div class="pk-kpi-card" style="--pk-accent: #2563eb; --pk-accent-bg: rgba(37,99,235,0.12);">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Pedidos Completados</span>
          <span class="pk-kpi-icon"><i class="ri-checkbox-circle-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${pkFmtInt(kpis.completedOrders)}</span>
          ${renderDelta(dOrders)}
        </div>
        <div class="pk-kpi-sub">
          Promedio <strong>${pkFmtDec(kpis.ordersPerActiveDay, 1)} ped/día activo</strong> (${kpis.activeDaysCount} días con operación · ${kpis.activeOperatorsCount} usuarios)
        </div>
      </div>

      <div class="pk-kpi-card" style="--pk-accent: #7c3aed; --pk-accent-bg: rgba(124,58,237,0.12);">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Unidades &amp; Líneas Pickeadas</span>
          <span class="pk-kpi-icon"><i class="ri-stack-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${pkFmtInt(kpis.totalUnits)}</span>
          ${renderDelta(dUnits)}
        </div>
        <div class="pk-kpi-sub">
          <strong>${pkFmtDec(kpis.avgUnitsPerOrder, 2)} unid/ped</strong> · ${pkFmtInt(kpis.totalLines)} líneas SKU (${pkFmtDec(kpis.avgLinesPerOrder, 1)}/ped) · ${pkFmtInt(kpis.totalScans)} escaneos
        </div>
      </div>

      <div class="pk-kpi-card" style="--pk-accent: #10b981; --pk-accent-bg: rgba(16,185,129,0.12);">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Ritmo Efectivo (Hora Activa)</span>
          <span class="pk-kpi-icon"><i class="ri-speed-up-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${pkFmtDec(kpis.ordersPerActiveHour, 1)} <span style="font-size: 0.9rem; font-weight: 600; color: var(--color-text-muted);">ped/h</span></span>
          ${renderDelta(dRate)}
        </div>
        <div class="pk-kpi-sub">
          <strong>${pkFmtDec(kpis.unitsPerActiveHour, 1)} unid/h activa</strong> · Mediana entre escaneos: <strong>${kpis.medianActiveGapSec !== null ? pkFmtDurationSec(kpis.medianActiveGapSec) : '—'}</strong>
        </div>
      </div>

      <div class="pk-kpi-card" style="--pk-accent: #f59e0b; --pk-accent-bg: rgba(245,158,11,0.14);">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Aprovechamiento vs Tiempos Muertos</span>
          <span class="pk-kpi-icon"><i class="ri-hourglass-2-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${pkFmtDec(kpis.teamEfficiencyPct, 1)}%</span>
          ${renderDelta(dEff)}
        </div>
        <div class="pk-kpi-sub">
          Activo: <strong>${pkFmtHours(kpis.teamActiveSec)}</strong> · Muerto (&ge;${pkState.idleThresholdMin}m): <strong style="color: var(--color-warning);">${pkFmtHours(kpis.teamIdleSec)}</strong> (${kpis.idleGapsTotalCount} pausas)
        </div>
        <div class="pk-mini-bar" title="Proporción Tiempo Activo vs Tiempo Muerto dentro de la jornada">
          <div class="pk-mini-bar-fill" style="width: ${Math.min(100, kpis.teamEfficiencyPct).toFixed(1)}%; background: #10b981;"></div>
          <div class="pk-mini-bar-fill" style="width: ${Math.max(0, 100 - kpis.teamEfficiencyPct).toFixed(1)}%; background: #f59e0b;"></div>
        </div>
      </div>

      <div class="pk-kpi-card" style="--pk-accent: #0891b2; --pk-accent-bg: rgba(8,145,178,0.12);">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Lead Time Cola &amp; Ciclo Pickeo</span>
          <span class="pk-kpi-icon"><i class="ri-timer-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${kpis.medianQueueLeadTimeMin !== null ? pkFmtDurationMin(kpis.medianQueueLeadTimeMin) : '—'}</span>
          ${renderDelta(dLead)}
        </div>
        <div class="pk-kpi-sub">
          Mediana desde ingreso a Picker hasta cierre · Ciclo multi-ítem: <strong>${kpis.medianMultiItemCycleSec !== null ? pkFmtDurationSec(kpis.medianMultiItemCycleSec) : '—'}</strong>
        </div>
      </div>

      <div class="pk-kpi-card" style="--pk-accent: ${kpis.firstPassYieldPct >= 97 ? '#10b981' : '#ef4444'}; --pk-accent-bg: ${kpis.firstPassYieldPct >= 97 ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.12)'};">
        <div class="pk-kpi-top">
          <span class="pk-kpi-label">Calidad First-Pass (Sin Fricción)</span>
          <span class="pk-kpi-icon"><i class="ri-verified-badge-line"></i></span>
        </div>
        <div class="pk-kpi-value-row">
          <span class="pk-kpi-value">${pkFmtDec(kpis.firstPassYieldPct, 1)}%</span>
          ${renderDelta(dFpy)}
        </div>
        <div class="pk-kpi-sub">
          ${kpis.assistedCount} asistidos · ${kpis.anulacionCount} anulaciones · ${kpis.obsCount} obs · ${kpis.derivadoCount} derivados
        </div>
      </div>
    </div>

    <!-- Insights Automáticos -->
    ${insights.length > 0 ? `
      <div class="pk-insights-grid">
        ${insights.map(ins => `
          <div class="pk-insight-item" style="--pk-ins-color: ${ins.color};">
            <i class="${ins.icon}"></i>
            <div>${ins.html}</div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <!-- Evolución Diaria + Podio Top Operarios -->
    <div class="pk-grid-2-1">
      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-bar-chart-2-line"></i> Evolución Diaria: Pedidos y Unidades</h3>
            <p class="pk-card-subtitle">Volumen diario completado en Picker y unidades preparadas (${pkFmtShortDate(pkState.dateFrom)} – ${pkFmtShortDate(pkState.dateTo)})</p>
          </div>
          <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
            <span class="pk-pill pk-pill-neutral">${kpis.activeDaysCount} / ${a.dailySeries.length} días activos</span>
            <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkOpenUserInCalendar('ALL_TEAM')" title="Abrir vista de calendario para identificar días sin actividad por usuario">
              <i class="ri-calendar-2-line"></i> Calendario por Usuario
            </button>
            ${pkPdfBtn('ov_daily')}
          </div>
        </div>
        <div class="pk-chart-box"><canvas id="pk-chart-daily-trend"></canvas></div>
      </div>

      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-trophy-line"></i> Top Operarios del Período</h3>
            <p class="pk-card-subtitle">Haz clic en cualquier usuario para ver su expediente</p>
          </div>
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkSwitchTab('operators')">Ver todos</button>
        </div>
        ${top5Ops.length === 0 ? `<div class="pk-empty-box" style="padding: 1.5rem;">Sin actividad en el período</div>` : `
          <div class="pk-podium-list">
            ${top5Ops.map((op, idx) => {
              const barPct = Math.max(6, (op.completedOrders / maxOpOrders) * 100);
              const effColor = op.efficiencyPct >= 75 ? '#10b981' : (op.efficiencyPct >= 55 ? '#f59e0b' : '#ef4444');
              return `
                <div class="pk-podium-item" onclick="window.pkOpenOperatorModal('${pkEscape(op.norm)}')">
                  <span class="pk-rank-badge ${idx < 3 ? 'r' + (idx + 1) : ''}">#${idx + 1}</span>
                  <div class="pk-podium-info">
                    <div class="pk-podium-name-row">
                      <span class="pk-podium-name">${pkEscape(op.displayName)}</span>
                      <strong style="font-size: 0.84rem;">${pkFmtInt(op.completedOrders)} ped.</strong>
                    </div>
                    <div class="pk-mini-bar" style="height: 5px; margin: 0.12rem 0;">
                      <div class="pk-mini-bar-fill" style="width: ${barPct.toFixed(1)}%; background: var(--color-primary);"></div>
                    </div>
                    <div class="pk-podium-metrics">
                      <span><i class="ri-speed-line"></i> ${pkFmtDec(op.ordersPerActiveHour, 1)} ped/h</span>
                      <span><i class="ri-box-3-line"></i> ${pkFmtInt(op.units)} unid.</span>
                      <span style="color: ${effColor}; font-weight: 700;"><i class="ri-timer-line"></i> ${pkFmtDec(op.efficiencyPct, 0)}% activo</span>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>
    </div>

    <!-- Desglose por Sucursal + Mix de Agendas -->
    <div class="pk-grid-2">
      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-building-2-line"></i> Carga por Sucursal</h3>
            <p class="pk-card-subtitle">Comparativa operativa entre bodegas físicas</p>
          </div>
          ${pkPdfBtn('ov_branches')}
        </div>
        <div class="pk-table-wrap">
          <table class="pk-table">
            <thead>
              <tr>
                <th>Sucursal</th>
                <th class="num">Pedidos</th>
                <th class="num">%</th>
                <th class="num">Unidades</th>
                <th class="num">Unid/Ped</th>
                <th class="num">Lead Med.</th>
                <th class="num">Incidencias</th>
              </tr>
            </thead>
            <tbody>
              ${sucursalesList.length === 0 ? `<tr><td colspan="7" style="text-align:center;color:var(--color-text-muted);">Sin datos</td></tr>` : sucursalesList.map(s => `
                <tr>
                  <td><strong>${pkEscape(s.sucursal)}</strong> <span style="font-size:0.7rem;color:var(--color-text-muted);">(${s.pickersCount} op.)</span></td>
                  <td class="num"><strong>${pkFmtInt(s.orders)}</strong></td>
                  <td class="num">${pkFmtDec(s.sharePct, 1)}%</td>
                  <td class="num">${pkFmtInt(s.units)}</td>
                  <td class="num">${pkFmtDec(s.avgUnits, 2)}</td>
                  <td class="num">${s.medianLeadMin !== null ? pkFmtDurationMin(s.medianLeadMin) : '—'}</td>
                  <td class="num">${s.issues > 0 ? `<span class="pk-pill pk-pill-warning">${s.issues} (${pkFmtDec(s.issueRatePct, 1)}%)</span>` : `<span class="pk-pill pk-pill-success">0</span>`}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-pie-chart-2-line"></i> Mix por Agenda / Tipo de Despacho</h3>
            <p class="pk-card-subtitle">Distribución de pedidos preparados según canal de salida</p>
          </div>
        </div>
        <div class="pk-chart-box compact"><canvas id="pk-chart-agendas"></canvas></div>
      </div>
    </div>
  `;
}

// --- CALENDARIO INTERACTIVO DE PEDIDOS POR USUARIO Y MATRIZ DE DÍAS SIN ACTIVIDAD ---
function pkBuildAllCalendarUsers(a) {
  const opByNorm = new Map();
  (a.operatorsList || []).forEach(o => opByNorm.set(o.norm, o));

  // Incluir también usuarios registrados en picker_users aunque tengan 0 pedidos en el rango (para detectar ausencias completas)
  const list = [...(a.operatorsList || [])].sort((x, y) => y.completedOrders - x.completedOrders);
  (pkState.rawUsers || []).forEach(u => {
    const clean = String(u.name || '').trim();
    if (!clean) return;
    const norm = pkNormKey(clean);
    const role = String(u.role || 'picker').toLowerCase();
    if (!pkState.includeAdmins && role === 'admin') return;
    if (pkState.operator !== 'ALL' && pkState.operator !== norm) return;
    if (!opByNorm.has(norm)) {
      const zeroOp = {
        norm,
        displayName: clean,
        role,
        mainSucursal: 'Sin actividad',
        daysActive: 0,
        completedOrders: 0,
        units: 0,
        scans: 0,
        dailyBreakdown: []
      };
      opByNorm.set(norm, zeroOp);
      list.push(zeroOp);
    }
  });
  return { list, opByNorm };
}

function pkRenderUserCalendarCard() {
  const a = pkState.analytics;
  if (!a) return '';

  const todayYmd = pkChileYmdNow(0);
  const { list: allCalUsers, opByNorm } = pkBuildAllCalendarUsers(a);

  // Resolver usuario activo en el calendario
  let selectedUser = pkState.calendarUser;
  if (pkState.operator !== 'ALL') {
    selectedUser = pkState.operator;
  } else if (selectedUser === 'AUTO' || (selectedUser !== 'ALL_TEAM' && !opByNorm.has(selectedUser))) {
    selectedUser = allCalUsers.length > 0 ? allCalUsers[0].norm : 'ALL_TEAM';
  }

  const calMonth = pkState.calendarMonth || (pkState.dateTo || todayYmd).slice(0, 7);
  const { firstYmd, lastYmd, daysInMonth, year, month } = pkGetMonthBoundsYmd(calMonth);
  const monthLabel = `${PK_MONTH_NAMES[month - 1] || ''} ${year}`;
  const effectiveMonthEnd = lastYmd > todayYmd ? todayYmd : lastYmd;
  const isMonthFullyLoaded = pkState.dateFrom <= firstYmd && pkState.dateTo >= effectiveMonthEnd;

  // Construir mapa diario para el modo mensual
  const dayDataMap = new Map(); // ymd -> { orders, units, scans, firstHhmm, lastHhmm, activeSec, idleSec, effPct, pickersCount }
  if (selectedUser === 'ALL_TEAM') {
    (a.dailySeries || []).forEach(d => {
      if (d.orders > 0 || d.scans > 0) {
        dayDataMap.set(d.ymd, {
          orders: d.orders,
          units: d.units,
          scans: d.scans,
          pickersCount: d.pickersCount,
          activeSec: d.activeSec,
          idleSec: d.idleSec,
          effPct: (d.activeSec + d.idleSec) > 0 ? (d.activeSec / (d.activeSec + d.idleSec)) * 100 : 100
        });
      }
    });
  } else {
    const opObj = opByNorm.get(selectedUser);
    (opObj?.dailyBreakdown || []).forEach(d => {
      dayDataMap.set(d.ymd, {
        orders: d.completedOrders,
        units: d.units,
        scans: d.scans,
        firstHhmm: d.firstHhmm,
        lastHhmm: d.lastHhmm,
        activeSec: d.activeSec,
        idleSec: d.idleSec,
        effPct: d.efficiencyPct,
        idleGapsCount: d.idleGapsCount
      });
    });
  }

  // Estadísticas del calendario mensual dentro de los días cargados del mes visible
  let monthActiveDays = 0;
  let monthWeekdaysLoaded = 0;
  const monthInactiveWeekdays = [];
  let monthTotalOrders = 0;
  let monthTotalUnits = 0;
  let bestDay = null;
  let maxDayOrders = 1;

  for (let day = 1; day <= daysInMonth; day++) {
    const ymd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const inLoaded = ymd >= pkState.dateFrom && ymd <= pkState.dateTo && ymd <= todayYmd;
    if (!inLoaded) continue;
    const dow = pkGetDowFromYmd(ymd);
    const isWeekday = dow < 5;
    if (isWeekday) monthWeekdaysLoaded++;
    const info = dayDataMap.get(ymd);
    if (info && (info.orders > 0 || info.scans > 0)) {
      monthActiveDays++;
      monthTotalOrders += info.orders;
      monthTotalUnits += info.units;
      if (info.orders > maxDayOrders) maxDayOrders = info.orders;
      if (!bestDay || info.orders > bestDay.orders) {
        bestDay = { ymd, orders: info.orders, units: info.units };
      }
    } else if (isWeekday) {
      monthInactiveWeekdays.push(ymd);
    }
  }

  const selectedLabel = selectedUser === 'ALL_TEAM'
    ? 'Todo el equipo (Consolidado)'
    : (opByNorm.get(selectedUser)?.displayName || selectedUser);

  const getActiveTier = (orders, maxVal) => {
    const ratio = orders / Math.max(1, maxVal);
    if (ratio < 0.2) return 1;
    if (ratio < 0.4) return 2;
    if (ratio < 0.65) return 3;
    if (ratio < 0.85) return 4;
    return 5;
  };

  let bodyContent = '';

  if (pkState.calendarMode === 'monthly') {
    const firstDow = pkGetDowFromYmd(firstYmd); // 0=Lun..6=Dom
    const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
    const cellsHtml = [];

    for (let i = 0; i < totalCells; i++) {
      const dayNum = i - firstDow + 1;
      if (dayNum < 1 || dayNum > daysInMonth) {
        cellsHtml.push(`<div class="pk-cal-cell is-out-month"></div>`);
        continue;
      }

      const ymd = `${year}-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
      const dow = i % 7;
      const isWeekend = dow >= 5;
      const isToday = ymd === todayYmd;
      const isFuture = ymd > todayYmd;
      const inRange = ymd >= pkState.dateFrom && ymd <= pkState.dateTo && !isFuture;
      const info = dayDataMap.get(ymd);

      let cls = 'pk-cal-cell';
      if (isToday) cls += ' is-today';

      let inner = '';
      let attrs = '';

      if (!inRange) {
        cls += ' is-out-range';
        const tipIdx = pkRegisterTip(
          `<div class="pk-tooltip-title">📅 ${pkEscape(pkFmtFullDate(ymd))}</div>` +
          `<div>${isFuture ? 'Fecha futura' : 'Fuera del rango cargado actual (' + pkFmtShortDate(pkState.dateFrom) + ' – ' + pkFmtShortDate(pkState.dateTo) + '). Pulsa "Cargar mes completo" para consultar este día.'}</div>`
        );
        attrs = `onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()"`;
        inner = `
          <div class="pk-cal-cell-top"><span class="pk-cal-day-num">${dayNum}</span></div>
          <div class="pk-cal-cell-meta" style="text-align:center;">${isFuture ? '' : 'Sin cargar'}</div>
        `;
      } else if (info && (info.orders > 0 || info.scans > 0)) {
        const tier = getActiveTier(info.orders, maxDayOrders);
        cls += ` is-active-l${tier} clickable`;
        const extraTip = selectedUser === 'ALL_TEAM'
          ? `<div>Pickers activos: <strong>${info.pickersCount}</strong> · Activo: <strong>${pkFmtHours(info.activeSec)}</strong></div>`
          : `<div>Horario: <strong>${info.firstHhmm || '—'} – ${info.lastHhmm || '—'}</strong> · Aprovech.: <strong>${pkFmtDec(info.effPct || 0, 0)}%</strong></div>` +
            `<div>Activo: <strong>${pkFmtDurationMin((info.activeSec || 0) / 60)}</strong> · Muerto: <strong>${pkFmtDurationMin((info.idleSec || 0) / 60)}</strong> (${info.idleGapsCount || 0} pausas)</div>`;
        const tipIdx = pkRegisterTip(
          `<div class="pk-tooltip-title">✅ ${pkEscape(selectedLabel)} · ${pkEscape(pkFmtFullDate(ymd))}</div>` +
          `<div>Pedidos completados: <strong>${pkFmtInt(info.orders)}</strong> · Unidades: <strong>${pkFmtInt(info.units)}</strong> · Escaneos: <strong>${pkFmtInt(info.scans)}</strong></div>` +
          extraTip +
          `<div style="margin-top:0.25rem;color:#93c5fd;">Clic para ver el Gantt de esta jornada →</div>`
        );
        attrs = `onclick="window.pkJumpToGanttDay('${ymd}')" onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()"`;
        const subLine = selectedUser === 'ALL_TEAM'
          ? `${pkFmtInt(info.units)} u. · ${info.pickersCount} op.`
          : `${pkFmtInt(info.units)} u. · ${info.firstHhmm || ''}–${info.lastHhmm || ''}`;
        inner = `
          <div class="pk-cal-cell-top">
            <span class="pk-cal-day-num">${dayNum}</span>
            ${isToday ? `<span class="pk-pill pk-pill-primary" style="padding:0.02rem 0.32rem;font-size:0.6rem;">Hoy</span>` : ''}
          </div>
          <div>
            <span class="pk-cal-orders-big">${pkFmtInt(info.orders)}</span>
            <span class="pk-cal-orders-unit">ped.</span>
          </div>
          <div class="pk-cal-cell-meta">${pkEscape(subLine)}</div>
        `;
      } else if (!isWeekend) {
        cls += ' is-inactive-weekday';
        const tipIdx = pkRegisterTip(
          `<div class="pk-tooltip-title">⚠️ Sin actividad — ${pkEscape(selectedLabel)}</div>` +
          `<div>Día hábil: <strong>${pkEscape(pkFmtFullDate(ymd))}</strong></div>` +
          `<div>0 pedidos completados y 0 escaneos registrados en Picker.</div>`
        );
        attrs = `onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()"`;
        inner = `
          <div class="pk-cal-cell-top"><span class="pk-cal-day-num">${dayNum}</span></div>
          <span class="pk-cal-zero-tag"><i class="ri-close-circle-line"></i> Sin actividad</span>
          <div class="pk-cal-cell-meta">0 pedidos</div>
        `;
      } else {
        cls += ' is-weekend-empty';
        inner = `
          <div class="pk-cal-cell-top"><span class="pk-cal-day-num">${dayNum}</span></div>
          <div style="font-size:0.74rem;color:var(--color-text-muted);text-align:center;">—</div>
          <div class="pk-cal-cell-meta" style="text-align:center;">Fin de sem.</div>
        `;
      }

      cellsHtml.push(`<div class="${cls}" ${attrs}>${inner}</div>`);
    }

    const inactivePreview = monthInactiveWeekdays.length > 0
      ? monthInactiveWeekdays.slice(0, 6).map(pkFmtShortDate).join(', ') + (monthInactiveWeekdays.length > 6 ? ` (+${monthInactiveWeekdays.length - 6})` : '')
      : 'Asistencia completa en días hábiles cargados';

    bodyContent = `
      <div class="pk-cal-summary-row">
        <div class="pk-cal-stat ok">
          <span class="pk-cal-stat-label">Días con Actividad</span>
          <span class="pk-cal-stat-val">${monthActiveDays} <span style="font-size:0.78rem;font-weight:600;color:var(--color-text-muted);">días</span></span>
          <span class="pk-cal-stat-sub">${monthWeekdaysLoaded} días hábiles evaluados en ${monthLabel}</span>
        </div>
        <div class="pk-cal-stat ${monthInactiveWeekdays.length > 0 ? 'alert' : 'ok'}">
          <span class="pk-cal-stat-label">Días Hábiles Sin Actividad (L-V)</span>
          <span class="pk-cal-stat-val" style="color:${monthInactiveWeekdays.length > 0 ? '#dc2626' : '#059669'};">${monthInactiveWeekdays.length}</span>
          <span class="pk-cal-stat-sub" title="${pkEscape(inactivePreview)}">${pkEscape(inactivePreview)}</span>
        </div>
        <div class="pk-cal-stat">
          <span class="pk-cal-stat-label">Pedidos en ${monthLabel}</span>
          <span class="pk-cal-stat-val">${pkFmtInt(monthTotalOrders)}</span>
          <span class="pk-cal-stat-sub">${monthActiveDays > 0 ? `${pkFmtDec(monthTotalOrders / monthActiveDays, 1)} ped/día trabajado · ${pkFmtInt(monthTotalUnits)} u.` : 'Sin producción en rango'}</span>
        </div>
        <div class="pk-cal-stat">
          <span class="pk-cal-stat-label">Mejor Jornada</span>
          <span class="pk-cal-stat-val">${bestDay ? pkFmtInt(bestDay.orders) + ' ped.' : '—'}</span>
          <span class="pk-cal-stat-sub">${bestDay ? `${pkFmtFullDate(bestDay.ymd)} (${pkFmtInt(bestDay.units)} u.)` : 'Sin registros'}</span>
        </div>
      </div>

      ${!isMonthFullyLoaded ? `
        <div class="pk-methodology-note" style="justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.6rem;">
          <div style="display:flex;align-items:center;gap:0.5rem;">
            <i class="ri-calendar-todo-line"></i>
            <span>El rango actual cargado cubre <strong>${pkFmtShortDate(pkState.dateFrom)} – ${pkFmtShortDate(pkState.dateTo)}</strong>. Los días achurados de <strong>${monthLabel}</strong> aún no se han consultado.</span>
          </div>
          <button type="button" class="pk-btn pk-btn-primary pk-btn-sm" onclick="window.pkLoadFullCalendarMonth('${calMonth}')">
            <i class="ri-download-cloud-2-line"></i> Cargar ${monthLabel} completo
          </button>
        </div>
      ` : ''}

      <div class="pk-cal-legend">
        <span><span class="pk-legend-dot" style="background:rgba(16,185,129,0.22);border:1px solid rgba(16,185,129,0.5);"></span>Actividad baja/media</span>
        <span><span class="pk-legend-dot" style="background:rgba(37,99,235,0.34);border:1px solid rgba(94,23,235,0.65);"></span>Alta producción</span>
        <span><span class="pk-legend-dot" style="background:rgba(239,68,68,0.14);border:1px dashed rgba(239,68,68,0.65);"></span>Día hábil sin actividad (L–V)</span>
        <span><span class="pk-legend-dot" style="background:var(--color-bg);border:1px solid var(--color-border);"></span>Fin de semana sin actividad</span>
      </div>

      <div class="pk-cal-grid">
        ${PK_DAY_NAMES.map((dn, idx) => `<div class="pk-cal-dow ${idx >= 5 ? 'weekend' : ''}">${dn}</div>`).join('')}
        ${cellsHtml.join('')}
      </div>
    `;
  } else {
    // MODO 2: MATRIZ CALENDARIO TODOS LOS USUARIOS x CADA DÍA DEL RANGO
    const rangeDays = pkEnumerateYmdRange(pkState.dateFrom, pkState.dateTo > todayYmd ? todayYmd : pkState.dateTo);
    let globalMaxCell = 1;
    const opDayLookup = new Map(); // opNorm -> Map(ymd -> dayBreakdown)
    for (const op of allCalUsers) {
      const m = new Map();
      (op.dailyBreakdown || []).forEach(d => {
        m.set(d.ymd, d);
        if (d.completedOrders > globalMaxCell) globalMaxCell = d.completedOrders;
      });
      opDayLookup.set(op.norm, m);
    }

    bodyContent = `
      <div class="pk-cal-legend">
        <span><span class="pk-legend-dot" style="background:rgba(16,185,129,0.38);"></span>Día con pedidos</span>
        <span><span class="pk-legend-dot" style="background:linear-gradient(135deg,#2563eb,#5e17eb);"></span>Día pico</span>
        <span><span class="pk-legend-dot" style="background:rgba(239,68,68,0.16);border:1px dashed rgba(239,68,68,0.55);"></span>0 pedidos en día hábil (L–V)</span>
        <span><span class="pk-legend-dot" style="background:var(--color-bg);border:1px solid var(--color-border);"></span>Fin de semana sin actividad</span>
      </div>

      <div class="pk-matrix-wrap">
        <table class="pk-matrix-table">
          <thead>
            <tr>
              <th class="sticky-col">Usuario (${allCalUsers.length})</th>
              ${rangeDays.map(ymd => {
                const dow = pkGetDowFromYmd(ymd);
                const isWe = dow >= 5;
                return `<th class="${isWe ? 'is-weekend' : ''}" title="${pkEscape(pkFmtFullDate(ymd))}"><div>${PK_DAY_NAMES[dow]}</div><div>${ymd.slice(8, 10)}/${ymd.slice(5, 7)}</div></th>`;
              }).join('')}
              <th>Activos</th>
              <th>Sin act. (L-V)</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            ${allCalUsers.length === 0 ? `<tr><td colspan="${rangeDays.length + 4}" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">Sin usuarios para mostrar.</td></tr>` : allCalUsers.map(op => {
              const m = opDayLookup.get(op.norm) || new Map();
              let activeCnt = 0;
              let inactiveWkCnt = 0;
              const cells = rangeDays.map(ymd => {
                const dow = pkGetDowFromYmd(ymd);
                const isWe = dow >= 5;
                const d = m.get(ymd);
                if (d && (d.completedOrders > 0 || d.scans > 0)) {
                  activeCnt++;
                  const tier = getActiveTier(d.completedOrders, globalMaxCell);
                  const tipIdx = pkRegisterTip(
                    `<div class="pk-tooltip-title">✅ ${pkEscape(op.displayName)} · ${pkEscape(pkFmtFullDate(ymd))}</div>` +
                    `<div>Pedidos: <strong>${pkFmtInt(d.completedOrders)}</strong> · Unidades: <strong>${pkFmtInt(d.units)}</strong></div>` +
                    `<div>Horario: <strong>${d.firstHhmm} – ${d.lastHhmm}</strong> · Activo: <strong>${pkFmtDec(d.efficiencyPct, 0)}%</strong></div>` +
                    `<div style="margin-top:0.2rem;color:#93c5fd;">Clic para abrir Gantt de este día →</div>`
                  );
                  return `<td class="pk-mx-cell pk-mx-l${tier}" onclick="window.pkJumpToGanttDay('${ymd}')" onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()">${d.completedOrders}</td>`;
                }
                if (!isWe) {
                  inactiveWkCnt++;
                  const tipIdx = pkRegisterTip(
                    `<div class="pk-tooltip-title">⚠️ Sin actividad — ${pkEscape(op.displayName)}</div>` +
                    `<div>${pkEscape(pkFmtFullDate(ymd))} · 0 pedidos procesados</div>`
                  );
                  return `<td class="pk-mx-cell pk-mx-zero-wk" onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()">0</td>`;
                }
                return `<td class="pk-mx-cell pk-mx-zero-we">·</td>`;
              }).join('');

              return `
                <tr>
                  <td class="sticky-col">
                    <div class="pk-user-cell" style="cursor:pointer;" onclick="window.pkOpenUserInCalendar('${pkEscape(op.norm)}')">
                      <span class="pk-avatar" style="width:24px;height:24px;font-size:0.62rem;background:${pkGetAvatarColor(op.displayName)};">${pkEscape(pkGetInitials(op.displayName))}</span>
                      <div style="min-width:0;">
                        <div class="pk-user-name" style="font-size:0.75rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${pkEscape(op.displayName)}</div>
                        <div style="font-size:0.64rem;color:var(--color-text-muted);">${op.role === 'admin' ? 'Admin' : 'Picker'}</div>
                      </div>
                    </div>
                  </td>
                  ${cells}
                  <td style="text-align:center;font-weight:700;color:#059669;">${activeCnt}</td>
                  <td style="text-align:center;font-weight:700;color:${inactiveWkCnt > 0 ? '#dc2626' : 'var(--color-text-muted)'};">${inactiveWkCnt}</td>
                  <td style="text-align:right;font-weight:800;padding-right:0.5rem;">${pkFmtInt(op.completedOrders)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  return `
    <div class="pk-card" id="pk-user-calendar-card">
      <div class="pk-cal-toolbar">
        <div>
          <h3 class="pk-card-title"><i class="ri-calendar-check-line"></i> Calendario de Pedidos por Usuario &amp; Días Sin Actividad</h3>
          <p class="pk-card-subtitle">Visualiza cuántos pedidos procesó cada usuario por fecha e identifica rápidamente jornadas hábiles sin operación</p>
        </div>

        <div class="pk-cal-controls">
          <div class="pk-preset-group">
            <button type="button" class="pk-preset-btn ${pkState.calendarMode === 'monthly' ? 'active' : ''}" onclick="window.pkSetCalendarMode('monthly')">
              <i class="ri-calendar-2-line"></i> Calendario Mensual
            </button>
            <button type="button" class="pk-preset-btn ${pkState.calendarMode === 'matrix' ? 'active' : ''}" onclick="window.pkSetCalendarMode('matrix')">
              <i class="ri-layout-grid-line"></i> Matriz Equipo × Día
            </button>
          </div>

          ${pkState.calendarMode === 'monthly' ? `
            <select class="pk-select" onchange="window.pkSetCalendarUser(this.value)" aria-label="Seleccionar usuario para calendario" style="min-width: 195px;" ${pkState.operator !== 'ALL' ? 'disabled title="Filtrado por el selector global de operario"' : ''}>
              <option value="ALL_TEAM" ${selectedUser === 'ALL_TEAM' ? 'selected' : ''}>Todo el equipo (Consolidado)</option>
              ${allCalUsers.map(u => `
                <option value="${pkEscape(u.norm)}" ${selectedUser === u.norm ? 'selected' : ''}>${pkEscape(u.displayName)} (${pkFmtInt(u.completedOrders)} ped.)</option>
              `).join('')}
            </select>

            <div class="pk-day-nav">
              <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkStepCalendarMonth(-1)" title="Mes anterior">
                <i class="ri-arrow-left-s-line"></i>
              </button>
              <span class="pk-pill pk-pill-primary" style="min-width:118px;justify-content:center;padding:0.34rem 0.7rem;">${pkEscape(monthLabel)}</span>
              <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkStepCalendarMonth(1)" title="Mes siguiente">
                <i class="ri-arrow-right-s-line"></i>
              </button>
            </div>
          ` : ''}

          ${pkPdfBtn(pkState.calendarMode === 'monthly' ? 'op_calendar_monthly' : 'op_calendar_matrix')}
        </div>
      </div>

      ${bodyContent}
    </div>
  `;
}

// --- TAB 2: RENDIMIENTO POR USUARIO ---
function pkRenderOperatorsTab() {
  const a = pkState.analytics;
  const search = pkNormKey(pkState.operatorSearch);
  let rows = [...a.operatorsList];
  if (search) {
    rows = rows.filter(o => pkNormKey(o.displayName).includes(search) || pkNormKey(o.mainSucursal).includes(search));
  }

  const dir = pkState.operatorSortDir === 'asc' ? 1 : -1;
  const col = pkState.operatorSortBy;
  rows.sort((x, y) => {
    const vx = x[col] ?? -1;
    const vy = y[col] ?? -1;
    if (typeof vx === 'string') return vx.localeCompare(vy) * dir;
    return (vx - vy) * dir;
  });

  const sortIcon = (k) => pkState.operatorSortBy === k
    ? (pkState.operatorSortDir === 'asc' ? ' ▲' : ' ▼')
    : '';

  return `
    <div class="pk-grid-2">
      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-bar-chart-horizontal-line"></i> Pedidos Completados vs Ritmo Real (Ped/h Activa)</h3>
            <p class="pk-card-subtitle">Compara volumen total y velocidad sostenida descontando tiempos muertos</p>
          </div>
          ${pkPdfBtn('op_charts')}
        </div>
        <div class="pk-chart-box"><canvas id="pk-chart-op-productivity"></canvas></div>
      </div>

      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-contrast-drop-2-line"></i> Distribución de Horas: Activo vs Tiempo Muerto</h3>
            <p class="pk-card-subtitle">Horas efectivas de escaneo frente a pausas &ge; ${pkState.idleThresholdMin} min por usuario</p>
          </div>
        </div>
        <div class="pk-chart-box"><canvas id="pk-chart-op-time"></canvas></div>
      </div>
    </div>

    ${pkRenderUserCalendarCard()}

    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-award-line"></i> Scorecard Completo por Operario</h3>
          <p class="pk-card-subtitle">Haz clic en los encabezados para ordenar o pulsa "Expediente" para auditar jornadas día por día</p>
        </div>
        <div class="pk-table-toolbar">
          <input type="search" class="pk-input" placeholder="Buscar usuario o sucursal..." value="${pkEscape(pkState.operatorSearch)}" oninput="window.pkSetSearch('operatorSearch', this.value)" style="min-width: 220px;">
          ${pkPdfBtn('op_scorecard')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th class="sortable" onclick="window.pkSortOperators('displayName')">Operario${sortIcon('displayName')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('daysActive')">Días${sortIcon('daysActive')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('completedOrders')">Pedidos${sortIcon('completedOrders')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('units')">Unidades${sortIcon('units')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('ordersPerActiveHour')" title="Pedidos completados por hora de actividad efectiva (descontando tiempos muertos)">Ped/h Act.${sortIcon('ordersPerActiveHour')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('unitsPerActiveHour')">Unid/h Act.${sortIcon('unitsPerActiveHour')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('medianMultiItemCycleSec')" title="Mediana desde primer escaneo hasta cierre en pedidos multi-ítem">Ciclo Med.${sortIcon('medianMultiItemCycleSec')}</th>
              <th>Horario Prom.</th>
              <th class="num sortable" onclick="window.pkSortOperators('totalActiveSec')">T. Activo${sortIcon('totalActiveSec')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('totalIdleSec')">T. Muerto${sortIcon('totalIdleSec')}</th>
              <th class="sortable" onclick="window.pkSortOperators('efficiencyPct')">Aprovech.${sortIcon('efficiencyPct')}</th>
              <th class="num sortable" onclick="window.pkSortOperators('firstPassPct')" title="% de pedidos sin asistido, anulación ni observación">Calidad${sortIcon('firstPassPct')}</th>
              <th class="num" title="Retiros entregados en mesón + reposiciones internas preparadas">Otras Tareas</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            ${rows.length === 0 ? `<tr><td colspan="14" style="text-align:center; padding: 1.5rem; color: var(--color-text-muted);">No hay usuarios con actividad para los filtros aplicados.</td></tr>` : rows.map(op => {
              const effColor = op.efficiencyPct >= 75 ? '#10b981' : (op.efficiencyPct >= 55 ? '#f59e0b' : '#ef4444');
              const rateBadge = op.lowSampleRate
                ? `<span title="Muestra menor a 15 min activos" style="color:var(--color-text-muted);">${pkFmtDec(op.ordersPerActiveHour, 1)}*</span>`
                : `<strong>${pkFmtDec(op.ordersPerActiveHour, 1)}</strong>`;
              const extraTasks = [];
              if (op.pickupsDelivered > 0) extraTasks.push(`<span class="pk-pill pk-pill-primary" title="Retiros entregados en sucursal">${op.pickupsDelivered} ret.</span>`);
              if (op.stockRequestsDone > 0) extraTasks.push(`<span class="pk-pill pk-pill-accent" title="Solicitudes de reposición/transferencia preparadas">${op.stockRequestsDone} rep.</span>`);
              if (op.solicitudVerifiedCount > 0) extraTasks.push(`<span class="pk-pill pk-pill-success" title="Solicitudes especiales de picking verificadas">${op.solicitudVerifiedCount} sol.</span>`);
              return `
                <tr>
                  <td>
                    <div class="pk-user-cell">
                      <span class="pk-avatar" style="background:${pkGetAvatarColor(op.displayName)};">${pkEscape(pkGetInitials(op.displayName))}</span>
                      <div>
                        <div class="pk-user-name">${pkEscape(op.displayName)}</div>
                        <div class="pk-user-meta">
                          <span class="pk-pill ${op.role === 'admin' ? 'pk-pill-accent' : 'pk-pill-neutral'}" style="padding:0.06rem 0.4rem;font-size:0.65rem;">${op.role === 'admin' ? 'Admin' : 'Picker'}</span>
                          <span>${pkEscape(op.mainSucursal.replace(/^Sucursal\s+/i, ''))}</span>
                        </div>
                      </div>
                    </div>
                  </td>
                  <td class="num">${op.daysActive}</td>
                  <td class="num">
                    <strong>${pkFmtInt(op.completedOrders)}</strong>
                    <div style="font-size:0.68rem;color:var(--color-text-muted);">${pkFmtDec(op.sharePct, 1)}%</div>
                  </td>
                  <td class="num">
                    ${pkFmtInt(op.units)}
                    <div style="font-size:0.68rem;color:var(--color-text-muted);">${pkFmtDec(op.avgUnitsPerOrder, 1)}/ped</div>
                  </td>
                  <td class="num">${rateBadge}</td>
                  <td class="num">${pkFmtDec(op.unitsPerActiveHour, 1)}</td>
                  <td class="num">${op.medianMultiItemCycleSec !== null ? pkFmtDurationSec(op.medianMultiItemCycleSec) : '—'}</td>
                  <td class="pk-mono" style="font-size:0.74rem; white-space:nowrap;">${pkFmtMinuteOfDay(op.avgStartMin)} – ${pkFmtMinuteOfDay(op.avgEndMin)}</td>
                  <td class="num">${pkFmtHours(op.totalActiveSec)}</td>
                  <td class="num">
                    <span style="color:${op.totalIdleSec > 3600 ? 'var(--color-warning)' : 'var(--color-text-muted)'}; font-weight:600;">${pkFmtHours(op.totalIdleSec)}</span>
                    <div style="font-size:0.68rem;color:var(--color-text-muted);">${op.idleGapsCount} pausas</div>
                  </td>
                  <td>
                    <div class="pk-eff-wrap">
                      <div class="pk-eff-top">
                        <span style="color:${effColor};">${pkFmtDec(op.efficiencyPct, 0)}%</span>
                      </div>
                      <div class="pk-eff-track">
                        <div class="pk-eff-bar" style="width:${Math.min(100, op.efficiencyPct).toFixed(1)}%;background:${effColor};"></div>
                      </div>
                    </div>
                  </td>
                  <td class="num">
                    <span class="pk-pill ${op.firstPassPct >= 97 ? 'pk-pill-success' : (op.firstPassPct >= 93 ? 'pk-pill-warning' : 'pk-pill-danger')}">${pkFmtDec(op.firstPassPct, 1)}%</span>
                  </td>
                  <td class="num">
                    <div style="display:flex;gap:0.25rem;justify-content:flex-end;flex-wrap:wrap;">${extraTasks.length > 0 ? extraTasks.join('') : '<span style="color:var(--color-text-muted);">—</span>'}</div>
                  </td>
                  <td>
                    <div style="display:flex;gap:0.3rem;justify-content:flex-end;white-space:nowrap;">
                      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkOpenOperatorModal('${pkEscape(op.norm)}')">
                        <i class="ri-user-search-line"></i> Expediente
                      </button>
                      <button type="button" class="pk-btn pk-btn-sm pk-btn-pdf-ghost" onclick="window.pkExportPdfOperator('${pkEscape(op.norm)}')" title="Descargar expediente individual en PDF (KPIs, calendario y pausas)">
                        <i class="ri-file-pdf-2-line"></i>
                      </button>
                    </div>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="pk-methodology-note">
        <i class="ri-information-line"></i>
        <div><strong>Metodología justa de velocidad:</strong> <em>Ped/h Activa</em> divide los pedidos completados únicamente entre el tiempo activo real en picking/packing (descontando automáticamente los tiempos muertos &ge; ${pkState.idleThresholdMin} min como colación, reuniones u otras labores en bodega). Las tareas complementarias (entregas de retiro y reposiciones internas) se muestran por separado para visibilidad completa del administrador.</div>
      </div>
    </div>
  `;
}

// --- TAB 3: HORARIOS Y TIEMPOS MUERTOS ---
function pkRenderSchedulesTab() {
  const a = pkState.analytics;
  const days = a.availableDays || [];
  const curDay = pkState.selectedGanttDay;
  const curIdx = days.indexOf(curDay);
  const ganttRows = curDay ? (a.dailyGanttMap.get(curDay) || []) : [];

  const registerTip = pkRegisterTip;

  // Rango horario dinámico del eje Gantt para el día seleccionado
  let axisStartHr = 9;
  let axisEndHr = 19;
  for (const r of ganttRows) {
    axisStartHr = Math.min(axisStartHr, Math.floor(r.startMin / 60));
    axisEndHr = Math.max(axisEndHr, Math.min(24, Math.ceil(r.endMin / 60) + 1));
  }
  const axisStartMin = axisStartHr * 60;
  const axisEndMin = Math.max(axisStartMin + 60, axisEndHr * 60);
  const axisSpanMin = axisEndMin - axisStartMin;
  const stepHrs = (axisEndHr - axisStartHr) > 14 ? 2 : 1;
  const ticks = [];
  for (let h = axisStartHr; h <= axisEndHr; h += stepHrs) {
    ticks.push({
      label: `${String(h === 24 ? 0 : h).padStart(2, '0')}:00`,
      pct: ((h * 60 - axisStartMin) / axisSpanMin) * 100
    });
  }

  // Filtrar tabla de tiempos muertos
  const filteredGaps = a.allIdleGaps.filter(g => {
    if (pkState.idleFilterCategory === 'ALL') return true;
    return g.category.key === pkState.idleFilterCategory;
  });

  // Heatmap Día x Hora
  const hmMetric = pkState.heatmapMetric;
  let hmMax = 1;
  let minActiveHr = 23;
  let maxActiveHr = 0;
  for (let d = 0; d < 7; d++) {
    for (let h = 0; h < 24; h++) {
      const cell = a.heatmap[d][h];
      const val = hmMetric === 'orders' ? cell.orders : (hmMetric === 'scans' ? cell.scans : cell.pickers.size);
      if (val > 0) {
        if (val > hmMax) hmMax = val;
        if (h < minActiveHr) minActiveHr = h;
        if (h > maxActiveHr) maxActiveHr = h;
      }
    }
  }
  if (minActiveHr > maxActiveHr) { minActiveHr = 8; maxActiveHr = 20; }
  const hmStartHr = Math.min(8, minActiveHr);
  const hmEndHr = Math.max(19, maxActiveHr);
  const hmHours = [];
  for (let h = hmStartHr; h <= hmEndHr; h++) hmHours.push(h);

  const getHmLevel = (val) => {
    if (!val || val <= 0) return 'pk-hm-l0';
    const ratio = val / hmMax;
    if (ratio < 0.18) return 'pk-hm-l1';
    if (ratio < 0.38) return 'pk-hm-l2';
    if (ratio < 0.62) return 'pk-hm-l3';
    if (ratio < 0.84) return 'pk-hm-l4';
    return 'pk-hm-l5';
  };

  return `
    <!-- 1. Gantt Diario de Actividad vs Tiempos Muertos -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-bar-chart-horizontal-fill"></i> Línea de Tiempo Operativa (Actividad vs Tiempos Muertos)</h3>
          <p class="pk-card-subtitle">Visualiza exactamente en qué franjas estuvo escaneando cada usuario y dónde ocurrieron pausas &ge; ${pkState.idleThresholdMin} min</p>
        </div>

        <div class="pk-day-nav">
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkStepGanttDay(-1)" ${curIdx <= 0 ? 'disabled' : ''} title="Día anterior con actividad">
            <i class="ri-arrow-left-s-line"></i>
          </button>
          <select class="pk-select" onchange="window.pkSelectGanttDay(this.value)" style="min-width: 175px;">
            ${days.length === 0 ? '<option value="">Sin días con actividad</option>' : [...days].reverse().map(d => `
              <option value="${d}" ${d === curDay ? 'selected' : ''}>${pkEscape(pkFmtFullDate(d))}</option>
            `).join('')}
          </select>
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkStepGanttDay(1)" ${curIdx === -1 || curIdx >= days.length - 1 ? 'disabled' : ''} title="Día siguiente con actividad">
            <i class="ri-arrow-right-s-line"></i>
          </button>
          ${pkPdfBtn('sc_gantt')}
        </div>
      </div>

      <div class="pk-gantt-legend">
        <span><span class="pk-legend-dot" style="background:#10b981;"></span>Bloque activo en picking/packing</span>
        <span><span class="pk-legend-dot" style="background:rgba(245,158,11,0.55);border:1px dashed #d97706;"></span>Pausa / Brecha (&ge;${pkState.idleThresholdMin}m)</span>
        <span><span class="pk-legend-dot" style="background:rgba(99,102,241,0.45);border:1px dashed #6366f1;"></span>Posible colación (12:45–15:45)</span>
        <span><span class="pk-legend-dot" style="background:rgba(239,68,68,0.5);border:1px dashed #dc2626;"></span>Inactividad prolongada (45m–4h)</span>
        <span><span class="pk-legend-dot" style="background:rgba(148,163,184,0.22);border:1px dotted #94a3b8;"></span>Cambio de turno (&gt;4h, no suma a tiempo muerto)</span>
      </div>

      ${ganttRows.length === 0 ? `<div class="pk-empty-box" style="padding: 1.8rem;">No hay registros de actividad para este día.</div>` : `
        <div class="pk-gantt-container">
          <div class="pk-gantt-inner">
            <div class="pk-gantt-axis-row">
              <div>Operario</div>
              <div class="pk-gantt-axis-ticks">
                ${ticks.map(t => `<span class="pk-gantt-tick" style="left:${t.pct.toFixed(2)}%;">${t.label}</span>`).join('')}
              </div>
              <div style="text-align:right;">Resumen Jornada</div>
            </div>

            ${ganttRows.map(row => {
              const effColor = row.efficiencyPct >= 75 ? '#10b981' : (row.efficiencyPct >= 55 ? '#f59e0b' : '#ef4444');
              const segmentsHtml = [
                ...row.blocks.map(b => {
                  const leftPct = Math.max(0, ((b.startMin - axisStartMin) / axisSpanMin) * 100);
                  const widthPct = Math.max(0.6, ((Math.max(b.endMin - b.startMin, 1.5)) / axisSpanMin) * 100);
                  const blockRate = b.durationSec >= 180 ? pkFmtDec(b.completedOrders / (b.durationSec / 3600), 1) + ' ped/h' : 'Bloque breve';
                  const tipIdx = registerTip(
                    `<div class="pk-tooltip-title">🟢 Bloque Activo — ${pkEscape(row.pickerName)}</div>` +
                    `<div>Horario: <strong>${pkFmtMinuteOfDay(b.startMin)} – ${pkFmtMinuteOfDay(b.endMin)}</strong> (${pkFmtDurationSec(b.durationSec)})</div>` +
                    `<div>Pedidos cerrados: <strong>${b.completedOrders}</strong> · Escaneos: <strong>${b.scans}</strong></div>` +
                    `<div>Ritmo del bloque: <strong>${blockRate}</strong></div>`
                  );
                  return `<div class="pk-gantt-seg pk-seg-active" style="left:${leftPct.toFixed(2)}%;width:${Math.min(100 - leftPct, widthPct).toFixed(2)}%;" onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()"></div>`;
                }),
                ...row.idleGaps.map(g => {
                  const leftPct = Math.max(0, ((g.startMin - axisStartMin) / axisSpanMin) * 100);
                  const widthPct = Math.max(0.5, ((g.endMin - g.startMin) / axisSpanMin) * 100);
                  const tipIdx = registerTip(
                    `<div class="pk-tooltip-title">⏸️ ${pkEscape(g.category.label)} — ${pkEscape(row.pickerName)}</div>` +
                    `<div>Brecha: <strong>${g.startHhmm} – ${g.endHhmm}</strong> (<strong>${pkFmtDurationMin(g.durationMin)}</strong>)</div>` +
                    `<div>Último pedido antes: <strong>${pkEscape(g.prevOrder)}</strong></div>` +
                    `<div>Siguiente pedido: <strong>${pkEscape(g.nextOrder)}</strong></div>`
                  );
                  return `<div class="pk-gantt-seg ${g.category.cls}" style="left:${leftPct.toFixed(2)}%;width:${Math.min(100 - leftPct, widthPct).toFixed(2)}%;" onmousemove="window.pkShowGanttTip(event, ${tipIdx})" onmouseleave="window.pkHideTooltip()"></div>`;
                })
              ].join('');

              return `
                <div class="pk-gantt-row">
                  <div class="pk-user-cell" style="cursor:pointer;" onclick="window.pkOpenOperatorModal('${pkEscape(row.pickerNorm)}')">
                    <span class="pk-avatar" style="width:26px;height:26px;font-size:0.66rem;background:${pkGetAvatarColor(row.pickerName)};">${pkEscape(pkGetInitials(row.pickerName))}</span>
                    <div style="min-width:0;">
                      <div class="pk-user-name" style="font-size:0.78rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${pkEscape(row.pickerName)}</div>
                      <div class="pk-user-meta">${row.firstHhmm} – ${row.lastHhmm}</div>
                    </div>
                  </div>
                  <div class="pk-gantt-track">
                    ${ticks.map(t => `<span class="pk-gantt-gridline" style="left:${t.pct.toFixed(2)}%;"></span>`).join('')}
                    ${segmentsHtml}
                  </div>
                  <div class="pk-gantt-summary">
                    <div class="pk-gantt-summary-top">
                      <span>${pkFmtInt(row.completedOrders)} ped. · ${pkFmtInt(row.units)} u.</span>
                      <span style="color:${effColor};">${pkFmtDec(row.efficiencyPct, 0)}% activo</span>
                    </div>
                    <div class="pk-gantt-summary-sub">
                      <span>Act: ${pkFmtDurationMin(row.activeSec / 60)}</span>
                      <span>Muerto: ${pkFmtDurationMin(row.idleSec / 60)} (${row.idleGapsCount})</span>
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `}
    </div>

    <!-- 2. Mapa de Calor Día x Hora + Curva Horaria de Demanda vs Dotación -->
    <div class="pk-grid-2">
      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-fire-line"></i> Mapa de Calor — Horarios de Actividad</h3>
            <p class="pk-card-subtitle">Intensidad operativa por día de la semana y hora (horario Chile)</p>
          </div>
          <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
            <div class="pk-preset-group">
              <button type="button" class="pk-preset-btn ${hmMetric === 'orders' ? 'active' : ''}" onclick="window.pkSetHeatmapMetric('orders')">Pedidos</button>
              <button type="button" class="pk-preset-btn ${hmMetric === 'scans' ? 'active' : ''}" onclick="window.pkSetHeatmapMetric('scans')">Escaneos</button>
              <button type="button" class="pk-preset-btn ${hmMetric === 'pickers' ? 'active' : ''}" onclick="window.pkSetHeatmapMetric('pickers')">Pickers</button>
            </div>
            ${pkPdfBtn('sc_heatmap')}
          </div>
        </div>

        <div class="pk-heatmap-wrap">
          <table class="pk-heatmap-table">
            <thead>
              <tr>
                <th></th>
                ${hmHours.map(h => `<th>${String(h).padStart(2, '0')}h</th>`).join('')}
              </tr>
            </thead>
            <tbody>
              ${PK_DAY_NAMES.map((dayName, dIdx) => `
                <tr>
                  <td class="pk-heatmap-day-label">${dayName}</td>
                  ${hmHours.map(h => {
                    const cell = a.heatmap[dIdx][h];
                    const val = hmMetric === 'orders' ? cell.orders : (hmMetric === 'scans' ? cell.scans : cell.pickers.size);
                    const lvl = getHmLevel(val);
                    const title = `${dayName} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00 | ${cell.orders} pedidos · ${cell.scans} escaneos · ${cell.pickers.size} usuarios`;
                    return `<td class="pk-hm-cell ${lvl}" title="${pkEscape(title)}">${val > 0 ? val : ''}</td>`;
                  }).join('')}
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-pulse-line"></i> Curva Horaria: Volumen vs Dotación Activa</h3>
            <p class="pk-card-subtitle">Pedidos completados acumulados por hora frente al promedio de pickers conectados</p>
          </div>
        </div>
        <div class="pk-chart-box"><canvas id="pk-chart-hourly-curve"></canvas></div>
      </div>
    </div>

    <!-- 3. Auditoría de Tiempos Muertos Detectados -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-pause-mini-fill"></i> Registro Detallado de Tiempos Muertos (&ge; ${pkState.idleThresholdMin} min)</h3>
          <p class="pk-card-subtitle">Cada brecha de inactividad dentro de una jornada, ordenada de mayor a menor duración</p>
        </div>
        <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
          <div class="pk-preset-group">
            <button type="button" class="pk-preset-btn ${pkState.idleFilterCategory === 'ALL' ? 'active' : ''}" onclick="window.pkSetIdleFilter('ALL')">Todos (${a.allIdleGaps.length})</button>
            <button type="button" class="pk-preset-btn ${pkState.idleFilterCategory === 'long' ? 'active' : ''}" onclick="window.pkSetIdleFilter('long')">Prolongadas (${a.allIdleGaps.filter(g => g.category.key === 'long').length})</button>
            <button type="button" class="pk-preset-btn ${pkState.idleFilterCategory === 'lunch' ? 'active' : ''}" onclick="window.pkSetIdleFilter('lunch')">Posible colación (${a.allIdleGaps.filter(g => g.category.key === 'lunch').length})</button>
            <button type="button" class="pk-preset-btn ${pkState.idleFilterCategory === 'short' ? 'active' : ''}" onclick="window.pkSetIdleFilter('short')">Pausas (${a.allIdleGaps.filter(g => g.category.key === 'short').length})</button>
          </div>
          ${pkPdfBtn('sc_idle_table')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Operario</th>
              <th>Sucursal</th>
              <th>Inicio – Fin</th>
              <th class="num">Duración</th>
              <th>Clasificación</th>
              <th>Pedido Anterior</th>
              <th>Pedido Siguiente</th>
            </tr>
          </thead>
          <tbody>
            ${filteredGaps.length === 0 ? `<tr><td colspan="8" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">No se detectaron tiempos muertos con el filtro y umbral actuales.</td></tr>` : filteredGaps.slice(0, 120).map(g => `
              <tr>
                <td class="pk-mono">${pkEscape(pkFmtFullDate(g.ymd))}</td>
                <td><strong style="cursor:pointer;color:var(--color-primary);" onclick="window.pkOpenOperatorModal('${pkEscape(g.pickerNorm)}')">${pkEscape(g.pickerName)}</strong></td>
                <td>${pkEscape(g.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
                <td class="pk-mono">${g.startHhmm} → ${g.endHhmm}</td>
                <td class="num"><strong>${pkFmtDurationMin(g.durationMin)}</strong></td>
                <td><span class="pk-pill ${g.category.pill}">${pkEscape(g.category.label)}</span></td>
                <td><span class="pk-folio-link pk-mono" onclick="window.pkOpenOrderTimeline('${pkEscape(g.prevOrder)}')">${pkEscape(g.prevOrder)}</span></td>
                <td><span class="pk-folio-link pk-mono" onclick="window.pkOpenOrderTimeline('${pkEscape(g.nextOrder)}')">${pkEscape(g.nextOrder)}</span></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
      ${filteredGaps.length > 120 ? `<div style="font-size:0.74rem;color:var(--color-text-muted);">Mostrando las 120 pausas más largas de ${pkFmtInt(filteredGaps.length)} detectadas. Exporta a Excel para ver el listado completo.</div>` : ''}
    </div>
  `;
}

// --- TAB 4: PICKING, PACKING Y CALIDAD ---
function pkRenderQualityTab() {
  const a = pkState.analytics;
  const { kpis, complexityList, commercesList, exceptionsList } = a;

  const search = pkNormKey(pkState.commerceSearch);
  let comRows = [...commercesList];
  if (search) comRows = comRows.filter(c => pkNormKey(c.comercio).includes(search));
  const dir = pkState.commerceSortDir === 'asc' ? 1 : -1;
  const col = pkState.commerceSortBy;
  comRows.sort((x, y) => {
    const vx = x[col] ?? -1;
    const vy = y[col] ?? -1;
    if (typeof vx === 'string') return vx.localeCompare(vy) * dir;
    return (vx - vy) * dir;
  });
  const cSort = (k) => pkState.commerceSortBy === k ? (pkState.commerceSortDir === 'asc' ? ' ▲' : ' ▼') : '';

  const filteredEx = exceptionsList.filter(e => {
    if (pkState.exceptionFilter === 'ALL') return true;
    if (pkState.exceptionFilter === 'assisted') return e.hasAssisted;
    if (pkState.exceptionFilter === 'anulacion') return e.hasAnulacion;
    if (pkState.exceptionFilter === 'obs') return e.hasObs;
    if (pkState.exceptionFilter === 'derivado') return e.hasDerivado;
    if (pkState.exceptionFilter === 'multipicker') return e.isMultiPicker;
    return true;
  });

  return `
    <!-- 1. Complejidad de Pedidos & Modalidades de Trabajo -->
    <div class="pk-grid-2">
      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-shape-2-line"></i> Complejidad de Pedidos en Picking</h3>
            <p class="pk-card-subtitle">Impacto del tamaño de orden en el volumen y el tiempo de ejecución</p>
          </div>
          ${pkPdfBtn('qu_complexity')}
        </div>
        <div class="pk-segment-grid">
          ${complexityList.map(c => `
            <div class="pk-segment-box">
              <div class="pk-segment-title">${pkEscape(c.label)}</div>
              <div class="pk-segment-val">${pkFmtInt(c.orders)} <span style="font-size:0.78rem;font-weight:600;color:var(--color-text-muted);">(${pkFmtDec(c.sharePct, 1)}%)</span></div>
              <div class="pk-segment-sub">${pkFmtInt(c.units)} unid. · Prom ${pkFmtDec(c.avgUnits, 1)} u/ped</div>
              <div class="pk-segment-sub">Ciclo med.: <strong>${c.medianCycleSec !== null ? pkFmtDurationSec(c.medianCycleSec) : 'Escaneo único'}</strong></div>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="pk-card">
        <div class="pk-card-header">
          <div>
            <h3 class="pk-card-title"><i class="ri-tools-line"></i> Modalidades de Preparación &amp; Operación Auxiliar</h3>
            <p class="pk-card-subtitle">Uso de herramientas del Picker, solicitudes especiales, retiros y reposiciones</p>
          </div>
        </div>
        <div class="pk-segment-grid">
          <div class="pk-segment-box">
            <div class="pk-segment-title">Escáner Estándar vs Asistido</div>
            <div class="pk-segment-val">${pkFmtInt(Math.max(0, kpis.completedOrders - kpis.assistedCount))} <span style="font-size:0.78rem;color:var(--color-text-muted);">/ ${kpis.assistedCount}</span></div>
            <div class="pk-segment-sub">Modo Lote: <strong>${kpis.modoLoteCount}</strong> · Mobile: <strong>${kpis.mobileCount}</strong></div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Solicitudes Especiales</div>
            <div class="pk-segment-val">${pkFmtInt(kpis.solicitudEspCount)}</div>
            <div class="pk-segment-sub">Campañas, regalos y consolidados revisados en Picker</div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Retiros en Sucursal</div>
            <div class="pk-segment-val">${pkFmtInt(kpis.pickupsDelivered)} <span style="font-size:0.78rem;color:var(--color-text-muted);">entreg.</span></div>
            <div class="pk-segment-sub">${pkFmtInt(kpis.pickupsPending)} esperando retiro · ${pkFmtInt(kpis.pickupsTotal)} registrados</div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Reposiciones / Transferencias</div>
            <div class="pk-segment-val">${pkFmtInt(kpis.stockRequestsCompleted)} <span style="font-size:0.78rem;color:var(--color-text-muted);">/ ${kpis.stockRequestsTotal}</span></div>
            <div class="pk-segment-sub">Solicitudes internas de stock preparadas por bodega</div>
          </div>
        </div>
      </div>
    </div>

    <!-- 2. Análisis de Carga y Complejidad por Comercio -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-store-3-line"></i> Esfuerzo Operativo y Complejidad por Comercio</h3>
          <p class="pk-card-subtitle">Identifica qué comercios demandan más unidades, líneas SKU, tiempo en cola o generan mayor fricción</p>
        </div>
        <div class="pk-table-toolbar">
          <input type="search" class="pk-input" placeholder="Filtrar comercio..." value="${pkEscape(pkState.commerceSearch)}" oninput="window.pkSetSearch('commerceSearch', this.value)" style="min-width: 220px;">
          ${pkPdfBtn('qu_commerces')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th class="sortable" onclick="window.pkSortCommerces('comercio')">Comercio${cSort('comercio')}</th>
              <th>Sucursal</th>
              <th class="num sortable" onclick="window.pkSortCommerces('orders')">Pedidos${cSort('orders')}</th>
              <th class="num">% Vol.</th>
              <th class="num sortable" onclick="window.pkSortCommerces('units')">Unidades${cSort('units')}</th>
              <th class="num sortable" onclick="window.pkSortCommerces('avgUnits')">Unid/Ped${cSort('avgUnits')}</th>
              <th class="num sortable" onclick="window.pkSortCommerces('avgLines')">SKUs/Ped${cSort('avgLines')}</th>
              <th class="num sortable" onclick="window.pkSortCommerces('medianLeadMin')">Lead Cola Med.${cSort('medianLeadMin')}</th>
              <th class="num sortable" onclick="window.pkSortCommerces('medianCycleSec')">Ciclo Multi-Ítem${cSort('medianCycleSec')}</th>
              <th class="num sortable" onclick="window.pkSortCommerces('issueRatePct')">Fricción${cSort('issueRatePct')}</th>
            </tr>
          </thead>
          <tbody>
            ${comRows.length === 0 ? `<tr><td colspan="10" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">Sin datos de comercios.</td></tr>` : comRows.map(c => `
              <tr>
                <td><strong>${pkEscape(c.comercio)}</strong> ${c.priorityCount > 0 ? `<span class="pk-pill pk-pill-danger" style="padding:0.05rem 0.35rem;font-size:0.65rem;">${c.priorityCount} prio</span>` : ''}</td>
                <td>${pkEscape(c.mainSucursal.replace(/^Sucursal\s+/i, ''))}</td>
                <td class="num"><strong>${pkFmtInt(c.orders)}</strong></td>
                <td class="num">${pkFmtDec(c.sharePct, 1)}%</td>
                <td class="num">${pkFmtInt(c.units)}</td>
                <td class="num"><strong style="color:${c.avgUnits >= 3 ? 'var(--color-accent)' : 'inherit'};">${pkFmtDec(c.avgUnits, 2)}</strong></td>
                <td class="num">${pkFmtDec(c.avgLines, 2)}</td>
                <td class="num">${c.medianLeadMin !== null ? pkFmtDurationMin(c.medianLeadMin) : '—'}</td>
                <td class="num">${c.medianCycleSec !== null ? pkFmtDurationSec(c.medianCycleSec) : '—'}</td>
                <td class="num">
                  ${c.issues > 0
                    ? `<span class="pk-pill ${c.issueRatePct >= 5 ? 'pk-pill-danger' : 'pk-pill-warning'}">${c.issues} (${pkFmtDec(c.issueRatePct, 1)}%)</span>`
                    : `<span class="pk-pill pk-pill-success">0%</span>`}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <!-- 3. Fricción, Retrabajo y Excepciones -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-alert-line"></i> Auditoría de Excepciones, Retrabajo y Fricción</h3>
          <p class="pk-card-subtitle">Pedidos con completado asistido, anulaciones de escaneo, observaciones, derivaciones o múltiples pickers</p>
        </div>
        <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
          <div class="pk-preset-group">
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'ALL' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('ALL')">Todos (${exceptionsList.length})</button>
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'assisted' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('assisted')">Asistidos (${kpis.assistedCount})</button>
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'anulacion' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('anulacion')">Anulaciones (${kpis.anulacionCount})</button>
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'obs' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('obs')">Obs (${kpis.obsCount})</button>
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'derivado' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('derivado')">Derivados (${kpis.derivadoCount})</button>
            <button type="button" class="pk-preset-btn ${pkState.exceptionFilter === 'multipicker' ? 'active' : ''}" onclick="window.pkSetExceptionFilter('multipicker')">Multi-Picker (${kpis.multiPickerCount})</button>
          </div>
          ${pkPdfBtn('qu_exceptions')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th>Fecha</th>
              <th>Folio</th>
              <th>Comercio</th>
              <th>Sucursal</th>
              <th>Tipo de Excepción</th>
              <th>Operario(s)</th>
              <th>Detalle / Motivo</th>
            </tr>
          </thead>
          <tbody>
            ${filteredEx.length === 0 ? `<tr><td colspan="7" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">Sin excepciones registradas con este filtro.</td></tr>` : filteredEx.slice(0, 100).map(e => {
              const badges = [];
              if (e.hasAssisted) badges.push('<span class="pk-pill pk-pill-warning">Asistido</span>');
              if (e.hasAnulacion) badges.push('<span class="pk-pill pk-pill-danger">Anulación</span>');
              if (e.hasObs) badges.push('<span class="pk-pill pk-pill-danger">Obs</span>');
              if (e.hasDerivado) badges.push('<span class="pk-pill pk-pill-accent">Derivado</span>');
              if (e.isMultiPicker) badges.push('<span class="pk-pill pk-pill-primary">Multi-Picker</span>');
              return `
                <tr>
                  <td class="pk-mono">${pkFmtShortDate(e.ymd)} ${e.hhmm}</td>
                  <td><span class="pk-folio-link pk-mono" onclick="window.pkOpenOrderTimeline('${pkEscape(e.pedido)}')">${pkEscape(e.pedido)}</span></td>
                  <td>${pkEscape(e.comercio)}</td>
                  <td>${pkEscape(e.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
                  <td><div style="display:flex;gap:0.25rem;flex-wrap:wrap;">${badges.join('')}</div></td>
                  <td>${pkEscape(e.pickers.join(', '))}</td>
                  <td style="max-width:340px;font-size:0.74rem;color:var(--color-text-muted);">${pkEscape(e.notes)}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// --- TAB 5: COLA EN VIVO (BACKLOG ACTUAL) ---
function pkRenderLiveQueueTab() {
  const q = pkState.analytics.liveQueue;
  const search = pkNormKey(pkState.queueSearch);
  const filtered = q.allOrders.filter(o => {
    if (pkState.queueBranchFilter !== 'ALL' && o.sucursal !== pkState.queueBranchFilter) return false;
    if (pkState.queueStatusFilter === 'PHYSICAL_PENDING' && (o.isCompleted || o.isVirtual)) return false;
    if (pkState.queueStatusFilter === 'PRIORITY' && !o.is_priority) return false;
    if (pkState.queueStatusFilter === 'PARTIAL' && !o.isPartial) return false;
    if (pkState.queueStatusFilter === 'OBS' && !o.isObs) return false;
    if (pkState.queueStatusFilter === 'GT24H' && (o.isCompleted || o.isVirtual || o.ageHours < 24)) return false;
    if (search) {
      const hay = pkNormKey(`${o.order_number} ${o.comercio} ${o.client_name} ${o.observation} ${o.sucursal}`);
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  return `
    <!-- Salud por Sucursal -->
    <div class="pk-grid-3">
      ${q.branches.map(b => `
        <div class="pk-branch-queue-card">
          <div class="pk-branch-queue-head">
            <strong style="font-size:0.9rem;display:flex;align-items:center;gap:0.4rem;">
              <i class="${b.isVirtual ? 'ri-cloud-line' : 'ri-building-2-line'}" style="color:${b.isVirtual ? '#64748b' : 'var(--color-primary)'};"></i>
              ${pkEscape(b.sucursal)}
            </strong>
            ${b.priority > 0 ? `<span class="pk-pill pk-pill-danger"><i class="ri-fire-line"></i> ${b.priority} prio</span>` : `<span class="pk-pill pk-pill-neutral">${pkFmtInt(b.unitsPending)} unid. pend.</span>`}
          </div>
          <div class="pk-branch-queue-stats">
            <div class="pk-mini-stat">
              <div class="pk-mini-stat-val" style="color:var(--color-primary);">${pkFmtInt(b.pending)}</div>
              <div class="pk-mini-stat-lbl">Pendientes</div>
            </div>
            <div class="pk-mini-stat">
              <div class="pk-mini-stat-val" style="color:#d97706;">${pkFmtInt(b.partial)}</div>
              <div class="pk-mini-stat-lbl">Parciales</div>
            </div>
            <div class="pk-mini-stat">
              <div class="pk-mini-stat-val" style="color:#dc2626;">${pkFmtInt(b.obs)}</div>
              <div class="pk-mini-stat-lbl">Con Obs</div>
            </div>
            <div class="pk-mini-stat">
              <div class="pk-mini-stat-val" style="color:#059669;">${pkFmtInt(b.completed)}</div>
              <div class="pk-mini-stat-lbl">Cerrados hoy</div>
            </div>
          </div>
        </div>
      `).join('')}
    </div>

    <!-- Envejecimiento de Cola Física (Aging SLA) -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-alarm-line"></i> Envejecimiento de la Cola Física Activa (Aging SLA)</h3>
          <p class="pk-card-subtitle">Tiempo que llevan esperando los ${pkFmtInt(q.totalPhysicalPending)} pedidos pendientes en bodegas físicas (excluye Hub Virtual)</p>
        </div>
      </div>
      <div class="pk-segment-grid">
        <div class="pk-segment-box" style="border-left: 4px solid #10b981;">
          <div class="pk-segment-title">&lt; 2 horas</div>
          <div class="pk-segment-val">${pkFmtInt(q.aging.lt2h)}</div>
          <div class="pk-segment-sub">Ingreso reciente en flujo normal</div>
        </div>
        <div class="pk-segment-box" style="border-left: 4px solid #3b82f6;">
          <div class="pk-segment-title">2 a 6 horas</div>
          <div class="pk-segment-val">${pkFmtInt(q.aging.h2to6)}</div>
          <div class="pk-segment-sub">Dentro de ventana operativa del día</div>
        </div>
        <div class="pk-segment-box" style="border-left: 4px solid #f59e0b;">
          <div class="pk-segment-title">6 a 24 horas</div>
          <div class="pk-segment-val">${pkFmtInt(q.aging.h6to24)}</div>
          <div class="pk-segment-sub">Priorizar cierre en turno actual</div>
        </div>
        <div class="pk-segment-box" style="border-left: 4px solid #ef4444;">
          <div class="pk-segment-title">&gt; 24 horas</div>
          <div class="pk-segment-val" style="color:${q.aging.gt24h > 0 ? '#dc2626' : 'inherit'};">${pkFmtInt(q.aging.gt24h)}</div>
          <div class="pk-segment-sub">Riesgo de atraso SLA · Revisar bloqueos</div>
        </div>
      </div>
    </div>

    <!-- Tabla de Pedidos Activos Priorizada -->
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-list-ordered"></i> Pedidos Activos en Sistema Picker (${pkFmtInt(filtered.length)})</h3>
          <p class="pk-card-subtitle">Ordenados automáticamente por criticidad: Urgentes &rarr; Con Observación &rarr; Parciales &rarr; Más antiguos</p>
        </div>
        <div class="pk-table-toolbar">
          <select class="pk-select" onchange="window.pkSetQueueFilter('queueBranchFilter', this.value)">
            <option value="ALL">Todas las sucursales</option>
            ${q.branches.map(b => `<option value="${pkEscape(b.sucursal)}" ${pkState.queueBranchFilter === b.sucursal ? 'selected' : ''}>${pkEscape(b.sucursal)}</option>`).join('')}
          </select>
          <select class="pk-select" onchange="window.pkSetQueueFilter('queueStatusFilter', this.value)">
            <option value="ALL" ${pkState.queueStatusFilter === 'ALL' ? 'selected' : ''}>Todos los estados</option>
            <option value="PHYSICAL_PENDING" ${pkState.queueStatusFilter === 'PHYSICAL_PENDING' ? 'selected' : ''}>Solo Pendientes Físicos</option>
            <option value="PRIORITY" ${pkState.queueStatusFilter === 'PRIORITY' ? 'selected' : ''}>Solo Urgentes / Prioritarios</option>
            <option value="PARTIAL" ${pkState.queueStatusFilter === 'PARTIAL' ? 'selected' : ''}>Solo Parciales abiertos</option>
            <option value="OBS" ${pkState.queueStatusFilter === 'OBS' ? 'selected' : ''}>Solo con Observación</option>
            <option value="GT24H" ${pkState.queueStatusFilter === 'GT24H' ? 'selected' : ''}>Antigüedad &gt; 24h</option>
          </select>
          <input type="search" class="pk-input" placeholder="Buscar folio, comercio, obs..." value="${pkEscape(pkState.queueSearch)}" oninput="window.pkSetSearch('queueSearch', this.value)" style="min-width: 210px;">
          ${pkPdfBtn('lq_queue')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th>Folio</th>
              <th>Estado Picker</th>
              <th>Sucursal</th>
              <th>Comercio</th>
              <th>Agenda / Courier</th>
              <th class="num">Unid. / Líneas</th>
              <th class="num">Antigüedad</th>
              <th>Observación / Etiquetas</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.length === 0 ? `<tr><td colspan="8" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">No hay pedidos en cola con este filtro.</td></tr>` : filtered.slice(0, 120).map(o => {
              const stClass = o.isCompleted ? 'pk-pill-success' : (o.isObs ? 'pk-pill-danger' : (o.isPartial ? 'pk-pill-warning' : 'pk-pill-primary'));
              const ageColor = (!o.isCompleted && !o.isVirtual && o.ageHours >= 24) ? '#dc2626' : (o.ageHours >= 6 ? '#d97706' : 'var(--color-text-muted)');
              return `
                <tr>
                  <td>
                    <span class="pk-folio-link pk-mono" onclick="window.pkOpenOrderTimeline('${pkEscape(o.order_number)}')">${pkEscape(o.order_number)}</span>
                    ${o.is_priority ? `<div><span class="pk-pill pk-pill-danger" style="margin-top:0.2rem;font-size:0.65rem;"><i class="ri-fire-line"></i> URGENTE</span></div>` : ''}
                  </td>
                  <td><span class="pk-pill ${stClass}">${pkEscape(o.sheet_status)}</span></td>
                  <td>${pkEscape(o.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
                  <td><strong>${pkEscape(o.comercio)}</strong></td>
                  <td>${pkEscape(o.agenda)} ${o.operator ? `<span style="color:var(--color-text-muted);font-size:0.72rem;">· ${pkEscape(o.operator)}</span>` : ''}</td>
                  <td class="num">${pkFmtInt(o.units)} u. <span style="color:var(--color-text-muted);">(${o.lines} SKUs)</span></td>
                  <td class="num pk-mono" style="color:${ageColor};font-weight:700;">${pkFmtDurationMin(o.ageHours * 60)}</td>
                  <td style="max-width:300px;font-size:0.74rem;color:var(--color-text-muted);">
                    ${o.has_picking_requests ? `<span class="pk-pill ${o.picking_requests_confirmed ? 'pk-pill-success' : 'pk-pill-warning'}" style="margin-right:0.3rem;font-size:0.66rem;">Sol. Especial</span>` : ''}
                    ${pkEscape(o.observation || o.priority_reason || '—')}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
      ${filtered.length > 120 ? `<div style="font-size:0.74rem;color:var(--color-text-muted);">Mostrando los 120 pedidos más críticos de ${pkFmtInt(filtered.length)}.</div>` : ''}
    </div>
  `;
}

// --- TAB 6: EXPLORADOR DE AUDITORÍA ---
function pkRenderEventsTab() {
  const a = pkState.analytics;
  const search = pkNormKey(pkState.eventsSearch);
  const stFilter = pkState.eventsStatusFilter;

  const filtered = [];
  for (let i = a.filteredEvents.length - 1; i >= 0; i--) {
    const e = a.filteredEvents[i];
    if (stFilter !== 'ALL' && e.estado !== stFilter) continue;
    if (search) {
      const hay = pkNormKey(`${e.pedido} ${e.pickerName} ${e.comercio} ${e.items_summary} ${e.comentarios} ${e.courier}`);
      if (!hay.includes(search)) continue;
    }
    filtered.push(e);
  }

  const distinctStatuses = Array.from(new Set(a.filteredEvents.map(e => e.estado))).sort();
  const totalPages = Math.max(1, Math.ceil(filtered.length / pkState.eventsPageSize));
  if (pkState.eventsPage > totalPages) pkState.eventsPage = totalPages;
  const startIdx = (pkState.eventsPage - 1) * pkState.eventsPageSize;
  const pageRows = filtered.slice(startIdx, startIdx + pkState.eventsPageSize);

  return `
    <div class="pk-card">
      <div class="pk-card-header">
        <div>
          <h3 class="pk-card-title"><i class="ri-history-line"></i> Auditoría Granular de Escaneos (${pkFmtInt(filtered.length)} eventos)</h3>
          <p class="pk-card-subtitle">Haz clic en cualquier folio para reconstruir su línea de tiempo completa segundo a segundo</p>
        </div>
        <div class="pk-table-toolbar">
          <select class="pk-select" onchange="window.pkSetEventsStatus(this.value)">
            <option value="ALL">Todos los estados</option>
            ${distinctStatuses.map(st => `<option value="${pkEscape(st)}" ${stFilter === st ? 'selected' : ''}>${pkEscape(st)}</option>`).join('')}
          </select>
          <input type="search" class="pk-input" placeholder="Buscar folio, SKU, operario, comentario..." value="${pkEscape(pkState.eventsSearch)}" oninput="window.pkSetSearch('eventsSearch', this.value)" style="min-width: 260px;">
          ${pkPdfBtn('ev_audit')}
        </div>
      </div>

      <div class="pk-table-wrap">
        <table class="pk-table">
          <thead>
            <tr>
              <th>Fecha y Hora (CL)</th>
              <th>Operario</th>
              <th>Folio</th>
              <th>Comercio</th>
              <th>Estado</th>
              <th>Sucursal</th>
              <th>Agenda / Courier</th>
              <th>Ítems / Comentario</th>
            </tr>
          </thead>
          <tbody>
            ${pageRows.length === 0 ? `<tr><td colspan="8" style="text-align:center;padding:1.5rem;color:var(--color-text-muted);">Sin eventos para la búsqueda actual.</td></tr>` : pageRows.map(e => {
              const stClass = e.isCompleted ? 'pk-pill-success' : (e.isObs || e.isAnulacion ? 'pk-pill-danger' : (e.estadoUp === 'PARCIAL' ? 'pk-pill-primary' : 'pk-pill-neutral'));
              return `
                <tr>
                  <td class="pk-mono" style="white-space:nowrap;">${pkFmtShortDate(e.ymd)} ${e.hhmmss}</td>
                  <td><strong style="cursor:pointer;" onclick="window.pkOpenOperatorModal('${pkEscape(e.pickerNorm)}')">${pkEscape(e.pickerName)}</strong></td>
                  <td><span class="pk-folio-link pk-mono" onclick="window.pkOpenOrderTimeline('${pkEscape(e.pedido)}')">${pkEscape(e.pedido)}</span></td>
                  <td>${pkEscape(e.comercio)}</td>
                  <td><span class="pk-pill ${stClass}">${pkEscape(e.estado)}</span></td>
                  <td>${pkEscape(e.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
                  <td style="font-size:0.74rem;">${pkEscape(e.agenda)} <span style="color:var(--color-text-muted);">· ${pkEscape(e.courier)}</span></td>
                  <td style="max-width:340px;font-size:0.73rem;">
                    ${e.items_summary ? `<div style="color:var(--color-text-main);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${pkEscape(e.items_summary)}">${pkEscape(e.items_summary)}</div>` : ''}
                    ${e.comentarios ? `<div style="color:var(--color-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${pkEscape(e.comentarios)}">${pkEscape(e.comentarios)}</div>` : ''}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>

      <div class="pk-pagination">
        <span>Mostrando ${filtered.length === 0 ? 0 : startIdx + 1}–${Math.min(filtered.length, startIdx + pkState.eventsPageSize)} de ${pkFmtInt(filtered.length)} eventos</span>
        <div style="display:flex;gap:0.4rem;align-items:center;">
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkSetEventsPage(${pkState.eventsPage - 1})" ${pkState.eventsPage <= 1 ? 'disabled' : ''}>Anterior</button>
          <span>Página <strong>${pkState.eventsPage}</strong> / ${totalPages}</span>
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkSetEventsPage(${pkState.eventsPage + 1})" ${pkState.eventsPage >= totalPages ? 'disabled' : ''}>Siguiente</button>
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// MONTADO DE GRÁFICOS POR TAB ACTIVO
// ============================================================================

function pkMountActiveCharts() {
  pkDestroyAllCharts();
  const a = pkState.analytics;
  if (!a) return;
  const c = pkChartColors();

  if (pkState.activeTab === 'overview') {
    // 1. Tendencia diaria
    const labels = a.dailySeries.map(d => pkFmtShortDate(d.ymd));
    pkRenderChart('pk-chart-daily-trend', {
      type: 'bar',
      data: {
        labels,
        datasets: [
          {
            label: 'Pedidos completados',
            data: a.dailySeries.map(d => d.orders),
            backgroundColor: 'rgba(37, 99, 235, 0.78)',
            borderRadius: 6,
            yAxisID: 'y'
          },
          {
            type: 'line',
            label: 'Unidades preparadas',
            data: a.dailySeries.map(d => d.units),
            borderColor: '#7c3aed',
            backgroundColor: 'rgba(124, 58, 237, 0.14)',
            tension: 0.3,
            fill: true,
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
          legend: { labels: { color: c.text, font: { size: 11, weight: '600' } } }
        },
        scales: {
          x: { ticks: { color: c.text }, grid: { display: false } },
          y: { position: 'left', beginAtZero: true, ticks: { color: c.text }, grid: { color: c.grid }, title: { display: true, text: 'Pedidos', color: c.text, font: { size: 11 } } },
          y1: { position: 'right', beginAtZero: true, ticks: { color: '#7c3aed' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Unidades', color: '#7c3aed', font: { size: 11 } } }
        }
      }
    });

    // 2. Mix de agendas
    const topAg = a.agendasList.slice(0, 8);
    const agColors = ['#2563eb', '#7c3aed', '#10b981', '#f59e0b', '#0891b2', '#ec4899', '#ef4444', '#64748b'];
    pkRenderChart('pk-chart-agendas', {
      type: 'doughnut',
      data: {
        labels: topAg.map(x => `${x.agenda} (${pkFmtInt(x.orders)})`),
        datasets: [{
          data: topAg.map(x => x.orders),
          backgroundColor: agColors,
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: {
          legend: { position: 'right', labels: { color: c.text, boxWidth: 12, font: { size: 11 } } }
        }
      }
    });
  } else if (pkState.activeTab === 'operators') {
    const ops = [...a.operatorsList].sort((x, y) => y.completedOrders - x.completedOrders).slice(0, 12);
    const shortLabels = ops.map(o => o.displayName.length > 18 ? o.displayName.slice(0, 17) + '…' : o.displayName);

    pkRenderChart('pk-chart-op-productivity', {
      type: 'bar',
      data: {
        labels: shortLabels,
        datasets: [
          {
            label: 'Pedidos completados',
            data: ops.map(o => o.completedOrders),
            backgroundColor: 'rgba(37, 99, 235, 0.8)',
            borderRadius: 5,
            yAxisID: 'y'
          },
          {
            type: 'line',
            label: 'Ped/h Activa',
            data: ops.map(o => Number(o.ordersPerActiveHour.toFixed(1))),
            borderColor: '#10b981',
            backgroundColor: '#10b981',
            tension: 0.25,
            pointRadius: 4,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: c.text, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: c.text, font: { size: 10 } }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: c.text }, grid: { color: c.grid }, title: { display: true, text: 'Pedidos', color: c.text, font: { size: 10 } } },
          y1: { position: 'right', beginAtZero: true, ticks: { color: '#10b981' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Ped/h Activa', color: '#10b981', font: { size: 10 } } }
        }
      }
    });

    pkRenderChart('pk-chart-op-time', {
      type: 'bar',
      data: {
        labels: shortLabels,
        datasets: [
          {
            label: 'Horas activas',
            data: ops.map(o => Number((o.totalActiveSec / 3600).toFixed(2))),
            backgroundColor: 'rgba(16, 185, 129, 0.82)',
            borderRadius: 4
          },
          {
            label: `Tiempo muerto (≥${pkState.idleThresholdMin}m)`,
            data: ops.map(o => Number((o.totalIdleSec / 3600).toFixed(2))),
            backgroundColor: 'rgba(245, 158, 11, 0.82)',
            borderRadius: 4
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { labels: { color: c.text, font: { size: 11 } } } },
        scales: {
          x: { stacked: true, ticks: { color: c.text, font: { size: 10 } }, grid: { display: false } },
          y: { stacked: true, beginAtZero: true, ticks: { color: c.text }, grid: { color: c.grid }, title: { display: true, text: 'Horas', color: c.text, font: { size: 10 } } }
        }
      }
    });
  } else if (pkState.activeTab === 'schedules') {
    const activeHours = a.hourlyCurve.filter(h => h.orders > 0 || h.scans > 0 || (h.hour >= 9 && h.hour <= 20));
    pkRenderChart('pk-chart-hourly-curve', {
      type: 'bar',
      data: {
        labels: activeHours.map(h => h.label),
        datasets: [
          {
            label: 'Pedidos completados',
            data: activeHours.map(h => h.orders),
            backgroundColor: 'rgba(37, 99, 235, 0.78)',
            borderRadius: 5,
            yAxisID: 'y'
          },
          {
            type: 'line',
            label: 'Pickers activos (prom.)',
            data: activeHours.map(h => Number(h.avgPickers.toFixed(1))),
            borderColor: '#f59e0b',
            backgroundColor: '#f59e0b',
            tension: 0.3,
            pointRadius: 3.5,
            yAxisID: 'y1'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: { legend: { labels: { color: c.text, font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: c.text, font: { size: 10 } }, grid: { display: false } },
          y: { beginAtZero: true, ticks: { color: c.text }, grid: { color: c.grid }, title: { display: true, text: 'Pedidos', color: c.text, font: { size: 10 } } },
          y1: { position: 'right', beginAtZero: true, ticks: { color: '#f59e0b' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Pickers prom.', color: '#f59e0b', font: { size: 10 } } }
        }
      }
    });
  }
}

function pkRenderView() {
  const container = document.getElementById('app-content');
  if (!container) return;

  if (pkState.isLoading && !pkState.analytics) {
    container.innerHTML = `
      <div class="pk-wrapper">
        <div class="pk-loading-box">
          <div class="pk-spinner"></div>
          <div style="font-weight:700;color:var(--color-text-main);font-size:0.98rem;">Cargando KPIs del Sistema Picker…</div>
          <div style="font-size:0.8rem;">Sincronizando escaneos, jornadas, metadatos de pedidos y cola en vivo (${pkFmtShortDate(pkState.dateFrom)} – ${pkFmtShortDate(pkState.dateTo)})</div>
        </div>
      </div>
    `;
    return;
  }

  pkGanttTooltips = [];
  let bodyHtml = '';
  if (pkState.activeTab === 'overview') bodyHtml = pkRenderOverviewTab();
  else if (pkState.activeTab === 'operators') bodyHtml = pkRenderOperatorsTab();
  else if (pkState.activeTab === 'schedules') bodyHtml = pkRenderSchedulesTab();
  else if (pkState.activeTab === 'quality') bodyHtml = pkRenderQualityTab();
  else if (pkState.activeTab === 'live_queue') bodyHtml = pkRenderLiveQueueTab();
  else if (pkState.activeTab === 'events') bodyHtml = pkRenderEventsTab();

  container.innerHTML = `
    <div class="pk-wrapper">
      ${pkRenderHeaderHtml()}
      ${pkRenderTabsHtml()}
      ${bodyHtml}
    </div>
  `;

  requestAnimationFrame(() => pkMountActiveCharts());
}

// ============================================================================
// MODALES DE DETALLE: EXPEDIENTE DE OPERARIO & TRAZA DE PEDIDO
// ============================================================================

window.pkCloseModal = function() {
  const el = document.getElementById('pk-detail-modal-backdrop');
  if (el) el.remove();
};

window.pkOpenOperatorModal = function(opNorm) {
  const a = pkState.analytics;
  if (!a) return;
  const op = a.operatorsList.find(o => o.norm === opNorm);
  if (!op) return;

  window.pkCloseModal();
  const teamRate = a.kpis.ordersPerActiveHour || 1;
  const rateVsTeam = ((op.ordersPerActiveHour - teamRate) / teamRate) * 100;
  const effVsTeam = op.efficiencyPct - a.kpis.teamEfficiencyPct;

  const modal = document.createElement('div');
  modal.id = 'pk-detail-modal-backdrop';
  modal.className = 'pk-modal-backdrop';
  modal.onclick = (e) => { if (e.target === modal) window.pkCloseModal(); };

  modal.innerHTML = `
    <div class="pk-modal-dialog">
      <div class="pk-modal-header">
        <div class="pk-user-cell">
          <span class="pk-avatar" style="width:40px;height:40px;font-size:0.9rem;background:${pkGetAvatarColor(op.displayName)};">${pkEscape(pkGetInitials(op.displayName))}</span>
          <div>
            <h3 style="margin:0;font-size:1.08rem;">${pkEscape(op.displayName)}</h3>
            <div class="pk-user-meta">
              <span class="pk-pill ${op.role === 'admin' ? 'pk-pill-accent' : 'pk-pill-primary'}">${op.role === 'admin' ? 'Admin' : 'Picker'}</span>
              <span>${pkEscape(op.mainSucursal)}</span>
              <span>· ${op.daysActive} días activos (${pkFmtShortDate(pkState.dateFrom)} – ${pkFmtShortDate(pkState.dateTo)})</span>
            </div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:0.45rem;">
          <button type="button" class="pk-btn pk-btn-sm pk-btn-danger" onclick="window.pkExportPdfOperator('${pkEscape(op.norm)}')">
            <i class="ri-file-pdf-2-line"></i> Descargar PDF
          </button>
          <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkOpenUserInCalendar('${pkEscape(op.norm)}')">
            <i class="ri-calendar-2-line"></i> Ver en Calendario
          </button>
          <button type="button" class="pk-modal-close" onclick="window.pkCloseModal()" aria-label="Cerrar"><i class="ri-close-line"></i></button>
        </div>
      </div>

      <div class="pk-modal-body">
        <div class="pk-segment-grid">
          <div class="pk-segment-box">
            <div class="pk-segment-title">Pedidos / Unidades</div>
            <div class="pk-segment-val">${pkFmtInt(op.completedOrders)} <span style="font-size:0.8rem;color:var(--color-text-muted);">/ ${pkFmtInt(op.units)} u.</span></div>
            <div class="pk-segment-sub">${pkFmtDec(op.sharePct, 1)}% del equipo · ${pkFmtDec(op.avgUnitsPerOrder, 1)} unid/ped</div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Ritmo Efectivo vs Equipo</div>
            <div class="pk-segment-val">${pkFmtDec(op.ordersPerActiveHour, 1)} ped/h</div>
            <div class="pk-segment-sub" style="color:${rateVsTeam >= 0 ? '#059669' : '#dc2626'};font-weight:700;">${rateVsTeam >= 0 ? '+' : ''}${pkFmtDec(rateVsTeam, 1)}% vs promedio (${pkFmtDec(teamRate, 1)})</div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Tiempo Activo / Muerto</div>
            <div class="pk-segment-val">${pkFmtDec(op.efficiencyPct, 0)}% <span style="font-size:0.8rem;color:var(--color-text-muted);">activo</span></div>
            <div class="pk-segment-sub">Act: ${pkFmtHours(op.totalActiveSec)} · Muerto: ${pkFmtHours(op.totalIdleSec)} (${effVsTeam >= 0 ? '+' : ''}${pkFmtDec(effVsTeam, 1)} pp vs eq.)</div>
          </div>
          <div class="pk-segment-box">
            <div class="pk-segment-title">Calidad &amp; Horario</div>
            <div class="pk-segment-val">${pkFmtDec(op.firstPassPct, 1)}%</div>
            <div class="pk-segment-sub">Prom: ${pkFmtMinuteOfDay(op.avgStartMin)} – ${pkFmtMinuteOfDay(op.avgEndMin)} · Ciclo: ${op.medianMultiItemCycleSec ? pkFmtDurationSec(op.medianMultiItemCycleSec) : '—'}</div>
          </div>
        </div>

        <div class="pk-grid-2">
          <div>
            <h4 style="font-size:0.84rem;margin:0 0 0.5rem;">Comercios más preparados</h4>
            <div style="display:flex;flex-wrap:wrap;gap:0.4rem;">
              ${op.topCommerces.map(([name, cnt]) => `<span class="pk-pill pk-pill-neutral"><strong>${pkEscape(name)}</strong>: ${pkFmtInt(cnt)}</span>`).join('') || '<span style="color:var(--color-text-muted);font-size:0.78rem;">Sin datos</span>'}
            </div>
          </div>
          <div>
            <h4 style="font-size:0.84rem;margin:0 0 0.5rem;">Agendas atendidas</h4>
            <div style="display:flex;flex-wrap:wrap;gap:0.4rem;">
              ${op.topAgendas.map(([name, cnt]) => `<span class="pk-pill pk-pill-primary"><strong>${pkEscape(name)}</strong>: ${pkFmtInt(cnt)}</span>`).join('') || '<span style="color:var(--color-text-muted);font-size:0.78rem;">Sin datos</span>'}
            </div>
          </div>
        </div>

        <div>
          <h4 style="font-size:0.86rem;margin:0 0 0.5rem;"><i class="ri-calendar-event-line"></i> Desglose Diario de Jornadas</h4>
          <div class="pk-table-wrap">
            <table class="pk-table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Inicio – Fin</th>
                  <th class="num">Pedidos</th>
                  <th class="num">Unidades</th>
                  <th class="num">Ped/h Act.</th>
                  <th class="num">T. Activo</th>
                  <th class="num">T. Muerto</th>
                  <th class="num">Pausas</th>
                  <th class="num">% Activo</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                ${op.dailyBreakdown.map(d => `
                  <tr>
                    <td class="pk-mono">${pkEscape(pkFmtFullDate(d.ymd))}</td>
                    <td class="pk-mono">${d.firstHhmm} – ${d.lastHhmm}</td>
                    <td class="num"><strong>${pkFmtInt(d.completedOrders)}</strong></td>
                    <td class="num">${pkFmtInt(d.units)}</td>
                    <td class="num">${d.ordersPerActiveHour !== null ? pkFmtDec(d.ordersPerActiveHour, 1) : '—'}</td>
                    <td class="num">${pkFmtDurationMin(d.activeSec / 60)}</td>
                    <td class="num">${pkFmtDurationMin(d.idleSec / 60)}</td>
                    <td class="num">${d.idleGapsCount}</td>
                    <td class="num"><strong>${pkFmtDec(d.efficiencyPct, 0)}%</strong></td>
                    <td><button type="button" class="pk-btn pk-btn-sm" onclick="window.pkJumpToGanttDay('${d.ymd}')">Ver Gantt</button></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        ${op.idleGaps.length > 0 ? `
          <div>
            <h4 style="font-size:0.86rem;margin:0 0 0.5rem;"><i class="ri-pause-circle-line"></i> Tiempos Muertos Detectados (${op.idleGaps.length})</h4>
            <div class="pk-table-wrap">
              <table class="pk-table">
                <thead>
                  <tr><th>Fecha</th><th>Brecha</th><th class="num">Duración</th><th>Tipo</th><th>Antes → Después</th></tr>
                </thead>
                <tbody>
                  ${op.idleGaps.slice(0, 25).map(g => `
                    <tr>
                      <td class="pk-mono">${pkFmtShortDate(g.ymd)}</td>
                      <td class="pk-mono">${g.startHhmm} → ${g.endHhmm}</td>
                      <td class="num"><strong>${pkFmtDurationMin(g.durationMin)}</strong></td>
                      <td><span class="pk-pill ${g.category.pill}">${pkEscape(g.category.label)}</span></td>
                      <td class="pk-mono" style="font-size:0.74rem;">${pkEscape(g.prevOrder)} → ${pkEscape(g.nextOrder)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;

  document.body.appendChild(modal);
};

window.pkOpenOrderTimeline = async function(rawPedido) {
  const cleanPedido = String(rawPedido || '').trim();
  if (!cleanPedido) return;
  window.pkCloseModal();

  const modal = document.createElement('div');
  modal.id = 'pk-detail-modal-backdrop';
  modal.className = 'pk-modal-backdrop';
  modal.onclick = (e) => { if (e.target === modal) window.pkCloseModal(); };

  modal.innerHTML = `
    <div class="pk-modal-dialog" style="max-width: 820px;">
      <div class="pk-modal-header">
        <div>
          <h3 style="margin:0;font-size:1.05rem;" class="pk-mono"><i class="ri-route-line" style="color:var(--color-primary);"></i> Traza de Pedido en Picker: ${pkEscape(cleanPedido)}</h3>
          <div style="font-size:0.75rem;color:var(--color-text-muted);">Consultando historial completo de escaneos y eventos…</div>
        </div>
        <button type="button" class="pk-modal-close" onclick="window.pkCloseModal()" aria-label="Cerrar"><i class="ri-close-line"></i></button>
      </div>
      <div class="pk-modal-body" id="pk-order-timeline-body">
        <div class="pk-loading-box" style="border:none;padding:1.5rem;"><div class="pk-spinner"></div></div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  try {
    const client = pkGetPickerClient();
    const norm = pkNormOrder(cleanPedido);
    const variants = Array.from(new Set([cleanPedido, norm, '#' + norm]));
    const { data, error } = await client
      .from('history_logs')
      .select('id, created_at, sucursal, pedido, estado, items_summary, comentarios, agenda, courier, picker')
      .in('pedido', variants)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw error;

    const rows = data || [];
    const meta = pkState.analytics?.ordersMap?.get(norm)?.meta
      || pkState.rawOrdersMetaMap.get(norm)
      || null;

    const bodyEl = document.getElementById('pk-order-timeline-body');
    if (!bodyEl) return;

    const queuedStr = meta?.queued_at ? `${pkGetChileParts(meta.queued_at)?.ymd} ${pkGetChileParts(meta.queued_at)?.hhmmss}` : '—';
    let prevMs = null;

    bodyEl.innerHTML = `
      <div class="pk-segment-grid">
        <div class="pk-segment-box">
          <div class="pk-segment-title">Comercio / Sucursal</div>
          <div style="font-weight:700;font-size:0.9rem;">${pkEscape(meta?.comercio || 'Sin comercio')}</div>
          <div class="pk-segment-sub">${pkEscape(meta?.sucursal || rows[0]?.sucursal || '—')}</div>
        </div>
        <div class="pk-segment-box">
          <div class="pk-segment-title">Ingreso a Picker</div>
          <div class="pk-mono" style="font-weight:700;font-size:0.86rem;">${pkEscape(queuedStr)}</div>
          <div class="pk-segment-sub">${meta ? `${meta.total_units} unid. · ${meta.total_lines} SKUs` : `${rows.length} eventos registrados`}</div>
        </div>
        <div class="pk-segment-box" style="justify-content:center;gap:0.4rem;">
          <button type="button" class="pk-btn pk-btn-danger pk-btn-sm" onclick="window.pkExportPdfOrderTimeline('${pkEscape(cleanPedido)}')">
            <i class="ri-file-pdf-2-line"></i> Descargar PDF Traza
          </button>
          <button type="button" class="pk-btn pk-btn-primary pk-btn-sm" onclick="window.pkJumpToWmsOrder('${pkEscape(norm)}')">
            <i class="ri-external-link-line"></i> Buscar en Gestor de Pedidos
          </button>
        </div>
      </div>

      ${rows.length === 0 ? `<div class="pk-empty-box" style="padding:1.5rem;">Este pedido aún no tiene eventos de escaneo registrados en history_logs.</div>` : `
        <div class="pk-table-wrap">
          <table class="pk-table">
            <thead>
              <tr>
                <th>Hora (CL)</th>
                <th class="num">Δ Paso</th>
                <th>Estado</th>
                <th>Operario</th>
                <th>Ítems / Comentario</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(r => {
                const ch = pkGetChileParts(r.created_at);
                const delta = (prevMs !== null && ch) ? pkFmtDurationSec((ch.ms - prevMs) / 1000) : 'Inicio';
                if (ch) prevMs = ch.ms;
                const stUp = String(r.estado || '').toUpperCase();
                const stCls = PK_COMPLETED_STATUSES.has(stUp) ? 'pk-pill-success' : (stUp.includes('OBS') ? 'pk-pill-danger' : 'pk-pill-primary');
                return `
                  <tr>
                    <td class="pk-mono" style="white-space:nowrap;">${ch ? `${pkFmtShortDate(ch.ymd)} ${ch.hhmmss}` : '—'}</td>
                    <td class="num pk-mono" style="color:var(--color-text-muted);">${delta}</td>
                    <td><span class="pk-pill ${stCls}">${pkEscape(r.estado)}</span></td>
                    <td><strong>${pkEscape(r.picker || '-')}</strong></td>
                    <td style="font-size:0.74rem;">
                      ${r.items_summary ? `<div>${pkEscape(r.items_summary)}</div>` : ''}
                      ${r.comentarios ? `<div style="color:var(--color-text-muted);">${pkEscape(r.comentarios)}</div>` : ''}
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `}
    `;
  } catch (err) {
    const bodyEl = document.getElementById('pk-order-timeline-body');
    if (bodyEl) bodyEl.innerHTML = `<div style="color:var(--color-danger);padding:1rem;">Error cargando traza: ${pkEscape(err?.message || 'Error desconocido')}</div>`;
  }
};

// ============================================================================
// EXPORTACIÓN A EXCEL MULTI-HOJA (.XLSX)
// ============================================================================

window.pkExportExcel = function() {
  if (typeof XLSX === 'undefined') {
    if (typeof Swal !== 'undefined') {
      Swal.fire('Librería no lista', 'SheetJS aún está cargando. Intenta en unos segundos.', 'info');
    }
    return;
  }
  const a = pkState.analytics;
  if (!a) return;

  const wb = XLSX.utils.book_new();
  const { kpis } = a;

  // Hoja 1: Resumen Ejecutivo
  const summarySheet = [
    ['Métrica', 'Valor'],
    ['Período analizado', `${pkState.dateFrom} a ${pkState.dateTo}`],
    ['Sucursal filtrada', pkState.sucursal],
    ['Umbral tiempo muerto (min)', pkState.idleThresholdMin],
    ['Pedidos completados', kpis.completedOrders],
    ['Unidades pickeadas', kpis.totalUnits],
    ['Líneas SKU', kpis.totalLines],
    ['Promedio unidades/pedido', Number(kpis.avgUnitsPerOrder.toFixed(2))],
    ['Total eventos/escaneos', kpis.totalScans],
    ['Operarios activos', kpis.activeOperatorsCount],
    ['Horas activas totales', Number(kpis.teamActiveHours.toFixed(2))],
    ['Horas tiempo muerto totales', Number(kpis.teamIdleHours.toFixed(2))],
    ['% Aprovechamiento jornada', Number(kpis.teamEfficiencyPct.toFixed(1))],
    ['Ritmo efectivo (Pedidos / hora activa)', Number(kpis.ordersPerActiveHour.toFixed(2))],
    ['Ritmo efectivo (Unidades / hora activa)', Number(kpis.unitsPerActiveHour.toFixed(2))],
    ['Lead time mediano en cola (min)', kpis.medianQueueLeadTimeMin ? Number(kpis.medianQueueLeadTimeMin.toFixed(1)) : 'N/A'],
    ['Ciclo mediano multi-ítem (seg)', kpis.medianMultiItemCycleSec ? Number(kpis.medianMultiItemCycleSec.toFixed(1)) : 'N/A'],
    ['% Calidad First-Pass', Number(kpis.firstPassYieldPct.toFixed(2))],
    ['Completados Asistidos', kpis.assistedCount],
    ['Anulaciones de escaneo', kpis.anulacionCount],
    ['Pendientes con Obs', kpis.obsCount],
    ['Retiros entregados en sucursal', kpis.pickupsDelivered],
    ['Reposiciones internas completadas', kpis.stockRequestsCompleted]
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(summarySheet), 'Resumen KPIs');

  // Hoja 2: Rendimiento por Usuario
  const opsRows = a.operatorsList.map(o => ({
    Operario: o.displayName,
    Rol: o.role,
    Sucursal_Principal: o.mainSucursal,
    Dias_Activos: o.daysActive,
    Pedidos_Completados: o.completedOrders,
    Participacion_Pct: Number(o.sharePct.toFixed(1)),
    Unidades: o.units,
    Unid_Por_Pedido: Number(o.avgUnitsPerOrder.toFixed(2)),
    Escaneos: o.scans,
    Pedidos_Hora_Activa: Number(o.ordersPerActiveHour.toFixed(2)),
    Unidades_Hora_Activa: Number(o.unitsPerActiveHour.toFixed(2)),
    Ciclo_MultiItem_Med_Seg: o.medianMultiItemCycleSec ? Number(o.medianMultiItemCycleSec.toFixed(1)) : '',
    Hora_Inicio_Prom: pkFmtMinuteOfDay(o.avgStartMin),
    Hora_Fin_Prom: pkFmtMinuteOfDay(o.avgEndMin),
    Horas_Activas: Number((o.totalActiveSec / 3600).toFixed(2)),
    Horas_Tiempo_Muerto: Number((o.totalIdleSec / 3600).toFixed(2)),
    Pausas_Detectadas: o.idleGapsCount,
    Aprovechamiento_Pct: Number(o.efficiencyPct.toFixed(1)),
    Calidad_FirstPass_Pct: Number(o.firstPassPct.toFixed(1)),
    Retiros_Entregados: o.pickupsDelivered,
    Reposiciones_Stock: o.stockRequestsDone
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(opsRows), 'Rendimiento Usuarios');

  // Hoja 3: Tiempos Muertos
  const gapsRows = a.allIdleGaps.map(g => ({
    Fecha: g.ymd,
    Operario: g.pickerName,
    Sucursal: g.sucursal,
    Inicio: g.startHhmm,
    Fin: g.endHhmm,
    Duracion_Min: Number(g.durationMin.toFixed(1)),
    Clasificacion: g.category.label,
    Pedido_Anterior: g.prevOrder,
    Pedido_Siguiente: g.nextOrder
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(gapsRows.length ? gapsRows : [{ Info: 'Sin tiempos muertos detectados' }]), 'Tiempos Muertos');

  // Hoja 4: Análisis por Comercio
  const comRows = a.commercesList.map(c => ({
    Comercio: c.comercio,
    Sucursal: c.mainSucursal,
    Pedidos: c.orders,
    Participacion_Pct: Number(c.sharePct.toFixed(1)),
    Unidades: c.units,
    Unid_Por_Pedido: Number(c.avgUnits.toFixed(2)),
    SKUs_Por_Pedido: Number(c.avgLines.toFixed(2)),
    Lead_Cola_Med_Min: c.medianLeadMin ? Number(c.medianLeadMin.toFixed(1)) : '',
    Ciclo_MultiItem_Med_Seg: c.medianCycleSec ? Number(c.medianCycleSec.toFixed(1)) : '',
    Incidencias: c.issues,
    Tasa_Incidencia_Pct: Number(c.issueRatePct.toFixed(1))
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(comRows), 'Analisis Comercios');

  // Hoja 5: Calendario Diario por Usuario (Pedidos por día, 0 = sin actividad)
  const calDays = pkEnumerateYmdRange(pkState.dateFrom, pkState.dateTo);
  const { list: calUsers } = pkBuildAllCalendarUsers(a);
  const calMatrixRows = calUsers.map(u => {
    const dayMap = new Map((u.dailyBreakdown || []).map(d => [d.ymd, d.completedOrders]));
    const row = { Operario: u.displayName, Rol: u.role, Total_Pedidos: u.completedOrders };
    let sinActLv = 0;
    for (const ymd of calDays) {
      const cnt = dayMap.get(ymd) || 0;
      row[ymd] = cnt;
      if (cnt === 0 && pkGetDowFromYmd(ymd) < 5) sinActLv++;
    }
    row.Dias_Habiles_Sin_Actividad = sinActLv;
    return row;
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(calMatrixRows.length ? calMatrixRows : [{ Info: 'Sin datos' }]), 'Calendario Usuarios');

  // Hoja 6: Cola Activa
  const queueRows = a.liveQueue.allOrders.map(q => ({
    Folio: q.order_number,
    Estado: q.sheet_status,
    Sucursal: q.sucursal,
    Comercio: q.comercio,
    Agenda: q.agenda,
    Urgente: q.is_priority ? 'SI' : 'NO',
    Unidades: q.units,
    Lineas_SKU: q.lines,
    Antiguedad_Horas: Number(q.ageHours.toFixed(1)),
    Observacion: q.observation
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(queueRows), 'Cola Activa');

  const filename = `Stocka_KPIs_Picker_${pkState.dateFrom}_a_${pkState.dateTo}.xlsx`;
  XLSX.writeFile(wb, filename);
};

// ============================================================================
// CONTROLADORES DE INTERACCIÓN GLOBAL (EXPUESTOS EN window)
// ============================================================================

window.pkRefreshData = async function(forceRefresh = false) {
  pkState.isLoading = true;
  pkRenderView();
  try {
    await pkLoadRangeData(forceRefresh);
    pkRecomputeAnalytics();
  } catch (err) {
    console.error('[PickerKPIs] Error cargando datos:', err);
    const container = document.getElementById('app-content');
    if (container) {
      container.innerHTML = `
        <div class="pk-wrapper">
          <div class="pk-empty-box">
            <i class="ri-error-warning-line" style="font-size:2rem;color:var(--color-danger);"></i>
            <strong style="color:var(--color-danger);">No se pudieron cargar los KPIs del Sistema Picker</strong>
            <span style="font-size:0.8rem;">${pkEscape(err?.message || 'Error de conexión con Picker DB')}</span>
            <button type="button" class="pk-btn pk-btn-primary" onclick="window.pkRefreshData(true)">Reintentar</button>
          </div>
        </div>
      `;
    }
    pkState.isLoading = false;
    return;
  }
  pkState.isLoading = false;
  pkRenderView();
};

window.pkSelectPreset = function(preset) {
  pkSetPresetDates(preset);
  pkState.selectedGanttDay = '';
  pkState.calendarMonth = (pkState.dateTo || pkChileYmdNow(0)).slice(0, 7);
  pkState.eventsPage = 1;
  window.pkRefreshData(false);
};

window.pkApplyCustomDates = function() {
  const fromEl = document.getElementById('pk-date-from');
  const toEl = document.getElementById('pk-date-to');
  if (!fromEl || !toEl || !fromEl.value || !toEl.value) return;
  let f = fromEl.value;
  let t = toEl.value;
  if (f > t) { const tmp = f; f = t; t = tmp; }
  pkState.preset = 'custom';
  pkState.dateFrom = f;
  pkState.dateTo = t;
  pkState.selectedGanttDay = '';
  pkState.calendarMonth = t.slice(0, 7);
  pkState.eventsPage = 1;
  window.pkRefreshData(false);
};

window.pkSetCalendarMode = function(mode) {
  pkState.calendarMode = mode;
  pkRenderView();
};

window.pkSetCalendarUser = function(opNorm) {
  pkState.calendarUser = opNorm;
  pkRenderView();
};

window.pkStepCalendarMonth = function(delta) {
  const cur = pkState.calendarMonth || (pkState.dateTo || pkChileYmdNow(0)).slice(0, 7);
  pkState.calendarMonth = pkShiftMonth(cur, delta);
  pkRenderView();
};

window.pkLoadFullCalendarMonth = function(ym) {
  const { firstYmd, lastYmd } = pkGetMonthBoundsYmd(ym);
  const today = pkChileYmdNow(0);
  pkState.preset = 'custom';
  pkState.dateFrom = firstYmd;
  pkState.dateTo = lastYmd > today ? today : lastYmd;
  pkState.calendarMonth = ym;
  pkState.selectedGanttDay = '';
  pkState.eventsPage = 1;
  window.pkRefreshData(false);
};

window.pkOpenUserInCalendar = function(opNorm) {
  window.pkCloseModal();
  pkState.activeTab = 'operators';
  pkState.calendarMode = 'monthly';
  if (opNorm) pkState.calendarUser = opNorm;
  pkRenderView();
  requestAnimationFrame(() => {
    const el = document.getElementById('pk-user-calendar-card');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
};

window.pkSetFilter = function(key, value) {
  pkState[key] = value;
  if (key === 'includeAdmins' && !value && pkState.operator !== 'ALL') {
    const ops = pkState.analytics?.availableFilters?.operators || [];
    const sel = ops.find(o => o.norm === pkState.operator);
    if (sel && sel.role === 'admin') pkState.operator = 'ALL';
  }
  pkState.eventsPage = 1;
  pkRecomputeAnalytics();
  pkRenderView();
};

window.pkSwitchTab = function(tabId) {
  pkState.activeTab = tabId;
  pkRenderView();
};

window.pkSelectGanttDay = function(ymd) {
  pkState.selectedGanttDay = ymd;
  pkRenderView();
};

window.pkStepGanttDay = function(delta) {
  const days = pkState.analytics?.availableDays || [];
  const idx = days.indexOf(pkState.selectedGanttDay);
  const next = idx + delta;
  if (next >= 0 && next < days.length) {
    pkState.selectedGanttDay = days[next];
    pkRenderView();
  }
};

window.pkJumpToGanttDay = function(ymd) {
  window.pkCloseModal();
  pkState.selectedGanttDay = ymd;
  pkState.activeTab = 'schedules';
  pkRenderView();
};

window.pkJumpToWmsOrder = function(folio) {
  window.pkCloseModal();
  const ordersNav = document.querySelector('.sidebar .nav-item[data-view="orders_admin"]')
    || document.querySelector('.nav-item[data-view="orders_admin"]');
  if (ordersNav) {
    ordersNav.click();
    setTimeout(() => {
      const inp = document.querySelector('#app-content input[type="search"], #app-content input[placeholder*="Buscar"], #app-content input[id*="search"]');
      if (inp) {
        inp.value = folio;
        inp.focus();
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('keyup', { bubbles: true }));
      }
    }, 450);
  }
};

window.pkSetHeatmapMetric = function(metric) {
  pkState.heatmapMetric = metric;
  pkRenderView();
};

window.pkSetIdleFilter = function(cat) {
  pkState.idleFilterCategory = cat;
  pkRenderView();
};

window.pkSortOperators = function(col) {
  if (pkState.operatorSortBy === col) {
    pkState.operatorSortDir = pkState.operatorSortDir === 'desc' ? 'asc' : 'desc';
  } else {
    pkState.operatorSortBy = col;
    pkState.operatorSortDir = col === 'displayName' ? 'asc' : 'desc';
  }
  pkRenderView();
};

window.pkSortCommerces = function(col) {
  if (pkState.commerceSortBy === col) {
    pkState.commerceSortDir = pkState.commerceSortDir === 'desc' ? 'asc' : 'desc';
  } else {
    pkState.commerceSortBy = col;
    pkState.commerceSortDir = col === 'comercio' ? 'asc' : 'desc';
  }
  pkRenderView();
};

window.pkSetExceptionFilter = function(f) {
  pkState.exceptionFilter = f;
  pkRenderView();
};

window.pkSetQueueFilter = function(key, val) {
  pkState[key] = val;
  pkRenderView();
};

window.pkSetEventsStatus = function(st) {
  pkState.eventsStatusFilter = st;
  pkState.eventsPage = 1;
  pkRenderView();
};

window.pkSetEventsPage = function(p) {
  pkState.eventsPage = Math.max(1, p);
  pkRenderView();
};

let pkSearchTimer = null;
window.pkSetSearch = function(key, val) {
  pkState[key] = val;
  if (key === 'eventsSearch') pkState.eventsPage = 1;
  clearTimeout(pkSearchTimer);
  pkSearchTimer = setTimeout(() => {
    const active = document.activeElement;
    const selStart = active && active.selectionStart;
    pkRenderView();
    // Restaurar foco en el input de búsqueda tras re-render
    const matchingInput = document.querySelector(`#app-content input[oninput*="${key}"]`);
    if (matchingInput) {
      matchingInput.focus();
      if (typeof selStart === 'number') {
        matchingInput.setSelectionRange(selStart, selStart);
      }
    }
  }, 180);
};

// ============================================================================
// PUNTO DE ENTRADA DEL MÓDULO ADMIN
// ============================================================================

window.renderPickerKpisAdmin = async function(options = {}) {
  const viewTitle = document.getElementById('view-title');
  if (viewTitle) {
    viewTitle.textContent = 'KPIs Picking & Packing';
  }

  if (!pkState.dateFrom || !pkState.dateTo) {
    pkSetPresetDates(options.preset || '7d');
  }

  await window.pkRefreshData(Boolean(options.forceRefresh));
};

// Puente seguro hacia el motor de exportación PDF modular (js/picker_kpis_pdf.js)
window.__pkModuleBridge = {
  get state() { return pkState; },
  get analytics() { return pkState.analytics; },
  PK_DAY_NAMES,
  PK_MONTH_NAMES,
  PK_COMPLETED_STATUSES,
  pkEscape,
  pkFmtInt,
  pkFmtDec,
  pkFmtShortDate,
  pkFmtFullDate,
  pkFmtDurationMin,
  pkFmtDurationSec,
  pkFmtHours,
  pkFmtMinuteOfDay,
  pkGetChileParts,
  pkChileYmdNow,
  pkEnumerateYmdRange,
  pkGetDowFromYmd,
  pkGetMonthBoundsYmd,
  pkNormOrder,
  pkGetPickerClient,
  pkBuildAllCalendarUsers
};

// Re-renderizar gráficos si el usuario cambia entre modo claro y oscuro mientras está en la vista
const pkThemeObserver = new MutationObserver(() => {
  if (document.querySelector('.pk-wrapper') && pkState.analytics) {
    pkMountActiveCharts();
  }
});
pkThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
