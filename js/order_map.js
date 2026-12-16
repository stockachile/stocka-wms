/**
 * WMS STOCKA — Módulo de Mapa Híbrido Gratuito para Página de Pedido (Seller y Admin)
 *
 * - Prioridad 1: Coordenadas exactas ya guardadas (Retiro Sucursal, address_lat/lng, GPS Shopify/MeLi/Optiroute, GPS Entrega POD).
 * - Prioridad 2: Geocodificación gratuita (Photon Komoot + Nominatim OpenStreetMap) con caché en localStorage (30 días).
 * - Render principal: Leaflet + OpenStreetMap (100% gratis sin API key, adaptado a Modo Claro y Modo Oscuro) con pin Stocka.
 * - Fallback híbrido automático: Si OSM no encuentra la calle exacta en Chile, muestra Google Maps Embed gratuito (sin API key).
 * - Switch manual en 1 clic entre "Mapa Stocka" y "Google Maps", más accesos directos a Google Maps y Waze.
 */

const GEOCODE_CACHE_KEY = 'stocka_order_geocode_v1';
const GEOCODE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GEOCODE_CACHE_MAX = 300;

const CHILE_BOUNDS = {
  minLat: -56.6,
  maxLat: -17.3,
  minLng: -76.5,
  maxLng: -66.0
};

// Centroides de respaldo para principales comunas de Chile (por si OSM no ubica la calle y el usuario cambia a OSM)
const CHILE_COMMUNE_CENTROIDS = {
  'santiago': [-33.4477, -70.6523],
  'providencia': [-33.4322, -70.6104],
  'las condes': [-33.4064, -70.5534],
  'nunoa': [-33.4537, -70.5997],
  'vitacura': [-33.3888, -70.5703],
  'lo barnechea': [-33.3462, -70.5238],
  'la reina': [-33.4465, -70.5473],
  'penalolen': [-33.4878, -70.5510],
  'macul': [-33.4890, -70.5991],
  'la florida': [-33.5321, -70.5797],
  'puente alto': [-33.5899, -70.5661],
  'maipu': [-33.5075, -70.7651],
  'san miguel': [-33.4963, -70.6537],
  'san bernardo': [-33.6061, -70.6984],
  'pudahuel': [-33.4499, -70.7866],
  'quilicura': [-33.3637, -70.7292],
  'huechuraba': [-33.3589, -70.6624],
  'colina': [-33.2537, -70.6697],
  'recoleta': [-33.4102, -70.6421],
  'independencia': [-33.4136, -70.6621],
  'estacion central': [-33.4598, -70.7030],
  'quinta normal': [-33.4295, -70.6977],
  'conchali': [-33.3836, -70.6781],
  'renca': [-33.4036, -70.7118],
  'la cisterna': [-33.5275, -70.6611],
  'el bosque': [-33.5605, -70.6750],
  'san joaquin': [-33.4908, -70.6271],
  'cerrillos': [-33.5008, -70.7121],
  'vina del mar': [-33.0245, -71.5518],
  'valparaiso': [-33.0472, -71.6127],
  'concon': [-32.9277, -71.5180],
  'quilpue': [-33.0475, -71.4425],
  'villa alemana': [-33.0422, -71.3733],
  'concepcion': [-36.8270, -73.0498],
  'talcahuano': [-36.7249, -73.1168],
  'san pedro de la paz': [-36.8469, -73.1032],
  'chiguayante': [-36.9256, -73.0284],
  'antofagasta': [-23.6509, -70.3975],
  'la serena': [-29.9027, -71.2519],
  'coquimbo': [-29.9533, -71.3395],
  'rancagua': [-34.1708, -70.7444],
  'machali': [-34.1808, -70.6494],
  'talca': [-35.4264, -71.6554],
  'curico': [-34.9828, -71.2394],
  'chillan': [-36.6066, -72.1034],
  'temuco': [-38.7359, -72.5904],
  'valdivia': [-39.8142, -73.2459],
  'osorno': [-40.5740, -73.1335],
  'puerto montt': [-41.4693, -72.9424],
  'puerto varas': [-41.3195, -72.9854],
  'iquique': [-20.2307, -70.1357],
  'arica': [-18.4783, -70.3126],
  'copiapo': [-27.3668, -70.3323],
  'calama': [-22.4567, -68.9237],
  'los angeles': [-37.4697, -72.3537],
  'punta arenas': [-53.1638, -70.9171],
  'coyhaique': [-45.5752, -72.0662]
};

const STOCKA_BRANCHES = {
  nunoa: {
    lat: -33.4573,
    lng: -70.6052,
    title: 'Sucursal Ñuñoa · Punto de Retiro Stocka',
    address: 'Campo de Deportes 405, Ñuñoa, Santiago'
  },
  lareina: {
    lat: -33.4487,
    lng: -70.5387,
    title: 'CDD La Reina · Stocka',
    address: 'La Reina, Santiago'
  }
};

let _leafletLoadPromise = null;
const _activeMaps = new Map(); // containerId -> { map, tileLayer, state, themeObs }
let _mapMountSeq = 0;

function escMapHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/gi, 'n')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isValidChileCoord(lat, lng) {
  const la = Number(lat);
  const lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la === 0 && lo === 0) return false;
  return la >= CHILE_BOUNDS.minLat && la <= CHILE_BOUNDS.maxLat && lo >= CHILE_BOUNDS.minLng && lo <= CHILE_BOUNDS.maxLng;
}

function parseCoordPair(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const m = raw.match(/(-?\d+(?:\.\d+)?)\s*[,;\s]+\s*(-?\d+(?:\.\d+)?)/);
    if (m) {
      const lat = parseFloat(m[1]);
      const lng = parseFloat(m[2]);
      if (isValidChileCoord(lat, lng)) return { lat, lng };
    }
  } else if (typeof raw === 'object') {
    const lat = parseFloat(raw.lat ?? raw.latitude);
    const lng = parseFloat(raw.lng ?? raw.lon ?? raw.longitude);
    if (isValidChileCoord(lat, lng)) return { lat, lng };
  }
  return null;
}

function isDarkThemeActive() {
  try {
    const dt = document.documentElement?.getAttribute('data-theme') || document.body?.getAttribute('data-theme') || '';
    if (dt.toLowerCase() === 'dark') return true;
    if (document.body?.classList?.contains('dark-mode') || document.documentElement?.classList?.contains('dark')) return true;
  } catch (_) {}
  return false;
}

function getFreeOsmTileUrl() {
  return 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
}

function readGeocodeCache() {
  try {
    const raw = localStorage.getItem(GEOCODE_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writeGeocodeCache(key, value) {
  try {
    const cache = readGeocodeCache();
    cache[key] = { ...value, ts: Date.now() };
    const entries = Object.entries(cache);
    if (entries.length > GEOCODE_CACHE_MAX) {
      entries.sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0));
      const trimmed = Object.fromEntries(entries.slice(0, GEOCODE_CACHE_MAX));
      localStorage.setItem(GEOCODE_CACHE_KEY, JSON.stringify(trimmed));
    } else {
      localStorage.setItem(GEOCODE_CACHE_KEY, JSON.stringify(cache));
    }
  } catch (_) {}
}

function getCachedGeocode(key) {
  const cache = readGeocodeCache();
  const entry = cache[key];
  if (!entry || !entry.ts) return null;
  if (Date.now() - entry.ts > GEOCODE_CACHE_TTL_MS) return null;
  return entry;
}

function cleanStreetForGeocoding(rawAddress) {
  let s = String(rawAddress || '').trim();
  if (!s) return '';
  // Quitar sufijos de departamento / torre / piso / casa / block que confunden a Nominatim/Photon
  s = s.replace(/\s*[,;\-]\s*(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|piso|torre|bloque|block|casa|local|int\.?|interior|bodega|condominio|etapa|edif\.?|edificio)\b.*$/i, '');
  s = s.replace(/\s+\b(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|piso|torre|bloque|block)\s*[#°ºn\-]?\s*[a-z0-9\-]+.*$/i, '');
  // Si viene "Calle 1234, 502" -> "Calle 1234"
  s = s.replace(/^([^,]+\d+)\s*,\s*[a-z0-9\-\s]{1,12}$/i, '$1');
  // Normalizar abreviaciones chilenas comunes
  s = s.replace(/\bavda\.?\b/gi, 'Avenida')
       .replace(/\bav\.?\b/gi, 'Avenida')
       .replace(/\bpje\.?\b/gi, 'Pasaje')
       .replace(/\bpsje\.?\b/gi, 'Pasaje')
       .replace(/\bsta\.?\b/gi, 'Santa')
       .replace(/\bsto\.?\b/gi, 'Santo')
       .replace(/\s+/g, ' ')
       .trim();
  return s;
}

function isPlaceholderAddress(addr) {
  const n = normText(addr);
  if (!n || n.length < 3) return true;
  return /^(no especificada|no registrada|sin direccion|por definir|por confirmar|pendiente|a convenir|n\/a|na|s\/d|sin datos|ninguna|none|null|undefined|-)$/.test(n);
}

export function injectOrderMapStyles() {
  if (document.getElementById('stocka-order-map-styles')) return;
  const style = document.createElement('style');
  style.id = 'stocka-order-map-styles';
  style.textContent = `
    .sop-map-card {
      border: 1px solid var(--color-border, #e2e8f0);
      border-radius: 12px;
      overflow: hidden;
      background: var(--color-bg, #f8fafc);
      display: flex;
      flex-direction: column;
    }
    .sop-map-topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: wrap;
      padding: 0.55rem 0.75rem;
      background: var(--color-surface, #ffffff);
      border-bottom: 1px solid var(--color-border, #e2e8f0);
    }
    .sop-map-title-group {
      display: flex;
      align-items: center;
      gap: 0.45rem;
      min-width: 0;
    }
    .sop-map-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      font-size: 0.69rem;
      font-weight: 700;
      padding: 0.16rem 0.5rem;
      border-radius: 999px;
      background: rgba(99, 102, 241, 0.11);
      color: #4f46e5;
      border: 1px solid rgba(99, 102, 241, 0.25);
      white-space: nowrap;
    }
    .sop-map-badge.is-green {
      background: rgba(16, 185, 129, 0.12);
      color: #047857;
      border-color: rgba(16, 185, 129, 0.3);
    }
    .sop-map-badge.is-amber {
      background: rgba(245, 158, 11, 0.13);
      color: #b45309;
      border-color: rgba(245, 158, 11, 0.32);
    }
    [data-theme="dark"] .sop-map-badge {
      background: rgba(129, 140, 248, 0.16);
      color: #a5b4fc;
      border-color: rgba(129, 140, 248, 0.32);
    }
    [data-theme="dark"] .sop-map-badge.is-green {
      background: rgba(16, 185, 129, 0.18);
      color: #6ee7b7;
      border-color: rgba(16, 185, 129, 0.36);
    }
    .sop-map-controls {
      display: flex;
      align-items: center;
      gap: 0.35rem;
      flex-wrap: wrap;
    }
    .sop-map-toggle {
      display: inline-flex;
      align-items: center;
      background: var(--color-bg, #f1f5f9);
      border: 1px solid var(--color-border, #cbd5e1);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }
    .sop-map-toggle-btn {
      border: none;
      background: transparent;
      color: var(--color-text-muted, #64748b);
      font-size: 0.69rem;
      font-weight: 700;
      padding: 0.2rem 0.48rem;
      border-radius: 6px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      transition: all 0.15s ease;
      line-height: 1.2;
    }
    .sop-map-toggle-btn:hover {
      color: var(--color-text-main, #0f172a);
    }
    .sop-map-toggle-btn.is-active {
      background: var(--color-surface, #ffffff);
      color: var(--color-primary, #6338f7);
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
    }
    [data-theme="dark"] .sop-map-toggle-btn.is-active {
      background: #334155;
      color: #c4b5fd;
    }
    .sop-map-ext-link {
      display: inline-flex;
      align-items: center;
      gap: 0.2rem;
      font-size: 0.69rem;
      font-weight: 700;
      padding: 0.22rem 0.48rem;
      border-radius: 7px;
      border: 1px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #0f172a);
      text-decoration: none;
      transition: all 0.15s ease;
      white-space: nowrap;
    }
    .sop-map-ext-link:hover {
      border-color: var(--color-primary, #6338f7);
      color: var(--color-primary, #6338f7);
    }
    .sop-map-viewport {
      position: relative;
      width: 100%;
      height: 245px;
      background: linear-gradient(135deg, rgba(99, 102, 241, 0.06), rgba(16, 185, 129, 0.06));
      z-index: 1;
    }
    .sop-map-card.is-compact .sop-map-viewport {
      height: 205px;
    }
    .sop-map-canvas {
      width: 100%;
      height: 100%;
      z-index: 1;
    }
    /* Estilizado limpio para tiles OpenStreetMap (suave en claro, elegante modo oscuro sin API key) */
    .sop-map-card .leaflet-tile-pane {
      filter: saturate(0.88) contrast(0.98) brightness(1.01);
      transition: filter 0.25s ease;
    }
    [data-theme="dark"] .sop-map-card .leaflet-tile-pane {
      filter: invert(100%) hue-rotate(192deg) brightness(0.9) contrast(0.92) saturate(0.75);
    }
    [data-theme="dark"] .sop-map-card .leaflet-container {
      background: #0f172a;
    }
    .sop-map-iframe {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
    }
    .sop-map-loading {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--color-text-muted, #64748b);
      background: var(--color-bg, #f8fafc);
    }
    .sop-map-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      flex-wrap: wrap;
      padding: 0.45rem 0.75rem;
      font-size: 0.72rem;
      color: var(--color-text-muted, #64748b);
      background: var(--color-surface, #ffffff);
      border-top: 1px solid var(--color-border, #e2e8f0);
    }
    /* Pin personalizado Stocka en Leaflet */
    .sop-stocka-pin {
      position: relative;
      width: 34px;
      height: 42px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .sop-stocka-pin-pulse {
      position: absolute;
      bottom: 2px;
      left: 50%;
      width: 18px;
      height: 18px;
      margin-left: -9px;
      border-radius: 50%;
      background: rgba(99, 56, 247, 0.34);
      animation: sopPinPulse 2.1s ease-out infinite;
    }
    .sop-stocka-pin.is-emerald .sop-stocka-pin-pulse {
      background: rgba(16, 185, 129, 0.36);
    }
    @keyframes sopPinPulse {
      0% { transform: scale(0.75); opacity: 0.85; }
      100% { transform: scale(2.4); opacity: 0; }
    }
    .sop-stocka-pin-head {
      position: relative;
      z-index: 2;
      width: 30px;
      height: 30px;
      border-radius: 50% 50% 50% 0;
      transform: rotate(-45deg);
      background: linear-gradient(135deg, #5c24ff 0%, #8b5cf6 100%);
      border: 2.5px solid #ffffff;
      box-shadow: 0 6px 14px rgba(92, 36, 255, 0.42);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-top: -8px;
    }
    .sop-stocka-pin.is-emerald .sop-stocka-pin-head {
      background: linear-gradient(135deg, #059669 0%, #10b981 100%);
      box-shadow: 0 6px 14px rgba(16, 185, 129, 0.42);
    }
    .sop-stocka-pin-head i {
      transform: rotate(45deg);
      color: #ffffff;
      font-size: 0.92rem;
    }
    .sop-map-card .leaflet-control-attribution {
      font-size: 9px !important;
      padding: 1px 5px !important;
      background: rgba(255, 255, 255, 0.78) !important;
      border-top-left-radius: 6px;
    }
    [data-theme="dark"] .sop-map-card .leaflet-control-attribution {
      background: rgba(15, 23, 42, 0.78) !important;
      color: #94a3b8 !important;
    }
    [data-theme="dark"] .sop-map-card .leaflet-control-attribution a {
      color: #a5b4fc !important;
    }
    .sop-map-card .leaflet-popup-content-wrapper {
      border-radius: 10px;
      box-shadow: 0 10px 24px rgba(15, 23, 42, 0.16);
      font-family: inherit;
    }
    [data-theme="dark"] .sop-map-card .leaflet-popup-content-wrapper,
    [data-theme="dark"] .sop-map-card .leaflet-popup-tip {
      background: #1e293b;
      color: #f1f5f9;
    }
  `;
  document.head.appendChild(style);
}

function ensureLeafletLoaded() {
  if (typeof window.L !== 'undefined' && typeof window.L.map === 'function') {
    return Promise.resolve(window.L);
  }
  if (_leafletLoadPromise) return _leafletLoadPromise;

  _leafletLoadPromise = new Promise((resolve, reject) => {
    if (!document.getElementById('stocka-leaflet-css')) {
      const link = document.createElement('link');
      link.id = 'stocka-leaflet-css';
      link.rel = 'stylesheet';
      link.href = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(link);
    }

    const existingScript = document.getElementById('stocka-leaflet-js');
    if (existingScript) {
      const waitCheck = setInterval(() => {
        if (window.L && typeof window.L.map === 'function') {
          clearInterval(waitCheck);
          resolve(window.L);
        }
      }, 60);
      setTimeout(() => {
        clearInterval(waitCheck);
        if (window.L && typeof window.L.map === 'function') resolve(window.L);
        else reject(new Error('Leaflet timeout'));
      }, 6000);
      return;
    }

    const script = document.createElement('script');
    script.id = 'stocka-leaflet-js';
    script.src = 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js';
    script.async = true;
    const timer = setTimeout(() => {
      _leafletLoadPromise = null;
      reject(new Error('Leaflet load timeout'));
    }, 6500);
    script.onload = () => {
      clearTimeout(timer);
      if (window.L && typeof window.L.map === 'function') resolve(window.L);
      else {
        _leafletLoadPromise = null;
        reject(new Error('Leaflet unavailable after load'));
      }
    };
    script.onerror = () => {
      clearTimeout(timer);
      _leafletLoadPromise = null;
      reject(new Error('Leaflet script failed'));
    };
    document.head.appendChild(script);
  });

  return _leafletLoadPromise;
}

async function geocodeFreeChileAddress(rawAddress, rawCity) {
  const cleanStreet = cleanStreetForGeocoding(rawAddress);
  const cleanCity = String(rawCity || '').trim();
  const cacheKey = `${normText(cleanStreet)}|${normText(cleanCity)}`;

  const cached = getCachedGeocode(cacheKey);
  if (cached) {
    if (cached.notFound) return null;
    if (isValidChileCoord(cached.lat, cached.lng)) {
      return {
        lat: cached.lat,
        lng: cached.lng,
        precision: cached.precision || 'street',
        sourceLabel: cached.sourceLabel || 'OpenStreetMap',
        displayName: cached.displayName || ''
      };
    }
  }

  // 1. Photon (Komoot) — rápido, sin API key y amigable con CORS
  try {
    const qParts = [cleanStreet, cleanCity, 'Chile'].filter(Boolean).join(', ');
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 3800);
    const res = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(qParts)}&limit=5&lat=-33.45&lon=-70.65`, {
      signal: ctrl.signal
    });
    clearTimeout(to);
    if (res.ok) {
      const json = await res.json();
      const features = Array.isArray(json?.features) ? json.features : [];
      const normCityTarget = normText(cleanCity);
      const best = features.find(f => {
        const p = f?.properties || {};
        const coords = f?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) return false;
        const [lng, lat] = coords;
        if (!isValidChileCoord(lat, lng)) return false;
        if (p.countrycode && String(p.countrycode).toUpperCase() !== 'CL') return false;
        const isStreetLevel = Boolean(p.housenumber || p.street || p.type === 'house' || p.type === 'street');
        if (!isStreetLevel) return false;
        if (normCityTarget) {
          const hitPlace = normText([p.city, p.district, p.county, p.locality, p.state].filter(Boolean).join(' '));
          if (hitPlace && !hitPlace.includes(normCityTarget) && !normCityTarget.includes(normText(p.city || ''))) {
            // Si hay múltiples resultados, preferimos uno que coincida en comuna
            return false;
          }
        }
        return true;
      }) || features.find(f => {
        const p = f?.properties || {};
        const coords = f?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) return false;
        const [lng, lat] = coords;
        if (!isValidChileCoord(lat, lng)) return false;
        if (p.countrycode && String(p.countrycode).toUpperCase() !== 'CL') return false;
        return Boolean(p.housenumber || p.street || p.type === 'house');
      });

      if (best) {
        const [lng, lat] = best.geometry.coordinates;
        const p = best.properties || {};
        const prec = p.housenumber ? 'exact' : 'street';
        const result = {
          lat,
          lng,
          precision: prec,
          sourceLabel: prec === 'exact' ? 'Dirección ubicada (OSM)' : 'Calle ubicada (OSM)',
          displayName: [p.street, p.housenumber, p.city || p.district].filter(Boolean).join(' ')
        };
        writeGeocodeCache(cacheKey, result);
        return result;
      }
    }
  } catch (_) {}

  // 2. Nominatim (OpenStreetMap) búsqueda estructurada en Chile
  try {
    const params = new URLSearchParams({
      format: 'jsonv2',
      countrycodes: 'cl',
      addressdetails: '1',
      limit: '3'
    });
    if (cleanStreet) params.set('street', cleanStreet);
    if (cleanCity) params.set('city', cleanCity);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 4200);
    const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
      headers: { 'Accept-Language': 'es' },
      signal: ctrl.signal
    });
    clearTimeout(to);
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list) && list.length > 0) {
        const streetHit = list.find(item => {
          const lat = parseFloat(item.lat);
          const lng = parseFloat(item.lon);
          if (!isValidChileCoord(lat, lng)) return false;
          const at = String(item.addresstype || item.type || '').toLowerCase();
          return !['city', 'town', 'municipality', 'county', 'state', 'region', 'administrative', 'country'].includes(at);
        });
        if (streetHit) {
          const lat = parseFloat(streetHit.lat);
          const lng = parseFloat(streetHit.lon);
          const hasNum = Boolean(streetHit.address?.house_number);
          const result = {
            lat,
            lng,
            precision: hasNum ? 'exact' : 'street',
            sourceLabel: hasNum ? 'Dirección ubicada (OSM)' : 'Calle ubicada (OSM)',
            displayName: streetHit.display_name || ''
          };
          writeGeocodeCache(cacheKey, result);
          return result;
        }
      }
    }
  } catch (_) {}

  writeGeocodeCache(cacheKey, { notFound: true });
  return null;
}

function getCommuneFallbackCoords(city) {
  const n = normText(city).replace(/,.*$/, '').trim();
  if (!n) return null;
  if (CHILE_COMMUNE_CENTROIDS[n]) {
    const [lat, lng] = CHILE_COMMUNE_CENTROIDS[n];
    return { lat, lng, precision: 'commune', sourceLabel: `Referencia comuna (${city})` };
  }
  const partialKey = Object.keys(CHILE_COMMUNE_CENTROIDS).find(k => n.includes(k) || k.includes(n));
  if (partialKey) {
    const [lat, lng] = CHILE_COMMUNE_CENTROIDS[partialKey];
    return { lat, lng, precision: 'commune', sourceLabel: `Referencia comuna (${city})` };
  }
  return null;
}

function extractOrderDirectCoords(orderData, isRetiro) {
  // 0. Retiro en sucursal Stocka
  if (isRetiro) {
    const sucLow = normText(orderData.sucursal_pickeo || orderData.shipping_address || '');
    const branch = sucLow.includes('reina') ? STOCKA_BRANCHES.lareina : STOCKA_BRANCHES.nunoa;
    return {
      primary: {
        lat: branch.lat,
        lng: branch.lng,
        precision: 'branch',
        sourceLabel: 'Punto de Retiro Stocka',
        popupTitle: branch.title,
        popupAddr: branch.address
      },
      podCoords: null
    };
  }

  // Coordenadas reales de entrega (POD WooDelivery / closed_snapshot)
  const snapShip = orderData.closed_snapshot?.shipment || {};
  const wdRaw = orderData.raw_woodelivery_data || {};
  const podCoords =
    (isValidChileCoord(snapShip.gps_lat, snapShip.gps_lng)
      ? { lat: Number(snapShip.gps_lat), lng: Number(snapShip.gps_lng) }
      : null) ||
    parseCoordPair(wdRaw.completed_coordinates);

  // 1. Coordenadas validadas en Supabase (address_lat / address_lng)
  if (isValidChileCoord(orderData.address_lat, orderData.address_lng)) {
    return {
      primary: {
        lat: Number(orderData.address_lat),
        lng: Number(orderData.address_lng),
        precision: 'exact',
        sourceLabel: 'Ubicación verificada'
      },
      podCoords
    };
  }

  // 2. Coordenadas entregadas por la tienda origen (Shopify / MeLi / Optiroute)
  const shAddr = orderData.raw_shopify_data?.shipping_address;
  if (shAddr && isValidChileCoord(shAddr.latitude, shAddr.longitude)) {
    return {
      primary: {
        lat: Number(shAddr.latitude),
        lng: Number(shAddr.longitude),
        precision: 'exact',
        sourceLabel: 'GPS tienda origen'
      },
      podCoords
    };
  }

  const mlAddr = orderData.raw_meli_data?.receiver_address;
  if (mlAddr && isValidChileCoord(mlAddr.latitude, mlAddr.longitude)) {
    return {
      primary: {
        lat: Number(mlAddr.latitude),
        lng: Number(mlAddr.longitude),
        precision: 'exact',
        sourceLabel: 'GPS Mercado Libre'
      },
      podCoords
    };
  }

  const opRaw = orderData.raw_optiroute_data;
  if (opRaw && isValidChileCoord(opRaw.latitude ?? opRaw.lat, opRaw.longitude ?? opRaw.lng)) {
    return {
      primary: {
        lat: Number(opRaw.latitude ?? opRaw.lat),
        lng: Number(opRaw.longitude ?? opRaw.lng),
        precision: 'exact',
        sourceLabel: 'GPS Optiroute'
      },
      podCoords
    };
  }

  // 3. Si ya fue entregado y tiene GPS de entrega confirmada
  if (podCoords) {
    return {
      primary: {
        lat: podCoords.lat,
        lng: podCoords.lng,
        precision: 'pod',
        sourceLabel: 'GPS entrega confirmada'
      },
      podCoords: null
    };
  }

  return { primary: null, podCoords };
}

function buildGoogleMapsQuery(orderData, isRetiro, resolvedPrimary) {
  if (isRetiro) {
    const sucLow = normText(orderData.sucursal_pickeo || '');
    return sucLow.includes('reina')
      ? 'La Reina, Santiago, Chile'
      : 'Campo de Deportes 405, Ñuñoa, Santiago, Chile';
  }
  if (resolvedPrimary && (resolvedPrimary.precision === 'exact' || resolvedPrimary.precision === 'pod' || resolvedPrimary.precision === 'branch')) {
    return `${resolvedPrimary.lat},${resolvedPrimary.lng}`;
  }
  const street = cleanStreetForGeocoding(orderData.shipping_address || '');
  const city = String(orderData.shipping_city || '').trim();
  return [street || orderData.shipping_address, city, 'Chile'].filter(Boolean).join(', ');
}

function buildExternalLinks(orderData, isRetiro, resolvedPrimary) {
  const gQuery = buildGoogleMapsQuery(orderData, isRetiro, resolvedPrimary);
  const googleUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(gQuery)}`;
  const wazeUrl = (resolvedPrimary && isValidChileCoord(resolvedPrimary.lat, resolvedPrimary.lng) && resolvedPrimary.precision !== 'commune')
    ? `https://waze.com/ul?ll=${resolvedPrimary.lat},${resolvedPrimary.lng}&navigate=yes`
    : `https://waze.com/ul?q=${encodeURIComponent(gQuery)}&navigate=yes`;
  return { googleUrl, wazeUrl, gQuery };
}

export function destroyOrderAddressMap(containerId = null) {
  const keys = containerId ? [containerId] : Array.from(_activeMaps.keys());
  keys.forEach(k => {
    const entry = _activeMaps.get(k);
    if (!entry) return;
    try { if (entry.themeObs) entry.themeObs.disconnect(); } catch (_) {}
    try { if (entry.map && typeof entry.map.remove === 'function') entry.map.remove(); } catch (_) {}
    _activeMaps.delete(k);
  });
}

function renderGoogleEmbedInside(containerId, state) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const entry = _activeMaps.get(containerId);
  if (entry?.map) {
    try { entry.map.remove(); } catch (_) {}
    entry.map = null;
    entry.tileLayer = null;
  }

  const viewport = container.querySelector('.sop-map-viewport');
  const badgeEl = container.querySelector('[data-map-badge]');
  const btnOsm = container.querySelector('[data-map-mode="osm"]');
  const btnGmaps = container.querySelector('[data-map-mode="google"]');
  const footerNote = container.querySelector('[data-map-footer-note]');

  if (btnOsm) btnOsm.classList.remove('is-active');
  if (btnGmaps) btnGmaps.classList.add('is-active');

  if (badgeEl) {
    badgeEl.className = 'sop-map-badge';
    badgeEl.innerHTML = `<i class="ri-map-2-line"></i> ${state.usedFallback ? 'Google Maps (calle exacta)' : 'Google Maps'}`;
  }

  const q = state.googleEmbedQuery || state.gQuery;
  if (viewport) {
    viewport.innerHTML = `
      <iframe
        class="sop-map-iframe"
        loading="lazy"
        referrerpolicy="no-referrer-when-downgrade"
        src="https://maps.google.com/maps?q=${encodeURIComponent(q)}&t=&z=${state.isRetiro ? 16 : 16}&ie=UTF8&iwloc=&output=embed"
        title="Mapa dirección de entrega"
      ></iframe>
    `;
  }
  if (footerNote) {
    footerNote.textContent = state.isRetiro
      ? 'Ubicación del Punto de Retiro Stocka'
      : (state.usedFallback
          ? 'Vista en Google Maps para máxima precisión en esta dirección'
          : 'Dirección ingresada por el comprador');
  }
}

async function renderLeafletInside(containerId, state) {
  const container = document.getElementById(containerId);
  if (!container) return;

  const targetCoord = state.primary || state.communeFallback;
  if (!targetCoord || !isValidChileCoord(targetCoord.lat, targetCoord.lng)) {
    renderGoogleEmbedInside(containerId, state);
    return;
  }

  const viewport = container.querySelector('.sop-map-viewport');
  const badgeEl = container.querySelector('[data-map-badge]');
  const btnOsm = container.querySelector('[data-map-mode="osm"]');
  const btnGmaps = container.querySelector('[data-map-mode="google"]');
  const footerNote = container.querySelector('[data-map-footer-note]');

  let L;
  try {
    L = await ensureLeafletLoaded();
  } catch (_) {
    state.usedFallback = true;
    renderGoogleEmbedInside(containerId, state);
    return;
  }

  if (!document.getElementById(containerId)) return;

  const prev = _activeMaps.get(containerId);
  if (prev?.map) {
    try { prev.map.remove(); } catch (_) {}
  }

  if (btnOsm) btnOsm.classList.add('is-active');
  if (btnGmaps) btnGmaps.classList.remove('is-active');

  const isGreenPin = targetCoord.precision === 'branch' || targetCoord.precision === 'pod' || state.isDelivered;
  const isApprox = targetCoord.precision === 'commune';

  if (badgeEl) {
    badgeEl.className = `sop-map-badge${isGreenPin ? ' is-green' : (isApprox ? ' is-amber' : '')}`;
    const icon = isGreenPin ? 'ri-checkbox-circle-fill' : (isApprox ? 'ri-map-pin-range-line' : 'ri-map-pin-2-fill');
    badgeEl.innerHTML = `<i class="${icon}"></i> ${escMapHtml(targetCoord.sourceLabel || 'Mapa Stocka')}`;
  }

  if (viewport) {
    viewport.innerHTML = `<div class="sop-map-canvas" id="${containerId}-canvas"></div>`;
  }

  const canvasEl = document.getElementById(`${containerId}-canvas`);
  if (!canvasEl) return;

  const zoom = targetCoord.precision === 'commune' ? 13 : (targetCoord.precision === 'street' ? 15 : 16);
  const map = L.map(canvasEl, {
    center: [targetCoord.lat, targetCoord.lng],
    zoom,
    zoomControl: true,
    scrollWheelZoom: false,
    attributionControl: true
  });

  const darkNow = isDarkThemeActive();
  let tileLayer = L.tileLayer(getFreeOsmTileUrl(), {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap'
  }).addTo(map);

  const pinIcon = L.divIcon({
    className: '',
    html: `
      <div class="sop-stocka-pin${isGreenPin ? ' is-emerald' : ''}">
        <span class="sop-stocka-pin-pulse"></span>
        <span class="sop-stocka-pin-head">
          <i class="${targetCoord.precision === 'branch' ? 'ri-store-2-fill' : (isGreenPin ? 'ri-check-line' : 'ri-map-pin-user-fill')}"></i>
        </span>
      </div>
    `,
    iconSize: [34, 42],
    iconAnchor: [17, 36],
    popupAnchor: [0, -34]
  });

  const popupTitle = targetCoord.popupTitle || (state.isRetiro ? 'Punto de Retiro Stocka' : (state.recipientName || 'Dirección de entrega'));
  const popupAddr = targetCoord.popupAddr || state.fullAddressLine;

  const marker = L.marker([targetCoord.lat, targetCoord.lng], { icon: pinIcon }).addTo(map);
  marker.bindPopup(`
    <div style="min-width: 170px; max-width: 240px; line-height: 1.38;">
      <div style="font-weight: 800; font-size: 0.8rem; margin-bottom: 0.18rem;">${escMapHtml(popupTitle)}</div>
      <div style="font-size: 0.74rem; opacity: 0.85;">${escMapHtml(popupAddr)}</div>
    </div>
  `);

  if (isApprox) {
    L.circle([targetCoord.lat, targetCoord.lng], {
      radius: 1400,
      color: '#f59e0b',
      fillColor: '#f59e0b',
      fillOpacity: 0.1,
      weight: 1.5,
      dashArray: '4 4'
    }).addTo(map);
  }

  // Si existe además un pin GPS de entrega real distinto al de destino, mostrarlo en verde
  if (state.podCoords && isValidChileCoord(state.podCoords.lat, state.podCoords.lng)) {
    const distDiff = Math.abs(state.podCoords.lat - targetCoord.lat) + Math.abs(state.podCoords.lng - targetCoord.lng);
    if (distDiff > 0.0004) {
      const podIcon = L.divIcon({
        className: '',
        html: `
          <div class="sop-stocka-pin is-emerald">
            <span class="sop-stocka-pin-pulse"></span>
            <span class="sop-stocka-pin-head"><i class="ri-checkbox-circle-fill"></i></span>
          </div>
        `,
        iconSize: [34, 42],
        iconAnchor: [17, 36],
        popupAnchor: [0, -34]
      });
      L.marker([state.podCoords.lat, state.podCoords.lng], { icon: podIcon })
        .addTo(map)
        .bindPopup(`<div style="font-weight: 700; font-size: 0.76rem; color: #059669;">✓ Punto GPS de entrega confirmada</div>`);
      const group = L.featureGroup([marker, L.marker([state.podCoords.lat, state.podCoords.lng])]);
      map.fitBounds(group.getBounds().pad(0.28), { maxZoom: 16 });
    }
  }

  // Mantener estado de tema sincronizado (el filtro CSS adapta el mapa automáticamente a modo claro/oscuro)
  const themeObs = new MutationObserver(() => {
    const entry = _activeMaps.get(containerId);
    if (!entry) return;
    entry.isDark = isDarkThemeActive();
  });
  try {
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  } catch (_) {}

  _activeMaps.set(containerId, {
    map,
    tileLayer,
    state,
    themeObs,
    isDark: darkNow
  });

  // Asegurar redibujado correcto si el contenedor acaba de montarse
  setTimeout(() => {
    try { map.invalidateSize(); } catch (_) {}
  }, 160);

  if (footerNote) {
    footerNote.textContent = isApprox
      ? 'Referencia por comuna · Cambia a Google Maps para calle exacta'
      : (state.isRetiro
          ? 'Sucursal habilitada para retiro presencial'
          : 'Mapa interactivo · Usa +/- para acercar');
  }
}

export function renderOrderMapShellHtml(containerId, orderData, options = {}) {
  injectOrderMapStyles();
  const isRetiro = Boolean(options.isRetiro);
  const compact = Boolean(options.compact);
  const rawAddr = String(orderData?.shipping_address || '').trim();
  const rawCity = String(orderData?.shipping_city || '').trim();
  const hasAddress = isRetiro || !isPlaceholderAddress(rawAddr) || Boolean(rawCity);

  if (!hasAddress) {
    return `
      <div class="sop-map-card${compact ? ' is-compact' : ''}" id="${escMapHtml(containerId)}">
        <div class="sop-map-topbar">
          <div class="sop-map-title-group">
            <i class="ri-map-pin-line" style="color: var(--color-primary);"></i>
            <span style="font-size: 0.78rem; font-weight: 800; color: var(--color-text-main);">Ubicación de Entrega</span>
          </div>
          <span class="sop-map-badge is-amber"><i class="ri-error-warning-line"></i> Sin dirección</span>
        </div>
        <div style="padding: 1.35rem 1rem; text-align: center; font-size: 0.78rem; color: var(--color-text-muted);">
          <i class="ri-map-2-line" style="font-size: 1.5rem; display: block; opacity: 0.45; margin-bottom: 0.25rem;"></i>
          Este pedido aún no registra una dirección válida para mostrar en el mapa.
        </div>
      </div>
    `;
  }

  const gQuery = buildGoogleMapsQuery(orderData, isRetiro, null);
  const googleUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(gQuery)}`;
  const wazeUrl = `https://waze.com/ul?q=${encodeURIComponent(gQuery)}&navigate=yes`;

  return `
    <div class="sop-map-card${compact ? ' is-compact' : ''}" id="${escMapHtml(containerId)}">
      <div class="sop-map-topbar">
        <div class="sop-map-title-group">
          <i class="${isRetiro ? 'ri-store-2-line' : 'ri-map-pin-2-fill'}" style="color: var(--color-primary); font-size: 0.95rem;"></i>
          <span style="font-size: 0.78rem; font-weight: 800; color: var(--color-text-main);">${isRetiro ? 'Mapa Punto de Retiro' : 'Mapa de Entrega'}</span>
          <span class="sop-map-badge" data-map-badge><i class="ri-loader-4-line spin"></i> Ubicando...</span>
        </div>
        <div class="sop-map-controls">
          <div class="sop-map-toggle" role="group" aria-label="Selector de proveedor de mapa">
            <button type="button" class="sop-map-toggle-btn is-active" data-map-mode="osm" onclick="window.switchOrderMapProvider('${escMapHtml(containerId)}', 'osm')" title="Mapa interactivo Stocka (OpenStreetMap / CartoDB)">
              <i class="ri-compass-3-line"></i> Mapa
            </button>
            <button type="button" class="sop-map-toggle-btn" data-map-mode="google" onclick="window.switchOrderMapProvider('${escMapHtml(containerId)}', 'google')" title="Vista Google Maps">
              <i class="ri-google-fill"></i> Google
            </button>
          </div>
          <a href="${escMapHtml(googleUrl)}" target="_blank" rel="noopener" class="sop-map-ext-link" data-map-gmaps-link title="Abrir dirección en Google Maps">
            <i class="ri-external-link-line"></i> Maps
          </a>
          <a href="${escMapHtml(wazeUrl)}" target="_blank" rel="noopener" class="sop-map-ext-link" data-map-waze-link title="Abrir ruta en Waze">
            <i class="ri-navigation-line"></i> Waze
          </a>
        </div>
      </div>
      <div class="sop-map-viewport">
        <div class="sop-map-loading">
          <i class="ri-map-pin-2-line" style="font-size: 1.5rem; color: var(--color-primary); opacity: 0.75;"></i>
          <span>Ubicando dirección en el mapa...</span>
        </div>
      </div>
      <div class="sop-map-footer">
        <span data-map-footer-note>Resolviendo coordenadas de entrega...</span>
        <span style="font-weight: 600; color: var(--color-text-main); max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${escMapHtml([rawAddr, rawCity].filter(Boolean).join(', '))}">
          ${escMapHtml(isRetiro ? (orderData.sucursal_pickeo || 'Sucursal Ñuñoa') : ([rawAddr, rawCity].filter(Boolean).join(', ') || 'Chile'))}
        </span>
      </div>
    </div>
  `;
}

export async function mountOrderAddressMap(containerId, orderData, options = {}) {
  const container = document.getElementById(containerId);
  if (!container || !orderData) return;

  const isRetiro = Boolean(options.isRetiro);
  const rawAddr = String(orderData.shipping_address || '').trim();
  const rawComp = String(orderData.shipping_complement || '').trim();
  const rawCity = String(orderData.shipping_city || '').trim();
  const hasAddress = isRetiro || !isPlaceholderAddress(rawAddr) || Boolean(rawCity);
  if (!hasAddress) return;

  const mySeq = ++_mapMountSeq;
  destroyOrderAddressMap(containerId);

  const fullAddressLine = isRetiro
    ? (normText(orderData.sucursal_pickeo || '').includes('reina') ? STOCKA_BRANCHES.lareina.address : STOCKA_BRANCHES.nunoa.address)
    : [rawAddr, rawComp, rawCity].filter(Boolean).join(', ');

  const { primary: directPrimary, podCoords } = extractOrderDirectCoords(orderData, isRetiro);
  let resolvedPrimary = directPrimary;
  let usedFallback = false;

  if (!resolvedPrimary && !isPlaceholderAddress(rawAddr)) {
    const geocoded = await geocodeFreeChileAddress(rawAddr, rawCity);
    if (mySeq !== _mapMountSeq || !document.getElementById(containerId)) return;
    if (geocoded) {
      resolvedPrimary = geocoded;
    } else {
      usedFallback = true;
    }
  } else if (!resolvedPrimary) {
    usedFallback = true;
  }

  const communeFallback = !resolvedPrimary ? getCommuneFallbackCoords(rawCity) : null;
  const { googleUrl, wazeUrl, gQuery } = buildExternalLinks(orderData, isRetiro, resolvedPrimary);
  const googleEmbedQuery = isRetiro
    ? gQuery
    : [cleanStreetForGeocoding(rawAddr) || rawAddr, rawCity, 'Chile'].filter(Boolean).join(', ');

  // Actualizar enlaces externos con coordenadas exactas si se resolvieron
  const gLink = container.querySelector('[data-map-gmaps-link]');
  const wLink = container.querySelector('[data-map-waze-link]');
  if (gLink) gLink.href = googleUrl;
  if (wLink) wLink.href = wazeUrl;

  const state = {
    containerId,
    isRetiro,
    isDelivered: Boolean(options.isDelivered),
    recipientName: options.recipientName || orderData.customer_name || '',
    fullAddressLine,
    primary: resolvedPrimary,
    communeFallback,
    podCoords,
    usedFallback,
    gQuery,
    googleEmbedQuery
  };

  _activeMaps.set(containerId, { map: null, tileLayer: null, state, themeObs: null, isDark: isDarkThemeActive() });

  // Si OSM no pudo resolver la calle exacta -> Fallback automático a Google Maps Embed
  if (usedFallback) {
    renderGoogleEmbedInside(containerId, state);
    // Si ni siquiera hay centroide de comuna, deshabilitar el botón OSM
    const btnOsm = container.querySelector('[data-map-mode="osm"]');
    if (btnOsm && !communeFallback) {
      btnOsm.style.display = 'none';
    }
  } else {
    await renderLeafletInside(containerId, state);
  }
}

window.switchOrderMapProvider = function(containerId, mode) {
  const entry = _activeMaps.get(containerId);
  if (!entry || !entry.state) return;
  if (mode === 'google') {
    renderGoogleEmbedInside(containerId, entry.state);
  } else {
    renderLeafletInside(containerId, entry.state);
  }
};

window.mountOrderAddressMap = mountOrderAddressMap;
window.destroyOrderAddressMap = destroyOrderAddressMap;
