/**
 * WMS STOCKA - Módulo "Mapa Flota RM" (Sub-pestaña del Gestor de Pedidos Admin)
 *
 * Funcionalidades:
 * - Visualización geográfica interactiva (Canvas GPS) de las 36 comunas con cobertura RM.
 * - Dos fuentes de datos en vivo:
 *     1) Flujo Histórico Real desde Supabase (optiroute_orders + lightdata_envios + woodelivery_envios),
 *        deduplicado y geocodificado con zonas reales de WooDelivery (corrige "Santiago" mal etiquetado).
 *     2) Cola Actual (Agendas Hoy) desde window.loadedOrders en tiempo real.
 * - Simulador y editor interactivo para 1 a 4 vehículos (pincel clic en mapa + selector en tabla),
 *   verificación de colindancia geográfica, radio GPS medio (km), distancia a Ñuñoa/La Reina y balance diario.
 * - Escenarios prearmados (Cobertura STK Actual, Opción A 18 com, Opción B Sin Stgo, Modo Peak 9 com)
 *   + guardado directo a Cobertura STK (wms_config_options) sincronizado con Gestión de Agendas.
 */

import { supabase } from './supabase.js';

// ============================================================================
// 1. Catálogo Geográfico Real de las 36 Comunas RM + Bodegas + Colindancias
// ============================================================================
const WAREHOUSES = [
  { id: 'nunoa', name: 'Matriz Ñuñoa', short: 'Ñuñoa', lat: -33.4573, lng: -70.6052 },
  { id: 'lareina', name: 'CDD La Reina', short: 'La Reina', lat: -33.4487, lng: -70.5387 }
];

const RM_COMMUNES_META = [
  { key: 'las condes', name: 'Las Condes', lat: -33.4064, lng: -70.5534 },
  { key: 'nunoa', name: 'Ñuñoa', lat: -33.4537, lng: -70.5997 },
  { key: 'providencia', name: 'Providencia', lat: -33.4322, lng: -70.6104 },
  { key: 'santiago', name: 'Santiago', lat: -33.4477, lng: -70.6523 },
  { key: 'vitacura', name: 'Vitacura', lat: -33.3888, lng: -70.5703 },
  { key: 'la florida', name: 'La Florida', lat: -33.5321, lng: -70.5797 },
  { key: 'maipu', name: 'Maipú', lat: -33.5075, lng: -70.7651 },
  { key: 'lo barnechea', name: 'Lo Barnechea', lat: -33.3462, lng: -70.5238 },
  { key: 'puente alto', name: 'Puente Alto', lat: -33.5899, lng: -70.5661 },
  { key: 'colina', name: 'Colina', lat: -33.2537, lng: -70.6697 },
  { key: 'penalolen', name: 'Peñalolén', lat: -33.4878, lng: -70.5510 },
  { key: 'la reina', name: 'La Reina', lat: -33.4465, lng: -70.5473 },
  { key: 'san miguel', name: 'San Miguel', lat: -33.4963, lng: -70.6537 },
  { key: 'macul', name: 'Macul', lat: -33.4890, lng: -70.5991 },
  { key: 'huechuraba', name: 'Huechuraba', lat: -33.3589, lng: -70.6624 },
  { key: 'pudahuel', name: 'Pudahuel', lat: -33.4499, lng: -70.7866 },
  { key: 'san bernardo', name: 'San Bernardo', lat: -33.6061, lng: -70.6984 },
  { key: 'quilicura', name: 'Quilicura', lat: -33.3637, lng: -70.7292 },
  { key: 'la cisterna', name: 'La Cisterna', lat: -33.5275, lng: -70.6611 },
  { key: 'recoleta', name: 'Recoleta', lat: -33.4102, lng: -70.6421 },
  { key: 'estacion central', name: 'Est. Central', lat: -33.4598, lng: -70.7030 },
  { key: 'independencia', name: 'Independencia', lat: -33.4136, lng: -70.6621 },
  { key: 'conchali', name: 'Conchalí', lat: -33.3836, lng: -70.6781 },
  { key: 'quinta normal', name: 'Quinta Normal', lat: -33.4295, lng: -70.6977 },
  { key: 'cerrillos', name: 'Cerrillos', lat: -33.5008, lng: -70.7121 },
  { key: 'san joaquin', name: 'San Joaquín', lat: -33.4908, lng: -70.6271 },
  { key: 'pedro aguirre cerda', name: 'P.A. Cerda', lat: -33.4923, lng: -70.6739 },
  { key: 'la granja', name: 'La Granja', lat: -33.5394, lng: -70.6233 },
  { key: 'padre hurtado', name: 'Padre Hurtado', lat: -33.5684, lng: -70.8262 },
  { key: 'renca', name: 'Renca', lat: -33.4036, lng: -70.7118 },
  { key: 'cerro navia', name: 'Cerro Navia', lat: -33.4242, lng: -70.7399 },
  { key: 'el bosque', name: 'El Bosque', lat: -33.5605, lng: -70.6750 },
  { key: 'san ramon', name: 'San Ramón', lat: -33.5398, lng: -70.6438 },
  { key: 'lo prado', name: 'Lo Prado', lat: -33.4462, lng: -70.7211 },
  { key: 'la pintana', name: 'La Pintana', lat: -33.5794, lng: -70.6351 },
  { key: 'lo espejo', name: 'Lo Espejo', lat: -33.5180, lng: -70.6878 }
];

const RM_META_BY_KEY = new Map(RM_COMMUNES_META.map(c => [c.key, c]));
const RM_36_SET = new Set(RM_COMMUNES_META.map(c => c.key));

const RM_ADJACENCY = {
  'lo barnechea': ['vitacura', 'las condes', 'huechuraba', 'colina'],
  'vitacura': ['lo barnechea', 'las condes', 'providencia', 'recoleta', 'huechuraba'],
  'las condes': ['lo barnechea', 'vitacura', 'providencia', 'nunoa', 'la reina', 'penalolen'],
  'providencia': ['vitacura', 'las condes', 'nunoa', 'santiago', 'recoleta'],
  'nunoa': ['providencia', 'las condes', 'la reina', 'penalolen', 'macul', 'san joaquin', 'santiago'],
  'la reina': ['las condes', 'nunoa', 'penalolen'],
  'penalolen': ['las condes', 'la reina', 'nunoa', 'macul', 'la florida'],
  'macul': ['nunoa', 'penalolen', 'la florida', 'san joaquin'],
  'la florida': ['macul', 'penalolen', 'puente alto', 'la pintana', 'la granja', 'san joaquin'],
  'puente alto': ['la florida', 'la pintana', 'san bernardo'],
  'santiago': ['providencia', 'nunoa', 'san joaquin', 'san miguel', 'pedro aguirre cerda', 'estacion central', 'quinta normal', 'independencia', 'recoleta'],
  'san joaquin': ['santiago', 'nunoa', 'macul', 'la florida', 'la granja', 'san miguel'],
  'san miguel': ['santiago', 'san joaquin', 'la granja', 'san ramon', 'la cisterna', 'lo espejo', 'pedro aguirre cerda'],
  'la cisterna': ['san miguel', 'san ramon', 'el bosque', 'lo espejo'],
  'la granja': ['san joaquin', 'la florida', 'la pintana', 'san ramon', 'san miguel'],
  'san ramon': ['san miguel', 'la granja', 'la pintana', 'el bosque', 'la cisterna'],
  'la pintana': ['la granja', 'la florida', 'puente alto', 'san bernardo', 'el bosque', 'san ramon'],
  'el bosque': ['la cisterna', 'san ramon', 'la pintana', 'san bernardo', 'lo espejo'],
  'san bernardo': ['el bosque', 'la pintana', 'puente alto', 'lo espejo', 'maipu', 'padre hurtado'],
  'lo espejo': ['pedro aguirre cerda', 'san miguel', 'la cisterna', 'el bosque', 'san bernardo', 'cerrillos'],
  'pedro aguirre cerda': ['santiago', 'san miguel', 'lo espejo', 'cerrillos', 'estacion central'],
  'estacion central': ['santiago', 'pedro aguirre cerda', 'cerrillos', 'maipu', 'pudahuel', 'lo prado', 'quinta normal'],
  'cerrillos': ['estacion central', 'pedro aguirre cerda', 'lo espejo', 'maipu'],
  'maipu': ['cerrillos', 'estacion central', 'pudahuel', 'padre hurtado', 'san bernardo'],
  'padre hurtado': ['maipu', 'san bernardo'],
  'pudahuel': ['maipu', 'estacion central', 'lo prado', 'cerro navia', 'renca', 'quilicura'],
  'lo prado': ['pudahuel', 'estacion central', 'quinta normal', 'cerro navia'],
  'quinta normal': ['santiago', 'estacion central', 'lo prado', 'cerro navia', 'renca', 'independencia'],
  'cerro navia': ['pudahuel', 'lo prado', 'quinta normal', 'renca'],
  'renca': ['cerro navia', 'quinta normal', 'independencia', 'conchali', 'quilicura', 'pudahuel'],
  'independencia': ['santiago', 'quinta normal', 'renca', 'conchali', 'recoleta'],
  'recoleta': ['santiago', 'providencia', 'vitacura', 'huechuraba', 'conchali', 'independencia'],
  'conchali': ['independencia', 'recoleta', 'huechuraba', 'quilicura', 'renca'],
  'huechuraba': ['recoleta', 'vitacura', 'lo barnechea', 'colina', 'quilicura', 'conchali'],
  'quilicura': ['renca', 'conchali', 'huechuraba', 'colina', 'pudahuel'],
  'colina': ['quilicura', 'huechuraba', 'lo barnechea']
};

const COMUNA_ALIASES = {
  'santiago centro': 'santiago',
  'stgo': 'santiago',
  'stgo centro': 'santiago',
  'chicureo': 'colina',
  'est central': 'estacion central',
  'pac': 'pedro aguirre cerda',
  'san bernardo centro': 'san bernardo',
  'puente alto centro': 'puente alto',
  'nos': 'san bernardo',
  'ciudad satelite': 'maipu'
};

// Feriados fijos principales de Chile (mes-día) para cómputo de días hábiles
const CHILE_FIXED_HOLIDAYS_MD = new Set([
  '01-01', '05-01', '05-21', '06-29', '07-16', '08-15',
  '09-18', '09-19', '10-12', '10-31', '11-01', '12-08', '12-25'
]);

const VEHICLE_STYLES = {
  1: { name: 'Móvil 1', defaultSub: 'Oriente Alto', color: '#4f46e5' },
  2: { name: 'Móvil 2', defaultSub: 'Centro + Anillo', color: '#f59e0b' },
  3: { name: 'Móvil 3', defaultSub: 'Sur-Oriente', color: '#10b981' },
  4: { name: 'Móvil 4', defaultSub: 'Expansión', color: '#ec4899' }
};

const PRESET_SCENARIOS = {
  A: {
    id: 'A',
    label: 'Opción A · 18 com',
    vehicleCount: 3,
    names: { 1: 'Oriente Alto', 2: 'Centro + Anillo Urbano', 3: 'Sur-Oriente Cordillera' },
    assignments: {
      'las condes': 1, 'vitacura': 1, 'lo barnechea': 1,
      'providencia': 2, 'santiago': 2, 'san miguel': 2, 'san joaquin': 2, 'la cisterna': 2,
      'estacion central': 2, 'independencia': 2, 'recoleta': 2, 'huechuraba': 2,
      'nunoa': 3, 'la reina': 3, 'macul': 3, 'penalolen': 3, 'la florida': 3, 'puente alto': 3
    }
  },
  B: {
    id: 'B',
    label: 'Opción B · Sin Stgo',
    vehicleCount: 3,
    names: { 1: 'Oriente Alto', 2: 'Ñuñoa-Prov + Norte', 3: 'Sur-Oriente + Eje Sur' },
    assignments: {
      'las condes': 1, 'vitacura': 1, 'lo barnechea': 1,
      'providencia': 2, 'nunoa': 2, 'recoleta': 2, 'independencia': 2, 'huechuraba': 2, 'conchali': 2,
      'la reina': 3, 'macul': 3, 'penalolen': 3, 'la florida': 3, 'puente alto': 3,
      'san joaquin': 3, 'san miguel': 3, 'la cisterna': 3, 'la granja': 3
    }
  },
  PEAK: {
    id: 'PEAK',
    label: 'Modo Peak · 9 com',
    vehicleCount: 3,
    names: { 1: 'Las Condes + Vitacura', 2: 'Prov + Stgo + S.Miguel', 3: 'Ñuñoa + Reina + Macul + Peñ.' },
    assignments: {
      'las condes': 1, 'vitacura': 1,
      'providencia': 2, 'santiago': 2, 'san miguel': 2,
      'nunoa': 3, 'la reina': 3, 'macul': 3, 'penalolen': 3
    }
  }
};

const STORAGE_KEY_CUSTOM = 'wms_rm_fleet_custom_config_v1';

// ============================================================================
// 2. Utilidades Geográficas y de Normalización
// ============================================================================
function normComuna(str) {
  if (!str) return '';
  const cleaned = String(str)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z0-9\s,]/g, ' ')
    .split(',')[0]
    .replace(/\s+/g, ' ')
    .trim();
  return COMUNA_ALIASES[cleaned] || cleaned;
}

function normRef(str) {
  return String(str || '').trim().toUpperCase().replace(/^#/, '');
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Precalcular distancias a Matriz Ñuñoa y CDD La Reina
for (const c of RM_COMMUNES_META) {
  c.distNunoa = Number(haversineKm(WAREHOUSES[0].lat, WAREHOUSES[0].lng, c.lat, c.lng).toFixed(1));
  c.distLaReina = Number(haversineKm(WAREHOUSES[1].lat, WAREHOUSES[1].lng, c.lat, c.lng).toFixed(1));
}

function isZoneContiguous(keys) {
  if (keys.length <= 1) return true;
  const set = new Set(keys);
  const visited = new Set([keys[0]]);
  const queue = [keys[0]];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nb of (RM_ADJACENCY[cur] || [])) {
      if (set.has(nb) && !visited.has(nb)) {
        visited.add(nb);
        queue.push(nb);
      }
    }
  }
  return visited.size === set.size;
}

function toChileDateInfo(isoStr) {
  if (!isoStr) return null;
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return null;
  // Offset estándar Chile continental (-3h verano / -4h invierno, aproximado con Intl)
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Santiago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short'
    }).formatToParts(d);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const date = `${map.year}-${map.month}-${map.day}`;
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return { date, dow: dowMap[map.weekday] ?? d.getUTCDay() };
  } catch {
    const cl = new Date(d.getTime() - 3 * 3600 * 1000);
    return { date: cl.toISOString().slice(0, 10), dow: cl.getUTCDay() };
  }
}

function getTodayChileStr() {
  return toChileDateInfo(new Date().toISOString())?.date || new Date().toISOString().slice(0, 10);
}

function addDaysStr(dateStr, delta) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function countBusinessDays(startStr, endStr) {
  let count = 0;
  for (let d = new Date(startStr + 'T12:00:00Z'); d <= new Date(endStr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = d.toISOString().slice(0, 10);
    const dw = d.getUTCDay();
    if (dw >= 1 && dw <= 5 && !CHILE_FIXED_HOLIDAYS_MD.has(ds.slice(5))) {
      count++;
    }
  }
  return Math.max(1, count);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================================
// 3. Estado del Módulo
// ============================================================================
function loadSavedCustomConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CUSTOM);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.assignments) return parsed;
  } catch {}
  return null;
}

const todayStr = getTodayChileStr();

const state = {
  dataSource: 'history',         // 'history' | 'queue'
  periodPreset: '30d',           // '7d' | '14d' | '30d' | '45d' | 'custom'
  startDate: addDaysStr(todayStr, -29),
  endDate: todayStr,
  includeFlex: false,
  prorate5d: true,
  scenarioId: 'A',               // 'STK_ACTUAL' | 'A' | 'B' | 'PEAK' | 'CUSTOM'
  vehicleCount: 3,
  targetStopsPerVeh: 32,
  maxStopsPerVeh: 42,
  activeBrush: 1,                // 1..4 o 0 (Alpha)
  assignments: { ...PRESET_SCENARIOS.A.assignments },
  vehicleNames: { ...PRESET_SCENARIOS.A.names },
  hoverKey: null,
  zoom: 1,
  searchQuery: '',
  sortCol: 'metric',
  sortDir: 'desc',
  isLoading: false,
  loadError: null,
  historyCache: new Map(),       // `${start}_${end}` -> aggregated payload
  currentData: null,
  projectedBubbles: [],
  resizeObserver: null,
  themeObserver: null,
  initializedDom: false
};

window.rmFleetMapState = state;

// ============================================================================
// 4. Carga de Datos (Supabase Histórico Geocodificado + Cola Agendas en Vivo)
// ============================================================================
async function fetchPaginated(table, columns, applyFilter, maxRows = 12000) {
  const PAGE = 1000;
  let all = [];
  let from = 0;
  while (from < maxRows) {
    let q = supabase.from(table).select(columns).range(from, from + PAGE - 1);
    if (applyFilter) q = applyFilter(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < PAGE) break;
    from += PAGE;
  }
  return all;
}

function createEmptyCommuneStats() {
  const map = {};
  for (const c of RM_COMMUNES_META) {
    map[c.key] = {
      key: c.key,
      name: c.name,
      lat: c.lat,
      lng: c.lng,
      distNunoa: c.distNunoa,
      distLaReina: c.distLaReina,
      optiTotal: 0,
      optiWd: 0,
      ldTotal: 0,
      ldWd: 0,
      flexTotal: 0,
      flexWd: 0,
      queueTotal: 0,
      queueStk: 0,
      queueAlpha: 0,
      queueFlex: 0
    };
  }
  return map;
}

function buildQueueDataset() {
  const map = createEmptyCommuneStats();
  const orders = Array.isArray(window.loadedOrders) ? window.loadedOrders : [];
  let totalRm = 0;
  let totalSkippedNonRm = 0;

  for (const o of orders) {
    if (!o || o._isOverdueBacklog) continue;
    const st = String(o.status || '').toLowerCase().trim();
    const wms = String(o.estado_wms || '').trim();
    if (['despachado', 'cancelado', 'entregado', 'retirado', 'archivado'].includes(st)) continue;
    if (['Despachado', 'Cancelado', 'Archivado', 'Entregado'].includes(wms)) continue;

    const cat = String(o.categoria_entrega || 'DISTRIBUCIÓN').toUpperCase();
    if (cat.includes('RETIRO') || cat.includes('POS') || cat.includes('INVERSA')) continue;

    const ag = String(o.agenda || '').toUpperCase().trim();
    if (['RETIRO', 'COMPRA EN BODEGA', 'LOGISTICA INVERSA', 'CENTRO DE ENVIOS', 'FALABELLA', 'PARIS', 'WALMART', 'FULL MERCADOLIBRE'].includes(ag)) {
      continue;
    }

    const cKey = normComuna(o.shipping_city || o.comuna_destino);
    if (!RM_36_SET.has(cKey)) {
      totalSkippedNonRm++;
      continue;
    }

    const rec = map[cKey];
    totalRm++;
    const op = String(o.operador || '').toUpperCase();
    const isFlex = ag === 'FLEX' || String(o.external_platform || '').toLowerCase() === 'mercadolibre';
    const isStk = ag === 'STK' || op.includes('STOCKA') || Boolean(o.optiroute_id);

    if (isFlex) {
      rec.queueFlex++;
      rec.flexTotal++;
      rec.flexWd++;
    } else {
      rec.queueTotal++;
      if (isStk) {
        rec.queueStk++;
        rec.optiTotal++;
        rec.optiWd++;
      } else {
        rec.queueAlpha++;
        rec.ldTotal++;
        rec.ldWd++;
      }
    }
  }

  return {
    mode: 'queue',
    businessDays: 1,
    communes: map,
    santiagoRawCount: 0,
    santiagoCorrectedCount: 0,
    totalRmOrders: totalRm,
    totalNonRmSkipped: totalSkippedNonRm,
    fetchedAt: new Date()
  };
}

async function fetchHistoryDataset(startDate, endDate, forceRefresh = false) {
  const cacheKey = `${startDate}_${endDate}`;
  if (!forceRefresh && state.historyCache.has(cacheKey)) {
    return state.historyCache.get(cacheKey);
  }

  // Margen +/- 1 día en UTC para cubrir huso horario Chile
  const startIso = addDaysStr(startDate, -1) + 'T00:00:00Z';
  const endIso = addDaysStr(endDate, 1) + 'T23:59:59Z';

  const [optiRows, ldRows, wdRows] = await Promise.all([
    fetchPaginated(
      'optiroute_orders',
      'id,referencia,status,created_at,updated_at,comuna_destino',
      q => q.gte('created_at', startIso).lte('created_at', endIso)
    ),
    fetchPaginated(
      'lightdata_envios',
      'id,tracking,status,comuna_destino,fecha_creacion_lightdata,created_at',
      q => q.gte('created_at', startIso).lte('created_at', endIso)
    ),
    fetchPaginated(
      'woodelivery_envios',
      'external_key,source_kind,my_id,status_desc,zone_name,wd_created_at,created_at',
      q => q.gte('created_at', startIso).lte('created_at', endIso)
    )
  ]);

  const map = createEmptyCommuneStats();
  const wdByExtKey = new Map();
  const wdByMyId = new Map();

  for (const w of wdRows) {
    if (w.external_key) wdByExtKey.set(String(w.external_key).trim(), w);
    if (w.my_id) wdByMyId.set(normRef(w.my_id), w);
  }

  const optiDeliveredRefs = new Set();

  // 1) Optiroute (flota propia)
  for (const r of optiRows) {
    const st = String(r.status || '').toUpperCase().trim();
    if (!['DELIVERED', 'SKIPPED', 'SCHEDULED', 'ONROUTE', 'ONGOING', 'ARRIVED'].includes(st)) continue;

    const dt = toChileDateInfo(r.created_at);
    if (!dt || dt.date < startDate || dt.date > endDate) continue;

    const ref = normRef(r.referencia);
    if (st === 'DELIVERED' && ref) {
      optiDeliveredRefs.add(ref);
      optiDeliveredRefs.add(ref.replace(/#/g, ''));
    }

    const cKey = normComuna(r.comuna_destino);
    if (!RM_36_SET.has(cKey)) continue;

    const isBday = dt.dow >= 1 && dt.dow <= 5 && !CHILE_FIXED_HOLIDAYS_MD.has(dt.date.slice(5));
    map[cKey].optiTotal++;
    if (isBday) map[cKey].optiWd++;
  }

  // 2) LightData / Alpha Group (geocodificado vía WooDelivery zone_name)
  let santiagoRawCount = 0;
  let santiagoCorrectedCount = 0;

  for (const r of ldRows) {
    if (String(r.status || '').toLowerCase().trim() === 'cancelado') continue;
    const ref = normRef(r.tracking);
    const refNoHash = ref.replace(/#/g, '');
    if (ref && (optiDeliveredRefs.has(ref) || optiDeliveredRefs.has(refNoHash))) continue;

    const dt = toChileDateInfo(r.fecha_creacion_lightdata || r.created_at);
    if (!dt || dt.date < startDate || dt.date > endDate) continue;

    const rawC = normComuna(r.comuna_destino);
    const w = wdByExtKey.get(String(r.id).trim()) || (ref ? wdByMyId.get(ref) : null);
    const wdZoneC = w ? normComuna(String(w.zone_name || '').split('|')[0]) : '';

    if (rawC === 'santiago') {
      santiagoRawCount++;
      if (RM_36_SET.has(wdZoneC) && wdZoneC !== 'santiago') {
        santiagoCorrectedCount++;
      }
    }

    const finalC = RM_36_SET.has(wdZoneC) ? wdZoneC : rawC;
    if (!RM_36_SET.has(finalC)) continue;

    const isBday = dt.dow >= 1 && dt.dow <= 5 && !CHILE_FIXED_HOLIDAYS_MD.has(dt.date.slice(5));
    map[finalC].ldTotal++;
    if (isBday) map[finalC].ldWd++;
  }

  // 3) MercadoLibre Flex desde WooDelivery
  for (const w of wdRows) {
    if (w.source_kind !== 'meli_flex') continue;
    if (String(w.status_desc || '').toLowerCase().trim() === 'cancelled') continue;

    const dt = toChileDateInfo(w.wd_created_at || w.created_at);
    if (!dt || dt.date < startDate || dt.date > endDate) continue;

    const wdZoneC = normComuna(String(w.zone_name || '').split('|')[0]);
    if (!RM_36_SET.has(wdZoneC)) continue;

    const isBday = dt.dow >= 1 && dt.dow <= 5 && !CHILE_FIXED_HOLIDAYS_MD.has(dt.date.slice(5));
    map[wdZoneC].flexTotal++;
    if (isBday) map[wdZoneC].flexWd++;
  }

  const businessDays = countBusinessDays(startDate, endDate);
  const payload = {
    mode: 'history',
    startDate,
    endDate,
    businessDays,
    communes: map,
    santiagoRawCount,
    santiagoCorrectedCount,
    fetchedAt: new Date()
  };

  state.historyCache.set(cacheKey, payload);
  return payload;
}

// ============================================================================
// 5. Cálculos de Métricas por Comuna y Vehículo
// ============================================================================
function getCommuneMetric(rec) {
  if (!rec || !state.currentData) return 0;
  const bDays = Math.max(1, state.currentData.businessDays || 1);
  if (state.dataSource === 'queue') {
    return rec.queueTotal + (state.includeFlex ? rec.queueFlex : 0);
  }
  const base = state.prorate5d ? (rec.optiTotal + rec.ldTotal) / bDays : (rec.optiWd + rec.ldWd) / bDays;
  const flex = state.includeFlex
    ? (state.prorate5d ? rec.flexTotal / bDays : rec.flexWd / bDays)
    : 0;
  return base + flex;
}

function getCommuneTotalPeriod(rec) {
  if (!rec) return 0;
  if (state.dataSource === 'queue') {
    return rec.queueTotal + (state.includeFlex ? rec.queueFlex : 0);
  }
  return rec.optiTotal + rec.ldTotal + (state.includeFlex ? rec.flexTotal : 0);
}

function computeVehicleStats(vid) {
  const keys = RM_COMMUNES_META
    .map(c => c.key)
    .filter(k => (state.assignments[k] || 0) === vid);

  const comms = state.currentData ? state.currentData.communes : createEmptyCommuneStats();
  let metricSum = 0;
  let periodTotal = 0;
  let alphaPeriod = 0;
  let optiPeriod = 0;
  let flexPeriod = 0;

  let wLat = 0, wLng = 0, wSum = 0;
  for (const k of keys) {
    const rec = comms[k];
    const m = getCommuneMetric(rec);
    metricSum += m;
    periodTotal += getCommuneTotalPeriod(rec);
    alphaPeriod += rec.ldTotal;
    optiPeriod += rec.optiTotal;
    flexPeriod += rec.flexTotal;

    const w = Math.max(0.2, m);
    wLat += rec.lat * w;
    wLng += rec.lng * w;
    wSum += w;
  }

  let radiusKm = 0;
  let distNunoa = 0;
  let distLaReina = 0;
  if (keys.length > 0 && wSum > 0) {
    const cLat = wLat / wSum;
    const cLng = wLng / wSum;
    let rAcc = 0;
    for (const k of keys) {
      const rec = comms[k];
      const w = Math.max(0.2, getCommuneMetric(rec));
      rAcc += haversineKm(cLat, cLng, rec.lat, rec.lng) * w;
    }
    radiusKm = rAcc / wSum;
    distNunoa = haversineKm(WAREHOUSES[0].lat, WAREHOUSES[0].lng, cLat, cLng);
    distLaReina = haversineKm(WAREHOUSES[1].lat, WAREHOUSES[1].lng, cLat, cLng);
  }

  const bDays = Math.max(1, state.currentData?.businessDays || 1);
  const alphaMonthlyEst = state.dataSource === 'history' ? (alphaPeriod / bDays) * 21.5 : 0;

  return {
    vid,
    keys,
    contiguous: isZoneContiguous(keys),
    metricSum,
    periodTotal,
    alphaPeriod,
    optiPeriod,
    flexPeriod,
    alphaMonthlyEst,
    radiusKm,
    distNunoa,
    distLaReina
  };
}

function getAssignedFleetKeys() {
  return RM_COMMUNES_META
    .map(c => c.key)
    .filter(k => {
      const v = state.assignments[k] || 0;
      return v >= 1 && v <= state.vehicleCount;
    });
}

// ============================================================================
// 6. Acciones de Escenarios, Edición e Integración con Cobertura STK
// ============================================================================
function applyScenario(scenarioId) {
  state.scenarioId = scenarioId;

  if (scenarioId === 'STK_ACTUAL') {
    const stkSet = window.coberturaStkComunas instanceof Set ? window.coberturaStkComunas : new Set();
    const map = {};
    for (const k of stkSet) {
      const nk = normComuna(k);
      if (RM_36_SET.has(nk)) map[nk] = 1;
    }
    state.assignments = map;
    state.vehicleCount = Math.max(1, state.vehicleCount);
    state.vehicleNames = { 1: 'Cobertura STK Actual', 2: 'Móvil 2 (Libre)', 3: 'Móvil 3 (Libre)', 4: 'Móvil 4 (Libre)' };
  } else if (scenarioId === 'CUSTOM') {
    const saved = loadSavedCustomConfig();
    if (saved) {
      state.assignments = { ...saved.assignments };
      state.vehicleCount = saved.vehicleCount || 3;
      state.vehicleNames = { ...(saved.vehicleNames || PRESET_SCENARIOS.A.names) };
    }
  } else if (PRESET_SCENARIOS[scenarioId]) {
    const p = PRESET_SCENARIOS[scenarioId];
    state.vehicleCount = p.vehicleCount;
    state.assignments = { ...p.assignments };
    state.vehicleNames = { ...p.names };
  }

  if (state.activeBrush > state.vehicleCount) state.activeBrush = 1;
  updateUI();
}

function assignCommune(comunaKey, targetVeh) {
  if (!RM_36_SET.has(comunaKey)) return;
  const v = Number(targetVeh) || 0;
  if (v === 0) {
    delete state.assignments[comunaKey];
  } else {
    state.assignments[comunaKey] = v;
  }
  state.scenarioId = 'CUSTOM';
  persistCustomConfig();
  updateUI();
}

function toggleCommuneWithBrush(comunaKey) {
  const cur = state.assignments[comunaKey] || 0;
  const next = cur === state.activeBrush ? 0 : state.activeBrush;
  assignCommune(comunaKey, next);
}

function persistCustomConfig() {
  try {
    localStorage.setItem(STORAGE_KEY_CUSTOM, JSON.stringify({
      vehicleCount: state.vehicleCount,
      assignments: state.assignments,
      vehicleNames: state.vehicleNames
    }));
  } catch {}
}

function setVehicleCount(n) {
  const next = Math.max(1, Math.min(4, Number(n) || 3));
  state.vehicleCount = next;
  // Liberar comunas que excedan la nueva cantidad de vehículos
  for (const k of Object.keys(state.assignments)) {
    if (state.assignments[k] > next) delete state.assignments[k];
  }
  if (state.activeBrush > next) state.activeBrush = next;
  if (state.scenarioId === 'CUSTOM') persistCustomConfig();
  updateUI();
}

async function applyToCoberturaStk() {
  const selectedKeys = getAssignedFleetKeys().sort();
  const prevSet = window.coberturaStkComunas instanceof Set ? window.coberturaStkComunas : new Set();
  const added = selectedKeys.filter(k => !prevSet.has(k));
  const removed = [...prevSet].filter(k => RM_36_SET.has(k) && !selectedKeys.includes(k));

  const formatList = arr => arr.length
    ? arr.map(k => RM_META_BY_KEY.get(k)?.name || k).join(', ')
    : 'Ninguna';

  let confirmed = true;
  if (typeof window.Swal !== 'undefined') {
    const res = await window.Swal.fire({
      title: '¿Aplicar a Cobertura STK?',
      html: `
        <div style="text-align:left; font-size:0.86rem; line-height:1.5;">
          <p style="margin-bottom:0.6rem;">Se guardarán <b>${selectedKeys.length} comunas RM</b> (Móvil 1 a Móvil ${state.vehicleCount}) como cobertura activa de flota propia en <b>Gestión de Agendas</b>.</p>
          <div style="padding:0.5rem 0.65rem; border-radius:8px; background:rgba(16,185,129,0.08); border:1px solid rgba(16,185,129,0.25); margin-bottom:0.45rem;">
            <b style="color:#059669;">+ Se agregan (${added.length}):</b> ${escapeHtml(formatList(added))}
          </div>
          <div style="padding:0.5rem 0.65rem; border-radius:8px; background:rgba(239,68,68,0.08); border:1px solid rgba(239,68,68,0.25);">
            <b style="color:#dc2626;">− Salen a Alpha (${removed.length}):</b> ${escapeHtml(formatList(removed))}
          </div>
        </div>
      `,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Guardar Cobertura STK',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5'
    });
    confirmed = res.isConfirmed;
  } else {
    confirmed = window.confirm(`¿Guardar ${selectedKeys.length} comunas como Cobertura STK activa?`);
  }

  if (!confirmed) return;

  try {
    // Misma estrategia de persistencia que js/agendas_grid.js
    try {
      await supabase.from('wms_config_options').delete().eq('type', 'cobertura_stk_comuna');
      if (selectedKeys.length > 0) {
        const rows = selectedKeys.map(k => ({ type: 'cobertura_stk_comuna', value: k }));
        const { error: insErr } = await supabase.from('wms_config_options').insert(rows);
        if (insErr) throw insErr;
      }
      await supabase.from('wms_config_options').delete().eq('type', 'keyword_retiro').like('value', '__STK_COMUNAS__:%');
    } catch (nativeErr) {
      console.warn('[MapaFlotaRM] Usando fallback __STK_COMUNAS__ en wms_config_options:', nativeErr.message);
      await supabase.from('wms_config_options').delete().eq('type', 'keyword_retiro').like('value', '__STK_COMUNAS__:%');
      if (selectedKeys.length > 0) {
        const { error: fbErr } = await supabase.from('wms_config_options').insert([{
          type: 'keyword_retiro',
          value: '__STK_COMUNAS__:' + JSON.stringify(selectedKeys)
        }]);
        if (fbErr) throw fbErr;
      }
    }

    window.coberturaStkComunas = new Set(selectedKeys);
    localStorage.setItem('wms_cobertura_stk_comunas', JSON.stringify(selectedKeys));

    const agendasBadge = document.getElementById('agendas-stk-badge');
    if (agendasBadge) agendasBadge.textContent = `${selectedKeys.length}/36`;

    const tabBadge = document.getElementById('rm-fleet-tab-badge');
    if (tabBadge) tabBadge.textContent = `${selectedKeys.length}/36 STK`;

    if (typeof window.Swal !== 'undefined') {
      window.Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: `Cobertura STK actualizada (${selectedKeys.length} comunas)`,
        showConfirmButton: false,
        timer: 2600
      });
    }
    updateUI();
  } catch (err) {
    console.error('[MapaFlotaRM] Error guardando Cobertura STK:', err);
    if (typeof window.Swal !== 'undefined') {
      window.Swal.fire('Error', 'No se pudo guardar la Cobertura STK: ' + err.message, 'error');
    }
  }
}

function jumpToAgendasWithCommune(comunaName) {
  if (typeof window.switchOrdersSubView === 'function') {
    window.switchOrdersSubView('agendas_grid');
    setTimeout(() => {
      const searchInput = document.getElementById('agendas-search-input');
      if (searchInput) {
        searchInput.value = comunaName;
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, 120);
  }
}

// ============================================================================
// 7. Renderizado del Canvas GPS Interactivo
// ============================================================================
function getCanvasThemeTokens() {
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const readVar = (name, fb) =>
    rootStyle.getPropertyValue(name).trim() || bodyStyle.getPropertyValue(name).trim() || fb;

  return {
    textMain: readVar('--color-text-main', '#0f172a'),
    textMuted: readVar('--color-text-muted', '#64748b'),
    border: readVar('--color-border', '#e2e8f0'),
    surface: readVar('--color-surface', '#ffffff'),
    bg: readVar('--color-bg', '#f8fafc')
  };
}

function drawFleetCanvas() {
  const canvas = document.getElementById('rm-fleet-canvas');
  if (!canvas || !canvas.parentElement) return;

  const rect = canvas.parentElement.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;

  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(rect.width * dpr);
  canvas.height = Math.floor(rect.height * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const W = rect.width;
  const H = rect.height;
  const theme = getCanvasThemeTokens();
  const comms = state.currentData ? state.currentData.communes : createEmptyCommuneStats();

  ctx.clearRect(0, 0, W, H);

  // Límites geográficos de las 36 comunas RM centrados en Gran Santiago
  const centerLat = -33.445;
  const centerLng = -70.635;
  const baseLatSpan = 0.395 / state.zoom;
  const baseLngSpan = 0.365 / state.zoom;
  const minLat = centerLat - baseLatSpan / 2;
  const maxLat = centerLat + baseLatSpan / 2;
  const minLng = centerLng - baseLngSpan / 2;
  const maxLng = centerLng + baseLngSpan / 2;

  const padL = 24, padR = 38, padT = 26, padB = 34;
  const mapW = W - padL - padR;
  const mapH = H - padT - padB;
  const cosLat = 0.834;
  const lonSpanAdj = (maxLng - minLng) * cosLat;
  const latSpanAdj = maxLat - minLat;
  const scale = Math.min(mapW / lonSpanAdj, mapH / latSpanAdj);
  const ox = padL + (mapW - lonSpanAdj * scale) / 2;
  const oy = padT + (mapH - latSpanAdj * scale) / 2;

  const proj = (lat, lng) => ({
    x: ox + (lng - minLng) * cosLat * scale,
    y: oy + (maxLat - lat) * scale
  });

  // 1) Grilla sutil de orientación cardinal
  ctx.strokeStyle = theme.border;
  ctx.globalAlpha = 0.4;
  ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) {
    const gy = padT + (mapH * i) / 4;
    ctx.beginPath(); ctx.moveTo(padL, gy); ctx.lineTo(W - padR, gy); ctx.stroke();
    const gx = padL + (mapW * i) / 4;
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, H - padB); ctx.stroke();
  }
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = theme.textMuted;
  ctx.font = '600 10px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('NORTE', W / 2, 14);
  ctx.fillText('SUR', W / 2, H - 10);
  ctx.globalAlpha = 1;

  // 2) Enlaces radiales por vehículo
  for (let vid = 1; vid <= state.vehicleCount; vid++) {
    const keys = RM_COMMUNES_META.map(c => c.key).filter(k => (state.assignments[k] || 0) === vid);
    if (keys.length < 2) continue;
    const pts = keys.map(k => proj(comms[k].lat, comms[k].lng));
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    ctx.strokeStyle = VEHICLE_STYLES[vid].color;
    ctx.globalAlpha = 0.28;
    ctx.lineWidth = 1.7;
    for (const p of pts) {
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  // 3) Burbujas por comuna
  const values = RM_COMMUNES_META.map(c => getCommuneMetric(comms[c.key]));
  const maxVal = Math.max(...values, 1);

  state.projectedBubbles = RM_COMMUNES_META.map(c => {
    const rec = comms[c.key];
    const val = getCommuneMetric(rec);
    const p = proj(c.lat, c.lng);
    const vid = (state.assignments[c.key] || 0) <= state.vehicleCount ? (state.assignments[c.key] || 0) : 0;
    const r = Math.max(5.5, Math.min(25, 5 + Math.sqrt(val / maxVal) * 19));
    return { key: c.key, rec, val, vid, x: p.x, y: p.y, r };
  });

  // Dibujar Alpha abajo y vehículos asignados encima
  const sortedDraw = [...state.projectedBubbles].sort((a, b) => (a.vid === 0 ? -1 : 1) - (b.vid === 0 ? -1 : 1));
  for (const b of sortedDraw) {
    const isHover = state.hoverKey === b.key;
    const fillCol = b.vid === 0 ? theme.textMuted : VEHICLE_STYLES[b.vid].color;
    const drawR = isHover ? b.r + 2.5 : b.r;

    ctx.beginPath();
    ctx.arc(b.x, b.y, drawR, 0, Math.PI * 2);
    ctx.fillStyle = fillCol;
    ctx.globalAlpha = b.vid === 0 ? (isHover ? 0.58 : 0.24) : (isHover ? 0.94 : 0.72);
    ctx.fill();

    ctx.lineWidth = isHover ? 2.4 : 1.25;
    ctx.strokeStyle = isHover ? theme.textMain : fillCol;
    ctx.globalAlpha = isHover ? 1 : (b.vid === 0 ? 0.5 : 0.95);
    ctx.stroke();

    // Mostrar número dentro de burbujas grandes
    if (b.r >= 13 && b.val >= 1) {
      ctx.globalAlpha = 0.96;
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 10px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(state.dataSource === 'queue' ? String(Math.round(b.val)) : b.val.toFixed(0), b.x, b.y);
      ctx.textBaseline = 'alphabetic';
    }
  }
  ctx.globalAlpha = 1;

  // 4) Etiquetas inteligentes (Top comunas + zoom alto + hover)
  const alwaysLabel = new Set([
    'las condes', 'nunoa', 'providencia', 'santiago', 'vitacura',
    'lo barnechea', 'la florida', 'puente alto', 'maipu', 'colina',
    'san miguel', 'penalolen', 'la reina', 'huechuraba', 'san bernardo', 'macul'
  ]);
  ctx.font = '600 10.5px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';

  for (const b of state.projectedBubbles) {
    const show = state.hoverKey === b.key || state.zoom >= 1.35 || alwaysLabel.has(b.key);
    if (!show) continue;
    const dy = b.key === 'nunoa' ? b.r + 11 : (b.key === 'macul' ? b.r + 11 : -b.r - 4);
    ctx.fillStyle = theme.textMain;
    ctx.globalAlpha = b.vid === 0 && state.hoverKey !== b.key ? 0.62 : 0.96;
    ctx.fillText(b.rec.name, b.x, b.y + dy);
  }
  ctx.globalAlpha = 1;

  // 5) Pines triangulares de Bodegas (Ñuñoa + La Reina)
  for (const wh of WAREHOUSES) {
    const p = proj(wh.lat, wh.lng);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y - 7);
    ctx.lineTo(p.x - 6, p.y + 5);
    ctx.lineTo(p.x + 6, p.y + 5);
    ctx.closePath();
    ctx.fillStyle = theme.textMain;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = theme.surface;
    ctx.stroke();
  }
}

// ============================================================================
// 8. Renderizado del DOM (Toolbar, Mapa, Tarjetas Vehículos y Tabla 36 RM)
// ============================================================================
function buildShellHtml() {
  return `
    <div class="rm-fleet-root" id="rm-fleet-root">
      <!-- Toolbar Superior -->
      <div class="rm-fleet-toolbar">
        <div class="rm-fleet-toolbar-row">
          <!-- Fuente de Datos -->
          <div class="rm-fleet-group">
            <div class="rm-fleet-segmented" id="rm-source-seg">
              <button type="button" class="rm-fleet-seg-btn" data-src="history">
                <i class="ri-bar-chart-2-line"></i> Flujo Histórico RM
              </button>
              <button type="button" class="rm-fleet-seg-btn" data-src="queue">
                <i class="ri-inbox-unarchive-line"></i> Cola Agendas (Hoy)
              </button>
            </div>

            <!-- Selector de período (solo en modo histórico) -->
            <div class="rm-fleet-group" id="rm-period-controls">
              <div class="rm-fleet-segmented" id="rm-period-seg">
                <button type="button" class="rm-fleet-seg-btn" data-period="7d">7d</button>
                <button type="button" class="rm-fleet-seg-btn" data-period="14d">14d</button>
                <button type="button" class="rm-fleet-seg-btn" data-period="30d">30d</button>
                <button type="button" class="rm-fleet-seg-btn" data-period="45d">45d</button>
              </div>
              <input type="date" id="rm-date-start" class="rm-fleet-date-input" title="Fecha inicio" />
              <span style="font-size:0.72rem; color:var(--color-text-muted);">a</span>
              <input type="date" id="rm-date-end" class="rm-fleet-date-input" title="Fecha término" />
              <button type="button" id="rm-btn-refresh-history" class="rm-fleet-chip-btn" title="Recargar datos reales desde Supabase">
                <i class="ri-refresh-line" id="rm-refresh-icon"></i> Actualizar
              </button>
            </div>
          </div>

          <!-- Acción principal: Guardar a Cobertura STK -->
          <div class="rm-fleet-group">
            <button type="button" id="rm-btn-apply-stk" class="rm-fleet-btn-primary" title="Guarda las comunas asignadas a tus vehículos como Cobertura STK activa en Gestión de Agendas">
              <i class="ri-save-3-line"></i> Aplicar a Cobertura STK
            </button>
          </div>
        </div>

        <!-- Fila 2: Escenarios + Cantidad de Vehículos + Opciones -->
        <div class="rm-fleet-toolbar-row">
          <div class="rm-fleet-group" id="rm-scenario-bar">
            <button type="button" class="rm-fleet-chip-btn" data-sc="STK_ACTUAL"><i class="ri-checkbox-circle-line"></i> STK Actual</button>
            <button type="button" class="rm-fleet-chip-btn" data-sc="A"><i class="ri-award-line"></i> Opción A · 18 com</button>
            <button type="button" class="rm-fleet-chip-btn" data-sc="B">Opción B · Sin Stgo</button>
            <button type="button" class="rm-fleet-chip-btn" data-sc="PEAK"><i class="ri-flashlight-line"></i> Modo Peak · 9 com</button>
            <button type="button" class="rm-fleet-chip-btn" data-sc="CUSTOM"><i class="ri-edit-2-line"></i> Personalizado</button>
          </div>

          <div class="rm-fleet-group">
            <span style="font-size:0.73rem; font-weight:600; color:var(--color-text-muted);">Vehículos:</span>
            <div class="rm-fleet-segmented" id="rm-veh-count-seg">
              <button type="button" class="rm-fleet-seg-btn" data-vcount="1">1</button>
              <button type="button" class="rm-fleet-seg-btn" data-vcount="2">2</button>
              <button type="button" class="rm-fleet-seg-btn" data-vcount="3">3</button>
              <button type="button" class="rm-fleet-seg-btn" data-vcount="4">4</button>
            </div>
            <label class="rm-fleet-check" title="Incluir pedidos MercadoLibre Flex geocodificados">
              <input type="checkbox" id="rm-chk-flex" /> + ML Flex
            </label>
            <label class="rm-fleet-check" id="rm-wrap-prorate" title="Prorratear volumen de sábados/domingos en los días hábiles Lun-Vie (desmarca para ver solo Lun-Vie puros)">
              <input type="checkbox" id="rm-chk-prorate" checked /> Sem / 5d háb.
            </label>
          </div>
        </div>

        <!-- Barra de estado e alertas geocodificación -->
        <div class="rm-fleet-status-strip" id="rm-status-strip"></div>
      </div>

      <!-- Cuerpo Principal: Mapa + Panel Vehículos -->
      <div class="rm-fleet-main-grid">
        <!-- Mapa GPS -->
        <div class="rm-fleet-map-card">
          <div class="rm-fleet-map-header">
            <div class="rm-fleet-brush-bar" id="rm-brush-bar"></div>
            <span style="font-size:0.71rem; color:var(--color-text-muted);">
              <i class="ri-cursor-line"></i> Haz clic en una comuna para asignarla o liberarla
            </span>
          </div>
          <div class="rm-fleet-canvas-wrap">
            <canvas id="rm-fleet-canvas"></canvas>
            <div class="rm-fleet-map-zoom">
              <button type="button" class="rm-fleet-zoom-btn" id="rm-zoom-in" title="Acercar">+</button>
              <button type="button" class="rm-fleet-zoom-btn" id="rm-zoom-out" title="Alejar">−</button>
              <button type="button" class="rm-fleet-zoom-btn" id="rm-zoom-reset" title="Restablecer vista"><i class="ri-focus-3-line"></i></button>
            </div>
            <div class="rm-fleet-map-legend">
              <span>▲ Bodegas: <b>Ñuñoa</b> y <b>La Reina</b></span>
              <span>● Tamaño = volumen de pedidos</span>
              <span>○ Gris = Alpha / Periferia</span>
            </div>
            <div class="rm-fleet-tooltip" id="rm-fleet-tooltip" style="display:none;"></div>
            <div class="rm-fleet-loading-overlay" id="rm-fleet-loading" style="display:none;">
              <div class="rm-fleet-loading-pill">
                <i class="ri-loader-4-line rm-fleet-spin" style="color:var(--color-primary); font-size:1rem;"></i>
                <span id="rm-loading-text">Cargando flujos reales RM desde Supabase...</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Panel Derecho: KPIs + Tarjetas por Vehículo -->
        <div class="rm-fleet-side">
          <div class="rm-fleet-kpis-grid" id="rm-kpis-grid"></div>
          <div class="rm-fleet-veh-list" id="rm-veh-list"></div>
        </div>
      </div>

      <!-- Tabla Detallada de las 36 Comunas RM -->
      <div class="rm-fleet-table-card">
        <div class="rm-fleet-table-head">
          <div style="display:flex; align-items:center; gap:0.55rem; flex-wrap:wrap;">
            <strong style="font-size:0.86rem; color:var(--color-text-main); display:inline-flex; align-items:center; gap:0.35rem;">
              <i class="ri-list-ordered" style="color:var(--color-primary);"></i> Detalle por Comuna RM (36 Comunas)
            </strong>
            <span class="rm-fleet-pill" id="rm-table-summary-pill">36 comunas</span>
          </div>
          <div style="position:relative; display:inline-flex; align-items:center;">
            <i class="ri-search-line" style="position:absolute; left:0.55rem; color:var(--color-text-muted); font-size:0.82rem; pointer-events:none;"></i>
            <input type="text" id="rm-table-search" class="rm-fleet-search" placeholder="Buscar comuna..." />
          </div>
        </div>
        <div class="rm-fleet-table-wrap">
          <table class="rm-fleet-table">
            <thead>
              <tr>
                <th data-sort="name">Comuna</th>
                <th data-sort="veh">Asignación Flota</th>
                <th data-sort="metric" class="num" id="rm-th-metric">Env / día</th>
                <th data-sort="total" class="num" id="rm-th-total">Total período</th>
                <th data-sort="opti" class="num">Optiroute</th>
                <th data-sort="alpha" class="num">Alpha / LD</th>
                <th data-sort="flex" class="num">ML Flex</th>
                <th data-sort="share" class="num">% RM</th>
                <th data-sort="distN" class="num">Dist. Ñuñoa / Reina</th>
                <th style="text-align:center;">Agendas</th>
              </tr>
            </thead>
            <tbody id="rm-table-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function wireEvents(container) {
  // Fuente de datos
  container.querySelectorAll('#rm-source-seg .rm-fleet-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextSrc = btn.dataset.src;
      if (state.dataSource === nextSrc) return;
      state.dataSource = nextSrc;
      loadActiveDataSource(false);
    });
  });

  // Período rápido
  container.querySelectorAll('#rm-period-seg .rm-fleet-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.period;
      const days = parseInt(p, 10) || 30;
      const t = getTodayChileStr();
      state.periodPreset = p;
      state.endDate = t;
      state.startDate = addDaysStr(t, -(days - 1));
      loadActiveDataSource(false);
    });
  });

  const inpStart = container.querySelector('#rm-date-start');
  const inpEnd = container.querySelector('#rm-date-end');
  const onDateChange = () => {
    if (inpStart.value && inpEnd.value && inpStart.value <= inpEnd.value) {
      state.periodPreset = 'custom';
      state.startDate = inpStart.value;
      state.endDate = inpEnd.value;
      loadActiveDataSource(false);
    }
  };
  inpStart?.addEventListener('change', onDateChange);
  inpEnd?.addEventListener('change', onDateChange);

  container.querySelector('#rm-btn-refresh-history')?.addEventListener('click', () => {
    loadActiveDataSource(true);
  });

  // Escenarios
  container.querySelectorAll('#rm-scenario-bar .rm-fleet-chip-btn').forEach(btn => {
    btn.addEventListener('click', () => applyScenario(btn.dataset.sc));
  });

  // Cantidad de vehículos
  container.querySelectorAll('#rm-veh-count-seg .rm-fleet-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => setVehicleCount(btn.dataset.vcount));
  });

  // Checkboxes
  container.querySelector('#rm-chk-flex')?.addEventListener('change', e => {
    state.includeFlex = e.target.checked;
    updateUI();
  });
  container.querySelector('#rm-chk-prorate')?.addEventListener('change', e => {
    state.prorate5d = e.target.checked;
    updateUI();
  });

  // Aplicar Cobertura STK
  container.querySelector('#rm-btn-apply-stk')?.addEventListener('click', applyToCoberturaStk);

  // Zoom Canvas
  container.querySelector('#rm-zoom-in')?.addEventListener('click', () => {
    state.zoom = Math.min(2.6, Number((state.zoom + 0.25).toFixed(2)));
    drawFleetCanvas();
  });
  container.querySelector('#rm-zoom-out')?.addEventListener('click', () => {
    state.zoom = Math.max(0.85, Number((state.zoom - 0.25).toFixed(2)));
    drawFleetCanvas();
  });
  container.querySelector('#rm-zoom-reset')?.addEventListener('click', () => {
    state.zoom = 1;
    drawFleetCanvas();
  });

  // Interacción sobre el Canvas (hover + clic para asignar comuna)
  const canvas = container.querySelector('#rm-fleet-canvas');
  const tooltip = container.querySelector('#rm-fleet-tooltip');

  const hitTest = (mx, my) => {
    let best = null;
    let bestD = Infinity;
    for (const b of state.projectedBubbles) {
      const d = Math.hypot(mx - b.x, my - b.y);
      if (d <= Math.max(b.r + 5, 12) && d < bestD) {
        best = b;
        bestD = d;
      }
    }
    return best;
  };

  canvas?.addEventListener('mousemove', e => {
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const hit = hitTest(mx, my);

    if (hit) {
      canvas.style.cursor = 'pointer';
      if (state.hoverKey !== hit.key) {
        state.hoverKey = hit.key;
        drawFleetCanvas();
        highlightTableRow(hit.key);
      }
      const comms = state.currentData?.communes || createEmptyCommuneStats();
      const totalRM = RM_COMMUNES_META.reduce((s, c) => s + getCommuneMetric(comms[c.key]), 0);
      const pct = totalRM > 0 ? (100 * hit.val / totalRM).toFixed(1) : '0.0';
      const vehLabel = hit.vid === 0
        ? 'Alpha / Periferia (Sin asignar)'
        : `${VEHICLE_STYLES[hit.vid].name} · ${state.vehicleNames[hit.vid] || VEHICLE_STYLES[hit.vid].defaultSub}`;
      const unitLabel = state.dataSource === 'queue' ? 'ped. hoy' : 'env/día';

      tooltip.innerHTML = `
        <div style="font-weight:800; font-size:0.84rem; margin-bottom:2px;">${escapeHtml(hit.rec.name)}</div>
        <div style="font-size:0.72rem; color:var(--color-text-muted); margin-bottom:5px;">${escapeHtml(vehLabel)}</div>
        <div style="display:flex; justify-content:space-between; font-weight:700; margin-bottom:3px;">
          <span>${state.dataSource === 'queue' ? Math.round(hit.val) : hit.val.toFixed(1)} ${unitLabel}</span>
          <span style="color:var(--color-primary);">${pct}% RM</span>
        </div>
        <div style="font-size:0.7rem; color:var(--color-text-muted); border-top:1px dashed var(--color-border); padding-top:4px; display:flex; flex-direction:column; gap:2px;">
          <div>Optiroute: <b>${hit.rec.optiTotal}</b> · Alpha/LD: <b>${hit.rec.ldTotal}</b> · Flex: <b>${hit.rec.flexTotal}</b></div>
          <div>Dist: <b>${hit.rec.distNunoa} km</b> Ñuñoa · <b>${hit.rec.distLaReina} km</b> La Reina</div>
          <div style="color:var(--color-primary); font-weight:600; margin-top:2px;">Clic para asignar a ${state.activeBrush === 0 ? 'Alpha' : VEHICLE_STYLES[state.activeBrush].name}</div>
        </div>
      `;
      tooltip.style.display = 'block';
      const tx = mx + 14 + 235 > rect.width ? mx - 240 : mx + 14;
      const ty = my + 12 + 125 > rect.height ? my - 128 : my + 12;
      tooltip.style.left = Math.max(8, tx) + 'px';
      tooltip.style.top = Math.max(8, ty) + 'px';
    } else {
      canvas.style.cursor = 'crosshair';
      if (state.hoverKey) {
        state.hoverKey = null;
        drawFleetCanvas();
        highlightTableRow(null);
      }
      if (tooltip) tooltip.style.display = 'none';
    }
  });

  canvas?.addEventListener('mouseleave', () => {
    if (state.hoverKey) {
      state.hoverKey = null;
      drawFleetCanvas();
      highlightTableRow(null);
    }
    if (tooltip) tooltip.style.display = 'none';
  });

  canvas?.addEventListener('click', e => {
    const rect = canvas.getBoundingClientRect();
    const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
    if (hit) {
      toggleCommuneWithBrush(hit.key);
    }
  });

  // Buscador y ordenamiento de la tabla
  container.querySelector('#rm-table-search')?.addEventListener('input', e => {
    state.searchQuery = e.target.value || '';
    renderCommunesTable();
  });

  container.querySelectorAll('.rm-fleet-table th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.dataset.sort;
      if (state.sortCol === col) {
        state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        state.sortCol = col;
        state.sortDir = col === 'name' || col === 'distN' ? 'asc' : 'desc';
      }
      renderCommunesTable();
    });
  });

  // Redibujar automáticamente al cambiar tamaño o tema
  if (typeof ResizeObserver !== 'undefined') {
    if (state.resizeObserver) state.resizeObserver.disconnect();
    const wrap = container.querySelector('.rm-fleet-canvas-wrap');
    if (wrap) {
      state.resizeObserver = new ResizeObserver(() => drawFleetCanvas());
      state.resizeObserver.observe(wrap);
    }
  }

  if (typeof MutationObserver !== 'undefined') {
    if (state.themeObserver) state.themeObserver.disconnect();
    state.themeObserver = new MutationObserver(() => drawFleetCanvas());
    state.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    state.themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  }
}

function highlightTableRow(key) {
  document.querySelectorAll('#rm-table-tbody tr').forEach(tr => {
    tr.classList.toggle('is-highlighted', Boolean(key && tr.dataset.key === key));
  });
}

function updateUI() {
  const root = document.getElementById('rm-fleet-root');
  if (!root) return;

  // 1) Estados de botones de control
  root.querySelectorAll('#rm-source-seg .rm-fleet-seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.src === state.dataSource);
  });
  const periodWrap = root.querySelector('#rm-period-controls');
  if (periodWrap) periodWrap.style.display = state.dataSource === 'history' ? 'flex' : 'none';

  root.querySelectorAll('#rm-period-seg .rm-fleet-seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.period === state.periodPreset);
  });

  const inpStart = root.querySelector('#rm-date-start');
  const inpEnd = root.querySelector('#rm-date-end');
  if (inpStart && inpStart.value !== state.startDate) inpStart.value = state.startDate;
  if (inpEnd && inpEnd.value !== state.endDate) inpEnd.value = state.endDate;

  root.querySelectorAll('#rm-scenario-bar .rm-fleet-chip-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.sc === state.scenarioId);
  });

  root.querySelectorAll('#rm-veh-count-seg .rm-fleet-seg-btn').forEach(b => {
    b.classList.toggle('active', Number(b.dataset.vcount) === state.vehicleCount);
  });

  const chkFlex = root.querySelector('#rm-chk-flex');
  if (chkFlex) chkFlex.checked = state.includeFlex;

  const chkProrate = root.querySelector('#rm-chk-prorate');
  const wrapProrate = root.querySelector('#rm-wrap-prorate');
  if (chkProrate) chkProrate.checked = state.prorate5d;
  if (wrapProrate) wrapProrate.style.display = state.dataSource === 'history' ? 'inline-flex' : 'none';

  // Loading overlay
  const loadingEl = root.querySelector('#rm-fleet-loading');
  if (loadingEl) loadingEl.style.display = state.isLoading ? 'flex' : 'none';

  const refreshIcon = root.querySelector('#rm-refresh-icon');
  if (refreshIcon) refreshIcon.classList.toggle('rm-fleet-spin', state.isLoading);

  // 2) Barra de pinceles de asignación
  const brushBar = root.querySelector('#rm-brush-bar');
  if (brushBar) {
    let html = `<span style="font-size:0.72rem; font-weight:700; color:var(--color-text-muted); margin-right:2px;">Pincel:</span>`;
    for (let vid = 1; vid <= state.vehicleCount; vid++) {
      const st = VEHICLE_STYLES[vid];
      const active = state.activeBrush === vid;
      html += `
        <button type="button" class="rm-fleet-brush-btn ${active ? 'active' : ''}" data-brush="${vid}" style="border-color:${active ? st.color : 'var(--color-border)'};">
          <span class="rm-fleet-dot" style="background:${st.color};"></span>
          ${st.name}
        </button>
      `;
    }
    html += `
      <button type="button" class="rm-fleet-brush-btn ${state.activeBrush === 0 ? 'active' : ''}" data-brush="0">
        <span class="rm-fleet-dot" style="background:var(--color-text-muted);"></span>
        Alpha / Quitar
      </button>
    `;
    brushBar.innerHTML = html;
    brushBar.querySelectorAll('.rm-fleet-brush-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeBrush = Number(btn.dataset.brush);
        updateUI();
      });
    });
  }

  // 3) Status strip
  const statusStrip = root.querySelector('#rm-status-strip');
  if (statusStrip) {
    const d = state.currentData;
    const stkCount = window.coberturaStkComunas instanceof Set ? window.coberturaStkComunas.size : 0;
    const assignedCount = getAssignedFleetKeys().length;

    if (state.loadError) {
      statusStrip.innerHTML = `<span class="rm-fleet-pill warn"><i class="ri-error-warning-line"></i> ${escapeHtml(state.loadError)}</span>`;
    } else if (!d) {
      statusStrip.innerHTML = `<span>Preparando datos RM...</span>`;
    } else if (d.mode === 'queue') {
      statusStrip.innerHTML = `
        <div class="rm-fleet-group">
          <span class="rm-fleet-pill ok"><i class="ri-radio-button-line"></i> Cola en vivo desde Gestión de Agendas (${d.totalRmOrders} pedidos RM activos)</span>
          <span class="rm-fleet-pill">Cobertura STK guardada: <b>${stkCount}/36</b></span>
          <span class="rm-fleet-pill info">En mapa ahora: <b>${assignedCount}/36</b> comunas</span>
        </div>
        <span>Sin incluir cancelados, retiros ni entregas ya despachadas.</span>
      `;
    } else {
      const stgoPct = d.santiagoRawCount > 0 ? ((100 * d.santiagoCorrectedCount) / d.santiagoRawCount).toFixed(0) : 0;
      const stgoPill = d.santiagoCorrectedCount > 0
        ? `<span class="rm-fleet-pill warn" title="Pedidos etiquetados como 'Santiago' en LightData que WooDelivery GPS ubicó en otra comuna real"><i class="ri-map-pin-user-line"></i> Geocodificados: ${d.santiagoCorrectedCount}/${d.santiagoRawCount} "Santiago" (${stgoPct}%) reubicados a su comuna real</span>`
        : '';
      statusStrip.innerHTML = `
        <div class="rm-fleet-group">
          <span class="rm-fleet-pill info"><i class="ri-calendar-check-line"></i> ${d.startDate} → ${d.endDate} (<b>${d.businessDays} días hábiles</b>)</span>
          ${stgoPill}
          <span class="rm-fleet-pill">STK WMS actual: <b>${stkCount}/36</b> · Simulador: <b>${assignedCount}/36</b></span>
        </div>
        <span>Actualizado: ${d.fetchedAt ? d.fetchedAt.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' }) : '--'}</span>
      `;
    }
  }

  // 4) KPIs + Tarjetas de Vehículos
  const comms = state.currentData ? state.currentData.communes : createEmptyCommuneStats();
  const totalRmMetric = RM_COMMUNES_META.reduce((s, c) => s + getCommuneMetric(comms[c.key]), 0);
  const vehStats = [];
  let fleetMetricSum = 0;
  let totalAlphaMonthlyRec = 0;

  for (let vid = 1; vid <= state.vehicleCount; vid++) {
    const vs = computeVehicleStats(vid);
    vehStats.push(vs);
    fleetMetricSum += vs.metricSum;
    totalAlphaMonthlyRec += vs.alphaMonthlyEst;
  }

  const covPct = totalRmMetric > 0 ? (100 * fleetMetricSum / totalRmMetric) : 0;
  const alphaRemMetric = Math.max(0, totalRmMetric - fleetMetricSum);
  const unitSuffix = state.dataSource === 'queue' ? ' ped.' : '/día';

  const kpisEl = root.querySelector('#rm-kpis-grid');
  if (kpisEl) {
    kpisEl.innerHTML = `
      <div class="rm-fleet-kpi-card">
        <span class="rm-fleet-kpi-label">Cobertura RM</span>
        <span class="rm-fleet-kpi-val" style="color:var(--color-primary);">${covPct.toFixed(1)}%</span>
        <span class="rm-fleet-kpi-sub">${getAssignedFleetKeys().length} de 36 comunas</span>
      </div>
      <div class="rm-fleet-kpi-card">
        <span class="rm-fleet-kpi-label">Flota Propia</span>
        <span class="rm-fleet-kpi-val">${state.dataSource === 'queue' ? Math.round(fleetMetricSum) : fleetMetricSum.toFixed(1)}${unitSuffix}</span>
        <span class="rm-fleet-kpi-sub">${state.dataSource === 'history' ? `~${Math.round(totalAlphaMonthlyRec).toLocaleString('es-CL')} recup. Alpha/mes` : `Prom. ${(fleetMetricSum / state.vehicleCount).toFixed(1)} por móvil`}</span>
      </div>
      <div class="rm-fleet-kpi-card">
        <span class="rm-fleet-kpi-label">Queda en Alpha</span>
        <span class="rm-fleet-kpi-val" style="color:var(--color-text-muted);">${state.dataSource === 'queue' ? Math.round(alphaRemMetric) : alphaRemMetric.toFixed(1)}${unitSuffix}</span>
        <span class="rm-fleet-kpi-sub">${36 - getAssignedFleetKeys().length} comunas periferia</span>
      </div>
    `;
  }

  const vehListEl = root.querySelector('#rm-veh-list');
  if (vehListEl) {
    vehListEl.innerHTML = vehStats.map(vs => {
      const st = VEHICLE_STYLES[vs.vid];
      const subName = state.vehicleNames[vs.vid] || st.defaultSub;
      const pctBar = Math.min(100, (vs.metricSum / state.maxStopsPerVeh) * 100);
      let statusLabel = 'Óptimo';
      let statusColor = '#059669';
      if (vs.keys.length === 0) {
        statusLabel = 'Sin comunas';
        statusColor = 'var(--color-text-muted)';
      } else if (vs.metricSum > state.maxStopsPerVeh) {
        statusLabel = 'Desborde (usar Alpha)';
        statusColor = '#dc2626';
      } else if (vs.metricSum < 22) {
        statusLabel = 'Holgado';
        statusColor = '#d97706';
      }

      const contBadge = vs.keys.length > 1
        ? (vs.contiguous
          ? `<span style="color:#059669; font-weight:700;">✓ Contigua</span>`
          : `<span style="color:#d97706; font-weight:700;" title="Alguna comuna no limita con el resto de la zona">⚠ No contigua</span>`)
        : '';

      const tagsHtml = vs.keys.length > 0
        ? vs.keys.map(k => `
            <span class="rm-fleet-com-tag">
              ${escapeHtml(RM_META_BY_KEY.get(k)?.name || k)}
              <span class="rm-com-remove" data-remove-key="${k}" title="Mover a Alpha">&times;</span>
            </span>
          `).join('')
        : `<span style="font-size:0.72rem; color:var(--color-text-muted); font-style:italic;">Selecciona este móvil y haz clic en comunas del mapa</span>`;

      return `
        <div class="rm-fleet-veh-card ${state.activeBrush === vs.vid ? 'selected-brush' : ''}" data-select-veh="${vs.vid}" style="border-color:${state.activeBrush === vs.vid ? st.color : 'var(--color-border)'};">
          <div class="rm-fleet-veh-top">
            <div class="rm-fleet-veh-title">
              <span class="rm-fleet-dot" style="background:${st.color}; width:11px; height:11px;"></span>
              <span>${st.name} · <span style="font-weight:600; color:var(--color-text-muted);">${escapeHtml(subName)}</span></span>
            </div>
            <span class="rm-fleet-veh-load">${state.dataSource === 'queue' ? Math.round(vs.metricSum) : vs.metricSum.toFixed(1)}${unitSuffix}</span>
          </div>
          <div class="rm-fleet-bar-track">
            <div class="rm-fleet-bar-fill" style="width:${pctBar.toFixed(0)}%; background:${st.color};"></div>
          </div>
          <div class="rm-fleet-veh-meta">
            <span>${vs.keys.length} com · radio <b>${vs.radiusKm.toFixed(1)} km</b> · Ñuñoa ${vs.distNunoa.toFixed(1)} km</span>
            <span style="display:inline-flex; gap:0.45rem; align-items:center;">
              ${contBadge}
              <b style="color:${statusColor};">${statusLabel}</b>
            </span>
          </div>
          <div class="rm-fleet-veh-communes">${tagsHtml}</div>
        </div>
      `;
    }).join('');

    // Clic en tarjeta selecciona el pincel de ese vehículo
    vehListEl.querySelectorAll('.rm-fleet-veh-card').forEach(card => {
      card.addEventListener('click', e => {
        const rem = e.target.closest('.rm-com-remove');
        if (rem) {
          e.stopPropagation();
          assignCommune(rem.dataset.removeKey, 0);
          return;
        }
        state.activeBrush = Number(card.dataset.selectVeh);
        updateUI();
      });
    });
  }

  // 5) Actualizar badge de pestaña
  const tabBadge = document.getElementById('rm-fleet-tab-badge');
  if (tabBadge) {
    const stkLen = window.coberturaStkComunas instanceof Set ? window.coberturaStkComunas.size : 0;
    tabBadge.textContent = stkLen > 0 ? `${stkLen}/36 STK` : '36 RM';
  }

  // 6) Redibujar Canvas + Tabla
  drawFleetCanvas();
  renderCommunesTable();
}

function renderCommunesTable() {
  const tbody = document.getElementById('rm-table-tbody');
  if (!tbody) return;

  const thMetric = document.getElementById('rm-th-metric');
  const thTotal = document.getElementById('rm-th-total');
  if (thMetric) thMetric.textContent = state.dataSource === 'queue' ? 'Cola Hoy' : 'Env / día';
  if (thTotal) thTotal.textContent = state.dataSource === 'queue' ? 'Total Hoy' : 'Total período';

  const comms = state.currentData ? state.currentData.communes : createEmptyCommuneStats();
  const totalRm = RM_COMMUNES_META.reduce((s, c) => s + getCommuneMetric(comms[c.key]), 0);
  const q = normComuna(state.searchQuery);

  let rows = RM_COMMUNES_META.map(c => {
    const rec = comms[c.key];
    const metric = getCommuneMetric(rec);
    const total = getCommuneTotalPeriod(rec);
    const vid = (state.assignments[c.key] || 0) <= state.vehicleCount ? (state.assignments[c.key] || 0) : 0;
    return {
      key: c.key,
      name: c.name,
      vid,
      metric,
      total,
      opti: rec.optiTotal,
      alpha: rec.ldTotal,
      flex: rec.flexTotal,
      share: totalRm > 0 ? (100 * metric) / totalRm : 0,
      distN: c.distNunoa,
      distLR: c.distLaReina
    };
  });

  if (q) {
    rows = rows.filter(r => r.key.includes(q) || normComuna(r.name).includes(q));
  }

  const dir = state.sortDir === 'asc' ? 1 : -1;
  rows.sort((a, b) => {
    if (state.sortCol === 'name') return a.name.localeCompare(b.name, 'es') * dir;
    if (state.sortCol === 'veh') return ((a.vid || 99) - (b.vid || 99)) * dir || (b.metric - a.metric);
    return ((a[state.sortCol] || 0) - (b[state.sortCol] || 0)) * dir;
  });

  const pill = document.getElementById('rm-table-summary-pill');
  if (pill) pill.textContent = `${rows.length} comunas`;

  const buildSelectOpts = selectedVid => {
    let opts = `<option value="0" ${selectedVid === 0 ? 'selected' : ''}>Alpha / Periferia</option>`;
    for (let v = 1; v <= state.vehicleCount; v++) {
      opts += `<option value="${v}" ${selectedVid === v ? 'selected' : ''}>${VEHICLE_STYLES[v].name}</option>`;
    }
    return opts;
  };

  tbody.innerHTML = rows.map(r => {
    const dotCol = r.vid === 0 ? 'var(--color-text-muted)' : VEHICLE_STYLES[r.vid].color;
    return `
      <tr data-key="${r.key}" class="${state.hoverKey === r.key ? 'is-highlighted' : ''}">
        <td>
          <span style="display:inline-flex; align-items:center; gap:0.42rem; font-weight:700;">
            <span class="rm-fleet-dot" style="background:${dotCol};"></span>
            ${escapeHtml(r.name)}
          </span>
        </td>
        <td>
          <select class="rm-fleet-assign-select" data-assign-key="${r.key}">
            ${buildSelectOpts(r.vid)}
          </select>
        </td>
        <td class="num" style="font-weight:800;">${state.dataSource === 'queue' ? Math.round(r.metric) : r.metric.toFixed(1)}</td>
        <td class="num">${r.total}</td>
        <td class="num" style="color:#059669; font-weight:600;">${r.opti}</td>
        <td class="num" style="color:#d97706; font-weight:600;">${r.alpha}</td>
        <td class="num" style="color:var(--color-text-muted);">${r.flex}</td>
        <td class="num" style="font-weight:700;">${r.share.toFixed(1)}%</td>
        <td class="num" style="color:var(--color-text-muted); font-size:0.74rem;">${r.distN} km / ${r.distLR} km</td>
        <td style="text-align:center;">
          <button type="button" class="rm-fleet-chip-btn" data-jump-comuna="${escapeHtml(r.name)}" style="padding:0.16rem 0.45rem; font-size:0.7rem;" title="Ver pedidos de ${escapeHtml(r.name)} en Gestión de Agendas">
            <i class="ri-table-line"></i> Ver
          </button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.rm-fleet-assign-select').forEach(sel => {
    sel.addEventListener('change', e => assignCommune(e.target.dataset.assignKey, e.target.value));
  });

  tbody.querySelectorAll('[data-jump-comuna]').forEach(btn => {
    btn.addEventListener('click', () => jumpToAgendasWithCommune(btn.dataset.jumpComuna));
  });

  tbody.querySelectorAll('tr[data-key]').forEach(tr => {
    tr.addEventListener('mouseenter', () => {
      state.hoverKey = tr.dataset.key;
      drawFleetCanvas();
    });
    tr.addEventListener('mouseleave', () => {
      if (state.hoverKey === tr.dataset.key) {
        state.hoverKey = null;
        drawFleetCanvas();
      }
    });
  });
}

// ============================================================================
// 9. Orquestador de Carga y API Pública para js/admin.js
// ============================================================================
async function loadActiveDataSource(forceRefresh = false) {
  state.loadError = null;
  if (state.dataSource === 'queue') {
    state.isLoading = false;
    state.currentData = buildQueueDataset();
    updateUI();
    return;
  }

  state.isLoading = true;
  updateUI();
  try {
    state.currentData = await fetchHistoryDataset(state.startDate, state.endDate, forceRefresh);
  } catch (err) {
    console.error('[MapaFlotaRM] Error cargando datos históricos:', err);
    state.loadError = 'No se pudieron cargar los datos históricos: ' + (err.message || err);
  } finally {
    state.isLoading = false;
    updateUI();
  }
}

window.renderRmFleetMap = function(options = {}) {
  const container = document.getElementById('subview-rm-fleet-map');
  if (!container) return;

  if (!container.querySelector('#rm-fleet-root')) {
    container.innerHTML = buildShellHtml();
    wireEvents(container);
    state.initializedDom = true;
  }

  if (options.onlyRefreshQueue) {
    if (state.dataSource === 'queue') {
      state.currentData = buildQueueDataset();
      updateUI();
    }
    return;
  }

  if (!state.currentData || options.forceRefresh) {
    loadActiveDataSource(Boolean(options.forceRefresh));
  } else {
    if (state.dataSource === 'queue') {
      state.currentData = buildQueueDataset();
    }
    updateUI();
  }
};

window.refreshRmFleetMapIfActive = function() {
  if (window.wmsOrdersActiveSubView === 'rm_fleet_map') {
    window.renderRmFleetMap({ onlyRefreshQueue: true });
  }
};
