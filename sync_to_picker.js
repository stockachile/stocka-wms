/**
 * WMS STOCKA -> PICKER SYSTEM BIDIRECTIONAL SYNC SCRIPT
 * 
 * Este script se puede ejecutar periódicamente (cada 5 minutos) en el servidor del WMS
 * para mantener sincronizados los pedidos que están en preparación y sus estados.
 */

const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const { buildPickerOrderMeta, resolveProductImageForPicker } = require('./services/picker_order_meta');
const { enrichOrdersPickerHistory } = require('./services/picker_history_enrichment');

// 1. Cargar variables de entorno del WMS
const envPath = '.env';
let env = {};
if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, 'utf8');
  content.split('\n').forEach(line => {
    const match = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (match) {
      const key = match[1];
      let value = match[2] || '';
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value.substring(1, value.length - 1);
      }
      env[key] = value.trim();
    }
  });
}

const WMS_URL = env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const WMS_KEY = env.SUPABASE_SERVICE_ROLE_KEY;

// Credenciales del Picker (HPOMYMTECMXUJBXQAWU)
const PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';

if (!WMS_KEY) {
  console.error("❌ Error: SUPABASE_SERVICE_ROLE_KEY no está configurado en el archivo .env");
  process.exit(1);
}

const wmsClient = createClient(WMS_URL, WMS_KEY);
const pickerClient = createClient(PICKER_URL, PICKER_KEY);

async function fetchAllRowsPaginated(buildQuery, pageSize = 1000) {
  const allRows = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    allRows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return allRows;
}

async function fetchAllByInChunks(values, buildChunkQuery, chunkSize = 150, pageSize = 1000) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const allRows = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    const chunk = values.slice(i, i + chunkSize);
    const chunkRows = await fetchAllRowsPaginated(() => buildChunkQuery(chunk), pageSize);
    allRows.push(...chunkRows);
  }
  return allRows;
}

const PICKER_DATE_TOLERANCE_MS = 18 * 60 * 60 * 1000;

function arePickerCommercesCompatible(comA, comB) {
  const a = String(comA || '').trim().toUpperCase();
  const b = String(comB || '').trim().toUpperCase();
  if (!a || !b) return true;
  if (a === b) return true;
  const stripLegal = (s) => s.replace(/\b(LTDA\.?|SPA|S\.?P\.?A\.?|S\.?A\.?|E\.?I\.?R\.?L\.?)\b/gi, '').replace(/[^A-Z0-9]/g, '');
  const na = stripLegal(a);
  const nb = stripLegal(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 4 && (na.startsWith(nb) || nb.startsWith(na));
}

function extractPickerRowTimestampMs(row) {
  if (!row) return 0;
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : 0;
  const updatedMs = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  const rawFechaRetiro = String(row.fecha_retiro || '').trim();
  let retiroMs = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawFechaRetiro)) {
    const rawHoraRetiro = String(row.hora_retiro || '').trim();
    const horaRetPart = /^\d{2}:\d{2}(:\d{2})?$/.test(rawHoraRetiro) ? (rawHoraRetiro.length === 5 ? `${rawHoraRetiro}:00` : rawHoraRetiro) : '12:00:00';
    const parsedRet = new Date(`${rawFechaRetiro}T${horaRetPart}-03:00`).getTime();
    if (!isNaN(parsedRet)) retiroMs = parsedRet;
  }
  const rawFecha = String(row.fecha || '').trim();
  let fechaMs = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawFecha)) {
    const rawHora = String(row.hora || '').trim();
    const horaPart = /^\d{2}:\d{2}(:\d{2})?$/.test(rawHora) ? (rawHora.length === 5 ? `${rawHora}:00` : rawHora) : '12:00:00';
    const parsed = new Date(`${rawFecha}T${horaPart}-03:00`).getTime();
    if (!isNaN(parsed)) fechaMs = parsed;
  }
  if (retiroMs) {
    return Math.max(retiroMs, updatedMs || 0);
  }
  if (fechaMs && createdMs) {
    if (Math.abs(createdMs - fechaMs) > 2 * 24 * 60 * 60 * 1000) return fechaMs;
    return createdMs;
  }
  return updatedMs || createdMs || fechaMs || 0;
}

function isOrderAutoCloseBlockedByAdminReopen(wmsOrder, pickerRowOrMs) {
  if (!wmsOrder || !wmsOrder.admin_reopened_at) return false;
  const reopenedMs = new Date(wmsOrder.admin_reopened_at).getTime();
  if (isNaN(reopenedMs) || reopenedMs <= 0) return false;
  const evtMs = typeof pickerRowOrMs === 'number'
    ? pickerRowOrMs
    : extractPickerRowTimestampMs(pickerRowOrMs);
  return !evtMs || evtMs <= (reopenedMs + 5000);
}

function isPickerRowAfterOrderCreation(wmsOrder, pickerRow) {
  if (!wmsOrder || !pickerRow) return false;
  const ordCreatedMs = wmsOrder.created_at ? new Date(wmsOrder.created_at).getTime() : 0;
  const rowEventMs = extractPickerRowTimestampMs(pickerRow);
  if (ordCreatedMs && rowEventMs && rowEventMs < (ordCreatedMs - PICKER_DATE_TOLERANCE_MS)) {
    return false;
  }
  return true;
}

// Helper para extraer y limpiar atributos válidos de notas en Shopify (omitiendo marketing, píxeles, cookies y metadatos técnicos)
function getValidShopifyNoteAttributesText(noteAttributes) {
  if (!Array.isArray(noteAttributes) || noteAttributes.length === 0) return '';

  const isMarketingOrTechnical = (name, val) => {
    if (!name) return true;
    const n = String(name).trim().toLowerCase();
    const v = String(val == null ? '' : val).trim();
    if (!v) return true;

    // Prefijos típicos de tracking publicitario, píxeles, cookies, analítica y metadatos de pago
    const ignoredPrefixes = [
      'esc_', 'esc__', 'utm_', '_', 'fb', 'gclid', 'ttclid', 'msclkid',
      'ga_', 'google_', 'meta_', 'tiktok_', 'session_', 'visitor_',
      'payment_', 'additional_info_', 'bsure', 'cart_', 'checkout_',
      'url_'
    ];
    if (ignoredPrefixes.some(p => n.startsWith(p))) return true;

    // Nombres exactos de claves técnicas o de seguimiento
    const exactIgnored = new Set([
      'fbc', 'fbp', 'ttp', 'vid', 'country', 'locale', 'host', 'sh', 'sw',
      'tracking', 'pixel', 'affiliate', 'referrer', 'landing_page',
      'cart_token', 'checkout_token', 'device', 'platform', 'user_agent'
    ]);
    if (exactIgnored.has(n)) return true;

    if (n.includes('tracking') || n.includes('pixel') || n.includes('campaign') || n.includes('analytics')) {
      return true;
    }

    // Descartar si el valor es un JSON estructurado o una URL completa
    if (v.startsWith('{') || v.startsWith('[') || v.startsWith('http://') || v.startsWith('https://')) {
      return true;
    }

    // Descartar hashes o tokens alfanuméricos largos sin espacios (IDs de sesión, cookies)
    if (v.length > 30 && !v.includes(' ') && /^[a-zA-Z0-9_.-]+$/.test(v)) {
      return true;
    }

    return false;
  };

  const valid = noteAttributes.filter(a => !isMarketingOrTechnical(a?.name, a?.value));
  return valid.map(a => `${a.name}: ${a.value}`).join(' | ').trim();
}

// Helper para extraer notas del pedido desde los datos crudos o WMS
function getOrderNoteText(order) {
  if (!order) return '';
  if (typeof order.notas === 'string' && order.notas.trim()) return order.notas.trim();
  if (typeof order.observation === 'string' && order.observation.trim()) return order.observation.trim();
  if (typeof order.note === 'string' && order.note.trim()) return order.note.trim();

  // Shopify
  const rawShopify = order.raw_shopify_data;
  if (rawShopify) {
    if (typeof rawShopify.note === 'string' && rawShopify.note.trim()) return rawShopify.note.trim();
    if (typeof rawShopify.notes === 'string' && rawShopify.notes.trim()) return rawShopify.notes.trim();
    if (typeof rawShopify.customer_note === 'string' && rawShopify.customer_note.trim()) return rawShopify.customer_note.trim();
    if (Array.isArray(rawShopify.note_attributes) && rawShopify.note_attributes.length > 0) {
      const noteAttr = getValidShopifyNoteAttributesText(rawShopify.note_attributes);
      if (noteAttr) return noteAttr;
    }
  }

  // WooCommerce
  const rawWoo = order.raw_woocommerce_data;
  if (rawWoo) {
    if (typeof rawWoo.customer_note === 'string' && rawWoo.customer_note.trim()) return rawWoo.customer_note.trim();
    if (typeof rawWoo.note === 'string' && rawWoo.note.trim()) return rawWoo.note.trim();
  }

  // MercadoLibre
  const rawMeli = order.raw_meli_data;
  if (rawMeli) {
    if (typeof rawMeli.note === 'string' && rawMeli.note.trim()) return rawMeli.note.trim();
    if (typeof rawMeli.comments === 'string' && rawMeli.comments.trim()) return rawMeli.comments.trim();
    if (typeof rawMeli.comment === 'string' && rawMeli.comment.trim()) return rawMeli.comment.trim();
    if (typeof rawMeli.notes === 'string' && rawMeli.notes.trim()) return rawMeli.notes.trim();
  }

  // Jumpseller
  const rawJump = order.raw_jumpseller_data;
  if (rawJump) {
    if (typeof rawJump.note === 'string' && rawJump.note.trim()) return rawJump.note.trim();
    if (typeof rawJump.customer_notes === 'string' && rawJump.customer_notes.trim()) return rawJump.customer_notes.trim();
    if (typeof rawJump.notes === 'string' && rawJump.notes.trim()) return rawJump.notes.trim();
  }

  // TiendaNube
  const rawTn = order.raw_tiendanube_data;
  if (rawTn && typeof rawTn.note === 'string' && rawTn.note.trim()) return rawTn.note.trim();

  // Falabella / Paris / Ripley / Walmart
  if (order.raw_falabella_data?.note) return String(order.raw_falabella_data.note).trim();
  if (order.raw_falabella_data?.comments) return String(order.raw_falabella_data.comments).trim();
  if (order.raw_paris_data?.note) return String(order.raw_paris_data.note).trim();
  if (order.raw_paris_data?.comments) return String(order.raw_paris_data.comments).trim();
  if (order.raw_ripley_data?.note) return String(order.raw_ripley_data.note).trim();
  if (order.raw_ripley_data?.comments) return String(order.raw_ripley_data.comments).trim();
  if (order.raw_walmart_data?.note) return String(order.raw_walmart_data.note).trim();

  return '';
}

function stripPickingTagFromObservation(obsStr) {
  return String(obsStr || '')
    .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[\s\S]*?\](?=\s*(?:\||$))\s*(?:\|\s*)?/gi, '')
    .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[^\]]*\]\s*(?:\|\s*)?/gi, '')
    .replace(/(?:\|\s*)?en UN SOLO PAQUETE F[IÍ]SICO[^\]]*\]\s*(?:\|\s*)?/gi, '')
    .replace(/(?:\|\s*)?NO despachar en paquete separado[^\]]*\]\s*(?:\|\s*)?/gi, '')
    .replace(/(?:\|\s*)?separados visualmente por pedido en pantalla[^\]]*\]\s*(?:\|\s*)?/gi, '')
    .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
    .trim();
}

function buildPickerObservation(order, defaultObs, pickingReq) {
  const note = getOrderNoteText(order);
  const def = stripPickingTagFromObservation(defaultObs || '');
  let pickingTag = '';
  const pr = pickingReq || order?._pickingReq;
  if (pr && Array.isArray(pr.items) && pr.items.length > 0) {
    const allChecked = pr.items.every(i => i.checked);
    const allResolved = pr.items.every(i => i.checked || i.discarded);
    const discardedCount = pr.items.filter(i => i.discarded).length;
    if (allChecked) {
      pickingTag = '✅ [SOLICITUD PICKING: COMPLETADA]';
    } else if (allResolved) {
      pickingTag = `⚠️ [SOLICITUD PICKING: REVISADA (${discardedCount} descartadas)]`;
    } else {
      const pending = pr.items.filter(i => !i.checked && !i.discarded).map(i => i.text);
      if (pending.length > 0) {
        pickingTag = `🚨 [SOLICITUD PICKING: ${pending.join('; ')}]`;
      }
    }
  }

  let res = def;
  if (note && res) {
    if (!res.toLowerCase().includes(note.toLowerCase())) {
      res = `${note} | ${res}`;
    }
  } else if (note) {
    res = note;
  }

  if (pickingTag && res) {
    res = `${pickingTag} | ${res}`;
  } else if (pickingTag) {
    res = pickingTag;
  }

  return (res || '').slice(0, 1000);
}

// Helper para resolver el SKU que se envía al Picker en active_orders (concatenación SKU + códigos de barra ajustados a máx. 100 caracteres)
function resolvePickerSku(prod, order, commerceStrict) {
  const MAX_LEN = 100;
  const codes = [];
  const seen = new Set();
  const addCode = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const upper = clean.toUpperCase();
    if (!seen.has(upper)) {
      seen.add(upper);
      codes.push(clean);
    }
  };

  const baseSku = (prod?.sku || order?.sku || '').trim();
  const cbarWms = prod?.barcode_wms && String(prod.barcode_wms).trim();
  const originBarcode = prod?.barcode && String(prod.barcode).trim();
  const sendWms = prod?.send_barcode_wms_to_picker !== false;
  const rawAlt = Array.isArray(prod?.alternate_barcodes)
    ? prod.alternate_barcodes
    : (Array.isArray(prod?.options?.alternate_barcodes) ? prod.options.alternate_barcodes : []);

  if (baseSku) addCode(baseSku);
  if (cbarWms && sendWms) addCode(cbarWms);
  if (originBarcode) addCode(originBarcode);
  rawAlt.forEach(b => addCode(b));

  if (codes.length === 0) return 'SKU-TEMP';
  const joined = codes.join(' | ');
  if (joined.length <= MAX_LEN) return joined;

  const fittingCodes = [];
  let currentLen = 0;
  for (const code of codes) {
    const addedLen = fittingCodes.length === 0 ? code.length : (3 + code.length);
    if (currentLen + addedLen <= MAX_LEN) {
      fittingCodes.push(code);
      currentLen += addedLen;
    } else {
      break;
    }
  }
  return fittingCodes.length > 0
    ? fittingCodes.join(' | ')
    : (codes[0] || 'SKU-TEMP').slice(0, MAX_LEN);
}

// Helper para resolver el código de seguimiento/etiqueta que se envía al Picker en active_orders
function resolveOrderTracking(order) {
  if (!order) return '';
  const ft = order.raw_shopify_data?.wms_forced_tracking;
  if (ft && ft.active && ft.tracking_number && String(ft.tracking_number).trim()) {
    return String(ft.tracking_number).trim();
  }
  const isAlpha = order.operador === 'ALPHA' || order.courier === 'LIGHTDATA' || order.courier === 'CARRIER EXTERNO' || order.courier === 'ALPHA';
  const alphaDid = order.raw_lightdata_data?.did || order.raw_lightdata_data?.id;
  if (isAlpha && alphaDid) {
    return String(alphaDid).trim();
  }

  const trk = String(order.tracking_number || '').trim();
  if (trk && trk.toLowerCase() !== 'no informado' && trk !== order.external_order_number) {
    if (!isAlpha || !trk.startsWith('460')) {
      return trk;
    }
  }

  if (alphaDid) {
    return String(alphaDid).trim();
  }
  // Shopify fulfillments tracking fallback
  if (order.raw_shopify_data?.fulfillments && Array.isArray(order.raw_shopify_data.fulfillments)) {
    for (const f of order.raw_shopify_data.fulfillments) {
      if (f.tracking_number && String(f.tracking_number).trim()) {
        return String(f.tracking_number).trim();
      }
      if (Array.isArray(f.tracking_numbers) && f.tracking_numbers[0] && String(f.tracking_numbers[0]).trim()) {
        return String(f.tracking_numbers[0]).trim();
      }
    }
  }
  // MercadoLibre shipment ID fallback
  if (order.external_platform === 'MercadoLibre' || order.raw_meli_data) {
    const raw = order.raw_meli_data;
    let shipId = null;
    if (Array.isArray(raw)) shipId = raw[0]?.shipping?.id;
    else if (raw?.orders && Array.isArray(raw.orders)) shipId = raw.orders[0]?.shipping?.id;
    else if (raw?.shipping) shipId = raw.shipping?.id;
    if (shipId) return String(shipId).trim();
  }
  // Paris (Cencosud) tracking fallback
  if (order.external_platform === 'Paris' || order.raw_paris_data) {
    const raw = order.raw_paris_data;
    if (raw?.subOrders && Array.isArray(raw.subOrders)) {
      for (const so of raw.subOrders) {
        if (so.trackingNumber && String(so.trackingNumber).trim()) {
          return String(so.trackingNumber).trim();
        }
        if (so.tracking && Array.isArray(so.tracking)) {
          for (const t of so.tracking) {
            const match = (t.comment || '').match(/(?:OT|tracking|gu[ií]a):\s*([A-Za-z0-9_-]+)/i);
            if (match && match[1]) return match[1].trim();
          }
        }
      }
    }
    if (raw?.trackingNumber && String(raw.trackingNumber).trim()) {
      return String(raw.trackingNumber).trim();
    }
  }
  return '';
}

async function syncLocationsBidirectional() {
  try {
    // 1. Obtener todas las ubicaciones de WMS (paginado para soportar >1000 registros)
    const wmsLocs = [];
    const pageSize = 1000;
    for (let from = 0; ; from += pageSize) {
      const { data: page, error: wmsErr } = await wmsClient
        .from('product_locations')
        .select('*')
        .range(from, from + pageSize - 1);
      if (wmsErr) {
        console.warn("⚠️ [SYNC LOCS] Error al consultar product_locations de WMS:", wmsErr.message);
        return;
      }
      if (!page || page.length === 0) break;
      wmsLocs.push(...page);
      if (page.length < pageSize) break;
    }

    // 2. Sincronizar ubicaciones y estado de cajas (abierta / cerrada / inactiva) WMS -> Picker
    if (wmsLocs.length > 0) {
      const toUpsert = wmsLocs.map(l => {
        const rawStatus = String(l.box_status || '').trim().toLowerCase();
        const boxStatus = (rawStatus === 'abierta' || rawStatus === 'cerrada' || rawStatus === 'inactiva')
          ? rawStatus
          : (l.is_zero_stock === true ? 'inactiva' : 'abierta');
        return {
          id: l.id,
          product_id: l.product_id || null,
          sku: l.sku,
          comercio: l.comercio,
          bodega_nombre: l.bodega_nombre,
          zona: l.zona,
          espacio: l.espacio,
          posicion: l.posicion || null,
          stock: Math.max(1, Number(l.stock) || 1),
          is_zero_stock: boxStatus === 'inactiva',
          box_status: boxStatus,
          status_updated_by: l.status_updated_by || null,
          status_updated_at: l.status_updated_at || null,
          created_at: l.created_at,
          updated_at: l.updated_at
        };
      });

      for (let i = 0; i < toUpsert.length; i += 100) {
        const batch = toUpsert.slice(i, i + 100);
        await pickerClient.from('product_locations').upsert(batch, { onConflict: 'id' });
      }

      // 3. Limpiar en Picker registros eliminados en WMS
      try {
        const wmsIdSet = new Set(wmsLocs.map(l => String(l.id)));
        const pickerIds = [];
        for (let from = 0; ; from += pageSize) {
          const { data: pPage, error: pErr } = await pickerClient
            .from('product_locations')
            .select('id')
            .range(from, from + pageSize - 1);
          if (pErr || !pPage || pPage.length === 0) break;
          pPage.forEach(r => pickerIds.push(String(r.id)));
          if (pPage.length < pageSize) break;
        }
        const staleIds = pickerIds.filter(id => !wmsIdSet.has(id));
        if (staleIds.length > 0) {
          for (let i = 0; i < staleIds.length; i += 100) {
            await pickerClient.from('product_locations').delete().in('id', staleIds.slice(i, i + 100));
          }
          console.log(`🧹 [SYNC LOCS] Eliminadas ${staleIds.length} ubicaciones obsoletas en Picker.`);
        }
      } catch (cleanErr) {
        console.warn("⚠️ [SYNC LOCS] Aviso al limpiar ubicaciones eliminadas:", cleanErr.message);
      }

      console.log(`📍 [SYNC LOCS] Sincronizadas ${toUpsert.length} ubicaciones físicas WMS -> Picker.`);
    }
  } catch (err) {
    console.warn("⚠️ [SYNC LOCS] Excepción al sincronizar ubicaciones:", err.message);
  }
}

async function run() {
  console.log(`[${new Date().toISOString()}] Iniciando sincronización bidireccional WMS <-> Picker...`);

  try {
    // 0. Sincronizar catálogo maestro de ubicaciones físicas WMS <-> Picker
    await syncLocationsBidirectional();

    // 0.1 Obtener comercios con lectura estricta obligatoria
    const { data: strictComercios } = await wmsClient
      .from('comercios_adicional_config')
      .select('comercio')
      .eq('picking_match_strict', true);
    const strictComerciosSet = new Set((strictComercios || []).map(c => String(c.comercio).trim().toUpperCase()));

    // 1. Obtener todos los pedidos del WMS en estado "En preparación" (paginado para soportar >1.000 pedidos en picos)
    const wmsOrders = await fetchAllRowsPaginated(() =>
      wmsClient
        .from('orders')
        .select(`
        id,
        created_at,
        external_order_number,
        external_platform,
        origen,
        status,
        payment_status,
        total_value,
        comercio,
        customer_name,
        customer_email,
        customer_phone,
        shipping_address,
        shipping_city,
        shipping_complement,
        shipping_method,
        courier,
        tracking_number,
        categoria_entrega,
        estado_wms,
        admin_reopened_at,
        agenda,
        sucursal_pickeo,
        operador,
        has_picking_request,
        picking_request_status,
        is_consolidated,
        consolidated_into_order_id,
        preparation_priority,
        preparation_priority_reason,
        preparation_priority_at,
        preparation_priority_by,
        picker_alert_active,
        picker_alert_status,
        picker_alert_type,
        picker_alert_summary,
        picker_alert_skus,
        picker_alert_notes,
        picker_alert_by,
        picker_alert_at,
        picker_alert_response,
        picker_alert_response_by,
        picker_alert_response_role,
        picker_alert_response_at,
        picker_alert_id,
        raw_shopify_data,
        raw_woocommerce_data,
        raw_meli_data,
        raw_jumpseller_data,
        raw_tiendanube_data,
        raw_falabella_data,
        raw_paris_data,
        raw_ripley_data,
        raw_walmart_data,
        raw_lightdata_data,
        order_items (quantity, product_id, tag, is_gift, campaign_id, is_picking_request, products(id, comercio, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2, woocommerce_product_id, woocommerce_variation_id, tiendanube_product_id, tiendanube_variant_id, jumpseller_product_id, jumpseller_variant_id, raw_paris_data, raw_falabella_data, raw_jumpseller_data, raw_tiendanube_data, raw_woocommerce_data, raw_meli_data, raw_ripley_data))
      `)
        .eq('estado_wms', 'En preparación')
        .order('created_at', { ascending: true })
    );

    const enrichDaysRaw = parseInt(process.env.ENRICH_DAYS || '', 10);
    const enrichLookbackDays = (!Number.isNaN(enrichDaysRaw) && enrichDaysRaw > 0) ? enrichDaysRaw : 14;

    if (!wmsOrders || wmsOrders.length === 0) {
      console.log("ℹ️ No hay pedidos en estado 'En preparación' en el WMS.");
      await syncPickedRetiroOrdersToEntregado();
      await cleanupClosedOrdersFromPickerActive();
      await enrichOrdersPickerHistory({
        wmsClient,
        pickerClient,
        lookbackDays: enrichLookbackDays,
        logPrefix: '[SYNC PICKER ENRICH]'
      });
      return;
    }

    console.log(`📋 Se encontraron ${wmsOrders.length} pedidos 'En preparación' en WMS.`);

    // 1.1 Cargar pedidos hermanos consolidados que aún no estén en wmsOrders (por ejemplo, secundarios o principales vinculados)
    const allOrdersById = new Map();
    wmsOrders.forEach(o => { if (o && o.id) allOrdersById.set(String(o.id), o); });

    const extraConsolidatedIdsToFetch = new Set();
    const consolidatedPrimaryIds = new Set();
    wmsOrders.forEach(o => {
      const rawShop = (o.raw_shopify_data && typeof o.raw_shopify_data === 'object') ? o.raw_shopify_data : {};
      const intoId = o.consolidated_into_order_id || rawShop._consolidated_into_order_id || null;
      const childIds = Array.isArray(rawShop._consolidated_children_ids) ? rawShop._consolidated_children_ids : [];
      const isCons = Boolean(o.is_consolidated === true || rawShop._is_consolidated === true || intoId || childIds.length > 0);
      if (!isCons) return;
      if (intoId && String(intoId) !== String(o.id)) {
        consolidatedPrimaryIds.add(String(intoId));
        if (!allOrdersById.has(String(intoId))) extraConsolidatedIdsToFetch.add(String(intoId));
      } else {
        consolidatedPrimaryIds.add(String(o.id));
        childIds.forEach(cid => {
          if (cid && !allOrdersById.has(String(cid))) extraConsolidatedIdsToFetch.add(String(cid));
        });
      }
    });

    if (consolidatedPrimaryIds.size > 0 || extraConsolidatedIdsToFetch.size > 0) {
      try {
        const pIdList = Array.from(consolidatedPrimaryIds);
        const extraIdList = Array.from(extraConsolidatedIdsToFetch);
        const orFilters = [];
        if (pIdList.length > 0) orFilters.push(`consolidated_into_order_id.in.(${pIdList.join(',')})`);
        if (extraIdList.length > 0) orFilters.push(`id.in.(${extraIdList.join(',')})`);
        if (orFilters.length > 0) {
          const { data: extraConsOrders } = await wmsClient
            .from('orders')
            .select(`
              id, created_at, external_order_number, external_platform, origen, status, payment_status, total_value,
              comercio, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement,
              shipping_method, courier, tracking_number, categoria_entrega, estado_wms, admin_reopened_at, agenda, sucursal_pickeo, operador,
              has_picking_request, picking_request_status, is_consolidated, consolidated_into_order_id,
              preparation_priority, preparation_priority_reason, preparation_priority_at, preparation_priority_by,
              picker_alert_active, picker_alert_status, picker_alert_type, picker_alert_summary, picker_alert_skus,
              picker_alert_notes, picker_alert_by, picker_alert_at, picker_alert_response, picker_alert_response_by,
              picker_alert_response_role, picker_alert_response_at, picker_alert_id,
              raw_shopify_data, raw_woocommerce_data, raw_meli_data, raw_jumpseller_data, raw_tiendanube_data,
              raw_falabella_data, raw_paris_data, raw_ripley_data, raw_walmart_data, raw_lightdata_data,
              order_items (quantity, product_id, tag, is_gift, campaign_id, is_picking_request, products(id, comercio, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2, woocommerce_product_id, woocommerce_variation_id, tiendanube_product_id, tiendanube_variant_id, jumpseller_product_id, jumpseller_variant_id, raw_paris_data, raw_falabella_data, raw_jumpseller_data, raw_tiendanube_data, raw_woocommerce_data, raw_meli_data, raw_ripley_data))
            `)
            .or(orFilters.join(','));
          (extraConsOrders || []).forEach(eo => {
            if (eo && eo.id && !allOrdersById.has(String(eo.id))) {
              allOrdersById.set(String(eo.id), eo);
            }
          });
        }
      } catch (consFetchErr) {
        console.warn('⚠️ Aviso cargando órdenes consolidadas complementarias en sync_to_picker:', consFetchErr.message);
      }
    }

    function resolveSyncConsolidatedGroup(order) {
      if (!order || !order.id) {
        return { isConsolidated: false, role: 'none', primaryOrder: order, secondaryOrders: [], allOrders: order ? [order] : [] };
      }
      const raw = (order.raw_shopify_data && typeof order.raw_shopify_data === 'object') ? order.raw_shopify_data : {};
      const intoId = order.consolidated_into_order_id || raw._consolidated_into_order_id || null;
      const isSecondary = Boolean((intoId && String(intoId) !== String(order.id)) || raw._consolidation_role === 'secondary');

      let primaryOrder = isSecondary ? (allOrdersById.get(String(intoId)) || null) : order;
      if (!primaryOrder) {
        return {
          isConsolidated: Boolean(isSecondary || order.is_consolidated || raw._is_consolidated),
          role: isSecondary ? 'secondary' : 'none',
          primaryOrder: isSecondary ? null : order,
          secondaryOrders: [],
          allOrders: [order]
        };
      }

      const pRaw = (primaryOrder.raw_shopify_data && typeof primaryOrder.raw_shopify_data === 'object') ? primaryOrder.raw_shopify_data : {};
      const childIdSet = new Set((Array.isArray(pRaw._consolidated_children_ids) ? pRaw._consolidated_children_ids : []).map(id => String(id)));

      for (const candidate of allOrdersById.values()) {
        if (!candidate || !candidate.id || String(candidate.id) === String(primaryOrder.id)) continue;
        const cRaw = (candidate.raw_shopify_data && typeof candidate.raw_shopify_data === 'object') ? candidate.raw_shopify_data : {};
        const cInto = candidate.consolidated_into_order_id || cRaw._consolidated_into_order_id || null;
        if (cInto && String(cInto) === String(primaryOrder.id)) {
          childIdSet.add(String(candidate.id));
        }
      }

      const secondaryOrders = Array.from(childIdSet)
        .map(cid => allOrdersById.get(String(cid)))
        .filter(Boolean)
        .sort((a, b) => String(a.external_order_number || a.id || '').localeCompare(String(b.external_order_number || b.id || ''), undefined, { numeric: true }));

      const isCons = Boolean(isSecondary || secondaryOrders.length > 0 || primaryOrder.is_consolidated === true || pRaw._is_consolidated === true);
      const allGroupOrders = [primaryOrder, ...secondaryOrders];
      if (isCons && allGroupOrders.length > 1) {
        primaryOrder._consolidated_folios = allGroupOrders.map(o => '#' + String(o.external_order_number || o.id || '').replace(/^#/, '').trim());
        if (!primaryOrder.preparation_priority) {
          const prioSub = secondaryOrders.find(o => o && o.preparation_priority === true);
          if (prioSub) {
            primaryOrder.preparation_priority = true;
            primaryOrder.preparation_priority_reason = prioSub.preparation_priority_reason || null;
            primaryOrder.preparation_priority_at = prioSub.preparation_priority_at || null;
            primaryOrder.preparation_priority_by = prioSub.preparation_priority_by || null;
          }
        }
      }

      return {
        isConsolidated: isCons,
        role: isSecondary ? 'secondary' : (isCons ? 'primary' : 'none'),
        primaryOrder,
        secondaryOrders,
        allOrders: allGroupOrders
      };
    }

    // Cargar solicitudes especiales de picking para los pedidos en preparación (y sus hermanos consolidados)
    const orderIds = Array.from(allOrdersById.keys()).filter(Boolean);
    const pickingReqsMap = new Map();
    if (orderIds.length > 0) {
      try {
        const { data: pReqs } = await wmsClient
          .from('order_picking_requests')
          .select('*')
          .in('order_id', orderIds);
        if (pReqs && Array.isArray(pReqs)) {
          pReqs.forEach(pr => {
            pickingReqsMap.set(pr.order_id, pr);
            if (pr.external_order_number) {
              const cleanP = String(pr.external_order_number).replace(/^#/, '').trim().toUpperCase();
              pickingReqsMap.set(cleanP, pr);
            }
          });
        }
      } catch (prErr) {
        console.warn('Error cargando solicitudes de picking en sync_to_picker:', prErr.message);
      }
    }

    // 2. Obtener todas las órdenes activas en el Picker para cruzar y comparar (normalizando # y sin #)
    const orderNumbersSet = new Set();
    Array.from(allOrdersById.values()).forEach(o => {
      const raw = String(o.external_order_number || o.id).trim();
      if (!raw) return;
      orderNumbersSet.add(raw);
      orderNumbersSet.add('#' + raw.replace(/^#/, ''));
      orderNumbersSet.add(raw.replace(/^#/, ''));
      const withoutLetters = raw.replace(/\D/g, '');
      if (withoutLetters && withoutLetters.length >= 8) {
        orderNumbersSet.add(withoutLetters);
        orderNumbersSet.add('#' + withoutLetters);
      }
    });
    const orderNumbers = Array.from(orderNumbersSet);

    const pickerActiveOrders = await fetchAllByInChunks(
      orderNumbers,
      (chunk) => pickerClient
        .from('active_orders')
        .select('*')
        .in('order_number', chunk)
        .order('id', { ascending: true }),
      150,
      1000
    );

    // 2.0.1 Consultar logs de completado en Picker en masa para estos pedidos (paginado por chunks)
    const completedStatuses = ['Completado', 'COMPLETADO', 'Completado-Asistido', 'Listo para retiro', 'LISTO PARA RETIRO', 'Retirado', 'RETIRADO'];
    let pickerCompletedLogs = [];
    let pLogsErr = null;
    try {
      pickerCompletedLogs = await fetchAllByInChunks(
        orderNumbers,
        (chunk) => pickerClient
          .from('history_logs')
          .select('pedido, estado, comentarios, picker, scanned_label, sucursal, items_summary, fecha, hora, created_at')
          .in('pedido', chunk)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false }),
        150,
        1000
      );
      pickerCompletedLogs.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    } catch (errLogs) {
      pLogsErr = errLogs;
      console.warn('⚠️ Aviso consultando history_logs en sync_to_picker:', errLogs.message);
    }

    const completedLogsByOrderMap = new Map();
    const allLogsByOrderMap = new Map();
    if (!pLogsErr && pickerCompletedLogs) {
      pickerCompletedLogs.forEach(log => {
        const pNorm = String(log.pedido || '').replace(/^#/, '').trim().toUpperCase();
        if (!allLogsByOrderMap.has(pNorm)) allLogsByOrderMap.set(pNorm, []);
        if (allLogsByOrderMap.get(pNorm).length < 25) {
          allLogsByOrderMap.get(pNorm).push(log);
        }
        if (completedStatuses.includes(log.estado)) {
          if (!completedLogsByOrderMap.has(pNorm)) completedLogsByOrderMap.set(pNorm, []);
          completedLogsByOrderMap.get(pNorm).push(log);
        }
      });
    }

    // 2.1 Cargar ubicaciones físicas e imágenes de respaldo (synced_products) de los productos de estos pedidos (incluyendo consolidados)
    const skusInOrders = new Set();
    const rawSkusInOrders = new Set();
    Array.from(allOrdersById.values()).forEach(o => {
      (o.order_items || []).forEach(oi => {
        if (oi.products?.sku) {
          skusInOrders.add(String(oi.products.sku).trim().toUpperCase());
          rawSkusInOrders.add(String(oi.products.sku).trim());
        }
      });
    });

    const syncedImagesMap = new Map();
    if (rawSkusInOrders.size > 0) {
      try {
        const skuArr = Array.from(rawSkusInOrders);
        for (let i = 0; i < skuArr.length; i += 200) {
          const batchSkus = skuArr.slice(i, i + 200);
          const { data: spImgs } = await wmsClient
            .from('synced_products')
            .select('comercio, sku, image_url')
            .in('sku', batchSkus)
            .not('image_url', 'is', null);
          (spImgs || []).forEach(sp => {
            const img = String(sp.image_url || '').trim();
            const sUp = String(sp.sku || '').trim().toUpperCase();
            const cUp = String(sp.comercio || '').trim().toUpperCase();
            if (img && sUp) {
              if (cUp && !syncedImagesMap.has(`${cUp}__${sUp}`)) syncedImagesMap.set(`${cUp}__${sUp}`, img);
              if (!syncedImagesMap.has(sUp)) syncedImagesMap.set(sUp, img);
            }
          });
        }
      } catch (spErr) {
        console.warn("⚠️ Aviso cargando imágenes de synced_products:", spErr.message);
      }
    }

    const locationsBySku = {};
    if (skusInOrders.size > 0) {
      try {
        let { data: locs, error: locErr } = await wmsClient
          .from('product_locations')
          .select('*')
          .in('sku', Array.from(skusInOrders));

        if (locErr || !locs || locs.length === 0) {
          const { data: pLocs } = await pickerClient
            .from('product_locations')
            .select('*')
            .in('sku', Array.from(skusInOrders));
          if (pLocs) locs = pLocs;
        }

        if (locs) {
          locs.forEach(l => {
            const s = String(l.sku || '').trim().toUpperCase();
            if (!locationsBySku[s]) locationsBySku[s] = [];
            locationsBySku[s].push(l);
          });
        }
      } catch (err) {
        console.warn("⚠️ Aviso al consultar ubicaciones físicas para sync:", err.message);
      }
    }

    function resolvePickerItemLocation(sku, sucursal) {
      const s = String(sku || '').trim().toUpperCase();
      const allLocs = locationsBySku[s] || [];
      if (allLocs.length === 0) {
        return { location_info: '', locations_json: null };
      }

      const clean = str => String(str || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
      const sucursalClean = clean(sucursal);

      const keywords = ['nunoa', 'lareina', 'recoleta', 'central', 'pudahuel', 'sanbernardo', 'vitacura'];
      const matchBodega = (locBodega) => {
        const lbClean = clean(locBodega);
        for (const kw of keywords) {
          if (sucursalClean.includes(kw) && lbClean.includes(kw)) return true;
        }
        return sucursalClean === lbClean || sucursalClean.includes(lbClean) || lbClean.includes(sucursalClean);
      };

      const normStatus = (loc) => {
        const raw = String(loc?.box_status || '').trim().toLowerCase();
        if (raw === 'abierta' || raw === 'cerrada' || raw === 'inactiva') return raw;
        return loc?.is_zero_stock === true ? 'inactiva' : 'abierta';
      };
      const sortActive = (arr) => {
        const rank = { abierta: 0, cerrada: 1, inactiva: 2 };
        return [...arr]
          .filter(l => normStatus(l) !== 'inactiva')
          .sort((a, b) => (rank[normStatus(a)] ?? 0) - (rank[normStatus(b)] ?? 0));
      };

      const inBranchAll = allLocs.filter(l => matchBodega(l.bodega_nombre));
      const inBranch = sortActive(inBranchAll);
      const anyActive = sortActive(allLocs);

      let locationInfo = '';
      if (inBranch.length > 0) {
        const loc = inBranch[0];
        const pos = loc.posicion ? ` > ${loc.posicion}` : '';
        const closedTag = normStatus(loc) === 'cerrada' ? ' [Cerrada]' : '';
        locationInfo = `${loc.zona} > ${loc.espacio}${pos}${closedTag}`;
        if (inBranch.length > 1) {
          locationInfo += ` (+${inBranch.length - 1} más)`;
        }
      } else if (inBranchAll.length === 0 && anyActive.length > 0) {
        const first = anyActive[0];
        const pos = first.posicion ? ` > ${first.posicion}` : '';
        const bShort = String(first.bodega_nombre || '').replace(/^(Matriz|CDD|Bodega)\s*/i, '');
        locationInfo = `${first.zona} > ${first.espacio}${pos} (${bShort})`;
        if (anyActive.length > 1) {
          locationInfo += ` (+${anyActive.length - 1})`;
        }
      }

      return {
        location_info: locationInfo,
        locations_json: allLocs
      };
    }

    function getPickableOrderItems(orderItems) {
      const allPhysical = (orderItems || []).filter(oi => !oi.products?.is_virtual);
      const nonPicking = allPhysical.filter(oi => !oi.is_picking_request);
      return nonPicking.length > 0 ? nonPicking : allPhysical;
    }

    function getConsolidatedPickableEntries(order, consGroup) {
      if (consGroup && consGroup.isConsolidated && consGroup.role === 'primary' && consGroup.secondaryOrders && consGroup.secondaryOrders.length > 0) {
        const groupOrders = consGroup.allOrders;
        const totalOrders = groupOrders.length;
        const entries = [];
        groupOrders.forEach((subOrd, idx) => {
          const cleanSubFolio = String(subOrd.external_order_number || subOrd.id || '').replace(/^#/, '').trim();
          const roleTag = idx === 0 ? 'PRINCIPAL' : 'CONSOLIDADO';
          const iconPrefix = idx === 0 ? '📦' : '🔗';
          const headerPrefix = `${iconPrefix} [PEDIDO ${idx + 1}/${totalOrders} · #${cleanSubFolio} ${roleTag}] `;
          getPickableOrderItems(subOrd.order_items).forEach(oi => {
            entries.push({ oi, subOrder: subOrd, subIdx: idx, totalOrders, headerPrefix });
          });
        });
        return entries;
      }
      return getPickableOrderItems(order.order_items).map(oi => ({
        oi,
        subOrder: order,
        subIdx: 0,
        totalOrders: 1,
        headerPrefix: ''
      }));
    }

    function getConsolidatedAllOrderItems(order, consGroup) {
      if (consGroup && consGroup.isConsolidated && consGroup.role === 'primary' && consGroup.secondaryOrders && consGroup.secondaryOrders.length > 0) {
        const all = [];
        consGroup.allOrders.forEach(subOrd => {
          (subOrd.order_items || []).forEach(oi => all.push(oi));
        });
        return all;
      }
      return order.order_items || [];
    }

    function mergeCampaignPickingRequests(orderItems, baseItems) {
      const pickingReqItems = (orderItems || []).filter(oi => oi.is_picking_request);
      const merged = Array.isArray(baseItems) ? [...baseItems] : [];
      pickingReqItems.forEach(pri => {
        const pSku = pri.products?.sku || '-';
        const pName = pri.products?.name || pSku;
        const pQty = parseInt(pri.quantity, 10) || 1;
        const reqId = pri.campaign_id ? `campaign_${pri.campaign_id}` : `item_req_${pri.product_id || pSku}`;
        const idx = merged.findIndex(r => r && (r.id === reqId || (pri.campaign_id && String(r.campaign_id) === String(pri.campaign_id))));
        const textVal = `🎁 [Campaña] Incluir ${pQty}x ${pName} (SKU: ${pSku})`;
        if (idx === -1) {
          merged.push({
            id: reqId,
            text: textVal,
            checked: false,
            checked_at: null,
            checked_by: null,
            is_campaign: true,
            campaign_id: pri.campaign_id || null,
            gift_sku: pSku,
            quantity: pQty
          });
        } else if (merged[idx].quantity !== pQty) {
          merged[idx] = {
            ...merged[idx],
            quantity: pQty,
            text: merged[idx].text ? merged[idx].text.replace(/Incluir\s+\d+x/i, `Incluir ${pQty}x`) : textVal
          };
        }
      });
      return merged;
    }

    for (const wmsOrder of wmsOrders) {
      const orderNo = String(wmsOrder.external_order_number || wmsOrder.id);
      const cleanOrderNo = orderNo.replace(/^#/, '').trim().toUpperCase();
      const consGroup = resolveSyncConsolidatedGroup(wmsOrder);
      const targetGroupOrderIds = (consGroup.isConsolidated && consGroup.allOrders && consGroup.allOrders.length > 1)
        ? consGroup.allOrders.map(o => o.id).filter(Boolean)
        : [wmsOrder.id];

      const pickerItemsForOrder = (pickerActiveOrders || []).filter(item => {
        if (!arePickerCommercesCompatible(wmsOrder.comercio, item.comercio)) return false;
        if (!isPickerRowAfterOrderCreation(wmsOrder, item)) return false;
        const pNo = String(item.order_number || '').replace(/^#/, '').trim().toUpperCase();
        if (pNo === cleanOrderNo) return true;
        const pCleanDigits = pNo.replace(/\D/g, '');
        const wmsCleanDigits = cleanOrderNo.replace(/\D/g, '');
        return Boolean(wmsCleanDigits && pCleanDigits && wmsCleanDigits.length >= 8 && pCleanDigits === wmsCleanDigits);
      });

      // Si es un Pedido Secundario Consolidado, sus productos van unificados dentro del Pedido Principal:
      // eliminar cualquier fila suelta del secundario en active_orders y no reinsertarlo por separado.
      if (consGroup.isConsolidated && consGroup.role === 'secondary') {
        if (pickerItemsForOrder.length > 0) {
          const secRowIds = pickerItemsForOrder.map(it => it.id).filter(Boolean);
          if (secRowIds.length > 0) {
            console.log(`🧹 [SYNC PICKER] Retirando ${secRowIds.length} fila(s) suelta(s) del pedido secundario consolidado ${orderNo} en active_orders...`);
            await pickerClient.from('active_orders').delete().in('id', secRowIds);
          }
        }
        continue;
      }

      // Si es un Pedido Principal Consolidado, limpiar cualquier fila suelta de sus secundarios en active_orders
      if (consGroup.isConsolidated && consGroup.role === 'primary' && consGroup.secondaryOrders.length > 0) {
        for (const secOrd of consGroup.secondaryOrders) {
          const secCleanNo = String(secOrd.external_order_number || secOrd.id || '').replace(/^#/, '').trim().toUpperCase();
          if (!secCleanNo) continue;
          const staleSecRows = (pickerActiveOrders || []).filter(item => {
            if (!arePickerCommercesCompatible(secOrd.comercio || wmsOrder.comercio, item.comercio)) return false;
            const pNo = String(item.order_number || '').replace(/^#/, '').trim().toUpperCase();
            return pNo === secCleanNo;
          });
          const staleSecIds = staleSecRows.map(r => r.id).filter(Boolean);
          if (staleSecIds.length > 0) {
            console.log(`🧹 [SYNC PICKER] Limpiando ${staleSecIds.length} fila(s) suelta(s) del secundario #${secCleanNo} (consolidado en #${cleanOrderNo})...`);
            await pickerClient.from('active_orders').delete().in('id', staleSecIds);
          }
        }
      }

      // Registrar en Punto de Retiro (WMS y Picker) si la agenda es retiro
      if (wmsOrder.agenda && wmsOrder.agenda.trim().toUpperCase() === 'RETIRO') {
        await registerPickupIfNeeded(wmsOrder);
      }

      const opUpper = String(wmsOrder.operador || '').toUpperCase().trim();
      const curUpper = String(wmsOrder.courier || '').toUpperCase().trim();
      const shipMethodUpper = String(wmsOrder.shipping_method || '').toUpperCase().trim();
      const agendaUpper = String(wmsOrder.agenda || '').toUpperCase().trim();

      const isStk = agendaUpper === 'STK';
      const isRetiro = agendaUpper === 'RETIRO' || String(wmsOrder.categoria_entrega || '').toUpperCase().trim() === 'RETIRO';
      const isBodegaCompra = agendaUpper === 'COMPRA EN BODEGA';
      const isPorPagar = opUpper.includes('POR PAGAR') || curUpper.includes('POR PAGAR') || shipMethodUpper.includes('POR PAGAR');
      const isSucursal = opUpper.includes('SUCURSAL') || curUpper.includes('SUCURSAL');

      const resolvedTrack = isRetiro ? null : resolveOrderTracking(wmsOrder);

      // Backfill tracking_number en WMS si se resolvió desde raw_shopify_data (NUNCA para pedidos RETIRO)
      if (!isRetiro && resolvedTrack && (!wmsOrder.tracking_number || String(wmsOrder.tracking_number).trim().toLowerCase() === 'no informado')) {
        wmsClient.from('orders').update({ tracking_number: resolvedTrack }).eq('id', wmsOrder.id).then(() => {}).catch(() => {});
        wmsOrder.tracking_number = resolvedTrack;
      }

      let cleanTracking = '';
      if (isStk) {
        cleanTracking = String(orderNo).replace(/[^a-zA-Z0-9]/g, '') || orderNo;
      } else if (isRetiro) {
        cleanTracking = String(orderNo).replace(/[^a-zA-Z0-9]/g, '');
      } else if (isPorPagar) {
        cleanTracking = resolvedTrack || '-';
      } else if (isBodegaCompra || isSucursal) {
        cleanTracking = resolvedTrack || String(orderNo).replace(/[^a-zA-Z0-9]/g, '') || '-';
      } else {
        cleanTracking = resolvedTrack || (String(orderNo).replace(/[^a-zA-Z0-9]/g, '') || orderNo);
      }

      const isCourier = !isStk && !isRetiro && !isPorPagar && !isBodegaCompra && !isSucursal;

      if (pickerItemsForOrder.length > 0) {
        // 0.0 Auto-saneamiento silencioso ante inserciones duplicadas por condición de carrera (múltiples lotes created_at donde sum(quantity) > totu)
        const expectedTotu = parseInt(pickerItemsForOrder[0].totu, 10) || 0;
        const currentSumQty = pickerItemsForOrder.reduce((s, it) => s + (parseInt(it.quantity, 10) || 0), 0);
        if (expectedTotu > 0 && currentSumQty > expectedTotu && currentSumQty % expectedTotu === 0) {
          const byCreatedAt = new Map();
          pickerItemsForOrder.forEach(it => {
            const ts = String(it.created_at || '');
            if (!byCreatedAt.has(ts)) byCreatedAt.set(ts, []);
            byCreatedAt.get(ts).push(it);
          });
          if (byCreatedAt.size > 1) {
            const batches = Array.from(byCreatedAt.values()).sort((a, b) => (Number(a[0]?.id) || 0) - (Number(b[0]?.id) || 0));
            const validBatches = batches.filter(b => b.reduce((s, it) => s + (parseInt(it.quantity, 10) || 0), 0) === expectedTotu);
            if (validBatches.length > 0) {
              const keepBatch = validBatches[validBatches.length - 1];
              const keepIdSet = new Set(keepBatch.map(it => it.id));
              const dupIds = pickerItemsForOrder.filter(it => !keepIdSet.has(it.id)).map(it => it.id).filter(Boolean);
              if (dupIds.length > 0) {
                console.log(`🧹 [SYNC PICKER] Auto-corrigiendo ${dupIds.length} fila(s) duplicada(s) por carrera en active_orders para ${orderNo} (totu=${expectedTotu})...`);
                await pickerClient.from('active_orders').delete().in('id', dupIds);
                pickerItemsForOrder.splice(0, pickerItemsForOrder.length, ...keepBatch);
              }
            }
          }
        }

        const firstAct = pickerItemsForOrder[0];
        const currentPickerTrack = String(firstAct.tracking || '').trim();

        // 0. Si el pedido ya figura como COMPLETADO en active_orders o en history_logs (validando fecha >= creación y fecha >= ingreso activo), sincronizar a 'Pickeado' de inmediato
        const isCompletedInActive = completedStatuses.includes(firstAct.sheet_status) ||
          pickerItemsForOrder.some(it => completedStatuses.includes(it.sheet_status));
        const newestActiveMs = pickerItemsForOrder.reduce((mx, it) => Math.max(mx, extractPickerRowTimestampMs(it)), 0);
        const validOrderLogs = (allLogsByOrderMap.get(cleanOrderNo) || []).filter(l => isPickerRowAfterOrderCreation(wmsOrder, l));
        const matchedLog = (completedLogsByOrderMap.get(cleanOrderNo) || []).find(l => {
          if (!isPickerRowAfterOrderCreation(wmsOrder, l)) return false;
          const logMs = extractPickerRowTimestampMs(l);
          if (!isCompletedInActive && newestActiveMs && logMs && logMs < newestActiveMs - 60000) return false;
          return true;
        }) || null;
        const isCompletedInHistory = Boolean(matchedLog);

        if (isCompletedInActive || isCompletedInHistory) {
          const finalStatus = (matchedLog && matchedLog.estado) || firstAct.sheet_status || 'Completado';
          const finalOp = (matchedLog && matchedLog.picker) || firstAct.operator || null;
          const isRetirado = String(finalStatus || '').trim().toUpperCase() === 'RETIRADO';
          if (isRetirado && isOrderAutoCloseBlockedByAdminReopen(wmsOrder, matchedLog || firstAct)) {
            console.log(`🛡️ [REAPERTURA ADMIN] Pedido ${orderNo} fue reabierto manualmente el ${wmsOrder.admin_reopened_at}; omitiendo auto-cierre por evento anterior (${finalStatus}).`);
            continue;
          }
          const targetWmsState = isRetirado ? 'Entregado' : (isRetiro ? 'Listo para retiro' : 'Pickeado');
          const targetInternalStatus = isRetirado ? 'retirado' : (isRetiro ? 'listo para retiro' : 'preparado');
          const scLabel = (matchedLog && matchedLog.scanned_label) || firstAct.scanned_label || null;
          const nowIso = new Date().toISOString();
          const orderHistoryLogs = validOrderLogs.length > 0 ? validOrderLogs : (matchedLog ? [matchedLog] : []);
          const pickedAtMs = matchedLog ? extractPickerRowTimestampMs(matchedLog) : extractPickerRowTimestampMs(firstAct);
          const pickedAtIso = pickedAtMs > 0 ? new Date(pickedAtMs).toISOString() : nowIso;
          const pickerHistorySnapshot = {
            status: finalStatus,
            operator: finalOp,
            sucursal: (matchedLog && matchedLog.sucursal) || firstAct.sucursal || wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa',
            picked_at: pickedAtIso,
            scanned_label: scLabel,
            items_summary: (matchedLog && matchedLog.items_summary) || null,
            observation: firstAct.observation || (matchedLog && matchedLog.comentarios) || null,
            logs: orderHistoryLogs,
            history_logs: orderHistoryLogs,
            synced_at: nowIso
          };
          console.log(`🎉 [SYNC PICKER] Pedido ${orderNo} completado en Picker (${finalStatus}). Sincronizando WMS (${targetGroupOrderIds.length} pedido(s)) a '${targetWmsState}'...`);

          try {
            const completedPayload = {
              estado_wms: targetWmsState,
              status: targetInternalStatus,
              picker_status: finalStatus,
              picker_operator: finalOp,
              picker_last_synced_at: pickedAtIso,
              picker_history_snapshot: pickerHistorySnapshot,
              picking_request_status: 'completada',
              ...(wmsOrder.picker_alert_active ? { picker_alert_active: false, picker_alert_status: 'resuelta' } : {})
            };
            if (isRetirado) {
              completedPayload.stock_descontado = true;
              completedPayload.delivered_at = nowIso;
              completedPayload.closed_at = nowIso;
              completedPayload.closed_by_automation = 'auto-pickup-retirado-to-entregado';
            } else if (isRetiro) {
              completedPayload.stock_descontado = true;
              completedPayload.ready_for_pickup_at = nowIso;
            }
            if (scLabel) completedPayload.picker_scanned_label = scLabel;

            const res = await wmsClient.from('orders').update(completedPayload).in('id', targetGroupOrderIds);
            if (res.error) throw res.error;
          } catch (updErr) {
            console.warn(`⚠️ [SYNC PICKER] Fallback en actualización completada para ${orderNo}:`, updErr?.message || updErr);
            const fbPayload = {
              estado_wms: targetWmsState,
              status: targetInternalStatus,
              picker_status: finalStatus,
              picker_operator: finalOp,
              picker_last_synced_at: pickedAtIso
            };
            if (isRetirado || isRetiro) fbPayload.stock_descontado = true;
            const fbRes = await wmsClient.from('orders').update(fbPayload).in('id', targetGroupOrderIds);
            if (fbRes.error) {
              const minPayload = { estado_wms: targetWmsState, status: targetInternalStatus };
              if (isRetirado || isRetiro) minPayload.stock_descontado = true;
              await wmsClient.from('orders').update(minPayload).in('id', targetGroupOrderIds);
            }
          }
          const pickupKeys = [orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')];
          if (isRetirado) {
            await wmsClient.from('store_pickups').update({ estado_pedido: 'ENTREGADO' }).in('pedido', pickupKeys);
            await pickerClient.from('active_orders').delete().in('order_number', pickupKeys);
          } else if (isRetiro) {
            await wmsClient.from('store_pickups').update({ estado_pedido: 'LISTO PARA RETIRO' }).in('pedido', pickupKeys).in('estado_pedido', ['NO PREPARADO', 'PENDIENTE']);
            await pickerClient.from('sucursal_pickups').update({ estado_pedido: 'LISTO PARA RETIRO' }).in('pedido', pickupKeys).in('estado_pedido', ['NO PREPARADO', 'PENDIENTE']);
            await pickerClient.from('active_orders').delete().in('order_number', pickupKeys);
          }
          continue;
        }

        const matchedPickerIds = pickerItemsForOrder.map(it => it.id).filter(Boolean);

        // 1. Si el pedido requiere courier pero no tiene tracking ni en Picker ni en WMS, y aún está EN PREPARACIÓN,
        // retirarlo temporalmente de active_orders para que el operario NO reciba pedidos "SIN TRACKING".
        if (isCourier && !cleanTracking && !currentPickerTrack && firstAct.sheet_status === 'EN PREPARACIÓN') {
          console.log(`🧹 [SYNC] Retirando pedido ${orderNo} de Picker porque no tiene tracking asignado aún (${wmsOrder.operador || 'Courier'}). Se reinsertará cuando se genere su etiqueta.`);
          if (matchedPickerIds.length > 0) {
            await pickerClient.from('active_orders').delete().in('id', matchedPickerIds);
          }
          continue;
        }

        // 2. Si WMS tiene tracking pero en Picker está vacío o desactualizado, sincronizarlo inmediatamente
        if (cleanTracking && currentPickerTrack !== cleanTracking) {
          console.log(`🔄 [SYNC] Actualizando tracking en Picker para pedido ${orderNo}: "${currentPickerTrack || 'VACÍO'}" -> "${cleanTracking}"`);
          const { error: trkErr } = await pickerClient
            .from('active_orders')
            .update({ 
              tracking: cleanTracking,
              operator: wmsOrder.operador || firstAct.operator || ''
            })
            .in('id', matchedPickerIds);
          if (trkErr) {
            console.error(`Error actualizando tracking en Picker para ${orderNo}:`, trkErr.message);
          } else {
            pickerItemsForOrder.forEach(it => { it.tracking = cleanTracking; });
          }
        }

        // 2.1 Si el pedido en Picker está en 'Sucursal Virtual (Hub)', moverlo a 'Sucursal Ñuñoa'
        const targetPickerSucursal = wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa';
        if (firstAct.sucursal === 'Sucursal Virtual (Hub)' && targetPickerSucursal !== 'Sucursal Virtual (Hub)') {
          console.log(`📍 [SYNC] Corrigiendo sucursal en Picker para ${orderNo}: "Sucursal Virtual (Hub)" -> "${targetPickerSucursal}"`);
          await pickerClient
            .from('active_orders')
            .update({ 
              sucursal: targetPickerSucursal, 
              sheet_status: 'EN PREPARACIÓN' 
            })
            .in('id', matchedPickerIds);
          pickerItemsForOrder.forEach(it => { it.sucursal = targetPickerSucursal; it.sheet_status = 'EN PREPARACIÓN'; });
        }

        // Actualizar el estado y operario en WMS si las columnas existen
        try {
          const syncPayload = {
            picker_status: firstAct.sheet_status || 'EN PREPARACIÓN',
            picker_operator: firstAct.operator || null,
            picker_last_synced_at: new Date().toISOString()
          };
          if (firstAct.scanned_label) {
            syncPayload.picker_scanned_label = firstAct.scanned_label;
          }
          const { error: syncErr } = await wmsClient
            .from('orders')
            .update(syncPayload)
            .in('id', targetGroupOrderIds);

          if (syncErr && syncPayload.picker_scanned_label) {
            delete syncPayload.picker_scanned_label;
            await wmsClient.from('orders').update(syncPayload).in('id', targetGroupOrderIds);
          }
        } catch (_) {}

        // 2.2 Reconciliación Picker -> WMS de Alerta en Terreno (respaldo si falló el RPC directo desde Picker)
        const pickerRowAlert = pickerItemsForOrder.find(it => it.has_field_alert === true) || null;
        if (pickerRowAlert && String(pickerRowAlert.field_alert_status || 'abierta').toLowerCase() === 'abierta' && !wmsOrder.picker_alert_active && String(wmsOrder.picker_alert_status || '').toLowerCase() !== 'resuelta') {
          try {
            const pAlertData = (pickerRowAlert.field_alert_data && typeof pickerRowAlert.field_alert_data === 'object') ? pickerRowAlert.field_alert_data : {};
            const alertNums = Array.from(new Set([orderNo, cleanOrderNo, '#' + cleanOrderNo].filter(Boolean)));
            const { data: repRes } = await wmsClient.rpc('report_picker_field_alert', {
              p_external_order_numbers: alertNums,
              p_comercio: wmsOrder.comercio || pickerRowAlert.comercio || null,
              p_sucursal: pickerRowAlert.sucursal || wmsOrder.sucursal_pickeo || null,
              p_alert_type: pickerRowAlert.field_alert_type || pAlertData.alert_type || 'sin_stock_terreno',
              p_reason_label: pAlertData.reason_label || 'Sin stock verificado en terreno',
              p_affected_skus: Array.isArray(pAlertData.affected_skus) ? pAlertData.affected_skus : [],
              p_picker_operator: pAlertData.picker_operator || pickerRowAlert.operator || 'Operario Picker',
              p_picker_notes: pAlertData.picker_notes || pickerRowAlert.observation || null,
              p_mark_zero_stock_skus: null
            });
            if (repRes && repRes.ok) {
              wmsOrder.picker_alert_active = true;
              wmsOrder.picker_alert_status = 'abierta';
              wmsOrder.picker_alert_type = pickerRowAlert.field_alert_type || pAlertData.alert_type || 'sin_stock_terreno';
              wmsOrder.picker_alert_summary = repRes.summary || pAlertData.reason_label || 'Sin stock verificado en terreno';
              wmsOrder.picker_alert_skus = Array.isArray(pAlertData.affected_skus) ? pAlertData.affected_skus : [];
              wmsOrder.picker_alert_notes = pAlertData.picker_notes || null;
              wmsOrder.picker_alert_by = pAlertData.picker_operator || null;
              wmsOrder.picker_alert_id = repRes.alert_id || null;
              console.log(`🚨 [SYNC PICKER] Alerta en terreno reconciliada Picker -> WMS para pedido ${orderNo}`);
            }
          } catch (faErr) {
            console.warn(`⚠️ Aviso reconciliando alerta en terreno para ${orderNo}:`, faErr.message);
          }
        }

        // === CASO A: El pedido ya existe en el Picker, verificar si fue modificado en el WMS ===
        console.log(`🔍 Pedido ${orderNo} activo en Picker. Comparando ítems...`);

        // Estructurar ítems de WMS para comparar (incluyendo todos los pedidos del grupo consolidado si es Principal)
        const wmsItemsMap = {};
        const commerceName = String(wmsOrder.comercio || '').trim().toUpperCase();
        const commerceStrict = strictComerciosSet.has(commerceName);
        const pickableEntries = getConsolidatedPickableEntries(wmsOrder, consGroup);
        const allGroupOrderItems = getConsolidatedAllOrderItems(wmsOrder, consGroup);

        pickableEntries.forEach(entry => {
          const oi = entry.oi;
          if (oi.products?.is_virtual) return;
          const sku = resolvePickerSku(oi.products, entry.subOrder || wmsOrder, commerceStrict).trim().toUpperCase();
          if (sku) {
            wmsItemsMap[sku] = (wmsItemsMap[sku] || 0) + (parseInt(oi.quantity, 10) || 0);
          }
        });

        // Estructurar ítems de Picker para comparar
        const pickerItemsMap = {};
        pickerItemsForOrder.forEach(pi => {
          const sku = (pi.sku || '').trim().toUpperCase();
          if (sku) {
            pickerItemsMap[sku] = (pickerItemsMap[sku] || 0) + (parseInt(pi.quantity, 10) || 0);
          }
        });

        // Comparar cantidad y SKUs
        let hasChanges = false;
        let isConsolidationUnificationUpgrade = false;
        const wmsSkus = Object.keys(wmsItemsMap);
        const pickerSkus = Object.keys(pickerItemsMap);

        if (wmsSkus.length !== pickerSkus.length) {
          hasChanges = true;
        } else {
          for (const sku of wmsSkus) {
            if (wmsItemsMap[sku] !== pickerItemsMap[sku]) {
              hasChanges = true;
              break;
            }
          }
        }

        if (consGroup.isConsolidated && consGroup.role === 'primary' && consGroup.secondaryOrders.length > 0) {
          const hasSecondOrderHeaderInPicker = pickerItemsForOrder.some(pi => String(pi.name || '').includes('[PEDIDO 2/'));
          if (!hasSecondOrderHeaderInPicker) {
            hasChanges = true;
            isConsolidationUnificationUpgrade = true;
          }
        }

        if (hasChanges) {
          console.log(`⚠️ DETECTADAS MODIFICACIONES en el pedido ${orderNo}${isConsolidationUnificationUpgrade ? ' (unificación de consolidado)' : ''}. Actualizando Picker...`);

          const existingPickingReq = pickerItemsForOrder.find(pi => pi.has_picking_requests) || null;
          const cleanNo = String(orderNo).replace(/^#/, '').trim().toUpperCase();
          const wmsPr = pickingReqsMap.get(wmsOrder.id) || pickingReqsMap.get(cleanNo) || null;
          const basePrItems = existingPickingReq ? existingPickingReq.picking_requests_json : (wmsPr ? wmsPr.items : null);
          const mergedPrItems = mergeCampaignPickingRequests(allGroupOrderItems, basePrItems);
          const hasPr = Boolean(existingPickingReq?.has_picking_requests || mergedPrItems.length > 0);
          const prJson = mergedPrItems.length > 0 ? mergedPrItems : null;
          const prConfirmed = Boolean(mergedPrItems.length > 0 && mergedPrItems.every(i => i.checked || i.discarded));
          const prOp = existingPickingReq ? existingPickingReq.picking_requests_operator : (wmsPr ? wmsPr.completed_by_operator : null);
          const prAt = existingPickingReq ? existingPickingReq.picking_requests_confirmed_at : (wmsPr ? wmsPr.completed_at : null);

          // 1. Eliminar anteriores en Picker (solo IDs del mismo comercio)
          if (matchedPickerIds.length > 0) {
            await pickerClient
              .from('active_orders')
              .delete()
              .in('id', matchedPickerIds);
          }

          // 2. Insertar los actualizados
          const payloads = [];
          const nowStr = new Date().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
          const totu = pickableEntries.reduce((sum, entry) => sum + (parseInt(entry.oi.quantity, 10) || 0), 0) || 1;
          const orderMeta = buildPickerOrderMeta(wmsOrder);
          const modWarningText = isConsolidationUnificationUpgrade
            ? ''
            : `⚠️ [MODIFICADO] Este pedido sufrió cambios en el WMS el [${nowStr}]. Por favor verificar ítems.`;

          pickableEntries.forEach(entry => {
            const oi = entry.oi;
            const subOrd = entry.subOrder || wmsOrder;
            const prod = oi.products || {};
            const opt = prod.options || {};
            const colorVal = prod.color || opt.color || null;
            const tallaVal = opt.talla || opt.size || prod.talla || null;
            let mangaVal = prod.variable_1 || opt.var1 || opt.manga || null;
            let cuelloVal = prod.variable_2 || opt.var2 || opt.cuello || null;

            const v1Str = String(mangaVal || '').toUpperCase().trim();
            const v2Str = String(cuelloVal || '').toUpperCase().trim();
            const isManga = val => val.includes('LARGA') || val.includes('CORTA') || val.includes('MANGA') || val.includes('M LARGA') || val.includes('M. LARGA');
            const isCuello = val => val.includes('CUELLO') || val.includes('REDONDO') || val.includes('POLO') || val.includes('V-NECK') || val.includes('CUELLO V');

            if (isManga(v2Str) && !isManga(v1Str)) {
              const tmp = mangaVal;
              mangaVal = cuelloVal;
              cuelloVal = tmp;
            } else if (isCuello(v1Str) && !isCuello(v2Str)) {
              const tmp = mangaVal;
              mangaVal = cuelloVal;
              cuelloVal = tmp;
            }

            const targetSku = resolvePickerSku(prod, subOrd, commerceStrict);
            const locData = resolvePickerItemLocation(prod?.sku || targetSku, wmsOrder.sucursal_pickeo || 'Sucursal Virtual (Hub)');
            const resolvedImg = resolveProductImageForPicker(prod, subOrd, syncedImagesMap);
            if (resolvedImg && prod?.id && !prod.image_url) {
              wmsClient.from('products').update({ image_url: resolvedImg }).eq('id', prod.id).then(() => {}).catch(() => {});
              prod.image_url = resolvedImg;
            }
            const baseProdName = (prod.send_alias_to_picker && prod.alias && prod.alias.trim())
              ? prod.alias.trim()
              : (prod.name || 'Producto WMS');

            payloads.push({
              sucursal: wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa',
              order_number: orderNo,
              agenda: wmsOrder.agenda || 'STK',
              quantity: parseInt(oi.quantity, 10) || 1,
              sku: targetSku,
              name: `${entry.headerPrefix || ''}${baseProdName}`,
              color: colorVal ? String(colorVal).trim() : null,
              color_bg: opt.color_bg || null,
              color_text: opt.color_text || null,
              talla: tallaVal ? String(tallaVal).trim() : null,
              manga: mangaVal ? String(mangaVal).trim() : null,
              cuello: cuelloVal ? String(cuelloVal).trim() : null,
              client_name: wmsOrder.customer_name || 'Sin nombre',
              tracking: cleanTracking,
              operator: wmsOrder.operador || (isRetiro ? 'SUCURSAL ÑUÑOA' : (isPorPagar ? 'POR PAGAR' : '')),
              totu: totu,
              sheet_status: wmsOrder.picker_alert_active
                ? (wmsOrder.picker_alert_status === 'respondida' ? 'Alerta Respondida (WMS)' : 'Alerta Stock (Terreno)')
                : ((hasPr && !prConfirmed) || !isConsolidationUnificationUpgrade ? 'Pendiente (Obs)' : 'EN PREPARACIÓN'),
              observation: buildPickerObservation(wmsOrder, modWarningText, wmsPr || existingPickingReq),
              contact_data_q: wmsOrder.customer_email || '',
              contact_data_r: wmsOrder.customer_phone || '',
              contact_data_s: wmsOrder.shipping_address || '',
              contact_data_t: wmsOrder.shipping_city || '',
              contact_data_u: wmsOrder.shipping_complement || '',
              extra_col_v: resolvedImg || '',
              comercio: wmsOrder.comercio || 'MAGIC MAKEUP',
              created_by: 'Sistema WMS',
              picking_match_strict: commerceStrict || prod.picking_match_strict || false,
              location_info: locData.location_info || '',
              locations_json: locData.locations_json || null,
              has_picking_requests: hasPr,
              picking_requests_json: prJson,
              picking_requests_confirmed: prConfirmed,
              picking_requests_operator: prOp,
              picking_requests_confirmed_at: prAt,
              platform: orderMeta.platform,
              platform_logo: orderMeta.platform_logo,
              shipping_method: orderMeta.shipping_method,
              payment_status: orderMeta.payment_status,
              coverage: orderMeta.coverage,
              order_tags: orderMeta.order_tags,
              order_sla: orderMeta.order_sla,
              platform_created_at: orderMeta.platform_created_at || null,
              is_priority: Boolean(orderMeta.is_priority),
              priority_reason: orderMeta.priority_reason || null,
              priority_at: orderMeta.priority_at || null,
              priority_by: orderMeta.priority_by || null,
              has_field_alert: Boolean(wmsOrder.picker_alert_active),
              field_alert_status: wmsOrder.picker_alert_status || null,
              field_alert_type: wmsOrder.picker_alert_type || null,
              field_alert_data: wmsOrder.picker_alert_active ? {
                alert_id: wmsOrder.picker_alert_id || null,
                status: wmsOrder.picker_alert_status || 'abierta',
                reason_label: wmsOrder.picker_alert_summary || 'Alerta en terreno',
                affected_skus: Array.isArray(wmsOrder.picker_alert_skus) ? wmsOrder.picker_alert_skus : [],
                picker_operator: wmsOrder.picker_alert_by || null,
                picker_notes: wmsOrder.picker_alert_notes || null,
                reported_at: wmsOrder.picker_alert_at || null,
                response_text: wmsOrder.picker_alert_response || null,
                response_by: wmsOrder.picker_alert_response_by || null,
                response_role: wmsOrder.picker_alert_response_role || null,
                response_at: wmsOrder.picker_alert_response_at || null
              } : null
            });
          });

          if (payloads.length > 0) {
            const { error: insErr } = await pickerClient.from('active_orders').insert(payloads);
            if (insErr) console.error(`Error re-insertando pedido ${orderNo} en Picker:`, insErr.message);
          }
        } else {
          // 0. Sincronizar Solicitudes Especiales de Picking si difieren entre WMS y Picker
          const cleanNo = String(orderNo).replace(/^#/, '').trim().toUpperCase();
          const wmsPr = pickingReqsMap.get(wmsOrder.id) || pickingReqsMap.get(cleanNo) || null;
          const wmsHasPr = Boolean(wmsPr && Array.isArray(wmsPr.items) && wmsPr.items.length > 0);
          const wmsPrJson = wmsHasPr ? wmsPr.items : [];
          const wmsPrConfirmed = Boolean(wmsHasPr && (wmsPr.status === 'completada' || (Array.isArray(wmsPr.items) && wmsPr.items.every(i => i.checked || i.discarded))));
          const wmsPrOp = wmsPr ? wmsPr.completed_by_operator : null;
          const wmsPrAt = wmsPr ? wmsPr.completed_at : null;

          const pickerPrDiffers = pickerItemsForOrder.some(pi => {
            if (Boolean(pi.has_picking_requests) !== wmsHasPr) return true;
            if (wmsHasPr) {
              const piJsonStr = JSON.stringify(pi.picking_requests_json || []);
              const wmsJsonStr = JSON.stringify(wmsPrJson);
              if (piJsonStr !== wmsJsonStr) return true;
              if (Boolean(pi.picking_requests_confirmed) !== wmsPrConfirmed) return true;
            }
            return false;
          });

          if (pickerPrDiffers) {
            console.log(`📋 [SYNC PICKER] Sincronizando Solicitud de Picking para pedido ${orderNo} en active_orders...`);
            const targetObs = buildPickerObservation(wmsOrder, pickerItemsForOrder[0]?.observation || '', wmsPr);
            const prUpdatePayload = {
              has_picking_requests: wmsHasPr,
              picking_requests_json: wmsPrJson,
              picking_requests_confirmed: wmsPrConfirmed,
              picking_requests_operator: wmsPrOp,
              picking_requests_confirmed_at: wmsPrAt,
              observation: targetObs
            };
            if (wmsHasPr && !wmsPrConfirmed && pickerItemsForOrder[0]?.sheet_status === 'EN PREPARACIÓN') {
              prUpdatePayload.sheet_status = 'Pendiente (Obs)';
            }
            if (matchedPickerIds.length > 0) {
              await pickerClient
                .from('active_orders')
                .update(prUpdatePayload)
                .in('id', matchedPickerIds);
            }

            pickerItemsForOrder.forEach(it => {
              Object.assign(it, prUpdatePayload);
            });
          }

          // Si el pedido no cambió en ítems, verificar si necesita actualizar ubicaciones físicas, fotos o metadatos/etiquetas
          let locsUpdated = false;
          const orderMeta = buildPickerOrderMeta(wmsOrder);
          for (const pi of pickerItemsForOrder) {
            const matchedEntry = pickableEntries.find(entry => {
              const sku = resolvePickerSku(entry.oi.products, entry.subOrder || wmsOrder, commerceStrict).trim().toUpperCase();
              return sku === String(pi.sku || '').trim().toUpperCase();
            });
            const prod = matchedEntry?.oi?.products;
            const entryOrd = matchedEntry?.subOrder || wmsOrder;

            const cleanMasterSku = prod?.sku || String(pi.sku || '').split('|')[0].trim();
            const locData = resolvePickerItemLocation(cleanMasterSku, wmsOrder.sucursal_pickeo || pi.sucursal || 'Sucursal Virtual (Hub)');
            const newLocInfo = locData.location_info || '';
            const resolvedImg = prod ? resolveProductImageForPicker(prod, entryOrd, syncedImagesMap) : '';
            if (resolvedImg && prod?.id && !prod.image_url) {
              wmsClient.from('products').update({ image_url: resolvedImg }).eq('id', prod.id).then(() => {}).catch(() => {});
              prod.image_url = resolvedImg;
            }

            const rowPatch = {};
            if (newLocInfo && (!pi.location_info || pi.location_info !== newLocInfo || !pi.locations_json)) {
              rowPatch.location_info = newLocInfo;
              rowPatch.locations_json = locData.locations_json || null;
            }
            if (resolvedImg && (!pi.extra_col_v || !String(pi.extra_col_v).trim())) {
              rowPatch.extra_col_v = resolvedImg;
            }
            if (pi.platform !== orderMeta.platform) rowPatch.platform = orderMeta.platform;
            if (pi.platform_logo !== orderMeta.platform_logo) rowPatch.platform_logo = orderMeta.platform_logo;
            if ((pi.shipping_method || '') !== (orderMeta.shipping_method || '')) rowPatch.shipping_method = orderMeta.shipping_method;
            if (pi.payment_status !== orderMeta.payment_status) rowPatch.payment_status = orderMeta.payment_status;
            if ((pi.coverage || null) !== (orderMeta.coverage || null)) rowPatch.coverage = orderMeta.coverage;
            if (JSON.stringify(pi.order_tags || []) !== JSON.stringify(orderMeta.order_tags || [])) {
              rowPatch.order_tags = orderMeta.order_tags;
            }
            if ((pi.order_sla || 'Sin info') !== (orderMeta.order_sla || 'Sin info')) {
              rowPatch.order_sla = orderMeta.order_sla;
            }
            const piPlatMs = pi.platform_created_at ? new Date(pi.platform_created_at).getTime() : 0;
            const metaPlatMs = orderMeta.platform_created_at ? new Date(orderMeta.platform_created_at).getTime() : 0;
            if (orderMeta.platform_created_at && Math.abs(piPlatMs - metaPlatMs) > 60000) {
              rowPatch.platform_created_at = orderMeta.platform_created_at;
            }
            if (Boolean(pi.is_priority) !== Boolean(orderMeta.is_priority)) {
              rowPatch.is_priority = Boolean(orderMeta.is_priority);
            }
            if ((pi.priority_reason || null) !== (orderMeta.priority_reason || null)) {
              rowPatch.priority_reason = orderMeta.priority_reason || null;
            }
            if ((pi.priority_at || null) !== (orderMeta.priority_at || null)) {
              rowPatch.priority_at = orderMeta.priority_at || null;
            }
            if ((pi.priority_by || null) !== (orderMeta.priority_by || null)) {
              rowPatch.priority_by = orderMeta.priority_by || null;
            }
            const wmsAlertActive = Boolean(wmsOrder.picker_alert_active);
            const wmsAlertStatus = wmsOrder.picker_alert_status || null;
            if (Boolean(pi.has_field_alert) !== wmsAlertActive || (pi.field_alert_status || null) !== wmsAlertStatus) {
              rowPatch.has_field_alert = wmsAlertActive;
              rowPatch.field_alert_status = wmsAlertStatus;
              rowPatch.field_alert_type = wmsOrder.picker_alert_type || null;
              if (wmsAlertActive) {
                rowPatch.field_alert_data = {
                  ...(pi.field_alert_data && typeof pi.field_alert_data === 'object' ? pi.field_alert_data : {}),
                  alert_id: wmsOrder.picker_alert_id || null,
                  status: wmsAlertStatus || 'abierta',
                  reason_label: wmsOrder.picker_alert_summary || 'Alerta en terreno',
                  affected_skus: Array.isArray(wmsOrder.picker_alert_skus) ? wmsOrder.picker_alert_skus : [],
                  picker_operator: wmsOrder.picker_alert_by || null,
                  picker_notes: wmsOrder.picker_alert_notes || null,
                  reported_at: wmsOrder.picker_alert_at || null,
                  response_text: wmsOrder.picker_alert_response || null,
                  response_by: wmsOrder.picker_alert_response_by || null,
                  response_role: wmsOrder.picker_alert_response_role || null,
                  response_at: wmsOrder.picker_alert_response_at || null
                };
                if (wmsAlertStatus === 'respondida' && String(pi.sheet_status || '').toUpperCase().includes('ALERTA STOCK')) {
                  rowPatch.sheet_status = 'Alerta Respondida (WMS)';
                }
              } else if (wmsAlertStatus === 'resuelta' && Boolean(pi.has_field_alert)) {
                rowPatch.sheet_status = 'EN PREPARACIÓN';
              }
            }

            if (Object.keys(rowPatch).length > 0) {
              await pickerClient.from('active_orders').update(rowPatch).eq('id', pi.id);
              locsUpdated = true;
            }
          }
          if (locsUpdated) {
            console.log(`📍 Metadatos, etiquetas, fotos o ubicaciones actualizados en Picker para pedido ${orderNo}.`);
          } else {
            console.log(`✅ Pedido ${orderNo} está al día en el Picker. Sin cambios.`);
          }
        }

      } else {
        // === CASO B: El pedido no está activo en Picker active_orders ===
        console.log(`🔍 Pedido ${orderNo} no está activo en Picker. Verificando estado en Punto de Retiro e historial de completado...`);

        // B.1 Verificar si es retiro y ya fue cancelado o entregado en sucursal_pickups (validando comercio y fecha >= creación del pedido)
        let isPickupHandled = false;
        try {
          const { data: pickupRows } = await pickerClient
            .from('sucursal_pickups')
            .select('estado_pedido, comercio, fecha_retiro, hora_retiro, created_at, updated_at')
            .eq('pedido', orderNo)
            .order('created_at', { ascending: false })
            .limit(5);

          const pickupCheck = (pickupRows || []).find(p =>
            arePickerCommercesCompatible(wmsOrder.comercio, p.comercio) &&
            isPickerRowAfterOrderCreation(wmsOrder, p)
          ) || null;

          if (pickupCheck) {
            const st = (pickupCheck.estado_pedido || '').trim().toUpperCase();
            if (st === 'CANCELADO') {
              if (wmsOrder.estado_wms !== 'Listo para retiro' && !wmsOrder.stock_descontado) {
                console.log(`🚫 Pedido ${orderNo} fue cancelado en Punto de Retiro (aún sin rebaja de stock). Sincronizando WMS a 'Cancelado'...`);
                await wmsClient.from('orders').update({ estado_wms: 'Cancelado', status: 'cancelado' }).in('id', targetGroupOrderIds);
              } else {
                console.warn(`⚠️ Pedido ${orderNo} marcado CANCELADO en Punto de Retiro, pero ya rebajó stock en WMS (${wmsOrder.estado_wms}). Requiere Orden Formal de Logística Inversa en WMS.`);
              }
              isPickupHandled = true;
            } else if (st === 'ENTREGADO') {
              if (isOrderAutoCloseBlockedByAdminReopen(wmsOrder, pickupCheck)) {
                console.log(`🛡️ [REAPERTURA ADMIN] Pedido ${orderNo} fue reabierto manualmente el ${wmsOrder.admin_reopened_at}; omitiendo auto-cierre por retiro previo en sucursal_pickups.`);
                isPickupHandled = true;
              } else {
                console.log(`📦 Pedido ${orderNo} fue entregado en Punto de Retiro. Sincronizando WMS a 'Entregado'...`);
                const nowIso = new Date().toISOString();
                const orderHistoryLogs = (allLogsByOrderMap.get(cleanOrderNo) || []).filter(l => isPickerRowAfterOrderCreation(wmsOrder, l));
                const retOp = orderHistoryLogs[0]?.picker || 'Punto de Retiro';
                const retPickedAtMs = orderHistoryLogs[0] ? extractPickerRowTimestampMs(orderHistoryLogs[0]) : extractPickerRowTimestampMs(pickupCheck);
                const retPickedAtIso = retPickedAtMs > 0 ? new Date(retPickedAtMs).toISOString() : nowIso;
                const retSnap = {
                  status: 'Retirado',
                  operator: retOp,
                  sucursal: wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa',
                  picked_at: retPickedAtIso,
                  scanned_label: orderHistoryLogs[0]?.scanned_label || null,
                  items_summary: orderHistoryLogs[0]?.items_summary || null,
                  observation: orderHistoryLogs[0]?.comentarios || null,
                  logs: orderHistoryLogs,
                  history_logs: orderHistoryLogs,
                  synced_at: nowIso
                };
                const { error: upEntErr } = await wmsClient.from('orders').update({
                  estado_wms: 'Entregado',
                  status: 'retirado',
                  stock_descontado: true,
                  delivered_at: nowIso,
                  closed_at: nowIso,
                  closed_by_automation: 'auto-pickup-retirado-to-entregado',
                  picker_status: 'Retirado',
                  picker_operator: retOp,
                  picker_last_synced_at: retPickedAtIso,
                  picker_history_snapshot: retSnap
                }).in('id', targetGroupOrderIds);
                if (upEntErr) {
                  await wmsClient.from('orders').update({ estado_wms: 'Entregado', status: 'retirado', stock_descontado: true, picker_status: 'Retirado', picker_operator: retOp, picker_last_synced_at: retPickedAtIso }).in('id', targetGroupOrderIds);
                }
                await wmsClient.from('store_pickups').update({ estado_pedido: 'ENTREGADO' }).in('pedido', [orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')]);
                isPickupHandled = true;
              }
            }
          }
        } catch (pickErr) {
          console.error(`Error verificando sucursal_pickups para ${orderNo}:`, pickErr.message);
        }

        if (isPickupHandled) continue;

        // B.2 Consultar en logs de completado del Picker (normalizando # y validando fecha >= creación del pedido)
        let matchedCompletedLog = (completedLogsByOrderMap.get(cleanOrderNo) || []).find(l => isPickerRowAfterOrderCreation(wmsOrder, l)) || null;
        if (!matchedCompletedLog) {
          const searchLogKeys = [orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')];
          const { data: logs, error: logsErr } = await pickerClient
            .from('history_logs')
            .select('pedido, estado, comentarios, picker, scanned_label, sucursal, items_summary, fecha, hora, created_at')
            .in('pedido', searchLogKeys)
            .in('estado', completedStatuses)
            .order('created_at', { ascending: false })
            .limit(5);

          if (logsErr) {
            console.error(`Error consultando logs para ${orderNo}:`, logsErr.message);
            continue;
          }
          if (logs && logs.length > 0) {
            matchedCompletedLog = logs.find(l => isPickerRowAfterOrderCreation(wmsOrder, l)) || null;
          }
        }

        if (matchedCompletedLog) {
          const logs = [matchedCompletedLog];
          const isRetirado = String(logs[0].estado || '').trim().toUpperCase() === 'RETIRADO';
          if (isRetirado && isOrderAutoCloseBlockedByAdminReopen(wmsOrder, matchedCompletedLog)) {
            console.log(`🛡️ [REAPERTURA ADMIN] Pedido ${orderNo} fue reabierto manualmente el ${wmsOrder.admin_reopened_at}; omitiendo auto-cierre por log histórico anterior (${logs[0].estado}).`);
            continue;
          }
          const targetWmsState = isRetirado ? 'Entregado' : (isRetiro ? 'Listo para retiro' : 'Pickeado');
          const targetInternalStatus = isRetirado ? 'retirado' : (isRetiro ? 'listo para retiro' : 'preparado');
          const nowIso = new Date().toISOString();
          const validOrderLogsB = (allLogsByOrderMap.get(cleanOrderNo) || []).filter(l => isPickerRowAfterOrderCreation(wmsOrder, l));
          const orderHistoryLogs = validOrderLogsB.length > 0 ? validOrderLogsB : logs;
          const pickedAtMsB = extractPickerRowTimestampMs(logs[0]);
          const pickedAtIsoB = pickedAtMsB > 0 ? new Date(pickedAtMsB).toISOString() : nowIso;
          const pickerHistorySnapshot = {
            status: logs[0].estado,
            operator: logs[0].picker || null,
            sucursal: logs[0].sucursal || wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa',
            picked_at: pickedAtIsoB,
            scanned_label: logs[0].scanned_label || null,
            items_summary: logs[0].items_summary || null,
            observation: logs[0].comentarios || null,
            logs: orderHistoryLogs,
            history_logs: orderHistoryLogs,
            synced_at: nowIso
          };
          // El pedido fue completado o retirado en el Picker, actualizamos el WMS
          console.log(`🎉 ¡Pedido ${orderNo} completado en Picker con estado: "${logs[0].estado}"! Sincronizando WMS (${targetGroupOrderIds.length} pedido(s)) a '${targetWmsState}'...`);
          
          let wmsUpdateErr = null;
          try {
            const completedPayload = { 
              estado_wms: targetWmsState,
              status: targetInternalStatus,
              picker_status: logs[0].estado,
              picker_operator: logs[0].picker || null,
              picker_last_synced_at: pickedAtIsoB,
              picker_history_snapshot: pickerHistorySnapshot,
              picking_request_status: 'completada',
              ...(wmsOrder.picker_alert_active ? { picker_alert_active: false, picker_alert_status: 'resuelta' } : {})
            };
            if (isRetirado) {
              completedPayload.stock_descontado = true;
              completedPayload.delivered_at = nowIso;
              completedPayload.closed_at = nowIso;
              completedPayload.closed_by_automation = 'auto-pickup-retirado-to-entregado';
            } else if (isRetiro) {
              completedPayload.stock_descontado = true;
              completedPayload.ready_for_pickup_at = nowIso;
            }
            if (logs[0].scanned_label) {
              completedPayload.picker_scanned_label = logs[0].scanned_label;
            }
            const res = await wmsClient
              .from('orders')
              .update(completedPayload)
              .in('id', targetGroupOrderIds);
            if (res.error) throw res.error;
          } catch (updErrB) {
            console.warn(`⚠️ [SYNC PICKER] Fallback en actualización Case B para ${orderNo}:`, updErrB?.message || updErrB);
            const fbPayload = {
              estado_wms: targetWmsState,
              status: targetInternalStatus,
              picker_status: logs[0].estado,
              picker_operator: logs[0].picker || null,
              picker_last_synced_at: pickedAtIsoB
            };
            if (isRetirado || isRetiro) fbPayload.stock_descontado = true;
            const fallbackRes = await wmsClient
              .from('orders')
              .update(fbPayload)
              .in('id', targetGroupOrderIds);
            wmsUpdateErr = fallbackRes.error;
            if (wmsUpdateErr) {
              const minPayload = { estado_wms: targetWmsState, status: targetInternalStatus };
              if (isRetirado || isRetiro) minPayload.stock_descontado = true;
              const minRes = await wmsClient.from('orders').update(minPayload).in('id', targetGroupOrderIds);
              wmsUpdateErr = minRes.error;
            }
          }

          const pickupKeys = [orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')];
          if (isRetirado) {
            await wmsClient.from('store_pickups').update({ estado_pedido: 'ENTREGADO' }).in('pedido', pickupKeys);
          } else if (isRetiro) {
            await wmsClient.from('store_pickups').update({ estado_pedido: 'LISTO PARA RETIRO' }).in('pedido', pickupKeys).in('estado_pedido', ['NO PREPARADO', 'PENDIENTE']);
            await pickerClient.from('sucursal_pickups').update({ estado_pedido: 'LISTO PARA RETIRO' }).in('pedido', pickupKeys).in('estado_pedido', ['NO PREPARADO', 'PENDIENTE']);
          }

          if (wmsUpdateErr) {
            console.error(`Error actualizando estado en WMS para ${orderNo}:`, wmsUpdateErr.message);
          } else {
            console.log(`✅ Pedido ${orderNo} marcado exitosamente como '${targetWmsState}' en WMS.`);
          }
        } else {
          // B.3 CASO SELF-HEALING: El pedido está 'En preparación' en WMS pero NO está en active_orders ni en logs de completado.
          // REGLA CRÍTICA: Si el pedido requiere despacho por courier externo (no STK y no RETIRO) y NO tiene tracking asignado aún,
          // NO se inserta en active_orders para evitar que los operarios del Picker reciban pedidos "SIN TRACKING".
          if (isCourier && (!cleanTracking || String(cleanTracking).trim() === '' || String(cleanTracking).trim().toLowerCase() === 'no informado')) {
            console.log(`⏳ [SYNC PICKER] Pedido ${orderNo} (${wmsOrder.operador || 'Courier'}) está 'En preparación' pero no tiene tracking asignado aún en WMS. En espera de etiqueta antes de enviar al Picker.`);
            continue;
          }

          console.log(`🩹 [SELF-HEALING] Pedido ${orderNo} en preparación con tracking "${cleanTracking}". Re-insertando en active_orders...`);

          const cleanNo = String(orderNo).replace(/^#/, '').trim().toUpperCase();
          const wmsPr = pickingReqsMap.get(wmsOrder.id) || pickingReqsMap.get(cleanNo) || null;
          const allGroupOrderItems = getConsolidatedAllOrderItems(wmsOrder, consGroup);
          const mergedPrItems = mergeCampaignPickingRequests(allGroupOrderItems, wmsPr ? wmsPr.items : null);
          const hasPr = mergedPrItems.length > 0;
          const prJson = hasPr ? mergedPrItems : null;
          const prConfirmed = Boolean(hasPr && mergedPrItems.every(i => i.checked || i.discarded));
          const prOp = wmsPr ? wmsPr.completed_by_operator : null;
          const prAt = wmsPr ? wmsPr.completed_at : null;

          const pickableEntries = getConsolidatedPickableEntries(wmsOrder, consGroup);
          const totu = pickableEntries.reduce((sum, entry) => sum + (parseInt(entry.oi.quantity, 10) || 0), 0) || 1;
          const commerceStrict = strictComerciosSet.has(String(wmsOrder.comercio || '').trim().toUpperCase());
          const defaultSucursal = wmsOrder.sucursal_pickeo || 'Sucursal Ñuñoa';
          const orderMeta = buildPickerOrderMeta(wmsOrder);

          const payloads = [];
          pickableEntries.forEach(entry => {
            const oi = entry.oi;
            const subOrd = entry.subOrder || wmsOrder;
            const prod = oi.products || {};
            const opt = prod.options || {};
            const colorVal = prod.color || opt.color || null;
            const tallaVal = opt.talla || opt.size || prod.talla || null;
            let mangaVal = prod.variable_1 || opt.var1 || opt.manga || null;
            let cuelloVal = prod.variable_2 || opt.var2 || opt.cuello || null;

            const v1Str = String(mangaVal || '').toUpperCase().trim();
            const v2Str = String(cuelloVal || '').toUpperCase().trim();
            const isManga = val => val.includes('LARGA') || val.includes('CORTA') || val.includes('MANGA') || val.includes('M LARGA') || val.includes('M. LARGA');
            const isCuello = val => val.includes('CUELLO') || val.includes('REDONDO') || val.includes('POLO') || val.includes('V-NECK') || val.includes('CUELLO V');

            if (isManga(v2Str) && !isManga(v1Str)) {
              const tmp = mangaVal;
              mangaVal = cuelloVal;
              cuelloVal = tmp;
            } else if (isCuello(v1Str) && !isCuello(v2Str)) {
              const tmp = mangaVal;
              mangaVal = cuelloVal;
              cuelloVal = tmp;
            }

            const targetSku = resolvePickerSku(prod, subOrd, commerceStrict);
            const locData = resolvePickerItemLocation(prod?.sku || targetSku, wmsOrder.sucursal_pickeo || defaultSucursal);
            const resolvedImg = resolveProductImageForPicker(prod, subOrd, syncedImagesMap);
            if (resolvedImg && prod?.id && !prod.image_url) {
              wmsClient.from('products').update({ image_url: resolvedImg }).eq('id', prod.id).then(() => {}).catch(() => {});
              prod.image_url = resolvedImg;
            }
            const baseProdName = (prod.send_alias_to_picker && prod.alias && prod.alias.trim())
              ? prod.alias.trim()
              : (prod.name || 'Producto WMS');

            payloads.push({
              sucursal: wmsOrder.sucursal_pickeo || defaultSucursal,
              order_number: orderNo,
              agenda: wmsOrder.agenda || (isRetiro ? 'RETIRO' : 'STK'),
              quantity: parseInt(oi.quantity, 10) || 1,
              sku: targetSku,
              name: `${entry.headerPrefix || ''}${baseProdName}`,
              color: colorVal ? String(colorVal).trim() : null,
              color_bg: opt.color_bg || null,
              color_text: opt.color_text || null,
              talla: tallaVal ? String(tallaVal).trim() : null,
              manga: mangaVal ? String(mangaVal).trim() : null,
              cuello: cuelloVal ? String(cuelloVal).trim() : null,
              client_name: wmsOrder.customer_name || 'Sin nombre',
              tracking: cleanTracking,
              operator: wmsOrder.operador || (isRetiro ? 'SUCURSAL ÑUÑOA' : (isPorPagar ? 'POR PAGAR' : '')),
              totu: totu,
              sheet_status: wmsOrder.picker_alert_active
                ? (wmsOrder.picker_alert_status === 'respondida' ? 'Alerta Respondida (WMS)' : 'Alerta Stock (Terreno)')
                : ((hasPr && !prConfirmed) ? 'Pendiente (Obs)' : 'EN PREPARACIÓN'),
              observation: buildPickerObservation(wmsOrder, '', wmsPr),
              fecha: new Date().toISOString().split('T')[0],
              contact_data_q: wmsOrder.customer_email || '',
              contact_data_r: wmsOrder.customer_phone || '',
              contact_data_s: wmsOrder.shipping_address || '',
              contact_data_t: wmsOrder.shipping_city || '',
              contact_data_u: wmsOrder.shipping_complement || '',
              extra_col_v: resolvedImg || '',
              comercio: wmsOrder.comercio || 'STOCKA',
              created_by: 'Self-Healing Sync',
              picking_match_strict: commerceStrict || prod.picking_match_strict || false,
              location_info: locData.location_info || '',
              locations_json: locData.locations_json || null,
              has_picking_requests: hasPr,
              picking_requests_json: prJson,
              picking_requests_confirmed: prConfirmed,
              picking_requests_operator: prOp,
              picking_requests_confirmed_at: prAt,
              platform: orderMeta.platform,
              platform_logo: orderMeta.platform_logo,
              shipping_method: orderMeta.shipping_method,
              payment_status: orderMeta.payment_status,
              coverage: orderMeta.coverage,
              order_tags: orderMeta.order_tags,
              order_sla: orderMeta.order_sla,
              platform_created_at: orderMeta.platform_created_at || null,
              is_priority: Boolean(orderMeta.is_priority),
              priority_reason: orderMeta.priority_reason || null,
              priority_at: orderMeta.priority_at || null,
              priority_by: orderMeta.priority_by || null,
              has_field_alert: Boolean(wmsOrder.picker_alert_active),
              field_alert_status: wmsOrder.picker_alert_status || null,
              field_alert_type: wmsOrder.picker_alert_type || null,
              field_alert_data: wmsOrder.picker_alert_active ? {
                alert_id: wmsOrder.picker_alert_id || null,
                status: wmsOrder.picker_alert_status || 'abierta',
                reason_label: wmsOrder.picker_alert_summary || 'Alerta en terreno',
                affected_skus: Array.isArray(wmsOrder.picker_alert_skus) ? wmsOrder.picker_alert_skus : [],
                picker_operator: wmsOrder.picker_alert_by || null,
                picker_notes: wmsOrder.picker_alert_notes || null,
                reported_at: wmsOrder.picker_alert_at || null,
                response_text: wmsOrder.picker_alert_response || null,
                response_by: wmsOrder.picker_alert_response_by || null,
                response_role: wmsOrder.picker_alert_response_role || null,
                response_at: wmsOrder.picker_alert_response_at || null
              } : null
            });
          });

          if (payloads.length > 0) {
            const selfHealVariants = Array.from(new Set([orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')].filter(Boolean)));
            const { data: existingShRows } = await pickerClient
              .from('active_orders')
              .select('id, comercio')
              .in('order_number', selfHealVariants);
            const staleShIds = (existingShRows || [])
              .filter(r => arePickerCommercesCompatible(wmsOrder.comercio, r.comercio))
              .map(r => r.id)
              .filter(Boolean);
            if (staleShIds.length > 0) {
              await pickerClient.from('active_orders').delete().in('id', staleShIds);
            }
            const { error: insErr } = await pickerClient.from('active_orders').insert(payloads);
            if (insErr) {
              console.error(`❌ [SELF-HEALING] Error insertando pedido ${orderNo} en Picker:`, insErr.message);
            } else {
              console.log(`✅ [SELF-HEALING] Pedido ${orderNo} recuperado e insertado exitosamente en Picker active_orders.`);
            }
          }
        }
      }
    }

    // 3. Sincronizar pedidos en estado 'Pickeado' que ya fueron retirados en Picker ('Retirado' / 'ENTREGADO') -> 'Entregado'
    await syncPickedRetiroOrdersToEntregado();

    // 4. Limpiar de active_orders en Picker cualquier pedido que ya haya avanzado a Despachado / Entregado / Cancelado / Archivado en WMS
    //    (ej: por automatización "En tránsito -> Despachado" o "Entregado -> Entregado")
    await cleanupClosedOrdersFromPickerActive();

    // 5. Enriquecer pedidos ya procesados (Pickeado / Listo para retiro / Despachado / Entregado) sin snapshot de Picker
    //    (cubre pedidos cerrados por automatizaciones de transporte o sin operario registrado)
    await enrichOrdersPickerHistory({
      wmsClient,
      pickerClient,
      lookbackDays: enrichLookbackDays,
      logPrefix: '[SYNC PICKER ENRICH]'
    });

  } catch (err) {
    console.error("❌ Error general durante la sincronización:", err.message);
  }

  console.log(`[${new Date().toISOString()}] Sincronización finalizada.`);
}

async function syncPickedRetiroOrdersToEntregado() {
  try {
    const { data: pickedOrders, error: pErr } = await wmsClient
      .from('orders')
      .select('id, created_at, external_order_number, comercio, sucursal_pickeo, agenda, categoria_entrega, estado_wms, admin_reopened_at')
      .in('estado_wms', ['Pickeado', 'Listo para retiro']);

    if (pErr || !pickedOrders || pickedOrders.length === 0) return;

    const searchKeysSet = new Set();
    pickedOrders.forEach(o => {
      const raw = String(o.external_order_number || o.id || '').trim();
      if (!raw) return;
      searchKeysSet.add(raw);
      searchKeysSet.add('#' + raw.replace(/^#/, ''));
      searchKeysSet.add(raw.replace(/^#/, ''));
    });

    const allKeys = Array.from(searchKeysSet);
    if (allKeys.length === 0) return;

    const pickupsByClean = new Map();
    const logsByClean = new Map();
    const chunkSize = 120;

    for (let i = 0; i < allKeys.length; i += chunkSize) {
      const chunk = allKeys.slice(i, i + chunkSize);
      const [pickRes, histRes] = await Promise.all([
        pickerClient
          .from('sucursal_pickups')
          .select('pedido, comercio, estado_pedido, sucursal, fecha_retiro, hora_retiro, created_at, updated_at')
          .in('pedido', chunk)
          .eq('estado_pedido', 'ENTREGADO'),
        pickerClient
          .from('history_logs')
          .select('pedido, estado, comentarios, picker, scanned_label, sucursal, items_summary, fecha, hora, created_at')
          .in('pedido', chunk)
          .in('estado', ['Retirado', 'RETIRADO'])
          .order('created_at', { ascending: false })
      ]);

      if (!pickRes.error && pickRes.data) {
        pickRes.data.forEach(r => {
          const clean = String(r.pedido || '').replace(/^#/, '').trim().toUpperCase();
          if (clean) {
            if (!pickupsByClean.has(clean)) pickupsByClean.set(clean, []);
            pickupsByClean.get(clean).push(r);
          }
        });
      }
      if (!histRes.error && histRes.data) {
        histRes.data.forEach(r => {
          const clean = String(r.pedido || '').replace(/^#/, '').trim().toUpperCase();
          if (clean) {
            if (!logsByClean.has(clean)) logsByClean.set(clean, []);
            logsByClean.get(clean).push(r);
          }
        });
      }
    }

    if (pickupsByClean.size === 0 && logsByClean.size === 0) return;

    const toEntregado = [];
    for (const o of pickedOrders) {
      const clean = String(o.external_order_number || o.id || '').replace(/^#/, '').trim().toUpperCase();
      const matchedPickup = (pickupsByClean.get(clean) || []).find(p =>
        arePickerCommercesCompatible(o.comercio, p.comercio) &&
        isPickerRowAfterOrderCreation(o, p) &&
        !isOrderAutoCloseBlockedByAdminReopen(o, p)
      ) || null;
      const matchedLog = (logsByClean.get(clean) || []).find(l =>
        isPickerRowAfterOrderCreation(o, l) &&
        !isOrderAutoCloseBlockedByAdminReopen(o, l)
      ) || null;
      if (matchedPickup || matchedLog) {
        toEntregado.push({ ord: o, pickup: matchedPickup, log: matchedLog });
      }
    }

    for (const { ord, pickup, log } of toEntregado) {
      const orderNo = String(ord.external_order_number || ord.id);
      const nowIso = new Date().toISOString();
      const retOp = log?.picker || 'Punto de Retiro';
      const retPickedAtMs = log ? extractPickerRowTimestampMs(log) : extractPickerRowTimestampMs(pickup);
      const retPickedAtIso = retPickedAtMs > 0 ? new Date(retPickedAtMs).toISOString() : nowIso;
      const retLogs = log ? [log] : [];
      const pickerSnap = {
        status: 'Retirado',
        operator: retOp,
        sucursal: log?.sucursal || pickup?.sucursal || ord.sucursal_pickeo || 'Sucursal Ñuñoa',
        picked_at: retPickedAtIso,
        scanned_label: log?.scanned_label || null,
        items_summary: log?.items_summary || null,
        observation: log?.comentarios || null,
        logs: retLogs,
        history_logs: retLogs,
        synced_at: nowIso
      };

      console.log(`📦 [AUTO-RETIRO -> ENTREGADO] Pedido ${orderNo} marcado como Retirado en Picker. Cerrando WMS en 'Entregado'...`);
      const { error: upErr } = await wmsClient
        .from('orders')
        .update({
          estado_wms: 'Entregado',
          status: 'retirado',
          stock_descontado: true,
          delivered_at: nowIso,
          closed_at: nowIso,
          closed_by_automation: 'auto-pickup-retirado-to-entregado',
          picker_status: 'Retirado',
          picker_operator: retOp,
          picker_last_synced_at: retPickedAtIso,
          picker_history_snapshot: pickerSnap
        })
        .eq('id', ord.id);
      if (upErr) {
        await wmsClient
          .from('orders')
          .update({ estado_wms: 'Entregado', status: 'retirado', stock_descontado: true, picker_status: 'Retirado', picker_operator: retOp, picker_last_synced_at: retPickedAtIso })
          .eq('id', ord.id);
      }
      await wmsClient
        .from('store_pickups')
        .update({ estado_pedido: 'ENTREGADO' })
        .in('pedido', [orderNo, '#' + orderNo.replace(/^#/, ''), orderNo.replace(/^#/, '')]);
    }
  } catch (err) {
    console.warn('⚠️ Aviso en syncPickedRetiroOrdersToEntregado:', err.message);
  }
}

async function cleanupClosedOrdersFromPickerActive() {
  try {
    const activeRows = await fetchAllRowsPaginated(() =>
      pickerClient
        .from('active_orders')
        .select('id, order_number, comercio')
        .order('id', { ascending: true })
    );

    if (!activeRows || activeRows.length === 0) return;

    const candidateKeys = new Set();
    activeRows.forEach(r => {
      const raw = String(r.order_number || '').trim();
      if (!raw) return;
      candidateKeys.add(raw);
      candidateKeys.add('#' + raw.replace(/^#/, ''));
      candidateKeys.add(raw.replace(/^#/, ''));
    });

    const allKeys = Array.from(candidateKeys);
    if (allKeys.length === 0) return;

    const wmsByKeyAndComercio = new Map();
    const wmsByKeyOnly = new Map();
    const chunkSize = 150;

    for (let i = 0; i < allKeys.length; i += chunkSize) {
      const chunk = allKeys.slice(i, i + chunkSize);
      const { data: wmsMatches } = await wmsClient
        .from('orders')
        .select('id, external_order_number, comercio, estado_wms')
        .in('external_order_number', chunk);

      (wmsMatches || []).forEach(w => {
        const clean = String(w.external_order_number || '').replace(/^#/, '').trim().toUpperCase();
        const com = String(w.comercio || '').trim().toUpperCase();
        if (!clean) return;
        const pairKey = `${clean}__${com}`;
        if (!wmsByKeyAndComercio.has(pairKey)) wmsByKeyAndComercio.set(pairKey, []);
        wmsByKeyAndComercio.get(pairKey).push(w);
        if (!wmsByKeyOnly.has(clean)) wmsByKeyOnly.set(clean, []);
        wmsByKeyOnly.get(clean).push(w);
      });
    }

    const terminalSet = new Set(['Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado']);
    const activeIdsToDelete = [];

    activeRows.forEach(r => {
      const clean = String(r.order_number || '').replace(/^#/, '').trim().toUpperCase();
      const com = String(r.comercio || '').trim().toUpperCase();
      if (!clean) return;

      let candidates = wmsByKeyAndComercio.get(`${clean}__${com}`);
      if (!candidates || candidates.length === 0) {
        const generic = wmsByKeyOnly.get(clean) || [];
        if (generic.length === 1) candidates = generic;
      }
      if (!candidates || candidates.length === 0) return;

      const anyPreparing = candidates.some(c => c.estado_wms === 'En preparación');
      const allTerminal = candidates.every(c => terminalSet.has(c.estado_wms));
      if (!anyPreparing && allTerminal && r.id) {
        activeIdsToDelete.push(r.id);
      }
    });

    if (activeIdsToDelete.length > 0) {
      console.log(`🧹 [SYNC PICKER] Limpiando ${activeIdsToDelete.length} fila(s) en active_orders correspondientes a pedidos ya cerrados/despachados en WMS...`);
      for (let i = 0; i < activeIdsToDelete.length; i += 100) {
        const batch = activeIdsToDelete.slice(i, i + 100);
        await pickerClient.from('active_orders').delete().in('id', batch);
      }
    }
  } catch (err) {
    console.warn('⚠️ Aviso en cleanupClosedOrdersFromPickerActive:', err.message);
  }
}

if (require.main === module) {
  run();
}

module.exports = {
  runSyncToPicker: run
};

async function registerPickupIfNeeded(order) {
  const orderNumber = String(order.external_order_number || order.id);
  const sucursal = order.sucursal_pickeo || 'Sucursal Ñuñoa';
  const comercio = order.comercio || '';
  const customerName = order.customer_name || 'Cliente';
  const payStatusLower = String(order.payment_status || '').toLowerCase().trim();
  const isPagoAlRetirar =
    payStatusLower === 'pago al retirar' ||
    payStatusLower === 'pago_al_retirar' ||
    (order.raw_woocommerce_data && String(order.raw_woocommerce_data.payment_method || '').toLowerCase().trim() === 'cod' && !order.raw_woocommerce_data.date_paid);
  const totalAmt = Number(order.total_value || order.raw_woocommerce_data?.total || 0);
  const pagoAlRetirarPrefix = isPagoAlRetirar
    ? `⚠️ PAGO AL RETIRAR${totalAmt > 0 ? ` ($${Math.round(totalAmt).toLocaleString('es-CL')})` : ''} | `
    : '';

  // Helper para generar PIN
  const generatePin = () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let pin = '';
    for (let i = 0; i < 6; i++) {
      pin += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return pin;
  };

  try {
    const { data: wmsExists, error: wmsCheckErr } = await wmsClient
      .from('store_pickups')
      .select('id')
      .eq('pedido', orderNumber)
      .maybeSingle();

    if (!wmsCheckErr && !wmsExists) {
      const pin = generatePin();
      
      // Obtener el ID máximo actual de store_pickups para incrementarlo manualmente
      const { data: maxIdData } = await wmsClient
        .from('store_pickups')
        .select('id')
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      const nextId = maxIdData ? (parseInt(maxIdData.id, 10) + 1) : 1;

      const { error: insErr } = await wmsClient
        .from('store_pickups')
        .insert([{
          id: nextId,
          comercio: comercio,
          pedido: orderNumber,
          nombre_apellido: customerName,
          estado_pedido: 'NO PREPARADO',
          sucursal: sucursal,
          observaciones: `${pagoAlRetirarPrefix}${customerName} | Ingreso automático desde WMS`.slice(0, 1000),
          pin_retiro: pin,
          marcar_retirado_web: false,
          avisado_x_mail: false,
          cant_mails_enviados: 0,
          notificado_automatico: false
        }]);

      if (insErr) {
        console.error(`Error registrando pickup en WMS para ${orderNumber}:`, insErr.message);
      } else {
        console.log(`📌 Pickup registrado automáticamente en WMS para ${orderNumber} con ID ${nextId}`);
      }
    }
  } catch (err) {
    console.error(`Error en registerPickupIfNeeded WMS para ${orderNumber}:`, err.message);
  }

  try {
    const { data: pickerExists, error: pickerCheckErr } = await pickerClient
      .from('sucursal_pickups')
      .select('id')
      .eq('pedido', orderNumber)
      .maybeSingle();

    if (!pickerCheckErr && !pickerExists) {
      // Obtener el PIN que insertamos o generar uno nuevo si falló
      let pin = '';
      const { data: wmsPickup } = await wmsClient
        .from('store_pickups')
        .select('pin_retiro')
        .eq('pedido', orderNumber)
        .maybeSingle();
      
      if (wmsPickup && wmsPickup.pin_retiro) {
        pin = wmsPickup.pin_retiro;
      } else {
        pin = generatePin();
      }

      const { error: insErr } = await pickerClient
        .from('sucursal_pickups')
        .insert([{
          comercio: comercio,
          pedido: orderNumber,
          nombre_apellido: customerName,
          estado_pedido: 'NO PREPARADO',
          sucursal: sucursal,
          observaciones: `${pagoAlRetirarPrefix}${customerName} | Ingreso automático desde WMS`.slice(0, 1000),
          pin_retiro: pin,
          marcar_retirado_web: false,
          avisado_x_mail: false,
          cant_mails_enviados: 0,
          notificado_automatico: false
        }]);

      if (insErr) {
        console.error(`Error registrando pickup en Picker para ${orderNumber}:`, insErr.message);
      } else {
        console.log(`📌 Pickup registrado automáticamente en Picker para ${orderNumber}`);
      }
    }
  } catch (err) {
    console.error(`Error en registerPickupIfNeeded Picker para ${orderNumber}:`, err.message);
  }
}
