/**
 * WMS STOCKA — Marcador Flotante Black Friday (Admins + Comercios / Conglomerados)
 * Muestra en tiempo real el total de pedidos desde el jueves 26-11-2026 a las 21:00 hrs (CLT -03:00)
 * y cuántos de esos pedidos ya han sido procesados (Pickeado, Listo para retiro, Despachado y Entregado;
 * excluye "En procesamiento" y "En preparación").
 *
 * - En panel Admin (`role === 'admin'`): muestra el consolidado global de todos los comercios.
 * - En panel Cliente (`role === 'client'`): muestra únicamente los pedidos de los comercios
 *   asociados al usuario (incluyendo todos los comercios del conglomerado/holding asignado).
 * - Oculto para cuentas `observer` o sin comercio asignado.
 */

import supabase from './supabase.js';

const BF_START_ISO = '2026-11-26T21:00:00-03:00';
const BF_START_DATE_FILTER = '2026-11-26';
const BF_START_MS = new Date(BF_START_ISO).getTime();
const BF_LABEL_SINCE = 'Desde Jue 26-11 · 21:00 hrs';
const CLT_OFFSET_MS = -3 * 3600 * 1000;
const DAY_NAMES_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

const STORAGE_KEY_POS = 'wms_bf_counter_pos_v1';
const STORAGE_KEY_MIN = 'wms_bf_counter_min_v1';
const STORAGE_KEY_CLOSED = 'wms_bf_counter_closed_v1';

const PAGE_SIZE = 1000;
const MAX_PAGES = 50;
const FULL_SYNC_INTERVAL_MS = 300000; // 5 min (evita recargas pesadas cada 60s)
const INITIAL_FETCH_DELAY_MS = 3500; // Diferir carga inicial para priorizar Torre de Control
const REALTIME_RENDER_DEBOUNCE_MS = 1500; // Agrupar ráfagas de actualizaciones masivas

const PROCESSED_WMS_STATES = new Set([
  'Pickeado',
  'Listo para retiro',
  'Despachado',
  'Entregado'
]);

const EXCLUDED_WMS_STATES = new Set(['Cancelado', 'Archivado']);

const CANONICAL_CONGLOMERATES = [
  {
    canonicalName: 'BIG BANG',
    aliases: ['BIG BANG', 'BIG BANG SPA', 'HOLDING BIG BANG'],
    children: ['BACK IN TIME', 'DORMILONES', 'RELAJARTE']
  },
  {
    canonicalName: 'SILVER FOX',
    aliases: ['SILVER FOX', 'SILVER FOX SPA', 'HOLDING SILVER FOX'],
    children: ['FORTE MAX', 'MENPRIME']
  }
];

const state = {
  initialized: false,
  isRunning: false,
  isClosed: false,
  mode: null, // 'admin' | 'client'
  assignedComercios: [], // Clean display names for client mode
  companyQueryVariants: [], // Case variants for Supabase .in('comercio', ...)
  companyLowerSet: new Set(), // Fast lowercase lookup for realtime filtering
  conglomerateName: null, // Detected holding/conglomerate name if multi-brand
  selectedScope: 'ALL', // 'ALL' or specific commerce name (client multi-commerce)
  activePanelTab: 'summary', // 'summary' | 'analytics'
  chartMode: 'all', // 'all' | '24h' | 'tod'
  lastComputedStats: null,
  statsDirty: true,
  hasLoadedOrders: false,
  isExpanded: false,
  isMinimized: false,
  isSyncing: false,
  hasError: false,
  realtimeStatus: 'idle',
  ordersMap: new Map(), // id -> minimal order record
  lastFullSyncAt: 0,
  lastTotal: null,
  lastProcessed: null,
  realtimeChannel: null,
  syncTimerId: null,
  tickerTimerId: null,
  renderDebounceId: null,
  deferredInitTimerId: null,
  listenersAbortController: null,
  customPos: null,
  rootEl: null
};

function escapeHtml(str) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('es-CL');
}

function fmtClpCompact(val) {
  const n = Number(val || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000000) return `$${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `$${Math.round(n / 1000)}k`;
  return `$${Math.round(n)}`;
}

function getCltParts(utcMs) {
  const d = new Date(utcMs + CLT_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const dow = d.getUTCDay();
  const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const dayLabel = `${DAY_NAMES_ES[dow]} ${String(day).padStart(2, '0')}`;
  const hourStr = `${String(hour).padStart(2, '0')}:00`;
  const nextHourStr = `${String((hour + 1) % 24).padStart(2, '0')}:00`;
  return { year, month, day, hour, dow, dayKey, dayLabel, hourStr, nextHourStr };
}

function normalizeChannel(row) {
  const raw = String(row.origen || row.external_platform || 'Manual').trim();
  const low = raw.toLowerCase();
  if (low.includes('shopify')) return 'Shopify';
  if (low.includes('mercado') || low.includes('meli')) return 'Mercado Libre';
  if (low.includes('woo')) return 'WooCommerce';
  if (low.includes('falabella')) return 'Falabella';
  if (low.includes('jumpseller')) return 'Jumpseller';
  if (low.includes('paris')) return 'Paris';
  if (low.includes('ripley')) return 'Ripley';
  if (low.includes('walmart')) return 'Walmart';
  if (low.includes('tiendanube')) return 'Tiendanube';
  if (low.includes('punto de venta') || low.includes('pos')) return 'POS';
  if (low.includes('inversa')) return 'Log. Inversa';
  return raw || 'Manual';
}

function isOrderExcluded(row) {
  if (!row) return true;
  const wms = String(row.estado_wms || 'En procesamiento').trim();
  const st = String(row.status || '').trim().toLowerCase();
  if (EXCLUDED_WMS_STATES.has(wms)) return true;
  if (st === 'cancelado' || st === 'anulado' || st === 'archivado' || st === 'cancelled') return true;
  return false;
}

function isOrderWithinWindow(row) {
  if (!row || !row.created_at) return false;
  const ts = new Date(row.created_at).getTime();
  return Number.isFinite(ts) && ts >= BF_START_MS;
}

function isOrderAllowedForUser(row) {
  if (!row) return false;
  if (state.mode === 'admin') return true;
  const commLower = String(row.comercio || '').trim().toLowerCase();
  if (!commLower) return false;
  return state.companyLowerSet.has(commLower);
}

function isOrderInSelectedScope(row) {
  if (state.mode === 'admin' || state.selectedScope === 'ALL') return true;
  return String(row.comercio || '').trim().toLowerCase() === String(state.selectedScope).trim().toLowerCase();
}

/**
 * Resuelve los comercios asociados al usuario cliente (incluyendo conglomerados/holdings)
 * replicando la lógica canónica de js/app.js y billing_mappings.
 */
async function resolveClientCommerces(profile) {
  const rawSources = [
    profile?.comercio,
    window.currentCompany,
    (!profile?.comercio && profile?.company_name) ? profile.company_name : null,
    profile?.custom_company
  ].filter(Boolean);

  const rawTokens = [];
  rawSources.forEach(src => {
    String(src).split(',').forEach(part => {
      const trimmed = part.trim();
      if (trimmed && trimmed.toLowerCase() !== 'no asignado' && trimmed.toLowerCase() !== 'null') {
        rawTokens.push(trimmed);
      }
    });
  });

  if (rawTokens.length === 0) {
    return { assignedComercios: [], companyQueryVariants: [], companyLowerSet: new Set(), conglomerateName: null };
  }

  const assignedMap = new Map(); // UPPER -> displayName
  const variantSet = new Set();
  let detectedConglomerate = null;

  const addVariant = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    variantSet.add(clean);
    variantSet.add(clean.toLowerCase());
    variantSet.add(clean.toUpperCase());
  };

  const addAssigned = (name) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const up = clean.toUpperCase();
    if (!assignedMap.has(up)) {
      assignedMap.set(up, clean);
    }
    addVariant(clean);
  };

  // 1. Expandir conglomerados canónicos si el perfil tiene asignado el nombre del holding
  const unmatchedUpperTokens = [];
  rawTokens.forEach(tok => {
    const up = tok.toUpperCase();
    addVariant(tok);
    let matchedHoldingAlias = false;
    for (const cg of CANONICAL_CONGLOMERATES) {
      if (cg.aliases.includes(up)) {
        matchedHoldingAlias = true;
        detectedConglomerate = cg.canonicalName;
        cg.children.forEach(child => addAssigned(child));
        break;
      }
    }
    if (!matchedHoldingAlias) {
      addAssigned(tok);
      unmatchedUpperTokens.push(up);
    }
  });

  // 2. Consultar billing_mappings solo si algún token podría ser un holding adicional configurado en BD
  try {
    const tokensUpper = Array.from(new Set(rawTokens.map(t => t.toUpperCase())));
    if (tokensUpper.length > 0) {
      const { data: mappings } = await supabase
        .from('billing_mappings')
        .select('comercio_nombre, billing_name');

      if (Array.isArray(mappings) && mappings.length > 0) {
        // Si un token del perfil coincide exactamente con un billing_name de conglomerado, incluir sus hijos
        for (const tokUp of tokensUpper) {
          const childrenFromBilling = mappings
            .filter(m => String(m.billing_name || '').trim().toUpperCase() === tokUp && m.comercio_nombre)
            .map(m => String(m.comercio_nombre).trim())
            .filter(name => name.toUpperCase() !== tokUp);

          if (childrenFromBilling.length > 1) {
            if (!detectedConglomerate) detectedConglomerate = tokUp;
            // Reemplazar el nombre del holding por sus marcas reales si corresponde
            if (assignedMap.has(tokUp)) assignedMap.delete(tokUp);
            childrenFromBilling.forEach(child => addAssigned(child));
          }
        }

        // Detectar nombre de conglomerado si el usuario tiene múltiples marcas ya listadas
        if (!detectedConglomerate && assignedMap.size > 1) {
          const assignedUppers = Array.from(assignedMap.keys());
          for (const cg of CANONICAL_CONGLOMERATES) {
            if (assignedUppers.some(u => cg.children.includes(u))) {
              detectedConglomerate = cg.canonicalName;
              break;
            }
          }
          if (!detectedConglomerate) {
            const firstMatch = mappings.find(m =>
              assignedUppers.includes(String(m.comercio_nombre || '').trim().toUpperCase()) &&
              m.billing_name &&
              !assignedUppers.includes(String(m.billing_name).trim().toUpperCase())
            );
            if (firstMatch?.billing_name) {
              detectedConglomerate = String(firstMatch.billing_name).trim().toUpperCase();
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('[BlackFriday Counter] Aviso consultando billing_mappings:', err);
  }

  // Fallback de nombre de conglomerado si tiene múltiples marcas y company_name definido
  if (!detectedConglomerate && assignedMap.size > 1) {
    const assignedUppers = Array.from(assignedMap.keys());
    for (const cg of CANONICAL_CONGLOMERATES) {
      if (assignedUppers.some(u => cg.children.includes(u))) {
        detectedConglomerate = cg.canonicalName;
        break;
      }
    }
    if (!detectedConglomerate && profile?.company_name) {
      detectedConglomerate = String(profile.company_name).trim();
    }
  }

  const assignedComercios = Array.from(assignedMap.values());
  const companyQueryVariants = Array.from(variantSet);
  const companyLowerSet = new Set(companyQueryVariants.map(v => v.toLowerCase()));

  return {
    assignedComercios,
    companyQueryVariants,
    companyLowerSet,
    conglomerateName: detectedConglomerate
  };
}

function computeStats() {
  const now = Date.now();
  const lastHourCutoff = now - 3600000;
  const last3hCutoff = now - 3 * 3600000;
  const prev3hCutoff = now - 6 * 3600000;

  let totalActive = 0;
  let processed = 0;
  let enProcesamiento = 0;
  let enPreparacion = 0;
  let pickeado = 0;
  let listoParaRetiro = 0;
  let despachado = 0;
  let entregado = 0;
  let incidencia = 0;
  let excludedCount = 0;
  let lastHourCount = 0;
  let last3hCount = 0;
  let prev3hCount = 0;

  const channelCounts = new Map();
  // En modo cliente multi-comercio, el desglose de comercios siempre muestra todas las marcas del conglomerado
  const merchantStats = new Map(); // UPPER -> { name, total, processed }

  // Pre-generar timeline horario continuo en hora Chile (UTC-3) desde BF_START_MS hasta la hora actual
  const startBucketMs = Math.floor((BF_START_MS + CLT_OFFSET_MS) / 3600000) * 3600000 - CLT_OFFSET_MS;
  const currentBucketMs = Math.max(
    startBucketMs,
    Math.floor((now + CLT_OFFSET_MS) / 3600000) * 3600000 - CLT_OFFSET_MS
  );
  const hourlyBuckets = [];
  const bucketIndexByStartMs = new Map();
  const hourlyProfile = Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    hourStr: `${String(h).padStart(2, '0')}:00`,
    slotLabel: `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`,
    shortLabel: `${String(h).padStart(2, '0')}h`,
    total: 0,
    revenue: 0,
    occurrences: 0,
    avgPerDay: 0
  }));
  const dailyMap = new Map();

  for (let bMs = startBucketMs, idx = 0; bMs <= currentBucketMs && idx < 336; bMs += 3600000, idx++) {
    const p = getCltParts(bMs);
    const isCurrentHour = bMs === currentBucketMs;
    const bucket = {
      startMs: bMs,
      dayKey: p.dayKey,
      dayLabel: p.dayLabel,
      hour: p.hour,
      hourStr: p.hourStr,
      slotLabel: `${p.dayLabel} · ${p.hourStr}–${p.nextHourStr}`,
      shortLabel: `${String(p.hour).padStart(2, '0')}h`,
      count: 0,
      revenue: 0,
      isCurrentHour,
      ma3: 0
    };
    hourlyBuckets.push(bucket);
    bucketIndexByStartMs.set(bMs, idx);
    hourlyProfile[p.hour].occurrences++;

    const dEntry = dailyMap.get(p.dayKey) || {
      dayKey: p.dayKey,
      dayLabel: p.dayLabel,
      total: 0,
      revenue: 0,
      hours: 0
    };
    dEntry.hours += isCurrentHour ? Math.max(0.15, (now - bMs) / 3600000) : 1;
    dailyMap.set(p.dayKey, dEntry);
  }

  if (state.mode === 'client' && state.assignedComercios.length > 1) {
    state.assignedComercios.forEach(cName => {
      merchantStats.set(cName.toUpperCase(), { name: cName, total: 0, processed: 0 });
    });
  }

  for (const row of state.ordersMap.values()) {
    if (!isOrderWithinWindow(row)) continue;
    if (!isOrderAllowedForUser(row)) continue;

    const excluded = isOrderExcluded(row);
    const wms = String(row.estado_wms || 'En procesamiento').trim();
    const isProc = !excluded && PROCESSED_WMS_STATES.has(wms);

    // Acumular en tabla de comercios (para clientes multi-comercio, siempre sobre todos sus comercios asociados)
    if (!excluded) {
      const merchRaw = String(row.comercio || 'Sin comercio').trim();
      const merchKey = merchRaw.toUpperCase();
      const mEntry = merchantStats.get(merchKey) || { name: merchRaw, total: 0, processed: 0 };
      mEntry.total++;
      if (isProc) mEntry.processed++;
      merchantStats.set(merchKey, mEntry);
    }

    // Filtrar resto de KPIs por scope seleccionado (cuando cliente multi-comercio elige una marca)
    if (!isOrderInSelectedScope(row)) continue;

    if (excluded) {
      excludedCount++;
      continue;
    }

    totalActive++;
    const createdTs = new Date(row.created_at).getTime();
    const orderVal = Number(row.total_value) > 0 ? Number(row.total_value) : 0;

    if (createdTs >= lastHourCutoff) lastHourCount++;
    if (createdTs >= last3hCutoff) last3hCount++;
    else if (createdTs >= prev3hCutoff) prev3hCount++;

    const bStart = Math.floor((createdTs + CLT_OFFSET_MS) / 3600000) * 3600000 - CLT_OFFSET_MS;
    const bIdx = bucketIndexByStartMs.get(bStart);
    if (bIdx !== undefined) {
      const b = hourlyBuckets[bIdx];
      b.count++;
      b.revenue += orderVal;
      hourlyProfile[b.hour].total++;
      hourlyProfile[b.hour].revenue += orderVal;
      const dEntry = dailyMap.get(b.dayKey);
      if (dEntry) {
        dEntry.total++;
        dEntry.revenue += orderVal;
      }
    }

    if (isProc) {
      processed++;
      if (wms === 'Pickeado') pickeado++;
      else if (wms === 'Listo para retiro') listoParaRetiro++;
      else if (wms === 'Despachado') despachado++;
      else if (wms === 'Entregado') entregado++;
    } else if (wms === 'En preparación') {
      enPreparacion++;
    } else if (wms === 'Incidencia') {
      incidencia++;
    } else {
      enProcesamiento++;
    }

    const ch = normalizeChannel(row);
    channelCounts.set(ch, (channelCounts.get(ch) || 0) + 1);
  }

  // Media móvil de 3 horas para la línea de tendencia (evitando caída artificial en la hora parcial en curso)
  const rolling3hRate = Math.round((last3hCount / 3) * 10) / 10;
  for (let i = 0; i < hourlyBuckets.length; i++) {
    if (hourlyBuckets[i].isCurrentHour) {
      hourlyBuckets[i].ma3 = rolling3hRate;
    } else {
      const wStart = Math.max(0, i - 2);
      let sum = 0;
      for (let j = wStart; j <= i; j++) sum += hourlyBuckets[j].count;
      hourlyBuckets[i].ma3 = Math.round((sum / (i - wStart + 1)) * 10) / 10;
    }
  }

  hourlyProfile.forEach(hp => {
    hp.avgPerDay = hp.occurrences > 0 ? Math.round((hp.total / hp.occurrences) * 10) / 10 : 0;
  });

  const topPeakHours = hourlyBuckets
    .filter(b => b.count > 0)
    .slice()
    .sort((a, b) => b.count - a.count || b.startMs - a.startMs)
    .slice(0, 5);

  const topTimeOfDay = hourlyProfile
    .filter(hp => hp.total > 0)
    .slice()
    .sort((a, b) => b.total - a.total || b.avgPerDay - a.avgPerDay)
    .slice(0, 5);

  const dailyTotals = Array.from(dailyMap.values()).map(d => ({
    ...d,
    avgPerHr: d.hours > 0 ? Math.round((d.total / d.hours) * 10) / 10 : 0
  }));

  const prev3hRate = Math.round((prev3hCount / 3) * 10) / 10;
  let trendPct = 0;
  if (prev3hCount > 0) {
    trendPct = Math.round(((last3hCount - prev3hCount) / prev3hCount) * 100);
  } else if (last3hCount > 0) {
    trendPct = 100;
  }
  const trendDir = trendPct >= 8 ? 'up' : (trendPct <= -8 ? 'down' : 'flat');
  const trendLabel = trendDir === 'up' ? 'Acelerando' : (trendDir === 'down' ? 'Desacelerando' : 'Estable');

  const pctRaw = totalActive > 0 ? (processed / totalActive) * 100 : 0;
  const pctRounded = Math.round(pctRaw);
  const pctDisplay = (pctRaw > 0 && pctRaw < 100)
    ? `${pctRaw.toFixed(1).replace(/\.0$/, '')}%`
    : `${pctRounded}%`;

  const elapsedHours = Math.max(0.25, (now - BF_START_MS) / 3600000);
  const ordersPerHour = totalActive > 0 ? Math.round((totalActive / elapsedHours) * 10) / 10 : 0;

  const channels = Array.from(channelCounts.entries())
    .sort((a, b) => b[1] - a[1]);

  const sortedMerchants = Array.from(merchantStats.values())
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

  const topMerchants = state.mode === 'admin'
    ? sortedMerchants.slice(0, 5)
    : sortedMerchants;

  const pickedAndReady = pickeado + listoParaRetiro;
  const dispatchedAndDelivered = despachado + entregado;

  return {
    totalActive,
    processed,
    enProcesamiento,
    enPreparacion,
    pickeado,
    listoParaRetiro,
    pickedAndReady,
    despachado,
    entregado,
    dispatchedAndDelivered,
    incidencia,
    excludedCount,
    lastHourCount,
    ordersPerHour,
    pctRaw,
    pctRounded,
    pctDisplay,
    channels,
    topMerchants,
    hourlyBuckets,
    hourlyProfile,
    topPeakHours,
    topTimeOfDay,
    dailyTotals,
    trend: {
      recentRate: rolling3hRate,
      prevRate: prev3hRate,
      last3hCount,
      prev3hCount,
      pct: trendPct,
      dir: trendDir,
      label: trendLabel
    }
  };
}

async function resolveSessionContext() {
  const isClientSidebar = Boolean(document.querySelector('[data-sidebar-role="client"]'));

  // Esperar brevemente a que admin.js o app.js pueblen los perfiles globales
  for (let attempt = 0; attempt < 35; attempt++) {
    if (!isClientSidebar && window.currentAdminProfile && window.currentAdminProfile.role === 'admin') {
      return { role: 'admin', profile: window.currentAdminProfile };
    }
    if (isClientSidebar && window.currentUserProfile && window.currentUserProfile.role) {
      return { role: window.currentUserProfile.role, profile: window.currentUserProfile };
    }
    await new Promise(r => setTimeout(r, 200));
  }

  // Fallback directo a Supabase Auth + profiles
  try {
    const { data: sessData } = await supabase.auth.getSession();
    const userId = sessData?.session?.user?.id;
    if (!userId) return null;

    const { data: prof, error } = await supabase
      .from('profiles')
      .select('role, comercio, company_name, full_name')
      .eq('id', userId)
      .single();

    if (error || !prof) return null;
    return { role: prof.role, profile: prof };
  } catch (_) {
    return null;
  }
}

async function fetchAllBlackFridayOrders({ silent = false } = {}) {
  if (state.isSyncing) return;
  if (state.mode === 'client' && state.companyQueryVariants.length === 0) return;

  state.isSyncing = true;
  state.hasError = false;
  if (!silent) updateSyncIndicators();

  try {
    const nextMap = new Map();
    let page = 0;

    while (page < MAX_PAGES) {
      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;

      let query = supabase
        .from('orders')
        .select('id, estado_wms, status, created_at, comercio, origen, external_platform, categoria_entrega, total_value')
        .gte('created_at', BF_START_ISO);

      if (state.mode === 'client') {
        query = query.in('comercio', state.companyQueryVariants);
      }

      const { data, error } = await query
        .order('created_at', { ascending: false })
        .range(from, to);

      if (error) throw error;
      if (!data || data.length === 0) break;

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        if (row && row.id && isOrderAllowedForUser(row)) {
          nextMap.set(String(row.id), row);
        }
      }

      if (data.length < PAGE_SIZE) break;
      page++;
    }

    state.ordersMap = nextMap;
    state.hasLoadedOrders = true;
    state.statsDirty = true;
    state.lastFullSyncAt = Date.now();
    state.hasError = false;
  } catch (err) {
    console.warn('[BlackFriday Counter] Error al sincronizar pedidos:', err);
    state.hasError = true;
  } finally {
    state.isSyncing = false;
    if (state.isRunning) {
      renderStats();
      updateSyncIndicators();
    }
  }
}

function subscribeRealtime() {
  if (state.realtimeChannel || !state.isRunning) return;
  try {
    const channelName = state.mode === 'admin'
      ? 'bf-counter-orders-realtime-admin'
      : 'bf-counter-orders-realtime-client';

    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'orders' },
        (payload) => {
          if (!state.isRunning) return;
          const row = payload?.new;
          if (!row || !row.id) return;
          if (!isOrderWithinWindow(row) || !isOrderAllowedForUser(row)) return;
          state.ordersMap.set(String(row.id), {
            id: row.id,
            estado_wms: row.estado_wms,
            status: row.status,
            created_at: row.created_at,
            comercio: row.comercio,
            origen: row.origen,
            external_platform: row.external_platform,
            categoria_entrega: row.categoria_entrega,
            total_value: row.total_value
          });
          state.statsDirty = true;
          scheduleRender();
        }
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'orders' },
        (payload) => {
          if (!state.isRunning) return;
          const row = payload?.new;
          if (!row || !row.id) return;
          const idKey = String(row.id);
          const alreadyTracked = state.ordersMap.has(idKey);
          const allowedNow = isOrderWithinWindow(row) && isOrderAllowedForUser(row);
          if (!alreadyTracked && !allowedNow) return;

          if (allowedNow) {
            const existing = state.ordersMap.get(idKey);
            const nextEstado = row.estado_wms !== undefined ? row.estado_wms : existing?.estado_wms;
            const nextStatus = row.status !== undefined ? row.status : existing?.status;
            const nextComercio = row.comercio !== undefined ? row.comercio : existing?.comercio;
            const nextCreated = row.created_at || existing?.created_at;
            const nextValue = row.total_value !== undefined ? row.total_value : existing?.total_value;

            // Ignorar UPDATEs de tracking, etiquetas o notas que no alteran ninguna métrica del contador
            if (
              existing &&
              existing.estado_wms === nextEstado &&
              existing.status === nextStatus &&
              existing.comercio === nextComercio &&
              existing.created_at === nextCreated &&
              existing.total_value === nextValue
            ) {
              return;
            }

            state.ordersMap.set(idKey, {
              ...(existing || {}),
              id: row.id,
              estado_wms: nextEstado,
              status: nextStatus,
              created_at: nextCreated,
              comercio: nextComercio,
              origen: row.origen !== undefined ? row.origen : existing?.origen,
              external_platform: row.external_platform !== undefined ? row.external_platform : existing?.external_platform,
              categoria_entrega: row.categoria_entrega !== undefined ? row.categoria_entrega : existing?.categoria_entrega,
              total_value: nextValue
            });
          } else {
            state.ordersMap.delete(idKey);
          }
          state.statsDirty = true;
          scheduleRender();
        }
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'orders' },
        (payload) => {
          if (!state.isRunning) return;
          const oldId = payload?.old?.id;
          if (oldId && state.ordersMap.has(String(oldId))) {
            state.ordersMap.delete(String(oldId));
            state.statsDirty = true;
            scheduleRender();
          }
        }
      )
      .subscribe((status) => {
        if (!state.isRunning) return;
        state.realtimeStatus = status === 'SUBSCRIBED' ? 'live' : String(status || '').toLowerCase();
        updateSyncIndicators();
      });

    state.realtimeChannel = channel;
  } catch (err) {
    console.warn('[BlackFriday Counter] Realtime no disponible, usando polling:', err);
    state.realtimeStatus = 'polling';
  }
}

function scheduleRender() {
  if (!state.isRunning) return;
  if (state.renderDebounceId) clearTimeout(state.renderDebounceId);
  state.renderDebounceId = setTimeout(() => {
    state.renderDebounceId = null;
    if (state.isRunning) renderStats();
  }, REALTIME_RENDER_DEBOUNCE_MS);
}

function triggerBump(el) {
  if (!el) return;
  el.classList.remove('bf-bump');
  void el.offsetWidth;
  el.classList.add('bf-bump');
  setTimeout(() => el.classList.remove('bf-bump'), 350);
}

function updateSyncIndicators() {
  if (!state.rootEl) return;
  const dots = state.rootEl.querySelectorAll('.bf-live-dot');
  dots.forEach(dot => {
    dot.classList.toggle('is-syncing', state.isSyncing);
    dot.classList.toggle('is-error', state.hasError && !state.isSyncing);
  });

  const refreshBtn = state.rootEl.querySelector('#bf-btn-refresh');
  if (refreshBtn) {
    refreshBtn.classList.toggle('is-spinning', state.isSyncing);
    refreshBtn.disabled = state.isSyncing;
  }

  updateLastSyncText();
}

function updateLastSyncText() {
  const el = state.rootEl?.querySelector('#bf-last-sync-text');
  if (!el) return;
  if (state.isSyncing) {
    el.textContent = 'Actualizando...';
    return;
  }
  if (state.hasError) {
    el.textContent = 'Sin conexión · reintentando';
    return;
  }
  if (!state.lastFullSyncAt) {
    el.textContent = 'Conectando...';
    return;
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - state.lastFullSyncAt) / 1000));
  const liveTag = state.realtimeStatus === 'live' ? 'En vivo · ' : '';
  if (diffSec < 5) el.textContent = `${liveTag}ahora`;
  else if (diffSec < 60) el.textContent = `${liveTag}hace ${diffSec}s`;
  else el.textContent = `${liveTag}hace ${Math.floor(diffSec / 60)}m`;
}

function getHeaderTitleText() {
  if (state.mode === 'admin') {
    return 'Marcador Black Friday 2026';
  }
  if (state.selectedScope !== 'ALL') {
    return `Black Friday · ${state.selectedScope}`;
  }
  if (state.assignedComercios.length > 1) {
    return state.conglomerateName
      ? `Black Friday · ${state.conglomerateName}`
      : `Black Friday · ${state.assignedComercios.length} Comercios`;
  }
  return `Black Friday · ${state.assignedComercios[0] || 'Mi Tienda'}`;
}

function getPillBrandFullText() {
  if (state.mode === 'client' && state.selectedScope !== 'ALL') {
    const shortName = state.selectedScope.length > 14
      ? `${state.selectedScope.slice(0, 13)}…`
      : state.selectedScope;
    return `BF · ${shortName}`;
  }
  return 'BLACK FRIDAY';
}

function setClientScope(nextScope) {
  if (state.mode !== 'client') return;
  state.selectedScope = nextScope || 'ALL';
  state.lastTotal = null;
  state.lastProcessed = null;
  state.statsDirty = true;
  renderStats();
}

/**
 * Cálculo ultra-ligero (<0.3ms) exclusivo para la barra compacta o chip minimizado.
 * Evita generar buckets horarios, rankings y SVG cuando el panel está cerrado.
 */
function computePillStats() {
  let totalActive = 0;
  let processed = 0;

  for (const row of state.ordersMap.values()) {
    if (!isOrderWithinWindow(row)) continue;
    if (!isOrderAllowedForUser(row)) continue;
    if (!isOrderInSelectedScope(row)) continue;
    if (isOrderExcluded(row)) continue;

    totalActive++;
    const wms = String(row.estado_wms || 'En procesamiento').trim();
    if (PROCESSED_WMS_STATES.has(wms)) processed++;
  }

  const pctRaw = totalActive > 0 ? (processed / totalActive) * 100 : 0;
  const pctRounded = Math.round(pctRaw);
  const pctDisplay = (pctRaw > 0 && pctRaw < 100)
    ? `${pctRaw.toFixed(1).replace(/\.0$/, '')}%`
    : `${pctRounded}%`;

  return { totalActive, processed, pctRaw, pctRounded, pctDisplay };
}

function renderStats() {
  if (!state.rootEl || !state.isRunning) return;

  // Ruta ultra-rápida cuando el panel está cerrado o minimizado: 0 DOM pesado, 0 SVG, 0 buckets horarios
  if (!state.isExpanded) {
    const p = computePillStats();

    const brandFullEl = state.rootEl.querySelector('#bf-brand-text-full');
    if (brandFullEl) brandFullEl.textContent = getPillBrandFullText();

    const pillTotal = state.rootEl.querySelector('#bf-pill-total');
    const pillProc = state.rootEl.querySelector('#bf-pill-processed');
    const pillPct = state.rootEl.querySelector('#bf-pill-pct');
    const pillBar = state.rootEl.querySelector('#bf-pill-bar');

    if (pillTotal) {
      pillTotal.textContent = state.hasLoadedOrders ? fmtNum(p.totalActive) : '—';
      if (state.lastTotal !== null && p.totalActive > state.lastTotal) {
        triggerBump(pillTotal);
      }
    }
    if (pillProc) {
      pillProc.textContent = state.hasLoadedOrders ? fmtNum(p.processed) : '—';
      if (state.lastProcessed !== null && p.processed > state.lastProcessed) {
        triggerBump(pillProc);
      }
    }
    if (pillPct) pillPct.textContent = state.hasLoadedOrders ? p.pctDisplay : '—';
    if (pillBar) pillBar.style.width = `${state.hasLoadedOrders ? Math.min(100, Math.max(0, p.pctRaw)) : 0}%`;

    const minText = state.rootEl.querySelector('#bf-min-summary');
    if (minText) {
      const scopePrefix = (state.mode === 'client' && state.selectedScope !== 'ALL')
        ? `BF (${state.selectedScope})`
        : 'BF';
      minText.textContent = state.hasLoadedOrders
        ? `${scopePrefix}: ${fmtNum(p.totalActive)} · ${fmtNum(p.processed)} proc (${p.pctRounded}%)`
        : `${scopePrefix}: —`;
    }

    if (state.hasLoadedOrders) {
      state.lastTotal = p.totalActive;
      state.lastProcessed = p.processed;
    }
    return;
  }

  const s = (state.statsDirty || !state.lastComputedStats)
    ? computeStats()
    : state.lastComputedStats;
  state.statsDirty = false;
  state.lastComputedStats = s;

  // 0. Dynamic header / pill badge label when conglomerate switches scope
  const titleEl = state.rootEl.querySelector('#bf-panel-title-text');
  if (titleEl) titleEl.textContent = getHeaderTitleText();

  const brandFullEl = state.rootEl.querySelector('#bf-brand-text-full');
  if (brandFullEl) brandFullEl.textContent = getPillBrandFullText();

  // 1. Compact pill values
  const pillTotal = state.rootEl.querySelector('#bf-pill-total');
  const pillProc = state.rootEl.querySelector('#bf-pill-processed');
  const pillPct = state.rootEl.querySelector('#bf-pill-pct');
  const pillBar = state.rootEl.querySelector('#bf-pill-bar');

  if (pillTotal) {
    pillTotal.textContent = fmtNum(s.totalActive);
    if (state.lastTotal !== null && s.totalActive > state.lastTotal) {
      triggerBump(pillTotal);
    }
  }
  if (pillProc) {
    pillProc.textContent = fmtNum(s.processed);
    if (state.lastProcessed !== null && s.processed > state.lastProcessed) {
      triggerBump(pillProc);
    }
  }
  if (pillPct) pillPct.textContent = s.pctDisplay;
  if (pillBar) pillBar.style.width = `${Math.min(100, Math.max(0, s.pctRaw))}%`;

  // 2. Minimized chip values
  const minText = state.rootEl.querySelector('#bf-min-summary');
  if (minText) {
    const scopePrefix = (state.mode === 'client' && state.selectedScope !== 'ALL')
      ? `BF (${state.selectedScope})`
      : 'BF';
    minText.textContent = `${scopePrefix}: ${fmtNum(s.totalActive)} · ${fmtNum(s.processed)} proc (${s.pctRounded}%)`;
  }

  // 3. Scope selector bar (solo clientes con múltiples comercios / conglomerado)
  const scopeSection = state.rootEl.querySelector('#bf-scope-section');
  const scopeBar = state.rootEl.querySelector('#bf-scope-bar');
  if (scopeSection && scopeBar) {
    if (state.mode === 'client' && state.assignedComercios.length > 1) {
      scopeSection.style.display = 'block';
      const allActive = state.selectedScope === 'ALL';
      const chipsHtml = [
        `<button type="button" class="bf-scope-chip ${allActive ? 'is-active' : ''}" data-bf-scope="ALL">Todos (${state.assignedComercios.length})</button>`,
        ...state.assignedComercios.map(cName => {
          const isAct = state.selectedScope.toLowerCase() === cName.toLowerCase();
          return `<button type="button" class="bf-scope-chip ${isAct ? 'is-active' : ''}" data-bf-scope="${escapeHtml(cName)}">${escapeHtml(cName)}</button>`;
        })
      ].join('');
      scopeBar.innerHTML = chipsHtml;
      scopeBar.querySelectorAll('[data-bf-scope]').forEach(btn => {
        btn.addEventListener('click', () => {
          setClientScope(btn.getAttribute('data-bf-scope') || 'ALL');
        });
      });
    } else {
      scopeSection.style.display = 'none';
    }
  }

  // 4. Expanded panel hero KPIs
  const heroTotal = state.rootEl.querySelector('#bf-hero-total');
  const heroProc = state.rootEl.querySelector('#bf-hero-processed');
  const heroPending = state.rootEl.querySelector('#bf-hero-pending');
  const heroProcSub = state.rootEl.querySelector('#bf-hero-processed-sub');
  const heroTotalSub = state.rootEl.querySelector('#bf-hero-total-sub');
  const heroPendingSub = state.rootEl.querySelector('#bf-hero-pending-sub');

  const pendingTotal = s.enProcesamiento + s.enPreparacion;

  if (heroTotal) heroTotal.textContent = fmtNum(s.totalActive);
  if (heroProc) heroProc.textContent = fmtNum(s.processed);
  if (heroPending) heroPending.textContent = fmtNum(pendingTotal);

  if (heroTotalSub) {
    heroTotalSub.textContent = s.excludedCount > 0
      ? `+${fmtNum(s.excludedCount)} cancel./arch.`
      : 'Activos en campaña';
  }
  if (heroProcSub) {
    heroProcSub.textContent = `${s.pctDisplay} del total`;
  }
  if (heroPendingSub) {
    if (s.enPreparacion > 0 && s.incidencia > 0) {
      heroPendingSub.textContent = `${fmtNum(s.enPreparacion)} prep. · +${fmtNum(s.incidencia)} inc.`;
    } else if (s.enPreparacion > 0) {
      heroPendingSub.textContent = `${fmtNum(s.enProcesamiento)} proc. · ${fmtNum(s.enPreparacion)} prep.`;
    } else if (s.incidencia > 0) {
      heroPendingSub.textContent = `+${fmtNum(s.incidencia)} incidencia`;
    } else {
      heroPendingSub.textContent = 'En procesamiento';
    }
  }

  // 5. Segmented progress bar
  const progLabel = state.rootEl.querySelector('#bf-progress-pct-label');
  if (progLabel) {
    progLabel.textContent = `${fmtNum(s.processed)} / ${fmtNum(s.totalActive)} (${s.pctDisplay})`;
  }
  const denom = Math.max(1, s.totalActive);
  const segDisp = state.rootEl.querySelector('#bf-seg-dispatched');
  const segPick = state.rootEl.querySelector('#bf-seg-picked');
  const segPrep = state.rootEl.querySelector('#bf-seg-prep');
  const segInc = state.rootEl.querySelector('#bf-seg-inc');
  if (segDisp) segDisp.style.width = `${(s.dispatchedAndDelivered / denom) * 100}%`;
  if (segPick) segPick.style.width = `${(s.pickedAndReady / denom) * 100}%`;
  if (segPrep) segPrep.style.width = `${(s.enPreparacion / denom) * 100}%`;
  if (segInc) segInc.style.width = `${(s.incidencia / denom) * 100}%`;

  // 6. Stage counts
  const setStage = (id, val) => {
    const el = state.rootEl.querySelector(id);
    if (el) el.textContent = fmtNum(val);
  };
  setStage('#bf-st-procesamiento', s.enProcesamiento);
  setStage('#bf-st-preparacion', s.enPreparacion);
  setStage('#bf-st-pickeado', s.pickedAndReady);
  setStage('#bf-st-despachado', s.dispatchedAndDelivered);

  const incWrap = state.rootEl.querySelector('#bf-st-incidencia-btn');
  if (incWrap) {
    incWrap.style.display = s.incidencia > 0 ? 'flex' : 'none';
    setStage('#bf-st-incidencia', s.incidencia);
  }

  // 7. Velocity strip + live trend badge
  const velRate = state.rootEl.querySelector('#bf-vel-rate');
  const velHour = state.rootEl.querySelector('#bf-vel-last-hour');
  const velTrendBadge = state.rootEl.querySelector('#bf-vel-trend-badge');
  if (velRate) velRate.textContent = `${s.ordersPerHour} ped/hr`;
  if (velHour) velHour.textContent = `+${fmtNum(s.lastHourCount)} últ. hr`;
  if (velTrendBadge) {
    const tr = s.trend;
    const arrow = tr.dir === 'up' ? '▲' : (tr.dir === 'down' ? '▼' : '●');
    const sign = tr.pct > 0 ? '+' : '';
    velTrendBadge.className = `bf-trend-badge is-${tr.dir}`;
    velTrendBadge.textContent = `${arrow} ${sign}${tr.pct}%`;
    velTrendBadge.title = `Tendencia últimas 3h (${tr.recentRate} ped/hr) vs 3h previas (${tr.prevRate} ped/hr): ${tr.label}`;
  }

  // 8. Channels
  const channelsWrap = state.rootEl.querySelector('#bf-channels-wrap');
  if (channelsWrap) {
    if (s.channels.length === 0) {
      channelsWrap.innerHTML = `<span class="bf-channel-chip">Sin pedidos aún</span>`;
    } else {
      channelsWrap.innerHTML = s.channels
        .map(([name, count]) => `<span class="bf-channel-chip">${escapeHtml(name)} <strong>${fmtNum(count)}</strong></span>`)
        .join('');
    }
  }

  // 9. Merchants section (Admins: Top 5 | Cliente Multi-comercio: Todos sus comercios clicables | Cliente 1 comercio: Oculto)
  const merchantsSection = state.rootEl.querySelector('#bf-merchants-section');
  const merchantsTitle = state.rootEl.querySelector('#bf-merchants-title');
  const merchantsWrap = state.rootEl.querySelector('#bf-merchants-wrap');

  if (merchantsSection && merchantsWrap) {
    const showMerchantsBlock = state.mode === 'admin' || state.assignedComercios.length > 1;
    merchantsSection.style.display = showMerchantsBlock ? 'block' : 'none';

    if (showMerchantsBlock) {
      if (merchantsTitle) {
        merchantsTitle.textContent = state.mode === 'admin'
          ? 'Top comercios Black Friday'
          : (state.conglomerateName ? `Comercios · ${state.conglomerateName}` : 'Tus comercios asociados');
      }

      if (s.topMerchants.length === 0) {
        merchantsWrap.innerHTML = `<div class="bf-merchant-row"><span class="bf-merchant-name" style="color: var(--bf-text-muted);">Sin pedidos registrados desde las 21:00</span></div>`;
      } else {
        const isClientMulti = state.mode === 'client' && state.assignedComercios.length > 1;
        merchantsWrap.innerHTML = s.topMerchants.map(m => {
          const mPct = m.total > 0 ? Math.round((m.processed / m.total) * 100) : 0;
          const isActiveRow = isClientMulti && state.selectedScope.toLowerCase() === m.name.toLowerCase();
          return `
            <div class="bf-merchant-row ${isClientMulti ? 'is-clickable' : ''} ${isActiveRow ? 'is-active' : ''}"
                 ${isClientMulti ? `data-bf-merchant-row="${escapeHtml(m.name)}"` : ''}
                 title="${escapeHtml(m.name)}: ${m.processed} procesados de ${m.total}${isClientMulti ? ' · Clic para filtrar' : ''}">
              <span class="bf-merchant-name">${escapeHtml(m.name)}</span>
              <span class="bf-merchant-stats">
                <span class="bf-merchant-proc">${fmtNum(m.processed)} proc (${mPct}%)</span>
                <span class="bf-merchant-total">${fmtNum(m.total)}</span>
              </span>
            </div>
          `;
        }).join('');

        if (isClientMulti) {
          merchantsWrap.querySelectorAll('[data-bf-merchant-row]').forEach(rowEl => {
            rowEl.addEventListener('click', () => {
              const name = rowEl.getAttribute('data-bf-merchant-row');
              const alreadySelected = state.selectedScope.toLowerCase() === String(name || '').toLowerCase();
              setClientScope(alreadySelected ? 'ALL' : name);
            });
          });
        }
      }
    }
  }

  // 10. Reset position button
  const resetPosBtn = state.rootEl.querySelector('#bf-btn-reset-pos');
  if (resetPosBtn) {
    resetPosBtn.style.display = state.customPos ? 'inline-flex' : 'none';
  }

  // Solo renderizar la pestaña de gráfico SVG si actualmente está visible
  if (state.activePanelTab === 'analytics') {
    renderAnalyticsTab(s);
  }

  state.lastTotal = s.totalActive;
  state.lastProcessed = s.processed;
}

function setActivePanelTab(tabName) {
  const nextTab = tabName === 'analytics' ? 'analytics' : 'summary';
  state.activePanelTab = nextTab;
  if (!state.rootEl) return;

  state.rootEl.classList.toggle('bf-tab-analytics', nextTab === 'analytics');

  state.rootEl.querySelectorAll('[data-bf-panel-tab]').forEach(btn => {
    btn.classList.toggle('is-active', btn.getAttribute('data-bf-panel-tab') === nextTab);
  });

  const summaryPane = state.rootEl.querySelector('#bf-pane-summary');
  const analyticsPane = state.rootEl.querySelector('#bf-pane-analytics');
  if (summaryPane) summaryPane.hidden = nextTab !== 'summary';
  if (analyticsPane) analyticsPane.hidden = nextTab !== 'analytics';

  if (nextTab === 'analytics') {
    if (state.statsDirty || !state.lastComputedStats) {
      state.lastComputedStats = computeStats();
      state.statsDirty = false;
    }
    renderAnalyticsTab(state.lastComputedStats);
  }
  clampPositionToViewport();
}

function setChartMode(mode) {
  const valid = ['all', '24h', 'tod'].includes(mode) ? mode : 'all';
  state.chartMode = valid;
  if (!state.rootEl) return;
  state.rootEl.querySelectorAll('[data-bf-chart-mode]').forEach(btn => {
    btn.classList.toggle('is-active', btn.getAttribute('data-bf-chart-mode') === valid);
  });
  if (state.lastComputedStats) {
    renderHourlyChartSvg(state.lastComputedStats);
  }
}

function renderAnalyticsTab(s) {
  if (!state.rootEl || !s) return;

  // 1. Mini KPI 1: Tendencia del ritmo (3h vs 3h previas)
  const tr = s.trend;
  const arrow = tr.dir === 'up' ? '▲' : (tr.dir === 'down' ? '▼' : '●');
  const sign = tr.pct > 0 ? '+' : '';
  const kpiPace = state.rootEl.querySelector('#bf-an-pace-val');
  const kpiPaceSub = state.rootEl.querySelector('#bf-an-pace-sub');
  if (kpiPace) {
    kpiPace.innerHTML = `<span>${tr.recentRate}/hr</span> <span class="bf-trend-badge is-${tr.dir}">${arrow} ${sign}${tr.pct}%</span>`;
  }
  if (kpiPaceSub) {
    kpiPaceSub.textContent = `${tr.label} · prev. ${tr.prevRate}/hr`;
  }

  // 2. Mini KPI 2: Hora pico del evento
  const topPeak = s.topPeakHours[0] || null;
  const kpiPeak = state.rootEl.querySelector('#bf-an-peak-val');
  const kpiPeakSub = state.rootEl.querySelector('#bf-an-peak-sub');
  if (kpiPeak) {
    kpiPeak.textContent = topPeak ? `${fmtNum(topPeak.count)} ped` : '—';
  }
  if (kpiPeakSub) {
    kpiPeakSub.textContent = topPeak ? topPeak.slotLabel : 'Sin datos aún';
  }

  // 3. Mini KPI 3: Mejor franja horaria del día
  const topTod = s.topTimeOfDay[0] || null;
  const kpiTod = state.rootEl.querySelector('#bf-an-tod-val');
  const kpiTodSub = state.rootEl.querySelector('#bf-an-tod-sub');
  if (kpiTod) {
    kpiTod.textContent = topTod ? topTod.slotLabel : '—';
  }
  if (kpiTodSub) {
    kpiTodSub.textContent = topTod ? `${fmtNum(topTod.total)} ped · ${topTod.avgPerDay}/día` : 'Sin datos aún';
  }

  // 4. Gráfico SVG por hora
  renderHourlyChartSvg(s);

  // 5. Resumen por día del evento
  const daysWrap = state.rootEl.querySelector('#bf-days-strip');
  if (daysWrap) {
    if (!s.dailyTotals || s.dailyTotals.length === 0) {
      daysWrap.innerHTML = '';
    } else {
      daysWrap.innerHTML = s.dailyTotals.map(d => `
        <div class="bf-day-chip" title="${escapeHtml(d.dayLabel)}: ${fmtNum(d.total)} pedidos (${d.avgPerHr} ped/hr)${d.revenue > 0 ? ' · ' + fmtClpCompact(d.revenue) : ''}">
          <span class="bf-day-chip-lbl">${escapeHtml(d.dayLabel)}</span>
          <span class="bf-day-chip-val">${fmtNum(d.total)}</span>
          <span class="bf-day-chip-sub">${d.avgPerHr}/hr</span>
        </div>
      `).join('');
    }
  }

  // 6. Top 5 Horas Pico exactas
  const peaksWrap = state.rootEl.querySelector('#bf-top-peaks-list');
  if (peaksWrap) {
    if (s.topPeakHours.length === 0) {
      peaksWrap.innerHTML = `<div style="font-size: 0.7rem; color: var(--bf-text-muted);">Sin pedidos aún</div>`;
    } else {
      const maxPeak = Math.max(1, s.topPeakHours[0].count);
      peaksWrap.innerHTML = s.topPeakHours.map((b, idx) => {
        const w = Math.max(8, Math.round((b.count / maxPeak) * 100));
        const revTag = b.revenue > 0 ? ` · ${fmtClpCompact(b.revenue)}` : '';
        return `
          <div class="bf-peak-row" title="${escapeHtml(b.slotLabel)}: ${fmtNum(b.count)} pedidos${revTag}">
            <div class="bf-peak-row-top">
              <span class="bf-peak-slot"><span class="bf-peak-rank">#${idx + 1}</span>${escapeHtml(b.dayLabel)} ${escapeHtml(b.hourStr)}</span>
              <span class="bf-peak-num">${fmtNum(b.count)}</span>
            </div>
            <div class="bf-peak-bar-bg"><div class="bf-peak-bar-fill" style="width: ${w}%;"></div></div>
          </div>
        `;
      }).join('');
    }
  }

  // 7. Top 5 Mejores Franjas del Día (00–23h)
  const todWrap = state.rootEl.querySelector('#bf-top-tod-list');
  if (todWrap) {
    if (s.topTimeOfDay.length === 0) {
      todWrap.innerHTML = `<div style="font-size: 0.7rem; color: var(--bf-text-muted);">Sin pedidos aún</div>`;
    } else {
      const maxTod = Math.max(1, s.topTimeOfDay[0].total);
      todWrap.innerHTML = s.topTimeOfDay.map((hp, idx) => {
        const w = Math.max(8, Math.round((hp.total / maxTod) * 100));
        return `
          <div class="bf-peak-row" title="${escapeHtml(hp.slotLabel)}: ${fmtNum(hp.total)} pedidos totales (${hp.avgPerDay}/día en ${hp.occurrences} días)">
            <div class="bf-peak-row-top">
              <span class="bf-peak-slot"><span class="bf-peak-rank">#${idx + 1}</span>${escapeHtml(hp.slotLabel)}</span>
              <span class="bf-peak-num">${fmtNum(hp.total)}</span>
            </div>
            <div class="bf-peak-bar-bg"><div class="bf-peak-bar-fill is-tod" style="width: ${w}%;"></div></div>
          </div>
        `;
      }).join('');
    }
  }
}

function renderHourlyChartSvg(s) {
  const wrap = state.rootEl?.querySelector('#bf-chart-svg-wrap');
  const readout = state.rootEl?.querySelector('#bf-chart-readout');
  const legendTrend = state.rootEl?.querySelector('#bf-legend-trend-label');
  if (!wrap) return;

  const mode = state.chartMode;
  let items = [];
  let avgValue = 0;

  if (mode === 'tod') {
    items = s.hourlyProfile.map((hp, idx) => ({
      idx,
      label: hp.slotLabel,
      shortTick: hp.shortLabel,
      dayKey: null,
      dayLabel: null,
      value: hp.total,
      trendVal: hp.avgPerDay,
      revenue: hp.revenue,
      occurrences: hp.occurrences,
      isCurrent: false
    }));
    const totalSum = items.reduce((acc, it) => acc + it.value, 0);
    avgValue = items.length > 0 ? Math.round((totalSum / items.length) * 10) / 10 : 0;
    if (legendTrend) legendTrend.textContent = 'Perfil horario';
  } else {
    const raw = mode === '24h'
      ? s.hourlyBuckets.slice(-24)
      : s.hourlyBuckets;
    items = raw.map((b, idx) => ({
      idx,
      label: b.slotLabel,
      shortTick: b.shortLabel,
      dayKey: b.dayKey,
      dayLabel: b.dayLabel,
      value: b.count,
      trendVal: b.ma3,
      revenue: b.revenue,
      isCurrent: b.isCurrentHour
    }));
    const completeItems = items.filter(it => !it.isCurrent);
    const sumForAvg = (completeItems.length > 0 ? completeItems : items).reduce((acc, it) => acc + it.value, 0);
    const cntForAvg = Math.max(1, completeItems.length > 0 ? completeItems.length : items.length);
    avgValue = Math.round((sumForAvg / cntForAvg) * 10) / 10;
    if (legendTrend) legendTrend.textContent = 'Tendencia 3h';
  }

  if (items.length === 0) {
    wrap.innerHTML = `<div style="height: 150px; display: flex; align-items: center; justify-content: center; font-size: 0.75rem; color: var(--bf-text-muted);">Sin datos horarios disponibles</div>`;
    return;
  }

  const W = 430;
  const H = 162;
  const padL = 28;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxBar = Math.max(1, ...items.map(it => it.value));
  const maxTrend = mode === 'tod' ? 0 : Math.max(0, ...items.map(it => it.trendVal));
  const yMaxRaw = Math.max(maxBar, maxTrend, avgValue, 4);
  const yMax = Math.ceil(yMaxRaw * 1.12);

  // Peak threshold (top 12% of non-zero bars highlighted in bright gold)
  const sortedVals = items.map(it => it.value).filter(v => v > 0).sort((a, b) => b - a);
  const peakCutoff = sortedVals.length >= 3
    ? sortedVals[Math.min(sortedVals.length - 1, Math.max(1, Math.floor(sortedVals.length * 0.12)))]
    : (sortedVals[0] || 1);

  const stepX = plotW / items.length;
  const barGap = items.length > 48 ? 1 : (items.length > 26 ? 1.5 : 2.5);
  const barW = Math.max(2, stepX - barGap);

  const yOf = (val) => padT + plotH - (Math.max(0, val) / yMax) * plotH;

  // Grid lines (0, 50%, 100%)
  const yMid = Math.round(yMax / 2);
  const gridTicks = [0, yMid, yMax];
  const gridHtml = gridTicks.map(v => {
    const y = yOf(v);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
            stroke="rgba(255,255,255,0.07)" stroke-width="1" />
      <text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end"
            fill="#64748b" font-size="8.5" font-weight="600">${v}</text>
    `;
  }).join('');

  // Day dividers & X-axis labels
  let xLabelsHtml = '';
  let dividersHtml = '';

  if (mode === 'all') {
    let lastDay = null;
    items.forEach((it, i) => {
      if (it.dayKey !== lastDay) {
        const x = padL + i * stepX;
        if (lastDay !== null) {
          dividersHtml += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="rgba(255,255,255,0.12)" stroke-dasharray="2,2" stroke-width="1" />`;
        }
        // Only draw label if there is enough horizontal room before right edge
        if (x < W - padR - 26) {
          xLabelsHtml += `<text x="${(x + 2).toFixed(1)}" y="${H - 6}" text-anchor="start" fill="#94a3b8" font-size="8.5" font-weight="700">${escapeHtml(it.dayLabel)}</text>`;
        }
        lastDay = it.dayKey;
      }
    });
  } else {
    const tickEvery = mode === 'tod' ? 4 : 4;
    items.forEach((it, i) => {
      if (i % tickEvery === 0 || i === items.length - 1) {
        const cx = padL + i * stepX + stepX / 2;
        xLabelsHtml += `<text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#94a3b8" font-size="8.5" font-weight="600">${escapeHtml(it.shortTick)}</text>`;
      }
    });
  }

  // Average reference line
  const avgY = yOf(avgValue);
  const avgLineHtml = avgValue > 0
    ? `<line x1="${padL}" y1="${avgY.toFixed(1)}" x2="${W - padR}" y2="${avgY.toFixed(1)}" stroke="rgba(255,255,255,0.28)" stroke-dasharray="3,3" stroke-width="1" />`
    : '';

  // Bars + interactive hit areas
  const barsHtml = items.map((it, i) => {
    const x = padL + i * stepX + barGap / 2;
    const h = Math.max(it.value > 0 ? 2 : 0, (it.value / yMax) * plotH);
    const y = padT + plotH - h;
    const isPeak = it.value > 0 && it.value >= peakCutoff;

    let fill = 'url(#bfBarNormal)';
    if (it.isCurrent) fill = 'url(#bfBarCurrent)';
    else if (isPeak) fill = 'url(#bfBarPeak)';

    const strokeAttr = it.isCurrent
      ? `stroke="#38bdf8" stroke-width="1" stroke-dasharray="2,1"`
      : '';

    return `
      <g class="bf-chart-bar-hit" data-bf-bar-idx="${i}">
        <rect x="${(padL + i * stepX).toFixed(1)}" y="${padT}" width="${stepX.toFixed(2)}" height="${plotH}" fill="transparent" />
        <rect class="bf-chart-bar" x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${barW.toFixed(2)}" height="${h.toFixed(2)}"
              rx="${barW >= 5 ? 2 : 1}" fill="${fill}" ${strokeAttr} />
      </g>
    `;
  }).join('');

  // Smooth trend polyline (3h moving average on chronological modes, or smooth curve on 0-23h)
  let trendPathHtml = '';
  if (items.length >= 2) {
    const pts = items.map((it, i) => {
      const cx = padL + i * stepX + stepX / 2;
      const val = mode === 'tod' ? it.value : it.trendVal;
      const cy = yOf(val);
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    }).join(' ');
    trendPathHtml = `
      <polyline points="${pts}" fill="none" stroke="#38bdf8" stroke-width="${mode === 'tod' ? 1.5 : 1.8}"
                stroke-linecap="round" stroke-linejoin="round" opacity="${mode === 'tod' ? 0.65 : 0.92}"
                style="pointer-events: none;" />
    `;
  }

  wrap.innerHTML = `
    <svg class="bf-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Gráfico de ventas por hora Black Friday">
      <defs>
        <linearGradient id="bfBarNormal" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.88" />
          <stop offset="100%" stop-color="#d97706" stop-opacity="0.45" />
        </linearGradient>
        <linearGradient id="bfBarPeak" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#fde047" stop-opacity="1" />
          <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.72" />
        </linearGradient>
        <linearGradient id="bfBarCurrent" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.75" />
          <stop offset="100%" stop-color="#0284c7" stop-opacity="0.35" />
        </linearGradient>
      </defs>
      ${gridHtml}
      ${dividersHtml}
      ${avgLineHtml}
      ${barsHtml}
      ${trendPathHtml}
      ${xLabelsHtml}
    </svg>
  `;

  const setDefaultReadout = () => {
    if (!readout) return;
    const peakItem = items.reduce((best, cur) => (cur.value > best.value ? cur : best), items[0]);
    const avgLbl = mode === 'tod' ? `Prom/franja: <strong>${avgValue}</strong>` : `Prom: <strong>${avgValue}/hr</strong>`;
    readout.innerHTML = `
      <span>${avgLbl} · Pico: <strong>${fmtNum(peakItem.value)}</strong> (${escapeHtml(peakItem.label)})</span>
      <span style="opacity: 0.65; font-size: 0.64rem;">Hover barra</span>
    `;
  };
  setDefaultReadout();

  const barGroups = wrap.querySelectorAll('.bf-chart-bar-hit');
  const showBarInfo = (idx) => {
    const it = items[idx];
    if (!it || !readout) return;
    barGroups.forEach(g => g.classList.toggle('is-hovered', Number(g.getAttribute('data-bf-bar-idx')) === idx));

    const vsAvg = avgValue > 0 ? Math.round(((it.value - avgValue) / avgValue) * 100) : 0;
    const vsTxt = avgValue > 0 ? ` (${vsAvg >= 0 ? '+' : ''}${vsAvg}% vs prom.)` : '';
    const revTxt = it.revenue > 0 ? ` · ${fmtClpCompact(it.revenue)}` : '';
    const extraTxt = mode === 'tod'
      ? ` · ${it.trendVal}/día`
      : (it.isCurrent ? ' · en curso' : ` · tend. ${it.trendVal}/hr`);

    readout.innerHTML = `
      <span><strong>${escapeHtml(it.label)}</strong>: <strong>${fmtNum(it.value)} ped</strong>${escapeHtml(vsTxt)}${escapeHtml(revTxt)}</span>
      <span style="color: #7dd3fc;">${escapeHtml(extraTxt.replace(/^ · /, ''))}</span>
    `;
  };

  barGroups.forEach(g => {
    const idx = Number(g.getAttribute('data-bf-bar-idx'));
    g.addEventListener('mouseenter', () => showBarInfo(idx));
    g.addEventListener('click', (e) => {
      e.stopPropagation();
      showBarInfo(idx);
    });
  });

  wrap.onmouseleave = () => {
    barGroups.forEach(g => g.classList.remove('is-hovered'));
    setDefaultReadout();
  };
}

function navigateToOrdersView(targetTab = 'Todos') {
  try {
    if (state.mode === 'admin') {
      const ordersNav = document.querySelector('[data-view="orders_admin"]');
      const isAlreadyInOrders = ordersNav && ordersNav.classList.contains('active');
      if (ordersNav && !isAlreadyInOrders) {
        ordersNav.click();
      }

      setTimeout(() => {
        const fromInput = document.getElementById('filter-date-from');
        let needsReload = false;
        if (fromInput && fromInput.value > BF_START_DATE_FILTER) {
          fromInput.value = BF_START_DATE_FILTER;
          fromInput.dispatchEvent(new Event('change', { bubbles: true }));
          needsReload = true;
        }
        if (typeof window.setWmsTab === 'function') {
          window.setWmsTab(targetTab);
        }
        if (needsReload && typeof window.refreshWmsOrders === 'function') {
          window.refreshWmsOrders(null, 'filtered');
        }
      }, isAlreadyInOrders ? 60 : 450);
    } else {
      // Modo Cliente (dashboard.html)
      const ordersNav = document.querySelector('[data-view="orders"]');
      const isAlreadyInOrders = ordersNav && ordersNav.classList.contains('active');
      if (ordersNav && !isAlreadyInOrders) {
        ordersNav.click();
      }

      setTimeout(() => {
        const fromInput = document.getElementById('filter-client-date-from');
        if (fromInput && (!fromInput.value || fromInput.value > BF_START_DATE_FILTER)) {
          fromInput.value = BF_START_DATE_FILTER;
          fromInput.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const commerceSel = document.getElementById('filter-client-commerce');
        if (commerceSel) {
          const desired = state.selectedScope === 'ALL' ? '' : state.selectedScope;
          const matchedOpt = Array.from(commerceSel.options || []).find(
            o => String(o.value || '').toLowerCase() === desired.toLowerCase()
          );
          if (matchedOpt) {
            commerceSel.value = matchedOpt.value;
            commerceSel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        if (typeof window.setClientWmsTab === 'function') {
          window.setClientWmsTab(targetTab);
        }
      }, isAlreadyInOrders ? 80 : 650);
    }

    setExpanded(false);
  } catch (err) {
    console.warn('[BlackFriday Counter] Error navegando a vista de pedidos:', err);
  }
}

function setExpanded(expanded) {
  state.isExpanded = Boolean(expanded);
  if (!state.rootEl) return;
  state.rootEl.classList.toggle('is-expanded', state.isExpanded);
  if (state.isExpanded) {
    // Si aún estaba pendiente la carga diferida, dispararla de inmediato al expandir
    if (!state.hasLoadedOrders && !state.isSyncing) {
      if (state.deferredInitTimerId) {
        clearTimeout(state.deferredInitTimerId);
        state.deferredInitTimerId = null;
      }
      fetchAllBlackFridayOrders().then(() => {
        if (state.isRunning) subscribeRealtime();
      });
    }
    renderStats();
    updateLastSyncText();
    clampPositionToViewport();
  }
}

function setMinimized(minimized) {
  state.isMinimized = Boolean(minimized);
  try {
    localStorage.setItem(STORAGE_KEY_MIN, state.isMinimized ? '1' : '0');
  } catch (_) {}
  if (!state.rootEl) return;
  if (state.isMinimized) {
    state.isExpanded = false;
    state.rootEl.classList.remove('is-expanded');
  }
  state.rootEl.classList.toggle('is-minimized', state.isMinimized);
}

function applyCustomPosition(pos) {
  if (!state.rootEl) return;
  if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.bottom)) {
    state.customPos = null;
    state.rootEl.classList.remove('bf-custom-pos');
    state.rootEl.style.left = '';
    state.rootEl.style.bottom = '';
    try { localStorage.removeItem(STORAGE_KEY_POS); } catch (_) {}
    renderStats();
    return;
  }

  state.customPos = { left: pos.left, bottom: pos.bottom };
  state.rootEl.classList.add('bf-custom-pos');
  clampPositionToViewport();
}

function clampPositionToViewport() {
  if (!state.rootEl || !state.customPos) return;
  const rect = state.rootEl.getBoundingClientRect();
  const pad = 10;
  const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
  const maxBottom = Math.max(pad, window.innerHeight - rect.height - pad);
  const clampedLeft = Math.min(Math.max(pad, state.customPos.left), maxLeft);
  const clampedBottom = Math.min(Math.max(pad, state.customPos.bottom), maxBottom);
  state.rootEl.style.left = `${clampedLeft}px`;
  state.rootEl.style.bottom = `${clampedBottom}px`;
}

function setupDragBehavior(pillEl, signal) {
  let pointerDown = false;
  let dragged = false;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originBottom = 0;

  const onPointerDown = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    if (e.target.closest('button')) return;
    pointerDown = true;
    dragged = false;
    startX = e.clientX;
    startY = e.clientY;
    const rect = state.rootEl.getBoundingClientRect();
    originLeft = rect.left;
    originBottom = window.innerHeight - rect.bottom;
  };

  const onPointerMove = (e) => {
    if (!pointerDown || !state.rootEl) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!dragged && Math.hypot(dx, dy) < 6) return;

    if (!dragged) {
      dragged = true;
      pillEl.classList.add('bf-dragging');
      state.rootEl.classList.add('bf-custom-pos');
    }

    const rect = state.rootEl.getBoundingClientRect();
    const pad = 10;
    const nextLeft = Math.min(Math.max(pad, originLeft + dx), Math.max(pad, window.innerWidth - rect.width - pad));
    const nextBottom = Math.min(Math.max(pad, originBottom - dy), Math.max(pad, window.innerHeight - rect.height - pad));

    state.customPos = { left: nextLeft, bottom: nextBottom };
    state.rootEl.style.left = `${nextLeft}px`;
    state.rootEl.style.bottom = `${nextBottom}px`;
  };

  const onPointerUp = () => {
    if (!pointerDown) return;
    pointerDown = false;
    pillEl.classList.remove('bf-dragging');
    if (dragged) {
      try {
        localStorage.setItem(STORAGE_KEY_POS, JSON.stringify(state.customPos));
      } catch (_) {}
      renderStats();
      pillEl.dataset.justDragged = '1';
      setTimeout(() => { delete pillEl.dataset.justDragged; }, 80);
    }
  };

  const opts = signal ? { signal } : undefined;
  pillEl.addEventListener('pointerdown', onPointerDown, opts);
  window.addEventListener('pointermove', onPointerMove, opts);
  window.addEventListener('pointerup', onPointerUp, opts);
  window.addEventListener('resize', clampPositionToViewport, opts);
}

function getFooterBadgeHtml() {
  if (state.mode === 'admin') {
    return `<i class="ri-shield-user-line"></i> Solo Admins`;
  }
  if (state.assignedComercios.length > 1) {
    const label = state.conglomerateName
      ? `${escapeHtml(state.conglomerateName)} · ${state.assignedComercios.length} marcas`
      : `Conglomerado · ${state.assignedComercios.length} marcas`;
    return `<i class="ri-building-2-line"></i> ${label}`;
  }
  return `<i class="ri-store-2-line"></i> ${escapeHtml(state.assignedComercios[0] || 'Mi Comercio')}`;
}

function mountScoreboardDom() {
  if (document.getElementById('bf-counter-root')) return;

  const ctaLabel = state.mode === 'admin' ? 'Torre de Control' : 'Ver mis pedidos';

  const root = document.createElement('div');
  root.id = 'bf-counter-root';
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Contador en vivo Black Friday');

  root.innerHTML = `
    <!-- Panel Expandido -->
    <div class="bf-panel" id="bf-counter-panel">
      <div class="bf-panel-header">
        <div class="bf-panel-title-wrap">
          <div class="bf-panel-title">
            <i class="ri-fire-fill"></i>
            <span id="bf-panel-title-text">${escapeHtml(getHeaderTitleText())}</span>
          </div>
          <div class="bf-panel-subtitle">
            <span>${BF_LABEL_SINCE}</span>
            <span>•</span>
            <span id="bf-last-sync-text">Conectando...</span>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 0.2rem;">
          <button type="button" class="bf-icon-btn" id="bf-btn-refresh" title="Actualizar ahora">
            <i class="ri-refresh-line"></i>
          </button>
          <button type="button" class="bf-icon-btn" id="bf-btn-close-panel" title="Cerrar detalle">
            <i class="ri-close-line"></i>
          </button>
        </div>
      </div>

      <!-- Navegación de pestañas del panel -->
      <div class="bf-tabs-bar" role="tablist">
        <button type="button" class="bf-tab-btn is-active" data-bf-panel-tab="summary" role="tab">
          <i class="ri-dashboard-3-line"></i> Resumen
        </button>
        <button type="button" class="bf-tab-btn" data-bf-panel-tab="analytics" role="tab">
          <i class="ri-bar-chart-grouped-line"></i> Ritmo y Horarios
        </button>
      </div>

      <div class="bf-panel-body">
        <!-- Selector de marca para Conglomerados / Multi-Comercio (aplica a ambas pestañas) -->
        <div id="bf-scope-section" style="display: none;">
          <div class="bf-scope-bar" id="bf-scope-bar"></div>
        </div>

        <!-- PESTAÑA 1: RESUMEN -->
        <div class="bf-tab-pane" id="bf-pane-summary">
        <!-- Hero 3 KPIs -->
        <div class="bf-hero-grid">
          <div class="bf-hero-card is-accent">
            <span class="bf-hero-label">Total Pedidos</span>
            <span class="bf-hero-num" id="bf-hero-total">—</span>
            <span class="bf-hero-sub" id="bf-hero-total-sub">Activos en campaña</span>
          </div>
          <div class="bf-hero-card is-success">
            <span class="bf-hero-label">Procesados</span>
            <span class="bf-hero-num" id="bf-hero-processed">—</span>
            <span class="bf-hero-sub" id="bf-hero-processed-sub">0% del total</span>
          </div>
          <div class="bf-hero-card is-warning">
            <span class="bf-hero-label">Pendientes</span>
            <span class="bf-hero-num" id="bf-hero-pending">—</span>
            <span class="bf-hero-sub" id="bf-hero-pending-sub">En proc. / prep.</span>
          </div>
        </div>

        <!-- Barra de avance segmentada -->
        <div class="bf-progress-section">
          <div class="bf-progress-head">
            <span style="color: var(--bf-text-muted); font-weight: 600;">Avance de procesamiento</span>
            <strong id="bf-progress-pct-label">0 / 0 (0%)</strong>
          </div>
          <div class="bf-segmented-bar" title="Procesados: Verde (Desp./Entregado) + Azul (Pickeado/Listo) · Pendiente en bodega: Violeta (En preparación)">
            <div class="bf-seg bf-seg-dispatched" id="bf-seg-dispatched" style="width: 0%;"></div>
            <div class="bf-seg bf-seg-picked" id="bf-seg-picked" style="width: 0%;"></div>
            <div class="bf-seg bf-seg-prep" id="bf-seg-prep" style="width: 0%;"></div>
            <div class="bf-seg bf-seg-inc" id="bf-seg-inc" style="width: 0%;"></div>
          </div>
        </div>

        <!-- Desglose por etapa WMS -->
        <div>
          <div class="bf-section-label">
            <span>Desglose por estado WMS</span>
            <span style="font-weight: 500; opacity: 0.75;">Clic para filtrar</span>
          </div>
          <div class="bf-stages-grid">
            <button type="button" class="bf-stage-btn" data-bf-tab="En procesamiento">
              <span class="bf-stage-left">
                <span class="bf-stage-dot" style="background: #fbbf24;"></span>
                <span class="bf-stage-name">En procesamiento</span>
              </span>
              <span class="bf-stage-count" id="bf-st-procesamiento">0</span>
            </button>
            <button type="button" class="bf-stage-btn" data-bf-tab="En preparación">
              <span class="bf-stage-left">
                <span class="bf-stage-dot" style="background: #a78bfa;"></span>
                <span class="bf-stage-name">En preparación</span>
              </span>
              <span class="bf-stage-count" id="bf-st-preparacion">0</span>
            </button>
            <button type="button" class="bf-stage-btn" data-bf-tab="Pickeado">
              <span class="bf-stage-left">
                <span class="bf-stage-dot" style="background: #38bdf8;"></span>
                <span class="bf-stage-name">Pickeados / Listos</span>
              </span>
              <span class="bf-stage-count" id="bf-st-pickeado">0</span>
            </button>
            <button type="button" class="bf-stage-btn" data-bf-tab="Despachado">
              <span class="bf-stage-left">
                <span class="bf-stage-dot" style="background: #10b981;"></span>
                <span class="bf-stage-name">Desp. / Entregados</span>
              </span>
              <span class="bf-stage-count" id="bf-st-despachado">0</span>
            </button>
            <button type="button" class="bf-stage-btn" id="bf-st-incidencia-btn" data-bf-tab="Incidencia" style="display: none; grid-column: 1 / -1;">
              <span class="bf-stage-left">
                <span class="bf-stage-dot" style="background: #f87171;"></span>
                <span class="bf-stage-name">Incidencias</span>
              </span>
              <span class="bf-stage-count" id="bf-st-incidencia">0</span>
            </button>
          </div>
        </div>

        <!-- Ritmo / Velocidad (clicable para abrir gráfico por hora) -->
        <div class="bf-velocity-row" id="bf-velocity-row-btn" title="Clic para ver gráfico de ventas por hora, tendencia y mejores horarios">
          <div class="bf-velocity-item">
            <i class="ri-speed-up-line"></i>
            <span>Ritmo: <strong id="bf-vel-rate">0 ped/hr</strong></span>
            <span class="bf-trend-badge is-flat" id="bf-vel-trend-badge">● 0%</span>
          </div>
          <div class="bf-velocity-item">
            <i class="ri-time-line"></i>
            <strong id="bf-vel-last-hour">+0 últ. hr</strong>
            <i class="ri-arrow-right-s-line" style="font-size: 0.9rem; opacity: 0.8;"></i>
          </div>
        </div>

        <!-- Canales -->
        <div>
          <div class="bf-section-label"><span>Por canal de venta</span></div>
          <div class="bf-chips-row" id="bf-channels-wrap"></div>
        </div>

        <!-- Comercios (Admin: Top 5 | Cliente Multi-comercio: Todos sus comercios asociados) -->
        <div id="bf-merchants-section">
          <div class="bf-section-label"><span id="bf-merchants-title">Top comercios Black Friday</span></div>
          <div class="bf-merchants-list" id="bf-merchants-wrap"></div>
        </div>
        </div>

        <!-- PESTAÑA 2: RITMO, GRÁFICO POR HORA Y MEJORES HORARIOS -->
        <div class="bf-tab-pane" id="bf-pane-analytics" hidden>
          <!-- 3 Mini KPIs de Ritmo y Picos -->
          <div class="bf-analytics-kpis">
            <div class="bf-mini-kpi">
              <span class="bf-mini-kpi-label">Tendencia (3h)</span>
              <div class="bf-mini-kpi-val" id="bf-an-pace-val">—</div>
              <span class="bf-mini-kpi-sub" id="bf-an-pace-sub">Calculando...</span>
            </div>
            <div class="bf-mini-kpi">
              <span class="bf-mini-kpi-label">Hora Pico</span>
              <div class="bf-mini-kpi-val" id="bf-an-peak-val" style="color: #fde047;">—</div>
              <span class="bf-mini-kpi-sub" id="bf-an-peak-sub">—</span>
            </div>
            <div class="bf-mini-kpi">
              <span class="bf-mini-kpi-label">Franja Estrella</span>
              <div class="bf-mini-kpi-val" id="bf-an-tod-val" style="color: #7dd3fc;">—</div>
              <span class="bf-mini-kpi-sub" id="bf-an-tod-sub">—</span>
            </div>
          </div>

          <!-- Gráfico Interactivo de Ventas por Hora -->
          <div class="bf-chart-card">
            <div class="bf-chart-top">
              <span class="bf-section-label" style="margin: 0;">Ventas por hora (CLT)</span>
              <div class="bf-chart-modes">
                <button type="button" class="bf-chart-mode-btn is-active" data-bf-chart-mode="all">Todo</button>
                <button type="button" class="bf-chart-mode-btn" data-bf-chart-mode="24h">Últ. 24h</button>
                <button type="button" class="bf-chart-mode-btn" data-bf-chart-mode="tod">0–23h</button>
              </div>
            </div>
            <div class="bf-chart-readout" id="bf-chart-readout">Cargando gráfico horario...</div>
            <div class="bf-chart-svg-wrap" id="bf-chart-svg-wrap"></div>
            <div class="bf-chart-legend">
              <div class="bf-legend-items">
                <span class="bf-legend-item"><span class="bf-legend-swatch" style="background: #fde047;"></span> Hora pico</span>
                <span class="bf-legend-item"><span class="bf-legend-swatch" style="background: #f59e0b;"></span> Pedidos/hr</span>
                <span class="bf-legend-item"><span class="bf-legend-line" style="background: #38bdf8;"></span> <span id="bf-legend-trend-label">Tendencia 3h</span></span>
              </div>
              <span>- - Promedio</span>
            </div>
          </div>

          <!-- Volumen por día -->
          <div>
            <div class="bf-section-label"><span>Evolución por día</span></div>
            <div class="bf-days-strip" id="bf-days-strip"></div>
          </div>

          <!-- Mejores Horarios del Evento -->
          <div class="bf-peaks-cols">
            <div class="bf-peaks-box">
              <div class="bf-peaks-box-title"><i class="ri-trophy-line"></i> Top Horas Pico</div>
              <div id="bf-top-peaks-list" style="display: flex; flex-direction: column; gap: 0.34rem;"></div>
            </div>
            <div class="bf-peaks-box">
              <div class="bf-peaks-box-title" style="color: #7dd3fc;"><i class="ri-time-line"></i> Mejores Franjas</div>
              <div id="bf-top-tod-list" style="display: flex; flex-direction: column; gap: 0.34rem;"></div>
            </div>
          </div>
        </div>
      </div>

      <div class="bf-panel-footer">
        <span style="display: inline-flex; align-items: center; gap: 0.28rem; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
              title="Se contabilizan como procesados los pedidos en Pickeado, Listo para retiro, Despachado y Entregado (no incluye En procesamiento ni En preparación).">
          ${getFooterBadgeHtml()}
        </span>
        <div class="bf-footer-actions">
          <button type="button" class="bf-ghost-btn" id="bf-btn-reset-pos" style="display: none;" title="Restaurar posición centrada">
            Centrar
          </button>
          <button type="button" class="bf-ghost-btn" id="bf-btn-shutdown-footer" title="Cerrar marcador y detener consumo de recursos">
            Apagar
          </button>
          <button type="button" class="bf-link-btn" id="bf-btn-open-tower">
            <i class="ri-external-link-line"></i> ${ctaLabel}
          </button>
        </div>
      </div>
    </div>

    <!-- Barra Flotante Compacta -->
    <div class="bf-pill" id="bf-counter-pill" title="Marcador Black Friday (Desde Jue 26-11 21:00) · Clic para ver desglose o arrastra para mover">
      <span class="bf-drag-grip" title="Arrastrar marcador"><i class="ri-draggable"></i></span>

      <span class="bf-brand-badge">
        <span class="bf-live-dot"></span>
        <span class="bf-brand-text-full" id="bf-brand-text-full">BLACK FRIDAY</span>
        <span class="bf-brand-text-short">BF</span>
      </span>

      <div class="bf-metric-group" title="Pedidos activos desde el jueves 26-11 a las 21:00 hrs">
        <span class="bf-metric-val is-total" id="bf-pill-total">—</span>
        <span class="bf-metric-lbl">pedidos</span>
      </div>

      <span class="bf-divider"></span>

      <div class="bf-metric-group" title="Pedidos procesados (Pickeado, Listo para retiro, Despachado o Entregado)">
        <span class="bf-metric-val is-processed" id="bf-pill-processed">—</span>
        <span class="bf-metric-lbl">proc.</span>
      </div>

      <span class="bf-pct-pill" id="bf-pill-pct">—</span>

      <div class="bf-mini-bar-wrap" aria-hidden="true">
        <div class="bf-mini-bar-fill" id="bf-pill-bar" style="width: 0%;"></div>
      </div>

      <div class="bf-pill-actions">
        <button type="button" class="bf-icon-btn" id="bf-btn-toggle-detail" title="Ver desglose Black Friday">
          <i class="ri-arrow-up-s-line bf-chevron-icon"></i>
        </button>
        <button type="button" class="bf-icon-btn" id="bf-btn-minimize" title="Minimizar marcador">
          <i class="ri-subtract-line"></i>
        </button>
        <button type="button" class="bf-icon-btn bf-close-btn" id="bf-btn-shutdown-pill" title="Cerrar y apagar contador (libera memoria, red y realtime)">
          <i class="ri-close-line"></i>
        </button>
      </div>
    </div>

    <!-- Chip Minimizado -->
    <div class="bf-chip-minimized" id="bf-chip-minimized" role="button" tabindex="0" title="Expandir marcador Black Friday">
      <span class="bf-live-dot"></span>
      <i class="ri-fire-fill" style="color: #f59e0b;"></i>
      <span id="bf-min-summary">BF: —</span>
      <button type="button" class="bf-chip-close-x" id="bf-btn-shutdown-min" title="Cerrar y apagar contador (0 recursos)">
        <i class="ri-close-line"></i>
      </button>
    </div>
  `;

  document.body.appendChild(root);
  state.rootEl = root;

  if (state.listenersAbortController) {
    state.listenersAbortController.abort();
  }
  state.listenersAbortController = new AbortController();
  const { signal } = state.listenersAbortController;

  // Bind interactions
  const pillEl = root.querySelector('#bf-counter-pill');
  const toggleBtn = root.querySelector('#bf-btn-toggle-detail');
  const minBtn = root.querySelector('#bf-btn-minimize');
  const minChip = root.querySelector('#bf-chip-minimized');
  const closePanelBtn = root.querySelector('#bf-btn-close-panel');
  const refreshBtn = root.querySelector('#bf-btn-refresh');
  const openTowerBtn = root.querySelector('#bf-btn-open-tower');
  const resetPosBtn = root.querySelector('#bf-btn-reset-pos');
  const shutdownPillBtn = root.querySelector('#bf-btn-shutdown-pill');
  const shutdownMinBtn = root.querySelector('#bf-btn-shutdown-min');
  const shutdownFooterBtn = root.querySelector('#bf-btn-shutdown-footer');

  pillEl.addEventListener('click', (e) => {
    if (pillEl.dataset.justDragged === '1') return;
    if (e.target.closest('#bf-btn-minimize') || e.target.closest('#bf-btn-shutdown-pill')) return;
    setExpanded(!state.isExpanded);
  });

  if (toggleBtn) {
    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setExpanded(!state.isExpanded);
    });
  }

  if (minBtn) {
    minBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setMinimized(true);
    });
  }

  if (minChip) {
    minChip.addEventListener('click', (e) => {
      if (e.target.closest('#bf-btn-shutdown-min')) return;
      setMinimized(false);
    });
  }

  const handleShutdownClick = (e) => {
    e.stopPropagation();
    shutdownBlackFridayCounter();
  };
  if (shutdownPillBtn) shutdownPillBtn.addEventListener('click', handleShutdownClick);
  if (shutdownMinBtn) shutdownMinBtn.addEventListener('click', handleShutdownClick);
  if (shutdownFooterBtn) shutdownFooterBtn.addEventListener('click', handleShutdownClick);

  if (closePanelBtn) {
    closePanelBtn.addEventListener('click', () => setExpanded(false));
  }

  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => fetchAllBlackFridayOrders());
  }

  if (openTowerBtn) {
    openTowerBtn.addEventListener('click', () => navigateToOrdersView('Todos'));
  }

  if (resetPosBtn) {
    resetPosBtn.addEventListener('click', () => applyCustomPosition(null));
  }

  root.querySelectorAll('[data-bf-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-bf-tab') || 'Todos';
      navigateToOrdersView(tab);
    });
  });

  root.querySelectorAll('[data-bf-panel-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      setActivePanelTab(btn.getAttribute('data-bf-panel-tab'));
    });
  });

  root.querySelectorAll('[data-bf-chart-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      setChartMode(btn.getAttribute('data-bf-chart-mode'));
    });
  });

  const velRowBtn = root.querySelector('#bf-velocity-row-btn');
  if (velRowBtn) {
    velRowBtn.addEventListener('click', () => setActivePanelTab('analytics'));
  }

  // Close panel on outside click or Escape (cleaned up via AbortController on shutdown)
  document.addEventListener('click', (e) => {
    if (state.isExpanded && state.rootEl && !state.rootEl.contains(e.target)) {
      setExpanded(false);
    }
  }, { signal });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.isExpanded) {
      setExpanded(false);
    }
  }, { signal });

  setupDragBehavior(pillEl, signal);

  // Restore saved preferences
  try {
    if (localStorage.getItem(STORAGE_KEY_MIN) === '1') {
      setMinimized(true);
    }
    const rawPos = localStorage.getItem(STORAGE_KEY_POS);
    if (rawPos) {
      const parsed = JSON.parse(rawPos);
      if (parsed && Number.isFinite(parsed.left) && Number.isFinite(parsed.bottom)) {
        applyCustomPosition(parsed);
      }
    }
  } catch (_) {}
}

function removeReopenHeaderButton() {
  const existing = document.getElementById('bf-reopen-header-btn');
  if (existing) existing.remove();
}

function mountReopenHeaderButton() {
  if (document.getElementById('bf-reopen-header-btn')) return;
  const themeBtn = document.querySelector('.theme-toggle-btn.admin-dock-theme-btn') ||
                   document.querySelector('.header-actions.admin-header-right');
  if (!themeBtn || !themeBtn.parentNode) return;

  const btn = document.createElement('button');
  btn.id = 'bf-reopen-header-btn';
  btn.type = 'button';
  btn.className = 'bf-reopen-header-btn';
  btn.title = 'Activar marcador Black Friday (actualmente apagado para ahorrar recursos)';
  btn.setAttribute('aria-label', 'Activar marcador Black Friday');
  btn.innerHTML = `<i class="ri-fire-line"></i><span>BF</span>`;
  btn.addEventListener('click', () => openBlackFridayCounter());

  if (themeBtn.classList.contains('theme-toggle-btn')) {
    themeBtn.parentNode.insertBefore(btn, themeBtn);
  } else {
    themeBtn.appendChild(btn);
  }
}

/**
 * Apaga por completo el marcador: elimina DOM, cancela Realtime, timers, listeners y libera memoria.
 * Consume 0 recursos hasta que el usuario decida volver a activarlo.
 */
function shutdownBlackFridayCounter() {
  state.isRunning = false;
  state.isClosed = true;
  state.isExpanded = false;
  state.isSyncing = false;

  try {
    localStorage.setItem(STORAGE_KEY_CLOSED, '1');
  } catch (_) {}

  if (state.deferredInitTimerId) {
    clearTimeout(state.deferredInitTimerId);
    state.deferredInitTimerId = null;
  }
  if (state.syncTimerId) {
    clearInterval(state.syncTimerId);
    state.syncTimerId = null;
  }
  if (state.tickerTimerId) {
    clearInterval(state.tickerTimerId);
    state.tickerTimerId = null;
  }
  if (state.renderDebounceId) {
    clearTimeout(state.renderDebounceId);
    state.renderDebounceId = null;
  }
  if (state.listenersAbortController) {
    state.listenersAbortController.abort();
    state.listenersAbortController = null;
  }
  if (state.realtimeChannel) {
    try {
      supabase.removeChannel(state.realtimeChannel);
    } catch (_) {
      try { state.realtimeChannel.unsubscribe(); } catch (__) {}
    }
    state.realtimeChannel = null;
  }

  state.ordersMap.clear();
  state.lastComputedStats = null;
  state.hasLoadedOrders = false;
  state.statsDirty = true;
  state.lastTotal = null;
  state.lastProcessed = null;
  state.realtimeStatus = 'idle';

  if (state.rootEl) {
    state.rootEl.remove();
    state.rootEl = null;
  }

  mountReopenHeaderButton();
}

async function startActiveCounter({ immediateFetch = false } = {}) {
  if (state.isRunning) return;
  removeReopenHeaderButton();

  state.isClosed = false;
  state.isRunning = true;
  state.statsDirty = true;

  mountScoreboardDom();

  const { signal } = state.listenersAbortController;

  const triggerInitialLoad = async () => {
    if (!state.isRunning) return;
    await fetchAllBlackFridayOrders();
    if (state.isRunning) {
      subscribeRealtime();
    }
  };

  if (immediateFetch) {
    triggerInitialLoad();
  } else {
    // Diferir la carga inicial 3.5s para que Torre de Control / Dashboard carguen primero sin contención
    state.deferredInitTimerId = setTimeout(() => {
      state.deferredInitTimerId = null;
      if (!state.isRunning) return;
      if (typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => triggerInitialLoad(), { timeout: 2000 });
      } else {
        triggerInitialLoad();
      }
    }, INITIAL_FETCH_DELAY_MS);
  }

  // Reconciliación espaciada cada 5 minutos (y solo si el tab está visible; se omite si está colapsado con Realtime activo)
  state.syncTimerId = setInterval(() => {
    if (!state.isRunning || document.hidden) return;
    if (!state.isExpanded && state.realtimeStatus === 'live') return;
    fetchAllBlackFridayOrders({ silent: true });
  }, FULL_SYNC_INTERVAL_MS);

  // Actualizar etiqueta "hace Xs" únicamente cuando el panel está abierto
  state.tickerTimerId = setInterval(() => {
    if (state.isRunning && state.isExpanded) {
      updateLastSyncText();
    }
  }, 15000);

  // Refrescar al volver al tab solo si pasaron > 2 minutos y ya había cargado
  document.addEventListener('visibilitychange', () => {
    if (!state.isRunning || document.hidden) return;
    if (state.hasLoadedOrders && Date.now() - state.lastFullSyncAt > 120000) {
      fetchAllBlackFridayOrders({ silent: true });
    }
  }, { signal });
}

async function openBlackFridayCounter() {
  try {
    localStorage.removeItem(STORAGE_KEY_CLOSED);
  } catch (_) {}
  state.isClosed = false;

  // Si arrancó cerrado desde el inicio, resolver contexto y comercios ahora por primera vez
  if (!state.mode) {
    const ok = await prepareUserContext();
    if (!ok) return;
  }

  await startActiveCounter({ immediateFetch: true });
}

async function prepareUserContext() {
  const ctx = await resolveSessionContext();
  if (!ctx || !ctx.role) return false;

  if (ctx.role === 'admin') {
    state.mode = 'admin';
    return true;
  }
  if (ctx.role === 'client') {
    const resolved = await resolveClientCommerces(ctx.profile);
    if (resolved.assignedComercios.length === 0) return false;
    state.mode = 'client';
    state.assignedComercios = resolved.assignedComercios;
    state.companyQueryVariants = resolved.companyQueryVariants;
    state.companyLowerSet = resolved.companyLowerSet;
    state.conglomerateName = resolved.conglomerateName;
    return true;
  }
  return false;
}

async function initBlackFridayCounter() {
  if (state.initialized) return;
  state.initialized = true;

  window.refreshBlackFridayCounter = () => {
    if (state.isRunning) return fetchAllBlackFridayOrders();
  };
  window.closeBlackFridayCounter = () => shutdownBlackFridayCounter();
  window.openBlackFridayCounter = () => openBlackFridayCounter();

  // Si el usuario apagó el contador, NO hacer consultas a BD, NO abrir Realtime, NO montar DOM flotante
  let wasClosed = false;
  try {
    wasClosed = localStorage.getItem(STORAGE_KEY_CLOSED) === '1';
  } catch (_) {}

  if (wasClosed) {
    state.isClosed = true;
    // Esperar pasivamente (0 queries) a que admin.js / app.js terminen de cargar el perfil para mostrar el botón estático de reactivación
    const isClientSidebar = Boolean(document.querySelector('[data-sidebar-role="client"]'));
    let attempts = 0;
    const waitPassive = setInterval(() => {
      attempts++;
      const prof = isClientSidebar ? window.currentUserProfile : window.currentAdminProfile;
      if (prof && (prof.role === 'admin' || (prof.role === 'client' && prof.comercio))) {
        clearInterval(waitPassive);
        if (state.isClosed) mountReopenHeaderButton();
      } else if (prof && prof.role === 'observer') {
        clearInterval(waitPassive);
      } else if (attempts >= 30) {
        clearInterval(waitPassive);
      }
    }, 300);
    return;
  }

  const ok = await prepareUserContext();
  if (!ok) return;

  await startActiveCounter({ immediateFetch: false });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initBlackFridayCounter);
} else {
  initBlackFridayCounter();
}
