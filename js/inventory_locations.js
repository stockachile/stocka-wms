/**
 * WMS STOCKA - MÓDULO DE UBICACIONES FÍSICAS DE INVENTARIO
 * 
 * Gestiona el mapeo de productos a sus ubicaciones físicas en bodegas:
 * - Nivel 1: Bodega (CDD La Reina, Matriz Ñuñoa, CDD Recoleta, Bodega Central, etc.)
 * - Nivel 2: Zona (Salón, Subterráneo, Altillo, etc. Personalizable)
 * - Nivel 3: Espacio (Estante 1, Mesón Principal, Rack A, etc. Personalizable)
 * - Nivel 4: Posición (Bandeja 1, Nivel 4, Suelo, etc. Opcional / Personalizable)
 * 
 * Flujo de Trabajo:
 * 1. Selección de Comercio (Cliente) con dropdown interactivo y buscador
 * 2. Selección de Bodega donde trabajar
 * 3. Visualización del catálogo completo de productos del comercio en la bodega seleccionada
 * 4. Asignación directa e individual con 1-click para productos sin ubicación en dicha bodega
 * 5. Carga masiva por planilla (Excel/CSV/Pegado directo) con validación previa y vista previa interactiva
 * 6. Soporte multi-bodega y multi-ubicación por producto dentro de la misma bodega
 * 7. Sincronización en tiempo real con la pantalla del operario en el sistema Picker
 */

// Configuración Supabase (WMS y Picker)
const WMS_SUPABASE_URL = 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const WMS_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVqdGpmYXVjbnhiaWtyd2p3d2R1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk4MzExODUsImV4cCI6MjA5NTQwNzE4NX0.cnuyxOpbqr-182Q3MJFJu0prtFSvwk1RgbiVBhjYUak';

const PICKER_SUPABASE_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';

let pickerClientInstance = null;
function getPickerClient() {
  if (window.pickerSupabase) return window.pickerSupabase;
  if (!pickerClientInstance && window.supabase && typeof window.supabase.createClient === 'function') {
    pickerClientInstance = window.supabase.createClient(PICKER_SUPABASE_URL, PICKER_SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
    window.pickerSupabase = pickerClientInstance;
  }
  return pickerClientInstance;
}

// Helper para obtener el cliente principal de base de datos de WMS (con fallbacks robustos)
let wmsClientFallback = null;
function getLocationsClient() {
  if (window.supabaseClient && typeof window.supabaseClient.from === 'function') {
    return window.supabaseClient;
  }
  if (window.supabaseDb && typeof window.supabaseDb.from === 'function') {
    return window.supabaseDb;
  }
  if (typeof supabase !== 'undefined' && typeof supabase.from === 'function') {
    return supabase;
  }
  if (window.supabase && typeof window.supabase.from === 'function') {
    return window.supabase;
  }
  if (!wmsClientFallback && window.supabase && typeof window.supabase.createClient === 'function') {
    wmsClientFallback = window.supabase.createClient(WMS_SUPABASE_URL, WMS_SUPABASE_ANON_KEY);
    return wmsClientFallback;
  }
  return wmsClientFallback;
}

// Estado global del módulo de ubicaciones
window.locationsState = {
  activeCommerce: '',        // Comercio seleccionado
  activeBodega: '',          // Bodega de trabajo seleccionada
  searchFilter: '',          // Filtro de búsqueda textual
  statusFilter: 'ALL',       // ALL | WITH_LOCATION | WITHOUT_LOCATION | WITH_STOCK_WITHOUT_LOCATION | WITH_STOCK
  sortBy: 'DEFAULT',         // DEFAULT | STOCK_DESC | STOCK_ASC
  variantConfig: null,       // Configuración de variantes del comercio (naming, options, colors)
  positionsConfig: null,     // Configuración de posiciones pre-creadas del comercio (rangos/listas/exclusividad)
  positionsConfigCommerce: '', // Comercio al que pertenece positionsConfig cargado
  variantFilters: {          // Filtros activos por variante del catálogo
    color: '',
    talla: '',
    var1: '',
    var2: ''
  },
  quickEditMode: false,      // Modo de edición rápida tipo planilla
  quickEditDrafts: {},       // Borradores en memoria del modo Edición Rápida (persisten al buscar o filtrar)
  locations: [],             // Lista de registros de product_locations
  productsCatalog: [],       // Lista de productos del comercio actual
  comerciosList: [],         // Lista de comercios disponibles
  warehouses: [],            // Lista de bodegas disponibles
  loading: false
};

/**
 * Genera un UUID v4 válido para compartir el mismo ID entre WMS y Picker
 */
function generateLocationUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Adapta un payload de ubicación para la tabla product_locations de Picker (que no posee columna warehouse_id)
 */
function toPickerLocationPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const copy = { ...payload };
  delete copy.warehouse_id;
  const boxStatus = normalizeLocationBoxStatus(copy);
  copy.box_status = boxStatus;
  copy.is_zero_stock = boxStatus === 'inactiva';
  return copy;
}

/**
 * Normaliza el estado operativo de una caja ('abierta' | 'cerrada' | 'inactiva')
 */
function normalizeLocationBoxStatus(loc) {
  if (!loc) return 'abierta';
  const raw = String(loc.box_status || '').trim().toLowerCase();
  if (raw === 'abierta' || raw === 'cerrada' || raw === 'inactiva') return raw;
  if (loc.is_zero_stock === true) return 'inactiva';
  return 'abierta';
}

function getLocationBoxStatusMeta(status) {
  const st = normalizeLocationBoxStatus({ box_status: status });
  if (st === 'cerrada') {
    return {
      status: 'cerrada',
      label: 'Cerrada',
      shortLabel: '🔒 Cerrada',
      bg: 'rgba(14, 165, 233, 0.12)',
      color: '#0369a1',
      border: 'rgba(14, 165, 233, 0.35)'
    };
  }
  if (st === 'inactiva') {
    return {
      status: 'inactiva',
      label: 'Desactivada / Vacía',
      shortLabel: '🚫 Desactivada',
      bg: 'rgba(239, 68, 68, 0.12)',
      color: '#dc2626',
      border: 'rgba(239, 68, 68, 0.35)'
    };
  }
  return {
    status: 'abierta',
    label: 'Abierta',
    shortLabel: '📦 Abierta',
    bg: 'rgba(16, 185, 129, 0.12)',
    color: '#047857',
    border: 'rgba(16, 185, 129, 0.35)'
  };
}

function getWmsCurrentOperatorLabel() {
  try {
    if (window.currentUserProfile?.full_name) return window.currentUserProfile.full_name;
    if (window.currentUser?.user_metadata?.full_name) return window.currentUser.user_metadata.full_name;
    if (window.currentUser?.email) return window.currentUser.email;
  } catch (_) {}
  return 'Admin WMS';
}

/**
 * Genera la clave única de borrador para una fila en Edición Rápida
 */
function getQuickEditDraftKey(sku, locId) {
  if (locId) return `ID:${String(locId).trim()}`;
  return `SKU:${String(sku || '').trim().toUpperCase()}`;
}

/**
 * Normaliza nombres de bodega para comparaciones flexibles (elimina tildes, mayúsculas y prefijos)
 */
function normalizeBodegaName(name) {
  if (!name) return '';
  return String(name).trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/^(cdd|bodega|sucursal|matriz)\s+/i, '')
    .trim();
}

/**
 * Normaliza nombres de comercio para comparaciones flexibles
 */
function normalizeCommerceName(name) {
  if (!name) return '';
  return String(name).trim().toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * Helpers de búsqueda inteligente de productos (SKU, código de barras, alias, nombre y palabras separadas por coma/espacio)
 */
function normalizeLocationSearchText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function normalizeLocationSearchLoose(str) {
  return normalizeLocationSearchText(str)
    .replace(/[/\\|_,;:+()\[\]·\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeLocationSearchQuery(rawQuery) {
  const norm = normalizeLocationSearchText(rawQuery);
  if (!norm) return [];
  return norm
    .split(/[\s,;]+/)
    .map(t => t.replace(/^[/|]+|[/|]+$/g, '').trim())
    .filter(Boolean);
}

function escapeLocationRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseLocationProductOptions(rawOptions) {
  if (!rawOptions) return null;
  if (typeof rawOptions === 'string') {
    try { return JSON.parse(rawOptions); } catch (_) { return null; }
  }
  return typeof rawOptions === 'object' ? rawOptions : null;
}

function extractLocationProductBarcodes(p) {
  const parsedOpts = parseLocationProductOptions(p?.options);
  const origin = String(p?.barcode || '').trim();
  const wms = String(p?.barcode_wms || '').trim();
  const altRaw = [
    ...(Array.isArray(p?.alternate_barcodes) ? p.alternate_barcodes : []),
    ...(Array.isArray(parsedOpts?.alternate_barcodes) ? parsedOpts.alternate_barcodes : []),
    ...(Array.isArray(parsedOpts?.barcodes) ? parsedOpts.barcodes : [])
  ];

  const seenNorm = new Set();
  const all = [];
  const addCode = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const norm = normalizeLocationSearchText(clean);
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    all.push(clean);
  };

  addCode(wms);
  addCode(origin);
  altRaw.forEach(addCode);

  return { origin, wms, all, allNorm: Array.from(seenNorm) };
}

function buildLocationProductSearchIndex(p) {
  if (!p) return { skuNorm: '', barcodes: { origin: '', wms: '', all: [], allNorm: [] }, searchText: '', searchTextLoose: '' };
  const barcodes = extractLocationProductBarcodes(p);
  const parsedOpts = parseLocationProductOptions(p.options);
  const optValues = [];
  if (parsedOpts && typeof parsedOpts === 'object') {
    const vals = Array.isArray(parsedOpts)
      ? parsedOpts.map(e => e?.value)
      : Object.entries(parsedOpts)
          .filter(([k]) => !/image|img|color_bg|color_text|price|cost|weight|send_|barcode/i.test(k))
          .map(([, v]) => v);
    vals.forEach(v => {
      if (v !== null && v !== undefined && typeof v !== 'object' && typeof v !== 'boolean') {
        const s = String(v).trim();
        if (s && s.toLowerCase() !== 'default title' && !/^#[0-9a-f]{3,8}$/i.test(s)) optValues.push(s);
      }
    });
  }

  const rawParts = [
    p.sku,
    p.name,
    p.alias,
    p.color,
    p.talla,
    p.variable_1,
    p.variable_2,
    ...optValues,
    ...barcodes.all
  ].filter(Boolean).join(' ');

  return {
    skuNorm: normalizeLocationSearchText(p.sku),
    barcodes,
    searchText: normalizeLocationSearchText(rawParts),
    searchTextLoose: normalizeLocationSearchLoose(rawParts)
  };
}

function highlightLocationSearchTokens(rawText, tokens, strictSingleChar = false) {
  const text = String(rawText || '');
  if (!text) return '';
  if (!Array.isArray(tokens) || tokens.length === 0) return escapeHtml(text);

  const normChars = [];
  const origIdxMap = [];
  for (let i = 0; i < text.length; i++) {
    const base = text[i].toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    for (let j = 0; j < base.length; j++) {
      normChars.push(base[j]);
      origIdxMap.push(i);
    }
  }
  const normStr = normChars.join('');
  if (!normStr) return escapeHtml(text);

  const ranges = [];
  const boundaryRe = /^[\s\-/_.,()\[\]|·:]$/;

  for (const tok of tokens) {
    if (!tok) continue;
    let startAt = 0;
    while (startAt < normStr.length) {
      const idx = normStr.indexOf(tok, startAt);
      if (idx === -1) break;
      const endNorm = idx + tok.length;

      let valid = true;
      if (strictSingleChar && tok.length === 1) {
        const prevCh = idx > 0 ? normStr[idx - 1] : '';
        const nextCh = endNorm < normStr.length ? normStr[endNorm] : '';
        const prevOk = idx === 0 || boundaryRe.test(prevCh);
        const nextOk = endNorm === normStr.length || boundaryRe.test(nextCh);
        valid = prevOk && nextOk;
      }

      if (valid) {
        ranges.push([origIdxMap[idx], origIdxMap[endNorm - 1] + 1]);
      }
      startAt = idx + 1;
    }
  }

  if (ranges.length === 0) return escapeHtml(text);

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const last = merged[merged.length - 1];
    if (ranges[i][0] <= last[1]) {
      last[1] = Math.max(last[1], ranges[i][1]);
    } else {
      merged.push(ranges[i]);
    }
  }

  let out = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) out += escapeHtml(text.slice(cursor, s));
    out += `<mark style="background: rgba(99, 102, 241, 0.22); color: inherit; border-radius: 3px; padding: 0 2px; font-weight: 700;">${escapeHtml(text.slice(s, e))}</mark>`;
    cursor = e;
  }
  if (cursor < text.length) out += escapeHtml(text.slice(cursor));
  return out;
}

function findExactLocationProduct(catalog, rawInput) {
  const queryNorm = normalizeLocationSearchText(rawInput);
  if (!queryNorm || !Array.isArray(catalog) || catalog.length === 0) return null;

  // 1. Coincidencia exacta por SKU
  const bySku = catalog.find(p => normalizeLocationSearchText(p.sku) === queryNorm);
  if (bySku) return { product: bySku, matchType: 'sku' };

  // 2. Coincidencia exacta por código de barras (origin, WMS o alternativos)
  const byBarcode = catalog.find(p => {
    const bcs = extractLocationProductBarcodes(p);
    return bcs.allNorm.includes(queryNorm);
  });
  if (byBarcode) return { product: byBarcode, matchType: 'barcode' };

  return null;
}

function searchLocationProducts(catalog, rawQuery, activeBodega, warehouses) {
  const list = Array.isArray(catalog) ? catalog : [];
  const queryNorm = normalizeLocationSearchText(rawQuery);
  const tokens = tokenizeLocationSearchQuery(rawQuery);

  const enriched = list.map(p => {
    const idx = buildLocationProductSearchIndex(p);
    const stInfo = computeProductStockForBodega(p, activeBodega, warehouses);
    const effStock = (activeBodega && activeBodega !== 'ALL') ? (stInfo.bodegaPhysical || 0) : (stInfo.totalPhysical || 0);
    return { product: p, idx, stInfo, effStock };
  });

  if (tokens.length === 0) {
    enriched.sort((a, b) => {
      const ha = a.effStock > 0 ? 1 : 0;
      const hb = b.effStock > 0 ? 1 : 0;
      if (ha !== hb) return hb - ha;
      if (b.effStock !== a.effStock) return b.effStock - a.effStock;
      return String(a.product.name || '').localeCompare(String(b.product.name || ''), 'es', { numeric: true, sensitivity: 'base' });
    });
    return { results: enriched.map(e => ({ ...e, score: 100, matchedBarcode: false })), tokens: [], strictSingleChar: false, queryNorm: '' };
  }

  const wordReCache = new Map();
  const getWordRe = (tok) => {
    if (!wordReCache.has(tok)) {
      wordReCache.set(tok, new RegExp(`(?:^|[\\s\\-/_.,()\\[\\]|·:])${escapeLocationRegExp(tok)}(?:$|[\\s\\-/_.,()\\[\\]|·:])`));
    }
    return wordReCache.get(tok);
  };

  const matchTokens = (idx, strictSingleChar) => {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (strictSingleChar && tok.length === 1) {
        const re = getWordRe(tok);
        if (!re.test(idx.searchText) && !re.test(idx.searchTextLoose)) return false;
      } else {
        if (!idx.searchText.includes(tok) && !idx.searchTextLoose.includes(tok)) return false;
      }
    }
    return true;
  };

  let strictSingleChar = tokens.length >= 2 && tokens.some(t => t.length === 1);
  let matched = enriched.filter(e => matchTokens(e.idx, strictSingleChar));
  if (strictSingleChar && matched.length === 0) {
    strictSingleChar = false;
    matched = enriched.filter(e => matchTokens(e.idx, false));
  }

  const scored = matched.map(e => {
    let score = 200;
    let matchedBarcode = false;

    if (queryNorm && e.idx.barcodes.allNorm.includes(queryNorm)) {
      score = 1000;
      matchedBarcode = true;
    } else if (queryNorm && e.idx.skuNorm === queryNorm) {
      score = 920;
    } else if (queryNorm && e.idx.barcodes.allNorm.some(bc => bc.includes(queryNorm))) {
      score = 780;
      matchedBarcode = true;
    } else if (queryNorm && e.idx.skuNorm.startsWith(queryNorm)) {
      score = 720;
    } else if (tokens.every(tok => getWordRe(tok).test(e.idx.searchText) || getWordRe(tok).test(e.idx.searchTextLoose))) {
      score = 500;
    }

    return { ...e, score, matchedBarcode };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ha = a.effStock > 0 ? 1 : 0;
    const hb = b.effStock > 0 ? 1 : 0;
    if (ha !== hb) return hb - ha;
    if (b.effStock !== a.effStock) return b.effStock - a.effStock;
    return String(a.product.name || '').localeCompare(String(b.product.name || ''), 'es', { numeric: true, sensitivity: 'base' });
  });

  return { results: scored, tokens, strictSingleChar, queryNorm };
}

/**
 * Helpers de Variantes del Catálogo para filtros dinámicos en Ubicaciones
 */
const LOC_DEFAULT_VARIANT_NAMING = {
  color: 'Color',
  talla: 'Talla',
  var1: 'Variable 1',
  var2: 'Variable 2'
};

const LOC_IGNORED_OPTION_KEYS = new Set([
  'color_bg', 'color_text', 'alternate_barcodes', 'barcodes', 'barcode', 'barcode_wms',
  'image', 'image_url', 'img', 'price', 'cost', 'weight', 'sku', 'id', 'alias', 'status',
  'length', 'width', 'height', 'volumen', 'updated_at', 'created_at',
  'send_alias_to_picker', 'send_barcode_to_picker', 'send_barcode_wms_to_picker', 'picking_match_strict'
]);

const LOC_SIZE_ORDER_RANK = {
  'XXXS': 1, 'XXS': 2, 'XS': 3, 'S': 4, 'M': 5, 'L': 6,
  'XL': 7, 'XXL': 8, '2XL': 9, '3XL': 10, '4XL': 11, '5XL': 12,
  'TU': 90, 'UNICA': 91, 'ÚNICA': 91, 'TALLA UNICA': 92, 'TALLA ÚNICA': 92
};

async function loadLocationsVariantConfig(commerce = '') {
  const defaultCfg = {
    naming: { ...LOC_DEFAULT_VARIANT_NAMING },
    options: { color: [], talla: [], var1: [], var2: [] },
    colors: {}
  };
  if (!commerce) {
    window.locationsState.variantConfig = defaultCfg;
    return defaultCfg;
  }

  try {
    if (typeof window.getCommerceVariantConfig === 'function') {
      const cfg = await window.getCommerceVariantConfig(commerce);
      if (cfg && typeof cfg === 'object') {
        const merged = {
          naming: { ...LOC_DEFAULT_VARIANT_NAMING, ...(cfg.naming || {}) },
          options: { color: [], talla: [], var1: [], var2: [], ...(cfg.options || {}) },
          colors: { ...(cfg.colors || {}) }
        };
        window.locationsState.variantConfig = merged;
        return merged;
      }
    }
  } catch (e) {
    console.warn('Error cargando getCommerceVariantConfig:', e);
  }

  const supa = getLocationsClient();
  if (supa && typeof supa.from === 'function') {
    try {
      const { data, error } = await supa
        .from('comercios_adicional_config')
        .select('plat_siglas_config')
        .ilike('comercio', commerce)
        .maybeSingle();
      if (!error && data?.plat_siglas_config?.variant_config) {
        const dbCfg = data.plat_siglas_config.variant_config;
        const merged = {
          naming: { ...LOC_DEFAULT_VARIANT_NAMING, ...(dbCfg.naming || {}) },
          options: { color: [], talla: [], var1: [], var2: [], ...(dbCfg.options || {}) },
          colors: { ...(dbCfg.colors || {}) }
        };
        window.locationsState.variantConfig = merged;
        return merged;
      }
    } catch (_) {}
  }

  try {
    const raw = localStorage.getItem('wms_variant_config_' + commerce);
    if (raw) {
      const localCfg = JSON.parse(raw);
      const merged = {
        naming: { ...LOC_DEFAULT_VARIANT_NAMING, ...(localCfg.naming || {}) },
        options: { color: [], talla: [], var1: [], var2: [], ...(localCfg.options || {}) },
        colors: { ...(localCfg.colors || {}) }
      };
      window.locationsState.variantConfig = merged;
      return merged;
    }
  } catch (_) {}

  window.locationsState.variantConfig = defaultCfg;
  return defaultCfg;
}

/**
 * ============================================================================
 * MOTOR DE POSICIONES PRE-CREADAS POR COMERCIO Y SUGERENCIAS DE USO RÁPIDO
 * ============================================================================
 */
function stripLocationAccentsLower(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function getDefaultLocationsPositionsConfig(commerce = '') {
  const normCom = normalizeCommerceName(commerce);
  if (normCom === 'back in time') {
    return {
      enabled: true,
      mode: 'range',
      prefix: 'Caja ',
      suffix: '',
      start: 1,
      end: 300,
      padLength: 0,
      customList: [],
      exclusive: true,
      scope: 'bodega',
      isDefaultPreset: true
    };
  }
  return {
    enabled: false,
    mode: 'range',
    prefix: 'Caja ',
    suffix: '',
    start: 1,
    end: 100,
    padLength: 0,
    customList: [],
    exclusive: true,
    scope: 'bodega',
    isDefaultPreset: false
  };
}

function normalizeLocationsPositionsConfig(raw, commerce = '') {
  const base = getDefaultLocationsPositionsConfig(commerce);
  if (!raw || typeof raw !== 'object') return base;

  const mode = ['range', 'list', 'both'].includes(raw.mode) ? raw.mode : base.mode;
  const scope = ['bodega', 'espacio'].includes(raw.scope) ? raw.scope : 'bodega';
  const startRaw = Number.parseInt(raw.start, 10);
  const endRaw = Number.parseInt(raw.end, 10);
  const start = Number.isFinite(startRaw) ? Math.max(0, Math.min(99999, startRaw)) : base.start;
  const endClamped = Number.isFinite(endRaw) ? Math.max(start, Math.min(start + 1999, endRaw)) : Math.max(start, base.end);
  const padRaw = Number.parseInt(raw.padLength, 10);
  const padLength = Number.isFinite(padRaw) ? Math.max(0, Math.min(5, padRaw)) : 0;

  let customList = [];
  if (Array.isArray(raw.customList)) {
    customList = raw.customList;
  } else if (typeof raw.customList === 'string') {
    customList = raw.customList.split(/[\n,;]+/);
  }
  const seenCustom = new Set();
  const cleanCustom = [];
  customList.forEach(item => {
    const t = String(item || '').trim();
    if (!t) return;
    const k = stripLocationAccentsLower(t);
    if (!seenCustom.has(k)) {
      seenCustom.add(k);
      cleanCustom.push(t);
    }
  });

  return {
    enabled: Boolean(raw.enabled),
    mode,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : base.prefix,
    suffix: typeof raw.suffix === 'string' ? raw.suffix : '',
    start,
    end: endClamped,
    padLength,
    customList: cleanCustom,
    exclusive: raw.exclusive !== undefined ? Boolean(raw.exclusive) : true,
    scope,
    isDefaultPreset: Boolean(raw.isDefaultPreset),
    updated_at: raw.updated_at || null
  };
}

async function loadLocationsPositionsConfig(commerce = '', forceReload = false) {
  const defaultCfg = getDefaultLocationsPositionsConfig(commerce);
  if (!commerce) {
    window.locationsState.positionsConfig = defaultCfg;
    window.locationsState.positionsConfigCommerce = '';
    return defaultCfg;
  }

  if (
    !forceReload &&
    window.locationsState.positionsConfig &&
    normalizeCommerceName(window.locationsState.positionsConfigCommerce) === normalizeCommerceName(commerce)
  ) {
    return window.locationsState.positionsConfig;
  }

  const lsKey = 'wms_locations_positions_config_' + normalizeCommerceName(commerce);

  // 1. Intentar cargar desde Supabase (comercios_adicional_config.plat_siglas_config.locations_positions_config)
  const supa = getLocationsClient();
  if (supa && typeof supa.from === 'function') {
    try {
      const { data, error } = await supa
        .from('comercios_adicional_config')
        .select('comercio, plat_siglas_config')
        .ilike('comercio', commerce)
        .maybeSingle();

      if (!error && data?.plat_siglas_config?.locations_positions_config) {
        const merged = normalizeLocationsPositionsConfig(
          { ...data.plat_siglas_config.locations_positions_config, isDefaultPreset: false },
          commerce
        );
        window.locationsState.positionsConfig = merged;
        window.locationsState.positionsConfigCommerce = commerce;
        try { localStorage.setItem(lsKey, JSON.stringify(merged)); } catch (_) {}
        return merged;
      }
    } catch (e) {
      console.warn('Error cargando locations_positions_config desde Supabase:', e);
    }
  }

  // 2. Fallback a caché en memoria (loadedCommerceConfigsMap) o localStorage
  try {
    const cachedMap = window.loadedCommerceConfigsMap && window.loadedCommerceConfigsMap[commerce];
    if (cachedMap?.plat_siglas_config?.locations_positions_config) {
      const merged = normalizeLocationsPositionsConfig(
        { ...cachedMap.plat_siglas_config.locations_positions_config, isDefaultPreset: false },
        commerce
      );
      window.locationsState.positionsConfig = merged;
      window.locationsState.positionsConfigCommerce = commerce;
      return merged;
    }
  } catch (_) {}

  try {
    const raw = localStorage.getItem(lsKey);
    if (raw) {
      const parsed = JSON.parse(raw);
      const merged = normalizeLocationsPositionsConfig({ ...parsed, isDefaultPreset: false }, commerce);
      window.locationsState.positionsConfig = merged;
      window.locationsState.positionsConfigCommerce = commerce;
      return merged;
    }
  } catch (_) {}

  window.locationsState.positionsConfig = defaultCfg;
  window.locationsState.positionsConfigCommerce = commerce;
  return defaultCfg;
}

async function saveLocationsPositionsConfig(commerce, rawConfig) {
  if (!commerce) throw new Error('Comercio no especificado.');
  const cleanCfg = normalizeLocationsPositionsConfig(
    { ...rawConfig, isDefaultPreset: false, updated_at: new Date().toISOString() },
    commerce
  );

  const lsKey = 'wms_locations_positions_config_' + normalizeCommerceName(commerce);
  window.locationsState.positionsConfig = cleanCfg;
  window.locationsState.positionsConfigCommerce = commerce;
  try { localStorage.setItem(lsKey, JSON.stringify(cleanCfg)); } catch (_) {}

  let savedRemote = false;
  const supa = getLocationsClient();
  if (supa && typeof supa.from === 'function') {
    try {
      const { data: existingRow } = await supa
        .from('comercios_adicional_config')
        .select('comercio, plat_siglas_config')
        .ilike('comercio', commerce)
        .maybeSingle();

      const targetComercioKey = existingRow?.comercio || commerce;
      const currentPlat = (existingRow && existingRow.plat_siglas_config && typeof existingRow.plat_siglas_config === 'object')
        ? { ...existingRow.plat_siglas_config }
        : {};
      currentPlat.locations_positions_config = cleanCfg;

      const { error: upsertErr } = await supa
        .from('comercios_adicional_config')
        .upsert({
          comercio: targetComercioKey,
          plat_siglas_config: currentPlat
        }, { onConflict: 'comercio' });

      if (upsertErr) {
        console.warn('No se pudo persistir locations_positions_config en Supabase:', upsertErr);
      } else {
        savedRemote = true;
        if (window.loadedCommerceConfigsMap && window.loadedCommerceConfigsMap[targetComercioKey]) {
          window.loadedCommerceConfigsMap[targetComercioKey].plat_siglas_config = currentPlat;
        }
      }
    } catch (err) {
      console.warn('Error guardando locations_positions_config:', err);
    }
  }

  return { config: cleanCfg, savedRemote };
}

/**
 * Genera el universo ordenado de posiciones pre-creadas según la configuración del comercio
 */
function generatePrecreatedPositions(config) {
  if (!config || !config.enabled) return [];
  const slots = [];
  const seen = new Set();

  if (config.mode === 'range' || config.mode === 'both') {
    const start = Math.max(0, Number(config.start) || 0);
    const end = Math.min(start + 1999, Math.max(start, Number(config.end) || start));
    const prefix = typeof config.prefix === 'string' ? config.prefix : '';
    const suffix = typeof config.suffix === 'string' ? config.suffix : '';
    const pad = Math.max(0, Math.min(5, Number(config.padLength) || 0));

    for (let n = start; n <= end; n++) {
      const numStr = pad > 0 ? String(n).padStart(pad, '0') : String(n);
      const label = `${prefix}${numStr}${suffix}`;
      const key = stripLocationAccentsLower(label);
      if (key && !seen.has(key)) {
        seen.add(key);
        slots.push({ key, label, num: n, source: 'range' });
      }
    }
  }

  if (config.mode === 'list' || config.mode === 'both') {
    const list = Array.isArray(config.customList) ? config.customList : [];
    list.forEach(item => {
      const label = String(item || '').trim();
      const key = stripLocationAccentsLower(label);
      if (key && !seen.has(key)) {
        seen.add(key);
        slots.push({ key, label, num: null, source: 'custom' });
      }
    });
  }

  return slots;
}

/**
 * Precompila expresiones y mapas para identificar posiciones pre-creadas dentro de textos libres o compuestos
 * (ej: "Caja 167", "N5-D (Caja 41)", "N5-C (Cajas 70, 71)", sin confundir "Caja AUX0426-47" con "Caja 47")
 */
function buildPrecreatedPositionMatcher(config, slots) {
  const numToSlot = new Map();
  const keyToSlot = new Map();
  const customMatchers = [];

  slots.forEach(s => {
    keyToSlot.set(s.key, s);
    if (s.source === 'range' && s.num !== null && s.num !== undefined) {
      numToSlot.set(s.num, s);
    } else if (s.source === 'custom') {
      customMatchers.push({
        slot: s,
        regex: new RegExp(`(?:^|[^a-z0-9])${escapeLocationRegExp(s.key)}(?=$|[^a-z0-9])`, 'i')
      });
    }
  });

  const cleanPrefix = stripLocationAccentsLower(config?.prefix || '');
  const cleanSuffix = stripLocationAccentsLower(config?.suffix || '');
  let rangeRegex = null;
  let rangeMode = 'none';

  if (numToSlot.size > 0) {
    if (cleanPrefix && !cleanSuffix) {
      rangeMode = 'prefix_multi';
      const prefRe = `${escapeLocationRegExp(cleanPrefix)}(?:s|es)?`;
      rangeRegex = new RegExp(`(?:^|[^a-z0-9])${prefRe}\\s*#?\\s*(\\d+(?:\\s*(?:,|\\/|&|\\by\\b)\\s*#?\\s*\\d+)*)(?=$|[^a-z0-9-])`, 'gi');
    } else if (cleanPrefix && cleanSuffix) {
      rangeMode = 'prefix_suffix';
      const prefRe = `${escapeLocationRegExp(cleanPrefix)}(?:s|es)?`;
      rangeRegex = new RegExp(`(?:^|[^a-z0-9])${prefRe}\\s*#?\\s*(\\d+)\\s*${escapeLocationRegExp(cleanSuffix)}(?=$|[^a-z0-9])`, 'gi');
    } else if (!cleanPrefix && cleanSuffix) {
      rangeMode = 'suffix_only';
      rangeRegex = new RegExp(`(?:^|[^a-z0-9])(\\d+)\\s*${escapeLocationRegExp(cleanSuffix)}(?=$|[^a-z0-9])`, 'gi');
    } else {
      rangeMode = 'pure_num';
      rangeRegex = /^\d+(?:\s*(?:,|\/|&|\by\b)\s*\d+)*$/i;
    }
  }

  return { numToSlot, keyToSlot, customMatchers, rangeRegex, rangeMode };
}

function extractMatchedSlotKeysFromPosicion(posicionText, config, matcher) {
  const normPos = stripLocationAccentsLower(posicionText);
  if (!normPos || !matcher) return [];

  const matched = new Set();

  // 1. Coincidencia exacta por etiqueta normalizada
  if (matcher.keyToSlot.has(normPos)) {
    matched.add(matcher.keyToSlot.get(normPos).key);
  }

  // 2. Coincidencia por patrón de rango (incluye compuestas como "N5-D (Caja 41)" y plurales "N5-C (Cajas 70, 71)")
  if (matcher.rangeRegex && matcher.numToSlot.size > 0) {
    if (matcher.rangeMode === 'pure_num') {
      if (matcher.rangeRegex.test(normPos)) {
        const nums = normPos.match(/\d+/g) || [];
        nums.forEach(nStr => {
          const slot = matcher.numToSlot.get(Number(nStr));
          if (slot) matched.add(slot.key);
        });
      }
    } else {
      matcher.rangeRegex.lastIndex = 0;
      let m;
      while ((m = matcher.rangeRegex.exec(normPos)) !== null) {
        const nums = (m[1] || '').match(/\d+/g) || [];
        nums.forEach(nStr => {
          const slot = matcher.numToSlot.get(Number(nStr));
          if (slot) matched.add(slot.key);
        });
      }
    }
  }

  // 3. Coincidencia por lista personalizada (respetando límites de token)
  if (matcher.customMatchers.length > 0) {
    matcher.customMatchers.forEach(({ slot, regex }) => {
      if (regex.test(normPos)) {
        matched.add(slot.key);
      }
    });
  }

  return Array.from(matched);
}

/**
 * Calcula qué posiciones pre-creadas están ocupadas y cuáles están vacías/disponibles
 */
function computePrecreatedPositionsStatus(allLocations, config, context = {}) {
  const slots = generatePrecreatedPositions(config);
  const matcher = buildPrecreatedPositionMatcher(config, slots);
  const occupiedMap = new Map();

  if (slots.length === 0) {
    return {
      slots,
      availableSlots: [],
      occupiedSlots: [],
      occupiedMap,
      matcher,
      totalCount: 0,
      availableCount: 0,
      occupiedCount: 0
    };
  }

  const targetBodegaNorm = context.bodega && context.bodega !== 'ALL' ? normalizeBodegaName(context.bodega) : '';
  const targetZonaNorm = stripLocationAccentsLower(context.zona || '');
  const targetEspacioNorm = stripLocationAccentsLower(context.espacio || '');
  const excludeId = context.excludeLocationId ? String(context.excludeLocationId) : '';
  const excludeIdsSet = context.excludeLocationIds instanceof Set ? context.excludeLocationIds : null;
  const scopeByEspacio = config.scope === 'espacio';

  (Array.isArray(allLocations) ? allLocations : []).forEach(loc => {
    if (!loc || !loc.posicion) return;
    if (excludeId && String(loc.id) === excludeId) return;
    if (excludeIdsSet && loc.id && excludeIdsSet.has(String(loc.id))) return;

    if (targetBodegaNorm && normalizeBodegaName(loc.bodega_nombre) !== targetBodegaNorm) return;
    if (scopeByEspacio) {
      if (!targetZonaNorm || !targetEspacioNorm) return;
      if (stripLocationAccentsLower(loc.zona) !== targetZonaNorm) return;
      if (stripLocationAccentsLower(loc.espacio) !== targetEspacioNorm) return;
    }

    const keys = extractMatchedSlotKeysFromPosicion(loc.posicion, config, matcher);
    keys.forEach(k => {
      if (!occupiedMap.has(k)) occupiedMap.set(k, []);
      occupiedMap.get(k).push(loc);
    });
  });

  const availableSlots = [];
  const occupiedSlots = [];
  slots.forEach(s => {
    if (occupiedMap.has(s.key)) {
      occupiedSlots.push(s);
    } else {
      availableSlots.push(s);
    }
  });

  return {
    slots,
    availableSlots,
    occupiedSlots,
    occupiedMap,
    matcher,
    totalCount: slots.length,
    availableCount: availableSlots.length,
    occupiedCount: occupiedSlots.length
  };
}

/**
 * Revisa si un texto de posición ingresado entra en conflicto con alguna posición ya ocupada
 */
function findOccupiedPositionConflicts(posicionText, config, status) {
  if (!posicionText || !config?.enabled || !status || !status.matcher) return [];
  const matchedKeys = extractMatchedSlotKeysFromPosicion(posicionText, config, status.matcher);
  const conflicts = [];
  matchedKeys.forEach(k => {
    const records = status.occupiedMap.get(k);
    if (records && records.length > 0) {
      const slot = status.matcher.keyToSlot.get(k);
      conflicts.push({ slot, records });
    }
  });
  return conflicts;
}

/**
 * Calcula las zonas más usadas (ordenadas por frecuencia descendente)
 */
function computeFrequentZonas(allLocations, bodega = '') {
  const locs = Array.isArray(allLocations) ? allLocations : [];
  const bodegaNorm = bodega && bodega !== 'ALL' ? normalizeBodegaName(bodega) : '';
  let scoped = bodegaNorm
    ? locs.filter(l => normalizeBodegaName(l.bodega_nombre) === bodegaNorm)
    : locs;
  if (scoped.length === 0) scoped = locs;

  const counts = new Map();
  scoped.forEach(l => {
    const raw = String(l.zona || '').trim();
    if (!raw) return;
    const k = stripLocationAccentsLower(raw);
    const cur = counts.get(k) || { key: k, label: raw, count: 0, labelVotes: new Map() };
    cur.count++;
    cur.labelVotes.set(raw, (cur.labelVotes.get(raw) || 0) + 1);
    counts.set(k, cur);
  });

  const items = Array.from(counts.values()).map(entry => {
    let bestLabel = entry.label;
    let bestVotes = -1;
    entry.labelVotes.forEach((v, lbl) => {
      if (v > bestVotes) { bestVotes = v; bestLabel = lbl; }
    });
    return { key: entry.key, label: bestLabel, count: entry.count };
  });

  items.sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label, 'es', { numeric: true, sensitivity: 'base' }));

  if (items.length === 0) {
    return ['Salón', 'Subterráneo', 'Altillo', 'Exterior'].map(lbl => ({
      key: stripLocationAccentsLower(lbl),
      label: lbl,
      count: 0,
      isFallback: true
    }));
  }
  return items;
}

/**
 * Calcula los espacios más usados (contextualizados a la Zona elegida, con fallback a bodega)
 */
function computeFrequentEspacios(allLocations, bodega = '', zona = '') {
  const locs = Array.isArray(allLocations) ? allLocations : [];
  const bodegaNorm = bodega && bodega !== 'ALL' ? normalizeBodegaName(bodega) : '';
  const zonaNorm = stripLocationAccentsLower(zona);

  let bodegaScoped = bodegaNorm
    ? locs.filter(l => normalizeBodegaName(l.bodega_nombre) === bodegaNorm)
    : locs;
  if (bodegaScoped.length === 0) bodegaScoped = locs;

  let scoped = bodegaScoped;
  let scopedToZona = false;
  if (zonaNorm) {
    const byZona = bodegaScoped.filter(l => stripLocationAccentsLower(l.zona) === zonaNorm);
    if (byZona.length > 0) {
      scoped = byZona;
      scopedToZona = true;
    }
  }

  const counts = new Map();
  scoped.forEach(l => {
    const raw = String(l.espacio || '').trim();
    if (!raw) return;
    const k = stripLocationAccentsLower(raw);
    const cur = counts.get(k) || { key: k, label: raw, count: 0, labelVotes: new Map(), zonaVotes: new Map() };
    cur.count++;
    cur.labelVotes.set(raw, (cur.labelVotes.get(raw) || 0) + 1);
    const zRaw = String(l.zona || '').trim();
    if (zRaw) cur.zonaVotes.set(zRaw, (cur.zonaVotes.get(zRaw) || 0) + 1);
    counts.set(k, cur);
  });

  const items = Array.from(counts.values()).map(entry => {
    let bestLabel = entry.label;
    let bestVotes = -1;
    entry.labelVotes.forEach((v, lbl) => {
      if (v > bestVotes) { bestVotes = v; bestLabel = lbl; }
    });
    let dominantZona = '';
    let bestZV = -1;
    entry.zonaVotes.forEach((v, zLbl) => {
      if (v > bestZV) { bestZV = v; dominantZona = zLbl; }
    });
    return { key: entry.key, label: bestLabel, count: entry.count, dominantZona };
  });

  items.sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label, 'es', { numeric: true, sensitivity: 'base' }));

  if (items.length === 0) {
    return {
      scopedToZona: false,
      items: ['ESTANTE 1', 'ESTANTE 2', 'ESTANTE 3', 'Mesón Principal'].map(lbl => ({
        key: stripLocationAccentsLower(lbl),
        label: lbl,
        count: 0,
        dominantZona: '',
        isFallback: true
      }))
    };
  }
  return { scopedToZona, items };
}

/**
 * Calcula las posiciones más usadas (para comercios sin posiciones pre-creadas activas)
 */
function computeFrequentPosiciones(allLocations, bodega = '', zona = '', espacio = '') {
  const locs = Array.isArray(allLocations) ? allLocations : [];
  const bodegaNorm = bodega && bodega !== 'ALL' ? normalizeBodegaName(bodega) : '';
  const zonaNorm = stripLocationAccentsLower(zona);
  const espacioNorm = stripLocationAccentsLower(espacio);

  let scoped = bodegaNorm
    ? locs.filter(l => normalizeBodegaName(l.bodega_nombre) === bodegaNorm)
    : locs;
  if (scoped.length === 0) scoped = locs;

  let scopedLabel = 'en esta bodega';
  if (espacioNorm) {
    const byEsp = scoped.filter(l =>
      stripLocationAccentsLower(l.espacio) === espacioNorm &&
      (!zonaNorm || stripLocationAccentsLower(l.zona) === zonaNorm)
    );
    if (byEsp.length > 0) {
      scoped = byEsp;
      scopedLabel = `en ${espacio}`;
    }
  } else if (zonaNorm) {
    const byZona = scoped.filter(l => stripLocationAccentsLower(l.zona) === zonaNorm);
    if (byZona.length > 0) {
      scoped = byZona;
      scopedLabel = `en ${zona}`;
    }
  }

  const counts = new Map();
  scoped.forEach(l => {
    const raw = String(l.posicion || '').trim();
    if (!raw) return;
    const k = stripLocationAccentsLower(raw);
    const cur = counts.get(k) || { key: k, label: raw, count: 0, labelVotes: new Map() };
    cur.count++;
    cur.labelVotes.set(raw, (cur.labelVotes.get(raw) || 0) + 1);
    counts.set(k, cur);
  });

  const items = Array.from(counts.values()).map(entry => {
    let bestLabel = entry.label;
    let bestVotes = -1;
    entry.labelVotes.forEach((v, lbl) => {
      if (v > bestVotes) { bestVotes = v; bestLabel = lbl; }
    });
    return { key: entry.key, label: bestLabel, count: entry.count };
  });

  items.sort((a, b) => (b.count - a.count) || a.label.localeCompare(b.label, 'es', { numeric: true, sensitivity: 'base' }));

  return { scopedLabel, items };
}

function extractLocationProductVariants(p, variantConfig = null) {
  if (!p) return { color: '', talla: '', var1: '', var2: '' };
  const naming = variantConfig?.naming || LOC_DEFAULT_VARIANT_NAMING;
  const parsedOpts = parseLocationProductOptions(p.options);

  let color = String(p.color || '').trim();
  let talla = String(p.talla || '').trim();
  let var1 = String(p.variable_1 || '').trim();
  let var2 = String(p.variable_2 || '').trim();

  const colorLabelNorm = normalizeLocationSearchText(naming.color || 'color');
  const tallaLabelNorm = normalizeLocationSearchText(naming.talla || 'talla');
  const var1LabelNorm = normalizeLocationSearchText(naming.var1 || 'variable 1');
  const var2LabelNorm = normalizeLocationSearchText(naming.var2 || 'variable 2');

  const assignEntry = (rawKey, rawVal) => {
    if (rawVal === null || rawVal === undefined || typeof rawVal === 'object' || typeof rawVal === 'boolean') return;
    const valStr = String(rawVal).trim();
    if (!valStr || valStr.toLowerCase() === 'default title' || /^#[0-9a-f]{3,8}$/i.test(valStr)) return;

    const lk = normalizeLocationSearchText(rawKey);
    if (!lk || LOC_IGNORED_OPTION_KEYS.has(lk) || lk.includes('barcode') || lk.includes('img') || lk.includes('image') || lk.includes('price') || lk.startsWith('send_')) {
      return;
    }

    if (lk === 'color' || lk === 'colour' || (colorLabelNorm && lk === colorLabelNorm)) {
      if (!color) color = valStr;
    } else if (lk === 'talla' || lk === 'size' || (tallaLabelNorm && lk === tallaLabelNorm)) {
      if (!talla) talla = valStr;
    } else if (lk === 'variable_1' || lk === 'var1' || (var1LabelNorm && lk === var1LabelNorm)) {
      if (!var1) var1 = valStr;
    } else if (lk === 'variable_2' || lk === 'var2' || (var2LabelNorm && lk === var2LabelNorm)) {
      if (!var2) var2 = valStr;
    } else if (!var1) {
      var1 = valStr;
    } else if (!var2) {
      var2 = valStr;
    }
  };

  if (parsedOpts) {
    if (Array.isArray(parsedOpts)) {
      parsedOpts.forEach(entry => {
        if (entry && typeof entry === 'object' && entry.name && entry.value !== undefined) {
          assignEntry(entry.name, entry.value);
        }
      });
    } else if (typeof parsedOpts === 'object') {
      Object.entries(parsedOpts).forEach(([k, v]) => assignEntry(k, v));
    }
  }

  return { color, talla, var1, var2 };
}

function sortLocationVariantValues(values, field) {
  return [...values].sort((a, b) => {
    if (field === 'talla') {
      const upA = String(a).toUpperCase().trim();
      const upB = String(b).toUpperCase().trim();
      const baseA = upA.split(/[-:\s]/)[0];
      const baseB = upB.split(/[-:\s]/)[0];
      const rankA = LOC_SIZE_ORDER_RANK[upA] ?? LOC_SIZE_ORDER_RANK[baseA];
      const rankB = LOC_SIZE_ORDER_RANK[upB] ?? LOC_SIZE_ORDER_RANK[baseB];
      if (rankA !== undefined && rankB !== undefined && rankA !== rankB) return rankA - rankB;
      if (rankA !== undefined && rankB === undefined) return -1;
      if (rankB !== undefined && rankA === undefined) return 1;
    }
    return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' });
  });
}

function renderLocationVariantBadgesHtml(item, variantConfig = null) {
  const v = item?.variants;
  if (!v || (!v.color && !v.talla && !v.var1 && !v.var2)) return '';
  const opts = parseLocationProductOptions(item.options) || {};
  const parts = [];

  if (v.color) {
    let bg = opts.color_bg || '';
    let fg = opts.color_text || '';
    if (!bg && typeof window.getVariantColorStyle === 'function') {
      const st = window.getVariantColorStyle(v.color, variantConfig, opts);
      if (st?.bg) { bg = st.bg; fg = st.text || '#ffffff'; }
    }
    if (bg) {
      parts.push(`<span style="display:inline-flex; align-items:center; gap:0.22rem; font-size:0.67rem; font-weight:700; padding:0.06rem 0.38rem; border-radius:4px; background:${escapeHtml(bg)}; color:${escapeHtml(fg || '#ffffff')}; border:1px solid rgba(0,0,0,0.12);">${escapeHtml(v.color)}</span>`);
    } else {
      parts.push(`<span style="display:inline-flex; align-items:center; font-size:0.67rem; font-weight:600; padding:0.06rem 0.36rem; border-radius:4px; background:rgba(99,102,241,0.08); color:#4f46e5; border:1px solid rgba(99,102,241,0.2);">${escapeHtml(v.color)}</span>`);
    }
  }
  if (v.talla) {
    parts.push(`<span style="display:inline-flex; align-items:center; font-size:0.67rem; font-weight:700; padding:0.06rem 0.36rem; border-radius:4px; background:var(--color-bg); color:var(--color-text-main); border:1px solid var(--color-border);">${escapeHtml(v.talla)}</span>`);
  }
  if (v.var1) {
    parts.push(`<span style="display:inline-flex; align-items:center; font-size:0.67rem; font-weight:600; padding:0.06rem 0.36rem; border-radius:4px; background:rgba(14,165,233,0.08); color:#0284c7; border:1px solid rgba(14,165,233,0.2);">${escapeHtml(v.var1)}</span>`);
  }
  if (v.var2) {
    parts.push(`<span style="display:inline-flex; align-items:center; font-size:0.67rem; font-weight:600; padding:0.06rem 0.36rem; border-radius:4px; background:rgba(168,85,247,0.08); color:#7e22ce; border:1px solid rgba(168,85,247,0.2);">${escapeHtml(v.var2)}</span>`);
  }

  return `<div style="display:flex; flex-wrap:wrap; gap:0.25rem; margin-top:0.2rem;">${parts.join('')}</div>`;
}

/**
 * Calcula el stock físico, disponible, en estante y en otras bodegas de un producto para la bodega activa
 */
function computeProductStockForBodega(prod, activeBodega, warehouses) {
  const invList = Array.isArray(prod?.inventory) ? prod.inventory : [];
  const activeWh = (activeBodega && activeBodega !== 'ALL')
    ? findMatchingWarehouse(activeBodega, warehouses || [])
    : null;

  let totalPhysical = 0;
  let totalCommitted = 0;
  let totalReserved = 0;
  let totalAvailable = 0;

  let bodegaPhysical = 0;
  let bodegaCommitted = 0;
  let bodegaReserved = 0;
  let bodegaAvailable = 0;
  let bodegaShelf = 0;

  const otherBodegasWithStock = [];

  invList.forEach(inv => {
    const qty = Number(inv.quantity) || 0;
    const comm = Number(inv.committed_quantity) || 0;
    const res = Number(inv.reserved_quantity) || 0;
    const avail = qty - comm - res;
    const shelf = Math.max(0, qty - res);

    totalPhysical += qty;
    totalCommitted += comm;
    totalReserved += res;
    totalAvailable += avail;

    const invWhName = inv.warehouses?.name
      || ((warehouses || []).find(w => String(w.id) === String(inv.warehouse_id))?.name)
      || '';

    const isMatch = (!activeBodega || activeBodega === 'ALL')
      ? true
      : (
          (activeWh && inv.warehouse_id && String(inv.warehouse_id) === String(activeWh.id)) ||
          (invWhName && normalizeBodegaName(invWhName) === normalizeBodegaName(activeBodega))
        );

    if (isMatch) {
      bodegaPhysical += qty;
      bodegaCommitted += comm;
      bodegaReserved += res;
      bodegaAvailable += avail;
      bodegaShelf += shelf;
    } else if (qty > 0 && invWhName) {
      otherBodegasWithStock.push({ name: invWhName, qty });
    }
  });

  return {
    bodegaPhysical,
    bodegaCommitted,
    bodegaReserved,
    bodegaAvailable,
    bodegaShelf,
    totalPhysical,
    totalCommitted,
    totalReserved,
    totalAvailable,
    otherBodegasWithStock
  };
}

/**
 * Busca si un nombre de bodega coincide con alguna de las bodegas del WMS
 */
function findMatchingWarehouse(inputName, warehousesList) {
  if (!inputName) return null;
  const normInput = normalizeBodegaName(inputName);
  
  // 1. Coincidencia exacta o normalizada
  const exact = warehousesList.find(w => normalizeBodegaName(w.name) === normInput || w.name.trim().toLowerCase() === inputName.trim().toLowerCase());
  if (exact) return exact;

  // 2. Coincidencia por palabra clave común
  const keywords = ['nunoa', 'la reina', 'recoleta', 'central', 'pudahuel', 'san bernardo', 'vitacura'];
  for (const kw of keywords) {
    if (normInput.includes(kw)) {
      const match = warehousesList.find(w => normalizeBodegaName(w.name).includes(kw));
      if (match) return match;
    }
  }

  // 3. Coincidencia parcial
  return warehousesList.find(w => {
    const nw = normalizeBodegaName(w.name);
    return nw.includes(normInput) || normInput.includes(nw);
  }) || null;
}

/**
 * Carga la lista de comercios desde v_comercios_config con múltiples capas de respaldo
 */
async function loadComerciosList() {
  if (window.cachedComercios && Array.isArray(window.cachedComercios) && window.cachedComercios.length > 0) {
    window.locationsState.comerciosList = window.cachedComercios;
    return window.cachedComercios;
  }

  const supa = getLocationsClient();
  if (supa && typeof supa.from === 'function') {
    try {
      const { data, error } = await supa.from('v_comercios_config').select('id, nombre, sigla').order('nombre');
      if (!error && data && data.length > 0) {
        window.cachedComercios = data;
        window.locationsState.comerciosList = data;
        return data;
      }
    } catch (err) {
      console.warn('Error cargando v_comercios_config desde WMS:', err);
    }
  }

  // Fallback 1: Si hay comercios en catálogo o memoria
  if (supa && typeof supa.from === 'function') {
    try {
      const { data: pComercios } = await supa.from('products').select('comercio').limit(2000);
      if (pComercios && pComercios.length > 0) {
        const unique = Array.from(new Set(pComercios.map(p => p.comercio).filter(Boolean))).map(nombre => ({
          id: nombre,
          nombre: nombre,
          sigla: nombre.slice(0, 3).toUpperCase()
        }));
        if (unique.length > 0) {
          window.locationsState.comerciosList = unique;
          return unique;
        }
      }
    } catch (_) {}
  }

  // Fallback 2: Lista base de comercios activos de Stocka
  const defaultComercios = [
    { nombre: 'MAGIC MAKEUP', sigla: 'MAG' },
    { nombre: 'BACK IN TIME', sigla: 'BIT' },
    { nombre: 'BE NATIVE', sigla: 'BNA' },
    { nombre: 'ALLTOKE', sigla: 'ALL' },
    { nombre: 'ANLUSTORE', sigla: 'ANL' },
    { nombre: 'AQUALAT', sigla: 'AQU' },
    { nombre: 'ASIA CLICK', sigla: 'ASC' },
    { nombre: 'ASTERFAIRO', sigla: 'AST' },
    { nombre: 'B4LIFE', sigla: 'B4L' },
    { nombre: 'BLESSNUSS', sigla: 'BLE' },
    { nombre: 'RELAJARTE', sigla: 'REL' }
  ];
  window.locationsState.comerciosList = defaultComercios;
  return defaultComercios;
}

/**
 * Carga las bodegas registradas
 */
async function loadWarehouses() {
  if (window.allWarehousesList && Array.isArray(window.allWarehousesList) && window.allWarehousesList.length > 0) {
    window.locationsState.warehouses = window.allWarehousesList;
    return window.allWarehousesList;
  }
  const supa = getLocationsClient();
  if (supa && typeof supa.from === 'function') {
    try {
      const { data, error } = await supa.from('warehouses').select('*').order('name');
      if (!error && data && data.length > 0) {
        window.locationsState.warehouses = data;
        window.allWarehousesList = data;
        return data;
      }
    } catch (err) {
      console.warn('Error cargando warehouses desde WMS:', err);
    }
  }

  // Bodegas oficiales de Stocka WMS como fallback seguro
  const defaultWarehouses = [
    { id: '414605cb-f926-43d2-8bd2-d9509f7b458a', name: 'CDD La Reina', comuna: 'La Reina', address: 'Fernando Castillo Velasco 8146' },
    { id: '973da888-8a63-4790-a08f-919e1af41a93', name: 'Matriz Ñuñoa', comuna: 'Ñuñoa', address: 'Campo de Deportes 405' },
    { id: '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a', name: 'CDD Recoleta', comuna: 'Recoleta', address: 'Avenida Venezuela 0952' },
    { id: 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09', name: 'Bodega Central', comuna: 'Santiago', address: 'Santiago, RM' }
  ];
  window.locationsState.warehouses = defaultWarehouses;
  return defaultWarehouses;
}

/**
 * Carga el catálogo de productos de un comercio incluyendo su nivel de stock actual por bodega
 */
async function loadProductsCatalog(commerce = '') {
  if (!commerce) return [];
  const supa = getLocationsClient();
  const selectWithInv = `
    id, sku, name, alias, comercio, barcode, barcode_wms, color, talla, variable_1, variable_2, options, image_url, status, is_virtual, is_pack,
    inventory (
      warehouse_id,
      quantity,
      committed_quantity,
      reserved_quantity,
      warehouses (name)
    )
  `;
  const selectWithInvFallback = `
    id, sku, name, comercio, barcode, barcode_wms, image_url, status,
    inventory (
      warehouse_id,
      quantity,
      committed_quantity,
      warehouses (name)
    )
  `;
  const selectBasic = 'id, sku, name, comercio, barcode, barcode_wms, image_url, status';

  let catalogData = null;

  if (typeof window.fetchAllSupabaseRows === 'function') {
    try {
      const data = await window.fetchAllSupabaseRows('products', selectWithInv, q => q.eq('comercio', commerce).order('name'));
      if (data && data.length > 0) {
        catalogData = data;
      }
    } catch (e) {
      console.warn('fetchAllSupabaseRows error en catalog (selectWithInv):', e);
      try {
        const dataFb = await window.fetchAllSupabaseRows('products', selectWithInvFallback, q => q.eq('comercio', commerce).order('name'));
        if (dataFb && dataFb.length > 0) {
          catalogData = dataFb;
        }
      } catch (e2) {
        console.warn('fetchAllSupabaseRows error en catalog (fallback):', e2);
      }
    }
  }

  if (!catalogData && supa && typeof supa.from === 'function') {
    try {
      const { data, error } = await supa.from('products').select(selectWithInv).eq('comercio', commerce).order('name').limit(5000);
      if (!error && data && data.length > 0) {
        catalogData = data;
      } else {
        const { data: dataFb, error: errFb } = await supa.from('products').select(selectWithInvFallback).eq('comercio', commerce).order('name').limit(5000);
        if (!errFb && dataFb && dataFb.length > 0) {
          catalogData = dataFb;
        } else {
          const { data: dataBasic, error: errBasic } = await supa.from('products').select(selectBasic).eq('comercio', commerce).order('name').limit(5000);
          if (!errBasic && dataBasic) {
            catalogData = dataBasic;
          }
        }
      }
    } catch (e) {
      console.warn('Error cargando catálogo con supa:', e);
    }
  }

  // Fallback con caché de productos maestros en memoria
  if (!catalogData && window.currentMasterProducts && Array.isArray(window.currentMasterProducts)) {
    const filtered = window.currentMasterProducts.filter(p => (p.comercio || '').trim().toUpperCase() === commerce.trim().toUpperCase());
    if (filtered.length > 0) {
      catalogData = filtered;
    }
  }

  // Si los productos cargados no traen la relación inventory embebida, enriquecer consultando la tabla inventory directamente
  if (catalogData && catalogData.length > 0 && !Array.isArray(catalogData[0].inventory) && supa && typeof supa.from === 'function') {
    try {
      const prodIds = catalogData.map(p => p.id).filter(Boolean);
      const invByProdId = {};
      for (let i = 0; i < prodIds.length; i += 200) {
        const chunk = prodIds.slice(i, i + 200);
        const { data: invRows } = await supa
          .from('inventory')
          .select('product_id, warehouse_id, quantity, committed_quantity, reserved_quantity, warehouses(name)')
          .in('product_id', chunk);
        if (Array.isArray(invRows)) {
          invRows.forEach(inv => {
            if (!invByProdId[inv.product_id]) invByProdId[inv.product_id] = [];
            invByProdId[inv.product_id].push(inv);
          });
        }
      }
      catalogData = catalogData.map(p => ({
        ...p,
        inventory: invByProdId[p.id] || []
      }));
    } catch (invErr) {
      console.warn('No se pudo enriquecer inventory para catálogo:', invErr);
    }
  }

  if (catalogData) {
    window.locationsState.productsCatalog = catalogData;
    return catalogData;
  }

  return window.locationsState.productsCatalog || [];
}

/**
 * Carga las ubicaciones físicas desde la base de datos (con sincronización transparente WMS/Picker)
 */
async function loadProductLocations(filters = {}) {
  const supa = getLocationsClient();
  const pickerClient = getPickerClient();
  let locationsData = null;

  // Intento 1: Consultar WMS si la tabla existe
  if (supa && typeof supa.from === 'function') {
    try {
      let query = supa.from('product_locations').select('*');
      if (filters.comercio) query = query.eq('comercio', filters.comercio);
      const { data, error } = await query.order('created_at', { ascending: false }).limit(5000);
      if (!error && Array.isArray(data)) {
        locationsData = data;
      }
    } catch (err) {
      console.warn('WMS product_locations no disponible aún:', err);
    }
  }

  // Intento 2: Consultar Picker Supabase solo si WMS falló (error de conexión o tabla no creada)
  if (pickerClient && locationsData === null) {
    try {
      let pQuery = pickerClient.from('product_locations').select('*');
      if (filters.comercio) pQuery = pQuery.eq('comercio', filters.comercio);
      const { data, error } = await pQuery.order('created_at', { ascending: false }).limit(5000);
      if (!error && Array.isArray(data)) {
        locationsData = data;
      }
    } catch (pErr) {
      console.warn('Picker product_locations query error:', pErr);
    }
  }

  window.locationsState.locations = locationsData || [];
  return window.locationsState.locations;
}

/**
 * Guarda o actualiza una ubicación física en ambas bases de datos
 */
async function saveProductLocation(payload) {
  const supa = getLocationsClient();
  const pickerClient = getPickerClient();
  const results = { wms: false, picker: false };

  const boxStatus = normalizeLocationBoxStatus(payload);
  const normalizedPayload = {
    ...payload,
    id: payload.id || generateLocationUUID(),
    box_status: boxStatus,
    is_zero_stock: boxStatus === 'inactiva'
  };
  const pickerPayload = toPickerLocationPayload(normalizedPayload);

  // Guardar en WMS
  if (supa && typeof supa.from === 'function') {
    try {
      const { error: wmsErr } = await supa.from('product_locations').upsert([normalizedPayload]);
      if (!wmsErr) {
        results.wms = true;
      } else {
        console.warn('Error al guardar en WMS product_locations:', wmsErr);
      }
    } catch (e) {
      console.warn('No se pudo guardar en WMS product_locations:', e);
    }
  }

  // Guardar en Picker Supabase
  if (pickerClient) {
    try {
      const { error: pErr } = await pickerClient.from('product_locations').upsert([pickerPayload]);
      if (!pErr) {
        results.picker = true;
      } else {
        console.warn('Error al guardar en Picker product_locations:', pErr);
      }
    } catch (pe) {
      console.warn('No se pudo guardar en Picker product_locations:', pe);
    }
  }

  return results.wms || results.picker;
}

/**
 * Elimina una ubicación física
 */
async function deleteProductLocation(locationId) {
  const supa = getLocationsClient();
  const pickerClient = getPickerClient();

  if (supa && typeof supa.from === 'function') {
    try {
      await supa.from('product_locations').delete().eq('id', locationId);
    } catch (_) {}
  }

  if (pickerClient) {
    try {
      await pickerClient.from('product_locations').delete().eq('id', locationId);
    } catch (_) {}
  }
  return true;
}

// =========================================================================
// RENDERIZADO PRINCIPAL DE LA PESTAÑA "UBICACIONES" EN EL MÓDULO DE INVENTARIO
// =========================================================================

/**
 * Determina la bodega de trabajo más adecuada para el comercio activo si la bodega actual no tiene actividad
 */
function resolveBestActiveBodegaForCommerce() {
  const { warehouses, locations, productsCatalog, activeBodega } = window.locationsState;
  if (!warehouses || warehouses.length === 0) return activeBodega || '';
  if (activeBodega === 'ALL') return 'ALL';

  const hasActivityInBodega = (bName) => {
    const normB = normalizeBodegaName(bName);
    const hasLocs = locations.some(l => normalizeBodegaName(l.bodega_nombre) === normB);
    if (hasLocs) return true;
    const whObj = findMatchingWarehouse(bName, warehouses);
    return productsCatalog.some(p => {
      return (p.inventory || []).some(inv => {
        if ((Number(inv.quantity) || 0) <= 0) return false;
        const invWhName = inv.warehouses?.name || '';
        return (whObj && String(inv.warehouse_id) === String(whObj.id)) ||
               (invWhName && normalizeBodegaName(invWhName) === normB);
      });
    });
  };

  if (activeBodega && hasActivityInBodega(activeBodega)) {
    return activeBodega;
  }

  let bestWh = null;
  let bestScore = 0;

  warehouses.forEach(w => {
    const normW = normalizeBodegaName(w.name);
    const locCount = locations.filter(l => normalizeBodegaName(l.bodega_nombre) === normW).length;
    const stockCount = productsCatalog.filter(p => {
      return (p.inventory || []).some(inv => {
        if ((Number(inv.quantity) || 0) <= 0) return false;
        const invWhName = inv.warehouses?.name || '';
        return String(inv.warehouse_id) === String(w.id) ||
               (invWhName && normalizeBodegaName(invWhName) === normW);
      });
    }).length;
    const score = (locCount * 2) + stockCount;
    if (score > bestScore) {
      bestScore = score;
      bestWh = w.name;
    }
  });

  return bestWh || activeBodega || warehouses[0].name;
}

window.renderAdminLocationsTab = async function(container) {
  if (!container) container = document.getElementById('admin-inv-tab-content');
  if (!container) return;

  container.innerHTML = `
    <div style="text-align: center; padding: 3rem; color: var(--color-text-muted);">
      <i class="ri-loader-4-line ri-spin" style="font-size: 2.2rem; color: var(--color-primary); display: block; margin-bottom: 0.75rem;"></i>
      <div style="font-weight: 700; font-size: 1.05rem; color: var(--color-text-main);">Cargando Sistema de Ubicaciones Físicas...</div>
      <div style="font-size: 0.85rem; margin-top: 0.35rem;">Sincronizando catálogo por comercio, bodegas, niveles de stock y posiciones activas</div>
    </div>
  `;

  // 1. Cargar Comercios y Bodegas
  const [comercios, warehouses] = await Promise.all([
    loadComerciosList(),
    loadWarehouses()
  ]);

  // 2. Determinar Comercio Activo Inicial
  let activeCommerce = window.locationsState.activeCommerce || window.activeAdminInventoryCommerce || '';
  if (!activeCommerce && comercios && comercios.length > 0) {
    const magic = comercios.find(c => c.nombre && c.nombre.trim().toUpperCase() === 'MAGIC MAKEUP');
    activeCommerce = magic ? magic.nombre : comercios[0].nombre;
  }
  window.locationsState.activeCommerce = activeCommerce;
  window.activeAdminInventoryCommerce = activeCommerce;
  window.locationsState.variantFilters = { color: '', talla: '', var1: '', var2: '' };

  // 3. Cargar Catálogo del Comercio, sus Ubicaciones, Variantes y Reglas de Posiciones
  await Promise.all([
    loadProductsCatalog(activeCommerce),
    loadProductLocations({ comercio: activeCommerce }),
    loadLocationsVariantConfig(activeCommerce),
    loadLocationsPositionsConfig(activeCommerce, true)
  ]);

  // 4. Determinar Bodega Activa Inicial (priorizando la bodega donde el comercio tenga ubicaciones o stock)
  window.locationsState.activeBodega = resolveBestActiveBodegaForCommerce();

  renderLocationsWorkspace(container);
};

/**
 * Sincroniza una fila del DOM en el diccionario en memoria quickEditDrafts
 */
function syncRowToQuickEditDraft(row) {
  if (!row) return;
  if (!window.locationsState.quickEditDrafts) window.locationsState.quickEditDrafts = {};

  const sku = row.getAttribute('data-sku') || '';
  const zonaInput = row.querySelector('.quick-loc-zona');
  const espacioInput = row.querySelector('.quick-loc-espacio');
  const posicionInput = row.querySelector('.quick-loc-posicion');

  if (!zonaInput || !espacioInput) return;

  const locId = zonaInput.getAttribute('data-loc-id') || null;
  const draftKey = row.getAttribute('data-draft-key') || getQuickEditDraftKey(sku, locId);

  const oldZona = (zonaInput.getAttribute('data-old') || '').trim();
  const oldEspacio = (espacioInput.getAttribute('data-old') || '').trim();
  const oldPosicion = (posicionInput ? posicionInput.getAttribute('data-old') || '' : '').trim();

  const newZona = zonaInput.value.trim();
  const newEspacio = espacioInput.value.trim();
  const newPosicion = posicionInput ? posicionInput.value.trim() : '';

  const isChanged = (
    newZona !== oldZona ||
    newEspacio !== oldEspacio ||
    newPosicion !== oldPosicion
  );

  if (isChanged) {
    const prev = window.locationsState.quickEditDrafts[draftKey];
    window.locationsState.quickEditDrafts[draftKey] = {
      draftKey,
      sku,
      locId,
      generatedId: prev?.generatedId || (!locId ? generateLocationUUID() : null),
      oldZona,
      oldEspacio,
      oldPosicion,
      newZona,
      newEspacio,
      newPosicion
    };
  } else {
    delete window.locationsState.quickEditDrafts[draftKey];
  }
}

/**
 * Obtiene y valida todos los cambios realizados en el modo de Edición Rápida (planilla),
 * incluyendo aquellos realizados antes de usar el buscador o cambiar de filtro.
 */
function getQuickEditChanges() {
  const container = document.getElementById('admin-inv-tab-content');
  if (container) {
    const rows = container.querySelectorAll('tr[data-quick-row="true"]');
    rows.forEach(row => syncRowToQuickEditDraft(row));
  }

  const drafts = Object.values(window.locationsState.quickEditDrafts || {});
  const changes = [];
  const errors = [];

  const { activeBodega, activeCommerce, warehouses, productsCatalog } = window.locationsState;
  const wh = warehouses.find(w => normalizeBodegaName(w.name) === normalizeBodegaName(activeBodega));

  drafts.forEach(draft => {
    const { draftKey, sku, locId, generatedId, oldZona, oldEspacio, oldPosicion, newZona, newEspacio, newPosicion } = draft;

    const isChanged = (
      newZona !== oldZona ||
      newEspacio !== oldEspacio ||
      newPosicion !== oldPosicion
    );

    if (!isChanged) return;

    // Caso 1: Existía y se borraron tanto Zona como Espacio -> Eliminar ubicación física
    if (locId && !newZona && !newEspacio) {
      changes.push({
        type: 'DELETE',
        draftKey,
        locId,
        sku
      });
      return;
    }

    // Caso 2: Uno de los dos campos obligatorios quedó vacío -> Error de validación
    if ((newZona && !newEspacio) || (!newZona && newEspacio)) {
      let element = null;
      if (container) {
        const row = Array.from(container.querySelectorAll('tr[data-quick-row="true"]'))
          .find(r => (r.getAttribute('data-draft-key') || getQuickEditDraftKey(r.getAttribute('data-sku'), r.querySelector('.quick-loc-zona')?.getAttribute('data-loc-id'))) === draftKey);
        if (row) {
          element = !newZona ? row.querySelector('.quick-loc-zona') : row.querySelector('.quick-loc-espacio');
        }
      }
      errors.push({
        sku,
        draftKey,
        element,
        msg: `El producto ${sku} debe tener tanto Zona como Espacio definidos para poder guardar.`
      });
      return;
    }

    // Caso 3: Ambos vacíos y no existía locId previo -> Omitir
    if (!locId && !newZona && !newEspacio) {
      return;
    }

    // Caso 4: Se asigna o actualiza la ubicación física (siempre con un UUID válido en id)
    const prod = productsCatalog.find(p => p.sku?.trim().toUpperCase() === sku.trim().toUpperCase());
    const existingLocObj = locId
      ? (window.locationsState.locations || []).find(l => String(l.id) === String(locId))
      : null;
    const preservedStatus = normalizeLocationBoxStatus(existingLocObj);
    const effectiveId = locId || generatedId || generateLocationUUID();
    changes.push({
      type: locId ? 'UPDATE' : 'INSERT',
      draftKey,
      locId: effectiveId,
      sku,
      payload: {
        id: effectiveId,
        product_id: prod?.id || existingLocObj?.product_id || null,
        sku: sku,
        comercio: prod?.comercio || existingLocObj?.comercio || activeCommerce || null,
        warehouse_id: wh?.id || existingLocObj?.warehouse_id || null,
        bodega_nombre: activeBodega,
        zona: newZona,
        espacio: newEspacio,
        posicion: newPosicion,
        stock: 1,
        box_status: preservedStatus,
        is_zero_stock: preservedStatus === 'inactiva',
        ...(existingLocObj?.status_updated_by ? { status_updated_by: existingLocObj.status_updated_by } : {}),
        ...(existingLocObj?.status_updated_at ? { status_updated_at: existingLocObj.status_updated_at } : {}),
        updated_at: new Date().toISOString()
      }
    });
  });

  // Validar posiciones exclusivas pre-creadas en el lote de Edición Rápida
  const posCfg = window.locationsState.positionsConfig;
  if (posCfg && posCfg.enabled && posCfg.exclusive && changes.length > 0) {
    const editedIds = new Set(changes.map(c => String(c.locId || '')).filter(Boolean));
    const existingLocs = Array.isArray(window.locationsState.locations) ? window.locationsState.locations : [];
    const batchClaimed = new Map(); // scopeKey -> { sku, draftKey, label }
    const validChanges = [];

    changes.forEach(ch => {
      if (ch.type === 'DELETE' || !ch.payload?.posicion) {
        validChanges.push(ch);
        return;
      }

      const status = computePrecreatedPositionsStatus(existingLocs, posCfg, {
        bodega: ch.payload.bodega_nombre,
        zona: ch.payload.zona,
        espacio: ch.payload.espacio,
        excludeLocationIds: editedIds
      });

      const conflicts = findOccupiedPositionConflicts(ch.payload.posicion, posCfg, status);
      let conflictMsg = '';

      if (conflicts.length > 0) {
        const first = conflicts[0];
        const holder = first.records[0];
        conflictMsg = `La posición "${first.slot?.label || ch.payload.posicion}" ya está ocupada por ${holder?.sku || 'otro producto'} (${holder?.zona || ''} › ${holder?.espacio || ''}). Elige una posición vacía.`;
      } else {
        const matchedKeys = extractMatchedSlotKeysFromPosicion(ch.payload.posicion, posCfg, status.matcher);
        for (const k of matchedKeys) {
          const scopeKey = posCfg.scope === 'espacio'
            ? `${normalizeBodegaName(ch.payload.bodega_nombre)}|${stripLocationAccentsLower(ch.payload.zona)}|${stripLocationAccentsLower(ch.payload.espacio)}|${k}`
            : `${normalizeBodegaName(ch.payload.bodega_nombre)}|${k}`;
          if (batchClaimed.has(scopeKey)) {
            const prev = batchClaimed.get(scopeKey);
            const slotLabel = status.matcher.keyToSlot.get(k)?.label || ch.payload.posicion;
            conflictMsg = `La posición "${slotLabel}" está duplicada en esta planilla entre ${prev.sku} y ${ch.sku}. Cada posición exclusiva solo puede tener 1 producto.`;
            break;
          }
          batchClaimed.set(scopeKey, { sku: ch.sku, draftKey: ch.draftKey });
        }
      }

      if (conflictMsg) {
        let element = null;
        if (container) {
          const row = Array.from(container.querySelectorAll('tr[data-quick-row="true"]'))
            .find(r => (r.getAttribute('data-draft-key') || '') === ch.draftKey);
          if (row) element = row.querySelector('.quick-loc-posicion');
        }
        errors.push({ sku: ch.sku, draftKey: ch.draftKey, element, msg: conflictMsg });
      } else {
        validChanges.push(ch);
      }
    });

    return { changes: validChanges, errors };
  }

  return { changes, errors };
}

/**
 * Actualiza el contador visual en el banner y en el botón principal de guardado rápido
 */
function updateQuickEditCounterBadge() {
  const { changes, errors } = getQuickEditChanges();
  const totalModified = changes.length + errors.length;
  const counterEl = document.getElementById('quick-edit-counter-badge');
  if (counterEl) {
    counterEl.innerText = `${totalModified} cambio${totalModified === 1 ? '' : 's'} pendiente${totalModified === 1 ? '' : 's'}`;
    counterEl.style.background = totalModified > 0 ? '#6366f1' : 'rgba(99, 102, 241, 0.15)';
    counterEl.style.color = totalModified > 0 ? '#fff' : '#4338ca';
  }
  const saveQuickBtn = document.getElementById('btn-loc-save-quick-edit');
  if (saveQuickBtn && !saveQuickBtn.disabled) {
    saveQuickBtn.innerHTML = `<i class="ri-save-line"></i> Guardar Cambios Rápidos${totalModified > 0 ? ` (${totalModified})` : ''}`;
  }
}

/**
 * Renderiza el contenido de la celda de Estado en modo Edición Rápida
 */
function renderQuickRowStatusHtml(isChanged, hasOldLoc, extraLocCount, activeBodega, draftKey) {
  if (isChanged) {
    return `
      <div style="display: flex; flex-direction: column; align-items: center; gap: 0.25rem;">
        <span class="badge" style="background: rgba(99, 102, 241, 0.15); color: #4338ca; border: 1px solid rgba(99, 102, 241, 0.3); font-size: 0.7rem; padding: 0.15rem 0.45rem; border-radius: 4px; font-weight: 700;">
          <i class="ri-edit-line"></i> Modificado
        </span>
        <div style="display: inline-flex; gap: 0.25rem; align-items: center;">
          <button type="button" class="btn btn-outline btn-quick-save-row" data-draft-key="${escapeHtml(draftKey)}" style="height: 24px; padding: 0 0.45rem; font-size: 0.68rem; font-weight: 700; color: #059669; border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.08); cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;" title="Guardar solo esta fila ahora">
            <i class="ri-check-line"></i> Guardar
          </button>
          <button type="button" class="btn btn-outline btn-quick-undo-row" data-draft-key="${escapeHtml(draftKey)}" style="height: 24px; padding: 0 0.35rem; font-size: 0.68rem; color: var(--color-text-muted); border-color: var(--color-border); cursor: pointer;" title="Deshacer cambios de esta fila">
            <i class="ri-arrow-go-back-line"></i>
          </button>
        </div>
      </div>
    `;
  }
  if (hasOldLoc) {
    return `
      <span class="badge" style="background: rgba(16, 185, 129, 0.1); color: #059669; border: 1px solid rgba(16, 185, 129, 0.25); font-size: 0.72rem; padding: 0.2rem 0.45rem; border-radius: 4px;">
        Asignada
      </span>
      ${extraLocCount > 0 ? `<div style="font-size: 0.68rem; color: #6366f1; margin-top: 0.2rem;" title="Tiene ${extraLocCount} ubicación adicional en ${escapeHtml(activeBodega)}">+${extraLocCount} otra</div>` : ''}
    `;
  }
  return `
    <span class="badge" style="background: rgba(245, 158, 11, 0.1); color: #d97706; border: 1px solid rgba(245, 158, 11, 0.25); font-size: 0.72rem; padding: 0.2rem 0.45rem; border-radius: 4px;">
      Sin asignar
    </span>
  `;
}

/**
 * Resalta en vivo las celdas y filas modificadas en el modo planilla y actualiza el contador
 */
function updateRowHighlight(row) {
  syncRowToQuickEditDraft(row);

  const sku = row.getAttribute('data-sku') || '';
  const zonaInput = row.querySelector('.quick-loc-zona');
  const espacioInput = row.querySelector('.quick-loc-espacio');
  const posicionInput = row.querySelector('.quick-loc-posicion');
  const statusCol = row.querySelector('.quick-loc-status-col');

  if (!zonaInput || !espacioInput) return;

  const locId = zonaInput.getAttribute('data-loc-id') || '';
  const draftKey = row.getAttribute('data-draft-key') || getQuickEditDraftKey(sku, locId);
  const extraLocCount = Number(row.getAttribute('data-extra-loc-count') || 0);

  const oldZona = (zonaInput.getAttribute('data-old') || '').trim();
  const oldEspacio = (espacioInput.getAttribute('data-old') || '').trim();
  const oldPosicion = (posicionInput ? posicionInput.getAttribute('data-old') || '' : '').trim();

  const isChanged = (
    zonaInput.value.trim() !== oldZona ||
    espacioInput.value.trim() !== oldEspacio ||
    (posicionInput ? posicionInput.value.trim() !== oldPosicion : false)
  );

  if (isChanged) {
    row.style.background = 'rgba(99, 102, 241, 0.05)';
    [zonaInput, espacioInput, posicionInput].filter(Boolean).forEach(inp => {
      const isFieldChanged = inp.value.trim() !== (inp.getAttribute('data-old') || '').trim();
      inp.style.borderColor = isFieldChanged ? '#6366f1' : 'var(--color-border)';
      inp.style.background = isFieldChanged ? 'rgba(99, 102, 241, 0.12)' : 'var(--color-surface)';
    });
  } else {
    row.style.background = !locId ? 'rgba(245, 158, 11, 0.02)' : '';
    [zonaInput, espacioInput, posicionInput].filter(Boolean).forEach(inp => {
      inp.style.borderColor = 'var(--color-border)';
      inp.style.background = 'var(--color-surface)';
    });
  }

  if (statusCol) {
    statusCol.innerHTML = renderQuickRowStatusHtml(isChanged, Boolean(locId), extraLocCount, window.locationsState.activeBodega, draftKey);
  }

  updateQuickEditCounterBadge();
}

/**
 * Construye la lista unificada de productos, niveles de stock, métricas y filtrado reactivo
 */
function buildLocationsItemsAndMetrics() {
  const { warehouses, locations, productsCatalog, activeCommerce, activeBodega, searchFilter, statusFilter, sortBy, variantConfig } = window.locationsState;
  const variantFilters = window.locationsState.variantFilters || { color: '', talla: '', var1: '', var2: '' };

  const catalogSkus = new Set();
  const allItems = [];

  // 1. Mapear productos del catálogo del comercio
  productsCatalog.forEach(prod => {
    const sku = (prod.sku || '').trim().toUpperCase();
    if (sku) catalogSkus.add(sku);

    const allProdLocs = locations.filter(l => l.sku && l.sku.trim().toUpperCase() === sku);

    const bodegaLocs = allProdLocs.filter(l => {
      if (!activeBodega || activeBodega === 'ALL') return true;
      return normalizeBodegaName(l.bodega_nombre) === normalizeBodegaName(activeBodega);
    });

    const otherLocs = allProdLocs.filter(l => {
      if (!activeBodega || activeBodega === 'ALL') return false;
      return normalizeBodegaName(l.bodega_nombre) !== normalizeBodegaName(activeBodega);
    });

    const stockInfo = computeProductStockForBodega(prod, activeBodega, warehouses);
    const variants = extractLocationProductVariants(prod, variantConfig);

    allItems.push({
      id: prod.id,
      sku: prod.sku,
      name: prod.name || 'Producto WMS',
      alias: prod.alias || '',
      comercio: prod.comercio || activeCommerce,
      barcode: prod.barcode,
      barcode_wms: prod.barcode_wms,
      color: variants.color,
      talla: variants.talla,
      variable_1: variants.var1,
      variable_2: variants.var2,
      options: prod.options || null,
      variants,
      variantsNorm: {
        color: normalizeLocationSearchText(variants.color),
        talla: normalizeLocationSearchText(variants.talla),
        var1: normalizeLocationSearchText(variants.var1),
        var2: normalizeLocationSearchText(variants.var2)
      },
      image_url: prod.image_url,
      status: prod.status,
      allLocations: allProdLocs,
      bodegaLocations: bodegaLocs,
      otherLocations: otherLocs,
      hasBodegaLocation: bodegaLocs.length > 0,
      stockInfo,
      isCatalog: true
    });
  });

  // 2. Incluir ubicaciones huérfanas (SKUs que tienen ubicación pero no están en el catálogo descargado)
  const orphanLocs = locations.filter(l => {
    if (!l.sku) return false;
    const s = l.sku.trim().toUpperCase();
    if (catalogSkus.has(s)) return false;
    if (window.currentMasterProducts && Array.isArray(window.currentMasterProducts)) {
      const known = window.currentMasterProducts.find(p => (p.sku || '').trim().toUpperCase() === s);
      if (known && known.comercio && normalizeCommerceName(known.comercio) !== normalizeCommerceName(activeCommerce)) {
        return false;
      }
    }
    return true;
  });
  const orphanBySku = {};
  orphanLocs.forEach(ol => {
    const s = ol.sku.trim().toUpperCase();
    if (!orphanBySku[s]) orphanBySku[s] = [];
    orphanBySku[s].push(ol);
  });

  Object.keys(orphanBySku).forEach(skuKey => {
    const allOrphanLocs = orphanBySku[skuKey];
    const bodegaLocs = allOrphanLocs.filter(l => {
      if (!activeBodega || activeBodega === 'ALL') return true;
      return normalizeBodegaName(l.bodega_nombre) === normalizeBodegaName(activeBodega);
    });
    const otherLocs = allOrphanLocs.filter(l => {
      if (!activeBodega || activeBodega === 'ALL') return false;
      return normalizeBodegaName(l.bodega_nombre) !== normalizeBodegaName(activeBodega);
    });

    const emptyStockInfo = {
      bodegaPhysical: 0,
      bodegaCommitted: 0,
      bodegaReserved: 0,
      bodegaAvailable: 0,
      bodegaShelf: 0,
      totalPhysical: 0,
      totalCommitted: 0,
      totalReserved: 0,
      totalAvailable: 0,
      otherBodegasWithStock: []
    };

    allItems.push({
      id: allOrphanLocs[0].product_id || null,
      sku: skuKey,
      name: 'Producto sin catalogar en WMS',
      comercio: allOrphanLocs[0].comercio || activeCommerce,
      barcode: null,
      barcode_wms: null,
      image_url: null,
      status: 'active',
      allLocations: allOrphanLocs,
      bodegaLocations: bodegaLocs,
      otherLocations: otherLocs,
      hasBodegaLocation: bodegaLocs.length > 0,
      variants: { color: '', talla: '', var1: '', var2: '' },
      variantsNorm: { color: '', talla: '', var1: '', var2: '' },
      stockInfo: emptyStockInfo,
      isCatalog: false
    });
  });

  // Determinar stock efectivo del producto para filtrado y ordenamiento
  const anyHasBodegaStock = allItems.some(i => (i.stockInfo?.bodegaPhysical || 0) > 0);
  allItems.forEach(item => {
    const bPhys = item.stockInfo?.bodegaPhysical || 0;
    const tPhys = item.stockInfo?.totalPhysical || 0;
    item.effectiveStock = anyHasBodegaStock ? bPhys : tPhys;
    item.hasStock = item.effectiveStock > 0;
  });

  // Métricas sobre el catálogo en la bodega seleccionada
  const totalCatalogCount = allItems.length;
  const withLocationCount = allItems.filter(i => i.hasBodegaLocation).length;
  const withoutLocationCount = allItems.filter(i => !i.hasBodegaLocation).length;
  const withStockCount = allItems.filter(i => i.hasStock).length;
  const withStockWithoutLocationCount = allItems.filter(i => i.hasStock && !i.hasBodegaLocation).length;

  // Filtrado reactivo de items por Estado (Tabs / Chips) y Búsqueda de texto
  let statusAndSearchItems = allItems.filter(item => {
    if (statusFilter === 'WITH_LOCATION' && !item.hasBodegaLocation) return false;
    if (statusFilter === 'WITHOUT_LOCATION' && item.hasBodegaLocation) return false;
    if (statusFilter === 'WITH_STOCK' && !item.hasStock) return false;
    if (statusFilter === 'WITH_STOCK_WITHOUT_LOCATION' && (!item.hasStock || item.hasBodegaLocation)) return false;
    return true;
  });

  if (searchFilter) {
    const tokens = tokenizeLocationSearchQuery(searchFilter);
    if (tokens.length > 0) {
      const wordReCache = new Map();
      const getWordRe = (tok) => {
        if (!wordReCache.has(tok)) {
          wordReCache.set(tok, new RegExp(`(?:^|[\\s\\-/_.,()\\[\\]|·:])${escapeLocationRegExp(tok)}(?:$|[\\s\\-/_.,()\\[\\]|·:])`));
        }
        return wordReCache.get(tok);
      };

      const itemMatchesTokens = (item, useStrictSingleChar) => {
        const idx = buildLocationProductSearchIndex(item);
        const locParts = item.allLocations.map(loc =>
          [loc.bodega_nombre, loc.zona, loc.espacio, loc.posicion].filter(Boolean).join(' ')
        ).join(' ');
        const combinedNorm = `${idx.searchText} ${normalizeLocationSearchText(locParts)}`;
        const combinedLoose = `${idx.searchTextLoose} ${normalizeLocationSearchLoose(locParts)}`;

        return tokens.every(tok => {
          if (useStrictSingleChar && tok.length === 1) {
            const re = getWordRe(tok);
            return re.test(combinedNorm) || re.test(combinedLoose);
          }
          return combinedNorm.includes(tok) || combinedLoose.includes(tok);
        });
      };

      const hasSingleCharMulti = tokens.length >= 2 && tokens.some(t => t.length === 1);
      let matched = statusAndSearchItems.filter(item => itemMatchesTokens(item, hasSingleCharMulti));
      if (hasSingleCharMulti && matched.length === 0) {
        matched = statusAndSearchItems.filter(item => itemMatchesTokens(item, false));
      }
      statusAndSearchItems = matched;
    }
  }

  // Construir dimensiones dinámicas de variantes solo si el catálogo del comercio tiene variantes definidas
  const vNaming = variantConfig?.naming || LOC_DEFAULT_VARIANT_NAMING;
  const fColor = normalizeLocationSearchText(variantFilters.color);
  const fTalla = normalizeLocationSearchText(variantFilters.talla);
  const fVar1 = normalizeLocationSearchText(variantFilters.var1);
  const fVar2 = normalizeLocationSearchText(variantFilters.var2);
  const filterNormByDim = { color: fColor, talla: fTalla, var1: fVar1, var2: fVar2 };

  const applyVariantFilters = (list, skipDim = null) => {
    return list.filter(item => {
      const vn = item.variantsNorm || {};
      if (skipDim !== 'color' && fColor && vn.color !== fColor) return false;
      if (skipDim !== 'talla' && fTalla && vn.talla !== fTalla) return false;
      if (skipDim !== 'var1' && fVar1 && vn.var1 !== fVar1) return false;
      if (skipDim !== 'var2' && fVar2 && vn.var2 !== fVar2) return false;
      return true;
    });
  };

  const dimSpecs = [
    { key: 'color', label: vNaming.color || 'Color', allText: 'Todos' },
    { key: 'talla', label: vNaming.talla || 'Talla', allText: 'Todas' },
    { key: 'var1', label: vNaming.var1 || 'Variable 1', allText: 'Todas' },
    { key: 'var2', label: vNaming.var2 || 'Variable 2', allText: 'Todas' }
  ];

  const availableVariantDims = dimSpecs.map(spec => {
    const valMap = new Map();
    allItems.forEach(item => {
      const rawVal = item.variants?.[spec.key];
      const normVal = item.variantsNorm?.[spec.key];
      if (rawVal && normVal && !valMap.has(normVal)) {
        valMap.set(normVal, rawVal);
      }
    });
    const values = sortLocationVariantValues(Array.from(valMap.values()), spec.key);
    if (values.length === 0) return null;

    // Conteos en cascada respetando estado, búsqueda y las demás variantes seleccionadas
    const pool = applyVariantFilters(statusAndSearchItems, spec.key);
    const counts = new Map();
    pool.forEach(item => {
      const nv = item.variantsNorm?.[spec.key];
      if (nv) counts.set(nv, (counts.get(nv) || 0) + 1);
    });

    return {
      ...spec,
      activeValue: variantFilters[spec.key] || '',
      activeNorm: filterNormByDim[spec.key] || '',
      options: values.map(val => {
        const nv = normalizeLocationSearchText(val);
        return { value: val, norm: nv, count: counts.get(nv) || 0 };
      })
    };
  }).filter(Boolean);

  let filteredItems = applyVariantFilters(statusAndSearchItems, null);
  const hasActiveVariantFilters = Boolean(fColor || fTalla || fVar1 || fVar2);

  if (sortBy === 'STOCK_DESC') {
    filteredItems = [...filteredItems].sort((a, b) => (b.effectiveStock - a.effectiveStock) || String(a.name || '').localeCompare(String(b.name || '')));
  } else if (sortBy === 'STOCK_ASC') {
    filteredItems = [...filteredItems].sort((a, b) => (a.effectiveStock - b.effectiveStock) || String(a.name || '').localeCompare(String(b.name || '')));
  }

  return {
    allItems,
    filteredItems,
    totalCatalogCount,
    withLocationCount,
    withoutLocationCount,
    withStockCount,
    withStockWithoutLocationCount,
    availableVariantDims,
    hasActiveVariantFilters
  };
}

/**
 * Renderiza la celda de nivel de stock actual de un producto
 */
function renderStockCellHtml(item, activeBodega, compact = false) {
  const si = item.stockInfo || {};
  const bPhys = si.bodegaPhysical || 0;
  const bAvail = si.bodegaAvailable || 0;
  const bComm = si.bodegaCommitted || 0;
  const bRes = si.bodegaReserved || 0;
  const others = si.otherBodegasWithStock || [];
  const bodegaLabel = activeBodega === 'ALL' ? 'todas las bodegas' : activeBodega;

  const badgeHtml = bPhys > 0
    ? `<span class="badge" style="background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.3); font-weight: 700; padding: ${compact ? '0.14rem 0.45rem' : '0.18rem 0.52rem'}; border-radius: 6px; font-size: ${compact ? '0.74rem' : '0.78rem'}; display: inline-flex; align-items: center; gap: 0.26rem; white-space: nowrap;" title="Stock físico actual en ${escapeHtml(bodegaLabel)}: ${bPhys} unid. (Disponible: ${bAvail})">
        <i class="ri-stack-line"></i> ${bPhys} unid.
      </span>`
    : `<span class="badge" style="background: rgba(156, 163, 175, 0.1); color: var(--color-text-muted); border: 1px solid var(--color-border); font-weight: 600; padding: ${compact ? '0.12rem 0.4rem' : '0.16rem 0.48rem'}; border-radius: 6px; font-size: ${compact ? '0.71rem' : '0.75rem'}; display: inline-flex; align-items: center; gap: 0.22rem; white-space: nowrap;" title="Sin stock físico en ${escapeHtml(bodegaLabel)}">
        0 unid.
      </span>`;

  const detailHtml = (!compact && (bComm > 0 || bRes > 0))
    ? `<div style="font-size: 0.67rem; color: var(--color-text-muted); white-space: nowrap;" title="Disponible: ${bAvail} | Comprometido: ${bComm} | En mesa: ${bRes}">
        Disp: <strong style="color: var(--color-text-main);">${bAvail}</strong>${bComm > 0 ? ` · Comp: <strong style="color: #d97706;">${bComm}</strong>` : ''}${bRes > 0 ? ` · Mesa: <strong style="color: #f59e0b;">${bRes}</strong>` : ''}
      </div>`
    : '';

  const otherHtml = others.length > 0
    ? `<div style="font-size: 0.67rem; color: #6366f1; white-space: nowrap;" title="Stock físico en otras bodegas: ${escapeHtml(others.map(o => `${o.name}: ${o.qty}`).join(', '))}">
        <i class="ri-building-2-line"></i> ${others.map(o => `${escapeHtml(o.name)}: <strong>${o.qty}</strong>`).join(', ')}
      </div>`
    : '';

  return `
    <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.14rem;">
      ${badgeHtml}
      ${detailHtml}
      ${otherHtml}
    </div>
  `;
}

/**
 * Genera el HTML del tbody de la tabla principal de ubicaciones
 */
function renderLocationsTableRowsHtml(filteredItems) {
  const { activeCommerce, activeBodega, searchFilter, statusFilter, quickEditMode } = window.locationsState;
  const showBodegaCol = activeBodega === 'ALL';
  const emptyColspan = quickEditMode ? (showBodegaCol ? 8 : 7) : (showBodegaCol ? 6 : 5);

  if (filteredItems.length === 0) {
    const hasVariantFilter = Object.values(window.locationsState.variantFilters || {}).some(Boolean);
    return `
      <tr>
        <td colspan="${emptyColspan}" style="padding: 2.5rem 1.25rem; text-align: center; color: var(--color-text-muted);">
          <div style="font-size: 2.2rem; color: var(--color-gray); margin-bottom: 0.5rem;"><i class="ri-inbox-line"></i></div>
          <div style="font-weight: 700; font-size: 0.98rem; color: var(--color-text-main);">No se encontraron productos coincidentes</div>
          <div style="font-size: 0.82rem; margin-top: 0.3rem; max-width: 450px; margin-left: auto; margin-right: auto;">
            ${searchFilter || statusFilter !== 'ALL' || hasVariantFilter
              ? 'Intenta modificar tus filtros de búsqueda, variantes o cambiar de pestaña.'
              : `El comercio <strong>${escapeHtml(activeCommerce)}</strong> no tiene productos cargados en catálogo aún.`}
          </div>
          <div style="margin-top: 1rem; display: flex; gap: 0.55rem; justify-content: center;">
            <button onclick="window.openBulkLocationsUploadModal()" class="btn btn-primary" style="height: 32px; font-size: 0.8rem; background: #6366f1; border-color: #6366f1;">
              <i class="ri-file-upload-line"></i> Cargar Planilla
            </button>
            <button onclick="window.openSingleLocationModal(null, '', '${escapeHtml(activeBodega)}', '${escapeHtml(activeCommerce)}')" class="btn btn-outline" style="height: 32px; font-size: 0.8rem;">
              <i class="ri-add-line"></i> Asignar Manual
            </button>
          </div>
        </td>
      </tr>
    `;
  }

  return filteredItems.map(item => {
    const hasLoc = item.hasBodegaLocation;
    const bLocs = item.bodegaLocations;
    const oLocs = item.otherLocations;

    if (quickEditMode) {
      const primaryLoc = bLocs[0] || null;
      const extraLocCount = bLocs.length > 1 ? bLocs.length - 1 : 0;
      const draftKey = getQuickEditDraftKey(item.sku, primaryLoc?.id || null);
      const draft = (window.locationsState.quickEditDrafts || {})[draftKey] || null;

      const oldZona = (primaryLoc?.zona || '').trim();
      const oldEspacio = (primaryLoc?.espacio || '').trim();
      const oldPosicion = (primaryLoc?.posicion || '').trim();

      const curZona = draft ? draft.newZona : oldZona;
      const curEspacio = draft ? draft.newEspacio : oldEspacio;
      const curPosicion = draft ? draft.newPosicion : oldPosicion;

      const isZonaChanged = curZona !== oldZona;
      const isEspacioChanged = curEspacio !== oldEspacio;
      const isPosicionChanged = curPosicion !== oldPosicion;
      const isRowChanged = isZonaChanged || isEspacioChanged || isPosicionChanged;

      const rowBg = isRowChanged
        ? 'background: rgba(99, 102, 241, 0.06);'
        : (!primaryLoc ? 'background: rgba(245, 158, 11, 0.025);' : '');

      return `
        <tr data-quick-row="true" data-sku="${escapeHtml(item.sku)}" data-draft-key="${escapeHtml(draftKey)}" data-extra-loc-count="${extraLocCount}" style="border-bottom: 1px solid var(--color-border); ${rowBg}">
          <!-- SKU -->
          <td style="padding: 0.42rem 0.65rem; vertical-align: middle;">
            <div style="font-weight: 700; color: var(--color-text-main); font-family: monospace; font-size: 0.84rem; white-space: nowrap;">
              ${escapeHtml(item.sku)}
            </div>
            ${!item.isCatalog ? `
              <span class="badge" style="font-size: 0.63rem; background: rgba(107, 114, 128, 0.12); color: var(--color-text-muted); padding: 0.06rem 0.28rem; border-radius: 4px; display: inline-block; margin-top: 0.12rem;">
                No catalogado
              </span>
            ` : ''}
          </td>

          <!-- Producto -->
          <td style="padding: 0.42rem 0.65rem; vertical-align: middle;">
            <div style="display: flex; align-items: center; gap: 0.5rem;">
              ${item.image_url ? `
                <img src="${escapeHtml(item.image_url)}" alt="" style="width: 30px; height: 30px; object-fit: cover; border-radius: 4px; border: 1px solid var(--color-border); background: var(--color-bg); flex-shrink: 0;" onerror="this.onerror=null; this.src='img/no-image.png';">
              ` : `
                <div style="width: 30px; height: 30px; border-radius: 4px; border: 1px solid var(--color-border); background: var(--color-bg); display: flex; align-items: center; justify-content: center; color: var(--color-text-muted); font-size: 0.95rem; flex-shrink: 0;"><i class="ri-image-line"></i></div>
              `}
              <div style="overflow: hidden;">
                <div style="font-weight: 600; color: var(--color-text-main); font-size: 0.8rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px;" title="${escapeHtml(item.name || item.sku)}">
                  ${escapeHtml(item.name)}
                </div>
                ${item.barcode_wms ? `<div style="font-size: 0.68rem; color: var(--color-text-muted); font-family: monospace;">WMS: ${escapeHtml(item.barcode_wms)}</div>` : ''}
              </div>
            </div>
          </td>

          ${showBodegaCol ? `
          <!-- Bodega -->
          <td style="padding: 0.42rem 0.65rem; vertical-align: middle;">
            <span class="badge" style="background: rgba(37, 99, 235, 0.08); color: #2563eb; border: 1px solid rgba(37, 99, 235, 0.25); font-weight: 600; padding: 0.16rem 0.42rem; border-radius: 4px; font-size: 0.72rem; white-space: nowrap;">
              🏢 ${escapeHtml(activeBodega)}
            </span>
          </td>
          ` : ''}

          <!-- Stock Actual -->
          <td style="padding: 0.42rem 0.55rem; vertical-align: middle; text-align: center;">
            ${renderStockCellHtml(item, activeBodega, true)}
          </td>

          <!-- 2. Zona -->
          <td style="padding: 0.42rem 0.6rem; vertical-align: middle;">
            <input type="text" class="quick-loc-zona" 
              data-sku="${escapeHtml(item.sku)}" 
              data-loc-id="${primaryLoc?.id || ''}" 
              data-old="${escapeHtml(oldZona)}" 
              value="${escapeHtml(curZona)}" 
              placeholder="Ej: Salón" 
              list="quick-zonas-datalist" 
              style="width: 100%; height: 30px; padding: 0 8px; font-size: 0.8rem; border-radius: 4px; border: 1px solid ${isZonaChanged ? '#6366f1' : 'var(--color-border)'}; background: ${isZonaChanged ? 'rgba(99, 102, 241, 0.12)' : 'var(--color-surface)'}; color: var(--color-text-main); transition: border-color 0.2s, background 0.2s;">
          </td>

          <!-- 3. Espacio -->
          <td style="padding: 0.42rem 0.6rem; vertical-align: middle;">
            <input type="text" class="quick-loc-espacio" 
              data-sku="${escapeHtml(item.sku)}" 
              data-loc-id="${primaryLoc?.id || ''}" 
              data-old="${escapeHtml(oldEspacio)}" 
              value="${escapeHtml(curEspacio)}" 
              placeholder="Ej: Estante 1" 
              list="quick-espacios-datalist" 
              style="width: 100%; height: 30px; padding: 0 8px; font-size: 0.8rem; border-radius: 4px; border: 1px solid ${isEspacioChanged ? '#6366f1' : 'var(--color-border)'}; background: ${isEspacioChanged ? 'rgba(99, 102, 241, 0.12)' : 'var(--color-surface)'}; color: var(--color-text-main); transition: border-color 0.2s, background 0.2s;">
          </td>

          <!-- 4. Posición -->
          <td style="padding: 0.42rem 0.6rem; vertical-align: middle;">
            <input type="text" class="quick-loc-posicion" 
              data-sku="${escapeHtml(item.sku)}" 
              data-loc-id="${primaryLoc?.id || ''}" 
              data-old="${escapeHtml(oldPosicion)}" 
              value="${escapeHtml(curPosicion)}" 
              placeholder="Ej: Nivel 2" 
              list="quick-posiciones-datalist" 
              style="width: 100%; height: 30px; padding: 0 8px; font-size: 0.8rem; border-radius: 4px; border: 1px solid ${isPosicionChanged ? '#6366f1' : 'var(--color-border)'}; background: ${isPosicionChanged ? 'rgba(99, 102, 241, 0.12)' : 'var(--color-surface)'}; color: var(--color-text-main); transition: border-color 0.2s, background 0.2s;">
          </td>

          <!-- Estado -->
          <td style="padding: 0.42rem 0.6rem; vertical-align: middle; text-align: center;" class="quick-loc-status-col">
            ${renderQuickRowStatusHtml(isRowChanged, Boolean(primaryLoc?.id), extraLocCount, activeBodega, draftKey)}
          </td>
        </tr>
      `;
    }

    return `
      <tr style="border-bottom: 1px solid var(--color-border); ${!hasLoc ? 'background: rgba(245, 158, 11, 0.02);' : ''}">
        
        <!-- SKU & Identificadores -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle;">
          <div style="font-weight: 700; color: var(--color-text-main); font-family: monospace; font-size: 0.85rem; white-space: nowrap;">
            ${escapeHtml(item.sku)}
          </div>
          ${!item.isCatalog ? `
            <span class="badge" style="font-size: 0.64rem; background: rgba(107, 114, 128, 0.12); color: var(--color-text-muted); padding: 0.06rem 0.3rem; border-radius: 4px; display: inline-block; margin-top: 0.15rem;">
              No catalogado
            </span>
          ` : ''}
        </td>

        <!-- Producto (Imagen + Nombre + Código de Barras + Variantes) -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle;">
          <div style="display: flex; align-items: center; gap: 0.6rem;">
            ${item.image_url ? `
              <img src="${escapeHtml(item.image_url)}" alt="" style="width: 32px; height: 32px; object-fit: cover; border-radius: 5px; border: 1px solid var(--color-border); background: var(--color-bg); flex-shrink: 0;" onerror="this.onerror=null; this.src='img/no-image.png';">
            ` : `
              <div style="width: 32px; height: 32px; border-radius: 5px; border: 1px solid var(--color-border); background: var(--color-bg); display: flex; align-items: center; justify-content: center; color: var(--color-text-muted); font-size: 1rem; flex-shrink: 0;"><i class="ri-image-line"></i></div>
            `}
            <div style="min-width: 0;">
              <div style="font-weight: 600; color: var(--color-text-main); font-size: 0.83rem; max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.25;" title="${escapeHtml(item.name || item.sku)}">
                ${escapeHtml(item.name)}
              </div>
              <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; margin-top: 0.1rem;">
                ${item.barcode_wms ? `<span style="font-size: 0.7rem; color: var(--color-text-muted); font-family: monospace;"><i class="ri-barcode-line"></i> ${escapeHtml(item.barcode_wms)}</span>` : (item.barcode ? `<span style="font-size: 0.7rem; color: var(--color-text-muted); font-family: monospace;"><i class="ri-barcode-line"></i> ${escapeHtml(item.barcode)}</span>` : '')}
                ${renderLocationVariantBadgesHtml(item, window.locationsState.variantConfig)}
              </div>
            </div>
          </div>
        </td>

        ${showBodegaCol ? `
        <!-- Bodega (solo en vista consolidada "Todas las Bodegas") -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle;">
          <span class="badge" style="background: rgba(37, 99, 235, 0.08); color: #2563eb; border: 1px solid rgba(37, 99, 235, 0.25); font-weight: 600; padding: 0.18rem 0.5rem; border-radius: 5px; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 0.25rem; white-space: nowrap;">
            <i class="ri-building-line"></i> ${escapeHtml(bLocs.length > 0 ? Array.from(new Set(bLocs.map(l => l.bodega_nombre).filter(Boolean))).join(', ') : 'Todas')}
          </span>
        </td>
        ` : ''}

        <!-- Nivel de Stock Actual -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle; text-align: center;">
          ${renderStockCellHtml(item, activeBodega, false)}
        </td>

        <!-- Ubicación Física en esta Bodega -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle;">
          ${hasLoc ? `
            <div style="display: flex; flex-direction: column; gap: 0.32rem;">
              ${[...bLocs].sort((a, b) => {
                const r = { abierta: 0, cerrada: 1, inactiva: 2 };
                return (r[normalizeLocationBoxStatus(a)] ?? 0) - (r[normalizeLocationBoxStatus(b)] ?? 0);
              }).map(loc => {
                const boxSt = normalizeLocationBoxStatus(loc);
                const stMeta = getLocationBoxStatusMeta(boxSt);
                const isInactiveBox = boxSt === 'inactiva';
                const traceParts = [];
                if (loc.status_updated_by) traceParts.push(`Por ${loc.status_updated_by}`);
                if (loc.status_updated_at) {
                  try {
                    traceParts.push(new Date(loc.status_updated_at).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }));
                  } catch (_) {}
                }
                const stTitle = `Estado de caja en Picker/WMS: ${stMeta.label}${traceParts.length ? ` (${traceParts.join(' · ')})` : ''}. Cambia aquí y se sincroniza con Picker.`;
                return `
                  <div style="display: inline-flex; align-items: center; gap: 0.28rem; flex-wrap: wrap; ${isInactiveBox ? 'opacity: 0.68;' : ''}">
                    <!-- Zona -->
                    <span class="badge" style="background: rgba(147, 51, 234, 0.09); color: #7e22ce; border: 1px solid rgba(147, 51, 234, 0.22); font-weight: 600; font-size: 0.75rem; padding: 0.14rem 0.45rem; border-radius: 4px; ${isInactiveBox ? 'text-decoration: line-through;' : ''}" title="Zona">
                      <i class="ri-treasure-map-line" style="font-size: 0.72rem;"></i> ${escapeHtml(loc.zona)}
                    </span>
                    <i class="ri-arrow-right-s-line" style="color: var(--color-text-muted); font-size: 0.75rem;"></i>
                    <!-- Espacio -->
                    <span class="badge" style="background: rgba(14, 165, 233, 0.09); color: #0284c7; border: 1px solid rgba(14, 165, 233, 0.25); font-weight: 600; font-size: 0.75rem; padding: 0.14rem 0.45rem; border-radius: 4px; ${isInactiveBox ? 'text-decoration: line-through;' : ''}" title="Espacio / Estante">
                      <i class="ri-inbox-line" style="font-size: 0.72rem;"></i> ${escapeHtml(loc.espacio)}
                    </span>
                    ${loc.posicion ? `
                      <i class="ri-arrow-right-s-line" style="color: var(--color-text-muted); font-size: 0.75rem;"></i>
                      <!-- Posición -->
                      <span class="badge" style="background: rgba(245, 158, 11, 0.09); color: #b45309; border: 1px solid rgba(245, 158, 11, 0.25); font-weight: 600; font-size: 0.75rem; padding: 0.14rem 0.45rem; border-radius: 4px; ${isInactiveBox ? 'text-decoration: line-through;' : ''}" title="Posición específica">
                        <i class="ri-align-item-bottom-line" style="font-size: 0.72rem;"></i> ${escapeHtml(loc.posicion)}
                      </span>
                    ` : ''}
                    <!-- Estado de Caja sincronizado con Picker -->
                    <select class="wms-loc-box-status-select" data-loc-id="${loc.id}" onclick="event.stopPropagation();" onchange="window.quickSetWmsLocationBoxStatus('${loc.id}', this.value, this); event.stopPropagation();" title="${escapeHtml(stTitle)}" style="margin-left: 0.18rem; height: 22px; padding: 0 0.42rem; border-radius: 999px; font-size: 0.7rem; font-weight: 700; cursor: pointer; background: ${stMeta.bg}; color: ${stMeta.color}; border: 1px solid ${stMeta.border}; outline: none;">
                      <option value="abierta" ${boxSt === 'abierta' ? 'selected' : ''}>📦 Abierta</option>
                      <option value="cerrada" ${boxSt === 'cerrada' ? 'selected' : ''}>🔒 Cerrada</option>
                      <option value="inactiva" ${boxSt === 'inactiva' ? 'selected' : ''}>🚫 Desactivada</option>
                    </select>
                  </div>
                `;
              }).join('')}

              ${oLocs.length > 0 ? `
                <div style="font-size: 0.7rem; color: var(--color-text-muted); display: flex; align-items: center; gap: 0.25rem;">
                  <i class="ri-global-line" style="color: #6366f1;"></i> También en: <strong>${escapeHtml(Array.from(new Set(oLocs.map(l => l.bodega_nombre))).join(', '))}</strong>
                </div>
              ` : ''}
            </div>
          ` : `
            <div>
              <span class="badge" style="background: rgba(245, 158, 11, 0.09); color: #d97706; border: 1px solid rgba(245, 158, 11, 0.26); font-weight: 600; padding: 0.16rem 0.5rem; border-radius: 5px; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 0.28rem;">
                <i class="ri-alert-line"></i> Sin ubicación${activeBodega === 'ALL' ? '' : ` en ${escapeHtml(activeBodega)}`}
              </span>
              ${oLocs.length > 0 ? `
                <div style="font-size: 0.7rem; color: var(--color-text-muted); margin-top: 0.18rem; display: flex; align-items: center; gap: 0.25rem;">
                  <i class="ri-information-line" style="color: #6366f1;"></i> Ubicado en: <strong>${escapeHtml(Array.from(new Set(oLocs.map(l => l.bodega_nombre))).join(', '))}</strong>
                </div>
              ` : ''}
            </div>
          `}
        </td>

        <!-- Acciones -->
        <td style="padding: 0.46rem 0.75rem; vertical-align: middle; text-align: right; white-space: nowrap;">
          ${!hasLoc ? `
            <button type="button" class="btn btn-primary btn-assign-loc" data-sku="${escapeHtml(item.sku)}" data-bodega="${escapeHtml(activeBodega)}" data-commerce="${escapeHtml(item.comercio)}" onclick="window.openSingleLocationModal(null, this.dataset.sku, this.dataset.bodega, this.dataset.commerce); event.stopPropagation();" style="height: 28px; padding: 0 0.68rem; font-size: 0.76rem; font-weight: 600; background: #6366f1; border-color: #6366f1; display: inline-flex; align-items: center; gap: 0.28rem; box-shadow: 0 1px 2px rgba(99, 102, 241, 0.22); cursor: pointer;" title="Asignar ubicación física a este producto en ${escapeHtml(activeBodega)}">
              <i class="ri-add-line"></i> Asignar
            </button>
          ` : `
            <div style="display: inline-flex; gap: 0.28rem; align-items: center; flex-wrap: wrap; justify-content: flex-end;">
              ${bLocs.map(loc => {
                return `
                  <button type="button" class="btn btn-outline btn-edit-loc" data-loc-id="${loc.id}" onclick="window.openLocationByIdForEdit('${loc.id}'); event.stopPropagation();" style="height: 27px; padding: 0 0.45rem; font-size: 0.73rem; border-color: var(--color-border); color: var(--color-text-main); cursor: pointer;" title="Editar esta ubicación">
                    <i class="ri-pencil-line"></i>
                  </button>
                  <button type="button" class="btn btn-outline btn-delete-loc" data-loc-id="${loc.id}" onclick="window.confirmDeleteLocation('${loc.id}'); event.stopPropagation();" style="height: 27px; padding: 0 0.45rem; font-size: 0.73rem; color: #9ca3af; border-color: var(--color-border); cursor: pointer;" title="Eliminar ubicación">
                    <i class="ri-delete-bin-line"></i>
                  </button>
                `;
              }).join('')}
              <button type="button" class="btn btn-outline btn-assign-loc" data-sku="${escapeHtml(item.sku)}" data-bodega="${escapeHtml(activeBodega)}" data-commerce="${escapeHtml(item.comercio)}" onclick="window.openSingleLocationModal(null, this.dataset.sku, this.dataset.bodega, this.dataset.commerce); event.stopPropagation();" style="height: 27px; padding: 0 0.48rem; font-size: 0.72rem; color: #6366f1; border-color: rgba(99, 102, 241, 0.3); background: rgba(99, 102, 241, 0.06); cursor: pointer;" title="Agregar otra ubicación física para este producto (multi-ubicación en ${escapeHtml(activeBodega)})">
                <i class="ri-add-line"></i> Otra
              </button>
            </div>
          `}
        </td>

      </tr>
    `;
  }).join('');
}

/**
 * Renderiza la barra de filtros por variantes del catálogo (solo si el comercio tiene variantes definidas)
 */
function renderLocationsVariantFiltersBarHtml(availableVariantDims, hasActiveVariantFilters) {
  if (!Array.isArray(availableVariantDims) || availableVariantDims.length === 0) return '';

  const selectsHtml = availableVariantDims.map(dim => {
    const isActive = Boolean(dim.activeValue);
    const optsHtml = dim.options.map(opt => {
      const selected = Boolean(dim.activeNorm && opt.norm === dim.activeNorm);
      return `<option value="${escapeHtml(opt.value)}" ${selected ? 'selected' : ''}>${escapeHtml(opt.value)} (${opt.count})</option>`;
    }).join('');

    return `
      <div style="display: inline-flex; align-items: center; gap: 0.35rem; background: ${isActive ? 'rgba(99, 102, 241, 0.1)' : 'var(--color-bg)'}; border: 1px solid ${isActive ? '#6366f1' : 'var(--color-border)'}; border-radius: 7px; padding: 0 0.5rem; height: 29px;">
        <label for="loc-variant-select-${escapeHtml(dim.key)}" style="font-size: 0.74rem; font-weight: 700; color: ${isActive ? '#6366f1' : 'var(--color-text-muted)'}; white-space: nowrap; cursor: pointer;">
          ${escapeHtml(dim.label)}:
        </label>
        <select id="loc-variant-select-${escapeHtml(dim.key)}" class="loc-variant-filter-select" data-variant-key="${escapeHtml(dim.key)}" style="border: none; background: transparent; color: var(--color-text-main); font-size: 0.77rem; font-weight: ${isActive ? '700' : '600'}; outline: none; cursor: pointer; padding-right: 0.2rem; max-width: 165px;">
          <option value="">${escapeHtml(dim.allText)} (${dim.options.length})</option>
          ${optsHtml}
        </select>
      </div>
    `;
  }).join('');

  const activeChipsHtml = availableVariantDims
    .filter(d => d.activeValue)
    .map(d => `
      <button type="button" class="loc-variant-chip-remove" data-variant-key="${escapeHtml(d.key)}" title="Quitar filtro de ${escapeHtml(d.label)}" style="display: inline-flex; align-items: center; gap: 0.25rem; height: 24px; padding: 0 0.5rem; border-radius: 9999px; border: 1px solid rgba(99, 102, 241, 0.35); background: rgba(99, 102, 241, 0.12); color: #6366f1; font-size: 0.72rem; font-weight: 700; cursor: pointer;">
        <span>${escapeHtml(d.label)}: ${escapeHtml(d.activeValue)}</span>
        <i class="ri-close-line" style="font-size: 0.82rem;"></i>
      </button>
    `).join('');

  return `
    <div style="width: 100%; border-top: 1px solid var(--color-border); padding-top: 0.5rem; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem;">
      <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem;">
        <span style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: inline-flex; align-items: center; gap: 0.25rem; margin-right: 0.1rem;">
          <i class="ri-equalizer-line" style="color: #6366f1; font-size: 0.9rem;"></i> Variantes:
        </span>
        ${selectsHtml}
      </div>
      ${hasActiveVariantFilters ? `
        <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem;">
          ${activeChipsHtml}
          <button type="button" id="btn-loc-clear-variants" class="btn btn-outline" style="height: 25px; padding: 0 0.5rem; font-size: 0.72rem; font-weight: 600; color: var(--color-text-muted); border-color: var(--color-border); display: inline-flex; align-items: center; gap: 0.22rem; cursor: pointer;">
            <i class="ri-filter-off-line"></i> Limpiar
          </button>
        </div>
      ` : ''}
    </div>
  `;
}

function bindLocationsVariantFilterListeners(container) {
  const bar = container?.querySelector('#loc-variant-filters-wrapper');
  if (!bar) return;

  bar.querySelectorAll('.loc-variant-filter-select').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const key = sel.getAttribute('data-variant-key');
      if (!window.locationsState.variantFilters) {
        window.locationsState.variantFilters = { color: '', talla: '', var1: '', var2: '' };
      }
      window.locationsState.variantFilters[key] = e.target.value || '';
      refreshLocationsTableOnly(container);
    });
  });

  bar.querySelectorAll('.loc-variant-chip-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-variant-key');
      if (window.locationsState.variantFilters && key) {
        window.locationsState.variantFilters[key] = '';
      }
      refreshLocationsTableOnly(container);
    });
  });

  const clearBtn = bar.querySelector('#btn-loc-clear-variants');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      window.locationsState.variantFilters = { color: '', talla: '', var1: '', var2: '' };
      refreshLocationsTableOnly(container);
    });
  }
}

/**
 * Actualiza únicamente las filas de la tabla, contadores y barra de variantes al escribir o filtrar,
 * sin recrear el campo de búsqueda para no perder nunca el foco ni la posición del cursor.
 */
function refreshLocationsTableOnly(container) {
  if (!container) container = document.getElementById('admin-inv-tab-content');
  if (!container) return;

  if (window.locationsState.quickEditMode) {
    const existingRows = container.querySelectorAll('tr[data-quick-row="true"]');
    existingRows.forEach(row => syncRowToQuickEditDraft(row));
  }

  const { filteredItems, totalCatalogCount, availableVariantDims, hasActiveVariantFilters } = buildLocationsItemsAndMetrics();
  const { activeCommerce, searchFilter } = window.locationsState;

  const tbody = container.querySelector('#locations-table-tbody');
  if (tbody) {
    tbody.innerHTML = renderLocationsTableRowsHtml(filteredItems);
  }

  const variantWrapper = container.querySelector('#loc-variant-filters-wrapper');
  if (variantWrapper) {
    variantWrapper.style.display = availableVariantDims.length > 0 ? 'block' : 'none';
    variantWrapper.innerHTML = renderLocationsVariantFiltersBarHtml(availableVariantDims, hasActiveVariantFilters);
    bindLocationsVariantFilterListeners(container);
  }

  const footerSummary = container.querySelector('#locations-footer-summary');
  if (footerSummary) {
    footerSummary.innerHTML = `Mostrando <strong>${filteredItems.length}</strong> de ${totalCatalogCount} productos de <strong>${escapeHtml(activeCommerce)}</strong>`;
  }

  const clearBtn = container.querySelector('#loc-clear-search-btn');
  if (clearBtn) {
    clearBtn.style.display = searchFilter ? 'flex' : 'none';
  }

  if (window.locationsState.quickEditMode) {
    updateQuickEditCounterBadge();
  }
}

function renderLocationsWorkspace(container) {
  if (!container) container = document.getElementById('admin-inv-tab-content');
  if (!container) return;

  if (window.locationsState.quickEditMode) {
    const existingRows = container.querySelectorAll('tr[data-quick-row="true"]');
    existingRows.forEach(row => syncRowToQuickEditDraft(row));
  }

  // Preservar foco y posición del cursor si el buscador estaba activo antes del re-render
  const activeEl = document.activeElement;
  const wasSearchFocused = Boolean(activeEl && activeEl.id === 'loc-filter-search');
  const searchSelStart = wasSearchFocused ? activeEl.selectionStart : null;
  const searchSelEnd = wasSearchFocused ? activeEl.selectionEnd : null;

  const { warehouses, locations, comerciosList, activeCommerce, activeBodega, searchFilter, statusFilter, sortBy, quickEditMode, positionsConfig } = window.locationsState;

  const {
    filteredItems,
    totalCatalogCount,
    withLocationCount,
    withoutLocationCount,
    withStockCount,
    withStockWithoutLocationCount,
    availableVariantDims,
    hasActiveVariantFilters
  } = buildLocationsItemsAndMetrics();

  // Estado de posiciones pre-creadas del comercio activo (para indicador en toolbar y autocompletado Quick Edit)
  const activePosCfg = (positionsConfig && normalizeCommerceName(window.locationsState.positionsConfigCommerce) === normalizeCommerceName(activeCommerce))
    ? positionsConfig
    : getDefaultLocationsPositionsConfig(activeCommerce);
  const activePosStatus = activePosCfg?.enabled
    ? computePrecreatedPositionsStatus(locations, activePosCfg, { bodega: activeBodega })
    : null;

  // Extraer listas únicas de zonas, espacios y posiciones existentes en el sistema para autocompletado en Quick Edit
  const existingZonas = [...new Set(locations.map(l => (l.zona || '').trim()).filter(Boolean))];
  const existingEspacios = [...new Set(locations.map(l => (l.espacio || '').trim()).filter(Boolean))];
  const existingPosiciones = [...new Set(locations.map(l => (l.posicion || '').trim()).filter(Boolean))];

  const defaultZonas = ['Salón', 'Subterráneo', 'Altillo', 'Bodega Alta', 'Zona Recepción', 'Zona Despacho'];
  const defaultEspacios = ['Estante 1', 'Estante 2', 'Estante 3', 'Estante 4', 'Mesón 1', 'Mesón 2', 'Rack A', 'Rack B', 'Rack C', 'Mueble Principal'];
  const defaultPosiciones = ['Nivel 1', 'Nivel 2', 'Nivel 3', 'Nivel 4', 'Bandeja 1', 'Bandeja 2', 'Suelo', 'Casilla 1', 'Casilla 2'];

  const allZonas = [...new Set([...existingZonas, ...defaultZonas])];
  const allEspacios = [...new Set([...existingEspacios, ...defaultEspacios])];
  const allPosiciones = (activePosCfg?.enabled && activePosStatus)
    ? (activePosCfg.exclusive ? activePosStatus.availableSlots : activePosStatus.slots).slice(0, 300).map(s => s.label)
    : [...new Set([...existingPosiciones, ...defaultPosiciones])];

  const sortIconHtml = sortBy === 'STOCK_DESC'
    ? '<i class="ri-arrow-down-line" style="color: #6366f1; font-size: 0.85rem;"></i>'
    : (sortBy === 'STOCK_ASC'
        ? '<i class="ri-arrow-up-line" style="color: #6366f1; font-size: 0.85rem;"></i>'
        : '<i class="ri-arrow-up-down-line" style="opacity: 0.55; font-size: 0.8rem;"></i>');

  const showBodegaCol = activeBodega === 'ALL';
  const bodegaTooltip = activeBodega === 'ALL' ? 'todas las bodegas' : activeBodega;

  container.innerHTML = `
    <div class="locations-module-container" style="display: flex; flex-direction: column; gap: 0.65rem;">
      
      <!-- PANEL DE CONTROL UNIFICADO (CONTEXTO + ACCIONES + FILTROS/MÉTRICAS + BÚSQUEDA + VARIANTES) -->
      <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); padding: 0.65rem 0.9rem; display: flex; flex-direction: column; gap: 0.55rem; box-shadow: var(--shadow-sm);">
        
        <!-- FILA 1: TÍTULO + SELECTORES INLINE DE COMERCIO Y BODEGA + ACCIONES -->
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.55rem 0.75rem;">
          
          <!-- IZQUIERDA: TÍTULO COMPACTO + SELECTORES COMERCIO Y BODEGA -->
          <div style="display: flex; align-items: center; flex-wrap: wrap; gap: 0.55rem; flex: 1 1 520px; min-width: 0;">
            <div style="display: inline-flex; align-items: center; gap: 0.4rem; margin-right: 0.15rem; white-space: nowrap;" title="Asigna y gestiona la posición física de cada producto (Bodega ➔ Zona ➔ Espacio ➔ Posición). La información se sincroniza en tiempo real con el Picker.">
              <i class="ri-map-pin-2-fill" style="color: #6366f1; font-size: 1.05rem;"></i>
              <h3 style="margin: 0; font-size: 0.96rem; font-weight: 700; color: var(--color-text-main);">Ubicaciones</h3>
              <span class="badge" style="background: rgba(99, 102, 241, 0.1); color: #6366f1; border: 1px solid rgba(99, 102, 241, 0.22); font-size: 0.68rem; font-weight: 700; padding: 0.1rem 0.42rem; border-radius: 9999px;">
                WMS ➔ Picker
              </span>
            </div>

            <!-- SELECTOR 1: COMERCIO (CLIENTE) -->
            <div style="display: flex; align-items: center; gap: 0.35rem; flex: 0 1 245px; min-width: 190px;" title="Comercio (Cliente)">
              <i class="ri-store-2-line" style="color: #6366f1; font-size: 0.95rem; flex-shrink: 0;"></i>
              <div id="loc-commerce-dropdown-container" style="width: 100%; min-width: 0;"></div>
            </div>

            <!-- SELECTOR 2: BODEGA DONDE TRABAJAR -->
            <div style="display: flex; align-items: center; gap: 0.35rem; flex: 0 1 225px; min-width: 175px;" title="Bodega de trabajo activa">
              <i class="ri-building-line" style="color: #2563eb; font-size: 0.95rem; flex-shrink: 0;"></i>
              <select id="loc-select-bodega" style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.82rem; font-weight: 600; cursor: pointer;">
                ${warehouses.map(w => `
                  <option value="${escapeHtml(w.name)}" ${normalizeBodegaName(w.name) === normalizeBodegaName(activeBodega) ? 'selected' : ''}>
                    ${escapeHtml(w.name)} ${w.comuna ? `(${escapeHtml(w.comuna)})` : ''}
                  </option>
                `).join('')}
                <option value="ALL" ${activeBodega === 'ALL' ? 'selected' : ''}>Todas las Bodegas</option>
              </select>
            </div>
          </div>

          <!-- DERECHA: BOTONES DE ACCIÓN PRINCIPALES -->
          <div style="display: flex; gap: 0.38rem; align-items: center; flex-wrap: wrap;">
            ${!quickEditMode ? `
              <button id="btn-loc-config-positions" class="btn btn-outline" style="height: 32px; padding: 0 0.62rem; font-size: 0.78rem; font-weight: 600; display: inline-flex; align-items: center; gap: 0.3rem; ${activePosCfg?.enabled ? 'border-color: rgba(16, 185, 129, 0.45); color: #059669; background: rgba(16, 185, 129, 0.08);' : 'border-color: var(--color-border); color: var(--color-text-main);'}" title="${activePosCfg?.enabled && activePosStatus ? `Posiciones pre-creadas activas (${activePosStatus.availableCount} vacías / ${activePosStatus.totalCount}) · Clic para configurar` : `Configurar posiciones pre-creadas para ${escapeHtml(activeCommerce)} (ej: Cajas 1 a 300)`}">
                <i class="ri-settings-3-line"></i> Posiciones${activePosCfg?.enabled && activePosStatus && activePosCfg.exclusive && activePosCfg.scope === 'bodega' ? ` <span style="font-size: 0.69rem; font-weight: 800; background: rgba(16, 185, 129, 0.16); padding: 0.02rem 0.34rem; border-radius: 9999px;">${activePosStatus.availableCount}</span>` : ''}
              </button>
              <button id="btn-loc-toggle-quick-edit" class="btn btn-outline" style="height: 32px; padding: 0 0.65rem; font-size: 0.78rem; font-weight: 600; border-color: rgba(99, 102, 241, 0.45); color: #6366f1; background: rgba(99, 102, 241, 0.08); display: inline-flex; align-items: center; gap: 0.3rem;" title="Activar modo planilla para editar ubicaciones directamente en la tabla">
                <i class="ri-edit-box-line"></i> Edición Rápida
              </button>
              <button id="btn-loc-download-template" class="btn btn-outline" style="height: 32px; padding: 0 0.65rem; font-size: 0.78rem; font-weight: 600; display: inline-flex; align-items: center; gap: 0.3rem; border-color: var(--color-border); color: var(--color-text-main);" title="Descargar plantilla Excel para rellenar">
                <i class="ri-file-excel-2-line" style="color: #10b981;"></i> Plantilla
              </button>
              <button id="btn-loc-bulk-upload" class="btn btn-primary" style="height: 32px; padding: 0 0.7rem; font-size: 0.78rem; font-weight: 600; background: #6366f1; border-color: #6366f1; display: inline-flex; align-items: center; gap: 0.32rem; box-shadow: 0 1px 3px rgba(99, 102, 241, 0.25);" title="Cargar masivamente ubicaciones vía Excel o CSV">
                <i class="ri-file-upload-line"></i> Carga Masiva
              </button>
              <button id="btn-loc-add-single" class="btn btn-outline" style="height: 32px; padding: 0 0.65rem; font-size: 0.78rem; font-weight: 600; border-color: rgba(99, 102, 241, 0.45); color: #6366f1; background: rgba(99, 102, 241, 0.06); display: inline-flex; align-items: center; gap: 0.28rem;" title="Asignar una ubicación física a un producto de forma individual">
                <i class="ri-add-line"></i> Asignar
              </button>
            ` : `
              <button id="btn-loc-save-quick-edit" class="btn btn-success" style="height: 32px; padding: 0 0.75rem; font-size: 0.79rem; font-weight: 700; background: #10b981; border-color: #10b981; color: white; display: inline-flex; align-items: center; gap: 0.35rem; box-shadow: 0 2px 5px rgba(16, 185, 129, 0.3);" title="Guardar todos los cambios realizados en la planilla">
                <i class="ri-save-line"></i> Guardar Cambios Rápidos
              </button>
              <button id="btn-loc-cancel-quick-edit" class="btn btn-outline" style="height: 32px; padding: 0 0.65rem; font-size: 0.78rem; font-weight: 600; border-color: var(--color-border); color: var(--color-text-muted); display: inline-flex; align-items: center; gap: 0.3rem;" title="Salir del modo edición sin guardar">
                <i class="ri-close-line"></i> Cancelar
              </button>
            `}
            <button id="btn-loc-refresh" class="btn btn-outline" style="height: 32px; width: 32px; padding: 0; font-size: 0.85rem; border-color: var(--color-border); color: var(--color-text-main); display: inline-flex; align-items: center; justify-content: center;" title="Actualizar ubicaciones y stock">
              <i class="ri-refresh-line" id="icon-loc-refresh"></i>
            </button>
          </div>

        </div>

        <!-- FILA 2: MÉTRICAS / FILTROS RÁPIDOS + BUSCADOR EN TIEMPO REAL -->
        <div style="border-top: 1px solid var(--color-border); padding-top: 0.55rem; display: flex; gap: 0.55rem 0.75rem; align-items: center; justify-content: space-between; flex-wrap: wrap;">
          
          <!-- PÍLDORAS DE MÉTRICAS Y FILTRADO RÁPIDO -->
          <div style="display: flex; gap: 0.35rem; flex-wrap: wrap; align-items: center;">
            <button type="button" class="loc-filter-chip loc-filter-pill is-all ${statusFilter === 'ALL' ? 'is-active' : ''}" data-status="ALL" title="Ver todos los productos del catálogo (${totalCatalogCount})">
              <span>Todos</span>
              <span class="loc-filter-pill-count">${totalCatalogCount}</span>
            </button>
            
            <button type="button" class="loc-filter-chip loc-filter-pill is-with-loc ${statusFilter === 'WITH_LOCATION' ? 'is-active' : ''}" data-status="WITH_LOCATION" title="Productos con ubicación asignada en ${escapeHtml(bodegaTooltip)}">
              <i class="ri-checkbox-circle-line"></i>
              <span>Con Ubicación</span>
              <span class="loc-filter-pill-count">${withLocationCount}</span>
            </button>

            <button type="button" class="loc-filter-chip loc-filter-pill is-stock-no-loc ${statusFilter === 'WITH_STOCK_WITHOUT_LOCATION' ? 'is-active' : ''}" data-status="WITH_STOCK_WITHOUT_LOCATION" title="Prioridad operativa: productos con stock físico disponible que aún no tienen ubicación asignada en ${escapeHtml(bodegaTooltip)}">
              <i class="ri-stack-line"></i>
              <span>Stock sin Ubic.</span>
              <span class="loc-filter-pill-count">${withStockWithoutLocationCount}</span>
            </button>

            <button type="button" class="loc-filter-chip loc-filter-pill is-with-stock ${statusFilter === 'WITH_STOCK' ? 'is-active' : ''}" data-status="WITH_STOCK" title="Todos los productos con stock físico mayor a 0">
              <i class="ri-inbox-archive-line"></i>
              <span>Con Stock</span>
              <span class="loc-filter-pill-count">${withStockCount}</span>
            </button>

            <button type="button" class="loc-filter-chip loc-filter-pill is-no-loc ${statusFilter === 'WITHOUT_LOCATION' ? 'is-active' : ''}" data-status="WITHOUT_LOCATION" title="Todos los productos sin ubicación asignada en ${escapeHtml(bodegaTooltip)}">
              <i class="ri-alert-line"></i>
              <span>Sin Ubicación</span>
              <span class="loc-filter-pill-count">${withoutLocationCount}</span>
            </button>
          </div>

          <!-- BUSCADOR EN TIEMPO REAL -->
          <div style="flex: 1 1 250px; min-width: 220px; max-width: 410px; position: relative;">
            <i class="ri-search-line" style="position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--color-text-muted); font-size: 0.9rem; pointer-events: none;"></i>
            <input type="text" id="loc-filter-search" autocomplete="off" spellcheck="false" value="${escapeHtml(searchFilter)}" placeholder="Buscar por código de barras, SKU, nombre (ej: pima, negro, L) o ubicación..." style="width: 100%; height: 30px; padding-left: 32px; padding-right: 28px; border-radius: 7px; border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.8rem;">
            <button type="button" id="loc-clear-search-btn" style="position: absolute; right: 7px; top: 50%; transform: translateY(-50%); background: none; border: none; color: var(--color-text-muted); cursor: pointer; padding: 2px; display: ${searchFilter ? 'flex' : 'none'}; align-items: center; justify-content: center;" title="Limpiar búsqueda"><i class="ri-close-line"></i></button>
          </div>

        </div>

        <!-- FILA 3: FILTROS DINÁMICOS DE VARIANTES (SOLO SI EL CATÁLOGO TIENE VARIANTES DEFINIDAS) -->
        <div id="loc-variant-filters-wrapper" style="width: 100%; display: ${availableVariantDims.length > 0 ? 'block' : 'none'};">
          ${renderLocationsVariantFiltersBarHtml(availableVariantDims, hasActiveVariantFilters)}
        </div>

      </div>

      ${quickEditMode ? `
        <!-- BANNER COMPACTO DE MODO EDICIÓN RÁPIDA -->
        <div style="background: linear-gradient(90deg, rgba(99, 102, 241, 0.1) 0%, rgba(16, 185, 129, 0.08) 100%); border: 1px solid rgba(99, 102, 241, 0.28); border-radius: var(--radius-md); padding: 0.45rem 0.85rem; display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap;">
          <div style="display: flex; align-items: center; gap: 0.5rem; color: var(--color-text-main); font-size: 0.79rem;">
            <i class="ri-edit-box-line" style="font-size: 1.05rem; color: #6366f1;"></i>
            <div>
              <strong>Edición Rápida en</strong>
              <span class="badge" style="background: rgba(37, 99, 235, 0.12); color: #2563eb; font-weight: 700; padding: 0.1rem 0.4rem; border-radius: 4px; margin: 0 0.25rem;">${escapeHtml(activeBodega)}</span>
              <span style="color: var(--color-text-muted);">Edita varios productos (incluso filtrando) y usa <strong>Guardar Cambios Rápidos</strong> o guarda fila por fila.</span>
            </div>
          </div>
          <div id="quick-edit-counter-badge" class="badge" style="background: rgba(99, 102, 241, 0.16); color: #6366f1; font-size: 0.75rem; font-weight: 700; padding: 0.2rem 0.55rem; border-radius: 9999px;">
            0 cambios pendientes
          </div>
        </div>
      ` : ''}

      <!-- TABLA DEL CATÁLOGO Y UBICACIONES EN LA BODEGA ACTIVA -->
      <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg); overflow-x: auto; box-shadow: var(--shadow-sm);">
        <table id="locations-table-main" class="data-table" style="width: 100%; border-collapse: collapse; font-size: 0.83rem;">
          <thead>
            ${!quickEditMode ? `
              <tr style="background: var(--color-bg); border-bottom: 1.5px solid var(--color-border); text-align: left; color: var(--color-text-muted); font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em;">
                <th style="padding: 0.55rem 0.75rem;">SKU</th>
                <th style="padding: 0.55rem 0.75rem;">Producto</th>
                ${showBodegaCol ? `<th style="padding: 0.55rem 0.75rem;">Bodega</th>` : ''}
                <th id="th-loc-sort-stock" style="padding: 0.55rem 0.75rem; text-align: center; cursor: pointer; user-select: none; white-space: nowrap;" title="Haz clic para ordenar por nivel de stock actual">
                  <span style="display: inline-flex; align-items: center; gap: 0.22rem; justify-content: center;">
                    Stock Actual ${sortIconHtml}
                  </span>
                </th>
                <th style="padding: 0.55rem 0.75rem;">Ubicación Física ${showBodegaCol ? '' : `(${escapeHtml(activeBodega)})`}</th>
                <th style="padding: 0.55rem 0.75rem; text-align: right;">Acciones</th>
              </tr>
            ` : `
              <tr style="background: var(--color-bg); border-bottom: 1.5px solid var(--color-border); text-align: left; color: var(--color-text-muted); font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.04em;">
                <th style="padding: 0.55rem 0.65rem; width: 125px;">SKU</th>
                <th style="padding: 0.55rem 0.65rem; min-width: 200px;">Producto</th>
                ${showBodegaCol ? `<th style="padding: 0.55rem 0.65rem; width: 105px;">Bodega</th>` : ''}
                <th id="th-loc-sort-stock" style="padding: 0.55rem 0.55rem; text-align: center; width: 95px; cursor: pointer; user-select: none; white-space: nowrap;" title="Haz clic para ordenar por nivel de stock actual">
                  <span style="display: inline-flex; align-items: center; gap: 0.18rem; justify-content: center;">
                    Stock ${sortIconHtml}
                  </span>
                </th>
                <th style="padding: 0.55rem 0.6rem; width: 165px;">Zona <span style="color:#ef4444;">*</span></th>
                <th style="padding: 0.55rem 0.6rem; width: 165px;">Espacio <span style="color:#ef4444;">*</span></th>
                <th style="padding: 0.55rem 0.6rem; width: 155px;">Posición <small style="font-weight:normal; text-transform:none;">(opc.)</small></th>
                <th style="padding: 0.55rem 0.6rem; text-align: center; width: 115px;">Estado</th>
              </tr>
            `}
          </thead>
          <tbody id="locations-table-tbody">
            ${renderLocationsTableRowsHtml(filteredItems)}
          </tbody>
        </table>

        <!-- DATALISTS PARA AUTOCOMPLETADO RÁPIDO EN QUICK EDIT -->
        <datalist id="quick-zonas-datalist">
          ${allZonas.map(z => `<option value="${escapeHtml(z)}">`).join('')}
        </datalist>
        <datalist id="quick-espacios-datalist">
          ${allEspacios.map(e => `<option value="${escapeHtml(e)}">`).join('')}
        </datalist>
        <datalist id="quick-posiciones-datalist">
          ${allPosiciones.map(p => `<option value="${escapeHtml(p)}">`).join('')}
        </datalist>
      </div>

      <!-- FOOTER INFORMATIVO -->
      <div style="font-size: 0.76rem; color: var(--color-text-muted); display: flex; justify-content: space-between; align-items: center; padding: 0.15rem 0.25rem; flex-wrap: wrap; gap: 0.5rem;">
        <div id="locations-footer-summary">Mostrando <strong>${filteredItems.length}</strong> de ${totalCatalogCount} productos de <strong>${escapeHtml(activeCommerce)}</strong></div>
        <div style="display: flex; gap: 0.9rem; align-items: center;">
          <span><i class="ri-building-line" style="color: #2563eb;"></i> Bodega: <strong>${escapeHtml(activeBodega === 'ALL' ? 'Todas las Bodegas' : activeBodega)}</strong></span>
          <span><i class="ri-check-line" style="color: #10b981;"></i> Sincronización en vivo con Picker</span>
        </div>
      </div>

    </div>
  `;

  if (quickEditMode) {
    updateQuickEditCounterBadge();
  }

  // =========================================================================
  // LISTENERS DE INTERACCIÓN REACTIVA
  // =========================================================================

  // 1. Selector de Comercio (con buscador interactivo o select robusto)
  const commerceContainer = document.getElementById('loc-commerce-dropdown-container');
  if (commerceContainer) {
    const commerceOptions = comerciosList.map(c => ({
      value: c.nombre,
      label: `${c.nombre} ${c.sigla ? `(${c.sigla})` : ''}`
    }));

    if (typeof window.initSearchableDropdown === 'function') {
      window.initSearchableDropdown(
        'loc-commerce-dropdown-container',
        commerceOptions,
        activeCommerce,
        async (newCommerce) => {
          if (!newCommerce || newCommerce === window.locationsState.activeCommerce) return;
          window.locationsState.activeCommerce = newCommerce;
          window.activeAdminInventoryCommerce = newCommerce;
          window.locationsState.quickEditMode = false;
          window.locationsState.quickEditDrafts = {};
          window.locationsState.variantFilters = { color: '', talla: '', var1: '', var2: '' };

          container.innerHTML = `
            <div style="text-align: center; padding: 3rem; color: var(--color-text-muted);">
              <i class="ri-loader-4-line ri-spin" style="font-size: 2.2rem; color: var(--color-primary); display: block; margin-bottom: 0.75rem;"></i>
              <div style="font-weight: 700; font-size: 1.05rem; color: var(--color-text-main);">Cargando catálogo y stock de ${escapeHtml(newCommerce)}...</div>
            </div>
          `;

          await Promise.all([
            loadProductsCatalog(newCommerce),
            loadProductLocations({ comercio: newCommerce }),
            loadLocationsVariantConfig(newCommerce),
            loadLocationsPositionsConfig(newCommerce, true)
          ]);

          window.locationsState.activeBodega = resolveBestActiveBodegaForCommerce();
          renderLocationsWorkspace(container);
        }
      );
      commerceContainer.style.maxWidth = '100%';
    } else {
      // Fallback a select HTML estilizado
      commerceContainer.innerHTML = `
        <select id="loc-select-commerce" style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.82rem; font-weight: 600; cursor: pointer;">
          <option value="">-- Seleccione un Comercio --</option>
          ${commerceOptions.map(o => `
            <option value="${escapeHtml(o.value)}" ${o.value === activeCommerce ? 'selected' : ''}>
              ${escapeHtml(o.label)}
            </option>
          `).join('')}
        </select>
      `;
      const sel = document.getElementById('loc-select-commerce');
      if (sel) {
        sel.addEventListener('change', async (e) => {
          const newCommerce = e.target.value;
          if (!newCommerce) return;
          window.locationsState.activeCommerce = newCommerce;
          window.activeAdminInventoryCommerce = newCommerce;
          window.locationsState.quickEditMode = false;
          window.locationsState.quickEditDrafts = {};
          window.locationsState.variantFilters = { color: '', talla: '', var1: '', var2: '' };

          container.innerHTML = `
            <div style="text-align: center; padding: 3rem; color: var(--color-text-muted);">
              <i class="ri-loader-4-line ri-spin" style="font-size: 2.2rem; color: var(--color-primary); display: block; margin-bottom: 0.75rem;"></i>
              <div style="font-weight: 700; font-size: 1.05rem; color: var(--color-text-main);">Cargando catálogo y stock de ${escapeHtml(newCommerce)}...</div>
            </div>
          `;

          await Promise.all([
            loadProductsCatalog(newCommerce),
            loadProductLocations({ comercio: newCommerce }),
            loadLocationsVariantConfig(newCommerce),
            loadLocationsPositionsConfig(newCommerce, true)
          ]);

          window.locationsState.activeBodega = resolveBestActiveBodegaForCommerce();
          renderLocationsWorkspace(container);
        });
      }
    }
  }

  // 2. Selector de Bodega de Trabajo
  const bodegaSelect = document.getElementById('loc-select-bodega');
  if (bodegaSelect) {
    bodegaSelect.addEventListener('change', (e) => {
      if (window.locationsState.quickEditMode) {
        const { changes, errors } = getQuickEditChanges();
        const pendingCount = changes.length + errors.length;
        if (pendingCount > 0 && !confirm(`Tienes ${pendingCount} cambios en planilla sin guardar. ¿Deseas descartarlos y cambiar de bodega?`)) {
          bodegaSelect.value = window.locationsState.activeBodega;
          return;
        }
        window.locationsState.quickEditMode = false;
        window.locationsState.quickEditDrafts = {};
      }
      window.locationsState.activeBodega = e.target.value;
      renderLocationsWorkspace(container);
    });
  }

  // 3. Chips y Tarjetas de Filtrado Rápido
  const filterChips = container.querySelectorAll('.loc-filter-chip');
  filterChips.forEach(chip => {
    chip.addEventListener('click', () => {
      const targetStatus = chip.getAttribute('data-status');
      window.locationsState.statusFilter = targetStatus;
      renderLocationsWorkspace(container);
    });
  });

  // 3.1 Ordenamiento por columna de Stock Actual
  const sortStockTh = document.getElementById('th-loc-sort-stock');
  if (sortStockTh) {
    sortStockTh.addEventListener('click', () => {
      const cur = window.locationsState.sortBy || 'DEFAULT';
      window.locationsState.sortBy = cur === 'DEFAULT' ? 'STOCK_DESC' : (cur === 'STOCK_DESC' ? 'STOCK_ASC' : 'DEFAULT');
      renderLocationsWorkspace(container);
    });
  }

  // 3.2 Listeners de filtros de variantes
  bindLocationsVariantFilterListeners(container);

  // 4. Buscador textual en tiempo real (actualiza únicamente el tbody sin destruir el input ni perder el foco)
  const searchInput = document.getElementById('loc-filter-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      window.locationsState.searchFilter = e.target.value;
      refreshLocationsTableOnly(container);
    });
  }

  const clearSearchBtn = document.getElementById('loc-clear-search-btn');
  if (clearSearchBtn) {
    clearSearchBtn.addEventListener('click', () => {
      window.locationsState.searchFilter = '';
      if (searchInput) {
        searchInput.value = '';
        searchInput.focus();
      }
      refreshLocationsTableOnly(container);
    });
  }

  if (wasSearchFocused && searchInput) {
    searchInput.focus();
    if (typeof searchSelStart === 'number' && typeof searchSelEnd === 'number') {
      try {
        searchInput.setSelectionRange(searchSelStart, searchSelEnd);
      } catch (_) {}
    }
  }

  // 5. Botón de Actualizar Datos
  const refreshBtn = document.getElementById('btn-loc-refresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', async () => {
      const icon = document.getElementById('icon-loc-refresh');
      if (icon) icon.className = 'ri-loader-4-line ri-spin';
      await Promise.all([
        loadProductsCatalog(window.locationsState.activeCommerce),
        loadProductLocations({ comercio: window.locationsState.activeCommerce }),
        loadLocationsVariantConfig(window.locationsState.activeCommerce),
        loadLocationsPositionsConfig(window.locationsState.activeCommerce, true)
      ]);
      renderLocationsWorkspace(container);
    });
  }

  // 5.1 Botón Configurar Posiciones Pre-creadas por Comercio
  const configPositionsBtn = document.getElementById('btn-loc-config-positions');
  if (configPositionsBtn) {
    configPositionsBtn.addEventListener('click', () => {
      if (typeof window.openLocationPositionsConfigModal === 'function') {
        window.openLocationPositionsConfigModal(window.locationsState.activeCommerce, () => {
          renderLocationsWorkspace(container);
        });
      }
    });
  }

  // 6. Botones de Modo Edición Rápida (Planilla)
  const toggleQuickBtn = document.getElementById('btn-loc-toggle-quick-edit');
  if (toggleQuickBtn) {
    toggleQuickBtn.addEventListener('click', () => {
      if (window.locationsState.activeBodega === 'ALL') {
        alert('Por favor selecciona una bodega específica (ej: Matriz Ñuñoa) para usar la Edición Rápida.');
        return;
      }
      window.locationsState.quickEditMode = true;
      window.locationsState.quickEditDrafts = {};
      renderLocationsWorkspace(container);
    });
  }

  const cancelQuickBtn = document.getElementById('btn-loc-cancel-quick-edit');
  if (cancelQuickBtn) {
    cancelQuickBtn.addEventListener('click', () => {
      const { changes, errors } = getQuickEditChanges();
      const pendingCount = changes.length + errors.length;
      if (pendingCount > 0 && !confirm(`Tienes ${pendingCount} cambios sin guardar. ¿Deseas descartarlos y salir de la edición rápida?`)) {
        return;
      }
      window.locationsState.quickEditMode = false;
      window.locationsState.quickEditDrafts = {};
      renderLocationsWorkspace(container);
    });
  }

  const saveQuickBtn = document.getElementById('btn-loc-save-quick-edit');
  if (saveQuickBtn) {
    saveQuickBtn.addEventListener('click', async () => {
      const { changes, errors } = getQuickEditChanges();

      if (errors.length > 0) {
        alert(errors[0].msg);
        if (errors[0].element) errors[0].element.focus();
        return;
      }

      if (changes.length === 0) {
        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'info',
            title: 'Sin cambios',
            text: 'No se detectaron modificaciones en las ubicaciones.',
            timer: 1500,
            showConfirmButton: false
          });
        }
        window.locationsState.quickEditMode = false;
        window.locationsState.quickEditDrafts = {};
        renderLocationsWorkspace(container);
        return;
      }

      if (!confirm(`¿Confirmas aplicar y guardar las ubicaciones de ${changes.length} producto${changes.length === 1 ? '' : 's'} en ${window.locationsState.activeBodega}?`)) {
        return;
      }

      saveQuickBtn.disabled = true;
      saveQuickBtn.innerHTML = `<i class="ri-loader-4-line ri-spin"></i> Guardando (${changes.length})...`;

      try {
        const supa = getLocationsClient();
        const pickerClient = getPickerClient();

        const toUpsert = changes.filter(c => c.type === 'INSERT' || c.type === 'UPDATE').map(c => c.payload);
        const toDeleteIds = changes.filter(c => c.type === 'DELETE').map(c => c.locId);

        let wmsSaveError = null;
        let pickerSaveError = null;

        // Guardar en WMS y Picker
        if (toUpsert.length > 0) {
          if (supa && typeof supa.from === 'function') {
            try {
              const { error: wmsErr } = await supa.from('product_locations').upsert(toUpsert);
              if (wmsErr) {
                console.warn('Error WMS upsert masivo:', wmsErr);
                wmsSaveError = wmsErr;
              }
            } catch (e) {
              console.warn('WMS upsert error:', e);
              wmsSaveError = e;
            }
          }
          if (pickerClient) {
            try {
              const pickerPayloads = toUpsert.map(toPickerLocationPayload);
              const { error: pickErr } = await pickerClient.from('product_locations').upsert(pickerPayloads);
              if (pickErr) {
                console.warn('Error Picker upsert masivo:', pickErr);
                pickerSaveError = pickErr;
              }
            } catch (pe) {
              console.warn('Picker upsert error:', pe);
              pickerSaveError = pe;
            }
          }
        }

        // Eliminar si correspondiese
        if (toDeleteIds.length > 0) {
          if (supa && typeof supa.from === 'function') {
            try {
              await supa.from('product_locations').delete().in('id', toDeleteIds);
            } catch (_) {}
          }
          if (pickerClient) {
            try {
              await pickerClient.from('product_locations').delete().in('id', toDeleteIds);
            } catch (_) {}
          }
        }

        if (toUpsert.length > 0 && wmsSaveError && pickerSaveError) {
          throw new Error(wmsSaveError.message || pickerSaveError.message || 'No se pudieron guardar los cambios en la base de datos.');
        }

        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'success',
            title: '¡Ubicaciones Guardadas!',
            text: `Se actualizaron correctamente ${changes.length} producto${changes.length === 1 ? '' : 's'} en ${window.locationsState.activeBodega}.`,
            timer: 2000,
            showConfirmButton: false
          });
        }

        window.locationsState.quickEditMode = false;
        window.locationsState.quickEditDrafts = {};
        await loadProductLocations({ comercio: window.locationsState.activeCommerce });
        renderLocationsWorkspace(container);

      } catch (err) {
        alert('Error al guardar cambios rápidos: ' + err.message);
        saveQuickBtn.disabled = false;
        updateQuickEditCounterBadge();
      }
    });
  }

  // Interacción en tiempo real de inputs en modo Quick Edit
  if (window.locationsState.quickEditMode) {
    const tableEl = document.getElementById('locations-table-main');
    if (tableEl) {
      // Evento input para highlighting y contador
      tableEl.addEventListener('input', (e) => {
        const row = e.target.closest('tr[data-quick-row="true"]');
        if (row) updateRowHighlight(row);
      });

      tableEl.addEventListener('change', (e) => {
        const row = e.target.closest('tr[data-quick-row="true"]');
        if (row) updateRowHighlight(row);
      });

      // Navegación estilo Excel con tecla Enter (avanza a la fila de abajo en la misma columna)
      tableEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          const target = e.target;
          if (target.classList.contains('quick-loc-zona') || target.classList.contains('quick-loc-espacio') || target.classList.contains('quick-loc-posicion')) {
            e.preventDefault();
            const colClass = target.classList[0];
            const currentTr = target.closest('tr');
            const nextTr = currentTr?.nextElementSibling;
            if (nextTr) {
              const nextInput = nextTr.querySelector('.' + colClass);
              if (nextInput) {
                nextInput.focus();
                nextInput.select();
              }
            }
          }
        }
      });
    }
  }

  // 7. Botones de Carga Masiva y Asignación Manual Superior
  const bulkUploadBtn = document.getElementById('btn-loc-bulk-upload');
  if (bulkUploadBtn) {
    bulkUploadBtn.addEventListener('click', () => {
      window.openBulkLocationsUploadModal();
    });
  }

  const addSingleBtn = document.getElementById('btn-loc-add-single');
  if (addSingleBtn) {
    addSingleBtn.addEventListener('click', () => {
      window.openSingleLocationModal(null, '', window.locationsState.activeBodega, window.locationsState.activeCommerce);
    });
  }

  const downloadTplBtn = document.getElementById('btn-loc-download-template');
  if (downloadTplBtn) {
    downloadTplBtn.addEventListener('click', () => {
      window.downloadLocationsTemplate();
    });
  }

  // 8. Delegación de eventos sobre el contenedor interno (evita duplicar listeners en container global)
  const moduleRoot = container.querySelector('.locations-module-container');
  if (moduleRoot) {
    moduleRoot.addEventListener('click', async (e) => {
      // 8.0 Guardar o deshacer una fila individual en Edición Rápida
      const quickSaveRowBtn = e.target.closest('.btn-quick-save-row');
      if (quickSaveRowBtn) {
        e.preventDefault();
        const draftKey = quickSaveRowBtn.getAttribute('data-draft-key');
        const row = quickSaveRowBtn.closest('tr[data-quick-row="true"]');
        if (row) syncRowToQuickEditDraft(row);

        const { changes, errors } = getQuickEditChanges();
        const rowError = errors.find(er => er.draftKey === draftKey);
        if (rowError) {
          alert(rowError.msg);
          if (rowError.element) rowError.element.focus();
          return;
        }

        const rowChange = changes.find(ch => ch.draftKey === draftKey);
        if (!rowChange) return;

        quickSaveRowBtn.disabled = true;
        quickSaveRowBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i>';

        try {
          if (rowChange.type === 'DELETE') {
            await deleteProductLocation(rowChange.locId);
            window.locationsState.locations = window.locationsState.locations.filter(l => String(l.id) !== String(rowChange.locId));
          } else {
            const ok = await saveProductLocation(rowChange.payload);
            if (!ok) throw new Error('No se pudo guardar la ubicación en la base de datos.');
            const savedLoc = { ...rowChange.payload };
            const existingIdx = window.locationsState.locations.findIndex(l => String(l.id) === String(savedLoc.id));
            if (existingIdx >= 0) {
              window.locationsState.locations[existingIdx] = { ...window.locationsState.locations[existingIdx], ...savedLoc };
            } else {
              window.locationsState.locations.unshift(savedLoc);
            }
          }

          delete window.locationsState.quickEditDrafts[draftKey];
          refreshLocationsTableOnly(container);
        } catch (err) {
          alert('Error al guardar la fila: ' + err.message);
          quickSaveRowBtn.disabled = false;
          quickSaveRowBtn.innerHTML = '<i class="ri-check-line"></i> Guardar';
        }
        return;
      }

      const quickUndoRowBtn = e.target.closest('.btn-quick-undo-row');
      if (quickUndoRowBtn) {
        e.preventDefault();
        const draftKey = quickUndoRowBtn.getAttribute('data-draft-key');
        const row = quickUndoRowBtn.closest('tr[data-quick-row="true"]');
        if (draftKey && window.locationsState.quickEditDrafts) {
          delete window.locationsState.quickEditDrafts[draftKey];
        }
        if (row) {
          const zInp = row.querySelector('.quick-loc-zona');
          const eInp = row.querySelector('.quick-loc-espacio');
          const pInp = row.querySelector('.quick-loc-posicion');
          if (zInp) zInp.value = zInp.getAttribute('data-old') || '';
          if (eInp) eInp.value = eInp.getAttribute('data-old') || '';
          if (pInp) pInp.value = pInp.getAttribute('data-old') || '';
          updateRowHighlight(row);
        }
        return;
      }

      // 8.1 Asignar Ubicación
      const assignBtn = e.target.closest('.btn-assign-loc');
      if (assignBtn) {
        e.preventDefault();
        const sku = assignBtn.getAttribute('data-sku') || '';
        const bodega = assignBtn.getAttribute('data-bodega') || window.locationsState.activeBodega;
        const commerce = assignBtn.getAttribute('data-commerce') || window.locationsState.activeCommerce;
        window.openSingleLocationModal(null, sku, bodega, commerce);
        return;
      }

      // 8.2 Editar Ubicación
      const editBtn = e.target.closest('.btn-edit-loc');
      if (editBtn) {
        e.preventDefault();
        const locId = editBtn.getAttribute('data-loc-id');
        const loc = window.locationsState.locations.find(l => String(l.id) === String(locId));
        if (loc) {
          window.openSingleLocationModal(loc);
        }
        return;
      }

      // 8.3 Eliminar Ubicación
      const deleteBtn = e.target.closest('.btn-delete-loc');
      if (deleteBtn) {
        e.preventDefault();
        const locId = deleteBtn.getAttribute('data-loc-id');
        await window.confirmDeleteLocation(locId);
        return;
      }
    });
  }
}

// =========================================================================
// MODAL DE CARGA MASIVA CON VALIDACIÓN Y VISTA PREVIA INTERACTIVA
// =========================================================================

window.openBulkLocationsUploadModal = function() {
  const existingModal = document.getElementById('modal-locations-bulk-upload');
  if (existingModal) existingModal.remove();

  const { activeCommerce, activeBodega, warehouses } = window.locationsState;

  const modal = document.createElement('div');
  modal.id = 'modal-locations-bulk-upload';
  modal.className = 'modal-overlay active';
  modal.style.display = 'flex';
  modal.style.position = 'fixed';
  modal.style.inset = '0';
  modal.style.background = 'rgba(0, 0, 0, 0.7)';
  modal.style.backdropFilter = 'blur(4px)';
  modal.style.zIndex = '99999';
  modal.style.opacity = '1';
  modal.style.pointerEvents = 'auto';
  modal.style.visibility = 'visible';
  modal.style.alignItems = 'center';
  modal.style.justifyContent = 'center';
  modal.style.padding = '1rem';

  modal.innerHTML = `
    <div style="background: var(--color-surface); width: 100%; max-width: 1050px; max-height: 92vh; border-radius: var(--radius-lg); border: 1px solid var(--color-border); box-shadow: var(--shadow-xl); display: flex; flex-direction: column; overflow: hidden;">
      
      <!-- HEADER -->
      <div style="padding: 1.15rem 1.5rem; border-bottom: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center; background: var(--color-surface);">
        <div style="display: flex; align-items: center; gap: 0.75rem;">
          <div style="width: 42px; height: 42px; border-radius: 10px; background: rgba(99, 102, 241, 0.12); color: #6366f1; display: flex; align-items: center; justify-content: center; font-size: 1.4rem;">
            <i class="ri-file-upload-line"></i>
          </div>
          <div>
            <h3 style="margin: 0; font-size: 1.15rem; font-weight: 700; color: var(--color-text-main); display: flex; align-items: center; gap: 0.5rem;">
              Carga Masiva de Ubicaciones Físicas
              <span class="badge" style="font-size: 0.7rem; font-weight: 700; background: rgba(99, 102, 241, 0.1); color: #6366f1; border: 1px solid rgba(99, 102, 241, 0.25); padding: 0.15rem 0.5rem; border-radius: 4px;">
                Excel / CSV
              </span>
            </h3>
            <p style="margin: 0.2rem 0 0 0; font-size: 0.8rem; color: var(--color-text-muted);">
              Comercio: <strong>${escapeHtml(activeCommerce)}</strong> | Bodega de Trabajo: <strong>${escapeHtml(activeBodega)}</strong>
            </p>
          </div>
        </div>
        <button id="modal-loc-close-btn" style="background: none; border: none; font-size: 1.4rem; color: var(--color-text-muted); cursor: pointer; padding: 4px;"><i class="ri-close-line"></i></button>
      </div>

      <!-- BODY CON PESTAÑAS (1: Subida/Entrada, 2: Vista Previa y Validación) -->
      <div id="modal-loc-body" style="padding: 1.5rem; overflow-y: auto; flex: 1;">
        
        <!-- SECCIÓN 1: INSTRUCCIONES Y FORMATO -->
        <div style="background: rgba(99, 102, 241, 0.05); border: 1px solid rgba(99, 102, 241, 0.2); border-radius: var(--radius-md); padding: 1rem 1.25rem; margin-bottom: 1.25rem; font-size: 0.82rem; color: var(--color-text-main);">
          <div style="font-weight: 700; display: flex; align-items: center; gap: 0.4rem; margin-bottom: 0.4rem; color: #6366f1;">
            <i class="ri-information-line"></i> Columnas de la planilla:
          </div>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 0.6rem; margin-top: 0.5rem;">
            <div><strong>1. SKU</strong> <span style="color:#ef4444;">*</span> (Código del producto)</div>
            <div><strong>2. BODEGA</strong> (Opcional, por defecto usa <em>"${escapeHtml(activeBodega)}"</em>)</div>
            <div><strong>3. ZONA</strong> <span style="color:#ef4444;">*</span> (Salón, Subterráneo, etc.)</div>
            <div><strong>4. ESPACIO</strong> <span style="color:#ef4444;">*</span> (Estante 1, Mesón, etc.)</div>
            <div><strong>5. POSICION</strong> (Bandeja 1, Nivel 4 - Opcional)</div>
            <div><strong>6. STOCK</strong> (Cantidad estimada - Opcional)</div>
          </div>
          <div style="margin-top: 0.75rem; display: flex; gap: 0.5rem; align-items: center;">
            <button onclick="window.downloadLocationsTemplate()" class="btn btn-outline" style="height: 30px; font-size: 0.75rem; border-color: #10b981; color: #10b981; background: rgba(16, 185, 129, 0.05); font-weight: 600;">
              <i class="ri-download-2-line"></i> Descargar Plantilla Excel de Ejemplo
            </button>
          </div>
        </div>

        <!-- SECCIÓN 2: ENTRADA DE ARCHIVO O TEXTO -->
        <div id="bulk-loc-step-input">
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 1.25rem;">
            
            <!-- DROPZONE DE ARCHIVO EXCEL/CSV -->
            <div id="loc-file-dropzone" style="border: 2px dashed var(--color-border); border-radius: var(--radius-lg); padding: 2rem 1.5rem; text-align: center; cursor: pointer; background: var(--color-bg); transition: all 0.2s ease;">
              <input type="file" id="loc-file-input" accept=".xlsx,.xls,.csv" style="display: none;">
              <i class="ri-file-excel-2-line" style="font-size: 3rem; color: #10b981; display: block; margin-bottom: 0.5rem;"></i>
              <div style="font-weight: 700; color: var(--color-text-main); font-size: 0.95rem;">Selecciona o arrastra tu archivo Excel / CSV</div>
              <div style="font-size: 0.78rem; color: var(--color-text-muted); margin-top: 0.35rem;">Formatos compatibles: .xlsx, .xls, .csv</div>
              <button type="button" class="btn btn-outline" style="margin-top: 1rem; font-size: 0.82rem; height: 34px;">
                Examinar Archivo
              </button>
            </div>

            <!-- ENTRADA POR COPIAR Y PEGAR -->
            <div style="display: flex; flex-direction: column;">
              <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.4rem; color: var(--color-text-main);">
                O pega directamente desde Excel / Google Sheets:
              </label>
              <textarea id="loc-paste-input" placeholder="Copia y pega aquí las celdas directamente desde Excel...&#10;SKU	BODEGA	ZONA	ESPACIO	POSICION&#10;C0060	${escapeHtml(activeBodega)}	Salón	Estante 1	Nivel 4&#10;C0061	${escapeHtml(activeBodega)}	Subterráneo	Mesón A	Bandeja 2" style="flex: 1; min-height: 160px; font-family: monospace; font-size: 0.8rem; padding: 0.75rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); resize: none;"></textarea>
            </div>

          </div>

          <div style="margin-top: 1.25rem; display: flex; justify-content: flex-end;">
            <button id="btn-loc-process-preview" class="btn btn-primary" style="height: 40px; padding: 0 1.5rem; font-size: 0.88rem; font-weight: 700; background: #6366f1; border-color: #6366f1;">
              <i class="ri-scan-2-line"></i> Procesar y Ver Vista Previa
            </button>
          </div>
        </div>

        <!-- SECCIÓN 3: VISTA PREVIA Y VALIDACIÓN (OCULTA INICIALMENTE) -->
        <div id="bulk-loc-step-preview" style="display: none; flex-direction: column; gap: 1rem;">
          
          <!-- RESUMEN DE VALIDACIÓN -->
          <div style="display: flex; justify-content: space-between; align-items: center; background: var(--color-bg); padding: 0.85rem 1.25rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); flex-wrap: wrap; gap: 0.75rem;">
            <div id="preview-loc-counters" style="display: flex; gap: 0.85rem; align-items: center; font-size: 0.85rem; font-weight: 600;">
              <!-- Inyectado dinámicamente -->
            </div>
            <div style="display: flex; gap: 0.5rem; align-items: center;">
              <label style="font-size: 0.82rem; color: var(--color-text-main); display: flex; align-items: center; gap: 0.35rem; cursor: pointer;">
                <input type="checkbox" id="preview-loc-replace-mode" checked style="accent-color: #6366f1;">
                Reemplazar ubicaciones existentes de los productos cargados en esta bodega
              </label>
            </div>
          </div>

          <!-- TABLA DE VISTA PREVIA -->
          <div style="max-height: 380px; overflow-y: auto; border: 1px solid var(--color-border); border-radius: var(--radius-md);">
            <table class="data-table" style="width: 100%; border-collapse: collapse; font-size: 0.82rem;">
              <thead style="position: sticky; top: 0; background: var(--color-surface); z-index: 10; box-shadow: 0 1px 2px rgba(0,0,0,0.05);">
                <tr style="border-bottom: 2px solid var(--color-border); text-align: left; color: var(--color-text-muted); font-size: 0.75rem; text-transform: uppercase;">
                  <th style="padding: 0.65rem 0.85rem; width: 40px;">#</th>
                  <th style="padding: 0.65rem 0.85rem;">SKU</th>
                  <th style="padding: 0.65rem 0.85rem;">Producto</th>
                  <th style="padding: 0.65rem 0.85rem;">Bodega Asignada</th>
                  <th style="padding: 0.65rem 0.85rem;">Zona</th>
                  <th style="padding: 0.65rem 0.85rem;">Espacio</th>
                  <th style="padding: 0.65rem 0.85rem;">Posición</th>
                  <th style="padding: 0.65rem 0.85rem;">Validación</th>
                </tr>
              </thead>
              <tbody id="preview-loc-table-body">
                <!-- Filas de vista previa inyectadas dinámicamente -->
              </tbody>
            </table>
          </div>

          <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 0.5rem;">
            <button id="btn-loc-back-to-input" class="btn btn-outline" style="font-size: 0.82rem; height: 38px;">
              <i class="ri-arrow-left-line"></i> Modificar datos / Cambiar archivo
            </button>
            <button id="btn-loc-confirm-save" class="btn btn-primary" style="height: 38px; padding: 0 1.5rem; font-size: 0.88rem; font-weight: 700; background: #10b981; border-color: #10b981;">
              <i class="ri-check-line"></i> Confirmar y Guardar Ubicaciones
            </button>
          </div>

        </div>

      </div>

    </div>
  `;

  document.body.appendChild(modal);

  // Manejo de eventos del modal
  const closeBtn = document.getElementById('modal-loc-close-btn');
  closeBtn.addEventListener('click', () => modal.remove());
  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.remove();
  });

  const dropzone = document.getElementById('loc-file-dropzone');
  const fileInput = document.getElementById('loc-file-input');
  const pasteInput = document.getElementById('loc-paste-input');
  const processBtn = document.getElementById('btn-loc-process-preview');
  const backBtn = document.getElementById('btn-loc-back-to-input');
  const confirmBtn = document.getElementById('btn-loc-confirm-save');

  let parsedRawRows = [];
  let validatedRows = [];

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = '#6366f1';
    dropzone.style.background = 'rgba(99, 102, 241, 0.04)';
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.style.borderColor = 'var(--color-border)';
    dropzone.style.background = 'var(--color-bg)';
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = 'var(--color-border)';
    dropzone.style.background = 'var(--color-bg)';
    if (e.dataTransfer.files.length > 0) {
      fileInput.files = e.dataTransfer.files;
      handleFileSelected(fileInput.files[0]);
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      handleFileSelected(fileInput.files[0]);
    }
  });

  function handleFileSelected(file) {
    const reader = new FileReader();
    const isCsv = file.name.endsWith('.csv');

    if (isCsv) {
      reader.onload = (e) => {
        parsedRawRows = parseCsvData(e.target.result);
        processParsedData(parsedRawRows);
      };
      reader.readAsText(file, 'utf-8');
    } else {
      reader.onload = (e) => {
        try {
          if (typeof XLSX === 'undefined') {
            alert('Librería de lectura de Excel no cargada. Por favor copia y pega el contenido.');
            return;
          }
          const data = new Uint8Array(e.target.result);
          const workbook = XLSX.read(data, { type: 'array' });
          const firstSheetName = workbook.SheetNames[0];
          const worksheet = workbook.Sheets[firstSheetName];
          const jsonRows = XLSX.utils.sheet_to_json(worksheet, { header: 1 });
          parsedRawRows = jsonRows;
          processParsedData(parsedRawRows);
        } catch (err) {
          alert('Error leyendo el archivo Excel: ' + err.message);
        }
      };
      reader.readAsArrayBuffer(file);
    }
  }

  processBtn.addEventListener('click', () => {
    const text = pasteInput.value.trim();
    if (text) {
      parsedRawRows = parseTabularText(text);
      processParsedData(parsedRawRows);
    } else if (parsedRawRows.length > 0) {
      processParsedData(parsedRawRows);
    } else {
      alert('Por favor selecciona un archivo Excel/CSV o pega los datos en el recuadro.');
    }
  });

  backBtn.addEventListener('click', () => {
    document.getElementById('bulk-loc-step-preview').style.display = 'none';
    document.getElementById('bulk-loc-step-input').style.display = 'block';
  });

  function processParsedData(rawRows) {
    if (!rawRows || rawRows.length < 2) {
      alert('La planilla no contiene suficientes filas con encabezados y datos.');
      return;
    }

    validatedRows = validateLocationsData(rawRows);
    renderPreviewTable(validatedRows);

    document.getElementById('bulk-loc-step-input').style.display = 'none';
    document.getElementById('bulk-loc-step-preview').style.display = 'flex';
  }

  confirmBtn.addEventListener('click', async () => {
    const validRowsToSave = validatedRows.filter(r => r.status === 'VALID' || r.status === 'WARNING');
    if (validRowsToSave.length === 0) {
      alert('No hay registros válidos para guardar.');
      return;
    }

    confirmBtn.disabled = true;
    confirmBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Guardando ubicaciones...';

    const replaceMode = document.getElementById('preview-loc-replace-mode')?.checked ?? true;

    try {
      await saveValidatedLocationsBatch(validRowsToSave, replaceMode);
      modal.remove();
      if (typeof Swal !== 'undefined') {
        Swal.fire({
          icon: 'success',
          title: '¡Ubicaciones Guardadas!',
          text: `Se registraron exitosamente ${validRowsToSave.length} ubicaciones físicas y se transmitieron en vivo al sistema Picker.`,
          timer: 3000,
          showConfirmButton: false
        });
      } else {
        alert(`¡Éxito! Se registraron ${validRowsToSave.length} ubicaciones físicas.`);
      }
      // Refrescar vista
      const container = document.getElementById('admin-inv-tab-content');
      await window.renderAdminLocationsTab(container);
    } catch (err) {
      alert('Error guardando ubicaciones: ' + err.message);
      confirmBtn.disabled = false;
      confirmBtn.innerHTML = '<i class="ri-check-line"></i> Confirmar y Guardar Ubicaciones';
    }
  });
};

/**
 * Parsea texto pegado desde portapapeles (tab-separated o coma)
 */
function parseTabularText(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  return lines.map(line => {
    if (line.includes('\t')) return line.split('\t').map(c => c.trim());
    if (line.includes(';')) return line.split(';').map(c => c.trim());
    return line.split(',').map(c => c.trim());
  });
}

function parseCsvData(csvText) {
  return parseTabularText(csvText);
}

/**
 * Valida las filas parseadas contra el catálogo y bodegas
 */
function validateLocationsData(rows) {
  const headers = rows[0].map(h => String(h || '').trim().toUpperCase());
  
  // Buscar índices de columnas
  const findCol = (names) => headers.findIndex(h => names.some(n => h.includes(n)));
  
  const skuIdx = findCol(['SKU', 'CODIGO', 'CÓDIGO']);
  const bodegaIdx = findCol(['BODEGA', 'SUCURSAL', 'SEDE']);
  const zonaIdx = findCol(['ZONA', 'SECTOR', 'AREA', 'ÁREA']);
  const espacioIdx = findCol(['ESPACIO', 'ESTANTE', 'MESON', 'MESÓN', 'RACK', 'MUEBLE']);
  const posicionIdx = findCol(['POSICION', 'POSICIÓN', 'BANDEJA', 'NIVEL', 'CASILLERO']);
  const stockIdx = findCol(['STOCK', 'CANTIDAD', 'CANT']);

  const { productsCatalog, warehouses, activeBodega } = window.locationsState;
  const validated = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || row.length === 0 || row.every(c => !c)) continue;

    const rawSku = skuIdx !== -1 ? String(row[skuIdx] || '').trim() : String(row[0] || '').trim();
    let rawBodega = bodegaIdx !== -1 ? String(row[bodegaIdx] || '').trim() : '';
    
    // Si la planilla no incluye columna de bodega, o viene vacía, hereda la bodega de trabajo seleccionada
    if (!rawBodega && activeBodega && activeBodega !== 'ALL') {
      rawBodega = activeBodega;
    }

    const rawZona = zonaIdx !== -1 ? String(row[zonaIdx] || '').trim() : String(row[2] || '').trim();
    const rawEspacio = espacioIdx !== -1 ? String(row[espacioIdx] || '').trim() : String(row[3] || '').trim();
    const rawPosicion = posicionIdx !== -1 ? String(row[posicionIdx] || '').trim() : (row[4] ? String(row[4]).trim() : '');
    const rawStock = stockIdx !== -1 ? parseInt(row[stockIdx], 10) || 1 : 1;

    const rowVal = {
      rowIndex: i + 1,
      sku: rawSku,
      rawBodega,
      zona: rawZona,
      espacio: rawEspacio,
      posicion: rawPosicion,
      stock: rawStock,
      status: 'VALID',
      reasons: [],
      product: null,
      warehouse: null
    };

    // Validación 1: SKU presente
    if (!rawSku) {
      rowVal.status = 'ERROR';
      rowVal.reasons.push('Falta el SKU');
    } else {
      // Buscar producto en catálogo
      const prod = productsCatalog.find(p => p.sku?.trim().toUpperCase() === rawSku.toUpperCase());
      if (prod) {
        rowVal.product = prod;
      } else {
        rowVal.status = 'WARNING';
        rowVal.reasons.push('SKU no encontrado en catálogo (se guardará referencial)');
      }
    }

    // Validación 2: Bodega reconocida
    if (!rawBodega) {
      rowVal.status = 'ERROR';
      rowVal.reasons.push('Falta especificar Bodega');
    } else {
      const matchWh = findMatchingWarehouse(rawBodega, warehouses);
      if (matchWh) {
        rowVal.warehouse = matchWh;
      } else {
        rowVal.status = 'ERROR';
        rowVal.reasons.push(`Bodega "${rawBodega}" no coincide con las del sistema`);
      }
    }

    // Validación 3: Zona requerida
    if (!rawZona) {
      rowVal.status = 'ERROR';
      rowVal.reasons.push('Falta la Zona (ej: Salón)');
    }

    // Validación 4: Espacio requerido
    if (!rawEspacio) {
      rowVal.status = 'ERROR';
      rowVal.reasons.push('Falta el Espacio (ej: Estante 1)');
    }

    validated.push(rowVal);
  }

  return validated;
}

/**
 * Renderiza la tabla de vista previa con sus contadores
 */
function renderPreviewTable(validatedRows) {
  const tbody = document.getElementById('preview-loc-table-body');
  const countersContainer = document.getElementById('preview-loc-counters');
  const confirmBtn = document.getElementById('btn-loc-confirm-save');

  const total = validatedRows.length;
  const valids = validatedRows.filter(r => r.status === 'VALID').length;
  const warnings = validatedRows.filter(r => r.status === 'WARNING').length;
  const errors = validatedRows.filter(r => r.status === 'ERROR').length;

  countersContainer.innerHTML = `
    <span style="color: var(--color-text-main);">Total: ${total} filas</span>
    <span class="badge" style="background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.3);">
      <i class="ri-checkbox-circle-line"></i> ${valids} Válidos
    </span>
    ${warnings > 0 ? `
      <span class="badge" style="background: rgba(245, 158, 11, 0.12); color: #d97706; border: 1px solid rgba(245, 158, 11, 0.3);">
        <i class="ri-alert-line"></i> ${warnings} Advertencias
      </span>
    ` : ''}
    ${errors > 0 ? `
      <span class="badge" style="background: rgba(239, 68, 68, 0.12); color: #ef4444; border: 1px solid rgba(239, 68, 68, 0.3);">
        <i class="ri-close-circle-line"></i> ${errors} Errores
      </span>
    ` : ''}
  `;

  confirmBtn.disabled = (valids + warnings) === 0;
  confirmBtn.innerHTML = `<i class="ri-check-line"></i> Confirmar y Guardar Ubicaciones (${valids + warnings})`;

  tbody.innerHTML = validatedRows.map(r => {
    let statusBadge = '';
    if (r.status === 'VALID') {
      statusBadge = '<span class="badge" style="background:#dcfce7; color:#15803d; border:1px solid #86efac;">✅ Válido</span>';
    } else if (r.status === 'WARNING') {
      statusBadge = `<span class="badge" style="background:#fef3c7; color:#b45309; border:1px solid #fcd34d;">⚠️ ${escapeHtml(r.reasons.join(', '))}</span>`;
    } else {
      statusBadge = `<span class="badge" style="background:#fee2e2; color:#b91c1c; border:1px solid #fca5a5;">❌ ${escapeHtml(r.reasons.join(', '))}</span>`;
    }

    return `
      <tr style="${r.status === 'ERROR' ? 'background: rgba(239, 68, 68, 0.05);' : ''} border-bottom: 1px solid var(--color-border);">
        <td style="padding: 0.65rem 0.85rem; color: var(--color-text-muted);">${r.rowIndex}</td>
        <td style="padding: 0.65rem 0.85rem; font-weight: 700; font-family: monospace;">${escapeHtml(r.sku || '-')}</td>
        <td style="padding: 0.65rem 0.85rem;">
          <div style="font-weight: 500; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
            ${escapeHtml(r.product?.name || 'No catalogado')}
          </div>
        </td>
        <td style="padding: 0.65rem 0.85rem;">
          ${r.warehouse ? `<span style="font-weight: 600; color: #1d4ed8;">${escapeHtml(r.warehouse.name)}</span>` : `<span style="color:#ef4444;">${escapeHtml(r.rawBodega || 'Sin bodega')}</span>`}
        </td>
        <td style="padding: 0.65rem 0.85rem;">${escapeHtml(r.zona || '-')}</td>
        <td style="padding: 0.65rem 0.85rem;">${escapeHtml(r.espacio || '-')}</td>
        <td style="padding: 0.65rem 0.85rem;">${escapeHtml(r.posicion || '-')}</td>
        <td style="padding: 0.65rem 0.85rem;">${statusBadge}</td>
      </tr>
    `;
  }).join('');
}

/**
 * Guarda en lotes las ubicaciones validadas
 */
async function saveValidatedLocationsBatch(validRows, replaceExisting = true) {
  const supa = getLocationsClient();
  const pickerClient = getPickerClient();

  const skusToProcess = Array.from(new Set(validRows.map(r => r.sku.trim().toUpperCase())));

  // Si está marcado el modo reemplazo, limpiamos las ubicaciones previas de estos SKUs en estas bodegas
  if (replaceExisting && skusToProcess.length > 0) {
    if (supa && typeof supa.from === 'function') {
      try {
        await supa.from('product_locations').delete().in('sku', skusToProcess);
      } catch (_) {}
    }
    if (pickerClient) {
      try {
        await pickerClient.from('product_locations').delete().in('sku', skusToProcess);
      } catch (_) {}
    }
  }

  // Preparar payloads (compartiendo el mismo UUID entre WMS y Picker)
  const payloads = validRows.map(r => {
    return {
      id: generateLocationUUID(),
      product_id: r.product?.id || null,
      sku: r.sku.trim().toUpperCase(),
      comercio: r.product?.comercio || window.locationsState.activeCommerce || null,
      warehouse_id: r.warehouse?.id || null,
      bodega_nombre: r.warehouse ? r.warehouse.name : r.rawBodega,
      zona: r.zona.trim(),
      espacio: r.espacio.trim(),
      posicion: (r.posicion || '').trim(),
      stock: r.stock || 1,
      is_zero_stock: false,
      updated_at: new Date().toISOString()
    };
  });

  // Insertar en WMS
  if (supa && typeof supa.from === 'function') {
    try {
      const { error: wmsErr } = await supa.from('product_locations').insert(payloads);
      if (wmsErr) console.warn('Error insertando en WMS product_locations:', wmsErr);
    } catch (we) {
      console.warn('WMS insert error:', we);
    }
  }

  // Insertar en Picker Supabase
  if (pickerClient) {
    try {
      const pickerPayloads = payloads.map(toPickerLocationPayload);
      const { error: pErr } = await pickerClient.from('product_locations').insert(pickerPayloads);
      if (pErr) console.warn('Error insertando en Picker product_locations:', pErr);
    } catch (pe) {
      console.warn('Picker insert error:', pe);
    }
  }

  return true;
}

window.openLocationByIdForEdit = function(locId) {
  const loc = window.locationsState.locations.find(l => String(l.id) === String(locId));
  if (loc) {
    window.openSingleLocationModal(loc);
  } else {
    console.warn('Ubicación no encontrada en estado local con ID:', locId);
  }
};

window.quickSetWmsLocationBoxStatus = async function(locId, nextStatus, selectEl = null) {
  const normalizedNext = normalizeLocationBoxStatus({ box_status: nextStatus });
  const loc = (window.locationsState.locations || []).find(l => String(l.id) === String(locId));
  if (!loc) return;

  const prevStatus = normalizeLocationBoxStatus(loc);
  if (prevStatus === normalizedNext) return;

  if (selectEl) selectEl.disabled = true;

  const nowIso = new Date().toISOString();
  const operator = getWmsCurrentOperatorLabel();
  const patch = {
    box_status: normalizedNext,
    is_zero_stock: normalizedNext === 'inactiva',
    status_updated_by: operator,
    status_updated_at: nowIso,
    updated_at: nowIso
  };

  try {
    const supa = getLocationsClient();
    const pickerClient = getPickerClient();
    let wmsOk = false;
    let pickerOk = false;

    if (supa && typeof supa.from === 'function') {
      const { error } = await supa.from('product_locations').update(patch).eq('id', locId);
      if (!error) wmsOk = true;
      else console.warn('Error actualizando box_status en WMS:', error);
    }

    if (pickerClient) {
      const { error } = await pickerClient.from('product_locations').update(patch).eq('id', locId);
      if (!error) pickerOk = true;
      else console.warn('Error actualizando box_status en Picker:', error);
    }

    if (!wmsOk && !pickerOk) {
      throw new Error('No se pudo actualizar el estado de la caja en WMS ni en Picker.');
    }

    Object.assign(loc, patch);
    const container = document.getElementById('admin-inv-tab-content');
    if (container && typeof refreshLocationsTableOnly === 'function') {
      refreshLocationsTableOnly(container);
    }

    if (typeof Swal !== 'undefined') {
      const meta = getLocationBoxStatusMeta(normalizedNext);
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: `Caja marcada como ${meta.label} (sincronizado con Picker)`,
        showConfirmButton: false,
        timer: 2000
      });
    }
  } catch (err) {
    console.error('Error en quickSetWmsLocationBoxStatus:', err);
    if (selectEl) {
      selectEl.value = prevStatus;
      selectEl.disabled = false;
    }
    alert(err?.message || 'Error al actualizar el estado de la caja.');
  }
};

window.openSingleLocationModal = async function(existingLoc = null, defaultSku = '', defaultBodega = '', defaultCommerce = '', onSavedCallback = null) {
  try {
    const existingModal = document.getElementById('modal-single-location');
    if (existingModal) existingModal.remove();

    if (!window.locationsState.warehouses || window.locationsState.warehouses.length === 0) {
      await loadWarehouses();
    }

    const isEdit = Boolean(existingLoc && existingLoc.id);
    const { warehouses, activeCommerce, activeBodega } = window.locationsState;
    const targetCommerce = defaultCommerce || existingLoc?.comercio || activeCommerce || '';

    // Asegurar catálogo, ubicaciones y configuración de posiciones cargados para el comercio objetivo
    let productsCatalog = Array.isArray(window.locationsState.productsCatalog) ? window.locationsState.productsCatalog : [];
    const catalogMatchesTarget = productsCatalog.length > 0 && (
      !targetCommerce ||
      normalizeCommerceName(productsCatalog[0]?.comercio) === normalizeCommerceName(targetCommerce)
    );
    const locsMatchTarget = Array.isArray(window.locationsState.locations) &&
      window.locationsState.locations.length > 0 &&
      (!targetCommerce || normalizeCommerceName(window.locationsState.activeCommerce) === normalizeCommerceName(targetCommerce));

    const preloadTasks = [];
    if (targetCommerce && !catalogMatchesTarget) {
      preloadTasks.push(loadProductsCatalog(targetCommerce).then(res => { productsCatalog = res || []; }).catch(() => {}));
    }
    if (targetCommerce && !locsMatchTarget) {
      preloadTasks.push(loadProductLocations({ comercio: targetCommerce }).catch(() => {}));
    }
    let posConfig = null;
    preloadTasks.push(loadLocationsPositionsConfig(targetCommerce).then(cfg => { posConfig = cfg; }).catch(() => { posConfig = getDefaultLocationsPositionsConfig(targetCommerce); }));
    await Promise.all(preloadTasks);
    if (!posConfig) posConfig = getDefaultLocationsPositionsConfig(targetCommerce);

    const allLocations = Array.isArray(window.locationsState.locations) ? window.locationsState.locations : [];

    const initialSku = existingLoc?.sku || defaultSku || '';
    const initialBodega = existingLoc?.bodega_nombre || defaultBodega || (activeBodega && activeBodega !== 'ALL' ? activeBodega : (warehouses[0]?.name || 'Matriz Ñuñoa'));
    const initialZona = existingLoc?.zona || '';
    const initialEspacio = existingLoc?.espacio || '';
    const initialPosicion = existingLoc?.posicion || '';
    const initialBoxStatus = normalizeLocationBoxStatus(existingLoc);

    // Buscar datos del producto inicial en el catálogo (por SKU o código de barras)
    const exactInitial = initialSku ? findExactLocationProduct(productsCatalog, initialSku) : null;
    let selectedProduct = exactInitial?.product || null;
    let selectedSku = selectedProduct ? String(selectedProduct.sku || '').trim().toUpperCase() : String(initialSku || '').trim().toUpperCase();

    // Sugerencias dinámicas iniciales para datalists (se refrescan dinámicamente según bodega/zona/espacio/config)
    const existingZonas = [...new Set(allLocations.map(l => (l.zona || '').trim()).filter(Boolean))];
    const existingEspacios = [...new Set(allLocations.map(l => (l.espacio || '').trim()).filter(Boolean))];
    const existingPosiciones = [...new Set(allLocations.map(l => (l.posicion || '').trim()).filter(Boolean))];
    const suggestZonas = [...new Set([...existingZonas, 'Salón', 'Subterráneo', 'Altillo', 'Exterior', 'Escala', 'Bodega Alta', 'Zona de Recepción', 'Zona Despacho'])];
    const suggestEspacios = [...new Set([...existingEspacios, 'ESTANTE 1', 'ESTANTE 2', 'ESTANTE 3', 'ESTANTE 4', 'Mesón Principal', 'Rack A', 'Rack B', 'Rack C'])];
    const suggestPosiciones = [...new Set([...existingPosiciones, 'Nivel 1', 'Nivel 2', 'Nivel 3', 'Nivel 4', 'Bandeja 1', 'Bandeja 2', 'PISO', 'Caja 1'])];

    const modal = document.createElement('div');
    modal.id = 'modal-single-location';
    modal.className = 'modal-overlay active';
    modal.style.display = 'flex';
    modal.style.position = 'fixed';
    modal.style.inset = '0';
    modal.style.background = 'rgba(0, 0, 0, 0.7)';
    modal.style.backdropFilter = 'blur(4px)';
    modal.style.zIndex = '99999';
    modal.style.opacity = '1';
    modal.style.pointerEvents = 'auto';
    modal.style.visibility = 'visible';
    modal.style.alignItems = 'center';
    modal.style.justifyContent = 'center';
    modal.style.padding = '1rem';

    modal.innerHTML = `
      <div style="background: var(--color-surface); width: 100%; max-width: 640px; border-radius: var(--radius-lg); border: 1px solid var(--color-border); box-shadow: var(--shadow-xl); overflow: hidden; display: flex; flex-direction: column;">
        
        <!-- HEADER -->
        <div style="padding: 1.15rem 1.5rem; border-bottom: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center; background: var(--color-surface);">
          <div>
            <h3 style="margin: 0; font-size: 1.1rem; font-weight: 700; color: var(--color-text-main); display: flex; align-items: center; gap: 0.5rem;">
              <i class="ri-map-pin-add-line" style="color: #6366f1;"></i>
              ${isEdit ? 'Editar Ubicación Física' : 'Asignar Ubicación Física a Producto'}
            </h3>
            <p style="margin: 0.2rem 0 0 0; font-size: 0.78rem; color: var(--color-text-muted);">
              Comercio: <strong>${escapeHtml(targetCommerce)}</strong>${productsCatalog.length > 0 ? ` · ${productsCatalog.length} productos en catálogo` : ''}
            </p>
          </div>
          <button id="modal-single-loc-close" style="background: none; border: none; font-size: 1.3rem; color: var(--color-text-muted); cursor: pointer;"><i class="ri-close-line"></i></button>
        </div>

        <!-- FORMULARIO -->
        <div style="padding: 1.5rem; display: flex; flex-direction: column; gap: 1.1rem; max-height: 80vh; overflow-y: auto;">
          
          <!-- Buscador Inteligente de Producto -->
          <div style="position: relative;">
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; color: var(--color-text-main);">
              <span>${isEdit ? 'SKU del Producto' : 'Buscar Producto (SKU, Código de Barras o Nombre)'} <span style="color:#ef4444;">*</span></span>
              ${!isEdit ? '<span style="font-size: 0.71rem; font-weight: 500; color: var(--color-text-muted);"><i class="ri-barcode-line"></i> Escanea o separa palabras con coma</span>' : ''}
            </label>

            <div style="position: relative;">
              <i class="${isEdit ? 'ri-barcode-box-line' : 'ri-search-line'}" style="position: absolute; left: 11px; top: 50%; transform: translateY(-50%); color: var(--color-text-muted); font-size: 1rem; pointer-events: none;"></i>
              <input type="text" id="single-loc-sku" autocomplete="off" spellcheck="false"
                value="${escapeHtml(selectedSku)}"
                placeholder="Ej: pima, negro, L · 10000000070403 · 1FRU05003101..."
                style="width: 100%; height: 40px; padding: 0 36px 0 34px; border-radius: var(--radius-md); border: 1.5px solid ${selectedProduct ? 'rgba(99, 102, 241, 0.5)' : 'var(--color-border)'}; background: var(--color-bg); color: var(--color-text-main); font-size: 0.88rem; font-weight: ${selectedProduct ? '600' : '500'}; ${isEdit ? 'opacity: 0.85; font-family: monospace;' : ''}"
                ${isEdit ? 'readonly' : ''}>
              ${!isEdit ? `
                <button type="button" id="single-loc-sku-clear" title="Limpiar búsqueda" style="position: absolute; right: 8px; top: 50%; transform: translateY(-50%); background: none; border: none; color: var(--color-text-muted); cursor: pointer; padding: 4px; display: ${selectedSku ? 'flex' : 'none'}; align-items: center; justify-content: center; font-size: 1.05rem;">
                  <i class="ri-close-circle-fill"></i>
                </button>
                <!-- Dropdown de Resultados Inteligentes -->
                <div id="single-loc-search-dropdown" style="display: none; position: absolute; left: 0; right: 0; top: calc(100% + 4px); background: var(--color-surface); border: 1px solid rgba(99, 102, 241, 0.35); border-radius: var(--radius-md); box-shadow: 0 14px 32px rgba(0, 0, 0, 0.22); z-index: 80; max-height: 270px; overflow-y: auto;"></div>
              ` : ''}
            </div>

            <!-- Card de Previsualización del Producto -->
            <div id="single-loc-product-card" style="margin-top: 0.55rem; padding: 0.7rem 0.9rem; border-radius: var(--radius-md); background: var(--color-bg); border: 1px solid ${selectedProduct ? 'rgba(99, 102, 241, 0.28)' : 'var(--color-border)'}; display: flex; align-items: center; gap: 0.75rem;">
              <div id="single-loc-img-wrap" style="width: 42px; height: 42px; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface, #fff); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
                ${selectedProduct?.image_url ? `
                  <img id="single-loc-img" src="${escapeHtml(selectedProduct.image_url)}" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.src='img/no-image.png';">
                ` : `
                  <i class="ri-image-line" style="font-size: 1.2rem; color: var(--color-text-muted);"></i>
                `}
              </div>
              <div style="overflow: hidden; flex: 1;">
                <div id="single-loc-prod-title" style="font-weight: 600; font-size: 0.85rem; color: var(--color-text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                  ${escapeHtml(selectedProduct?.name || (initialSku ? 'Cargando producto...' : 'Busca por código de barras, SKU o nombre separado por comas'))}
                </div>
                <div id="single-loc-prod-meta" style="font-size: 0.73rem; color: var(--color-text-muted); margin-top: 0.15rem; display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center;"></div>
              </div>
              <div id="single-loc-stock-badge" style="flex-shrink: 0;"></div>
            </div>
          </div>

          <!-- 1. Bodega de Trabajo -->
          <div>
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: block; color: var(--color-text-main);">
              1. Bodega donde asignar <span style="color:#ef4444;">*</span>
            </label>
            <select id="single-loc-bodega" style="width: 100%; height: 38px; padding: 0 12px; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.88rem; font-weight: 600; cursor: pointer;">
              ${warehouses.map(w => `
                <option value="${escapeHtml(w.name)}" ${normalizeBodegaName(w.name) === normalizeBodegaName(initialBodega) ? 'selected' : ''}>
                  🏢 ${escapeHtml(w.name)} (${escapeHtml(w.comuna || 'RM')})
                </option>
              `).join('')}
            </select>
          </div>

          <!-- 2. Zona -->
          <div>
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: block; color: var(--color-text-main);">
              2. Zona de la Bodega <span style="color:#ef4444;">*</span>
              <small style="color: var(--color-text-muted); font-weight: normal;">(Elige de la lista o escribe una)</small>
            </label>
            <input type="text" id="single-loc-zona" autocomplete="off" list="zonas-suggest-datalist" value="${escapeHtml(initialZona)}" placeholder="Ej: Salón, Subterráneo, Altillo, Exterior..." style="width: 100%; height: 38px; padding: 0 12px; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.88rem;">
            <datalist id="zonas-suggest-datalist">
              ${suggestZonas.map(z => `<option value="${escapeHtml(z)}">`).join('')}
            </datalist>
            <div id="single-loc-zona-pills" class="loc-quick-pills-box"></div>
          </div>

          <!-- 3. Espacio -->
          <div>
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: block; color: var(--color-text-main);">
              3. Espacio dentro de la Zona <span style="color:#ef4444;">*</span>
              <small style="color: var(--color-text-muted); font-weight: normal;">(Elige de la lista o escribe uno)</small>
            </label>
            <input type="text" id="single-loc-espacio" autocomplete="off" list="espacios-suggest-datalist" value="${escapeHtml(initialEspacio)}" placeholder="Ej: ESTANTE 1, Mesón Principal, Rack A, Pasillo 3..." style="width: 100%; height: 38px; padding: 0 12px; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.88rem;">
            <datalist id="espacios-suggest-datalist">
              ${suggestEspacios.map(e => `<option value="${escapeHtml(e)}">`).join('')}
            </datalist>
            <div id="single-loc-espacio-pills" class="loc-quick-pills-box"></div>
          </div>

          <!-- 4. Posición (Opcional / Pre-creadas por comercio) -->
          <div>
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; color: var(--color-text-main);">
              <span style="display: inline-flex; align-items: center; gap: 0.4rem; flex-wrap: wrap;">
                <span>4. Posición dentro del Espacio</span>
                <span id="single-loc-pos-meta-badge"></span>
              </span>
              <button type="button" id="single-loc-open-pos-config" class="loc-pos-config-trigger" title="Configurar posiciones pre-creadas y exclusividad para ${escapeHtml(targetCommerce)}">
                <i class="ri-settings-3-line"></i> Configurar posiciones
              </button>
            </label>
            <input type="text" id="single-loc-posicion" autocomplete="off" list="posicion-suggest-datalist" value="${escapeHtml(initialPosicion)}" placeholder="Ej: Bandeja 1, Nivel 4, N5-A, Caja 12..." style="width: 100%; height: 38px; padding: 0 12px; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.88rem; transition: border-color 0.15s;">
            <datalist id="posicion-suggest-datalist">
              ${suggestPosiciones.map(p => `<option value="${escapeHtml(p)}">`).join('')}
            </datalist>
            <div id="single-loc-posicion-alert"></div>
            <div id="single-loc-posicion-pills" class="loc-quick-pills-box"></div>
          </div>

          <!-- 5. Estado de la Caja (Sincronizado con Picker) -->
          <div>
            <label class="form-label" style="font-weight: 600; font-size: 0.85rem; margin-bottom: 0.35rem; display: block; color: var(--color-text-main);">
              5. Estado de la Caja en Bodega
              <small style="color: var(--color-text-muted); font-weight: normal;">(Se refleja inmediatamente en Sistema Picker)</small>
            </label>
            <select id="single-loc-box-status" style="width: 100%; height: 38px; padding: 0 12px; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.86rem; font-weight: 600; cursor: pointer;">
              <option value="abierta" ${initialBoxStatus === 'abierta' ? 'selected' : ''}>📦 Abierta — En uso (opción prioritaria para Picker)</option>
              <option value="cerrada" ${initialBoxStatus === 'cerrada' ? 'selected' : ''}>🔒 Cerrada — En reserva (disponible en Picker con candado)</option>
              <option value="inactiva" ${initialBoxStatus === 'inactiva' ? 'selected' : ''}>🚫 Desactivada / Vacía — Oculta como opción para este SKU en Picker</option>
            </select>
            ${existingLoc?.status_updated_by ? `
              <div style="margin-top: 0.3rem; font-size: 0.72rem; color: var(--color-text-muted);">
                Último cambio de estado: <strong>${escapeHtml(existingLoc.status_updated_by)}</strong>${existingLoc.status_updated_at ? ` · ${escapeHtml(new Date(existingLoc.status_updated_at).toLocaleString('es-CL'))}` : ''}
              </div>
            ` : ''}
          </div>

        </div>

        <!-- FOOTER ACCIONES -->
        <div style="padding: 1rem 1.5rem; border-top: 1px solid var(--color-border); display: flex; justify-content: flex-end; gap: 0.6rem; background: var(--color-surface);">
          <button id="modal-single-loc-cancel" class="btn btn-outline" style="height: 38px; font-size: 0.85rem;">Cancelar</button>
          <button id="modal-single-loc-save" class="btn btn-primary" style="height: 38px; font-size: 0.88rem; font-weight: 700; background: #6366f1; border-color: #6366f1;">
            <i class="ri-save-line"></i> Guardar Ubicación
          </button>
        </div>

      </div>
    `;

    document.body.appendChild(modal);

    const closeBtn = document.getElementById('modal-single-loc-close');
    const cancelBtn = document.getElementById('modal-single-loc-cancel');
    const saveBtn = document.getElementById('modal-single-loc-save');
    const skuInput = document.getElementById('single-loc-sku');
    const skuClearBtn = document.getElementById('single-loc-sku-clear');
    const searchDropdown = document.getElementById('single-loc-search-dropdown');
    const productCardEl = document.getElementById('single-loc-product-card');
    const bodegaSelect = document.getElementById('single-loc-bodega');
    const imgWrap = document.getElementById('single-loc-img-wrap');
    const titleEl = document.getElementById('single-loc-prod-title');
    const metaEl = document.getElementById('single-loc-prod-meta');
    const stockBadgeEl = document.getElementById('single-loc-stock-badge');

    let currentMatches = [];
    let highlightedIdx = -1;

    const closeModal = () => modal.remove();
    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });

    const getProductLocationsInBodega = (skuVal, bodegaVal) => {
      const s = String(skuVal || '').trim().toUpperCase();
      if (!s) return [];
      return allLocations.filter(l =>
        String(l.sku || '').trim().toUpperCase() === s &&
        (!bodegaVal || bodegaVal === 'ALL' || normalizeBodegaName(l.bodega_nombre) === normalizeBodegaName(bodegaVal))
      );
    };

    const updateCard = (prodOrNull, rawText = '') => {
      const selBodega = bodegaSelect ? bodegaSelect.value : initialBodega;
      const pFound = prodOrNull || (rawText ? findExactLocationProduct(productsCatalog, rawText)?.product : null);

      if (productCardEl) {
        productCardEl.style.borderColor = pFound ? 'rgba(99, 102, 241, 0.35)' : 'var(--color-border)';
      }

      if (pFound) {
        if (imgWrap) {
          imgWrap.innerHTML = pFound.image_url
            ? `<img id="single-loc-img" src="${escapeHtml(pFound.image_url)}" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.src='img/no-image.png';">`
            : `<i class="ri-image-line" style="font-size: 1.2rem; color: var(--color-text-muted);"></i>`;
        }
        titleEl.innerText = pFound.name || pFound.sku;
        titleEl.title = pFound.name || pFound.sku;

        const bcs = extractLocationProductBarcodes(pFound);
        const existingHere = getProductLocationsInBodega(pFound.sku, selBodega);
        const metaParts = [
          `<span style="font-family: monospace; font-weight: 700; color: #4f46e5; background: rgba(99, 102, 241, 0.1); padding: 0.08rem 0.38rem; border-radius: 4px;">SKU: ${escapeHtml(pFound.sku)}</span>`
        ];
        const extraBc = bcs.all.find(c => c.toUpperCase() !== String(pFound.sku || '').trim().toUpperCase());
        if (extraBc) {
          metaParts.push(`<span style="font-family: monospace;"><i class="ri-barcode-line"></i> ${escapeHtml(extraBc)}</span>`);
        }
        if (existingHere.length > 0) {
          const locSummary = existingHere.map(l => `${l.zona} › ${l.espacio}${l.posicion ? ` › ${l.posicion}` : ''}`).slice(0, 2).join(' · ');
          metaParts.push(`<span style="color: #059669; font-weight: 600;" title="Ubicación actual en ${escapeHtml(selBodega)}"><i class="ri-map-pin-2-fill"></i> ${escapeHtml(locSummary)}${existingHere.length > 2 ? ` (+${existingHere.length - 2})` : ''}</span>`);
        }
        metaEl.innerHTML = metaParts.join('');

        if (stockBadgeEl) {
          const stInfo = computeProductStockForBodega(pFound, selBodega, warehouses);
          stockBadgeEl.innerHTML = renderStockCellHtml({ stockInfo: stInfo }, selBodega, true);
        }
      } else if (rawText && rawText.trim()) {
        const trimmed = rawText.trim();
        const looksLikeSearch = /[\s,;]/.test(trimmed);
        if (imgWrap) imgWrap.innerHTML = `<i class="${looksLikeSearch ? 'ri-search-line' : 'ri-price-tag-3-line'}" style="font-size: 1.2rem; color: var(--color-text-muted);"></i>`;
        titleEl.innerText = looksLikeSearch
          ? 'Selecciona un producto de la lista de resultados'
          : 'SKU no catalogado en WMS (se guardará referencial)';
        titleEl.title = '';
        metaEl.innerHTML = looksLikeSearch
          ? '<span>Usa clic o las flechas ↑ ↓ y Enter para seleccionar</span>'
          : `<span style="font-family: monospace;">Referencia: ${escapeHtml(trimmed.toUpperCase())}</span>`;
        if (stockBadgeEl) stockBadgeEl.innerHTML = '';
      } else {
        if (imgWrap) imgWrap.innerHTML = `<i class="ri-image-line" style="font-size: 1.2rem; color: var(--color-text-muted);"></i>`;
        titleEl.innerText = 'Busca por código de barras, SKU o nombre separado por comas';
        titleEl.title = '';
        metaEl.innerHTML = '<span>Ej: <code>pima, negro, L</code> · <code>10000000070403</code> · <code>1FRU05003101</code></span>';
        if (stockBadgeEl) stockBadgeEl.innerHTML = '';
      }
    };

    const hideDropdown = () => {
      if (searchDropdown) searchDropdown.style.display = 'none';
      highlightedIdx = -1;
    };

    const selectProductFromSearch = (prod, moveFocusToZona = false) => {
      if (!prod) return;
      selectedProduct = prod;
      selectedSku = String(prod.sku || '').trim().toUpperCase();
      skuInput.value = selectedSku;
      skuInput.style.borderColor = 'rgba(99, 102, 241, 0.5)';
      skuInput.style.fontWeight = '600';
      if (skuClearBtn) skuClearBtn.style.display = 'flex';
      updateCard(prod, selectedSku);
      hideDropdown();

      if (moveFocusToZona) {
        const zonaInput = document.getElementById('single-loc-zona');
        if (zonaInput) {
          zonaInput.focus();
          zonaInput.select();
        }
      }
    };

    const updateDropdownHighlight = () => {
      if (!searchDropdown) return;
      const items = searchDropdown.querySelectorAll('.single-loc-search-item');
      items.forEach((el, idx) => {
        const isActive = idx === highlightedIdx;
        el.style.background = isActive ? 'rgba(99, 102, 241, 0.12)' : '';
        if (isActive) {
          el.scrollIntoView({ block: 'nearest' });
        }
      });
    };

    const renderSearchDropdown = (rawQuery) => {
      if (isEdit || !searchDropdown) return;
      const selBodega = bodegaSelect ? bodegaSelect.value : initialBodega;
      const { results, tokens, strictSingleChar } = searchLocationProducts(productsCatalog, rawQuery, selBodega, warehouses);
      const maxShow = 45;
      currentMatches = results.slice(0, maxShow);
      highlightedIdx = currentMatches.length > 0 ? 0 : -1;

      if (productsCatalog.length === 0) {
        searchDropdown.innerHTML = `
          <div style="padding: 0.9rem 1rem; text-align: center; color: var(--color-text-muted); font-size: 0.8rem;">
            No hay catálogo cargado para <strong>${escapeHtml(targetCommerce)}</strong>. Puedes escribir el SKU directamente.
          </div>
        `;
        searchDropdown.style.display = 'block';
        return;
      }

      if (currentMatches.length === 0) {
        searchDropdown.innerHTML = `
          <div style="padding: 1rem; text-align: center; color: var(--color-text-muted); font-size: 0.82rem;">
            <i class="ri-search-eye-line" style="font-size: 1.35rem; display: block; margin-bottom: 0.3rem; opacity: 0.65;"></i>
            Sin coincidencias para <strong>"${escapeHtml(rawQuery)}"</strong>.<br>
            <span style="font-size: 0.74rem;">Prueba separando atributos por coma (ej: <em>polera, negro, M</em>) o escanea el código de barras.</span>
          </div>
        `;
        searchDropdown.style.display = 'block';
        return;
      }

      const headerInfo = tokens.length > 0
        ? `Mostrando ${currentMatches.length} de ${results.length} coincidencia${results.length === 1 ? '' : 's'} (↑↓ + Enter para seleccionar)`
        : `Catálogo de ${escapeHtml(targetCommerce)} · ${results.length} productos (ordenados por stock)`;

      const rowsHtml = currentMatches.map((entry, idx) => {
        const p = entry.product;
        const pSku = String(p.sku || '').trim();
        const bcs = entry.idx.barcodes.all;
        const extraBc = bcs.find(c => c.toUpperCase() !== pSku.toUpperCase()) || '';
        const existingHere = getProductLocationsInBodega(pSku, selBodega);
        const nameHtml = highlightLocationSearchTokens(p.name || pSku, tokens, strictSingleChar);
        const skuHtml = highlightLocationSearchTokens(pSku, tokens, false);
        const bcHtml = extraBc ? highlightLocationSearchTokens(extraBc, tokens, false) : '';

        return `
          <div class="single-loc-search-item" data-idx="${idx}" style="padding: 0.55rem 0.85rem; display: flex; align-items: center; gap: 0.65rem; cursor: pointer; border-bottom: 1px solid var(--color-border); transition: background 0.1s; ${idx === 0 ? 'background: rgba(99, 102, 241, 0.12);' : ''}">
            <div style="width: 34px; height: 34px; border-radius: 5px; border: 1px solid var(--color-border); background: var(--color-bg); overflow: hidden; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
              ${p.image_url
                ? `<img src="${escapeHtml(p.image_url)}" style="width: 100%; height: 100%; object-fit: cover;" onerror="this.onerror=null; this.src='img/no-image.png';">`
                : `<i class="ri-image-line" style="font-size: 1rem; color: var(--color-text-muted);"></i>`}
            </div>
            <div style="flex: 1; min-width: 0;">
              <div style="font-size: 0.82rem; font-weight: 600; color: var(--color-text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(p.name || pSku)}">
                ${nameHtml}
              </div>
              <div style="font-size: 0.71rem; color: var(--color-text-muted); margin-top: 0.12rem; display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center;">
                <span style="font-family: monospace; font-weight: 700; color: #4f46e5;">${skuHtml}</span>
                ${bcHtml ? `<span style="font-family: monospace;"><i class="ri-barcode-line"></i> ${bcHtml}</span>` : ''}
                ${entry.matchedBarcode ? `<span style="background: rgba(16, 185, 129, 0.12); color: #059669; font-weight: 700; padding: 0.02rem 0.32rem; border-radius: 3px; font-size: 0.66rem;">CBAR</span>` : ''}
                ${existingHere.length > 0 ? `<span style="color: #059669; font-weight: 600;"><i class="ri-map-pin-2-line"></i> ${escapeHtml(existingHere[0].espacio)}${existingHere[0].posicion ? ' › ' + escapeHtml(existingHere[0].posicion) : ''}${existingHere.length > 1 ? ` (+${existingHere.length - 1})` : ''}</span>` : ''}
              </div>
            </div>
            <div style="flex-shrink: 0; text-align: right;">
              <span style="font-size: 0.72rem; font-weight: 700; padding: 0.15rem 0.45rem; border-radius: 5px; ${entry.effStock > 0 ? 'background: rgba(16, 185, 129, 0.12); color: #059669;' : 'background: rgba(156, 163, 175, 0.12); color: var(--color-text-muted);'}">
                ${entry.effStock} u.
              </span>
            </div>
          </div>
        `;
      }).join('');

      searchDropdown.innerHTML = `
        <div style="position: sticky; top: 0; z-index: 2; padding: 0.4rem 0.85rem; background: var(--color-bg); border-bottom: 1px solid var(--color-border); font-size: 0.7rem; font-weight: 600; color: var(--color-text-muted); display: flex; justify-content: space-between; align-items: center;">
          <span>${headerInfo}</span>
        </div>
        ${rowsHtml}
      `;
      searchDropdown.style.display = 'block';
    };

    updateCard(selectedProduct, selectedSku);

    if (!isEdit) {
      skuInput.addEventListener('focus', () => {
        renderSearchDropdown(skuInput.value);
      });

      skuInput.addEventListener('input', (e) => {
        const val = e.target.value;
        if (skuClearBtn) skuClearBtn.style.display = val ? 'flex' : 'none';
        const exact = findExactLocationProduct(productsCatalog, val);
        selectedProduct = exact?.product || null;
        selectedSku = selectedProduct ? String(selectedProduct.sku || '').trim().toUpperCase() : '';
        skuInput.style.borderColor = selectedProduct ? 'rgba(99, 102, 241, 0.5)' : 'var(--color-border)';
        updateCard(selectedProduct, val);
        renderSearchDropdown(val);
      });

      skuInput.addEventListener('keydown', (e) => {
        if (!searchDropdown) return;
        const isOpen = searchDropdown.style.display === 'block';

        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!isOpen) {
            renderSearchDropdown(skuInput.value);
          } else if (currentMatches.length > 0) {
            highlightedIdx = (highlightedIdx + 1) % currentMatches.length;
            updateDropdownHighlight();
          }
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (isOpen && currentMatches.length > 0) {
            highlightedIdx = highlightedIdx <= 0 ? currentMatches.length - 1 : highlightedIdx - 1;
            updateDropdownHighlight();
          }
        } else if (e.key === 'Escape') {
          if (isOpen) {
            e.preventDefault();
            e.stopPropagation();
            hideDropdown();
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const exact = findExactLocationProduct(productsCatalog, skuInput.value);
          if (exact?.product) {
            selectProductFromSearch(exact.product, true);
            return;
          }
          if (isOpen && currentMatches.length > 0) {
            const pick = currentMatches[highlightedIdx >= 0 ? highlightedIdx : 0];
            if (pick?.product) {
              selectProductFromSearch(pick.product, true);
              return;
            }
          }
          // Si no hubo coincidencia pero escribió un código simple, pasar a Zona
          const zonaInput = document.getElementById('single-loc-zona');
          if (zonaInput && skuInput.value.trim()) zonaInput.focus();
        }
      });

      if (searchDropdown) {
        searchDropdown.addEventListener('mousedown', (e) => {
          const itemEl = e.target.closest('.single-loc-search-item');
          if (!itemEl) return;
          e.preventDefault();
          const idx = Number(itemEl.getAttribute('data-idx'));
          const picked = currentMatches[idx];
          if (picked?.product) {
            selectProductFromSearch(picked.product, true);
          }
        });
        searchDropdown.addEventListener('mousemove', (e) => {
          const itemEl = e.target.closest('.single-loc-search-item');
          if (!itemEl) return;
          const idx = Number(itemEl.getAttribute('data-idx'));
          if (!Number.isNaN(idx) && idx !== highlightedIdx) {
            highlightedIdx = idx;
            updateDropdownHighlight();
          }
        });
      }

      if (skuClearBtn) {
        skuClearBtn.addEventListener('click', () => {
          selectedProduct = null;
          selectedSku = '';
          skuInput.value = '';
          skuInput.style.borderColor = 'var(--color-border)';
          skuClearBtn.style.display = 'none';
          updateCard(null, '');
          skuInput.focus();
          renderSearchDropdown('');
        });
      }

      // Cerrar dropdown si se hace clic fuera del buscador
      modal.addEventListener('mousedown', (e) => {
        if (!searchDropdown || searchDropdown.style.display !== 'block') return;
        if (!e.target.closest('#single-loc-search-dropdown') && e.target !== skuInput && !e.target.closest('#single-loc-sku-clear')) {
          hideDropdown();
        }
      });
    }

    if (bodegaSelect) {
      bodegaSelect.addEventListener('change', () => {
        updateCard(selectedProduct, skuInput.value);
        if (searchDropdown && searchDropdown.style.display === 'block') {
          renderSearchDropdown(skuInput.value);
        }
        expandEspacios = false;
        expandPosiciones = false;
        renderZonaPills();
        renderEspacioPills();
        renderPosicionPills();
      });
    }

    // =========================================================================
    // PÍLDORAS DE USO RÁPIDO PARA ZONA, ESPACIO Y POSICIÓN (CON POSICIONES PRE-CREADAS)
    // =========================================================================
    const zonaInputEl = document.getElementById('single-loc-zona');
    const espacioInputEl = document.getElementById('single-loc-espacio');
    const posicionInputEl = document.getElementById('single-loc-posicion');
    const zonaPillsBox = document.getElementById('single-loc-zona-pills');
    const espacioPillsBox = document.getElementById('single-loc-espacio-pills');
    const posicionPillsBox = document.getElementById('single-loc-posicion-pills');
    const posicionAlertBox = document.getElementById('single-loc-posicion-alert');
    const posicionMetaBadge = document.getElementById('single-loc-pos-meta-badge');
    const openPosConfigBtn = document.getElementById('single-loc-open-pos-config');
    const zonasDatalist = document.getElementById('zonas-suggest-datalist');
    const espaciosDatalist = document.getElementById('espacios-suggest-datalist');
    const posicionDatalist = document.getElementById('posicion-suggest-datalist');

    let expandEspacios = false;
    let expandPosiciones = false;

    const getCurrentPosStatus = () => {
      if (!posConfig || !posConfig.enabled) return null;
      return computePrecreatedPositionsStatus(allLocations, posConfig, {
        bodega: bodegaSelect ? bodegaSelect.value : initialBodega,
        zona: zonaInputEl ? zonaInputEl.value : '',
        espacio: espacioInputEl ? espacioInputEl.value : '',
        excludeLocationId: existingLoc?.id || null
      });
    };

    const renderZonaPills = () => {
      if (!zonaPillsBox || !zonaInputEl) return;
      const selBodega = bodegaSelect ? bodegaSelect.value : initialBodega;
      const curZonaNorm = stripLocationAccentsLower(zonaInputEl.value);
      const zonas = computeFrequentZonas(allLocations, selBodega);

      if (zonasDatalist) {
        const mergedZ = [...new Set([...zonas.map(z => z.label), 'Salón', 'Subterráneo', 'Altillo', 'Exterior', 'Escala'])];
        zonasDatalist.innerHTML = mergedZ.map(z => `<option value="${escapeHtml(z)}">`).join('');
      }

      const shown = zonas.slice(0, 8);
      const isFallback = shown.length > 0 && shown[0].isFallback;
      zonaPillsBox.innerHTML = `
        <div class="loc-quick-pills-header">
          <span><i class="ri-flashlight-line" style="color: #9333ea;"></i> ${isFallback ? 'Zonas sugeridas:' : 'Zonas más usadas:'}</span>
        </div>
        <div class="loc-quick-pills-wrap">
          ${shown.map(z => {
            const isSel = curZonaNorm && z.key === curZonaNorm;
            return `
              <button type="button" class="loc-quick-pill is-zona ${isSel ? 'is-selected' : ''}" data-zona="${escapeHtml(z.label)}" title="Usar zona ${escapeHtml(z.label)}${z.count > 0 ? ` (${z.count} productos)` : ''}">
                <span>${escapeHtml(z.label)}</span>
                ${z.count > 0 ? `<span class="loc-quick-pill-count">${z.count}</span>` : ''}
              </button>
            `;
          }).join('')}
        </div>
      `;
    };

    const renderEspacioPills = () => {
      if (!espacioPillsBox || !espacioInputEl) return;
      const selBodega = bodegaSelect ? bodegaSelect.value : initialBodega;
      const curZona = zonaInputEl ? zonaInputEl.value.trim() : '';
      const curEspNorm = stripLocationAccentsLower(espacioInputEl.value);
      const { scopedToZona, items } = computeFrequentEspacios(allLocations, selBodega, curZona);

      if (espaciosDatalist) {
        const mergedE = [...new Set([...items.map(e => e.label), 'ESTANTE 1', 'ESTANTE 2', 'ESTANTE 3', 'Mesón Principal'])];
        espaciosDatalist.innerHTML = mergedE.map(e => `<option value="${escapeHtml(e)}">`).join('');
      }

      const maxInitial = 10;
      const shown = expandEspacios ? items : items.slice(0, maxInitial);
      const hasMore = items.length > maxInitial;
      const isFallback = shown.length > 0 && shown[0].isFallback;
      const headerTxt = isFallback
        ? 'Espacios sugeridos:'
        : (scopedToZona && curZona ? `Más usados en ${escapeHtml(curZona)}:` : 'Espacios más usados:');

      espacioPillsBox.innerHTML = `
        <div class="loc-quick-pills-header">
          <span><i class="ri-flashlight-line" style="color: #0284c7;"></i> ${headerTxt}</span>
          ${hasMore ? `<span>${items.length} espacios</span>` : ''}
        </div>
        <div class="loc-quick-pills-wrap ${expandEspacios ? 'is-expanded' : ''}">
          ${shown.map(e => {
            const isSel = curEspNorm && e.key === curEspNorm;
            return `
              <button type="button" class="loc-quick-pill is-espacio ${isSel ? 'is-selected' : ''}" data-espacio="${escapeHtml(e.label)}" data-dom-zona="${escapeHtml(e.dominantZona || '')}" title="Usar espacio ${escapeHtml(e.label)}${e.count > 0 ? ` (${e.count} productos)` : ''}">
                <span>${escapeHtml(e.label)}</span>
                ${e.count > 0 ? `<span class="loc-quick-pill-count">${e.count}</span>` : ''}
              </button>
            `;
          }).join('')}
          ${hasMore ? `
            <button type="button" class="loc-quick-pill loc-quick-pill-more" data-toggle-espacios="1">
              ${expandEspacios ? 'Mostrar menos' : `+ Ver todos (${items.length})`}
            </button>
          ` : ''}
        </div>
      `;
    };

    const renderPosicionPills = () => {
      if (!posicionPillsBox || !posicionInputEl) return;
      const selBodega = bodegaSelect ? bodegaSelect.value : initialBodega;
      const curZona = zonaInputEl ? zonaInputEl.value.trim() : '';
      const curEspacio = espacioInputEl ? espacioInputEl.value.trim() : '';
      const curPosRaw = posicionInputEl.value;
      const curPosTrim = curPosRaw.trim();
      const curPosNorm = stripLocationAccentsLower(curPosTrim);

      if (posicionAlertBox) posicionAlertBox.innerHTML = '';
      posicionInputEl.style.borderColor = 'var(--color-border)';

      // MODO 1: COMERCIO CON POSICIONES PRE-CREADAS ACTIVAS
      if (posConfig && posConfig.enabled) {
        const needsEspacio = posConfig.scope === 'espacio' && (!curZona || !curEspacio);
        const status = getCurrentPosStatus();
        const totalSlots = status ? status.totalCount : 0;

        if (needsEspacio) {
          if (posicionMetaBadge) {
            posicionMetaBadge.innerHTML = `<span style="background: rgba(99, 102, 241, 0.12); color: #6366f1; padding: 0.06rem 0.42rem; border-radius: 9999px; font-size: 0.69rem; font-weight: 700;">${totalSlots} pre-creadas / espacio</span>`;
          }
          posicionPillsBox.innerHTML = `
            <div class="loc-quick-pills-header">
              <span><i class="ri-information-line" style="color: #6366f1;"></i> Selecciona <strong>Zona</strong> y <strong>Espacio</strong> para ver qué posiciones están vacías en ese espacio.</span>
            </div>
          `;
          return;
        }

        if (posConfig.exclusive) {
          const avail = status.availableSlots;
          const freeCount = status.availableCount;

          if (posicionMetaBadge) {
            const badgeStyle = freeCount > 0
              ? 'background: rgba(16, 185, 129, 0.12); color: #059669;'
              : 'background: rgba(239, 68, 68, 0.12); color: #dc2626;';
            posicionMetaBadge.innerHTML = `<span style="${badgeStyle} padding: 0.06rem 0.44rem; border-radius: 9999px; font-size: 0.69rem; font-weight: 700;">${freeCount} vacías / ${totalSlots} · Exclusivas</span>`;
          }

          if (posicionDatalist) {
            posicionDatalist.innerHTML = avail.slice(0, 300).map(s => `<option value="${escapeHtml(s.label)}">`).join('');
          }

          // Validación en tiempo real de ocupación
          if (curPosTrim) {
            const conflicts = findOccupiedPositionConflicts(curPosTrim, posConfig, status);
            if (conflicts.length > 0) {
              const conflictDesc = conflicts.map(c => {
                const holder = c.records[0];
                const extra = c.records.length > 1 ? ` (+${c.records.length - 1})` : '';
                const locPath = [holder?.zona, holder?.espacio, holder?.posicion].filter(Boolean).join(' › ');
                return `<strong>${escapeHtml(c.slot?.label || curPosTrim)}</strong> (ocupada por <code>${escapeHtml(holder?.sku || 'otro producto')}</code>${extra}${locPath ? ` en ${escapeHtml(locPath)}` : ''})`;
              }).join('; ');
              posicionInputEl.style.borderColor = '#ef4444';
              if (posicionAlertBox) {
                posicionAlertBox.innerHTML = `
                  <div class="loc-pos-status-alert is-error">
                    <i class="ri-error-warning-fill" style="font-size: 0.95rem; flex-shrink: 0; margin-top: 1px;"></i>
                    <span>No disponible: ${conflictDesc}. Selecciona una posición vacía abajo.</span>
                  </div>
                `;
              }
            } else {
              const matchedKeys = extractMatchedSlotKeysFromPosicion(curPosTrim, posConfig, status.matcher);
              if (matchedKeys.length > 0) {
                const labels = matchedKeys.map(k => status.matcher.keyToSlot.get(k)?.label).filter(Boolean).join(', ');
                posicionInputEl.style.borderColor = '#10b981';
                if (posicionAlertBox) {
                  posicionAlertBox.innerHTML = `
                    <div class="loc-pos-status-alert is-ok">
                      <i class="ri-checkbox-circle-fill" style="font-size: 0.95rem; flex-shrink: 0; margin-top: 1px;"></i>
                      <span><strong>${escapeHtml(labels)}</strong> está vacía y disponible para asignar.</span>
                    </div>
                  `;
                }
              }
            }
          }

          // Filtrar píldoras vacías según lo escrito en el campo (si no es coincidencia exacta ya seleccionada)
          const exactSelectedFree = avail.some(s => s.key === curPosNorm);
          let filteredAvail = avail;
          let isFilteredByQuery = false;
          if (curPosNorm && !exactSelectedFree) {
            const byQuery = avail.filter(s =>
              s.key.includes(curPosNorm) ||
              (s.num !== null && String(s.num).includes(curPosNorm))
            );
            if (byQuery.length > 0) {
              filteredAvail = byQuery;
              isFilteredByQuery = true;
            }
          }

          const maxInitial = 14;
          const shown = expandPosiciones ? filteredAvail : filteredAvail.slice(0, maxInitial);
          const hasMore = filteredAvail.length > maxInitial;

          if (avail.length === 0) {
            posicionPillsBox.innerHTML = `
              <div class="loc-pos-status-alert is-error" style="margin-top: 0;">
                <i class="ri-inbox-unarchive-line" style="font-size: 0.95rem;"></i>
                <span>Todas las ${totalSlots} posiciones pre-creadas están ocupadas. Amplía el rango en <strong>Configurar posiciones</strong> o libera una posición.</span>
              </div>
            `;
            return;
          }

          const headerTxt = isFilteredByQuery
            ? `Vacías que coinciden con "${escapeHtml(curPosTrim)}" (${filteredAvail.length}):`
            : `Sugerencias vacías disponibles (${posConfig.scope === 'espacio' ? `en ${escapeHtml(curEspacio)}` : `en ${escapeHtml(selBodega)}`}):`;

          posicionPillsBox.innerHTML = `
            <div class="loc-quick-pills-header">
              <span><i class="ri-checkbox-blank-circle-line" style="color: #10b981;"></i> ${headerTxt}</span>
              <span>${status.occupiedCount} ocupadas · ${freeCount} vacías</span>
            </div>
            <div class="loc-quick-pills-wrap ${expandPosiciones ? 'is-expanded' : ''}">
              ${shown.map(s => {
                const isSel = curPosNorm && s.key === curPosNorm;
                return `
                  <button type="button" class="loc-quick-pill is-pos-free ${isSel ? 'is-selected' : ''}" data-posicion="${escapeHtml(s.label)}" title="Asignar posición vacía ${escapeHtml(s.label)}">
                    <span>${escapeHtml(s.label)}</span>
                  </button>
                `;
              }).join('')}
              ${hasMore ? `
                <button type="button" class="loc-quick-pill loc-quick-pill-more" data-toggle-posiciones="1">
                  ${expandPosiciones ? 'Mostrar menos' : `+ Ver todas las vacías (${filteredAvail.length})`}
                </button>
              ` : ''}
            </div>
          `;
          return;
        }

        // Posiciones pre-creadas COMPARTIBLES (exclusive === false)
        if (posicionMetaBadge) {
          posicionMetaBadge.innerHTML = `<span style="background: rgba(99, 102, 241, 0.12); color: #6366f1; padding: 0.06rem 0.44rem; border-radius: 9999px; font-size: 0.69rem; font-weight: 700;">${totalSlots} pre-creadas · Compartibles</span>`;
        }
        if (posicionDatalist) {
          posicionDatalist.innerHTML = status.slots.slice(0, 300).map(s => `<option value="${escapeHtml(s.label)}">`).join('');
        }

        const exactSelectedSlot = status.slots.some(s => s.key === curPosNorm);
        let list = status.slots;
        if (curPosNorm && !exactSelectedSlot) {
          const byQuery = status.slots.filter(s => s.key.includes(curPosNorm) || (s.num !== null && String(s.num).includes(curPosNorm)));
          if (byQuery.length > 0) list = byQuery;
        }

        const maxInitial = 14;
        const shown = expandPosiciones ? list : list.slice(0, maxInitial);
        const hasMore = list.length > maxInitial;

        posicionPillsBox.innerHTML = `
          <div class="loc-quick-pills-header">
            <span><i class="ri-grid-line" style="color: #6366f1;"></i> Posiciones pre-creadas (${status.availableCount} vacías):</span>
          </div>
          <div class="loc-quick-pills-wrap ${expandPosiciones ? 'is-expanded' : ''}">
            ${shown.map(s => {
              const occCount = (status.occupiedMap.get(s.key) || []).length;
              const isSel = curPosNorm && s.key === curPosNorm;
              const cls = occCount === 0 ? 'is-pos-free' : 'is-pos-used';
              return `
                <button type="button" class="loc-quick-pill ${cls} ${isSel ? 'is-selected' : ''}" data-posicion="${escapeHtml(s.label)}" title="${escapeHtml(s.label)}${occCount > 0 ? ` (${occCount} productos actualmente)` : ' (vacía)'}">
                  <span>${escapeHtml(s.label)}</span>
                  ${occCount > 0 ? `<span class="loc-quick-pill-count">${occCount}</span>` : ''}
                </button>
              `;
            }).join('')}
            ${hasMore ? `
              <button type="button" class="loc-quick-pill loc-quick-pill-more" data-toggle-posiciones="1">
                ${expandPosiciones ? 'Mostrar menos' : `+ Ver todas (${list.length})`}
              </button>
            ` : ''}
          </div>
        `;
        return;
      }

      // MODO 2: SIN POSICIONES PRE-CREADAS (SUGERIR MÁS USADAS)
      if (posicionMetaBadge) {
        posicionMetaBadge.innerHTML = `<small style="color: var(--color-text-muted); font-weight: normal;">(Opcional, personalizable)</small>`;
      }

      const { scopedLabel, items } = computeFrequentPosiciones(allLocations, selBodega, curZona, curEspacio);
      if (posicionDatalist) {
        const mergedP = [...new Set([...items.map(p => p.label), 'Nivel 1', 'Nivel 2', 'Nivel 3', 'Bandeja 1', 'PISO'])];
        posicionDatalist.innerHTML = mergedP.map(p => `<option value="${escapeHtml(p)}">`).join('');
      }

      if (items.length === 0) {
        posicionPillsBox.innerHTML = `
          <div class="loc-quick-pills-header">
            <span><i class="ri-lightbulb-line" style="color: #d97706;"></i> Puedes pre-crear posiciones numeradas (ej: Caja 1 a 300) usando <strong>Configurar posiciones</strong>.</span>
          </div>
        `;
        return;
      }

      const maxInitial = 12;
      const shown = expandPosiciones ? items : items.slice(0, maxInitial);
      const hasMore = items.length > maxInitial;

      posicionPillsBox.innerHTML = `
        <div class="loc-quick-pills-header">
          <span><i class="ri-flashlight-line" style="color: #d97706;"></i> Posiciones más usadas ${escapeHtml(scopedLabel)}:</span>
          ${hasMore ? `<span>${items.length} posiciones</span>` : ''}
        </div>
        <div class="loc-quick-pills-wrap ${expandPosiciones ? 'is-expanded' : ''}">
          ${shown.map(p => {
            const isSel = curPosNorm && p.key === curPosNorm;
            return `
              <button type="button" class="loc-quick-pill is-pos-used ${isSel ? 'is-selected' : ''}" data-posicion="${escapeHtml(p.label)}" title="Usar posición ${escapeHtml(p.label)} (${p.count} productos)">
                <span>${escapeHtml(p.label)}</span>
                <span class="loc-quick-pill-count">${p.count}</span>
              </button>
            `;
          }).join('')}
          ${hasMore ? `
            <button type="button" class="loc-quick-pill loc-quick-pill-more" data-toggle-posiciones="1">
              ${expandPosiciones ? 'Mostrar menos' : `+ Ver todas (${items.length})`}
            </button>
          ` : ''}
        </div>
      `;
    };

    // Delegación de clics en píldoras rápidas
    if (zonaPillsBox) {
      zonaPillsBox.addEventListener('click', (e) => {
        const pill = e.target.closest('[data-zona]');
        if (!pill || !zonaInputEl) return;
        zonaInputEl.value = pill.getAttribute('data-zona') || '';
        expandEspacios = false;
        renderZonaPills();
        renderEspacioPills();
        renderPosicionPills();
        if (espacioInputEl && !espacioInputEl.value.trim()) espacioInputEl.focus();
      });
    }

    if (espacioPillsBox) {
      espacioPillsBox.addEventListener('click', (e) => {
        if (e.target.closest('[data-toggle-espacios]')) {
          expandEspacios = !expandEspacios;
          renderEspacioPills();
          return;
        }
        const pill = e.target.closest('[data-espacio]');
        if (!pill || !espacioInputEl) return;
        espacioInputEl.value = pill.getAttribute('data-espacio') || '';
        const domZona = pill.getAttribute('data-dom-zona') || '';
        if (zonaInputEl && !zonaInputEl.value.trim() && domZona) {
          zonaInputEl.value = domZona;
          renderZonaPills();
        }
        renderEspacioPills();
        renderPosicionPills();
        if (posicionInputEl && !posicionInputEl.value.trim()) posicionInputEl.focus();
      });
    }

    if (posicionPillsBox) {
      posicionPillsBox.addEventListener('click', (e) => {
        if (e.target.closest('[data-toggle-posiciones]')) {
          expandPosiciones = !expandPosiciones;
          renderPosicionPills();
          return;
        }
        const pill = e.target.closest('[data-posicion]');
        if (!pill || !posicionInputEl) return;
        posicionInputEl.value = pill.getAttribute('data-posicion') || '';
        renderPosicionPills();
      });
    }

    if (zonaInputEl) {
      zonaInputEl.addEventListener('input', () => {
        expandEspacios = false;
        renderZonaPills();
        renderEspacioPills();
        renderPosicionPills();
      });
    }

    if (espacioInputEl) {
      espacioInputEl.addEventListener('input', () => {
        renderEspacioPills();
        renderPosicionPills();
      });
    }

    if (posicionInputEl) {
      posicionInputEl.addEventListener('input', () => {
        renderPosicionPills();
      });
    }

    if (openPosConfigBtn) {
      openPosConfigBtn.addEventListener('click', () => {
        if (typeof window.openLocationPositionsConfigModal === 'function') {
          window.openLocationPositionsConfigModal(targetCommerce, (updatedCfg) => {
            posConfig = updatedCfg;
            expandPosiciones = false;
            renderPosicionPills();
          });
        }
      });
    }

    // Render inicial de píldoras rápidas
    renderZonaPills();
    renderEspacioPills();
    renderPosicionPills();

    // Foco inicial inteligente: si ya viene con SKU ir directo a Zona, si no enfocar el buscador
    setTimeout(() => {
      if (initialSku) {
        if (zonaInputEl) zonaInputEl.focus();
      } else {
        skuInput.focus();
      }
    }, 80);

    saveBtn.addEventListener('click', async () => {
      const rawInput = skuInput.value.trim();
      const exactMatch = selectedProduct
        ? { product: selectedProduct, matchType: 'selected' }
        : findExactLocationProduct(productsCatalog, rawInput);
      const pFound = exactMatch?.product || null;

      // Si escribió varias palabras o comas pero no eligió un producto de la lista, evitar guardar el texto de búsqueda como SKU
      if (!pFound && /[\s,;]/.test(rawInput)) {
        const { results } = searchLocationProducts(productsCatalog, rawInput, bodegaSelect ? bodegaSelect.value : initialBodega, warehouses);
        if (results.length === 1) {
          selectProductFromSearch(results[0].product, false);
        } else {
          alert('Selecciona un producto de la lista de resultados antes de guardar.');
          skuInput.focus();
          renderSearchDropdown(rawInput);
          return;
        }
      }

      const resolvedProduct = pFound || selectedProduct;
      const sku = resolvedProduct
        ? String(resolvedProduct.sku || '').trim().toUpperCase()
        : rawInput.toUpperCase();

      const bodegaNombre = document.getElementById('single-loc-bodega').value;
      const zona = document.getElementById('single-loc-zona').value.trim();
      const espacio = document.getElementById('single-loc-espacio').value.trim();
      const posicion = document.getElementById('single-loc-posicion').value.trim();

      if (!sku) {
        alert('Por favor busca y selecciona un producto o ingresa un SKU.');
        skuInput.focus();
        return;
      }
      if (!zona) {
        alert('Por favor ingresa la Zona (ej: Salón).');
        document.getElementById('single-loc-zona').focus();
        return;
      }
      if (!espacio) {
        alert('Por favor ingresa el Espacio (ej: Estante 1).');
        document.getElementById('single-loc-espacio').focus();
        return;
      }

      // Guard de exclusividad para posiciones pre-creadas (no permitir asignar una caja/posición ya ocupada)
      if (posConfig && posConfig.enabled && posConfig.exclusive && posicion) {
        const currentStatus = computePrecreatedPositionsStatus(allLocations, posConfig, {
          bodega: bodegaNombre,
          zona,
          espacio,
          excludeLocationId: existingLoc?.id || null
        });
        const conflicts = findOccupiedPositionConflicts(posicion, posConfig, currentStatus);
        if (conflicts.length > 0) {
          renderPosicionPills();
          const first = conflicts[0];
          const holder = first.records[0];
          const holderPath = [holder?.zona, holder?.espacio, holder?.posicion].filter(Boolean).join(' › ');
          const msg = `La posición "${first.slot?.label || posicion}" ya está ocupada por ${holder?.sku || 'otro producto'}${holderPath ? ` (${holderPath})` : ''}.\n\nPara ${targetCommerce} las posiciones son exclusivas. Elige una posición vacía disponible.`;
          if (typeof Swal !== 'undefined') {
            Swal.fire({ icon: 'warning', title: 'Posición ya ocupada', text: msg });
          } else {
            alert(msg);
          }
          if (posicionInputEl) {
            posicionInputEl.focus();
            posicionInputEl.select();
          }
          return;
        }
      }

      saveBtn.disabled = true;
      saveBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Guardando...';

      const wh = warehouses.find(w => normalizeBodegaName(w.name) === normalizeBodegaName(bodegaNombre));
      const selectedBoxStatus = normalizeLocationBoxStatus({
        box_status: document.getElementById('single-loc-box-status')?.value || initialBoxStatus
      });
      const nowIso = new Date().toISOString();
      const statusChanged = !existingLoc || normalizeLocationBoxStatus(existingLoc) !== selectedBoxStatus;

      const payload = {
        ...(existingLoc?.id ? { id: existingLoc.id } : {}),
        product_id: resolvedProduct?.id || existingLoc?.product_id || null,
        sku: sku,
        comercio: resolvedProduct?.comercio || existingLoc?.comercio || targetCommerce || null,
        warehouse_id: wh?.id || existingLoc?.warehouse_id || null,
        bodega_nombre: bodegaNombre,
        zona: zona,
        espacio: espacio,
        posicion: posicion,
        stock: 1,
        box_status: selectedBoxStatus,
        is_zero_stock: selectedBoxStatus === 'inactiva',
        status_updated_by: statusChanged ? getWmsCurrentOperatorLabel() : (existingLoc?.status_updated_by || null),
        status_updated_at: statusChanged ? nowIso : (existingLoc?.status_updated_at || null),
        updated_at: nowIso
      };

      try {
        await saveProductLocation(payload);
        modal.remove();

        if (typeof Swal !== 'undefined') {
          Swal.fire({
            icon: 'success',
            title: '¡Ubicación Asignada!',
            text: `Se guardó la ubicación física de ${sku} en ${bodegaNombre} (${zona} ➔ ${espacio}).`,
            timer: 2000,
            showConfirmButton: false
          });
        }

        // Recargar ubicaciones y refrescar vista
        await loadProductLocations({ comercio: targetCommerce });
        const container = document.getElementById('admin-inv-tab-content');
        if (container) {
          renderLocationsWorkspace(container);
        }
        if (typeof onSavedCallback === 'function') {
          await onSavedCallback(payload);
        }
      } catch (err) {
        alert('Error al guardar: ' + err.message);
        saveBtn.disabled = false;
        saveBtn.innerHTML = '<i class="ri-save-line"></i> Guardar Ubicación';
      }
    });

  } catch (modalErr) {
    console.error('Error abriendo modal de ubicación:', modalErr);
    alert('No se pudo abrir el formulario de asignación: ' + modalErr.message);
  }
};

/**
 * Modal de configuración de posiciones pre-creadas por comercio
 * (ej: Cajas 1..300 exclusivas en BACK IN TIME, bandejas 1..28, listas personalizadas, etc.)
 */
window.openLocationPositionsConfigModal = async function(targetCommerce = '', onSavedCallback = null) {
  const commerce = targetCommerce || window.locationsState.activeCommerce || '';
  if (!commerce) {
    alert('Selecciona primero un comercio para configurar sus posiciones.');
    return;
  }

  const existing = document.getElementById('modal-location-positions-config');
  if (existing) existing.remove();

  const cfg = await loadLocationsPositionsConfig(commerce);
  const allLocations = Array.isArray(window.locationsState.locations) ? window.locationsState.locations : [];
  const previewBodega = (window.locationsState.activeBodega && window.locationsState.activeBodega !== 'ALL')
    ? window.locationsState.activeBodega
    : (window.locationsState.warehouses?.[0]?.name || 'Matriz Ñuñoa');

  const modal = document.createElement('div');
  modal.id = 'modal-location-positions-config';
  modal.className = 'modal-overlay active';
  modal.style.cssText = 'display:flex; position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:100020; opacity:1; pointer-events:auto; visibility:visible; align-items:center; justify-content:center; padding:1rem;';

  modal.innerHTML = `
    <div style="background: var(--color-surface); width: 100%; max-width: 600px; border-radius: var(--radius-lg); border: 1px solid var(--color-border); box-shadow: var(--shadow-xl); overflow: hidden; display: flex; flex-direction: column;">
      
      <!-- HEADER -->
      <div style="padding: 1rem 1.35rem; border-bottom: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center;">
        <div>
          <h3 style="margin: 0; font-size: 1.05rem; font-weight: 700; color: var(--color-text-main); display: flex; align-items: center; gap: 0.45rem;">
            <i class="ri-settings-3-line" style="color: #6366f1;"></i>
            Posiciones Pre-creadas por Comercio
          </h3>
          <p style="margin: 0.18rem 0 0 0; font-size: 0.77rem; color: var(--color-text-muted);">
            Comercio: <strong>${escapeHtml(commerce)}</strong> · Define cajas, bandejas o casillas reutilizables o exclusivas.
          </p>
        </div>
        <button type="button" id="pos-cfg-close" style="background: none; border: none; font-size: 1.3rem; color: var(--color-text-muted); cursor: pointer;"><i class="ri-close-line"></i></button>
      </div>

      <!-- BODY -->
      <div style="padding: 1.2rem 1.35rem; display: flex; flex-direction: column; gap: 0.95rem; max-height: 76vh; overflow-y: auto;">

        <!-- TOGGLE PRINCIPAL -->
        <label style="display: flex; align-items: flex-start; gap: 0.65rem; padding: 0.75rem 0.9rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); cursor: pointer;">
          <input type="checkbox" id="pos-cfg-enabled" ${cfg.enabled ? 'checked' : ''} style="width: 17px; height: 17px; margin-top: 2px; accent-color: #6366f1; cursor: pointer;">
          <div>
            <div style="font-weight: 700; font-size: 0.86rem; color: var(--color-text-main);">Activar posiciones pre-creadas para ${escapeHtml(commerce)}</div>
            <div style="font-size: 0.75rem; color: var(--color-text-muted); margin-top: 0.12rem;">Al asignar una ubicación, se mostrarán píldoras rápidas con las posiciones configuradas (y solo las vacías si son exclusivas).</div>
          </div>
        </label>

        <!-- PANEL DE CONFIGURACIÓN -->
        <div id="pos-cfg-fields-panel" style="display: ${cfg.enabled ? 'flex' : 'none'}; flex-direction: column; gap: 0.9rem;">

          <!-- PLANTILLAS RÁPIDAS -->
          <div>
            <div style="font-size: 0.72rem; font-weight: 700; color: var(--color-text-muted); margin-bottom: 0.35rem; text-transform: uppercase; letter-spacing: 0.04em;">Plantillas rápidas:</div>
            <div style="display: flex; flex-wrap: wrap; gap: 0.35rem;">
              <button type="button" class="loc-quick-pill" data-preset="cajas300"><i class="ri-box-3-line" style="color:#6366f1;"></i> Cajas 1 a 300 (Exclusivas)</button>
              <button type="button" class="loc-quick-pill" data-preset="bandejas50"><i class="ri-inbox-line" style="color:#0284c7;"></i> Bandejas 1 a 50 (Exclusivas)</button>
              <button type="button" class="loc-quick-pill" data-preset="num28"><i class="ri-hashtag" style="color:#d97706;"></i> Números 1 a 28 (Compartibles)</button>
              <button type="button" class="loc-quick-pill" data-preset="niveles5"><i class="ri-stack-line" style="color:#10b981;"></i> Niveles 1 a 5 por Espacio</button>
            </div>
          </div>

          <!-- TIPO DE GENERACIÓN -->
          <div>
            <label style="font-size: 0.8rem; font-weight: 700; color: var(--color-text-main); display: block; margin-bottom: 0.35rem;">Tipo de posiciones</label>
            <select id="pos-cfg-mode" style="width: 100%; height: 36px; padding: 0 0.65rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.83rem; font-weight: 600;">
              <option value="range" ${cfg.mode === 'range' ? 'selected' : ''}>Rango numérico (ej: Caja 1 a Caja 300)</option>
              <option value="list" ${cfg.mode === 'list' ? 'selected' : ''}>Lista personalizada (ej: A1, A2, B1, PISO)</option>
              <option value="both" ${cfg.mode === 'both' ? 'selected' : ''}>Rango numérico + Lista adicional</option>
            </select>
          </div>

          <!-- CONFIGURACIÓN DE RANGO -->
          <div id="pos-cfg-range-box" style="display: ${cfg.mode === 'list' ? 'none' : 'grid'}; grid-template-columns: repeat(auto-fit, minmax(115px, 1fr)); gap: 0.65rem; padding: 0.8rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg);">
            <div>
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Prefijo</label>
              <input type="text" id="pos-cfg-prefix" value="${escapeHtml(cfg.prefix)}" placeholder="Ej: Caja " style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.83rem;">
            </div>
            <div>
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Desde</label>
              <input type="number" id="pos-cfg-start" min="0" max="99999" value="${cfg.start}" style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.83rem;">
            </div>
            <div>
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Hasta <small>(máx +2000)</small></label>
              <input type="number" id="pos-cfg-end" min="0" max="99999" value="${cfg.end}" style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.83rem;">
            </div>
            <div>
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Sufijo <small>(opc.)</small></label>
              <input type="text" id="pos-cfg-suffix" value="${escapeHtml(cfg.suffix || '')}" placeholder="Vacío" style="width: 100%; height: 34px; padding: 0 0.55rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.83rem;">
            </div>
            <div>
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Ceros izq.</label>
              <select id="pos-cfg-pad" style="width: 100%; height: 34px; padding: 0 0.45rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.8rem;">
                <option value="0" ${cfg.padLength === 0 ? 'selected' : ''}>Sin ceros (1)</option>
                <option value="2" ${cfg.padLength === 2 ? 'selected' : ''}>2 dígitos (01)</option>
                <option value="3" ${cfg.padLength === 3 ? 'selected' : ''}>3 dígitos (001)</option>
              </select>
            </div>
          </div>

          <!-- LISTA PERSONALIZADA -->
          <div id="pos-cfg-list-box" style="display: ${cfg.mode === 'range' ? 'none' : 'block'};">
            <label style="font-size: 0.78rem; font-weight: 700; color: var(--color-text-main); display: block; margin-bottom: 0.3rem;">Lista personalizada <small style="font-weight: normal; color: var(--color-text-muted);">(separada por comas o saltos de línea)</small></label>
            <textarea id="pos-cfg-custom-list" rows="3" placeholder="Ej: A1, A2, A3, PISO, MESÓN" style="width: 100%; padding: 0.55rem 0.7rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); font-size: 0.82rem; font-family: inherit; resize: vertical;">${escapeHtml((cfg.customList || []).join(', '))}</textarea>
          </div>

          <!-- REGLAS DE EXCLUSIVIDAD -->
          <div style="padding: 0.8rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); display: flex; flex-direction: column; gap: 0.65rem;">
            <label style="display: flex; align-items: flex-start; gap: 0.55rem; cursor: pointer;">
              <input type="checkbox" id="pos-cfg-exclusive" ${cfg.exclusive ? 'checked' : ''} style="width: 16px; height: 16px; margin-top: 2px; accent-color: #10b981; cursor: pointer;">
              <div>
                <div style="font-weight: 700; font-size: 0.83rem; color: var(--color-text-main);">Posiciones exclusivas (solo sugerir vacías y bloquear ocupadas)</div>
                <div style="font-size: 0.73rem; color: var(--color-text-muted); margin-top: 0.1rem;">Si una caja/posición ya tiene un producto asignado, no aparecerá disponible y el sistema impedirá reasignarla hasta que quede vacía.</div>
              </div>
            </label>

            <div id="pos-cfg-scope-wrap" style="display: ${cfg.exclusive ? 'block' : 'none'}; padding-left: 1.55rem;">
              <label style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); display: block; margin-bottom: 0.25rem;">Alcance de exclusividad</label>
              <select id="pos-cfg-scope" style="width: 100%; height: 34px; padding: 0 0.6rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); font-size: 0.81rem; font-weight: 600;">
                <option value="bodega" ${cfg.scope === 'bodega' ? 'selected' : ''}>Por Bodega (única en toda la bodega — ideal para cajas numeradas 1..300)</option>
                <option value="espacio" ${cfg.scope === 'espacio' ? 'selected' : ''}>Por Espacio (única dentro de cada Estante/Rack — ideal para Niveles 1..5)</option>
              </select>
            </div>
          </div>

          <!-- VISTA PREVIA EN TIEMPO REAL -->
          <div id="pos-cfg-preview-box" style="padding: 0.75rem 0.9rem; border-radius: var(--radius-md); border: 1px dashed rgba(99, 102, 241, 0.35); background: rgba(99, 102, 241, 0.05); font-size: 0.77rem;"></div>

        </div>

      </div>

      <!-- FOOTER -->
      <div style="padding: 0.9rem 1.35rem; border-top: 1px solid var(--color-border); display: flex; justify-content: flex-end; gap: 0.55rem;">
        <button type="button" id="pos-cfg-cancel" class="btn btn-outline" style="height: 36px; font-size: 0.83rem;">Cancelar</button>
        <button type="button" id="pos-cfg-save" class="btn btn-primary" style="height: 36px; font-size: 0.84rem; font-weight: 700; background: #6366f1; border-color: #6366f1;">
          <i class="ri-save-line"></i> Guardar Configuración
        </button>
      </div>

    </div>
  `;

  document.body.appendChild(modal);

  const closeModal = () => modal.remove();
  document.getElementById('pos-cfg-close').addEventListener('click', closeModal);
  document.getElementById('pos-cfg-cancel').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

  const enabledEl = document.getElementById('pos-cfg-enabled');
  const fieldsPanel = document.getElementById('pos-cfg-fields-panel');
  const modeEl = document.getElementById('pos-cfg-mode');
  const rangeBox = document.getElementById('pos-cfg-range-box');
  const listBox = document.getElementById('pos-cfg-list-box');
  const prefixEl = document.getElementById('pos-cfg-prefix');
  const startEl = document.getElementById('pos-cfg-start');
  const endEl = document.getElementById('pos-cfg-end');
  const suffixEl = document.getElementById('pos-cfg-suffix');
  const padEl = document.getElementById('pos-cfg-pad');
  const customListEl = document.getElementById('pos-cfg-custom-list');
  const exclusiveEl = document.getElementById('pos-cfg-exclusive');
  const scopeWrap = document.getElementById('pos-cfg-scope-wrap');
  const scopeEl = document.getElementById('pos-cfg-scope');
  const previewBox = document.getElementById('pos-cfg-preview-box');
  const saveBtn = document.getElementById('pos-cfg-save');

  const collectDraftConfig = () => normalizeLocationsPositionsConfig({
    enabled: enabledEl.checked,
    mode: modeEl.value,
    prefix: prefixEl.value,
    suffix: suffixEl.value,
    start: Number.parseInt(startEl.value, 10),
    end: Number.parseInt(endEl.value, 10),
    padLength: Number.parseInt(padEl.value, 10),
    customList: customListEl.value,
    exclusive: exclusiveEl.checked,
    scope: scopeEl.value
  }, commerce);

  const updatePreview = () => {
    fieldsPanel.style.display = enabledEl.checked ? 'flex' : 'none';
    rangeBox.style.display = modeEl.value === 'list' ? 'none' : 'grid';
    listBox.style.display = modeEl.value === 'range' ? 'none' : 'block';
    scopeWrap.style.display = exclusiveEl.checked ? 'block' : 'none';

    if (!enabledEl.checked) return;
    const draft = collectDraftConfig();
    const status = computePrecreatedPositionsStatus(allLocations, draft, { bodega: previewBodega });

    if (status.totalCount === 0) {
      previewBox.innerHTML = `<span style="color: #d97706; font-weight: 600;"><i class="ri-alert-line"></i> Define un rango o al menos una posición en la lista.</span>`;
      return;
    }

    const firstFew = status.slots.slice(0, 4).map(s => `<code>${escapeHtml(s.label)}</code>`).join(', ');
    const lastOne = status.slots.length > 4 ? ` … <code>${escapeHtml(status.slots[status.slots.length - 1].label)}</code>` : '';
    const freeSample = status.availableSlots.slice(0, 8).map(s =>
      `<span class="loc-quick-pill is-pos-free" style="cursor:default; height:22px; font-size:0.7rem;">${escapeHtml(s.label)}</span>`
    ).join('');

    const statsLine = draft.scope === 'espacio'
      ? `<strong>${status.totalCount}</strong> posiciones pre-creadas por cada espacio`
      : `<strong>${status.totalCount}</strong> posiciones · <span style="color:#d97706; font-weight:700;">${status.occupiedCount} ocupadas</span> · <span style="color:#059669; font-weight:700;">${status.availableCount} vacías</span> en <strong>${escapeHtml(previewBodega)}</strong>`;

    previewBox.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 0.45rem;">
        <div style="color: var(--color-text-main);"><i class="ri-eye-line" style="color:#6366f1;"></i> ${statsLine}</div>
        <div style="color: var(--color-text-muted); font-size: 0.74rem;">Formato generado: ${firstFew}${lastOne}</div>
        ${draft.scope === 'bodega' && draft.exclusive ? `
          <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; margin-top: 0.1rem;">
            <span style="font-size: 0.72rem; font-weight: 700; color: var(--color-text-muted);">Próximas vacías:</span>
            ${freeSample || '<span style="color:#ef4444; font-weight:600;">Ninguna vacía disponible</span>'}
          </div>
        ` : ''}
      </div>
    `;
  };

  // Presets de 1 clic
  modal.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = btn.getAttribute('data-preset');
      enabledEl.checked = true;
      if (p === 'cajas300') {
        modeEl.value = 'range';
        prefixEl.value = 'Caja ';
        suffixEl.value = '';
        startEl.value = 1;
        endEl.value = 300;
        padEl.value = 0;
        exclusiveEl.checked = true;
        scopeEl.value = 'bodega';
      } else if (p === 'bandejas50') {
        modeEl.value = 'range';
        prefixEl.value = 'Bandeja ';
        suffixEl.value = '';
        startEl.value = 1;
        endEl.value = 50;
        padEl.value = 0;
        exclusiveEl.checked = true;
        scopeEl.value = 'bodega';
      } else if (p === 'num28') {
        modeEl.value = 'range';
        prefixEl.value = '';
        suffixEl.value = '';
        startEl.value = 1;
        endEl.value = 28;
        padEl.value = 0;
        exclusiveEl.checked = false;
        scopeEl.value = 'espacio';
      } else if (p === 'niveles5') {
        modeEl.value = 'range';
        prefixEl.value = 'Nivel ';
        suffixEl.value = '';
        startEl.value = 1;
        endEl.value = 5;
        padEl.value = 0;
        exclusiveEl.checked = true;
        scopeEl.value = 'espacio';
      }
      updatePreview();
    });
  });

  [enabledEl, modeEl, prefixEl, startEl, endEl, suffixEl, padEl, customListEl, exclusiveEl, scopeEl].forEach(el => {
    el.addEventListener('input', updatePreview);
    el.addEventListener('change', updatePreview);
  });

  updatePreview();

  saveBtn.addEventListener('click', async () => {
    const draft = collectDraftConfig();
    if (draft.enabled && generatePrecreatedPositions(draft).length === 0) {
      alert('Define al menos una posición válida antes de guardar.');
      return;
    }

    saveBtn.disabled = true;
    saveBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Guardando...';
    try {
      const { config: savedCfg } = await saveLocationsPositionsConfig(commerce, draft);
      modal.remove();
      if (typeof Swal !== 'undefined') {
        Swal.fire({
          icon: 'success',
          title: 'Configuración Guardada',
          text: savedCfg.enabled
            ? `Posiciones pre-creadas actualizadas para ${commerce}.`
            : `Posiciones pre-creadas desactivadas para ${commerce}.`,
          timer: 1800,
          showConfirmButton: false
        });
      }
      if (typeof onSavedCallback === 'function') {
        await onSavedCallback(savedCfg);
      } else {
        const container = document.getElementById('admin-inv-tab-content');
        if (container && document.getElementById('locations-table-main')) {
          renderLocationsWorkspace(container);
        }
      }
    } catch (err) {
      alert('Error al guardar configuración: ' + err.message);
      saveBtn.disabled = false;
      saveBtn.innerHTML = '<i class="ri-save-line"></i> Guardar Configuración';
    }
  });
};

/**
 * Confirmación para eliminar una ubicación
 */
window.confirmDeleteLocation = async function(locationId) {
  if (!confirm('¿Estás seguro de que deseas eliminar esta ubicación física?')) return;
  try {
    await deleteProductLocation(locationId);
    await loadProductLocations({ comercio: window.locationsState.activeCommerce });
    const container = document.getElementById('admin-inv-tab-content');
    renderLocationsWorkspace(container);
  } catch (err) {
    alert('Error al eliminar: ' + err.message);
  }
};

/**
 * Descarga una planilla Excel de ejemplo contextualizada al comercio y bodega seleccionada
 */
window.downloadLocationsTemplate = function() {
  const { activeBodega, productsCatalog } = window.locationsState;
  const bodegaName = (activeBodega && activeBodega !== 'ALL') ? activeBodega : 'CDD La Reina';

  const headers = ['SKU', 'BODEGA', 'ZONA', 'ESPACIO', 'POSICION', 'STOCK'];
  
  // Usar SKUs reales del catálogo si existen
  const sampleSkus = productsCatalog.slice(0, 3).map(p => p.sku);
  if (sampleSkus.length < 3) sampleSkus.push('C0060', 'C0061', 'C0062');

  const sampleData = [
    headers,
    [sampleSkus[0], bodegaName, 'Salón', 'Estante 1', 'Nivel 4', 5],
    [sampleSkus[0], bodegaName, 'Subterráneo', 'Mesón Principal', 'Bandeja 1', 10],
    [sampleSkus[1], bodegaName, 'Salón', 'Estante 2', 'Nivel 2', 4],
    [sampleSkus[2] || 'C0062', bodegaName, 'Bodega Alta', 'Rack A', 'Nivel 1', 8]
  ];

  if (typeof XLSX !== 'undefined') {
    const ws = XLSX.utils.aoa_to_sheet(sampleData);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Ubicaciones');
    XLSX.writeFile(wb, `plantilla_ubicaciones_${bodegaName.replace(/\s+/g, '_').toLowerCase()}.xlsx`);
  } else {
    // Fallback a CSV
    const csvContent = sampleData.map(e => e.join(';')).join('\n');
    const blob = new Blob(['\ufeff' + csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `plantilla_ubicaciones_${bodegaName.replace(/\s+/g, '_').toLowerCase()}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
};

function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
