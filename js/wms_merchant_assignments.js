// ============================================================================
// WMS STOCKA — Asignación Operativa de Comercios por Usuario Admin (Torre de Control)
// Módulo autocontenido para:
//  1. Cargar y cachear usuarios admin (`profiles` con role = 'admin') y sus colores.
//  2. Cargar y persistir asignaciones en `comercios_adicional_config.assigned_admin_user_id`.
//  3. Renderizar el selector enriquecido "Comercio / Cliente" en Torre de Control
//     (buscador, distintivo de color por usuario, ordenamiento Mis comercios / Por usuario / A-Z,
//      y filtro rápido por cartera de usuario).
//  4. Modal rápido de gestión individual/masiva de asignaciones y colores distintivos.
// ============================================================================

import { supabase } from './supabase.js';

const SORT_MODE_STORAGE_KEY = 'wms_ct_merchant_sort_mode_v1';
const USER_COLOR_PALETTE = [
  { hex: '#6366f1', name: 'Índigo' },
  { hex: '#10b981', name: 'Esmeralda' },
  { hex: '#f59e0b', name: 'Ámbar' },
  { hex: '#ec4899', name: 'Rosa' },
  { hex: '#0ea5e9', name: 'Celeste' },
  { hex: '#8b5cf6', name: 'Violeta' },
  { hex: '#ef4444', name: 'Coral' },
  { hex: '#14b8a6', name: 'Turquesa' }
];

const state = {
  loaded: false,
  loadingPromise: null,
  migrationMissing: false,
  adminUsers: [],
  adminUsersById: new Map(),
  assignmentsByKey: new Map(), // UPPER_COMERCIO -> { comercio, comercio_id, assigned_admin_user_id, assigned_admin_updated_at, activo }
  catalogMerchants: [], // [{ id, nombre, sigla, activo }]
  dailyReviewsByKey: new Map(), // UPPER_COMERCIO -> { review_date, comercio_key, comercio, ecommerce_ok, ecommerce_checked_at, ecommerce_checked_by, ecommerce_checked_by_name, marketplace_ok, marketplace_checked_at, marketplace_checked_by, marketplace_checked_by_name }
  reviewsDate: null,
  reviewsLoaded: false,
  reviewsLoadingPromise: null,
  reviewsMigrationMissing: false,
  onlyPendingFilter: false,
  sortMode: loadSavedSortMode(), // 'mine_first' | 'by_user' | 'az'
  popoverOpen: false,
  popoverSearch: '',
  highlightedIndex: -1,
  modalFilterUserId: 'ALL',
  modalSearch: '',
  modalShowInactive: false,
  modalSelectedSet: new Set()
};

const DAILY_REVIEWS_FALLBACK_LS_PREFIX = 'wms_ct_daily_reviews_fallback_v1_';
const MARKETPLACE_PLATFORM_TOKENS = [
  'mercadolibre',
  'mercado libre',
  'meli',
  'falabella',
  'paris',
  'ripley',
  'walmart',
  'linio',
  'lider',
  'dafiti',
  'cencosud',
  'shein',
  'marketplace'
];

export function getChileTodayDateStr() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Santiago',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch (_) {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
}

function formatShortChileDate(ymd) {
  if (!ymd || !ymd.includes('-')) return ymd || '';
  const parts = ymd.split('-');
  return `${parts[2]}/${parts[1]}`;
}

function formatChileTime(iso) {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('es-CL', {
      timeZone: 'America/Santiago',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date(iso));
  } catch (_) {
    return '';
  }
}

function isMarketplaceOrder(order) {
  if (!order) return false;
  const eff = typeof window.getOrderEffectiveOrigen === 'function'
    ? window.getOrderEffectiveOrigen(order)
    : '';
  const raw = `${order.external_platform || ''} ${order.origen || ''} ${eff || ''}`.toLowerCase();
  if (!raw.trim()) return false;
  return MARKETPLACE_PLATFORM_TOKENS.some(tok => raw.includes(tok));
}

function getCurrentAdminDisplayName() {
  const meId = getCurrentAdminUserId();
  const meMeta = meId ? getAdminUserMeta(meId) : null;
  if (meMeta?.shortName) return meMeta.fullName;
  return (
    window.currentUserProfile?.full_name ||
    window.currentAdminProfile?.full_name ||
    window.currentAdminUser?.email ||
    'Admin'
  );
}

function getEmptyReviewRecord(comercioName, todayStr) {
  const clean = String(comercioName || '').trim();
  return {
    review_date: todayStr || getChileTodayDateStr(),
    comercio_key: normKey(clean),
    comercio: clean,
    ecommerce_ok: false,
    ecommerce_checked_at: null,
    ecommerce_checked_by: null,
    ecommerce_checked_by_name: null,
    marketplace_ok: false,
    marketplace_checked_at: null,
    marketplace_checked_by: null,
    marketplace_checked_by_name: null
  };
}

export function getMerchantDailyReview(comercioName) {
  const todayStr = getChileTodayDateStr();
  if (state.reviewsDate && state.reviewsDate !== todayStr) {
    state.dailyReviewsByKey = new Map();
    state.reviewsDate = todayStr;
    state.reviewsLoaded = false;
  }
  const k = normKey(comercioName);
  if (!k) return getEmptyReviewRecord('', todayStr);
  return state.dailyReviewsByKey.get(k) || getEmptyReviewRecord(comercioName, todayStr);
}

function isMerchantFullyReviewed(entry) {
  const rev = entry.review || getEmptyReviewRecord(entry.name);
  const hasEc = (entry.ecCount || 0) > 0;
  const hasMk = (entry.mkCount || 0) > 0;
  if (hasEc && hasMk) return Boolean(rev.ecommerce_ok && rev.marketplace_ok);
  if (hasEc) return Boolean(rev.ecommerce_ok);
  if (hasMk) return Boolean(rev.marketplace_ok);
  return Boolean(rev.ecommerce_ok || rev.marketplace_ok);
}

function readFallbackReviewsFromStorage(todayStr) {
  try {
    const raw = localStorage.getItem(DAILY_REVIEWS_FALLBACK_LS_PREFIX + todayStr);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    const map = new Map();
    if (parsed && typeof parsed === 'object') {
      Object.entries(parsed).forEach(([k, v]) => {
        if (v && typeof v === 'object') map.set(k, v);
      });
    }
    return map;
  } catch (_) {
    return new Map();
  }
}

function writeFallbackReviewsToStorage(todayStr) {
  try {
    const obj = {};
    state.dailyReviewsByKey.forEach((v, k) => {
      if (v.ecommerce_ok || v.marketplace_ok) obj[k] = v;
    });
    localStorage.setItem(DAILY_REVIEWS_FALLBACK_LS_PREFIX + todayStr, JSON.stringify(obj));
  } catch (_) {}
}

window.wmsMerchantAssignmentsState = state;
if (typeof window.wmsAssignedUserFilter === 'undefined') {
  window.wmsAssignedUserFilter = '';
}

function loadSavedSortMode() {
  try {
    const saved = localStorage.getItem(SORT_MODE_STORAGE_KEY);
    if (saved === 'mine_first' || saved === 'by_user' || saved === 'az') return saved;
  } catch (_) {}
  return 'mine_first';
}

function saveSortMode(mode) {
  state.sortMode = mode;
  try {
    localStorage.setItem(SORT_MODE_STORAGE_KEY, mode);
  } catch (_) {}
}

function escapeHtml(str) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normKey(name) {
  return String(name || '').trim().toUpperCase();
}

function hexToRgb(hex) {
  const clean = String(hex || '#6366f1').replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return { r: 99, g: 102, b: 241 };
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function rgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getUserInitials(name, email) {
  const src = String(name || '').trim();
  if (src) {
    const parts = src.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return src.slice(0, 2).toUpperCase();
  }
  const em = String(email || '').trim();
  if (em) return em.slice(0, 2).toUpperCase();
  return 'AD';
}

function buildAdminUsersList(rawProfiles) {
  const sorted = (rawProfiles || [])
    .filter(p => p && p.id)
    .slice()
    .sort((a, b) => {
      const na = String(a.full_name || a.email || '').toLowerCase();
      const nb = String(b.full_name || b.email || '').toLowerCase();
      return na.localeCompare(nb, 'es');
    });

  // Contar nombres repetidos para desambiguar shortName
  const firstWordCounts = new Map();
  sorted.forEach(p => {
    const first = String(p.full_name || '').trim().split(/\s+/)[0]?.toLowerCase() || '';
    if (first) firstWordCounts.set(first, (firstWordCounts.get(first) || 0) + 1);
  });

  const users = sorted.map((p, idx) => {
    const fullName = String(p.full_name || '').trim() || String(p.email || 'Admin').split('@')[0];
    const parts = fullName.split(/\s+/).filter(Boolean);
    const first = parts[0] || fullName;
    const isDupFirst = (firstWordCounts.get(first.toLowerCase()) || 0) > 1;
    const shortName = (isDupFirst && parts[1]) ? `${first} ${parts[1][0].toUpperCase()}.` : first;
    const validHex = (p.admin_badge_color && /^#[0-9a-fA-F]{6}$/.test(String(p.admin_badge_color).trim()))
      ? String(p.admin_badge_color).trim()
      : USER_COLOR_PALETTE[idx % USER_COLOR_PALETTE.length].hex;

    return {
      id: p.id,
      fullName,
      shortName,
      email: p.email || '',
      initials: getUserInitials(fullName, p.email),
      color: validHex,
      hasCustomColor: Boolean(p.admin_badge_color)
    };
  });

  state.adminUsers = users;
  state.adminUsersById = new Map(users.map(u => [u.id, u]));
  return users;
}

export function getCurrentAdminUserId() {
  return (
    window.currentAdminUser?.id ||
    window.currentUserProfile?.id ||
    window.currentAdminProfile?.id ||
    null
  );
}

export function getMerchantAssignedUser(comercioName) {
  const key = normKey(comercioName);
  if (!key) return null;
  const rec = state.assignmentsByKey.get(key);
  if (!rec || !rec.assigned_admin_user_id) return null;
  return state.adminUsersById.get(rec.assigned_admin_user_id) || null;
}

export function getMerchantAssignedUserId(comercioName) {
  const key = normKey(comercioName);
  if (!key) return null;
  return state.assignmentsByKey.get(key)?.assigned_admin_user_id || null;
}

export function getAdminUserMeta(userId) {
  if (!userId) return null;
  return state.adminUsersById.get(userId) || null;
}

export function getMerchantsForAssignedUserFilter(userFilterId) {
  if (!userFilterId) return [];
  const allNames = new Set();
  state.assignmentsByKey.forEach(rec => {
    if (rec?.comercio) allNames.add(rec.comercio);
  });
  (window.loadedOrders || []).forEach(o => {
    if (o?.comercio) allNames.add(String(o.comercio).trim());
  });
  (window.allKnownComerciosSet || []).forEach(c => {
    if (c) allNames.add(String(c).trim());
  });

  const result = [];
  allNames.forEach(name => {
    const uid = getMerchantAssignedUserId(name);
    if (userFilterId === '__UNASSIGNED__') {
      if (!uid) result.push(name);
    } else if (uid === userFilterId) {
      result.push(name);
    }
  });
  return result.sort((a, b) => a.localeCompare(b, 'es'));
}

export function doesOrderMatchAssignedUserFilter(order, userFilterId) {
  if (!userFilterId) return true;
  if (!order || !order.comercio) return userFilterId === '__UNASSIGNED__';
  const uid = getMerchantAssignedUserId(order.comercio);
  if (userFilterId === '__UNASSIGNED__') return !uid;
  return uid === userFilterId;
}

// ============================================================================
// 1. CARGA Y PERSISTENCIA EN SUPABASE
// ============================================================================

export async function loadWmsMerchantAssignments(force = false) {
  if (state.loaded && !force) return state;
  if (state.loadingPromise && !force) return state.loadingPromise;

  state.loadingPromise = (async () => {
    try {
      // 1) Cargar usuarios admin
      let adminRows = [];
      let profRes = await supabase
        .from('profiles')
        .select('id, full_name, email, role, admin_badge_color')
        .eq('role', 'admin')
        .order('full_name', { ascending: true });

      if (profRes.error && (profRes.error.code === '42703' || String(profRes.error.message || '').includes('admin_badge_color'))) {
        state.migrationMissing = true;
        profRes = await supabase
          .from('profiles')
          .select('id, full_name, email, role')
          .eq('role', 'admin')
          .order('full_name', { ascending: true });
      }
      if (!profRes.error && Array.isArray(profRes.data)) {
        adminRows = profRes.data;
      }
      buildAdminUsersList(adminRows);

      // 2) Cargar asignaciones en comercios_adicional_config
      let cfgRows = [];
      let cfgRes = await supabase
        .from('comercios_adicional_config')
        .select('comercio, comercio_id, assigned_admin_user_id, assigned_admin_updated_at, activo, onboarding_checklist');

      if (cfgRes.error && (cfgRes.error.code === '42703' || String(cfgRes.error.message || '').includes('assigned_admin_user_id'))) {
        state.migrationMissing = true;
        cfgRes = await supabase
          .from('comercios_adicional_config')
          .select('comercio, comercio_id, activo, onboarding_checklist');
      } else if (!cfgRes.error) {
        state.migrationMissing = false;
      }

      if (!cfgRes.error && Array.isArray(cfgRes.data)) {
        cfgRows = cfgRes.data;
      }

      // 3) Cargar catálogo maestro de comercios (v_comercios_config)
      let vComRows = [];
      try {
        const { data: vc } = await supabase
          .from('v_comercios_config')
          .select('id, nombre, sigla')
          .order('nombre', { ascending: true });
        if (Array.isArray(vc)) vComRows = vc;
      } catch (_) {}

      const newMap = new Map();
      cfgRows.forEach(row => {
        if (!row?.comercio) return;
        const cleanName = String(row.comercio).trim();
        const isActive = typeof window.isMerchantConfigActive === 'function'
          ? window.isMerchantConfigActive(row)
          : (row.activo !== false && row.onboarding_checklist?.comercio_activo !== false);
        newMap.set(normKey(cleanName), {
          comercio: cleanName,
          comercio_id: row.comercio_id || null,
          assigned_admin_user_id: row.assigned_admin_user_id || null,
          assigned_admin_updated_at: row.assigned_admin_updated_at || null,
          activo: isActive
        });
      });

      // Combinar catálogo completo (v_comercios_config + cualquier comercio en config)
      const catalogByKey = new Map();
      vComRows.forEach(c => {
        if (!c?.nombre) return;
        const clean = String(c.nombre).trim();
        const k = normKey(clean);
        const cfg = newMap.get(k);
        catalogByKey.set(k, {
          id: c.id || cfg?.comercio_id || null,
          nombre: cfg?.comercio || clean,
          sigla: c.sigla || '',
          activo: cfg ? cfg.activo : true
        });
      });
      newMap.forEach((cfg, k) => {
        if (!catalogByKey.has(k)) {
          catalogByKey.set(k, {
            id: cfg.comercio_id || null,
            nombre: cfg.comercio,
            sigla: '',
            activo: cfg.activo
          });
        }
      });

      state.assignmentsByKey = newMap;
      state.catalogMerchants = Array.from(catalogByKey.values())
        .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
      state.loaded = true;

      // Sincronizar hacia caches de admin.js si ya existen
      if (window.loadedCommerceConfigsMap) {
        newMap.forEach(rec => {
          if (window.loadedCommerceConfigsMap[rec.comercio]) {
            window.loadedCommerceConfigsMap[rec.comercio].assigned_admin_user_id = rec.assigned_admin_user_id;
            window.loadedCommerceConfigsMap[rec.comercio].assigned_admin_updated_at = rec.assigned_admin_updated_at;
          }
        });
      }

      // Cargar revisión diaria compartida en paralelo (no bloqueante)
      loadWmsDailyReviews(false).catch(() => {});

      syncWmsMerchantPickerUI();
      return state;
    } catch (err) {
      console.warn('[WMS Merchant Assignments] Error cargando asignaciones:', err);
      return state;
    } finally {
      state.loadingPromise = null;
    }
  })();

  return state.loadingPromise;
}

export async function loadWmsDailyReviews(force = false) {
  const todayStr = getChileTodayDateStr();
  const dateChanged = state.reviewsDate !== todayStr;
  if (dateChanged) {
    state.dailyReviewsByKey = new Map();
    state.reviewsDate = todayStr;
    state.reviewsLoaded = false;
  }
  if (state.reviewsLoaded && !force) return state.dailyReviewsByKey;
  if (state.reviewsLoadingPromise && !force) return state.reviewsLoadingPromise;

  state.reviewsLoadingPromise = (async () => {
    try {
      const { data, error } = await supabase
        .from('wms_merchant_daily_reviews')
        .select('review_date, comercio_key, comercio, ecommerce_ok, ecommerce_checked_at, ecommerce_checked_by, ecommerce_checked_by_name, marketplace_ok, marketplace_checked_at, marketplace_checked_by, marketplace_checked_by_name')
        .eq('review_date', todayStr);

      if (error) {
        const msg = String(error.message || '');
        if (error.code === '42P01' || error.code === 'PGRST205' || msg.includes('wms_merchant_daily_reviews')) {
          state.reviewsMigrationMissing = true;
          state.dailyReviewsByKey = readFallbackReviewsFromStorage(todayStr);
          state.reviewsDate = todayStr;
          state.reviewsLoaded = true;
          syncWmsMerchantPickerUI();
          return state.dailyReviewsByKey;
        }
        throw error;
      }

      state.reviewsMigrationMissing = false;
      const nextMap = new Map();
      (data || []).forEach(row => {
        if (!row?.comercio_key) return;
        nextMap.set(normKey(row.comercio_key), {
          ...row,
          comercio_key: normKey(row.comercio_key),
          ecommerce_ok: Boolean(row.ecommerce_ok),
          marketplace_ok: Boolean(row.marketplace_ok)
        });
      });
      state.dailyReviewsByKey = nextMap;
      state.reviewsDate = todayStr;
      state.reviewsLoaded = true;
      syncWmsMerchantPickerUI();
      return nextMap;
    } catch (err) {
      console.warn('[WMS Daily Reviews] Error cargando revisión diaria:', err);
      return state.dailyReviewsByKey;
    } finally {
      state.reviewsLoadingPromise = null;
    }
  })();

  return state.reviewsLoadingPromise;
}

export async function toggleMerchantDailyReview(comercioName, channel) {
  const cleanName = String(comercioName || '').trim();
  const k = normKey(cleanName);
  if (!k || (channel !== 'ecommerce' && channel !== 'marketplace')) return;

  const todayStr = getChileTodayDateStr();
  if (state.reviewsDate && state.reviewsDate !== todayStr) {
    state.dailyReviewsByKey = new Map();
    state.reviewsDate = todayStr;
  }

  const prevRec = state.dailyReviewsByKey.get(k)
    ? { ...state.dailyReviewsByKey.get(k) }
    : getEmptyReviewRecord(cleanName, todayStr);

  const nextVal = channel === 'ecommerce' ? !prevRec.ecommerce_ok : !prevRec.marketplace_ok;
  const nowIso = new Date().toISOString();
  const meId = getCurrentAdminUserId();
  const meName = getCurrentAdminDisplayName();

  const nextRec = {
    ...prevRec,
    review_date: todayStr,
    comercio_key: k,
    comercio: prevRec.comercio || cleanName,
    updated_at: nowIso
  };

  if (channel === 'ecommerce') {
    nextRec.ecommerce_ok = nextVal;
    nextRec.ecommerce_checked_at = nextVal ? nowIso : null;
    nextRec.ecommerce_checked_by = nextVal ? meId : null;
    nextRec.ecommerce_checked_by_name = nextVal ? meName : null;
  } else {
    nextRec.marketplace_ok = nextVal;
    nextRec.marketplace_checked_at = nextVal ? nowIso : null;
    nextRec.marketplace_checked_by = nextVal ? meId : null;
    nextRec.marketplace_checked_by_name = nextVal ? meName : null;
  }

  // Actualización optimista inmediata
  state.dailyReviewsByKey.set(k, nextRec);
  state.reviewsDate = todayStr;
  syncWmsMerchantPickerUI();

  if (state.reviewsMigrationMissing) {
    writeFallbackReviewsToStorage(todayStr);
    return nextRec;
  }

  try {
    const { error } = await supabase
      .from('wms_merchant_daily_reviews')
      .upsert(nextRec, { onConflict: 'review_date,comercio_key' });

    if (error) {
      const msg = String(error.message || '');
      if (error.code === '42P01' || error.code === 'PGRST205' || msg.includes('wms_merchant_daily_reviews')) {
        state.reviewsMigrationMissing = true;
        writeFallbackReviewsToStorage(todayStr);
        return nextRec;
      }
      throw error;
    }
    return nextRec;
  } catch (err) {
    console.error('[WMS Daily Reviews] Error guardando check:', err);
    // Revertir cambio optimista
    state.dailyReviewsByKey.set(k, prevRec);
    syncWmsMerchantPickerUI();
    if (window.Swal) {
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'error',
        title: 'No se pudo guardar el check de revisión',
        showConfirmButton: false,
        timer: 2600
      });
    }
    return prevRec;
  }
}

export async function resetWmsDailyReviews(scope = 'all') {
  const todayStr = getChileTodayDateStr();
  const meId = getCurrentAdminUserId();
  let keysToClear = [];

  if (scope === 'mine' && meId) {
    state.dailyReviewsByKey.forEach((rec, k) => {
      if (getMerchantAssignedUserId(rec.comercio || k) === meId) {
        keysToClear.push(k);
      }
    });
  } else {
    keysToClear = Array.from(state.dailyReviewsByKey.keys());
  }

  if (keysToClear.length === 0) {
    syncWmsMerchantPickerUI();
    return 0;
  }

  const backup = new Map(state.dailyReviewsByKey);
  keysToClear.forEach(k => state.dailyReviewsByKey.delete(k));
  syncWmsMerchantPickerUI();

  if (state.reviewsMigrationMissing) {
    writeFallbackReviewsToStorage(todayStr);
    return keysToClear.length;
  }

  try {
    let q = supabase
      .from('wms_merchant_daily_reviews')
      .delete()
      .eq('review_date', todayStr);
    if (scope === 'mine' && meId) {
      q = q.in('comercio_key', keysToClear);
    }
    const { error } = await q;
    if (error) throw error;
    return keysToClear.length;
  } catch (err) {
    console.error('[WMS Daily Reviews] Error limpiando checks de hoy:', err);
    state.dailyReviewsByKey = backup;
    syncWmsMerchantPickerUI();
    if (window.Swal) {
      Swal.fire('Error', 'No se pudieron limpiar los checks de hoy: ' + err.message, 'error');
    }
    return 0;
  }
}

export async function saveMerchantAssignedUsers(commerceNames, assignedUserId) {
  const names = Array.isArray(commerceNames) ? commerceNames : [commerceNames];
  const cleanNames = [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))];
  if (cleanNames.length === 0) return { ok: true, count: 0 };

  const targetUid = assignedUserId ? String(assignedUserId).trim() : null;
  const nowIso = new Date().toISOString();

  const payloads = cleanNames.map(name => {
    const k = normKey(name);
    const existing = state.assignmentsByKey.get(k);
    const cat = state.catalogMerchants.find(m => normKey(m.nombre) === k);
    const canonicalName = existing?.comercio || cat?.nombre || name;
    return {
      comercio: canonicalName,
      comercio_id: existing?.comercio_id || cat?.id || null,
      assigned_admin_user_id: targetUid,
      assigned_admin_updated_at: nowIso
    };
  });

  const { error } = await supabase
    .from('comercios_adicional_config')
    .upsert(payloads, { onConflict: 'comercio' });

  if (error) {
    if (error.code === '42703' || String(error.message || '').includes('assigned_admin_user_id')) {
      state.migrationMissing = true;
      throw new Error('Falta ejecutar la migración SQL (20261221_comercios_assigned_admin_user.sql) en Supabase para guardar asignaciones.');
    }
    throw error;
  }

  // Actualizar caches en memoria inmediatamente
  payloads.forEach(p => {
    const k = normKey(p.comercio);
    const prev = state.assignmentsByKey.get(k) || {};
    state.assignmentsByKey.set(k, {
      ...prev,
      comercio: p.comercio,
      comercio_id: p.comercio_id || prev.comercio_id || null,
      assigned_admin_user_id: targetUid,
      assigned_admin_updated_at: nowIso,
      activo: prev.activo !== undefined ? prev.activo : true
    });

    if (window.loadedCommerceConfigsMap) {
      if (!window.loadedCommerceConfigsMap[p.comercio]) {
        window.loadedCommerceConfigsMap[p.comercio] = { comercio: p.comercio };
      }
      window.loadedCommerceConfigsMap[p.comercio].assigned_admin_user_id = targetUid;
      window.loadedCommerceConfigsMap[p.comercio].assigned_admin_updated_at = nowIso;
    }

    if (Array.isArray(window.cachedAdminMerchants)) {
      const m = window.cachedAdminMerchants.find(x => normKey(x.nombre) === k);
      if (m) {
        const uObj = targetUid ? getAdminUserMeta(targetUid) : null;
        m.assigned_admin_user_id = targetUid;
        m.assigned_admin_updated_at = nowIso;
        m.assigned_admin_user = uObj;
        m.assigned_admin_name = uObj?.fullName || '';
        m.assigned_admin_email = uObj?.email || '';
      }
    }
  });

  // Re-sincronizar Torre de Control y Configuración de Comercios en vivo
  syncWmsMerchantPickerUI();
  if (window.wmsAssignedUserFilter && typeof window.applyWmsFiltersAndRender === 'function') {
    window.wmsCurrentPage = 1;
    window.applyWmsFiltersAndRender();
  }
  if (typeof window.refreshMerchantsTableUI === 'function' && document.getElementById('merchant-table-body')) {
    window.refreshMerchantsTableUI();
  }

  return { ok: true, count: payloads.length };
}

export async function saveAdminBadgeColor(userId, hexColor) {
  if (!userId || !/^#[0-9a-fA-F]{6}$/.test(String(hexColor || ''))) return;
  const { error } = await supabase
    .from('profiles')
    .update({ admin_badge_color: hexColor })
    .eq('id', userId);

  if (error) {
    if (error.code === '42703' || String(error.message || '').includes('admin_badge_color')) {
      state.migrationMissing = true;
      throw new Error('Falta ejecutar la migración SQL (20261221_comercios_assigned_admin_user.sql) en Supabase para guardar el color distintivo.');
    }
    throw error;
  }

  const u = state.adminUsersById.get(userId);
  if (u) {
    u.color = hexColor;
    u.hasCustomColor = true;
  }
  if (Array.isArray(window.cachedAdminMerchants)) {
    window.cachedAdminMerchants.forEach(m => {
      if (m.assigned_admin_user_id === userId && m.assigned_admin_user) {
        m.assigned_admin_user.color = hexColor;
      }
    });
  }

  syncWmsMerchantPickerUI();
  if (typeof window.refreshMerchantsTableUI === 'function' && document.getElementById('merchant-table-body')) {
    window.refreshMerchantsTableUI();
  }
}

// ============================================================================
// 2. ESTILOS CSS INYECTADOS (LIGHT & DARK THEME COMPATIBLE)
// ============================================================================

function ensureStyles() {
  if (document.getElementById('wms-merchant-assignments-styles')) return;
  const style = document.createElement('style');
  style.id = 'wms-merchant-assignments-styles';
  style.textContent = `
    /* Label + botón rápido en Torre de Control */
    .wms-mp-label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
      margin-bottom: 0.15rem;
    }
    .wms-mp-manage-link {
      border: none;
      background: transparent;
      color: var(--color-primary, #5e17eb);
      font-size: 0.67rem;
      font-weight: 700;
      padding: 0 0.25rem;
      border-radius: 4px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.18rem;
      line-height: 1.25;
      transition: background 0.15s, opacity 0.15s;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .wms-mp-manage-link:hover {
      background: rgba(94, 23, 235, 0.1);
    }

    /* Botón disparador en reemplazo visual del <select id="filter-merchant"> */
    .wms-mp-trigger {
      width: 100%;
      height: 32px;
      padding: 0 0.45rem 0 0.55rem;
      border: 1px solid var(--color-border, #d1d5db);
      border-radius: 6px;
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #111827);
      font-size: 0.78rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
      cursor: pointer;
      text-align: left;
      transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
      box-sizing: border-box;
      min-width: 0;
    }
    .wms-mp-trigger:hover {
      border-color: var(--color-primary, #5e17eb);
    }
    .wms-mp-trigger.is-open,
    .wms-mp-trigger:focus-visible {
      outline: none;
      border-color: var(--color-primary, #5e17eb);
      box-shadow: 0 0 0 2px rgba(94, 23, 235, 0.16);
    }
    .wms-mp-trigger-main {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      min-width: 0;
      flex: 1;
      overflow: hidden;
    }
    .wms-mp-trigger-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }
    .wms-mp-trigger-text.is-active {
      font-weight: 700;
    }
    .wms-mp-trigger-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.18rem;
      flex-shrink: 0;
    }
    .wms-mp-clear-btn {
      width: 18px;
      height: 18px;
      border-radius: 99px;
      border: none;
      background: rgba(148, 163, 184, 0.22);
      color: var(--color-text-muted, #64748b);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.76rem;
      cursor: pointer;
      padding: 0;
      transition: background 0.15s, color 0.15s;
    }
    .wms-mp-clear-btn:hover {
      background: rgba(239, 68, 68, 0.18);
      color: #dc2626;
    }
    .wms-mp-chevron {
      font-size: 0.95rem;
      color: var(--color-text-muted, #64748b);
      transition: transform 0.18s ease;
    }
    .wms-mp-trigger.is-open .wms-mp-chevron {
      transform: rotate(180deg);
    }

    /* Badges compactos de usuario */
    .wms-user-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      padding: 0.1rem 0.42rem 0.1rem 0.22rem;
      border-radius: 99px;
      font-size: 0.67rem;
      font-weight: 700;
      line-height: 1.25;
      white-space: nowrap;
      border: 1px solid transparent;
      flex-shrink: 0;
      max-width: 135px;
    }
    .wms-user-pill-avatar {
      width: 16px;
      height: 16px;
      border-radius: 99px;
      color: #ffffff;
      font-size: 0.57rem;
      font-weight: 800;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      letter-spacing: -0.02em;
    }
    .wms-user-pill-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .wms-user-pill--unassigned {
      background: rgba(148, 163, 184, 0.12);
      color: var(--color-text-muted, #64748b);
      border-color: rgba(148, 163, 184, 0.28);
      font-weight: 600;
      padding: 0.1rem 0.42rem;
    }

    /* Popover flotante de Torre de Control */
    .wms-mp-popover {
      position: fixed;
      z-index: 10050;
      width: 468px;
      max-width: calc(100vw - 20px);
      background: var(--color-surface, #ffffff);
      border: 1px solid var(--color-border, #d1d5db);
      border-radius: 10px;
      box-shadow: 0 16px 40px rgba(15, 23, 42, 0.18), 0 4px 12px rgba(15, 23, 42, 0.08);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      animation: wmsMpFadeIn 0.12s ease-out;
    }
    @keyframes wmsMpFadeIn {
      from { opacity: 0; transform: translateY(-4px); }
      to { opacity: 1; transform: translateY(0); }
    }
    [data-theme="dark"] .wms-mp-popover,
    html[data-theme="dark"] .wms-mp-popover {
      background: #1e293b;
      border-color: #334155;
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.45);
    }

    .wms-mp-pop-top {
      padding: 0.6rem 0.65rem 0.5rem 0.65rem;
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      background: var(--color-bg, #f8fafc);
      display: flex;
      flex-direction: column;
      gap: 0.48rem;
    }
    [data-theme="dark"] .wms-mp-pop-top,
    html[data-theme="dark"] .wms-mp-pop-top {
      background: #0f172a;
      border-color: #334155;
    }

    .wms-mp-search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .wms-mp-search-wrap i.ri-search-line {
      position: absolute;
      left: 0.55rem;
      font-size: 0.85rem;
      color: var(--color-text-muted, #64748b);
      pointer-events: none;
    }
    .wms-mp-search-input {
      width: 100%;
      height: 31px;
      padding: 0 1.7rem 0 1.85rem;
      border: 1px solid var(--color-border, #cbd5e1);
      border-radius: 6px;
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      font-size: 0.78rem;
      outline: none;
      box-sizing: border-box;
    }
    .wms-mp-search-input:focus {
      border-color: var(--color-primary, #5e17eb);
      box-shadow: 0 0 0 2px rgba(94, 23, 235, 0.14);
    }
    [data-theme="dark"] .wms-mp-search-input,
    html[data-theme="dark"] .wms-mp-search-input {
      background: #1e293b;
      border-color: #334155;
      color: #f1f5f9;
    }
    [data-theme="dark"] .wms-mp-user-chip,
    html[data-theme="dark"] .wms-mp-user-chip {
      background: #1e293b;
      border-color: #334155;
      color: #e2e8f0;
    }
    [data-theme="dark"] .wms-assign-color-popover,
    html[data-theme="dark"] .wms-assign-color-popover {
      background: #1e293b;
      border-color: #334155;
    }
    .wms-mp-search-clear {
      position: absolute;
      right: 0.35rem;
      border: none;
      background: transparent;
      color: var(--color-text-muted, #64748b);
      cursor: pointer;
      font-size: 0.88rem;
      display: inline-flex;
      padding: 2px;
    }

    /* Chips de filtro rápido por cartera de usuario */
    .wms-mp-chips-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.28rem;
      align-items: center;
    }
    .wms-mp-user-chip {
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #1e293b);
      border-radius: 99px;
      padding: 0.16rem 0.5rem;
      font-size: 0.69rem;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      cursor: pointer;
      transition: all 0.14s ease;
      line-height: 1.25;
    }
    .wms-mp-user-chip:hover {
      border-color: var(--color-primary, #5e17eb);
      transform: translateY(-0.5px);
    }
    .wms-mp-user-chip.is-selected {
      color: #ffffff !important;
      border-color: transparent !important;
      font-weight: 700;
      box-shadow: 0 2px 6px rgba(15, 23, 42, 0.16);
    }
    .wms-mp-chip-dot {
      width: 7px;
      height: 7px;
      border-radius: 99px;
      flex-shrink: 0;
    }
    .wms-mp-chip-cnt {
      font-size: 0.64rem;
      opacity: 0.8;
      font-variant-numeric: tabular-nums;
    }

    /* Selector de modo de orden */
    .wms-mp-sort-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      font-size: 0.69rem;
      color: var(--color-text-muted, #64748b);
    }
    .wms-mp-sort-seg {
      display: inline-flex;
      background: var(--color-surface, #ffffff);
      border: 1px solid var(--color-border, #cbd5e1);
      border-radius: 6px;
      padding: 2px;
      gap: 2px;
    }
    [data-theme="dark"] .wms-mp-sort-seg,
    html[data-theme="dark"] .wms-mp-sort-seg {
      background: #1e293b;
      border-color: #334155;
    }
    .wms-mp-sort-btn {
      border: none;
      background: transparent;
      color: var(--color-text-muted, #64748b);
      font-size: 0.68rem;
      font-weight: 600;
      padding: 0.18rem 0.45rem;
      border-radius: 4px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      transition: all 0.12s;
      white-space: nowrap;
    }
    .wms-mp-sort-btn.is-active {
      background: var(--color-primary, #5e17eb);
      color: #ffffff;
      font-weight: 700;
    }

    /* Lista scrollable de comercios */
    .wms-mp-list {
      max-height: 330px;
      overflow-y: auto;
      padding: 0.35rem 0;
    }
    .wms-mp-group-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      padding: 0.35rem 0.75rem 0.24rem 0.75rem;
      margin-top: 0.18rem;
      font-size: 0.68rem;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--color-text-muted, #64748b);
      background: var(--color-bg, #f8fafc);
      border-top: 1px solid var(--color-border, #e2e8f0);
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      position: sticky;
      top: 0;
      z-index: 2;
    }
    .wms-mp-group-hdr:first-child {
      margin-top: 0;
      border-top: none;
    }
    [data-theme="dark"] .wms-mp-group-hdr,
    html[data-theme="dark"] .wms-mp-group-hdr {
      background: #0f172a;
      border-color: #334155;
    }
    .wms-mp-group-filter-btn {
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      font-size: 0.63rem;
      font-weight: 700;
      text-transform: none;
      letter-spacing: 0;
      padding: 0.08rem 0.4rem;
      border-radius: 99px;
      cursor: pointer;
      opacity: 0.85;
      transition: opacity 0.14s, transform 0.14s;
    }
    .wms-mp-group-filter-btn:hover {
      opacity: 1;
      transform: scale(1.03);
    }

    .wms-mp-item {
      width: 100%;
      border: none;
      background: transparent;
      color: var(--color-text-main, #0f172a);
      padding: 0.42rem 0.75rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      cursor: pointer;
      text-align: left;
      font-size: 0.79rem;
      transition: background 0.1s;
    }
    .wms-mp-item:hover,
    .wms-mp-item.is-highlighted {
      background: rgba(94, 23, 235, 0.07);
    }
    .wms-mp-item.is-selected {
      background: rgba(94, 23, 235, 0.12);
      font-weight: 700;
    }
    .wms-mp-item.is-reviewed {
      background: rgba(16, 185, 129, 0.065);
    }
    .wms-mp-item.is-reviewed:hover {
      background: rgba(16, 185, 129, 0.12);
    }
    .wms-mp-item.is-reviewed.is-selected {
      background: rgba(16, 185, 129, 0.16);
    }

    /* Barra de revisión diaria (EC / MK) dentro del popover */
    .wms-mp-rev-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.4rem;
      padding-top: 0.38rem;
      border-top: 1px dashed var(--color-border, #cbd5e1);
      font-size: 0.69rem;
      color: var(--color-text-muted, #64748b);
      flex-wrap: wrap;
    }
    .wms-mp-rev-progress {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      font-weight: 700;
      color: var(--color-text-main, #0f172a);
    }
    .wms-mp-rev-progress-pill {
      background: rgba(16, 185, 129, 0.13);
      color: #059669;
      border: 1px solid rgba(16, 185, 129, 0.32);
      border-radius: 99px;
      padding: 0.06rem 0.42rem;
      font-size: 0.66rem;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
    }
    .wms-mp-rev-actions {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
    }
    .wms-mp-pending-btn {
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-muted, #64748b);
      border-radius: 99px;
      padding: 0.14rem 0.48rem;
      font-size: 0.67rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      transition: all 0.14s;
    }
    .wms-mp-pending-btn:hover {
      border-color: #f59e0b;
      color: #b45309;
    }
    .wms-mp-pending-btn.is-active {
      background: #f59e0b;
      border-color: #d97706;
      color: #ffffff;
    }
    .wms-mp-reset-rev-btn {
      border: none;
      background: transparent;
      color: var(--color-text-muted, #64748b);
      border-radius: 4px;
      padding: 0.14rem 0.36rem;
      font-size: 0.67rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.18rem;
      transition: color 0.14s, background 0.14s;
    }
    .wms-mp-reset-rev-btn:hover {
      color: #dc2626;
      background: rgba(239, 68, 68, 0.08);
    }

    /* Checkboxes compactos EC (Ecommerce) y MK (Marketplace) */
    .wms-mp-rev-group {
      display: inline-flex;
      align-items: center;
      gap: 0.24rem;
      flex-shrink: 0;
    }
    .wms-mp-rev-chk {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
      padding: 0.12rem 0.34rem;
      border-radius: 5px;
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #334155);
      font-size: 0.63rem;
      font-weight: 800;
      line-height: 1.15;
      letter-spacing: 0.01em;
      cursor: pointer;
      user-select: none;
      transition: all 0.12s ease;
      white-space: nowrap;
    }
    .wms-mp-rev-chk:hover {
      border-color: #10b981;
      color: #059669;
      transform: translateY(-0.5px);
    }
    .wms-mp-rev-chk-box {
      width: 11px;
      height: 11px;
      border-radius: 3px;
      border: 1.5px solid currentColor;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.62rem;
      flex-shrink: 0;
      opacity: 0.72;
    }
    .wms-mp-rev-chk.is-dimmed {
      opacity: 0.42;
      border-style: dashed;
    }
    .wms-mp-rev-chk.is-dimmed:hover {
      opacity: 0.9;
      border-style: solid;
    }
    .wms-mp-rev-chk.is-checked {
      background: #10b981 !important;
      border-color: #059669 !important;
      border-style: solid !important;
      color: #ffffff !important;
      opacity: 1 !important;
      box-shadow: 0 1px 3px rgba(16, 185, 129, 0.3);
    }
    .wms-mp-rev-chk.is-checked .wms-mp-rev-chk-box {
      border-color: #ffffff;
      background: rgba(255, 255, 255, 0.22);
      opacity: 1;
    }
    .wms-mp-rev-chk--trigger {
      padding: 0.09rem 0.28rem;
      font-size: 0.61rem;
      height: 20px;
      box-sizing: border-box;
    }
    [data-theme="dark"] .wms-mp-rev-chk,
    html[data-theme="dark"] .wms-mp-rev-chk {
      background: #1e293b;
      border-color: #475569;
      color: #cbd5e1;
    }
    [data-theme="dark"] .wms-mp-pending-btn,
    html[data-theme="dark"] .wms-mp-pending-btn {
      background: #1e293b;
      border-color: #334155;
      color: #cbd5e1;
    }
    .wms-mp-group-progress {
      font-size: 0.62rem;
      font-weight: 700;
      opacity: 0.85;
      margin-left: 0.25rem;
      text-transform: none;
      letter-spacing: 0;
      padding: 0.05rem 0.36rem;
      border-radius: 99px;
      background: rgba(16, 185, 129, 0.14);
      color: #059669;
    }
    .wms-mp-item-left {
      display: flex;
      align-items: center;
      gap: 0.42rem;
      min-width: 0;
      flex: 1;
    }
    .wms-mp-item-dot {
      width: 8px;
      height: 8px;
      border-radius: 99px;
      flex-shrink: 0;
    }
    .wms-mp-item-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .wms-mp-item-orders {
      font-size: 0.67rem;
      color: var(--color-text-muted, #64748b);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }
    .wms-mp-item-right {
      display: flex;
      align-items: center;
      gap: 0.32rem;
      flex-shrink: 0;
    }

    /* Footer del popover */
    .wms-mp-pop-footer {
      padding: 0.48rem 0.7rem;
      border-top: 1px solid var(--color-border, #e2e8f0);
      background: var(--color-bg, #f8fafc);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      font-size: 0.7rem;
      color: var(--color-text-muted, #64748b);
    }
    [data-theme="dark"] .wms-mp-pop-footer,
    html[data-theme="dark"] .wms-mp-pop-footer {
      background: #0f172a;
      border-color: #334155;
    }
    .wms-mp-footer-manage-btn {
      border: 1px solid rgba(94, 23, 235, 0.35);
      background: rgba(94, 23, 235, 0.08);
      color: var(--color-primary, #5e17eb);
      border-radius: 6px;
      padding: 0.28rem 0.6rem;
      font-size: 0.73rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      transition: all 0.14s;
    }
    .wms-mp-footer-manage-btn:hover {
      background: var(--color-primary, #5e17eb);
      color: #ffffff;
    }

    /* Modal de Gestión de Asignaciones */
    .wms-assign-cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
      gap: 0.55rem;
    }
    .wms-assign-user-card {
      border: 1.5px solid var(--color-border, #e2e8f0);
      background: var(--color-surface, #ffffff);
      border-radius: 8px;
      padding: 0.55rem 0.65rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.45rem;
      cursor: pointer;
      transition: all 0.14s ease;
      position: relative;
    }
    .wms-assign-user-card:hover {
      border-color: var(--color-primary, #5e17eb);
      transform: translateY(-1px);
    }
    .wms-assign-user-card.is-active {
      box-shadow: 0 3px 10px rgba(15, 23, 42, 0.08);
    }
    [data-theme="dark"] .wms-assign-user-card,
    html[data-theme="dark"] .wms-assign-user-card {
      background: #1e293b;
      border-color: #334155;
    }
    .wms-assign-color-btn {
      width: 22px;
      height: 22px;
      border-radius: 99px;
      border: 2px solid var(--color-surface, #ffffff);
      box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.18);
      cursor: pointer;
      flex-shrink: 0;
      transition: transform 0.14s;
    }
    .wms-assign-color-btn:hover {
      transform: scale(1.14);
    }
    .wms-assign-color-popover {
      position: fixed;
      z-index: 10200;
      background: var(--color-surface, #ffffff);
      border: 1px solid var(--color-border, #cbd5e1);
      border-radius: 8px;
      padding: 0.45rem;
      box-shadow: 0 12px 28px rgba(15, 23, 42, 0.22);
      display: grid;
      grid-template-columns: repeat(4, 24px);
      gap: 0.35rem;
    }
    .wms-assign-row {
      display: grid;
      grid-template-columns: 28px 1fr minmax(175px, 235px) 26px;
      align-items: center;
      gap: 0.55rem;
      padding: 0.48rem 0.7rem;
      border-bottom: 1px solid var(--color-border, #e2e8f0);
      font-size: 0.81rem;
      transition: background 0.12s;
    }
    .wms-assign-row:hover {
      background: rgba(94, 23, 235, 0.035);
    }
    .wms-assign-row.is-checked {
      background: rgba(94, 23, 235, 0.07);
    }
    .wms-assign-status-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 0.92rem;
    }

    /* Pill clickable en tabla Configuración de Comercios */
    .m-op-user-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.34rem;
      padding: 0.22rem 0.52rem 0.22rem 0.3rem;
      border-radius: 99px;
      font-size: 0.73rem;
      font-weight: 700;
      cursor: pointer;
      transition: all 0.15s;
      max-width: 170px;
      line-height: 1.2;
    }
    .m-op-user-badge:hover {
      filter: brightness(0.95);
      transform: translateY(-0.5px);
    }
    .m-op-user-badge .m-wh-edit-ic {
      font-size: 0.72rem;
      opacity: 0.6;
      margin-left: 0.1rem;
    }
  `;
  document.head.appendChild(style);
}

// ============================================================================
// 3. HELPERS DE RENDER DE BADGE REUTILIZABLES (TORRE + COMERCIOS)
// ============================================================================

export function renderAdminUserBadgeHtml(userOrId, options = {}) {
  const user = typeof userOrId === 'string' ? getAdminUserMeta(userOrId) : userOrId;
  const compact = !!options.compact;
  const showMeStar = options.showMeStar !== false;
  const meId = getCurrentAdminUserId();

  if (!user) {
    if (options.hideUnassigned) return '';
    return `<span class="wms-user-pill wms-user-pill--unassigned" title="Sin usuario asignado en Torre de Control">Sin asignar</span>`;
  }

  const isMe = Boolean(meId && user.id === meId);
  const label = compact ? user.shortName : user.fullName;
  const titleText = `${user.fullName}${user.email ? ' (' + user.email + ')' : ''}${isMe ? ' · Tú' : ''}`;
  const star = (showMeStar && isMe) ? '<i class="ri-star-fill" style="font-size: 0.58rem; margin-right: 1px;"></i>' : '';

  return `
    <span class="wms-user-pill" title="${escapeHtml(titleText)}" style="background: ${rgba(user.color, 0.13)}; color: ${user.color}; border-color: ${rgba(user.color, 0.34)};">
      <span class="wms-user-pill-avatar" style="background: ${user.color};">${escapeHtml(user.initials)}</span>
      <span class="wms-user-pill-name">${star}${escapeHtml(label)}</span>
    </span>
  `;
}

// ============================================================================
// 4. SELECTOR ENRIQUECIDO DE TORRE DE CONTROL
// ============================================================================

function getOrderCountsByMerchant() {
  const counts = new Map();
  const ecCounts = new Map();
  const mkCounts = new Map();
  const displayNames = new Map();
  (window.loadedOrders || []).forEach(o => {
    if (!o?.comercio) return;
    const clean = String(o.comercio).trim();
    if (!clean) return;
    const k = normKey(clean);
    counts.set(k, (counts.get(k) || 0) + 1);
    if (isMarketplaceOrder(o)) {
      mkCounts.set(k, (mkCounts.get(k) || 0) + 1);
    } else {
      ecCounts.set(k, (ecCounts.get(k) || 0) + 1);
    }
    if (!displayNames.has(k)) displayNames.set(k, clean);
  });
  return { counts, ecCounts, mkCounts, displayNames };
}

function renderReviewCheckboxesHtml(comercioName, ecCount, mkCount, review, options = {}) {
  const rev = review || getMerchantDailyReview(comercioName);
  const isTrigger = !!options.compactTrigger;
  const extraCls = isTrigger ? ' wms-mp-rev-chk--trigger' : '';

  const buildBtn = (channel, shortLbl, fullLbl, checked, count, checkedBy, checkedAt) => {
    const isDimmed = !checked && count === 0;
    const timeStr = checkedAt ? formatChileTime(checkedAt) : '';
    const title = checked
      ? `${fullLbl} (${count} ped.) · Revisado ✓${checkedBy ? ' por ' + checkedBy : ''}${timeStr ? ' a las ' + timeStr : ''} · Clic para desmarcar`
      : (count > 0
          ? `${fullLbl} (${count} ped. en período) · Pendiente · Clic para marcar revisado`
          : `${fullLbl} (0 ped. en período) · Clic para marcar revisado igualmente`);

    return `
      <span
        role="checkbox"
        aria-checked="${checked ? 'true' : 'false'}"
        tabindex="0"
        class="wms-mp-rev-chk${extraCls}${checked ? ' is-checked' : ''}${isDimmed ? ' is-dimmed' : ''}"
        data-review-comercio="${escapeHtml(comercioName)}"
        data-review-channel="${channel}"
        title="${escapeHtml(title)}"
      >
        <span class="wms-mp-rev-chk-box">${checked ? '<i class="ri-check-line"></i>' : ''}</span>
        <span>${shortLbl}</span>
      </span>
    `;
  };

  return `
    <span class="wms-mp-rev-group">
      ${buildBtn('ecommerce', 'EC', 'Ecommerce', rev.ecommerce_ok, ecCount, rev.ecommerce_checked_by_name, rev.ecommerce_checked_at)}
      ${buildBtn('marketplace', 'MK', 'Marketplace', rev.marketplace_ok, mkCount, rev.marketplace_checked_by_name, rev.marketplace_checked_at)}
    </span>
  `;
}

function getMerchantEntriesForPicker() {
  const { counts, ecCounts, mkCounts, displayNames } = getOrderCountsByMerchant();
  const select = document.getElementById('filter-merchant');
  const currentMerchant = select?.value || '';

  // Asegurar que el comercio actualmente seleccionado siempre aparezca
  if (currentMerchant) {
    const k = normKey(currentMerchant);
    if (!displayNames.has(k)) {
      displayNames.set(k, currentMerchant);
      counts.set(k, 0);
      ecCounts.set(k, 0);
      mkCounts.set(k, 0);
    }
  }

  // Si aún no hay pedidos cargados, caer a allKnownComerciosSet / catálogo activo
  if (displayNames.size === 0) {
    (window.allKnownComerciosSet || []).forEach(c => {
      const clean = String(c || '').trim();
      if (!clean) return;
      const k = normKey(clean);
      if (!displayNames.has(k)) {
        displayNames.set(k, clean);
        counts.set(k, 0);
        ecCounts.set(k, 0);
        mkCounts.set(k, 0);
      }
    });
    state.catalogMerchants.filter(m => m.activo !== false).forEach(m => {
      const k = normKey(m.nombre);
      if (!displayNames.has(k)) {
        displayNames.set(k, m.nombre);
        counts.set(k, 0);
        ecCounts.set(k, 0);
        mkCounts.set(k, 0);
      }
    });
  }

  const entries = [];
  displayNames.forEach((name, k) => {
    const user = getMerchantAssignedUser(name);
    const ecCount = ecCounts.get(k) || 0;
    const mkCount = mkCounts.get(k) || 0;
    const review = getMerchantDailyReview(name);
    const entry = {
      key: k,
      name,
      ordersCount: counts.get(k) || 0,
      ecCount,
      mkCount,
      review,
      user,
      userId: user?.id || null
    };
    entry.isFullyReviewed = isMerchantFullyReviewed(entry);
    entries.push(entry);
  });

  return entries;
}

export function initWmsMerchantPicker() {
  ensureStyles();
  const select = document.getElementById('filter-merchant');
  if (!select) return;

  // Ocultar select nativo manteniendo funcionalidad intacta
  select.style.display = 'none';

  // Actualizar label para incluir botón rápido "Asignar"
  const formGroup = select.closest('.form-group');
  if (formGroup) {
    const label = formGroup.querySelector('label.form-label');
    if (label && !formGroup.querySelector('.wms-mp-label-row')) {
      const row = document.createElement('div');
      row.className = 'wms-mp-label-row';
      label.style.marginBottom = '0';
      label.parentNode.insertBefore(row, label);
      row.appendChild(label);

      const manageBtn = document.createElement('button');
      manageBtn.type = 'button';
      manageBtn.className = 'wms-mp-manage-link';
      manageBtn.title = 'Gestionar asignaciones de comercios por usuario';
      manageBtn.innerHTML = '<i class="ri-user-settings-line"></i><span>Asignar</span>';
      manageBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeMerchantPopover();
        openWmsMerchantAssignmentsModal();
      });
      row.appendChild(manageBtn);
    }
  }

  // Crear o reutilizar trigger (div role=button para permitir checkboxes EC/MK interactivos sin anidar <button>)
  let trigger = document.getElementById('wms-merchant-picker-trigger');
  if (!trigger) {
    trigger = document.createElement('div');
    trigger.id = 'wms-merchant-picker-trigger';
    trigger.className = 'wms-mp-trigger';
    trigger.setAttribute('role', 'button');
    trigger.setAttribute('tabindex', '0');
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    select.parentNode.insertBefore(trigger, select.nextSibling);

    trigger.addEventListener('click', (e) => {
      if (e.target.closest('.wms-mp-clear-btn') || e.target.closest('.wms-mp-rev-chk')) return;
      e.preventDefault();
      e.stopPropagation();
      if (state.popoverOpen) {
        closeMerchantPopover();
      } else {
        openMerchantPopover();
      }
    });
    trigger.addEventListener('keydown', (e) => {
      if (e.target.closest('.wms-mp-rev-chk') || e.target.closest('.wms-mp-clear-btn')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (state.popoverOpen) closeMerchantPopover();
        else openMerchantPopover();
      }
    });
  }

  // Vincular cierre global 1 sola vez
  if (!window._wmsMpGlobalListenersBound) {
    window._wmsMpGlobalListenersBound = true;
    document.addEventListener('click', (e) => {
      if (!state.popoverOpen) return;
      if (e.target.closest('#wms-merchant-picker-popover') || e.target.closest('#wms-merchant-picker-trigger')) {
        return;
      }
      closeMerchantPopover();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.popoverOpen) {
        closeMerchantPopover();
      }
    });
    window.addEventListener('resize', () => {
      if (state.popoverOpen) positionMerchantPopover();
    });
    window.addEventListener('scroll', () => {
      if (state.popoverOpen) positionMerchantPopover();
    }, true);
  }

  syncWmsMerchantPickerUI();

  // Cargar datos en segundo plano si aún no se han cargado
  if (!state.loaded) {
    loadWmsMerchantAssignments(false);
  } else if (!state.reviewsLoaded) {
    loadWmsDailyReviews(false);
  }
}

function bindReviewCheckboxesInContainer(container) {
  if (!container) return;
  container.querySelectorAll('.wms-mp-rev-chk').forEach(chk => {
    const handleToggle = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const com = chk.getAttribute('data-review-comercio');
      const ch = chk.getAttribute('data-review-channel');
      if (com && ch) {
        toggleMerchantDailyReview(com, ch);
      }
    };
    chk.addEventListener('click', handleToggle);
    chk.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') handleToggle(e);
    });
  });
}

export function syncWmsMerchantPickerUI() {
  const trigger = document.getElementById('wms-merchant-picker-trigger');
  const select = document.getElementById('filter-merchant');
  if (!trigger || !select) return;

  const selectedMerchant = select.value || '';
  const activeUserFilter = selectedMerchant ? '' : (window.wmsAssignedUserFilter || '');
  const meId = getCurrentAdminUserId();

  if (selectedMerchant) {
    const user = getMerchantAssignedUser(selectedMerchant);
    const { ecCounts, mkCounts } = getOrderCountsByMerchant();
    const k = normKey(selectedMerchant);
    const ecCount = ecCounts.get(k) || 0;
    const mkCount = mkCounts.get(k) || 0;
    const rev = getMerchantDailyReview(selectedMerchant);
    const dotColor = user ? user.color : '#94a3b8';
    const avatarHtml = user
      ? `<span class="wms-user-pill-avatar" title="Asignado a ${escapeHtml(user.fullName)}" style="background: ${user.color}; width: 16px; height: 16px; font-size: 0.56rem;">${escapeHtml(user.initials)}</span>`
      : '';
    const revChecksHtml = renderReviewCheckboxesHtml(selectedMerchant, ecCount, mkCount, rev, { compactTrigger: true });

    trigger.style.borderColor = user ? rgba(user.color, 0.55) : 'var(--color-primary, #5e17eb)';
    trigger.style.background = user ? rgba(user.color, 0.05) : 'rgba(94, 23, 235, 0.04)';
    trigger.title = user
      ? `Comercio: ${selectedMerchant} · Asignado a ${user.fullName} · Marca EC/MK al terminar de revisar`
      : `Comercio: ${selectedMerchant} · Sin usuario asignado · Marca EC/MK al terminar de revisar`;

    trigger.innerHTML = `
      <span class="wms-mp-trigger-main">
        <span class="wms-mp-item-dot" style="background: ${dotColor};"></span>
        <span class="wms-mp-trigger-text is-active">${escapeHtml(selectedMerchant)}</span>
        ${avatarHtml}
      </span>
      <span class="wms-mp-trigger-actions">
        ${revChecksHtml}
        <span class="wms-mp-clear-btn" role="button" tabindex="0" title="Quitar filtro de comercio">&times;</span>
        <i class="ri-arrow-down-s-line wms-mp-chevron"></i>
      </span>
    `;
  } else if (activeUserFilter) {
    const entries = getMerchantEntriesForPicker();
    if (activeUserFilter === '__UNASSIGNED__') {
      const cnt = entries.filter(e => !e.userId).length;
      trigger.style.borderColor = '#64748b';
      trigger.style.background = 'rgba(100, 116, 139, 0.08)';
      trigger.title = `Filtrando pedidos de comercios sin usuario asignado (${cnt} en este período)`;
      trigger.innerHTML = `
        <span class="wms-mp-trigger-main">
          <span class="wms-mp-item-dot" style="background: #94a3b8;"></span>
          <span class="wms-mp-trigger-text is-active">Sin asignar (${cnt})</span>
        </span>
        <span class="wms-mp-trigger-actions">
          <span class="wms-mp-clear-btn" role="button" tabindex="0" title="Mostrar todos los comercios">&times;</span>
          <i class="ri-arrow-down-s-line wms-mp-chevron"></i>
        </span>
      `;
    } else {
      const user = getAdminUserMeta(activeUserFilter);
      const isMe = Boolean(meId && activeUserFilter === meId);
      const userEntries = entries.filter(e => e.userId === activeUserFilter);
      const cnt = userEntries.length;
      const revCnt = userEntries.filter(e => e.isFullyReviewed).length;
      const color = user?.color || '#5e17eb';
      const label = isMe
        ? `Mis comercios (${cnt})`
        : `${user?.shortName || 'Usuario'} (${cnt})`;

      trigger.style.borderColor = rgba(color, 0.65);
      trigger.style.background = rgba(color, 0.08);
      trigger.title = `Mostrando pedidos de la cartera de ${user?.fullName || 'Usuario'} (${cnt} comercios · ${revCnt} revisados hoy)`;
      trigger.innerHTML = `
        <span class="wms-mp-trigger-main">
          <span class="wms-user-pill-avatar" style="background: ${color}; width: 17px; height: 17px; font-size: 0.58rem;">${escapeHtml(user?.initials || 'US')}</span>
          <span class="wms-mp-trigger-text is-active" style="color: ${color};">${isMe ? '★ ' : ''}${escapeHtml(label)}</span>
          ${revCnt > 0 ? `<span class="wms-mp-rev-progress-pill" title="${revCnt} de ${cnt} comercios revisados hoy">${revCnt}/${cnt} ✓</span>` : ''}
        </span>
        <span class="wms-mp-trigger-actions">
          <span class="wms-mp-clear-btn" role="button" tabindex="0" title="Mostrar todos los comercios">&times;</span>
          <i class="ri-arrow-down-s-line wms-mp-chevron"></i>
        </span>
      `;
    }
  } else {
    trigger.style.borderColor = '';
    trigger.style.background = '';
    trigger.title = 'Filtrar por comercio o cartera de usuario asignado';
    trigger.innerHTML = `
      <span class="wms-mp-trigger-main">
        <span class="wms-mp-trigger-text">Todos los comercios</span>
      </span>
      <span class="wms-mp-trigger-actions">
        <i class="ri-arrow-down-s-line wms-mp-chevron"></i>
      </span>
    `;
  }

  bindReviewCheckboxesInContainer(trigger);

  const clearBtn = trigger.querySelector('.wms-mp-clear-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      applyPickerSelection({ merchant: '', userFilter: '' });
    });
  }

  if (state.popoverOpen) {
    renderMerchantPopoverContent();
  }
}

function applyPickerSelection({ merchant = '', userFilter = '' }) {
  const select = document.getElementById('filter-merchant');
  window.wmsAssignedUserFilter = merchant ? '' : (userFilter || '');

  if (select) {
    if (merchant) {
      // Asegurar que exista la opción en el select nativo
      let found = false;
      for (let i = 0; i < select.options.length; i++) {
        if (select.options[i].value === merchant) {
          found = true;
          break;
        }
      }
      if (!found) {
        const opt = document.createElement('option');
        opt.value = merchant;
        opt.textContent = merchant;
        select.appendChild(opt);
      }
    }
    select.value = merchant || '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (typeof window.applyWmsFiltersAndRender === 'function') {
    window.wmsCurrentPage = 1;
    window.applyWmsFiltersAndRender();
  }

  syncWmsMerchantPickerUI();
  closeMerchantPopover();
}

function openMerchantPopover() {
  ensureStyles();
  const trigger = document.getElementById('wms-merchant-picker-trigger');
  if (!trigger) return;

  state.popoverOpen = true;
  state.popoverSearch = '';
  state.highlightedIndex = -1;
  trigger.classList.add('is-open');
  trigger.setAttribute('aria-expanded', 'true');

  let pop = document.getElementById('wms-merchant-picker-popover');
  if (!pop) {
    pop = document.createElement('div');
    pop.id = 'wms-merchant-picker-popover';
    pop.className = 'wms-mp-popover';
    pop.setAttribute('role', 'listbox');
    document.body.appendChild(pop);
  }
  pop.style.display = 'flex';

  renderMerchantPopoverContent();
  positionMerchantPopover();

  // Cargar asignaciones si faltan y sincronizar silenciosamente los checks diarios compartidos de hoy
  if (!state.loaded) {
    loadWmsMerchantAssignments(false).then(() => {
      if (state.popoverOpen) renderMerchantPopoverContent();
    });
  } else {
    loadWmsDailyReviews(true).then(() => {
      if (state.popoverOpen) renderMerchantPopoverContent();
    });
  }

  setTimeout(() => {
    const inp = pop.querySelector('.wms-mp-search-input');
    if (inp) inp.focus();
  }, 10);
}

function closeMerchantPopover() {
  state.popoverOpen = false;
  const trigger = document.getElementById('wms-merchant-picker-trigger');
  if (trigger) {
    trigger.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
  }
  const pop = document.getElementById('wms-merchant-picker-popover');
  if (pop) pop.remove();
}

function positionMerchantPopover() {
  const trigger = document.getElementById('wms-merchant-picker-trigger');
  const pop = document.getElementById('wms-merchant-picker-popover');
  if (!trigger || !pop) return;

  const rect = trigger.getBoundingClientRect();
  const popW = Math.min(468, window.innerWidth - 20);
  pop.style.width = `${popW}px`;

  let left = rect.left;
  if (left + popW > window.innerWidth - 10) {
    left = Math.max(10, window.innerWidth - popW - 10);
  }

  const spaceBelow = window.innerHeight - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  let top = rect.bottom + 4;
  if (spaceBelow < 280 && spaceAbove > spaceBelow) {
    const estH = Math.min(pop.offsetHeight || 440, spaceAbove);
    top = Math.max(10, rect.top - estH - 4);
  }

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function renderMerchantPopoverContent() {
  const pop = document.getElementById('wms-merchant-picker-popover');
  if (!pop) return;

  const prevScrollTop = pop.querySelector('.wms-mp-list')?.scrollTop || 0;
  const select = document.getElementById('filter-merchant');
  const selectedMerchant = select?.value || '';
  const activeUserFilter = selectedMerchant ? '' : (window.wmsAssignedUserFilter || '');
  const meId = getCurrentAdminUserId();
  const entries = getMerchantEntriesForPicker();
  const query = (state.popoverSearch || '').trim().toLowerCase();
  const todayStr = getChileTodayDateStr();
  const shortToday = formatShortChileDate(todayStr);

  // Contar comercios y avance de revisión en el período
  const countByUid = new Map();
  let unassignedCnt = 0;
  let totalReviewedCount = 0;
  let anyCheckMarkedToday = false;
  entries.forEach(e => {
    if (e.userId) {
      countByUid.set(e.userId, (countByUid.get(e.userId) || 0) + 1);
    } else {
      unassignedCnt++;
    }
    if (e.isFullyReviewed) totalReviewedCount++;
    if (e.review?.ecommerce_ok || e.review?.marketplace_ok) anyCheckMarkedToday = true;
  });
  const pendingTotalCount = Math.max(0, entries.length - totalReviewedCount);

  // Chips de filtro rápido por usuario (Todos + Mis comercios + otros usuarios con comercios + Sin asignar)
  const meUser = meId ? getAdminUserMeta(meId) : null;
  const myCnt = meId ? (countByUid.get(meId) || 0) : 0;

  let chipsHtml = `
    <button type="button" class="wms-mp-user-chip ${!selectedMerchant && !activeUserFilter ? 'is-selected' : ''}" data-chip-user="" style="${!selectedMerchant && !activeUserFilter ? 'background: var(--color-primary, #5e17eb);' : ''}">
      <span>Todos</span>
      <span class="wms-mp-chip-cnt">(${entries.length})</span>
    </button>
  `;

  if (meUser) {
    const isSel = activeUserFilter === meUser.id;
    chipsHtml += `
      <button type="button" class="wms-mp-user-chip ${isSel ? 'is-selected' : ''}" data-chip-user="${meUser.id}" title="Filtrar Torre de Control por todos tus comercios asignados" style="${isSel ? `background: ${meUser.color};` : `border-color: ${rgba(meUser.color, 0.42)}; background: ${rgba(meUser.color, 0.07)}; color: ${meUser.color};`}">
        <i class="ri-star-fill" style="font-size: 0.66rem;"></i>
        <span>Mis comercios</span>
        <span class="wms-mp-chip-cnt">(${myCnt})</span>
      </button>
    `;
  }

  state.adminUsers.forEach(u => {
    if (meUser && u.id === meUser.id) return;
    const cnt = countByUid.get(u.id) || 0;
    if (cnt === 0) return;
    const isSel = activeUserFilter === u.id;
    chipsHtml += `
      <button type="button" class="wms-mp-user-chip ${isSel ? 'is-selected' : ''}" data-chip-user="${u.id}" title="Filtrar Torre de Control por la cartera de ${escapeHtml(u.fullName)}" style="${isSel ? `background: ${u.color};` : ''}">
        <span class="wms-mp-chip-dot" style="background: ${isSel ? '#ffffff' : u.color};"></span>
        <span>${escapeHtml(u.shortName)}</span>
        <span class="wms-mp-chip-cnt">(${cnt})</span>
      </button>
    `;
  });

  if (unassignedCnt > 0 && countByUid.size > 0) {
    const isSel = activeUserFilter === '__UNASSIGNED__';
    chipsHtml += `
      <button type="button" class="wms-mp-user-chip ${isSel ? 'is-selected' : ''}" data-chip-user="__UNASSIGNED__" title="Filtrar comercios sin usuario asignado" style="${isSel ? 'background: #64748b;' : ''}">
        <span class="wms-mp-chip-dot" style="background: ${isSel ? '#ffffff' : '#94a3b8'};"></span>
        <span>Sin asignar</span>
        <span class="wms-mp-chip-cnt">(${unassignedCnt})</span>
      </button>
    `;
  }

  // Filtrar lista por búsqueda y filtro "Solo pendientes"
  let filteredEntries = query
    ? entries.filter(e => {
        if (e.name.toLowerCase().includes(query)) return true;
        if (e.user) {
          if (e.user.fullName.toLowerCase().includes(query)) return true;
          if (e.user.shortName.toLowerCase().includes(query)) return true;
          if (e.user.email.toLowerCase().includes(query)) return true;
        } else if ('sin asignar'.includes(query)) {
          return true;
        }
        return false;
      })
    : entries.slice();

  if (state.onlyPendingFilter) {
    filteredEntries = filteredEntries.filter(e => !e.isFullyReviewed);
  }

  // Construir filas según modo de ordenamiento
  let listHtml = '';

  // Opción superior "Todos los comercios" si no hay búsqueda activa ni modo solo pendientes
  if (!query && !state.onlyPendingFilter) {
    const isAllSel = !selectedMerchant && !activeUserFilter;
    listHtml += `
      <div role="option" tabindex="0" class="wms-mp-item ${isAllSel ? 'is-selected' : ''}" data-pick-merchant="">
        <span class="wms-mp-item-left">
          <i class="ri-apps-2-line" style="font-size: 0.88rem; color: var(--color-primary, #5e17eb);"></i>
          <span class="wms-mp-item-name">Todos los comercios</span>
          <span class="wms-mp-item-orders">${entries.length}</span>
        </span>
        <span class="wms-mp-item-right">
          <span style="font-size: 0.62rem; font-weight: 700; color: var(--color-text-muted); letter-spacing: 0.02em;" title="EC = Ecommerce revisado · MK = Marketplace revisado">EC · MK</span>
          ${isAllSel ? '<i class="ri-check-line" style="color: var(--color-primary, #5e17eb); font-weight: 700;"></i>' : ''}
        </span>
      </div>
    `;
  }

  const renderMerchantItem = (e) => {
    const isSel = selectedMerchant && normKey(selectedMerchant) === e.key;
    const dotColor = e.user ? e.user.color : '#cbd5e1';
    const revHtml = renderReviewCheckboxesHtml(e.name, e.ecCount, e.mkCount, e.review, { compactTrigger: false });
    const countTip = `${e.ordersCount} pedido(s) en el período (EC: ${e.ecCount} · MK: ${e.mkCount})`;
    return `
      <div role="option" tabindex="0" class="wms-mp-item${isSel ? ' is-selected' : ''}${e.isFullyReviewed ? ' is-reviewed' : ''}" data-pick-merchant="${escapeHtml(e.name)}">
        <span class="wms-mp-item-left">
          <span class="wms-mp-item-dot" style="background: ${e.isFullyReviewed ? '#10b981' : dotColor};"></span>
          <span class="wms-mp-item-name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span>
          ${e.ordersCount > 0 ? `<span class="wms-mp-item-orders" title="${escapeHtml(countTip)}">${e.ordersCount}</span>` : ''}
        </span>
        <span class="wms-mp-item-right">
          ${revHtml}
          ${e.user ? renderAdminUserBadgeHtml(e.user, { compact: true }) : ''}
          ${isSel ? '<i class="ri-check-line" style="color: var(--color-primary, #5e17eb); font-weight: 700;"></i>' : ''}
        </span>
      </div>
    `;
  };

  if (filteredEntries.length === 0) {
    const emptyMsg = state.onlyPendingFilter && !query
      ? '¡Excelente! Todos los comercios ya están marcados como revisados hoy.'
      : `No se encontraron comercios ni usuarios para "${escapeHtml(state.popoverSearch)}".`;
    const emptyIcon = state.onlyPendingFilter && !query ? 'ri-checkbox-circle-line' : 'ri-search-eye-line';
    listHtml += `
      <div style="padding: 1.5rem 1rem; text-align: center; color: var(--color-text-muted); font-size: 0.78rem;">
        <i class="${emptyIcon}" style="font-size: 1.35rem; display: block; margin-bottom: 0.25rem; opacity: 0.65; ${state.onlyPendingFilter && !query ? 'color: #10b981;' : ''}"></i>
        ${emptyMsg}
      </div>
    `;
  } else if (state.sortMode === 'az') {
    filteredEntries.sort((a, b) => a.name.localeCompare(b.name, 'es'));
    listHtml += filteredEntries.map(renderMerchantItem).join('');
  } else {
    // Agrupar por usuario ('mine_first' o 'by_user')
    const groupsMap = new Map();
    filteredEntries.forEach(e => {
      const gKey = e.userId || '__UNASSIGNED__';
      if (!groupsMap.has(gKey)) {
        groupsMap.set(gKey, {
          key: gKey,
          user: e.user,
          isMe: Boolean(meId && e.userId === meId),
          isUnassigned: !e.userId,
          items: []
        });
      }
      groupsMap.get(gKey).items.push(e);
    });

    const groups = Array.from(groupsMap.values());
    groups.forEach(g => g.items.sort((a, b) => a.name.localeCompare(b.name, 'es')));

    groups.sort((a, b) => {
      if (state.sortMode === 'mine_first') {
        if (a.isMe && !b.isMe) return -1;
        if (!a.isMe && b.isMe) return 1;
      }
      if (a.isUnassigned && !b.isUnassigned) return 1;
      if (!a.isUnassigned && b.isUnassigned) return -1;
      return (a.user?.fullName || '').localeCompare(b.user?.fullName || '', 'es');
    });

    groups.forEach(g => {
      const hdrColor = g.isUnassigned ? 'var(--color-text-muted, #64748b)' : g.user.color;
      const hdrBg = g.isUnassigned ? '' : `background: ${rgba(g.user.color, 0.08)};`;
      const hdrTitle = g.isUnassigned
        ? 'Sin usuario asignado'
        : (g.isMe ? `★ Mis comercios · ${g.user.fullName}` : g.user.fullName);
      const allGroupEntries = entries.filter(x => (x.userId || '__UNASSIGNED__') === g.key);
      const groupRevCount = allGroupEntries.filter(x => x.isFullyReviewed).length;

      listHtml += `
        <div class="wms-mp-group-hdr" style="color: ${hdrColor}; ${hdrBg}">
          <span style="display: inline-flex; align-items: center; gap: 0.35rem; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
            ${g.user ? `<span class="wms-user-pill-avatar" style="background: ${g.user.color}; width: 15px; height: 15px; font-size: 0.54rem;">${escapeHtml(g.user.initials)}</span>` : '<i class="ri-user-unfollow-line"></i>'}
            <span style="overflow: hidden; text-overflow: ellipsis;">${escapeHtml(hdrTitle)} (${g.items.length})</span>
            ${groupRevCount > 0 ? `<span class="wms-mp-group-progress" title="${groupRevCount} de ${allGroupEntries.length} comercios revisados hoy">${groupRevCount}/${allGroupEntries.length} ✓</span>` : ''}
          </span>
          <button type="button" class="wms-mp-group-filter-btn" data-group-filter="${escapeHtml(g.key)}" title="Ver todos los pedidos de este grupo">
            Filtrar grupo
          </button>
        </div>
        ${g.items.map(renderMerchantItem).join('')}
      `;
    });
  }

  const assignedInPeriod = entries.filter(e => e.userId).length;
  const existingInput = pop.querySelector('.wms-mp-search-input');
  const hadFocus = existingInput && document.activeElement === existingInput;
  const cursorPos = existingInput ? existingInput.selectionStart : null;

  pop.innerHTML = `
    <div class="wms-mp-pop-top">
      <div class="wms-mp-search-wrap">
        <i class="ri-search-line"></i>
        <input type="text" class="wms-mp-search-input" placeholder="Buscar comercio o usuario asignado..." value="${escapeHtml(state.popoverSearch)}" autocomplete="off">
        ${state.popoverSearch ? '<button type="button" class="wms-mp-search-clear" title="Limpiar búsqueda">&times;</button>' : ''}
      </div>
      <div class="wms-mp-chips-row">
        ${chipsHtml}
      </div>
      <div class="wms-mp-sort-bar">
        <span style="font-weight: 600;">Ordenar listado:</span>
        <div class="wms-mp-sort-seg">
          <button type="button" class="wms-mp-sort-btn ${state.sortMode === 'mine_first' ? 'is-active' : ''}" data-sort-mode="mine_first" title="Mostrar primero los comercios asignados a tu usuario">
            <i class="ri-star-line"></i> Mis comercios
          </button>
          <button type="button" class="wms-mp-sort-btn ${state.sortMode === 'by_user' ? 'is-active' : ''}" data-sort-mode="by_user" title="Agrupar por usuario asignado">
            <i class="ri-group-line"></i> Por usuario
          </button>
          <button type="button" class="wms-mp-sort-btn ${state.sortMode === 'az' ? 'is-active' : ''}" data-sort-mode="az" title="Orden alfabético A–Z con distintivo por usuario">
            <i class="ri-sort-alphabet-asc"></i> A–Z
          </button>
        </div>
      </div>
      <div class="wms-mp-rev-bar">
        <span class="wms-mp-rev-progress" title="Check diario compartido (EC = Ecommerce · MK = Marketplace). Se reinicia automáticamente cada día.">
          <i class="ri-checkbox-multiple-line" style="color: #10b981; font-size: 0.85rem;"></i>
          <span>Revisión hoy (${escapeHtml(shortToday)}):</span>
          <span class="wms-mp-rev-progress-pill">${totalReviewedCount}/${entries.length}</span>
        </span>
        <span class="wms-mp-rev-actions">
          <button type="button" class="wms-mp-pending-btn ${state.onlyPendingFilter ? 'is-active' : ''}" id="btn-mp-toggle-pending" title="Mostrar solo comercios que aún faltan por revisar hoy">
            <i class="ri-filter-3-line"></i>
            <span>Pendientes (${pendingTotalCount})</span>
          </button>
          ${anyCheckMarkedToday ? `
            <button type="button" class="wms-mp-reset-rev-btn" id="btn-mp-reset-today-reviews" title="Reiniciar los checks de revisión marcados hoy">
              <i class="ri-refresh-line"></i>
              <span>Limpiar</span>
            </button>
          ` : ''}
        </span>
      </div>
    </div>
    <div class="wms-mp-list">
      ${listHtml}
    </div>
    <div class="wms-mp-pop-footer">
      <span>${entries.length} comercios · ${assignedInPeriod} asignados</span>
      <button type="button" class="wms-mp-footer-manage-btn" id="btn-mp-open-assignments">
        <i class="ri-user-settings-line"></i> Gestionar asignaciones
      </button>
    </div>
  `;

  // Restaurar posición de scroll al marcar checks EC/MK
  const listEl = pop.querySelector('.wms-mp-list');
  if (listEl && prevScrollTop > 0) {
    listEl.scrollTop = prevScrollTop;
  }

  // Listeners dentro del popover
  const searchEl = pop.querySelector('.wms-mp-search-input');
  if (searchEl) {
    if (hadFocus) {
      searchEl.focus();
      if (cursorPos !== null) searchEl.setSelectionRange(cursorPos, cursorPos);
    }
    searchEl.addEventListener('input', (e) => {
      state.popoverSearch = e.target.value;
      renderMerchantPopoverContent();
    });
    searchEl.addEventListener('keydown', (e) => {
      const items = Array.from(pop.querySelectorAll('.wms-mp-item'));
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        state.highlightedIndex = Math.min(items.length - 1, state.highlightedIndex + 1);
        items.forEach((el, i) => el.classList.toggle('is-highlighted', i === state.highlightedIndex));
        items[state.highlightedIndex]?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        state.highlightedIndex = Math.max(0, state.highlightedIndex - 1);
        items.forEach((el, i) => el.classList.toggle('is-highlighted', i === state.highlightedIndex));
        items[state.highlightedIndex]?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const target = items[state.highlightedIndex] || items[0];
        if (target) target.click();
      }
    });
  }

  const clearSearch = pop.querySelector('.wms-mp-search-clear');
  if (clearSearch) {
    clearSearch.addEventListener('click', (e) => {
      e.stopPropagation();
      state.popoverSearch = '';
      renderMerchantPopoverContent();
      pop.querySelector('.wms-mp-search-input')?.focus();
    });
  }

  pop.querySelectorAll('.wms-mp-user-chip').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const uid = btn.getAttribute('data-chip-user') || '';
      applyPickerSelection({ merchant: '', userFilter: uid });
    });
  });

  pop.querySelectorAll('.wms-mp-sort-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = btn.getAttribute('data-sort-mode');
      if (mode) {
        saveSortMode(mode);
        renderMerchantPopoverContent();
      }
    });
  });

  pop.querySelector('#btn-mp-toggle-pending')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.onlyPendingFilter = !state.onlyPendingFilter;
    renderMerchantPopoverContent();
  });

  pop.querySelector('#btn-mp-reset-today-reviews')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    const myCount = meId ? entries.filter(x => x.userId === meId && (x.review?.ecommerce_ok || x.review?.marketplace_ok)).length : 0;
    if (window.Swal) {
      const res = await Swal.fire({
        title: `¿Limpiar checks de hoy (${shortToday})?`,
        text: 'Podrás volver a marcar EC (Ecommerce) y MK (Marketplace) conforme revises cada comercio.',
        icon: 'question',
        showCancelButton: true,
        showDenyButton: myCount > 0,
        confirmButtonText: myCount > 0 ? `Solo mis comercios (${myCount})` : 'Limpiar todos',
        denyButtonText: 'Limpiar todos',
        cancelButtonText: 'Cancelar',
        confirmButtonColor: '#5e17eb',
        denyButtonColor: '#ef4444'
      });
      if (res.isConfirmed) {
        await resetWmsDailyReviews(myCount > 0 ? 'mine' : 'all');
      } else if (res.isDenied) {
        await resetWmsDailyReviews('all');
      }
    } else if (confirm(`¿Limpiar todos los checks de revisión de hoy (${shortToday})?`)) {
      await resetWmsDailyReviews('all');
    }
  });

  pop.querySelectorAll('.wms-mp-group-filter-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const gKey = btn.getAttribute('data-group-filter') || '';
      applyPickerSelection({ merchant: '', userFilter: gKey });
    });
  });

  bindReviewCheckboxesInContainer(pop);

  pop.querySelectorAll('.wms-mp-item').forEach(row => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.wms-mp-rev-chk')) return;
      e.stopPropagation();
      const val = row.getAttribute('data-pick-merchant') || '';
      applyPickerSelection({ merchant: val, userFilter: '' });
    });
    row.addEventListener('keydown', (e) => {
      if (e.target.closest('.wms-mp-rev-chk')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const val = row.getAttribute('data-pick-merchant') || '';
        applyPickerSelection({ merchant: val, userFilter: '' });
      }
    });
  });

  const manageBtn = pop.querySelector('#btn-mp-open-assignments');
  if (manageBtn) {
    manageBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeMerchantPopover();
      openWmsMerchantAssignmentsModal();
    });
  }
}

// Formatear opciones del <select id="wms-df-merchant"> en Filtros a Demanda
export function buildMerchantSelectOptionsHtml(merchantsList) {
  const unique = [...new Set((merchantsList || []).map(m => String(m || '').trim()).filter(Boolean))];
  if (!state.loaded || state.adminUsers.length === 0) {
    return '<option value="">Todos los comercios</option>' +
      unique.sort((a, b) => a.localeCompare(b, 'es')).map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`).join('');
  }

  const meId = getCurrentAdminUserId();
  const groups = new Map();
  unique.forEach(name => {
    const user = getMerchantAssignedUser(name);
    const key = user?.id || '__UNASSIGNED__';
    if (!groups.has(key)) {
      groups.set(key, { key, user, isMe: Boolean(meId && user?.id === meId), items: [] });
    }
    groups.get(key).items.push(name);
  });

  const sortedGroups = Array.from(groups.values()).sort((a, b) => {
    if (a.isMe && !b.isMe) return -1;
    if (!a.isMe && b.isMe) return 1;
    if (!a.user && b.user) return 1;
    if (a.user && !b.user) return -1;
    return (a.user?.fullName || '').localeCompare(b.user?.fullName || '', 'es');
  });

  let html = '<option value="">Todos los comercios</option>';
  sortedGroups.forEach(g => {
    g.items.sort((a, b) => a.localeCompare(b, 'es'));
    const label = g.user
      ? `${g.isMe ? '★ ' : ''}${g.user.fullName} (${g.items.length})`
      : `Sin usuario asignado (${g.items.length})`;
    html += `<optgroup label="${escapeHtml(label)}">`;
    g.items.forEach(m => {
      const prefix = g.user ? `[${g.user.initials}] ` : '';
      html += `<option value="${escapeHtml(m)}">${escapeHtml(prefix + m)}</option>`;
    });
    html += '</optgroup>';
  });
  return html;
}

// ============================================================================
// 5. MODAL COMPLETO DE GESTIÓN DE ASIGNACIONES (TORRE + COMERCIOS)
// ============================================================================

export async function openWmsMerchantAssignmentsModal(options = {}) {
  ensureStyles();
  const modalId = 'modal-wms-merchant-assignments';
  const existing = document.getElementById(modalId);
  if (existing) existing.remove();

  state.modalFilterUserId = options.initialUserId || 'ALL';
  state.modalSearch = options.initialSearch || '';
  state.modalShowInactive = false;
  state.modalSelectedSet = new Set(Array.isArray(options.preselectedMerchants) ? options.preselectedMerchants : []);

  const modal = document.createElement('div');
  modal.id = modalId;
  modal.className = 'modal-overlay active';
  modal.style.zIndex = '10100';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 860px; width: 95%; max-height: 90vh; display: flex; flex-direction: column; padding: 0; overflow: hidden;">
      <div class="modal-header" style="padding: 1rem 1.25rem; border-bottom: 1px solid var(--color-border); background: var(--color-surface); display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;">
        <div>
          <h3 style="margin: 0; font-size: 1.05rem; display: flex; align-items: center; gap: 0.45rem; color: var(--color-text-main);">
            <i class="ri-user-settings-line" style="color: var(--color-primary);"></i>
            <span>Asignación de Comercios por Usuario (Torre de Control)</span>
          </h3>
          <p style="margin: 0.22rem 0 0 0; font-size: 0.76rem; color: var(--color-text-muted);">
            Asigna cada comercio a un usuario administrador para ver su distintivo, ordenar el listado y filtrar carteras en Torre de Control. Independiente del KAM.
          </p>
        </div>
        <button type="button" class="modal-close" id="btn-close-wms-assign-modal" style="font-size: 1.4rem;">&times;</button>
      </div>
      <div id="wms-assign-modal-body" style="flex: 1; overflow-y: auto; padding: 1rem 1.25rem; background: var(--color-bg); display: flex; flex-direction: column; gap: 0.9rem;">
        <div style="text-align: center; padding: 2.5rem 1rem; color: var(--color-text-muted);">
          <i class="ri-loader-4-line spin" style="font-size: 1.5rem; display: inline-block; animation: spin 1s linear infinite;"></i>
          <div style="margin-top: 0.4rem; font-size: 0.84rem;">Cargando comercios y usuarios administradores...</div>
        </div>
      </div>
      <div class="modal-footer" style="padding: 0.8rem 1.25rem; border-top: 1px solid var(--color-border); background: var(--color-surface); display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap;">
        <span style="font-size: 0.74rem; color: var(--color-text-muted);">
          <i class="ri-information-line"></i> Los cambios se guardan automáticamente y se reflejan de inmediato en Torre de Control.
        </span>
        <button type="button" class="btn btn-primary btn-sm" id="btn-done-wms-assign-modal" style="background: var(--color-primary); color: #ffffff; border: none; font-weight: 600; padding: 0.42rem 1rem; border-radius: 6px; cursor: pointer;">
          Listo
        </button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);

  const closeModal = () => {
    document.querySelectorAll('.wms-assign-color-popover').forEach(el => el.remove());
    modal.remove();
  };
  modal.querySelector('#btn-close-wms-assign-modal')?.addEventListener('click', closeModal);
  modal.querySelector('#btn-done-wms-assign-modal')?.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  await loadWmsMerchantAssignments(true);
  renderAssignmentsModalBody();
}

function getAllManageableMerchants() {
  const byKey = new Map();
  state.catalogMerchants.forEach(m => {
    byKey.set(normKey(m.nombre), { ...m });
  });
  (window.loadedOrders || []).forEach(o => {
    if (!o?.comercio) return;
    const clean = String(o.comercio).trim();
    const k = normKey(clean);
    if (!byKey.has(k)) {
      byKey.set(k, { id: null, nombre: clean, sigla: '', activo: true });
    }
  });
  return Array.from(byKey.values()).sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

function renderAssignmentsModalBody() {
  const body = document.getElementById('wms-assign-modal-body');
  if (!body) return;

  const allMerchants = getAllManageableMerchants();
  const baseMerchants = state.modalShowInactive
    ? allMerchants
    : allMerchants.filter(m => m.activo !== false);

  const loadedSet = new Set((window.loadedOrders || []).map(o => normKey(o.comercio)).filter(Boolean));
  const meId = getCurrentAdminUserId();

  // Contar asignaciones sobre baseMerchants
  const countsByUid = new Map();
  let unassignedCount = 0;
  baseMerchants.forEach(m => {
    const uid = getMerchantAssignedUserId(m.nombre);
    if (uid && state.adminUsersById.has(uid)) {
      countsByUid.set(uid, (countsByUid.get(uid) || 0) + 1);
    } else {
      unassignedCount++;
    }
  });

  const migrationWarningHtml = state.migrationMissing
    ? `
      <div style="background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.45); border-radius: 8px; padding: 0.7rem 0.9rem; font-size: 0.78rem; color: #b45309; display: flex; align-items: center; gap: 0.55rem;">
        <i class="ri-alert-line" style="font-size: 1.2rem; flex-shrink: 0;"></i>
        <div>
          <strong>Migración pendiente:</strong> Aún no se ha ejecutado <code>supabase/migrations/20261221_comercios_assigned_admin_user.sql</code> en Supabase. Aplícala para habilitar el guardado.
        </div>
      </div>
    `
    : '';

  // Tarjetas resumen por usuario (clic para filtrar + selector de color)
  const userCardsHtml = [
    `
      <div class="wms-assign-user-card ${state.modalFilterUserId === 'ALL' ? 'is-active' : ''}" data-filter-uid="ALL" style="${state.modalFilterUserId === 'ALL' ? 'border-color: var(--color-primary); background: rgba(94, 23, 235, 0.06);' : ''}">
        <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
          <div style="width: 30px; height: 30px; border-radius: 99px; background: rgba(94, 23, 235, 0.12); color: var(--color-primary); display: flex; align-items: center; justify-content: center; font-size: 0.95rem; flex-shrink: 0;">
            <i class="ri-store-2-line"></i>
          </div>
          <div style="min-width: 0;">
            <div style="font-size: 0.78rem; font-weight: 700; color: var(--color-text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">Todos</div>
            <div style="font-size: 0.7rem; color: var(--color-text-muted);">${baseMerchants.length} comercios</div>
          </div>
        </div>
      </div>
    `,
    ...state.adminUsers.map(u => {
      const cnt = countsByUid.get(u.id) || 0;
      const isAct = state.modalFilterUserId === u.id;
      const isMe = Boolean(meId && u.id === meId);
      return `
        <div class="wms-assign-user-card ${isAct ? 'is-active' : ''}" data-filter-uid="${u.id}" style="${isAct ? `border-color: ${u.color}; background: ${rgba(u.color, 0.09)};` : ''}">
          <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
            <div style="width: 30px; height: 30px; border-radius: 99px; background: ${u.color}; color: #ffffff; display: flex; align-items: center; justify-content: center; font-size: 0.72rem; font-weight: 800; flex-shrink: 0;">
              ${escapeHtml(u.initials)}
            </div>
            <div style="min-width: 0;">
              <div style="font-size: 0.78rem; font-weight: 700; color: var(--color-text-main); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escapeHtml(u.fullName)}">
                ${isMe ? '★ ' : ''}${escapeHtml(u.shortName)}
              </div>
              <div style="font-size: 0.7rem; color: var(--color-text-muted);">${cnt} ${cnt === 1 ? 'comercio' : 'comercios'}</div>
            </div>
          </div>
          <button type="button" class="wms-assign-color-btn" data-color-uid="${u.id}" style="background: ${u.color};" title="Cambiar color distintivo de ${escapeHtml(u.fullName)}"></button>
        </div>
      `;
    }),
    `
      <div class="wms-assign-user-card ${state.modalFilterUserId === '__UNASSIGNED__' ? 'is-active' : ''}" data-filter-uid="__UNASSIGNED__" style="${state.modalFilterUserId === '__UNASSIGNED__' ? 'border-color: #64748b; background: rgba(100, 116, 139, 0.1);' : ''}">
        <div style="display: flex; align-items: center; gap: 0.5rem; min-width: 0;">
          <div style="width: 30px; height: 30px; border-radius: 99px; background: rgba(148, 163, 184, 0.18); color: #64748b; display: flex; align-items: center; justify-content: center; font-size: 0.95rem; flex-shrink: 0;">
            <i class="ri-user-unfollow-line"></i>
          </div>
          <div style="min-width: 0;">
            <div style="font-size: 0.78rem; font-weight: 700; color: var(--color-text-main); white-space: nowrap;">Sin asignar</div>
            <div style="font-size: 0.7rem; color: var(--color-text-muted);">${unassignedCount} ${unassignedCount === 1 ? 'comercio' : 'comercios'}</div>
          </div>
        </div>
      </div>
    `
  ].join('');

  // Filtrar comercios visibles en la tabla del modal
  const q = (state.modalSearch || '').trim().toLowerCase();
  const visibleMerchants = baseMerchants.filter(m => {
    const uid = getMerchantAssignedUserId(m.nombre);
    if (state.modalFilterUserId === '__UNASSIGNED__') {
      if (uid && state.adminUsersById.has(uid)) return false;
    } else if (state.modalFilterUserId !== 'ALL') {
      if (uid !== state.modalFilterUserId) return false;
    }
    if (q) {
      const u = uid ? getAdminUserMeta(uid) : null;
      const matchName = m.nombre.toLowerCase().includes(q);
      const matchSigla = (m.sigla || '').toLowerCase().includes(q);
      const matchUser = u && (u.fullName.toLowerCase().includes(q) || u.email.toLowerCase().includes(q));
      if (!matchName && !matchSigla && !matchUser) return false;
    }
    return true;
  });

  const selectedCount = state.modalSelectedSet.size;
  const allVisibleChecked = visibleMerchants.length > 0 && visibleMerchants.every(m => state.modalSelectedSet.has(m.nombre));

  const userSelectOptions = (currentUid) => [
    `<option value="" ${!currentUid ? 'selected' : ''}>— Sin asignar —</option>`,
    ...state.adminUsers.map(u => {
      const isMe = Boolean(meId && u.id === meId);
      return `<option value="${u.id}" ${currentUid === u.id ? 'selected' : ''}>${isMe ? '★ ' : ''}${escapeHtml(u.fullName)}</option>`;
    })
  ].join('');

  const rowsHtml = visibleMerchants.length === 0
    ? `<div style="padding: 2rem; text-align: center; color: var(--color-text-muted); font-size: 0.82rem;">No hay comercios que coincidan con este filtro.</div>`
    : visibleMerchants.map(m => {
        const curUid = getMerchantAssignedUserId(m.nombre) || '';
        const curUser = curUid ? getAdminUserMeta(curUid) : null;
        const isChecked = state.modalSelectedSet.has(m.nombre);
        const inTower = loadedSet.has(normKey(m.nombre));
        return `
          <div class="wms-assign-row ${isChecked ? 'is-checked' : ''}" data-row-comercio="${escapeHtml(m.nombre)}">
            <div style="text-align: center;">
              <input type="checkbox" class="wms-assign-row-cb" value="${escapeHtml(m.nombre)}" ${isChecked ? 'checked' : ''} style="width: 15px; height: 15px; cursor: pointer; accent-color: var(--color-primary);">
            </div>
            <div style="min-width: 0; display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
              <span style="font-weight: 700; color: var(--color-text-main); ${m.activo === false ? 'text-decoration: line-through; opacity: 0.65;' : ''}">${escapeHtml(m.nombre)}</span>
              ${m.sigla ? `<code style="font-size: 0.67rem; background: var(--color-bg); border: 1px solid var(--color-border); padding: 0.05rem 0.32rem; border-radius: 4px; color: var(--color-text-muted);">${escapeHtml(m.sigla)}</code>` : ''}
              ${inTower ? `<span title="Tiene pedidos cargados en Torre de Control" style="font-size: 0.64rem; font-weight: 700; color: #059669; background: rgba(16, 185, 129, 0.12); padding: 0.06rem 0.35rem; border-radius: 99px;">En Torre</span>` : ''}
              ${m.activo === false ? `<span style="font-size: 0.64rem; color: #64748b; background: rgba(100,116,139,0.14); padding: 0.05rem 0.35rem; border-radius: 99px;">Desactivado</span>` : ''}
              ${curUser ? renderAdminUserBadgeHtml(curUser, { compact: true, showMeStar: false }) : ''}
            </div>
            <div>
              <select class="form-input wms-assign-row-select" data-comercio="${escapeHtml(m.nombre)}" style="height: 30px; font-size: 0.77rem; padding: 0 0.45rem; width: 100%; border-color: ${curUser ? rgba(curUser.color, 0.5) : 'var(--color-border)'};">
                ${userSelectOptions(curUid)}
              </select>
            </div>
            <div class="wms-assign-status-icon" data-status-comercio="${escapeHtml(m.nombre)}"></div>
          </div>
        `;
      }).join('');

  const bulkBarHtml = selectedCount > 0
    ? `
      <div style="background: var(--color-primary, #5e17eb); color: #ffffff; border-radius: 8px; padding: 0.6rem 0.85rem; display: flex; align-items: center; justify-content: space-between; gap: 0.65rem; flex-wrap: wrap;">
        <div style="font-size: 0.8rem; font-weight: 700; display: flex; align-items: center; gap: 0.4rem;">
          <i class="ri-checkbox-multiple-line"></i>
          <span>${selectedCount} comercio${selectedCount === 1 ? '' : 's'} seleccionado${selectedCount === 1 ? '' : 's'}</span>
        </div>
        <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
          <select id="wms-assign-bulk-user-select" class="form-input" style="height: 30px; font-size: 0.77rem; padding: 0 0.5rem; min-width: 195px; color: #0f172a; background: #ffffff; border: none;">
            <option value="__PICK__">-- Elegir usuario a asignar --</option>
            <option value="">Quitar asignación (Sin asignar)</option>
            ${state.adminUsers.map(u => `<option value="${u.id}">${escapeHtml(u.fullName)}</option>`).join('')}
          </select>
          <button type="button" id="btn-wms-assign-bulk-apply" class="btn btn-sm" style="height: 30px; background: #ffffff; color: var(--color-primary, #5e17eb); border: none; font-weight: 700; font-size: 0.77rem; padding: 0 0.75rem; border-radius: 6px; cursor: pointer;">
            Aplicar masivo
          </button>
          <button type="button" id="btn-wms-assign-bulk-clear" class="btn btn-sm" style="height: 30px; background: rgba(255,255,255,0.18); color: #ffffff; border: none; font-size: 0.75rem; padding: 0 0.55rem; border-radius: 6px; cursor: pointer;">
            Limpiar
          </button>
        </div>
      </div>
    `
    : '';

  const prevSearchEl = document.getElementById('wms-assign-modal-search');
  const hadSearchFocus = prevSearchEl && document.activeElement === prevSearchEl;
  const searchCursor = prevSearchEl ? prevSearchEl.selectionStart : null;

  body.innerHTML = `
    ${migrationWarningHtml}

    <div>
      <div style="font-size: 0.72rem; font-weight: 700; color: var(--color-text-muted); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 0.45rem; display: flex; align-items: center; justify-content: space-between;">
        <span>Carteras por Usuario Admin (clic para filtrar · punto de color para personalizar)</span>
      </div>
      <div class="wms-assign-cards-grid">
        ${userCardsHtml}
      </div>
    </div>

    ${bulkBarHtml}

    <div style="background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 8px; overflow: hidden; display: flex; flex-direction: column;">
      <div style="padding: 0.65rem 0.75rem; border-bottom: 1px solid var(--color-border); display: flex; align-items: center; justify-content: space-between; gap: 0.65rem; flex-wrap: wrap; background: var(--color-surface);">
        <div style="display: flex; align-items: center; gap: 0.55rem; flex: 1; min-width: 210px;">
          <input type="checkbox" id="wms-assign-select-all" ${allVisibleChecked ? 'checked' : ''} title="Seleccionar todos los visibles" style="width: 15px; height: 15px; cursor: pointer; accent-color: var(--color-primary);">
          <div style="position: relative; flex: 1; max-width: 310px;">
            <i class="ri-search-line" style="position: absolute; left: 0.55rem; top: 50%; transform: translateY(-50%); color: var(--color-text-muted); font-size: 0.82rem;"></i>
            <input type="text" id="wms-assign-modal-search" class="form-input" placeholder="Buscar comercio, sigla o usuario..." value="${escapeHtml(state.modalSearch)}" style="height: 30px; font-size: 0.78rem; padding-left: 1.85rem; width: 100%; box-sizing: border-box;">
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 0.75rem; font-size: 0.75rem; color: var(--color-text-muted);">
          <label style="display: inline-flex; align-items: center; gap: 0.3rem; cursor: pointer; user-select: none;">
            <input type="checkbox" id="wms-assign-show-inactive" ${state.modalShowInactive ? 'checked' : ''} style="cursor: pointer;">
            <span>Incluir desactivados</span>
          </label>
          <span>Mostrando <strong>${visibleMerchants.length}</strong> de ${baseMerchants.length}</span>
        </div>
      </div>
      <div style="max-height: 360px; overflow-y: auto;">
        ${rowsHtml}
      </div>
    </div>
  `;

  // Re-enfocar buscador si estaba escribiendo
  const searchInp = document.getElementById('wms-assign-modal-search');
  if (searchInp) {
    if (hadSearchFocus) {
      searchInp.focus();
      if (searchCursor !== null) searchInp.setSelectionRange(searchCursor, searchCursor);
    }
    searchInp.addEventListener('input', (e) => {
      state.modalSearch = e.target.value;
      renderAssignmentsModalBody();
    });
  }

  document.getElementById('wms-assign-show-inactive')?.addEventListener('change', (e) => {
    state.modalShowInactive = !!e.target.checked;
    renderAssignmentsModalBody();
  });

  // Click en tarjetas de usuario para filtrar
  body.querySelectorAll('.wms-assign-user-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.wms-assign-color-btn')) return;
      const uid = card.getAttribute('data-filter-uid') || 'ALL';
      state.modalFilterUserId = (state.modalFilterUserId === uid && uid !== 'ALL') ? 'ALL' : uid;
      renderAssignmentsModalBody();
    });
  });

  // Selector de color distintivo por usuario
  body.querySelectorAll('.wms-assign-color-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const uid = btn.getAttribute('data-color-uid');
      openColorSwatchPopover(btn, uid);
    });
  });

  // Seleccionar todos visibles
  document.getElementById('wms-assign-select-all')?.addEventListener('change', (e) => {
    const check = !!e.target.checked;
    visibleMerchants.forEach(m => {
      if (check) state.modalSelectedSet.add(m.nombre);
      else state.modalSelectedSet.delete(m.nombre);
    });
    renderAssignmentsModalBody();
  });

  // Checkboxes individuales
  body.querySelectorAll('.wms-assign-row-cb').forEach(cb => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.modalSelectedSet.add(cb.value);
      else state.modalSelectedSet.delete(cb.value);
      renderAssignmentsModalBody();
    });
  });

  // Guardado instantáneo al cambiar un comercio individual
  body.querySelectorAll('.wms-assign-row-select').forEach(sel => {
    sel.addEventListener('change', async () => {
      const comercioName = sel.getAttribute('data-comercio');
      const newUid = sel.value || null;
      const statusCell = body.querySelector(`.wms-assign-status-icon[data-status-comercio="${CSS.escape(comercioName)}"]`);
      sel.disabled = true;
      if (statusCell) statusCell.innerHTML = '<i class="ri-loader-4-line spin" style="color: var(--color-primary); animation: spin 1s linear infinite;"></i>';
      try {
        await saveMerchantAssignedUsers([comercioName], newUid);
        renderAssignmentsModalBody();
        const refreshedStatus = document.querySelector(`#wms-assign-modal-body .wms-assign-status-icon[data-status-comercio="${CSS.escape(comercioName)}"]`);
        if (refreshedStatus) {
          refreshedStatus.innerHTML = '<i class="ri-check-line" style="color: #10b981; font-weight: 700;" title="Guardado"></i>';
          setTimeout(() => {
            if (refreshedStatus) refreshedStatus.innerHTML = '';
          }, 1800);
        }
      } catch (err) {
        sel.disabled = false;
        if (statusCell) statusCell.innerHTML = '<i class="ri-error-warning-line" style="color: #ef4444;" title="Error al guardar"></i>';
        if (window.Swal) Swal.fire('Error', err.message, 'error');
        else alert(err.message);
      }
    });
  });

  // Asignación masiva
  document.getElementById('btn-wms-assign-bulk-clear')?.addEventListener('click', () => {
    state.modalSelectedSet.clear();
    renderAssignmentsModalBody();
  });

  document.getElementById('btn-wms-assign-bulk-apply')?.addEventListener('click', async () => {
    const bulkSel = document.getElementById('wms-assign-bulk-user-select');
    const chosen = bulkSel?.value;
    if (chosen === '__PICK__') {
      if (window.Swal) Swal.fire('Selecciona un usuario', 'Elige el usuario destino o "Quitar asignación" antes de aplicar.', 'info');
      return;
    }
    const targets = Array.from(state.modalSelectedSet);
    if (targets.length === 0) return;

    const btn = document.getElementById('btn-wms-assign-bulk-apply');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Guardando...';
    }
    try {
      await saveMerchantAssignedUsers(targets, chosen || null);
      state.modalSelectedSet.clear();
      renderAssignmentsModalBody();
      if (window.Swal) {
        const uObj = chosen ? getAdminUserMeta(chosen) : null;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: uObj
            ? `${targets.length} comercio(s) asignado(s) a ${uObj.shortName}`
            : `Asignación removida en ${targets.length} comercio(s)`,
          showConfirmButton: false,
          timer: 2600
        });
      }
    } catch (err) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Aplicar masivo';
      }
      if (window.Swal) Swal.fire('Error', err.message, 'error');
      else alert(err.message);
    }
  });
}

function openColorSwatchPopover(anchorBtn, userId) {
  document.querySelectorAll('.wms-assign-color-popover').forEach(el => el.remove());
  const user = getAdminUserMeta(userId);
  if (!user) return;

  const pop = document.createElement('div');
  pop.className = 'wms-assign-color-popover';
  pop.innerHTML = USER_COLOR_PALETTE.map(c => `
    <button type="button" data-hex="${c.hex}" title="${c.name}" style="width: 24px; height: 24px; border-radius: 99px; background: ${c.hex}; border: ${user.color.toLowerCase() === c.hex.toLowerCase() ? '2.5px solid #0f172a' : '2px solid #ffffff'}; box-shadow: 0 0 0 1px rgba(15,23,42,0.15); cursor: pointer;"></button>
  `).join('');

  document.body.appendChild(pop);
  const rect = anchorBtn.getBoundingClientRect();
  pop.style.left = `${Math.min(window.innerWidth - 135, Math.max(8, rect.left - 80))}px`;
  pop.style.top = `${Math.min(window.innerHeight - 80, rect.bottom + 6)}px`;

  const dismiss = (ev) => {
    if (!ev.target.closest('.wms-assign-color-popover')) {
      pop.remove();
      document.removeEventListener('click', dismiss, true);
    }
  };
  setTimeout(() => document.addEventListener('click', dismiss, true), 10);

  pop.querySelectorAll('button[data-hex]').forEach(sw => {
    sw.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const hex = sw.getAttribute('data-hex');
      pop.remove();
      document.removeEventListener('click', dismiss, true);
      try {
        await saveAdminBadgeColor(userId, hex);
        renderAssignmentsModalBody();
      } catch (err) {
        if (window.Swal) Swal.fire('Error', err.message, 'error');
        else alert(err.message);
      }
    });
  });
}

// ============================================================================
// 6. MODAL RÁPIDO 1-CLIC PARA CONFIGURACIÓN DE COMERCIOS (COMO BODEGA ASIGNADA)
// ============================================================================

export async function openQuickAssignMerchantUserModal(comercioName) {
  ensureStyles();
  await loadWmsMerchantAssignments(false);

  const modalId = 'modal-quick-assign-merchant-user';
  const existing = document.getElementById(modalId);
  if (existing) existing.remove();

  const currentUid = getMerchantAssignedUserId(comercioName) || '';
  const meId = getCurrentAdminUserId();

  const optionsHtml = [
    { id: '', fullName: 'Sin asignar', email: 'Ningún usuario responsable en Torre de Control', color: '#94a3b8', initials: '—', isNone: true },
    ...state.adminUsers
  ].map(u => {
    const isSel = (u.id || '') === currentUid;
    const isMe = Boolean(meId && u.id === meId);
    return `
      <label class="quick-op-user-option" style="display: flex; align-items: center; gap: 0.7rem; padding: 0.65rem 0.85rem; border-radius: 8px; border: 1.5px solid ${isSel ? (u.isNone ? '#64748b' : u.color) : 'var(--color-border)'}; background: ${isSel ? (u.isNone ? 'rgba(100,116,139,0.08)' : rgba(u.color, 0.08)) : 'var(--color-surface)'}; cursor: pointer; transition: all 0.14s;">
        <input type="radio" name="quick-op-user-radio" value="${escapeHtml(u.id)}" ${isSel ? 'checked' : ''} style="cursor: pointer; accent-color: ${u.isNone ? '#64748b' : u.color};">
        <span style="width: 28px; height: 28px; border-radius: 99px; background: ${u.isNone ? 'rgba(148,163,184,0.2)' : u.color}; color: ${u.isNone ? '#64748b' : '#ffffff'}; display: inline-flex; align-items: center; justify-content: center; font-size: 0.72rem; font-weight: 800; flex-shrink: 0;">
          ${u.isNone ? '<i class="ri-user-unfollow-line"></i>' : escapeHtml(u.initials)}
        </span>
        <div style="min-width: 0; flex: 1;">
          <div style="font-weight: 700; font-size: 0.84rem; color: var(--color-text-main);">${isMe ? '★ ' : ''}${escapeHtml(u.fullName)}${isMe ? ' (Tú)' : ''}</div>
          ${u.email ? `<div style="font-size: 0.71rem; color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(u.email)}</div>` : ''}
        </div>
      </label>
    `;
  }).join('');

  const modal = document.createElement('div');
  modal.id = modalId;
  modal.className = 'modal-overlay active';
  modal.style.zIndex = '10100';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 460px; width: 92%;">
      <form id="form-quick-assign-op-user" style="margin: 0;">
        <div class="modal-header" style="padding: 1rem 1.25rem; border-bottom: 1px solid var(--color-border);">
          <div>
            <h3 style="margin: 0; font-size: 1rem; display: flex; align-items: center; gap: 0.45rem;">
              <i class="ri-user-settings-line" style="color: var(--color-primary);"></i> Usuario Torre de Control
            </h3>
            <p style="margin: 0.2rem 0 0 0; font-size: 0.76rem; color: var(--color-text-muted);">
              Comercio: <strong style="color: var(--color-text-main);">${escapeHtml(comercioName)}</strong>
            </p>
          </div>
          <button type="button" class="modal-close" onclick="document.getElementById('${modalId}').remove()">&times;</button>
        </div>
        <div class="modal-body" style="padding: 1rem 1.25rem; display: flex; flex-direction: column; gap: 0.5rem; max-height: 60vh; overflow-y: auto;">
          ${optionsHtml}
        </div>
        <div class="modal-footer" style="padding: 0.85rem 1.25rem; background: var(--color-bg); border-top: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
          <button type="button" class="btn btn-outline btn-sm" id="btn-quick-open-full-assign" style="font-size: 0.75rem;">
            <i class="ri-list-settings-line"></i> Ver todas
          </button>
          <div style="display: flex; gap: 0.45rem;">
            <button type="button" class="btn btn-outline btn-sm" onclick="document.getElementById('${modalId}').remove()">Cancelar</button>
            <button type="submit" id="btn-save-quick-op-user" class="btn btn-primary btn-sm" style="background: var(--color-primary); color: #ffffff; border: none; font-weight: 600; padding: 0.4rem 0.9rem;">
              <i class="ri-save-3-line"></i> Guardar
            </button>
          </div>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(modal);

  modal.querySelector('#btn-quick-open-full-assign')?.addEventListener('click', () => {
    modal.remove();
    openWmsMerchantAssignmentsModal({ initialSearch: comercioName });
  });

  modal.querySelectorAll('input[name="quick-op-user-radio"]').forEach(r => {
    r.addEventListener('change', () => {
      modal.querySelectorAll('.quick-op-user-option').forEach(lbl => {
        const checked = lbl.querySelector('input')?.checked;
        lbl.style.borderColor = checked ? 'var(--color-primary)' : 'var(--color-border)';
        lbl.style.background = checked ? 'rgba(94, 23, 235, 0.06)' : 'var(--color-surface)';
      });
    });
  });

  document.getElementById('form-quick-assign-op-user')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btn-save-quick-op-user');
    const selectedUid = modal.querySelector('input[name="quick-op-user-radio"]:checked')?.value || null;
    btn.disabled = true;
    btn.innerHTML = '<i class="ri-loader-4-line spin" style="display: inline-block; animation: spin 1s linear infinite;"></i> Guardando...';
    try {
      await saveMerchantAssignedUsers([comercioName], selectedUid);
      modal.remove();
      if (window.Swal) {
        const uObj = selectedUid ? getAdminUserMeta(selectedUid) : null;
        Swal.fire({
          toast: true,
          position: 'top-end',
          icon: 'success',
          title: uObj
            ? `${comercioName} asignado a ${uObj.shortName}`
            : `Asignación removida de ${comercioName}`,
          showConfirmButton: false,
          timer: 2400
        });
      }
    } catch (err) {
      btn.disabled = false;
      btn.innerHTML = '<i class="ri-save-3-line"></i> Guardar';
      if (window.Swal) Swal.fire('Error', err.message, 'error');
      else alert(err.message);
    }
  });
}

export async function openBulkAssignMerchantUserModalFromTable() {
  const checkedNodes = document.querySelectorAll('.merchant-select-checkbox:checked');
  const selectedNames = Array.from(checkedNodes).map(cb => cb.value).filter(Boolean);
  if (selectedNames.length === 0) {
    if (window.Swal) Swal.fire('Atención', 'Por favor selecciona al menos un comercio.', 'warning');
    else alert('Por favor selecciona al menos un comercio.');
    return;
  }
  await openWmsMerchantAssignmentsModal({ preselectedMerchants: selectedNames });
}

// ============================================================================
// 7. EXPOSICIÓN EN WINDOW PARA INTEGRACIÓN CON admin.js
// ============================================================================

window.loadWmsMerchantAssignments = loadWmsMerchantAssignments;
window.loadWmsDailyReviews = loadWmsDailyReviews;
window.getMerchantDailyReview = getMerchantDailyReview;
window.toggleMerchantDailyReview = toggleMerchantDailyReview;
window.resetWmsDailyReviews = resetWmsDailyReviews;
window.initWmsMerchantPicker = initWmsMerchantPicker;
window.syncWmsMerchantPickerUI = syncWmsMerchantPickerUI;
window.openWmsMerchantAssignmentsModal = openWmsMerchantAssignmentsModal;
window.openQuickAssignMerchantUserModal = openQuickAssignMerchantUserModal;
window.openBulkAssignMerchantUserModalFromTable = openBulkAssignMerchantUserModalFromTable;
window.saveMerchantAssignedUsers = saveMerchantAssignedUsers;
window.getMerchantAssignedUser = getMerchantAssignedUser;
window.getMerchantAssignedUserId = getMerchantAssignedUserId;
window.getAdminUserMeta = getAdminUserMeta;
window.renderAdminUserBadgeHtml = renderAdminUserBadgeHtml;
window.buildWmsMerchantSelectOptionsHtml = buildMerchantSelectOptionsHtml;
window.getWmsMerchantsForAssignedUserFilter = getMerchantsForAssignedUserFilter;
window.doesOrderMatchAssignedUserFilter = doesOrderMatchAssignedUserFilter;
