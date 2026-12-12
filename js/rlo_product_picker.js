import supabaseInstance from './supabase.js';

/**
 * WMS STOCKA - Selector Inteligente de Catálogo para Cambios y Devoluciones (Logística Inversa)
 *
 * Compartido entre Panel Admin (admin.html) y Portal Comercio (dashboard.html) y Gestor RMA.
 * Soporta:
 * - Búsqueda multipalabra en cualquier orden, sin tildes y tolerante a comas (ej: "negro, mujer, V")
 * - Búsqueda y selección instantánea (Enter) por SKU, CBAR Origen, CBAR WMS y códigos alternativos
 * - Filtros dinámicos en cascada por las variantes activas del comercio (con nombres y colores personalizados)
 * - Orden natural de tallas, filtro de stock disponible, miniaturas ampliables y resaltado de coincidencias
 */

const supabase = (supabaseInstance && typeof supabaseInstance.from === 'function')
  ? supabaseInstance
  : (window.supabaseClient && typeof window.supabaseClient.from === 'function' ? window.supabaseClient : supabaseInstance);

const RLO_VARIANT_DEFAULT_NAMING = {
  color: 'Color',
  talla: 'Talla',
  var1: 'Variable 1',
  var2: 'Variable 2'
};

const RLO_IGNORED_OPTION_KEYS = new Set([
  'color_bg', 'color_text', 'alternate_barcodes', 'barcodes', 'barcode', 'barcode_wms',
  'image', 'image_url', 'img', 'price', 'cost', 'weight', 'sku', 'id', 'alias', 'status',
  'length', 'width', 'height', 'volumen', 'updated_at', 'created_at',
  'send_alias_to_picker', 'send_barcode_to_picker', 'send_barcode_wms_to_picker', 'picking_match_strict'
]);

const RLO_COMMON_SIZES_SET = new Set([
  'XXXS', 'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', '3XL', '4XL', '5XL',
  'UNICA', 'ÚNICA', 'TU', 'TALLA UNICA', 'TALLA ÚNICA',
  '26', '27', '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '39',
  '40', '41', '42', '43', '44', '45', '46', '47', '48', '49', '50', '52', '54', '56'
]);

const RLO_SIZE_ORDER_RANK = {
  'XXXS': 1, 'XXS': 2, 'XS': 3, 'S': 4, 'M': 5, 'L': 6,
  'XL': 7, 'XXL': 8, '2XL': 9, '3XL': 10, '4XL': 11, '5XL': 12,
  'TU': 90, 'UNICA': 91, 'ÚNICA': 91, 'TALLA UNICA': 92, 'TALLA ÚNICA': 92
};

const RLO_FALLBACK_COLOR_PALETTE = {
  'VERDE': { bg: '#10b981', text: '#ffffff' },
  'NEGRO': { bg: '#09090b', text: '#ffffff' },
  'BLANCO': { bg: '#ffffff', text: '#0f172a' },
  'AZUL': { bg: '#004aad', text: '#ffffff' },
  'ROJO': { bg: '#dc2626', text: '#ffffff' },
  'MAGENTA': { bg: '#bd2665', text: '#ffffff' },
  'GRIS': { bg: '#64748b', text: '#ffffff' },
  'ROSADO': { bg: '#f472b6', text: '#0f172a' },
  'ROSA': { bg: '#f472b6', text: '#0f172a' },
  'LILA': { bg: '#c084fc', text: '#0f172a' },
  'MORADO': { bg: '#7c3aed', text: '#ffffff' },
  'CAFE': { bg: '#78350f', text: '#ffffff' },
  'MARRON': { bg: '#78350f', text: '#ffffff' },
  'PETROLEO': { bg: '#0e7490', text: '#ffffff' },
  'CELESTE': { bg: '#38bdf8', text: '#0f172a' },
  'AMARILLO': { bg: '#facc15', text: '#0f172a' },
  'BEIGE': { bg: '#fef3c7', text: '#78350f' },
  'NARANJO': { bg: '#f97316', text: '#ffffff' },
  'NARANJA': { bg: '#f97316', text: '#ffffff' },
  'BURDEO': { bg: '#881337', text: '#ffffff' },
  'DORADO': { bg: '#eab308', text: '#0f172a' },
  'PLATEADO': { bg: '#cbd5e1', text: '#0f172a' }
};

const RLO_NUNOA_WH_ID = '973da888-8a63-4790-a08f-919e1af41a93';

function escHtml(str) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function fmtCLP(amount) {
  if (amount === undefined || amount === null || isNaN(amount)) return '$0';
  return '$' + Math.round(Number(amount)).toLocaleString('es-CL');
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeRloSearchText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function normalizeRloSearchLoose(str) {
  return normalizeRloSearchText(str)
    .replace(/[/\\|_,;:+()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeRloSearchQuery(rawQuery) {
  const norm = normalizeRloSearchText(rawQuery);
  if (!norm) return [];
  return norm
    .split(/[\s,;]+/)
    .map(t => t.replace(/^[/|]+|[/|]+$/g, '').trim())
    .filter(Boolean);
}

export function highlightRloSearchTokens(rawText, tokens, strictSingleChar = false) {
  const text = String(rawText || '');
  if (!text) return '';
  if (!Array.isArray(tokens) || tokens.length === 0) return escHtml(text);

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
  if (!normStr) return escHtml(text);

  const ranges = [];
  const boundaryRe = /^[\s\-/_.,()\[\]|]$/;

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

  if (ranges.length === 0) return escHtml(text);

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
    if (s > cursor) out += escHtml(text.slice(cursor, s));
    out += `<mark class="pos-search-mark">${escHtml(text.slice(s, e))}</mark>`;
    cursor = e;
  }
  if (cursor < text.length) out += escHtml(text.slice(cursor));
  return out;
}

function parseOptions(rawOptions) {
  if (!rawOptions) return null;
  if (typeof rawOptions === 'string') {
    try {
      return JSON.parse(rawOptions);
    } catch (_) {
      return null;
    }
  }
  return typeof rawOptions === 'object' ? rawOptions : null;
}

function extractProductBarcodes(p, parsedOpts) {
  const origin = String(p.barcode || '').trim();
  const wms = String(p.barcode_wms || '').trim();
  const altListRaw = [
    ...(Array.isArray(p.alternate_barcodes) ? p.alternate_barcodes : []),
    ...(Array.isArray(parsedOpts?.alternate_barcodes) ? parsedOpts.alternate_barcodes : [])
  ];

  const seenNorm = new Set();
  const all = [];
  const addCode = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const norm = normalizeRloSearchText(clean);
    if (!norm || seenNorm.has(norm)) return;
    seenNorm.add(norm);
    all.push(clean);
  };

  addCode(wms);
  addCode(origin);
  const alternates = [];
  altListRaw.forEach(c => {
    const clean = String(c || '').trim();
    const norm = normalizeRloSearchText(clean);
    if (clean && norm && !seenNorm.has(norm)) {
      alternates.push(clean);
    }
    addCode(clean);
  });

  return {
    origin,
    wms,
    alternates,
    all,
    allNorm: Array.from(seenNorm)
  };
}

function extractTitleFallbackVariants(name) {
  const str = String(name || '').trim();
  if (!str || !str.includes('/')) return { color: '', talla: '' };

  const slashParts = str.split('/').map(s => s.trim()).filter(Boolean);
  if (slashParts.length < 2) return { color: '', talla: '' };

  const lastPart = slashParts[slashParts.length - 1];
  const lastUpper = lastPart.toUpperCase();
  if (!RLO_COMMON_SIZES_SET.has(lastUpper)) return { color: '', talla: '' };

  let colorGuess = '';
  if (slashParts.length >= 3) {
    const candidate = slashParts[slashParts.length - 2];
    if (candidate && candidate.length <= 28) {
      const dashParts = candidate.split(' - ').map(s => s.trim()).filter(Boolean);
      colorGuess = dashParts.length > 1 ? dashParts[dashParts.length - 1] : candidate;
    }
  } else {
    const leftPart = slashParts[0];
    const dashParts = leftPart.split(' - ').map(s => s.trim()).filter(Boolean);
    if (dashParts.length >= 2) {
      const candidate = dashParts[dashParts.length - 1];
      if (candidate && candidate.length <= 28 && candidate.split(/\s+/).length <= 3) {
        colorGuess = candidate;
      }
    }
  }

  return { color: colorGuess, talla: lastPart };
}

export function extractRloProductVariants(p, config, options = {}) {
  const safeNaming = (config && config.naming) || RLO_VARIANT_DEFAULT_NAMING;
  const parsedOpts = options.parsedOpts !== undefined ? options.parsedOpts : parseOptions(p.options);

  let color = String(p.color || '').trim();
  let talla = String(p.talla || '').trim();
  let var1 = String(p.variable_1 || '').trim();
  let var2 = String(p.variable_2 || '').trim();

  const colorLabelNorm = normalizeRloSearchText(safeNaming.color || 'color');
  const tallaLabelNorm = normalizeRloSearchText(safeNaming.talla || 'talla');
  const var1LabelNorm = normalizeRloSearchText(safeNaming.var1 || 'variable 1');
  const var2LabelNorm = normalizeRloSearchText(safeNaming.var2 || 'variable 2');

  const assignOptionEntry = (rawKey, rawVal) => {
    if (rawVal === null || rawVal === undefined || typeof rawVal === 'object' || typeof rawVal === 'boolean') return;
    const valStr = String(rawVal).trim();
    if (!valStr) return;
    if (/^#[0-9a-f]{3,8}$/i.test(valStr)) return;
    if (valStr.toLowerCase() === 'default title') return;

    const lk = normalizeRloSearchText(rawKey);
    if (!lk || RLO_IGNORED_OPTION_KEYS.has(lk) || lk.includes('barcode') || lk.includes('img') || lk.includes('image') || lk.includes('price') || lk.startsWith('send_')) {
      return;
    }

    if (lk === 'color' || lk === 'colour' || (colorLabelNorm && lk === colorLabelNorm)) {
      if (!color) color = valStr;
    } else if (lk === 'talla' || lk === 'size' || (tallaLabelNorm && lk === tallaLabelNorm)) {
      if (!talla) talla = valStr;
    } else if (lk === 'variable_1' || lk === 'var1' || lk === 'manga' || (var1LabelNorm && lk === var1LabelNorm)) {
      if (!var1) var1 = valStr;
    } else if (lk === 'variable_2' || lk === 'var2' || lk === 'cuello' || (var2LabelNorm && lk === var2LabelNorm)) {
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
          assignOptionEntry(entry.name, entry.value);
        }
      });
    } else if (typeof parsedOpts === 'object') {
      Object.entries(parsedOpts).forEach(([k, v]) => assignOptionEntry(k, v));
    }
  }

  if (options.allowTitleFallback && (!talla || !color)) {
    const guess = extractTitleFallbackVariants(p.name);
    if (!talla && guess.talla) talla = guess.talla;
    if (!color && guess.color) color = guess.color;
  }

  return { color, talla, var1, var2 };
}

function sortVariantValues(values, field) {
  return [...values].sort((a, b) => {
    if (field === 'talla') {
      const upA = String(a).toUpperCase().trim();
      const upB = String(b).toUpperCase().trim();
      const rankA = RLO_SIZE_ORDER_RANK[upA];
      const rankB = RLO_SIZE_ORDER_RANK[upB];
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      const numA = parseFloat(upA);
      const numB = parseFloat(upB);
      if (!isNaN(numA) && !isNaN(numB) && String(numA) === upA && String(numB) === upB) {
        return numA - numB;
      }
    }
    return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' });
  });
}

function resolveColorStyle(colorName, productOptions) {
  if (!colorName) return null;
  const cfg = window.rloVariantConfig || { colors: {} };
  if (typeof window.getVariantColorStyle === 'function') {
    return window.getVariantColorStyle(colorName, cfg, productOptions);
  }
  if (productOptions && productOptions.color_bg) {
    return {
      bg: String(productOptions.color_bg).trim(),
      text: (productOptions.color_text && String(productOptions.color_text).trim()) || '#ffffff'
    };
  }
  const upper = normalizeRloSearchText(colorName).toUpperCase();
  const cfgColors = cfg.colors || {};
  if (cfgColors[upper]) return cfgColors[upper];
  if (cfgColors[colorName]) return cfgColors[colorName];
  if (RLO_FALLBACK_COLOR_PALETTE[upper]) return RLO_FALLBACK_COLOR_PALETTE[upper];
  for (const k in RLO_FALLBACK_COLOR_PALETTE) {
    if (upper.includes(k)) return RLO_FALLBACK_COLOR_PALETTE[k];
  }
  return null;
}

export function renderRloVariantBadgesHtml(p, tokens = [], strictSingleChar = false) {
  if (!p || (!p.color && !p.talla && !p.var1 && !p.var2)) return '';
  const naming = window.rloVariantNaming || RLO_VARIANT_DEFAULT_NAMING;
  const parts = [];

  if (p.color) {
    const cStyle = resolveColorStyle(p.color, p.options);
    const valHtml = highlightRloSearchTokens(p.color, tokens, strictSingleChar);
    if (cStyle && cStyle.bg) {
      parts.push(`
        <span style="display: inline-flex; align-items: center; gap: 4px; padding: 1.5px 7px; border-radius: 9999px; font-size: 0.7rem; font-weight: 600; background-color: ${escHtml(cStyle.bg)}; color: ${escHtml(cStyle.text)}; border: 1px solid rgba(0,0,0,0.18);">
          <span style="width: 7px; height: 7px; border-radius: 50%; background: ${escHtml(cStyle.bg)}; border: 1px solid rgba(255,255,255,0.75); flex-shrink: 0;"></span>
          <span>${escHtml(naming.color || 'Color')}: <strong>${valHtml}</strong></span>
        </span>
      `);
    } else {
      parts.push(`
        <span style="background: rgba(16, 185, 129, 0.1); color: #059669; padding: 1.5px 7px; border-radius: 4px; font-size: 0.7rem; font-weight: 600; border: 1px solid rgba(16, 185, 129, 0.25);">
          ${escHtml(naming.color || 'Color')}: <strong>${valHtml}</strong>
        </span>
      `);
    }
  }

  if (p.talla) {
    const valHtml = highlightRloSearchTokens(p.talla, tokens, strictSingleChar);
    parts.push(`
      <span class="pos-var-badge is-talla">
        ${escHtml(naming.talla || 'Talla')}: <strong>${valHtml}</strong>
      </span>
    `);
  }

  if (p.var1) {
    const valHtml = highlightRloSearchTokens(p.var1, tokens, strictSingleChar);
    parts.push(`
      <span class="pos-var-badge is-var1">
        ${escHtml(naming.var1 || 'Variable 1')}: <strong>${valHtml}</strong>
      </span>
    `);
  }

  if (p.var2) {
    const valHtml = highlightRloSearchTokens(p.var2, tokens, strictSingleChar);
    parts.push(`
      <span class="pos-var-badge is-var2">
        ${escHtml(naming.var2 || 'Variable 2')}: <strong>${valHtml}</strong>
      </span>
    `);
  }

  return `<div style="display: flex; flex-wrap: wrap; align-items: center; gap: 0.3rem; margin-top: 0.15rem;">${parts.join('')}</div>`;
}

export function openRloImageLightbox(imageUrl, productName) {
  if (!imageUrl) return;
  if (typeof Swal !== 'undefined') {
    Swal.fire({
      title: productName || 'Vista previa del producto',
      imageUrl,
      imageAlt: productName || 'Producto',
      imageMaxHeight: 450,
      showCloseButton: true,
      confirmButtonText: 'Cerrar',
      confirmButtonColor: 'var(--color-primary)'
    });
  } else {
    window.open(imageUrl, '_blank');
  }
}

// Estado global compatible con el resto del WMS
window.rloCatalogProducts = window.rloCatalogProducts || [];
window.rloCatalogTallas = window.rloCatalogTallas || [];
window.rloCatalogColors = window.rloCatalogColors || [];
window.rloCatalogVar1 = window.rloCatalogVar1 || [];
window.rloCatalogVar2 = window.rloCatalogVar2 || [];
window.rloVariantNaming = window.rloVariantNaming || { ...RLO_VARIANT_DEFAULT_NAMING };
window.rloVariantConfig = window.rloVariantConfig || {
  naming: { ...RLO_VARIANT_DEFAULT_NAMING },
  options: { color: [], talla: [], var1: [], var2: [] },
  colors: {}
};
window.rloPickerState = window.rloPickerState || {
  direction: 'incoming',
  targetRow: null,
  onSelect: null,
  activeTalla: '',
  activeColor: '',
  activeVar1: '',
  activeVar2: '',
  activeSearch: '',
  stockOnly: false,
  renderLimit: 80,
  feedbackTimer: null
};
window.rloCatalogLoadSeq = window.rloCatalogLoadSeq || 0;
window.rloCatalogLoadPromise = window.rloCatalogLoadPromise || null;
window.rloCatalogLoadingCommerce = window.rloCatalogLoadingCommerce || '';
window.rloLoadedCommerce = window.rloLoadedCommerce || '';
window.rloPickerSearchTimer = null;

function showRloPickerFeedback(type, htmlMsg, durationMs = 3800) {
  const el = document.getElementById('rlo-picker-scan-feedback');
  if (!el) return;
  if (window.rloPickerState.feedbackTimer) {
    clearTimeout(window.rloPickerState.feedbackTimer);
  }
  el.className = `pos-finder-scan-feedback ${type === 'warning' ? 'is-warning' : 'is-success'}`;
  el.innerHTML = htmlMsg;

  if (durationMs > 0) {
    window.rloPickerState.feedbackTimer = setTimeout(() => {
      el.className = 'pos-finder-scan-feedback';
      el.innerHTML = '';
    }, durationMs);
  }
}

export async function loadRloCatalog(commerceName) {
  const normalizedCommerce = String(commerceName || '').trim();
  const form = document.getElementById('form-reverse-logistics-order');
  if (form) form.dataset.currentCommerce = normalizedCommerce;

  if (!normalizedCommerce) {
    window.rloCatalogLoadSeq = (window.rloCatalogLoadSeq || 0) + 1;
    window.rloCatalogLoadPromise = null;
    window.rloCatalogLoadingCommerce = '';
    window.rloLoadedCommerce = '';
    window.rloCatalogProducts = [];
    window.rloCatalogTallas = [];
    window.rloCatalogColors = [];
    window.rloCatalogVar1 = [];
    window.rloCatalogVar2 = [];
    window.rloVariantNaming = { ...RLO_VARIANT_DEFAULT_NAMING };
    window.rloVariantConfig = {
      naming: { ...RLO_VARIANT_DEFAULT_NAMING },
      options: { color: [], talla: [], var1: [], var2: [] },
      colors: {}
    };
    return;
  }

  if (window.rloCatalogLoadPromise && window.rloCatalogLoadingCommerce === normalizedCommerce) {
    return window.rloCatalogLoadPromise;
  }

  const loadSeq = (window.rloCatalogLoadSeq || 0) + 1;
  window.rloCatalogLoadSeq = loadSeq;
  window.rloCatalogLoadingCommerce = normalizedCommerce;
  window.rloLoadedCommerce = '';

  window.rloCatalogProducts = [];
  window.rloCatalogTallas = [];
  window.rloCatalogColors = [];
  window.rloCatalogVar1 = [];
  window.rloCatalogVar2 = [];
  window.rloVariantNaming = { ...RLO_VARIANT_DEFAULT_NAMING };
  window.rloVariantConfig = {
    naming: { ...RLO_VARIANT_DEFAULT_NAMING },
    options: { color: [], talla: [], var1: [], var2: [] },
    colors: {}
  };

  const fetchAllCatalogProducts = async (selectCols) => {
    if (typeof window.fetchAllSupabaseRows === 'function') {
      return await window.fetchAllSupabaseRows(
        'products',
        selectCols,
        (q) => q.eq('comercio', normalizedCommerce).neq('status', 'archived').order('name')
      );
    }
    const allRows = [];
    const pageSize = 1000;
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from('products')
        .select(selectCols)
        .eq('comercio', normalizedCommerce)
        .neq('status', 'archived')
        .order('id', { ascending: true })
        .range(from, from + pageSize - 1);
      if (error) throw error;
      const chunk = data || [];
      allRows.push(...chunk);
      if (chunk.length < pageSize) break;
      from += pageSize;
    }
    allRows.sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
    return allRows;
  };

  const loadPromise = (async () => {
    // 1. Configuración de variantes personalizadas del comercio (nombres + paleta de colores)
    try {
      let commerceCfg = null;
      if (typeof window.getCommerceVariantConfig === 'function') {
        commerceCfg = await window.getCommerceVariantConfig(normalizedCommerce);
      } else {
        const { data: addCfg } = await supabase
          .from('comercios_adicional_config')
          .select('plat_siglas_config')
          .ilike('comercio', normalizedCommerce)
          .maybeSingle();
        if (addCfg?.plat_siglas_config?.variant_config) {
          commerceCfg = addCfg.plat_siglas_config.variant_config;
        }
      }
      if (!commerceCfg) {
        try {
          const localRaw = localStorage.getItem('wms_variant_config_' + normalizedCommerce);
          if (localRaw) commerceCfg = JSON.parse(localRaw);
        } catch (_) {}
      }

      if (loadSeq !== window.rloCatalogLoadSeq) return;

      if (commerceCfg && typeof commerceCfg === 'object') {
        window.rloVariantConfig = {
          naming: { ...RLO_VARIANT_DEFAULT_NAMING, ...(commerceCfg.naming || {}) },
          options: { color: [], talla: [], var1: [], var2: [], ...(commerceCfg.options || {}) },
          colors: { ...(commerceCfg.colors || {}) }
        };
        window.rloVariantNaming = { ...window.rloVariantConfig.naming };
      }
    } catch (cfgErr) {
      console.warn('Could not load commerce variant config for RLO:', cfgErr);
    }

    // 2. Cargar catálogo completo con códigos de barra, alias, imagen, variantes y stock detallado
    const fullSelectCols = 'id, sku, name, alias, price, image_url, is_pack, is_virtual, barcode, barcode_wms, color, talla, variable_1, variable_2, options, inventory(quantity, committed_quantity, reserved_quantity, warehouse_id)';
    const fallbackSelectCols = 'id, sku, name, price, image_url, is_pack, is_virtual, barcode, color, talla, variable_1, options, inventory(quantity, committed_quantity)';

    try {
      let rawProducts = [];
      try {
        rawProducts = await fetchAllCatalogProducts(fullSelectCols);
      } catch (errCol) {
        console.warn('Fallback loading RLO catalog with base columns:', errCol);
        rawProducts = await fetchAllCatalogProducts(fallbackSelectCols);
      }

      if (loadSeq !== window.rloCatalogLoadSeq) return;

      const activeRaw = (rawProducts || []).filter(p => !p.is_pack && !p.is_virtual);

      const titleFallbackHits = activeRaw.reduce((acc, p) => {
        const hasExplicit = Boolean((p.color || '').trim() || (p.talla || '').trim());
        if (hasExplicit) return acc;
        const guess = extractTitleFallbackVariants(p.name);
        return acc + (guess.talla ? 1 : 0);
      }, 0);
      const allowTitleFallback = titleFallbackHits >= 2;

      window.rloCatalogProducts = activeRaw.map(p => {
        const invList = p.inventory || [];
        const totalPhysical = invList.reduce((acc, inv) => acc + (inv.quantity || 0), 0);
        const totalCommitted = invList.reduce((acc, inv) => acc + (inv.committed_quantity || 0), 0);
        const totalReserved = invList.reduce((acc, inv) => acc + (inv.reserved_quantity || 0), 0);
        const totalAvailable = Math.max(0, totalPhysical - totalCommitted - totalReserved);

        const nunoaInv = invList.find(inv => inv.warehouse_id === RLO_NUNOA_WH_ID);
        const nunoaAvailable = nunoaInv
          ? Math.max(0, (nunoaInv.quantity || 0) - (nunoaInv.committed_quantity || 0) - (nunoaInv.reserved_quantity || 0))
          : 0;

        const parsedOpts = parseOptions(p.options);
        const barcodes = extractProductBarcodes(p, parsedOpts);
        const variants = extractRloProductVariants(p, { naming: window.rloVariantNaming }, { parsedOpts, allowTitleFallback });

        const skuStr = String(p.sku || '').trim();
        const nameStr = String(p.name || '').trim();
        const aliasStr = String(p.alias || '').trim();

        const searchParts = [
          skuStr,
          nameStr,
          aliasStr,
          ...barcodes.all,
          variants.color,
          variants.talla,
          variants.var1,
          variants.var2
        ].filter(Boolean).join(' ');

        return {
          id: p.id,
          sku: skuStr,
          sku_norm: normalizeRloSearchText(skuStr),
          name: nameStr,
          alias: aliasStr,
          price: Number(p.price || 0),
          image_url: p.image_url || '',
          options: parsedOpts || {},
          barcodes,
          color: variants.color,
          talla: variants.talla,
          var1: variants.var1,
          var2: variants.var2,
          color_norm: normalizeRloSearchText(variants.color),
          talla_norm: normalizeRloSearchText(variants.talla),
          var1_norm: normalizeRloSearchText(variants.var1),
          var2_norm: normalizeRloSearchText(variants.var2),
          physical_stock: totalPhysical,
          committed_stock: totalCommitted,
          reserved_stock: totalReserved,
          available_stock: totalAvailable,
          available_nunoa: nunoaAvailable,
          _searchText: normalizeRloSearchText(searchParts),
          _searchTextLoose: normalizeRloSearchLoose(searchParts)
        };
      });

      const collectUniqueVariantValues = (field) => {
        const map = new Map();
        const normKey = `${field}_norm`;
        window.rloCatalogProducts.forEach(p => {
          const rawVal = p[field];
          const normVal = p[normKey];
          if (rawVal && normVal && !map.has(normVal)) {
            map.set(normVal, rawVal);
          }
        });
        return sortVariantValues(Array.from(map.values()), field);
      };

      window.rloCatalogColors = collectUniqueVariantValues('color');
      window.rloCatalogTallas = collectUniqueVariantValues('talla');
      window.rloCatalogVar1 = collectUniqueVariantValues('var1');
      window.rloCatalogVar2 = collectUniqueVariantValues('var2');
      window.rloLoadedCommerce = normalizedCommerce;
    } catch (err) {
      console.error('Error fetching catalog products for RLO modal:', err);
    } finally {
      if (loadSeq === window.rloCatalogLoadSeq) {
        window.rloCatalogLoadPromise = null;
        window.rloCatalogLoadingCommerce = '';
      }
    }

    if (loadSeq !== window.rloCatalogLoadSeq) return;

    const hasCatalog = window.rloCatalogProducts.length > 0;
    const manualModeWrapper = document.getElementById('rlo-manual-mode-wrapper');
    const manualModeCheckbox = document.getElementById('rlo-manual-mode');

    if (hasCatalog) {
      if (manualModeWrapper) manualModeWrapper.style.display = 'none';
      if (manualModeCheckbox) manualModeCheckbox.checked = false;
    } else {
      if (manualModeWrapper) manualModeWrapper.style.display = 'flex';
      if (manualModeCheckbox) manualModeCheckbox.checked = true;
    }
  })();

  window.rloCatalogLoadPromise = loadPromise;
  return loadPromise;
}

export function filterAndRankRloCatalog(options = {}) {
  const catalog = window.rloCatalogProducts || [];
  const state = window.rloPickerState || {};
  const skipField = options.skipField || null;
  const skipAll = skipField === 'all';

  const rawQuery = String(state.activeSearch || '').trim();
  const queryNorm = normalizeRloSearchText(rawQuery);
  const tokens = tokenizeRloSearchQuery(rawQuery);

  const fColor = (skipAll || skipField === 'color') ? '' : normalizeRloSearchText(state.activeColor);
  const fTalla = (skipAll || skipField === 'talla') ? '' : normalizeRloSearchText(state.activeTalla);
  const fVar1 = (skipAll || skipField === 'var1') ? '' : normalizeRloSearchText(state.activeVar1);
  const fVar2 = (skipAll || skipField === 'var2') ? '' : normalizeRloSearchText(state.activeVar2);
  const fStockOnly = (skipAll || skipField === 'stockOnly') ? false : Boolean(state.stockOnly);

  const baseFiltered = catalog.filter(p => {
    if (fColor && p.color_norm !== fColor) return false;
    if (fTalla && p.talla_norm !== fTalla) return false;
    if (fVar1 && p.var1_norm !== fVar1) return false;
    if (fVar2 && p.var2_norm !== fVar2) return false;
    if (fStockOnly && (p.available_stock || 0) <= 0) return false;
    return true;
  });

  if (tokens.length === 0) {
    const sorted = [...baseFiltered].sort((a, b) => {
      const stockA = a.available_stock > 0 ? 1 : 0;
      const stockB = b.available_stock > 0 ? 1 : 0;
      if (stockA !== stockB) return stockB - stockA;
      return String(a.name || '').localeCompare(String(b.name || ''), 'es', { numeric: true, sensitivity: 'base' });
    });
    return { items: sorted, barcodeMatchSet: new Set(), tokens: [], strictSingleChar: false, queryNorm: '' };
  }

  const wordReCache = new Map();
  const getWordRe = (tok) => {
    if (!wordReCache.has(tok)) {
      wordReCache.set(tok, new RegExp(`(?:^|[\\s\\-/_.,()\\[\\]|])${escapeRegExp(tok)}(?:$|[\\s\\-/_.,()\\[\\]|])`));
    }
    return wordReCache.get(tok);
  };

  const matchProductTokens = (p, strictSingleChar) => {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (strictSingleChar && tok.length === 1) {
        const re = getWordRe(tok);
        if (!re.test(p._searchText) && !re.test(p._searchTextLoose)) return false;
      } else {
        if (!p._searchText.includes(tok) && !p._searchTextLoose.includes(tok)) return false;
      }
    }
    return true;
  };

  const hasSingleCharMulti = tokens.length >= 2 && tokens.some(t => t.length === 1);
  let strictSingleChar = hasSingleCharMulti;
  let matched = baseFiltered.filter(p => matchProductTokens(p, strictSingleChar));

  if (strictSingleChar && matched.length === 0) {
    strictSingleChar = false;
    matched = baseFiltered.filter(p => matchProductTokens(p, false));
  }

  const scored = matched.map(p => {
    let score = 200;
    let matchedBarcode = false;

    if (queryNorm && p.barcodes?.allNorm?.includes(queryNorm)) {
      score = 1000;
      matchedBarcode = true;
    } else if (queryNorm && p.sku_norm === queryNorm) {
      score = 920;
    } else if (queryNorm && p.barcodes?.allNorm?.some(bc => bc.includes(queryNorm))) {
      score = 780;
      matchedBarcode = true;
    } else if (queryNorm && p.sku_norm?.startsWith(queryNorm)) {
      score = 720;
    } else if (tokens.every(tok => getWordRe(tok).test(p._searchText) || getWordRe(tok).test(p._searchTextLoose))) {
      score = 500;
    }

    return { product: p, score, matchedBarcode };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const stockA = a.product.available_stock > 0 ? 1 : 0;
    const stockB = b.product.available_stock > 0 ? 1 : 0;
    if (stockA !== stockB) return stockB - stockA;
    return String(a.product.name || '').localeCompare(String(b.product.name || ''), 'es', { numeric: true, sensitivity: 'base' });
  });

  return {
    items: scored.map(s => s.product),
    barcodeMatchSet: new Set(scored.filter(s => s.matchedBarcode).map(s => s.product.id)),
    tokens,
    strictSingleChar,
    queryNorm
  };
}

export function renderRloPickerFilters() {
  const filterBar = document.getElementById('rlo-picker-variant-filters-bar');
  const chipsContainer = document.getElementById('rlo-picker-active-chips');
  const clearAllBtn = document.getElementById('btn-rlo-picker-clear-all');
  if (!filterBar) return;

  const naming = window.rloVariantNaming || RLO_VARIANT_DEFAULT_NAMING;
  const state = window.rloPickerState || {};

  const dims = [
    { key: 'color', stateKey: 'activeColor', label: naming.color || 'Color', allText: 'Todos', values: window.rloCatalogColors || [] },
    { key: 'talla', stateKey: 'activeTalla', label: naming.talla || 'Talla', allText: 'Todas', values: window.rloCatalogTallas || [] },
    { key: 'var1', stateKey: 'activeVar1', label: naming.var1 || 'Variable 1', allText: 'Todas', values: window.rloCatalogVar1 || [] },
    { key: 'var2', stateKey: 'activeVar2', label: naming.var2 || 'Variable 2', allText: 'Todas', values: window.rloCatalogVar2 || [] }
  ].filter(d => d.values.length > 0);

  let barHtml = '';

  dims.forEach(dim => {
    const activeVal = state[dim.stateKey] || '';
    const activeNorm = normalizeRloSearchText(activeVal);
    const { items: pool } = filterAndRankRloCatalog({ skipField: dim.key });
    const countMap = new Map();
    const normProp = `${dim.key}_norm`;
    pool.forEach(p => {
      const nv = p[normProp];
      if (nv) countMap.set(nv, (countMap.get(nv) || 0) + 1);
    });

    const optsHtml = dim.values.map(val => {
      const nv = normalizeRloSearchText(val);
      const cnt = countMap.get(nv) || 0;
      const isSelected = Boolean(activeNorm && nv === activeNorm);
      return `<option value="${escHtml(val)}" ${isSelected ? 'selected' : ''}>${escHtml(val)} (${cnt})</option>`;
    }).join('');

    barHtml += `
      <div class="pos-variant-filter-group ${activeVal ? 'is-active' : ''}">
        <label for="rlo-picker-select-${dim.key}">${escHtml(dim.label)}:</label>
        <select id="rlo-picker-select-${dim.key}" class="pos-variant-filter-select" data-rlo-var-field="${dim.stateKey}">
          <option value="">${dim.allText} (${dim.values.length})</option>
          ${optsHtml}
        </select>
      </div>
    `;
  });

  if (dims.length === 0) {
    barHtml += `
      <span style="font-size: 0.76rem; color: var(--color-text-muted); display: inline-flex; align-items: center; gap: 0.3rem;">
        <i class="ri-magic-line" style="color: var(--color-primary);"></i>
        Búsqueda flexible por múltiples palabras en cualquier orden, SKU o código de barras
      </span>
    `;
  }

  const { items: stockPool } = filterAndRankRloCatalog({ skipField: 'stockOnly' });
  const inStockCount = stockPool.filter(p => (p.available_stock || 0) > 0).length;

  barHtml += `
    <label class="pos-stock-toggle-pill ${state.stockOnly ? 'is-checked' : ''}" for="rlo-picker-check-stock">
      <input type="checkbox" id="rlo-picker-check-stock" ${state.stockOnly ? 'checked' : ''}>
      <span>Solo con stock disponible (${inStockCount.toLocaleString('es-CL')})</span>
    </label>
  `;

  filterBar.innerHTML = barHtml;

  filterBar.querySelectorAll('.pos-variant-filter-select').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const stateKey = sel.getAttribute('data-rlo-var-field');
      window.rloPickerState[stateKey] = e.target.value;
      window.rloPickerState.renderLimit = 80;
      renderRloPickerFilters();
      renderRloPickerProducts(false);
    });
  });

  const chkStock = document.getElementById('rlo-picker-check-stock');
  if (chkStock) {
    chkStock.addEventListener('change', (e) => {
      window.rloPickerState.stockOnly = e.target.checked;
      window.rloPickerState.renderLimit = 80;
      renderRloPickerFilters();
      renderRloPickerProducts(false);
    });
  }

  // Chips de filtros activos
  const activeChips = [];
  if (state.activeSearch && state.activeSearch.trim()) {
    activeChips.push({
      label: `Búsqueda: "${state.activeSearch.trim()}"`,
      clearAction: () => {
        window.rloPickerState.activeSearch = '';
        const inp = document.getElementById('rlo-picker-search');
        if (inp) inp.value = '';
        const clearX = document.getElementById('btn-rlo-picker-search-clear');
        if (clearX) clearX.style.display = 'none';
      }
    });
  }
  dims.forEach(dim => {
    if (state[dim.stateKey]) {
      activeChips.push({
        label: `${dim.label}: ${state[dim.stateKey]}`,
        clearAction: () => { window.rloPickerState[dim.stateKey] = ''; }
      });
    }
  });
  if (state.stockOnly) {
    activeChips.push({
      label: 'Solo con stock disponible',
      clearAction: () => { window.rloPickerState.stockOnly = false; }
    });
  }

  if (clearAllBtn) {
    clearAllBtn.style.display = activeChips.length > 0 ? 'inline-flex' : 'none';
  }

  if (chipsContainer) {
    if (activeChips.length === 0) {
      chipsContainer.style.display = 'none';
      chipsContainer.innerHTML = '';
    } else {
      chipsContainer.style.display = 'flex';
      chipsContainer.innerHTML = activeChips.map((ch, idx) => `
        <span class="pos-active-filter-chip">
          <span>${escHtml(ch.label)}</span>
          <button type="button" data-rlo-chip-idx="${idx}" title="Quitar filtro"><i class="ri-close-line"></i></button>
        </span>
      `).join('');

      chipsContainer.querySelectorAll('button[data-rlo-chip-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const i = parseInt(btn.getAttribute('data-rlo-chip-idx'), 10);
          if (activeChips[i]) {
            activeChips[i].clearAction();
            window.rloPickerState.renderLimit = 80;
            renderRloPickerFilters();
            renderRloPickerProducts(false);
          }
        });
      });
    }
  }
}

export function clearAllRloPickerFilters() {
  window.rloPickerState.activeSearch = '';
  window.rloPickerState.activeColor = '';
  window.rloPickerState.activeTalla = '';
  window.rloPickerState.activeVar1 = '';
  window.rloPickerState.activeVar2 = '';
  window.rloPickerState.stockOnly = false;
  window.rloPickerState.renderLimit = 80;

  const searchInput = document.getElementById('rlo-picker-search');
  if (searchInput) {
    searchInput.value = '';
    searchInput.focus();
  }
  const clearX = document.getElementById('btn-rlo-picker-search-clear');
  if (clearX) clearX.style.display = 'none';

  renderRloPickerFilters();
  renderRloPickerProducts(false);
}

export function renderRloPickerProducts(preserveScroll = false) {
  const listContainer = document.getElementById('rlo-picker-list-container');
  const countSpan = document.getElementById('rlo-picker-results-count');
  if (!listContainer) return;

  const prevScrollTop = preserveScroll ? listContainer.scrollTop : 0;
  const totalCatalog = (window.rloCatalogProducts || []).length;
  const { items: sorted, barcodeMatchSet, tokens, strictSingleChar, queryNorm } = filterAndRankRloCatalog();
  const isOut = window.rloPickerState.direction === 'outgoing';
  const renderLimit = window.rloPickerState.renderLimit || 80;

  if (sorted.length === 0) {
    if (countSpan) {
      countSpan.textContent = `0 de ${totalCatalog.toLocaleString('es-CL')} productos`;
    }
    listContainer.innerHTML = `
      <div style="text-align: center; padding: 2.5rem 1rem; color: var(--color-text-muted);">
        <i class="ri-search-line" style="font-size: 2.1rem; opacity: 0.4; display: block; margin-bottom: 0.45rem;"></i>
        <strong style="display: block; font-size: 0.94rem; color: var(--color-text-main); margin-bottom: 0.2rem;">No se encontraron productos</strong>
        <span style="font-size: 0.8rem; display: block; margin-bottom: 0.75rem;">Prueba combinando otras palabras clave, revisa el SKU/código de barras o limpia los filtros de variantes.</span>
        <button type="button" class="pos-finder-action-btn" onclick="window.clearAllRloPickerFilters()">
          <i class="ri-filter-off-line"></i> Limpiar búsqueda y filtros
        </button>
      </div>
    `;
    return;
  }

  const visibleItems = sorted.slice(0, renderLimit);
  const remaining = sorted.length - visibleItems.length;

  if (countSpan) {
    const totalFmt = sorted.length.toLocaleString('es-CL');
    const catalogFmt = totalCatalog.toLocaleString('es-CL');
    if (remaining > 0) {
      countSpan.textContent = `Mostrando ${visibleItems.length.toLocaleString('es-CL')} de ${totalFmt} coincidencias (catálogo: ${catalogFmt})`;
    } else if (sorted.length !== totalCatalog) {
      countSpan.textContent = `${totalFmt} de ${catalogFmt} productos encontrados`;
    } else {
      countSpan.textContent = `${totalFmt} producto${sorted.length === 1 ? '' : 's'} en catálogo`;
    }
  }

  const checkMatchCode = (code) => Boolean(queryNorm && normalizeRloSearchText(code).includes(queryNorm));

  let html = visibleItems.map(p => {
    const hasStock = (p.available_stock || 0) > 0;
    const nameHtml = highlightRloSearchTokens(p.name, tokens, strictSingleChar);
    const aliasHtml = (p.alias && normalizeRloSearchText(p.alias) !== normalizeRloSearchText(p.name))
      ? `<span style="font-size: 0.73rem; color: var(--color-text-muted); font-weight: 500;"> · Alias: ${highlightRloSearchTokens(p.alias, tokens, strictSingleChar)}</span>`
      : '';
    const skuHtml = highlightRloSearchTokens(p.sku || 'SIN-SKU', tokens, strictSingleChar);
    const variantBadgesHtml = renderRloVariantBadgesHtml(p, tokens, strictSingleChar);

    const barcodeBadges = [];
    if (p.barcodes?.wms) {
      const m = checkMatchCode(p.barcodes.wms);
      barcodeBadges.push(`<span class="pos-finder-barcode-tag ${m ? 'is-matched' : ''}" title="Código de Barras WMS"><i class="ri-barcode-box-line"></i> WMS: ${highlightRloSearchTokens(p.barcodes.wms, tokens, strictSingleChar)}</span>`);
    }
    if (p.barcodes?.origin && normalizeRloSearchText(p.barcodes.origin) !== normalizeRloSearchText(p.barcodes.wms)) {
      const m = checkMatchCode(p.barcodes.origin);
      barcodeBadges.push(`<span class="pos-finder-barcode-tag ${m ? 'is-matched' : ''}" title="Código de Barras Origen"><i class="ri-barcode-line"></i> ${highlightRloSearchTokens(p.barcodes.origin, tokens, strictSingleChar)}</span>`);
    }
    if (p.barcodes?.alternates?.length > 0) {
      const matchedAlt = p.barcodes.alternates.find(c => checkMatchCode(c));
      if (matchedAlt) {
        barcodeBadges.push(`<span class="pos-finder-barcode-tag is-matched" title="Código de Barras Alternativo"><i class="ri-barcode-line"></i> Alt: ${highlightRloSearchTokens(matchedAlt, tokens, strictSingleChar)}</span>`);
      } else {
        barcodeBadges.push(`<span class="pos-finder-barcode-tag" title="Códigos alternativos: ${escHtml(p.barcodes.alternates.join(', '))}"><i class="ri-barcode-line"></i> +${p.barcodes.alternates.length} alt</span>`);
      }
    }

    const thumbHtml = p.image_url
      ? `<div class="pos-finder-thumb has-img" data-rlo-zoom-url="${escHtml(p.image_url)}" data-rlo-zoom-name="${escHtml(p.name)}" title="Click para ampliar imagen">
           <img src="${escHtml(p.image_url)}" alt="" loading="lazy" onerror="this.outerHTML='<i class=\\'ri-image-line\\' style=\\'color:var(--color-text-muted);font-size:1.2rem;\\'></i>'">
         </div>`
      : `<div class="pos-finder-thumb" title="Sin imagen">
           <i class="ri-image-line" style="color: var(--color-text-muted); font-size: 1.2rem;"></i>
         </div>`;

    const stockBadge = hasStock
      ? `<span class="badge badge-success" style="font-size: 0.74rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.2rem;"><i class="ri-checkbox-circle-line"></i> ${p.available_stock} disp.</span>`
      : `<span class="badge badge-danger" style="font-size: 0.74rem; font-weight: 700; display: inline-flex; align-items: center; gap: 0.2rem;"><i class="ri-alert-line"></i> 0 disp.</span>`;

    return `
      <div class="pos-finder-item rlo-picker-item ${!hasStock && isOut ? 'is-out-of-stock' : ''}" data-rlo-prod-id="${escHtml(p.id)}">
        <div style="display: flex; align-items: flex-start; gap: 0.75rem; flex: 1; min-width: 0;">
          ${thumbHtml}
          <div class="pos-finder-item-main">
            <div class="pos-finder-item-name">${nameHtml}${aliasHtml}</div>
            <div class="pos-finder-item-meta">
              <span class="pos-finder-sku-tag">SKU: ${skuHtml}</span>
              ${barcodeBadges.join('')}
              ${barcodeMatchSet && barcodeMatchSet.has(p.id) ? '<span style="font-size: 0.68rem; font-weight: 700; color: #059669;"><i class="ri-checkbox-circle-fill"></i> Coincide código</span>' : ''}
            </div>
            ${variantBadgesHtml}
            <div class="pos-finder-stock-strip">
              <span title="Stock físico total en WMS"><i class="ri-box-3-line" style="color: var(--color-primary);"></i> Fís: <strong style="color: var(--color-text-main);">${p.physical_stock}</strong></span>
              <span style="opacity: 0.35;">|</span>
              <span title="Stock reservado / mesa"><i class="ri-archive-drawer-line" style="color: #f59e0b;"></i> Mesa: <strong style="color: #d97706;">${p.reserved_stock}</strong></span>
              <span style="opacity: 0.35;">|</span>
              <span title="Stock comprometido en pedidos"><i class="ri-time-line" style="color: #3b82f6;"></i> Comp: <strong style="color: #3b82f6;">${p.committed_stock}</strong></span>
              ${p.available_nunoa > 0 ? `<span style="opacity: 0.35;">|</span><span title="Disponible en Sucursal Ñuñoa">Ñuñoa: <strong style="color: #059669;">${p.available_nunoa}</strong></span>` : ''}
              ${stockBadge}
            </div>
          </div>
        </div>
        <div class="pos-finder-item-right">
          ${p.price > 0 ? `<span class="pos-finder-ref-price">${fmtCLP(p.price)}</span>` : ''}
          <button type="button" class="pos-finder-add-btn" data-rlo-select-id="${escHtml(p.id)}">
            <i class="ri-check-line"></i> Seleccionar
          </button>
        </div>
      </div>
    `;
  }).join('');

  if (remaining > 0) {
    html += `
      <div style="text-align: center; padding: 0.75rem; border-top: 1px solid var(--color-border); background: var(--color-bg);">
        <button type="button" class="pos-finder-action-btn" onclick="window.loadMoreRloPickerProducts()" style="padding: 0.45rem 1.15rem;">
          <i class="ri-add-line"></i> Mostrar más productos (${remaining.toLocaleString('es-CL')} restantes)
        </button>
      </div>
    `;
  }

  listContainer.innerHTML = html;
  listContainer.scrollTop = preserveScroll ? prevScrollTop : 0;

  listContainer.querySelectorAll('.pos-finder-thumb.has-img').forEach(thumb => {
    thumb.addEventListener('click', (e) => {
      e.stopPropagation();
      openRloImageLightbox(thumb.getAttribute('data-rlo-zoom-url'), thumb.getAttribute('data-rlo-zoom-name'));
    });
  });

  listContainer.querySelectorAll('.rlo-picker-item').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.pos-finder-thumb.has-img')) return;
      e.stopPropagation();
      const pid = card.getAttribute('data-rlo-prod-id');
      if (pid) selectRloPickerProduct(pid);
    });
  });
}

export function bindRloPickerEvents() {
  const searchInput = document.getElementById('rlo-picker-search');
  if (!searchInput || searchInput.dataset.rloPickerBound === 'true') return;
  searchInput.dataset.rloPickerBound = 'true';

  const clearX = document.getElementById('btn-rlo-picker-search-clear');
  const clearAllBtn = document.getElementById('btn-rlo-picker-clear-all');

  searchInput.addEventListener('input', (e) => {
    const val = e.target.value;
    window.rloPickerState.activeSearch = val;
    window.rloPickerState.renderLimit = 80;
    if (clearX) clearX.style.display = val.trim() ? 'inline-flex' : 'none';

    clearTimeout(window.rloPickerSearchTimer);
    window.rloPickerSearchTimer = setTimeout(() => {
      renderRloPickerFilters();
      renderRloPickerProducts(false);
    }, 80);
  });

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (searchInput.value) {
        e.preventDefault();
        searchInput.value = '';
        window.rloPickerState.activeSearch = '';
        if (clearX) clearX.style.display = 'none';
        renderRloPickerFilters();
        renderRloPickerProducts(false);
      } else {
        closeRloProductPicker();
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(window.rloPickerSearchTimer);
      const raw = searchInput.value.trim();
      if (!raw) return;

      const norm = normalizeRloSearchText(raw);
      const catalog = window.rloCatalogProducts || [];

      // 1. Coincidencia exacta por código de barras (WMS, origen o alternativos) en todo el catálogo del comercio
      let exactProd = catalog.find(p => p.barcodes?.allNorm?.includes(norm));
      // 2. Coincidencia exacta por SKU
      if (!exactProd) {
        exactProd = catalog.find(p => p.sku_norm === norm);
      }

      if (exactProd) {
        selectRloPickerProduct(exactProd.id);
        return;
      }

      // 3. Si hay una única coincidencia filtrada, seleccionarla directamente
      const { items: filtered } = filterAndRankRloCatalog();
      if (filtered.length === 1) {
        selectRloPickerProduct(filtered[0].id);
      } else if (filtered.length > 1) {
        renderRloPickerProducts(false);
        showRloPickerFeedback(
          'warning',
          `<span><i class="ri-information-line"></i> Hay <strong>${filtered.length}</strong> coincidencias para "<strong>${escHtml(raw)}</strong>". Usa los filtros de variantes o haz clic en el producto deseado.</span>`,
          3800
        );
      } else {
        showRloPickerFeedback(
          'warning',
          `<span><i class="ri-error-warning-line"></i> No se encontró ningún producto para "<strong>${escHtml(raw)}</strong>".</span>`,
          3800
        );
      }
    }
  });

  if (clearX) {
    clearX.addEventListener('click', () => {
      searchInput.value = '';
      window.rloPickerState.activeSearch = '';
      clearX.style.display = 'none';
      renderRloPickerFilters();
      renderRloPickerProducts(false);
      searchInput.focus();
    });
  }

  if (clearAllBtn) {
    clearAllBtn.addEventListener('click', () => {
      clearAllRloPickerFilters();
    });
  }
}

export async function openRloProductPicker(direction, targetRow, customOptions = null) {
  let resolvedDirection = direction;
  let resolvedTargetRow = targetRow;
  let resolvedOptions = customOptions;

  if (resolvedDirection === 1) resolvedDirection = 'incoming';
  if (resolvedDirection === 2) resolvedDirection = 'outgoing';

  if (
    !resolvedOptions &&
    resolvedTargetRow &&
    typeof resolvedTargetRow === 'object' &&
    !(resolvedTargetRow instanceof Element) &&
    ('commerce' in resolvedTargetRow || 'onSelect' in resolvedTargetRow || 'zIndex' in resolvedTargetRow)
  ) {
    resolvedOptions = resolvedTargetRow;
    resolvedTargetRow = null;
  }

  let commerce = '';
  if (resolvedOptions && resolvedOptions.commerce) {
    commerce = String(resolvedOptions.commerce).trim();
  } else {
    commerce = document.getElementById('rlo-select-commerce')
      ? String(document.getElementById('rlo-select-commerce').value || '').trim()
      : '';
  }

  if (!commerce) {
    if (typeof Swal !== 'undefined') {
      Swal.fire({
        title: 'Comercio no seleccionado',
        text: 'Por favor, selecciona primero el comercio para cargar su catálogo de productos.',
        icon: 'info',
        confirmButtonText: 'Entendido',
        confirmButtonColor: 'var(--color-primary)'
      });
    } else {
      alert('Por favor, selecciona primero el comercio para cargar su catálogo de productos.');
    }
    return;
  }

  window.rloPickerState.direction = resolvedDirection;
  window.rloPickerState.targetRow = resolvedTargetRow;
  window.rloPickerState.onSelect = (resolvedOptions && typeof resolvedOptions.onSelect === 'function') ? resolvedOptions.onSelect : null;
  window.rloPickerState.activeTalla = '';
  window.rloPickerState.activeColor = '';
  window.rloPickerState.activeVar1 = '';
  window.rloPickerState.activeVar2 = '';
  window.rloPickerState.activeSearch = '';
  window.rloPickerState.stockOnly = resolvedOptions?.stockOnly !== undefined ? Boolean(resolvedOptions.stockOnly) : (resolvedDirection === 'outgoing');
  window.rloPickerState.renderLimit = 80;

  bindRloPickerEvents();

  const badge = document.getElementById('rlo-picker-commerce-badge');
  if (badge) badge.textContent = commerce;

  const dirBadge = document.getElementById('rlo-picker-direction-badge');
  if (dirBadge) {
    if (resolvedDirection === 'outgoing') {
      dirBadge.innerHTML = '<i class="ri-logout-box-line"></i> Producto de Reemplazo (Salida)';
      dirBadge.style.cssText = 'font-size: 0.72rem; font-weight: 700; padding: 0.18rem 0.6rem; border-radius: 9999px; background: rgba(16, 185, 129, 0.12); color: #059669; border: 1px solid rgba(16, 185, 129, 0.3); display: inline-flex; align-items: center; gap: 0.25rem;';
    } else {
      dirBadge.innerHTML = '<i class="ri-login-box-line"></i> Producto Devuelto (Ingreso)';
      dirBadge.style.cssText = 'font-size: 0.72rem; font-weight: 700; padding: 0.18rem 0.6rem; border-radius: 9999px; background: rgba(37, 99, 235, 0.1); color: var(--color-primary); border: 1px solid rgba(37, 99, 235, 0.25); display: inline-flex; align-items: center; gap: 0.25rem;';
    }
  }

  const searchInput = document.getElementById('rlo-picker-search');
  if (searchInput) searchInput.value = '';
  const clearX = document.getElementById('btn-rlo-picker-search-clear');
  if (clearX) clearX.style.display = 'none';
  const feedbackEl = document.getElementById('rlo-picker-scan-feedback');
  if (feedbackEl) {
    feedbackEl.className = 'pos-finder-scan-feedback';
    feedbackEl.innerHTML = '';
  }

  const pickerModal = document.getElementById('modal-rlo-product-picker');
  if (pickerModal) {
    pickerModal.style.zIndex = String(resolvedOptions?.zIndex || 1350);
    pickerModal.classList.add('active');
  }

  const needsLoad =
    window.rloLoadedCommerce !== commerce ||
    window.rloCatalogLoadingCommerce === commerce ||
    !Array.isArray(window.rloCatalogProducts) ||
    window.rloCatalogProducts.length === 0;

  if (needsLoad) {
    const listContainer = document.getElementById('rlo-picker-list-container');
    const countSpan = document.getElementById('rlo-picker-results-count');
    const filterBarLoading = document.getElementById('rlo-picker-variant-filters-bar');
    const chipsLoading = document.getElementById('rlo-picker-active-chips');
    if (filterBarLoading) filterBarLoading.innerHTML = '';
    if (chipsLoading) {
      chipsLoading.style.display = 'none';
      chipsLoading.innerHTML = '';
    }
    if (countSpan) countSpan.textContent = 'Cargando catálogo completo...';
    if (listContainer) {
      listContainer.innerHTML = `
        <div style="text-align: center; padding: 3rem 1rem; color: var(--color-text-muted);">
          <i class="ri-loader-4-line" style="font-size: 2.2rem; display: inline-block; animation: spin 1s linear infinite; color: var(--color-primary); margin-bottom: 0.6rem;"></i>
          <strong style="display: block; font-size: 0.95rem; color: var(--color-text-main);">Cargando catálogo de ${escHtml(commerce)}...</strong>
          <span style="font-size: 0.825rem;">Obteniendo productos, variantes, códigos de barra y stock disponible.</span>
        </div>
      `;
    }
    await loadRloCatalog(commerce);
  }

  renderRloPickerFilters();
  renderRloPickerProducts(false);

  setTimeout(() => {
    if (searchInput) searchInput.focus();
  }, 80);
}

export function closeRloProductPicker() {
  const pickerModal = document.getElementById('modal-rlo-product-picker');
  if (pickerModal) pickerModal.classList.remove('active');
}

export function loadMoreRloPickerProducts() {
  window.rloPickerState.renderLimit = (window.rloPickerState.renderLimit || 80) + 80;
  renderRloPickerProducts(true);
}

export async function selectRloPickerProduct(productId) {
  const product = (window.rloCatalogProducts || []).find(p => p.id === productId);
  if (!product) return;

  const isOut = window.rloPickerState.direction === 'outgoing';
  if (isOut && (product.available_stock || 0) <= 0 && typeof Swal !== 'undefined') {
    const res = await Swal.fire({
      title: 'Sin Stock en Bodega',
      text: `El producto "${product.name}" no tiene stock físico disponible en el WMS (0 unidades). Para procesar el despacho de cambio se requiere stock. ¿Deseas seleccionarlo de todos modos?`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Sí, seleccionar',
      cancelButtonText: 'Elegir otro producto',
      confirmButtonColor: 'var(--color-primary)'
    });
    if (!res.isConfirmed) return;
  }

  if (typeof window.rloPickerState.onSelect === 'function') {
    window.rloPickerState.onSelect(product, window.rloPickerState.targetRow, window.rloPickerState.direction);
  } else if (window.rloPickerState.targetRow && typeof window.setRloRowProduct === 'function') {
    window.setRloRowProduct(window.rloPickerState.targetRow, product, window.rloPickerState.direction);
  }

  closeRloProductPicker();
}

// Exponer en window para compatibilidad total con handlers inline y módulos existentes
window.normalizeRloSearchText = normalizeRloSearchText;
window.extractRloProductVariants = extractRloProductVariants;
window.renderRloVariantBadgesHtml = renderRloVariantBadgesHtml;
window.openRloImageLightbox = openRloImageLightbox;
window.loadRloCatalog = loadRloCatalog;
window.openRloProductPicker = openRloProductPicker;
window.closeRloProductPicker = closeRloProductPicker;
window.loadMoreRloPickerProducts = loadMoreRloPickerProducts;
window.renderRloPickerFilters = renderRloPickerFilters;
window.renderRloPickerProducts = renderRloPickerProducts;
window.filterAndRankRloCatalog = filterAndRankRloCatalog;
window.clearAllRloPickerFilters = clearAllRloPickerFilters;
window.selectRloPickerProduct = selectRloPickerProduct;
window.bindRloPickerEvents = bindRloPickerEvents;
