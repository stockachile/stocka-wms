const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const { createClient } = require('@supabase/supabase-js');
const { buildPickerOrderMeta, resolveProductImageForPicker } = require('./services/picker_order_meta');
const { evaluateOrderAddressNode } = require('./services/address_validator_node');

// Cargar archivo .env localmente de forma manual
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envConfig = fs.readFileSync(envPath, 'utf-8');
  envConfig.split(/\r?\n/).forEach(line => {
    if (!line || line.startsWith('#')) return;
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      const value = valueParts.join('=').trim().replace(/^['"]|['"]$/g, '');
      process.env[key.trim()] = value;
    }
  });
}

const LIGHTDATA_USERNAME = process.env.LIGHTDATA_USERNAME;
const LIGHTDATA_PASSWORD = process.env.LIGHTDATA_PASSWORD;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const STATE_FILE = path.join(__dirname, 'lightdata_state.json');
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const TARGET_URL = 'https://alphagroup.lightdata.com.ar/';

if (!LIGHTDATA_USERNAME || !LIGHTDATA_PASSWORD || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ ERROR: Faltan variables de entorno requeridas en el archivo .env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const PICKER_SUPABASE_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';
const pickerSupabase = createClient(PICKER_SUPABASE_URL, PICKER_SUPABASE_ANON_KEY);

function getWarehouseIdFromSucursal(sucursalName) {
  const name = (sucursalName || '').toLowerCase().trim();
  if (name.includes('ñuñoa')) {
    return '973da888-8a63-4790-a08f-919e1af41a93'; // Matriz Ñuñoa
  }
  if (name.includes('la reina')) {
    return '414605cb-f926-43d2-8bd2-d9509f7b458a'; // CDD La Reina
  }
  if (name.includes('recoleta')) {
    return '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a'; // CDD Recoleta
  }
  return 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09'; // Bodega Central / Default
}

function generateTrackingCode(sigla, externalOrderNumber, orderId) {
  const cleanOrderNum = String(externalOrderNumber || orderId).replace(/[^a-zA-Z0-9]/g, '');
  const upperSigla = (sigla || '').trim().toUpperCase();
  const upperOrderNum = cleanOrderNum.toUpperCase();

  if (upperSigla && upperOrderNum.startsWith(upperSigla)) {
    return cleanOrderNum;
  }
  return `${sigla}${cleanOrderNum}`;
}

// Helper para resolver el SKU que se envía al Picker en active_orders (concatenación SKU + todos los códigos de barra asociados)
function resolvePickerSku(prod, order, commerceStrict = false) {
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
  return codes.join(' | ');
}

const SUPPORTED_COMUNAS = [
  'cerrillos', 'cerro navia', 'conchali', 'el bosque', 'estacion central',
  'huechuraba', 'independencia', 'la cisterna', 'la florida', 'la granja',
  'la pintana', 'la reina', 'las condes', 'lo barnechea', 'lo espejo',
  'lo prado', 'macul', 'maipu', 'nunoa', 'pedro aguirre cerda',
  'penalolen', 'providencia', 'pudahuel', 'puente alto', 'quilicura',
  'quinta normal', 'recoleta', 'renca', 'san bernardo', 'san joaquin',
  'san miguel', 'san ramon', 'santiago', 'vitacura', 'padre hurtado',
  'colina'
];

function isComunaSupported(comunaName) {
  if (!comunaName) return false;
  const normalized = comunaName.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z\s]/g, '')
    .trim();
  return SUPPORTED_COMUNAS.includes(normalized);
}

const LIGHTDATA_EXACT_COMUNAS = {
  'cerrillos': 'Cerrillos',
  'cerro navia': 'Cerro Navia',
  'conchali': 'Conchalí',
  'el bosque': 'El Bosque',
  'estacion central': 'Estación Central',
  'huechuraba': 'Huechuraba',
  'independencia': 'Independencia',
  'la cisterna': 'La Cisterna',
  'la florida': 'La Florida',
  'la granja': 'La Granja',
  'la pintana': 'La Pintana',
  'la reina': 'La Reina',
  'las condes': 'Las Condes',
  'lo barnechea': 'Lo Barnechea',
  'lo espejo': 'Lo Espejo',
  'lo prado': 'Lo Prado',
  'macul': 'Macul',
  'maipu': 'Maipú',
  'nunoa': 'Ñuñoa',
  'pedro aguirre cerda': 'Pedro Aguirre Cerda',
  'penalolen': 'Peñalolén',
  'providencia': 'Providencia',
  'pudahuel': 'Pudahuel',
  'puente alto': 'Puente Alto',
  'quilicura': 'Quilicura',
  'quinta normal': 'Quinta Normal',
  'recoleta': 'Recoleta',
  'renca': 'Renca',
  'san bernardo': 'San Bernardo',
  'san joaquin': 'San Joaquín',
  'san miguel': 'San Miguel',
  'san ramon': 'San Ramón',
  'santiago': 'Santiago',
  'vitacura': 'Vitacura',
  'padre hurtado': 'Padre Hurtado',
  'colina': 'Colina',
  'buin': 'Buin',
  'calera de tango': 'Calera de Tango',
  'lampa': 'Lampa',
  'malloco': 'Malloco',
  'paine': 'Paine',
  'pirque': 'Pirque',
  'san jose de maipo': 'San José de Maipo',
  'talagante': 'Talagante'
};

function resolveExactLightDataComuna(comunaName) {
  if (!comunaName) return '';
  const normalized = comunaName.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z\s]/g, '')
    .trim();
  return LIGHTDATA_EXACT_COMUNAS[normalized] || comunaName;
}

/**
 * Configura la interceptación y bloqueo de recursos pesados (imágenes, fuentes, analíticas)
 * para acelerar significativamente la velocidad de carga de la página.
 */
async function setupPageResourceBlocking(page) {
  await page.route('**/*', (route) => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url().toLowerCase();
    
    if (
      type === 'image' || 
      type === 'font' || 
      type === 'media' ||
      url.includes('google-analytics') || 
      url.includes('analytics') || 
      url.includes('facebook') || 
      url.includes('hotjar') ||
      url.includes('doubleclick')
    ) {
      route.abort();
    } else {
      route.continue();
    }
  });
}

function getFechaProcesamiento() {
  const d = new Date();
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${day}-${month}`;
}

const commerceStrictCache = new Map();
const commerceSiglaCache = new Map();
let allComerciosConfigCache = null;

async function getCommerceStrictPicking(comercioName) {
  if (!comercioName) return false;
  const key = comercioName.trim();
  if (commerceStrictCache.has(key)) {
    return commerceStrictCache.get(key);
  }
  const { data: commConfig } = await supabase
    .from('comercios_adicional_config')
    .select('picking_match_strict')
    .eq('comercio', key)
    .maybeSingle();
  const isStrict = Boolean(commConfig && commConfig.picking_match_strict);
  commerceStrictCache.set(key, isStrict);
  return isStrict;
}

async function runWithConcurrency(items, concurrencyLimit, asyncFn) {
  const results = new Array(items.length);
  let currentIndex = 0;
  const workers = Array.from({ length: Math.min(concurrencyLimit, items.length) }, async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      results[idx] = await asyncFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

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

async function sendSingleOrderToPicker(order) {
  if (!pickerSupabase) return;

  // 0. Resolver grupo consolidado (<24h) si aplica
  const rawShopOrder = (order.raw_shopify_data && typeof order.raw_shopify_data === 'object') ? order.raw_shopify_data : {};
  const intoOrderId = order.consolidated_into_order_id || rawShopOrder._consolidated_into_order_id || null;
  const isSecondaryConsolidated = Boolean((intoOrderId && String(intoOrderId) !== String(order.id)) || rawShopOrder._consolidation_role === 'secondary');

  if (isSecondaryConsolidated) {
    const secNum = String(order.external_order_number || order.id || '').trim();
    const secClean = secNum.replace(/^#/, '');
    const secVariants = Array.from(new Set([secNum, '#' + secClean, secClean].filter(Boolean)));
    if (secVariants.length > 0) {
      let delQ = pickerSupabase.from('active_orders').delete().in('order_number', secVariants);
      if (order.comercio) delQ = delQ.eq('comercio', order.comercio);
      await delQ;
    }
    if (intoOrderId) {
      const { data: primaryOrd } = await supabase
        .from('orders')
        .select('*, order_items(quantity, product_id, tag, is_gift, campaign_id, is_picking_request, products(*))')
        .eq('id', intoOrderId)
        .maybeSingle();
      if (primaryOrd) {
        return await sendSingleOrderToPicker(primaryOrd);
      }
    }
    return;
  }

  let secondaryConsolidatedOrders = [];
  if (order.id) {
    try {
      const childIdsFromRaw = Array.isArray(rawShopOrder._consolidated_children_ids) ? rawShopOrder._consolidated_children_ids.filter(Boolean) : [];
      const orParts = [`consolidated_into_order_id.eq.${order.id}`];
      if (childIdsFromRaw.length > 0) {
        orParts.push(`id.in.(${childIdsFromRaw.join(',')})`);
      }
      const { data: secRows } = await supabase
        .from('orders')
        .select('*, order_items(quantity, product_id, tag, is_gift, campaign_id, is_picking_request, products(*))')
        .or(orParts.join(','));
      if (Array.isArray(secRows) && secRows.length > 0) {
        secondaryConsolidatedOrders = secRows
          .filter(s => s && s.id && String(s.id) !== String(order.id))
          .sort((a, b) => String(a.external_order_number || a.id || '').localeCompare(String(b.external_order_number || b.id || ''), undefined, { numeric: true }));
      }
    } catch (secErr) {
      console.warn(`Aviso consultando pedidos secundarios consolidados para ${order.external_order_number || order.id}:`, secErr.message);
    }
  }

  const isConsolidatedGroupPrimary = secondaryConsolidatedOrders.length > 0;
  const groupOrders = isConsolidatedGroupPrimary ? [order, ...secondaryConsolidatedOrders] : [order];
  if (isConsolidatedGroupPrimary) {
    order._consolidated_folios = groupOrders.map(o => '#' + String(o.external_order_number || o.id || '').replace(/^#/, '').trim());
    for (const secOrd of secondaryConsolidatedOrders) {
      const secNum = String(secOrd.external_order_number || secOrd.id || '').trim();
      const secClean = secNum.replace(/^#/, '');
      const secVariants = Array.from(new Set([secNum, '#' + secClean, secClean].filter(Boolean)));
      if (secVariants.length > 0) {
        let delQ = pickerSupabase.from('active_orders').delete().in('order_number', secVariants);
        if (secOrd.comercio || order.comercio) delQ = delQ.eq('comercio', secOrd.comercio || order.comercio);
        await delQ;
      }
    }
  }

  const orderNumber = String(order.external_order_number || order.id);
  const isStk = Boolean(order.agenda && order.agenda.trim().toUpperCase() === 'STK');
  const isRetiro = Boolean(order.agenda && order.agenda.trim().toUpperCase() === 'RETIRO');
  const trk = String(order.tracking_number || '').trim();
  if (!isStk && !isRetiro && (!trk || trk.toLowerCase() === 'no informado')) {
    console.warn(`⏳ [PICKER GUARD] Pedido ${orderNumber} sin tracking válido. No se envía al Picker.`);
    return;
  }
  console.log(`📡 Enviando pedido ${orderNumber} al Picker (tracking: ${order.tracking_number}${isConsolidatedGroupPrimary ? `, consolidado con ${secondaryConsolidatedOrders.length} secundario(s)` : ''})...`);

  const commerceStrict = await getCommerceStrictPicking(order.comercio);

  const cleanDid = String(order.raw_lightdata_data?.did || order.raw_lightdata_data?.id || order.tracking_number || '').trim();
  const cleanOrderNo = orderNumber.replace(/^#/, '').trim();
  const searchNumbers = Array.from(new Set([orderNumber, cleanOrderNo ? '#' + cleanOrderNo : '', cleanOrderNo].filter(Boolean)));

  // Consultar si la orden tiene solicitudes especiales de picking en WMS
  let pickingReq = null;
  try {
    const { data: prData } = await supabase
      .from('order_picking_requests')
      .select('*')
      .or(`order_id.eq.${order.id},external_order_number.eq.${orderNumber}`)
      .maybeSingle();
    if (prData && Array.isArray(prData.items) && prData.items.length > 0) {
      pickingReq = prData;
    }
  } catch (prErr) {
    console.warn(`Error consultando order_picking_requests para ${orderNumber}:`, prErr.message);
  }

  // Construir entradas físicas (unificando todos los pedidos del grupo consolidado si es Principal)
  const pickableEntries = [];
  const pickingRequestItems = [];
  const totalOrdersInGroup = groupOrders.length;

  groupOrders.forEach((subOrd, idx) => {
    const subItems = (subOrd.order_items || []).filter(item => {
      const qty = parseInt(item.quantity, 10);
      if (!isNaN(qty) && qty <= 0) return false;
      if (item.is_eliminated === true || item.eliminated === true) return false;
      return true;
    });
    const subAllPhysical = subItems.filter(item => !item.products?.is_virtual);
    const subPickingReq = subItems.filter(item => item.is_picking_request);
    subPickingReq.forEach(pri => pickingRequestItems.push(pri));
    const subNonPicking = subAllPhysical.filter(item => !item.is_picking_request);
    const subPhysical = subNonPicking.length > 0 ? subNonPicking : subAllPhysical;

    const cleanSubFolio = String(subOrd.external_order_number || subOrd.id || '').replace(/^#/, '').trim();
    const roleTag = idx === 0 ? 'PRINCIPAL' : 'CONSOLIDADO';
    const iconPrefix = idx === 0 ? '📦' : '🔗';
    const headerPrefix = totalOrdersInGroup > 1
      ? `${iconPrefix} [PEDIDO ${idx + 1}/${totalOrdersInGroup} · #${cleanSubFolio} ${roleTag}] `
      : '';

    subPhysical.forEach(item => {
      pickableEntries.push({ item, subOrder: subOrd, headerPrefix });
    });
  });

  const totu = pickableEntries.reduce((sum, entry) => sum + (parseInt(entry.item.quantity, 10) || 0), 0) || parseInt(order.cantidad, 10) || 1;

  let mergedPickingReqItems = (pickingReq && Array.isArray(pickingReq.items)) ? [...pickingReq.items] : [];
  if (pickingRequestItems.length > 0) {
    pickingRequestItems.forEach(pri => {
      const pSku = pri.products?.sku || '-';
      const pName = pri.products?.name || pSku;
      const pQty = parseInt(pri.quantity, 10) || 1;
      const reqId = pri.campaign_id ? `campaign_${pri.campaign_id}` : `item_req_${pri.product_id || pSku}`;
      const idx = mergedPickingReqItems.findIndex(r => r && (r.id === reqId || (pri.campaign_id && String(r.campaign_id) === String(pri.campaign_id))));
      const textVal = `🎁 [Campaña] Incluir ${pQty}x ${pName} (SKU: ${pSku})`;
      if (idx === -1) {
        mergedPickingReqItems.push({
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
      } else if (mergedPickingReqItems[idx].quantity !== pQty) {
        mergedPickingReqItems[idx] = {
          ...mergedPickingReqItems[idx],
          quantity: pQty,
          text: mergedPickingReqItems[idx].text ? mergedPickingReqItems[idx].text.replace(/Incluir\s+\d+x/i, `Incluir ${pQty}x`) : textVal
        };
      }
    });
  }

  const hasPickingReq = mergedPickingReqItems.length > 0;
  const pickingReqJson = hasPickingReq ? mergedPickingReqItems : [];
  const pickingReqConfirmed = Boolean(hasPickingReq && ((pickingReq && pickingReq.status === 'completada' && pickingRequestItems.length === 0) || mergedPickingReqItems.every(i => i.checked || i.discarded)));
  const pickingReqOperator = pickingReq ? pickingReq.completed_by_operator : null;
  const pickingReqConfirmedAt = pickingReq ? pickingReq.completed_at : null;

  let pickingTag = '';
  if (hasPickingReq) {
    const allChecked = mergedPickingReqItems.every(i => i.checked);
    const allResolved = mergedPickingReqItems.every(i => i.checked || i.discarded);
    const discardedCount = mergedPickingReqItems.filter(i => i.discarded).length;
    if (allChecked) {
      pickingTag = '✅ [SOLICITUD PICKING: COMPLETADA]';
    } else if (allResolved) {
      pickingTag = `⚠️ [SOLICITUD PICKING: REVISADA (${discardedCount} descartadas)]`;
    } else {
      const pendingItems = mergedPickingReqItems.filter(i => !i.checked && !i.discarded).map(i => i.text);
      if (pendingItems.length > 0) {
        pickingTag = `🚨 [SOLICITUD PICKING: ${pendingItems.join('; ')}]`;
      }
    }
  }

  // Si ya existe en active_orders (filtrado por comercio compatible), actualizar el tracking y operador directamente
  // (salvo que sea un consolidado al que aún le falten los ítems de los pedidos secundarios, en cuyo caso se reconstruye completo)
  const { data: existingActiveRaw } = await pickerSupabase
    .from('active_orders')
    .select('id, comercio, name, totu, tracking, observation, sheet_status')
    .in('order_number', searchNumbers);

  const existingActive = (existingActiveRaw || []).filter(r => arePickerCommercesCompatible(order.comercio, r.comercio));
  const needsConsolidatedRebuild = isConsolidatedGroupPrimary && existingActive.length > 0 && !existingActive.some(r => String(r.name || '').includes('[PEDIDO 2/'));

  if (existingActive.length > 0 && !needsConsolidatedRebuild) {
    const orderMeta = buildPickerOrderMeta({ ...order, operador: 'ALPHA' });
    const updPayload = {
      tracking: cleanDid,
      operator: 'ALPHA',
      sucursal: order.sucursal_pickeo || 'Sucursal Virtual (Hub)',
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
      priority_by: orderMeta.priority_by || null
    };
    if (hasPickingReq) {
      updPayload.has_picking_requests = true;
      updPayload.picking_requests_json = pickingReqJson;
      updPayload.picking_requests_confirmed = pickingReqConfirmed;
      updPayload.picking_requests_operator = pickingReqOperator;
      updPayload.picking_requests_confirmed_at = pickingReqConfirmedAt;

      let currentObs = String(existingActive[0].observation || '')
        .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[\s\S]*?\](?=\s*(?:\||$))\s*(?:\|\s*)?/gi, '')
        .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[^\]]*\]\s*(?:\|\s*)?/gi, '')
        .replace(/(?:\|\s*)?en UN SOLO PAQUETE F[IÍ]SICO[^\]]*\]\s*(?:\|\s*)?/gi, '')
        .replace(/(?:\|\s*)?NO despachar en paquete separado[^\]]*\]\s*(?:\|\s*)?/gi, '')
        .replace(/(?:\|\s*)?separados visualmente por pedido en pantalla[^\]]*\]\s*(?:\|\s*)?/gi, '')
        .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
        .trim();
      updPayload.observation = (currentObs ? `${pickingTag} | ${currentObs}` : pickingTag).slice(0, 1000);
      if (!pickingReqConfirmed && existingActive[0].sheet_status === 'EN PREPARACIÓN') {
        updPayload.sheet_status = 'Pendiente (Obs)';
      }
    }

    const existingIds = existingActive.map(r => r.id).filter(Boolean);
    const { error: updErr } = await pickerSupabase
      .from('active_orders')
      .update(updPayload)
      .in('id', existingIds);

    if (updErr) {
      console.warn(`⚠️ Error actualizando tracking en active_orders para ${orderNumber}:`, updErr.message);
    } else {
      console.log(`✅ Tracking y Solicitudes actualizados exitosamente en Picker active_orders para ${orderNumber}: ${cleanDid}`);
    }
    return;
  }

  if (needsConsolidatedRebuild && existingActive.length > 0) {
    const stalePartialIds = existingActive.map(r => r.id).filter(Boolean);
    if (stalePartialIds.length > 0) {
      await pickerSupabase.from('active_orders').delete().in('id', stalePartialIds);
    }
  }

  const payloads = [];

  const orderMeta = buildPickerOrderMeta({ ...order, operador: 'ALPHA' });

  for (const entry of pickableEntries) {
    const item = entry.item;
    const subOrd = entry.subOrder || order;
    const prod = item.products || {};
    const opt = prod.options || {};
    const colorVal = prod.color || opt.color || null;
    const tallaVal = prod.talla || opt.talla || opt.size || null;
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

    let finalObs = (order.observation || prod.description || '').trim();
    if (pickingTag) {
      finalObs = finalObs ? `${pickingTag} | ${finalObs}` : pickingTag;
    }
    const resolvedImg = resolveProductImageForPicker(prod, subOrd);
    const baseProdName = (prod.send_alias_to_picker && prod.alias && prod.alias.trim())
      ? prod.alias.trim()
      : (prod.name || subOrd.item || order.item || 'Producto WMS');

    payloads.push({
      sucursal: order.sucursal_pickeo || 'Sucursal Virtual (Hub)',
      order_number: orderNumber,
      agenda: order.agenda || 'STK',
      quantity: parseInt(item.quantity, 10) || 1,
      sku: resolvePickerSku(prod, subOrd, commerceStrict),
      name: `${entry.headerPrefix || ''}${baseProdName}`,
      color: colorVal ? String(colorVal).trim() : null,
      color_bg: opt.color_bg || null,
      color_text: opt.color_text || null,
      talla: tallaVal ? String(tallaVal).trim() : null,
      manga: mangaVal ? String(mangaVal).trim() : null,
      cuello: cuelloVal ? String(cuelloVal).trim() : null,
      client_name: order.customer_name || 'Sin nombre',
      tracking: (order.agenda && order.agenda.trim().toUpperCase() === 'STK') ? (String(orderNumber).replace(/[^a-zA-Z0-9]/g, '') || orderNumber) : cleanDid,
      operator: 'ALPHA',
      totu: totu,
      sheet_status: (hasPickingReq && !pickingReqConfirmed) ? 'Pendiente (Obs)' : 'EN PREPARACIÓN',
      observation: finalObs.slice(0, 1000),
      contact_data_q: order.customer_email || '',
      contact_data_r: order.customer_phone || '',
      contact_data_s: order.shipping_address || '',
      contact_data_t: order.shipping_city || '',
      contact_data_u: order.shipping_complement || '',
      extra_col_v: resolvedImg || '',
      comercio: order.comercio || 'MAGIC MAKEUP',
      created_by: 'Sistema WMS',
      picking_match_strict: commerceStrict || prod.picking_match_strict || false,
      has_picking_requests: hasPickingReq,
      picking_requests_json: pickingReqJson,
      picking_requests_confirmed: pickingReqConfirmed,
      picking_requests_operator: pickingReqOperator,
      picking_requests_confirmed_at: pickingReqConfirmedAt,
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
      priority_by: orderMeta.priority_by || null
    });
  }

  if (payloads.length > 0) {
    const { error: insErr } = await pickerSupabase
      .from('active_orders')
      .insert(payloads);
    if (insErr) {
      console.error(`❌ Error al insertar en Picker para la orden ${orderNumber}:`, insErr.message);
      throw insErr;
    }
    // Salvaguarda post-inserción contra condiciones de carrera concurrentes (filtrada por comercio compatible)
    try {
      const { data: postRowsRaw } = await pickerSupabase
        .from('active_orders')
        .select('id, created_at, comercio')
        .in('order_number', searchNumbers)
        .order('id', { ascending: true });
      const postRows = (postRowsRaw || []).filter(r => arePickerCommercesCompatible(order.comercio, r.comercio));
      if (postRows.length > payloads.length) {
        const groupsByTs = new Map();
        postRows.forEach(r => {
          const ts = String(r.created_at || '');
          if (!groupsByTs.has(ts)) groupsByTs.set(ts, []);
          groupsByTs.get(ts).push(r);
        });
        let keepIds;
        if (groupsByTs.size > 1) {
          const batches = Array.from(groupsByTs.values());
          const matching = batches.filter(b => b.length === payloads.length);
          const winner = matching.length > 0 ? matching[matching.length - 1] : batches[batches.length - 1];
          keepIds = new Set(winner.slice(-payloads.length).map(r => r.id));
        } else {
          keepIds = new Set(postRows.slice(-payloads.length).map(r => r.id));
        }
        const staleIds = postRows.filter(r => !keepIds.has(r.id)).map(r => r.id);
        if (staleIds.length > 0) {
          console.warn(`🧹 [PICKER DEDUPE] Limpiando ${staleIds.length} fila(s) duplicada(s) por inserción concurrente en ${orderNumber}...`);
          await pickerSupabase.from('active_orders').delete().in('id', staleIds);
        }
      }
    } catch (_) {}
    console.log(`✅ Pedido ${orderNumber} enviado correctamente al Picker con ${payloads.length} productos.`);
  }
}

// Obtener argumentos de consola
const args = {};
process.argv.slice(2).forEach(arg => {
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      args[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      args[arg.slice(2)] = true;
    }
  }
});

const mode = args.mode || 'individual'; // 'individual' o 'bulk'
const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : null;
const limit = parseInt(args.limit || '10', 10);
const cliLabelOnly = String(args.labelOnly || '').toLowerCase() === 'true' || args.labelOnly === true;

async function main() {
  try {
    if (mode === 'individual') {
      if (!orderId) {
        console.error('❌ ERROR: Se requiere el parámetro --orderId=<UUID> en modo individual.');
        process.exit(1);
      }
      await handleIndividualMode(orderId);
    } else if (mode === 'bulk') {
      await handleBulkMode(limit);
    } else {
      console.error(`❌ ERROR: Modo desconocido: ${mode}`);
    }

    // Limpieza de etiquetas Base64 antiguas (> 7 días) al final para no retrasar la emisión
    await runCleanup();
  } catch (err) {
    console.error('❌ Error en el proceso principal:', err);
    process.exit(1);
  }
}

/**
 * Limpia las etiquetas Base64 en Supabase que tengan más de 7 días de antigüedad
 */
async function runCleanup() {
  console.log('🧹 Ejecutando limpieza de etiquetas temporales antiguas (> 7 días)...');
  const cutoffDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  
  const { data, error, count } = await supabase
    .from('orders')
    .update({ label_base64: null })
    .lt('created_at', cutoffDate)
    .not('label_base64', 'is', null);

  if (error) {
    console.error('⚠️ Error al limpiar etiquetas antiguas:', error.message);
  } else {
    console.log('✅ Limpieza de etiquetas antiguas completada con éxito.');
  }
}

/**
 * Modo Individual: Procesa un solo pedido mediante el alta individual en LightData
 */
async function handleIndividualMode(idPedido) {
  console.log(`🔍 Buscando pedido con ID: ${idPedido} en Supabase...`);
  
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('*, order_items (quantity, product_id, warehouse_id, tag, is_gift, campaign_id, is_picking_request, products(id, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2))')
    .eq('id', idPedido)
    .maybeSingle();

  if (orderError || !order) {
    console.error('❌ ERROR: No se encontró el pedido o hubo un error:', orderError?.message);
    return;
  }

  console.log(`📦 Procesando pedido ${order.external_order_number} para el comercio ${order.comercio}...`);

  // Obtener la sigla correspondiente del comercio
  const sigla = await getCommerceSigla(order.comercio);
  const trackingCode = generateTrackingCode(sigla, order.external_order_number, order.id);
  
  console.log(`🏷️ Código de tracking generado: ${trackingCode}`);

  // Validar dirección de despacho antes de emitir etiqueta en LightData (Capa 1 / estado verificado)
  const addrCheckSingle = evaluateOrderAddressNode(order);
  if (addrCheckSingle.status === 'invalid') {
    const issueSummary = (addrCheckSingle.issues || []).map(i => i.message).join(' | ') || 'Dirección incompleta o inválida';
    console.error(`❌ ERROR: Dirección inválida para pedido ${order.external_order_number || order.id}: ${issueSummary}`);
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id')
        .eq('comercio', order.comercio)
        .maybeSingle();
      const userId = profile?.id || order.merchant_id;

      await supabase
        .from('incidencias')
        .insert({
          user_id: userId,
          comercio: order.comercio,
          title: `Dirección inválida - Pedido ${order.external_order_number || order.id}`,
          description: `Se bloqueó la emisión automática de etiqueta LightData para el pedido ${order.external_order_number || order.id}.\nDirección: "${order.shipping_address || '(vacía)'}" | Complemento: "${order.shipping_complement || '-'}" | Comuna: "${order.shipping_city || '(vacía)'}".\nMotivo: ${issueSummary}.\nPor favor corrige la dirección en el WMS antes de reintentar.`,
          type: 'pedido',
          severity: 'critico',
          status: 'pendiente',
          solution: ''
        });
      console.log('✅ Incidencia registrada por dirección inválida.');
    } catch (innerErr) {
      console.error('Error al registrar incidencia de dirección:', innerErr);
    }
    return;
  }

  // Validar si la comuna es soportada (solo si la agenda es RM)
  if (!isComunaSupported(order.shipping_city)) {
    console.error(`❌ ERROR: La comuna "${order.shipping_city}" no es soportada por LightData (NoFlex RM).`);
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id')
        .eq('comercio', order.comercio)
        .maybeSingle();
      const userId = profile?.id || order.merchant_id;
      
      await supabase
        .from('incidencias')
        .insert({
          user_id: userId,
          comercio: order.comercio,
          title: `Comuna no soportada - Pedido ${order.external_order_number || order.id}`,
          description: `El pedido ${order.external_order_number || order.id} tiene la comuna "${order.shipping_city}", la cual no es soportada por LightData (NoFlex RM). Por favor, asigne otro transportista.`,
          type: 'pedido',
          severity: 'critico',
          status: 'pendiente',
          solution: ''
        });
      console.log('✅ Incidencia registrada por comuna no soportada.');
    } catch (innerErr) {
      console.error('Error al registrar incidencia de comuna:', innerErr);
    }
    return;
  }

  const isCI = !!process.env.GITHUB_ACTIONS;
  const browser = await chromium.launch({
    headless: isCI || process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = fs.existsSync(STATE_FILE)
    ? await browser.newContext({ storageState: STATE_FILE })
    : await browser.newContext();

  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await setupPageResourceBlocking(page);

  try {
    console.log(`Navegando a: ${TARGET_URL}`);
    await page.goto(TARGET_URL);

    const isLoginPage = await page.locator('#username').isVisible().catch(() => false);
    if (isLoginPage) {
      console.log('🔐 Iniciando sesión en LightData...');
      await page.fill('#username', LIGHTDATA_USERNAME);
      await page.fill('#password', LIGHTDATA_PASSWORD);
      await page.click('#btnlogin');
      await page.waitForSelector('#username', { state: 'hidden', timeout: 30000 });
      await context.storageState({ path: STATE_FILE });
      console.log('💾 Sesión guardada.');
    }

    console.log('⏳ Esperando carga de la app...');
    await page.waitForSelector('table tbody tr', { timeout: 15000 });

    console.log('🧹 Limpiando alertas iniciales de la app...');
    await page.evaluate(() => {
      try {
        if (typeof Swal !== 'undefined' && typeof Swal.close === 'function') Swal.close();
      } catch (e) {}
      try {
        const btn = document.querySelector('.swal-button, .swal2-confirm, .swal2-close');
        if (btn) btn.click();
      } catch (e) {}
      try {
        document.querySelectorAll('.swal-overlay, .swal2-container, .sweet-alert, .swal-modal').forEach(el => el.remove());
      } catch (e) {}
    });
    await page.waitForTimeout(1000);

    console.log('📂 Abriendo formulario de Alta Individual...');
    await page.evaluate(() => appEnviosFlexIndividual.open());
    await page.waitForSelector('#envio_altaIndividual_destinatario_nombre', { state: 'visible', timeout: 5000 });

    // Rellenar formulario
    console.log('✏️ Rellenando campos del formulario...');
    
    // Formatear fecha de venta a DD/MM/YYYY
    const dateObj = order.created_at ? new Date(order.created_at) : new Date();
    const day = String(dateObj.getDate()).padStart(2, '0');
    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
    const year = dateObj.getFullYear();
    const dateVentaFormatted = `${day}/${month}/${year}`;
    
    await page.fill('#envio_altaIndividual_idml', order.external_order_number || '');
    await page.fill('#envio_altaIndividual_tracking', trackingCode);
    await page.fill('#envio_altaIndividual_fechaventa', dateVentaFormatted); // Campo obligatorio corregido
    let cleanPhone = String(order.customer_phone || '').replace(/[^\d+]/g, '');
    if (cleanPhone.length < 6) {
      cleanPhone = '999999999';
    }
    
    await page.fill('#envio_altaIndividual_destinatario_nombre', order.customer_name || 'Sin Nombre');
    await page.fill('#envio_altaIndividual_destinatario_telefono', cleanPhone);
    await page.fill('#envio_altaIndividual_destinatario_email', order.customer_email || 'correo@temp.com');
    await page.fill('#envio_altaIndividual_referencia', 'CARRIER EXTERNO');
    await page.fill('#envio_altaIndividual_observacion', order.shipping_complement || '');

    // Procesar dirección
    let address = order.shipping_address || '';
    let street = address;
    let number = 'S/N'; // Fallback a S/N
    const numMatch = address.match(/^(.*?)\s+(\d+)\s*(.*)$/);
    if (numMatch) {
      street = numMatch[1].trim();
      number = numMatch[2].trim();
      if (numMatch[3]) {
        street += ' ' + numMatch[3].trim();
      }
    }
    await page.fill('#envio_altaIndividual_direccion_calle', street);
    await page.fill('#envio_altaIndividual_direccion_numero', number);

    // Seleccionar Comuna
    const comunaName = order.shipping_city || '';
    console.log(`🏙️ Seleccionando comuna: ${comunaName}`);
    try {
      await page.selectOption('#envio_altaIndividual_direccion_localidad', { label: comunaName });
    } catch (e) {
      console.warn(`⚠️ Advertencia: No se pudo seleccionar la comuna "${comunaName}" exactamente. Buscando coincidencia parcial...`);
      const matchedValue = await page.evaluate((comuna) => {
        const select = document.querySelector('#envio_altaIndividual_direccion_localidad');
        if (!select) return null;
        const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        const target = norm(comuna);
        for (const opt of select.options) {
          if (norm(opt.text).includes(target) || target.includes(norm(opt.text))) {
            return opt.value;
          }
        }
        return null;
      }, comunaName);

      if (matchedValue) {
        await page.selectOption('#envio_altaIndividual_direccion_localidad', matchedValue);
        console.log(`✅ Comuna resuelta a opción valor: ${matchedValue}`);
      } else {
        console.warn(`❌ No se encontró coincidencia de comuna. Se deja la predeterminada.`);
      }
    }

    // Interceptar la respuesta del API de altaEnvio para atrapar el did generado
    let createdDid = null;
    page.on('response', async (response) => {
      if (response.url().includes('altaEnvio')) {
        try {
          const text = await response.text();
          console.log(`🌐 Interceptada respuesta de altaEnvio. Status: ${response.status()}`);
          console.log(`🌐 Contenido crudo de respuesta: ${text}`);
          
          let json;
          try {
            json = JSON.parse(text);
          } catch (e) {
            console.error('⚠️ Error al parsear JSON de respuesta:', e.message);
          }

          if (json) {
            if (json.estado) {
              let innerJson = {};
              if (json.response && typeof json.response === 'string') {
                try {
                  innerJson = JSON.parse(json.response);
                } catch (e) {
                  console.error('⚠️ Error al parsear JSON interno de response:', e.message);
                }
              }
              createdDid = json.didsProcesados || json.dids || json.did || innerJson.did || innerJson.idenvio || (json.detalle && json.detalle.dids);
              console.log(`🌐 API altaEnvio respondió con éxito. did/dids capturado: ${createdDid}`);
            } else {
              console.error(`❌ API altaEnvio reportó error interno en JSON:`, json.mensaje || json.error || json);
            }
          }
        } catch (e) {
          console.error('⚠️ Error al leer respuesta de red:', e.message);
        }
      }
    });

    console.log('💾 Presionando guardar...');
    await page.click('#btnguardarrenvioI');
    
    // Esperar a que aparezca cualquier modal de alerta (SweetAlert)
    console.log('⏳ Esperando modal de SweetAlert...');
    const swalPopupSelector = '.swal2-popup, .swal-modal, .sweet-alert';
    await page.waitForSelector(swalPopupSelector, { state: 'visible', timeout: 5000 }).catch(() => {
      console.warn('⚠️ No se detectó SweetAlert visible en 5 segundos.');
    });

    // Leer el título y texto de la alerta para diagnóstico
    const swalTitle = await page.evaluate(() => {
      const el = document.querySelector('.swal2-title, .swal-title, .sweet-alert h2');
      return el ? el.innerText.trim() : null;
    });
    const swalText = await page.evaluate(() => {
      const el = document.querySelector('.swal2-html-container, .swal2-content, .swal-text, .sweet-alert p');
      return el ? el.innerText.trim() : null;
    });
    console.log(`💬 Alerta SweetAlert detectada: [Título: "${swalTitle}"] [Texto: "${swalText}"]`);

    if (args.dryRun) {
      console.log('🚫 [Dry Run] Cancelando subida para evitar crear envíos reales de prueba.');
      await page.click('button:has-text("Volver"), button.swal2-cancel, button.swal-button--cancel').catch(() => {});
      console.log('🏁 [Dry Run] Prueba individual finalizada con éxito (datos correctos y formulario rellenado).');
      return;
    }

    // Si es una alerta de advertencia o error, no continuar
    const isErrorOrWarning = swalTitle && (
      swalTitle.toLowerCase().includes('error') || 
      swalTitle.toLowerCase().includes('debe') || 
      swalTitle.toLowerCase().includes('vac') ||
      swalTitle.toLowerCase().includes('obligatorio')
    );
    if (isErrorOrWarning) {
      console.error(`❌ ERROR: El alta no pudo continuar debido a una validación fallida de LightData: "${swalTitle}" - "${swalText}"`);
      await page.click('button:has-text("Volver"), button:has-text("OK"), button.swal2-confirm').catch(() => {});
      return;
    }

    // Confirmar en el diálogo Swal si es confirmación
    console.log('🤝 Confirmando alerta SweetAlert...');
    const confirmButton = page.locator('button:has-text("Si, subir"), button.swal2-confirm, button.swal-button--confirm').first();
    if (await confirmButton.isVisible()) {
      await confirmButton.click();
    } else {
      console.warn('⚠️ No se encontró el botón de confirmación "Si, subir". Intentando hacer clic en el botón confirm predeterminado.');
      await page.click('button.swal2-confirm, button.swal-button--confirm').catch(() => {});
    }

    // Esperar respuesta de la creación (AJAX) de forma dinámica
    console.log('⏳ Esperando respuesta de la creación (AJAX)...');
    let retries = 0;
    while (!createdDid && retries < 30) {
      await page.waitForTimeout(500);
      retries++;
    }

    if (!createdDid) {
      console.error('❌ ERROR: No se pudo capturar el ID de envío (did) desde la respuesta de red de altaEnvio.');
      // Imprimir el estado actual del DOM de SweetAlert por si cambió
      const postSwalTitle = await page.evaluate(() => {
        const el = document.querySelector('.swal2-title, .swal-title');
        return el ? el.innerText.trim() : null;
      });
      console.log(`💬 Estado final de alerta SweetAlert: [${postSwalTitle}]`);
      process.exit(1);
    }

    // Descargar etiqueta usando el did capturado (fetch directo en el navegador)
    console.log(`📥 Descargando etiqueta desde el Print Server para el did: ${createdDid}...`);
    
    if (!fs.existsSync(DOWNLOADS_DIR)){
      fs.mkdirSync(DOWNLOADS_DIR);
    }
    const pdfPath = path.join(DOWNLOADS_DIR, `label_${createdDid}.pdf`);

    let pdfBase64 = null;
    try {
      pdfBase64 = await page.evaluate(async (did) => {
        const planPremiumOMayor = [11, 24, 19, 47, 36, 34, 35, 44, 40, 51, 52];
        const plan = "16";
        const tipo = planPremiumOMayor.includes(plan * 1) ? 1 : 2;

        const data = {
          "didEmpresa": 61,
          "didEnvios": [did],
          "tipoEtiqueta": 1, // Cambiado a formato 10x15
          "calidad": 0,
          "quien": 108
        };

        const response = await fetch("https://printserver.lightdata.app/print/etiqueta", {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(data)
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const buffer = await response.arrayBuffer();
        
        // Convertir ArrayBuffer a Base64 en el navegador
        let binary = '';
        const bytes = new Uint8Array(buffer);
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
      }, createdDid);

      // Guardar localmente
      fs.writeFileSync(pdfPath, Buffer.from(pdfBase64, 'base64'));
      console.log(`💾 Etiqueta guardada localmente en: ${pdfPath} (Tamaño: ${pdfBase64.length} caracteres Base64)`);
    } catch (downloadErr) {
      console.error('❌ ERROR al descargar la etiqueta mediante fetch en página:', downloadErr.message);
      return;
    }

    // Actualizar el pedido en Supabase
    console.log('📡 Actualizando pedido en Supabase...');
    const cleanDid = String(createdDid).trim();
    const trackingUrlVal = `https://alphagroup.lightdata.com.ar/tracking.php?token=${cleanDid}d54df4s8a88`;
    const fechaProcesamientoVal = getFechaProcesamiento();
    const isLabelOnlySingle = cliLabelOnly || order.raw_lightdata_data?.label_only === true;
    const isHeldOrderSingle = Boolean(
      order.wms_on_hold === true ||
      order.raw_shopify_data?.wms_on_hold?.active === true ||
      order.raw_woocommerce_data?.wms_on_hold?.active === true ||
      order.raw_jumpseller_data?.wms_on_hold?.active === true
    );
    const updatedOrderData = isLabelOnlySingle
      ? {
          tracking_number: cleanDid,
          tracking_url: trackingUrlVal,
          label_base64: pdfBase64,
          raw_lightdata_data: {
            ...(order.raw_lightdata_data || {}),
            ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
            ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
            did: cleanDid,
            id: cleanDid,
            tracking: order.external_order_number || String(idPedido),
            tracking_url: trackingUrlVal,
            status: 'A retirar',
            courier: 'CARRIER EXTERNO',
            comercio: order.comercio,
            label_only: false,
            last_mode: 'label_only'
          }
        }
      : {
          tracking_number: cleanDid, // Usar el ID de LightData como tracking
          tracking_url: trackingUrlVal,
          courier: 'CARRIER EXTERNO',
          label_base64: pdfBase64,
          ...(!isHeldOrderSingle ? { estado_wms: 'En preparación' } : {}),
          fecha_procesamiento: fechaProcesamientoVal,
          agenda: 'RM',
          operador: 'ALPHA',
          raw_lightdata_data: {
            ...(order.raw_lightdata_data || {}),
            ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
            ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
            did: cleanDid,
            id: cleanDid,
            tracking: order.external_order_number || String(idPedido),
            tracking_url: trackingUrlVal,
            status: 'A retirar',
            courier: 'CARRIER EXTERNO',
            comercio: order.comercio,
            label_only: false,
            last_mode: 'full'
          }
        };

    if (!isLabelOnlySingle) {
      // Actualizar bodega de los order_items correspondientes a la sucursal de pickeo antes del cambio de estado
      const targetWarehouseId = getWarehouseIdFromSucursal(order.sucursal_pickeo);
      const { error: itemsUpdateError } = await supabase
        .from('order_items')
        .update({ warehouse_id: targetWarehouseId })
        .eq('order_id', idPedido);

      if (itemsUpdateError) {
        console.warn('⚠️ Error al actualizar bodega de los order_items:', itemsUpdateError.message);
      }
    }

    // Sincronizar en lightdata_envios y enviar al Picker ANTES de publicar tracking_number en orders,
    // para que pollForLightDataTracking del navegador encuentre el pedido ya creado en active_orders y no lo inserte por duplicado.
    try {
      const fullDestAddress = [(order.shipping_address || '').trim(), (order.shipping_city || '').trim()].filter(Boolean).join(' - ');
      await supabase.from('lightdata_envios').upsert({
        id: cleanDid,
        tracking: order.external_order_number || String(idPedido),
        comercio: order.comercio || null,
        courier: 'CARRIER EXTERNO',
        nombre_destinatario: order.customer_name || null,
        direccion_destino: fullDestAddress || null,
        tracking_url: trackingUrlVal,
        status: 'A retirar',
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' });
      console.log(`✅ Registro sincronizado en lightdata_envios para DID ${cleanDid} (Pedido: ${order.external_order_number})`);
    } catch (ldErr) {
      console.warn('⚠️ No se pudo guardar en lightdata_envios:', ldErr.message);
    }

    if (!isLabelOnlySingle) {
      const mergedOrder = {
        ...order,
        ...updatedOrderData
      };
      try {
        await sendSingleOrderToPicker(mergedOrder);
      } catch (pickerErr) {
        console.error('❌ Error al enviar al sistema Picker:', pickerErr.message);
      }
    } else {
      console.log(`🏷️ [SOLO ETIQUETA] Pedido ${order.external_order_number || idPedido}: omitiendo actualización de bodegas, estado WMS y envío al Picker.`);
    }

    const { error: updateError } = await supabase
      .from('orders')
      .update(updatedOrderData)
      .eq('id', idPedido);

    if (updateError) {
      console.error('❌ Error al guardar datos en Supabase:', updateError.message);
    } else {
      console.log('🎉 Sincronización individual completada con éxito en orders.');
    }

    // Limpiar archivo temporal
    if (fs.existsSync(pdfPath)) {
      fs.unlinkSync(pdfPath);
    }

  } catch (err) {
    console.error('❌ Excepción durante handleIndividualMode:', err.message);
  } finally {
    await browser.close();
  }
}

/**
 * Modo Masivo: Obtiene órdenes pendientes de un comercio y realiza una carga masiva por Excel
 */
async function handleBulkMode(limiteCarga) {
  console.log(`🔄 Iniciando procesamiento masivo de envíos (límite: ${limiteCarga})...`);
  
  let query = supabase.from('orders').select('*, order_items (quantity, product_id, warehouse_id, tag, is_gift, campaign_id, is_picking_request, products(id, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2))');

  if (typeof args.orderIds === 'string' && args.orderIds.trim() !== '') {
    const idsList = args.orderIds.split(',').map(id => id.trim()).filter(Boolean);
    console.log(`🔍 Filtrando búsqueda por ${idsList.length} IDs específicos seleccionados en el WMS...`);
    query = query.in('id', idsList);
  } else {
    // Obtener pedidos que tengan courier 'LIGHTDATA' o 'PENDIENTE_LIGHTDATA' u operador 'ALPHA' y no tengan tracking ni etiqueta
    query = query
      .or('and(operador.eq.ALPHA,tracking_number.is.null),and(operador.eq.ALPHA,tracking_number.eq.No informado),and(courier.eq.LIGHTDATA,tracking_number.is.null),and(courier.eq.PENDIENTE_LIGHTDATA,tracking_number.is.null)')
      .is('label_base64', null)
      .eq('estado_wms', 'En preparación')
      .limit(limiteCarga);
  }

  const { data: pendingOrders, error: fetchError } = await query;

  if (fetchError) {
    console.error('❌ Error al recuperar pedidos pendientes:', fetchError.message);
    return;
  }

  if (!pendingOrders || pendingOrders.length === 0) {
    console.log('ℹ️ No hay pedidos pendientes de etiqueta en LightData.');
    return;
  }

  console.log(`📦 Encontrados ${pendingOrders.length} pedidos listos para procesar masivamente.`);

  // Filtrar pedidos válidos por dirección y comuna soportada (solo si la agenda es RM)
  const activeOrdersList = [];
  for (const order of pendingOrders) {
    const addrCheckBulk = evaluateOrderAddressNode(order);
    if (addrCheckBulk.status === 'invalid') {
      const issueSummary = (addrCheckBulk.issues || []).map(i => i.message).join(' | ') || 'Dirección incompleta o inválida';
      console.warn(`⚠️ Omitiendo pedido ${order.external_order_number || order.id}: dirección inválida (${issueSummary}).`);
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .eq('comercio', order.comercio)
          .maybeSingle();
        const userId = profile?.id || order.merchant_id;

        await supabase
          .from('incidencias')
          .insert({
            user_id: userId,
            comercio: order.comercio,
            title: `Dirección inválida (Masivo) - Pedido ${order.external_order_number || order.id}`,
            description: `Se omitió el pedido ${order.external_order_number || order.id} de la emisión masiva en LightData por error en dirección.\nDirección: "${order.shipping_address || '(vacía)'}" | Complemento: "${order.shipping_complement || '-'}" | Comuna: "${order.shipping_city || '(vacía)'}".\nMotivo: ${issueSummary}.`,
            type: 'pedido',
            severity: 'critico',
            status: 'pendiente',
            solution: ''
          });
        console.log(`✅ Incidencia registrada por dirección inválida para pedido ${order.external_order_number || order.id}.`);
      } catch (innerErr) {
        console.error('Error al registrar incidencia de dirección en masivo:', innerErr);
      }
      continue;
    }

    if (!isComunaSupported(order.shipping_city)) {
      console.warn(`⚠️ Omitiendo pedido ${order.external_order_number || order.id}: comuna "${order.shipping_city}" no es soportada por LightData (NoFlex RM).`);
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .eq('comercio', order.comercio)
          .maybeSingle();
        const userId = profile?.id || order.merchant_id;
        
        await supabase
          .from('incidencias')
          .insert({
            user_id: userId,
            comercio: order.comercio,
            title: `Comuna no soportada (Masivo) - Pedido ${order.external_order_number || order.id}`,
            description: `El pedido ${order.external_order_number || order.id} tiene la comuna "${order.shipping_city}", la cual no es soportada por LightData (NoFlex RM). Por favor, asigne otro transportista.`,
            type: 'pedido',
            severity: 'critico',
            status: 'pendiente',
            solution: ''
          });
        console.log(`✅ Incidencia registrada para pedido omitido ${order.external_order_number || order.id}.`);
      } catch (innerErr) {
        console.error('Error al registrar incidencia de comuna en masivo:', innerErr);
      }
      continue;
    }
    activeOrdersList.push(order);
  }

  if (activeOrdersList.length === 0) {
    console.log('ℹ️ No quedan pedidos con comunas soportadas para procesar en LightData en este lote.');
    return;
  }

  // Generar Excel según la plantilla de importación
  const excelRows = [];
  
  // Cabeceras oficiales
  const headers = [
    'Numero de tracking',
    'Fecha de venta',
    'Valor declarado',
    'Peso declarado',
    'Destinatario',
    'Teléfono de contacto',
    'Dirección',
    'Comuna',
    'Observaciones',
    'Email',
    'Referencia',
    '4 Total a cobrar',
    '1 Logistica Inversa'
  ];

  excelRows.push(headers);

  // Mapear cada orden al formato
  for (const order of activeOrdersList) {
    const sigla = await getCommerceSigla(order.comercio);
    const trackingCode = generateTrackingCode(sigla, order.external_order_number, order.id);
    
    const street = order.shipping_address || '';
    const comuna = resolveExactLightDataComuna(order.shipping_city || '');
    let phone = String(order.customer_phone || '').replace(/[^\d+]/g, '');
    if (phone.length < 6) {
      phone = '999999999';
    }
    const email = order.customer_email || 'correo@temp.com';

    const orderDate = new Date(order.created_at);
    const day = String(orderDate.getDate()).padStart(2, '0');
    const month = String(orderDate.getMonth() + 1).padStart(2, '0');
    const year = orderDate.getFullYear();
    const formattedDate = `${day}/${month}/${year}`;

    // Rellenar fila
    excelRows.push([
      trackingCode,                                // Numero de tracking
      formattedDate,                               // Fecha de venta (DD/MM/YYYY)
      order.total_value || 0,                      // Valor declarado
      1,                                           // Peso declarado (por defecto 1 kg)
      order.customer_name || 'Sin Nombre',         // Destinatario
      phone,                                       // Teléfono de contacto
      street,                                      // Dirección
      comuna,                                      // Comuna
      order.shipping_complement || '-',             // Observaciones
      email,                                       // Email
      'CARRIER EXTERNO',                           // Referencia
      '',                                          // 4 Total a cobrar
      ''                                           // 1 Logistica Inversa
    ]);
  }

  // Escribir archivo Excel temporal
  if (!fs.existsSync(DOWNLOADS_DIR)){
    fs.mkdirSync(DOWNLOADS_DIR);
  }
  const excelPath = path.join(DOWNLOADS_DIR, `import_${Date.now()}.xlsx`);
  const ws = xlsx.utils.aoa_to_sheet(excelRows);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'Importacion');
  xlsx.writeFile(wb, excelPath);

  console.log(`📄 Excel de importación creado en: ${excelPath}`);

  const isCI = !!process.env.GITHUB_ACTIONS;
  const browser = await chromium.launch({
    headless: isCI || process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = fs.existsSync(STATE_FILE)
    ? await browser.newContext({ storageState: STATE_FILE })
    : await browser.newContext();

  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await setupPageResourceBlocking(page);

  try {
    console.log(`Navegando a: ${TARGET_URL}`);
    await page.goto(TARGET_URL);

    const isLoginPage = await page.locator('#username').isVisible().catch(() => false);
    if (isLoginPage) {
      console.log('🔐 Iniciando sesión...');
      await page.fill('#username', LIGHTDATA_USERNAME);
      await page.fill('#password', LIGHTDATA_PASSWORD);
      await page.click('#btnlogin');
      await page.waitForSelector('#username', { state: 'hidden', timeout: 30000 });
      await context.storageState({ path: STATE_FILE });
    }

    console.log('⏳ Esperando carga de la app...');
    await page.waitForSelector('table tbody tr', { timeout: 15000 });

    console.log('🧹 Limpiando alertas iniciales de la app...');
    await page.evaluate(() => {
      try {
        if (typeof Swal !== 'undefined' && typeof Swal.close === 'function') Swal.close();
      } catch (e) {}
      try {
        const btn = document.querySelector('.swal-button, .swal2-confirm, .swal2-close');
        if (btn) btn.click();
      } catch (e) {}
      try {
        document.querySelectorAll('.swal-overlay, .swal2-container, .sweet-alert, .swal-modal').forEach(el => el.remove());
      } catch (e) {}
    });
    await page.waitForTimeout(1000);

    console.log('📂 Abriendo importador masivo (NoFlex)...');
    await page.evaluate(() => {
      $(".modulesWin").css("display", "none");
      $("#enviosNoFlex_listado").css("display", "block");
      appEnviosNoFlex.open();
    });
    await page.waitForTimeout(2000);
    
    // Cargar archivo
    console.log('📤 Subiendo archivo Excel a LightData...');
    await page.locator('#fileInputSubirEnviosNoflex').first().setInputFiles(excelPath);

    // Esperar a que el Excel sea parseado y cargado en la tabla de pre-subida
    console.log('⏳ Esperando renderizado de la tabla de pre-subida...');
    await page.waitForFunction(() => document.querySelectorAll('#listado_enviosNoflex_presubida tr').length > 0, { timeout: 15000 });
    const loadedRows = await page.locator('#listado_enviosNoflex_presubida tr').count();
    console.log(`📋 Filas cargadas en previsualización: ${loadedRows}`);

    // Verificar si el validador interno de LightData marcó errores
    const hasFormatError = await page.evaluate(() => {
      const errorCells = document.querySelectorAll('#listado_enviosNoflex_presubida td[style*="background-color:tomato"], #listado_enviosNoflex_presubida td[style*="tomato"]');
      return errorCells.length > 0;
    });

    if (hasFormatError) {
      throw new Error('El archivo Excel contiene celdas marcadas con error por LightData.');
    }

    // Interceptar llamadas AJAX del procesamiento masivo
    let createdDidsList = [];
    page.on('response', async (response) => {
      const url = response.url();
      if (url.includes('controlador.php') || url.includes('altaEnvio')) {
        try {
          const text = await response.text();
          console.log(`🌐 Interceptada respuesta de subida masiva (${url}). Raw: ${text.slice(0, 300)}`);
          let json;
          try {
            json = JSON.parse(text);
          } catch (e) {}
          if (json) {
            let innerJson = {};
            if (json.response && typeof json.response === 'string') {
              try {
                innerJson = JSON.parse(json.response);
              } catch (e) {}
            }
            const dids = json.didsProcesados || json.dids || innerJson.dids || innerJson.didsProcesados || innerJson.did || json.did || (json.detalle && json.detalle.dids);
            if (dids) {
              const str = Array.isArray(dids) ? dids.join(',') : String(dids);
              const items = str.split(',').map(d => d.trim()).filter(Boolean);
              createdDidsList.push(...items);
              console.log(`🌐 Controlador masivo respondió con dids: ${items.join(',')}`);
            }
          }
        } catch (e) {
          console.error('⚠️ Error al leer/parsear respuesta masiva:', e.message);
        }
      }
    });

    console.log('⚙️ Iniciando procesamiento...');
    await page.locator('a[onclick*="appEnviosNoFlex.subirmodelo"]').first().click();
    
    // Esperar a que el SweetAlert de confirmación aparezca
    await page.waitForSelector('.swal2-container, .swal-overlay, .swal-modal, .sweet-alert', { state: 'visible', timeout: 10000 });

    // Confirmar diálogo Swal
    console.log('🤝 Confirmando alerta SweetAlert...');
    const confirmButton = page.locator('button:has-text("Si, subir"), button.swal2-confirm, button.swal-button--confirm, button.swal-button').first();
    await confirmButton.click({ timeout: 5000 });

    // Esperar respuesta de inserción de forma reactiva (timeout dinámico según cantidad de filas: mín 90s, máx 4 min)
    const maxWaitMs = Math.min(240000, Math.max(90000, loadedRows * 3500));
    const maxRetries = Math.ceil(maxWaitMs / 500);
    console.log(`⏳ Esperando respuesta de la creación masiva (máx ${Math.round(maxWaitMs / 1000)}s para ${loadedRows} filas)...`);
    let retries = 0;
    while (createdDidsList.length === 0 && retries < maxRetries) {
      await page.waitForTimeout(500);

      // Fallback: verificar si la variable global didaimprimir fue poblada en el contexto de la página
      if (createdDidsList.length === 0 && retries > 10) {
        try {
          const windowDids = await page.evaluate(() => {
            if (typeof didaimprimir !== 'undefined' && didaimprimir) return String(didaimprimir);
            if (typeof window.didaimprimir !== 'undefined' && window.didaimprimir) return String(window.didaimprimir);
            return null;
          });
          if (windowDids) {
            const items = windowDids.split(',').map(d => d.trim()).filter(Boolean);
            if (items.length > 0) {
              createdDidsList.push(...items);
              console.log(`🌐 Capturados dids desde variable de página didaimprimir: ${items.join(',')}`);
            }
          }
        } catch (e) {}
      }

      retries++;
    }

    if (createdDidsList.length === 0) {
      console.error('❌ ERROR: No se pudieron capturar los dids de la respuesta de subida.');
      const postSwal = await page.evaluate(() => {
        const title = document.querySelector('.swal2-title, .swal-title, .sweet-alert h2')?.innerText;
        const text = document.querySelector('.swal2-html-container, .swal-text, .sweet-alert p')?.innerText;
        return { title, text };
      }).catch(() => null);
      if (postSwal) {
        console.error(`💬 Estado SweetAlert al fallar: [Título: "${postSwal.title}"] [Texto: "${postSwal.text}"]`);
      }
      throw new Error('No se pudieron capturar los dids de la respuesta de subida.');
    }

    const listDids = [...new Set(createdDidsList)];
    console.log(`📋 Total de DIDs reportados por el controlador de LightData: ${listDids.length}`);

    // =========================================================================
    // BLINDAJE: Conciliar DIDs con pedidos reales de forma estricta por referencia/destinatario
    // NUNCA asignar por índice de array (listDids[index]), para evitar desfases si una fila es omitida.
    // =========================================================================
    console.log(`🛡️ [BLINDAJE] Consultando información de seguimiento para ${listDids.length} DIDs creados en LightData...`);

    const ldTrackingList = await Promise.all(listDids.map(async did => {
      try {
        const res = await fetch(`https://alphagroup.lightdata.com.ar/tracking.php?token=${did}d54df4s8a88`);
        if (!res.ok) return { did: String(did), destinatario: null, localidad: null, nroGuia: null, trackingUrl: `https://alphagroup.lightdata.com.ar/tracking.php?token=${did}d54df4s8a88` };
        const html = await res.text();
        const destMatch = html.match(/id="destinatario"[^>]*><i[^>]*>[^<]*<\/i>([^<]+)<\/p>/i);
        const locMatch = html.match(/id="localidad"[^>]*><i[^>]*>[^<]*<\/i>([^<]+)<\/p>/i);
        const guiaMatch = html.match(/id="nroGuia"[^>]*>([^<]+)<\/p>/i);
        return {
          did: String(did),
          destinatario: destMatch ? destMatch[1].trim() : null,
          localidad: locMatch ? locMatch[1].trim() : null,
          nroGuia: guiaMatch ? guiaMatch[1].trim() : null,
          trackingUrl: `https://alphagroup.lightdata.com.ar/tracking.php?token=${did}d54df4s8a88`
        };
      } catch (e) {
        return {
          did: String(did),
          destinatario: null,
          localidad: null,
          nroGuia: null,
          trackingUrl: `https://alphagroup.lightdata.com.ar/tracking.php?token=${did}d54df4s8a88`
        };
      }
    }));

    // Sincronizar en background con la tabla lightdata_envios
    const ldUpserts = ldTrackingList
      .filter(item => item.destinatario)
      .map(item => ({
        id: item.did,
        nombre_destinatario: item.destinatario,
        direccion_destino: item.localidad,
        tracking_url: item.trackingUrl,
        updated_at: new Date().toISOString()
      }));
    if (ldUpserts.length > 0) {
      supabase.from('lightdata_envios').upsert(ldUpserts, { onConflict: 'id' }).then(() => {}).catch(() => {});
    }

    // Funciones auxiliares para normalización y coincidencia estricta 1 a 1
    function normStr(s) {
      return String(s || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '');
    }

    function calculateMatchScore(order, ldItem) {
      if (!ldItem || !ldItem.destinatario) return 0;
      let score = 0;

      // 1. Coincidencia con nroGuia si contiene el número de orden externo
      if (ldItem.nroGuia) {
        const guiaNorm = normStr(ldItem.nroGuia);
        const extNorm = normStr(order.external_order_number);
        if (extNorm && (guiaNorm.includes(extNorm) || extNorm.includes(guiaNorm))) {
          score += 100;
        }
      }

      // 2. Coincidencia de nombre de destinatario (palabras completas >= 3 letras)
      const destNorm = normStr(ldItem.destinatario);
      const custWords = String(order.customer_name || '').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .split(/\s+/).filter(w => w.length >= 3);

      let wordMatches = 0;
      custWords.forEach(w => {
        if (destNorm.includes(w)) wordMatches++;
      });

      if (custWords.length > 0 && wordMatches === custWords.length) {
        score += 70;
      } else if (wordMatches >= 2 || (custWords.length === 1 && wordMatches === 1)) {
        score += 50;
      } else if (wordMatches === 1 && custWords.length > 1) {
        score += 25;
      }

      // 3. Coincidencia de comuna / localidad
      const cityNorm = normStr(order.shipping_city);
      const locNorm = normStr(ldItem.localidad);
      if (cityNorm && locNorm && (locNorm.includes(cityNorm) || cityNorm.includes(locNorm))) {
        score += 30;
      }

      // 4. Coincidencia de número de dirección
      const numMatch = String(order.shipping_address || '').match(/\d+/g);
      if (numMatch) {
        numMatch.forEach(n => {
          if (n.length >= 2 && locNorm.includes(n)) score += 20;
        });
      }

      return score;
    }

    // Generar candidatos de coincidencia orden-DID con puntaje mínimo >= 20
    const candidates = [];
    for (let i = 0; i < activeOrdersList.length; i++) {
      const order = activeOrdersList[i];
      for (let j = 0; j < ldTrackingList.length; j++) {
        const ld = ldTrackingList[j];
        let score = calculateMatchScore(order, ld);
        // Si la cantidad total coincide y están en la misma posición relativa del Excel, bonificar correspondencia
        if (activeOrdersList.length === ldTrackingList.length && i === j) {
          score += 25;
        }
        if (score >= 20) {
          candidates.push({ order, ld, score, orderIdx: i, ldIdx: j });
        }
      }
    }

    // Ordenar de mayor a menor puntuación para asegurar los emparejamientos más fuertes primero
    candidates.sort((a, b) => b.score - a.score);

    const matchedOrderIds = new Set();
    const matchedDids = new Set();
    const verifiedOrderMatches = [];

    for (const cand of candidates) {
      if (!matchedOrderIds.has(cand.order.id) && !matchedDids.has(cand.ld.did)) {
        matchedOrderIds.add(cand.order.id);
        matchedDids.add(cand.ld.did);
        verifiedOrderMatches.push({
          order: cand.order,
          did: cand.ld.did,
          trackingUrl: cand.ld.trackingUrl,
          score: cand.score
        });
        console.log(`🎯 [MATCH EXACTO] Pedido ${cand.order.external_order_number} (${cand.order.customer_name}) -> DID ${cand.ld.did} (${cand.ld.destinatario}) [Score: ${cand.score}]`);
      }
    }

    // Si la cantidad de pedidos y DIDs es idéntica y quedaron pedidos sin emparejar:
    if (activeOrdersList.length === ldTrackingList.length && matchedOrderIds.size < activeOrdersList.length) {
      const unassignedOrders = activeOrdersList.filter(o => !matchedOrderIds.has(o.id));
      const unassignedDids = ldTrackingList.filter(l => !matchedDids.has(l.did));
      if (unassignedOrders.length === unassignedDids.length) {
        for (let k = 0; k < unassignedOrders.length; k++) {
          const uOrder = unassignedOrders[k];
          const uLd = unassignedDids[k];
          matchedOrderIds.add(uOrder.id);
          matchedDids.add(uLd.did);
          verifiedOrderMatches.push({
            order: uOrder,
            did: uLd.did,
            trackingUrl: uLd.trackingUrl,
            score: 50 // Match por correspondencia posicional estricta 1:1
          });
          console.log(`🎯 [MATCH POSICIONAL 1:1] Pedido ${uOrder.external_order_number} -> DID ${uLd.did}`);
        }
      }
    }

    const unmatchedOrders = activeOrdersList.filter(o => !matchedOrderIds.has(o.id));
    for (const unOrder of unmatchedOrders) {
      console.warn(`🚨 [OMISIÓN LIGHTDATA] El pedido ${unOrder.external_order_number} (${unOrder.customer_name}) no tuvo coincidencia verificada en LightData. NO se le asignará un DID ajeno.`);
      try {
        await supabase
          .from('incidencias')
          .insert({
            comercio: unOrder.comercio,
            title: `Error generación LightData - Pedido ${unOrder.external_order_number || unOrder.id}`,
            description: `El pedido ${unOrder.external_order_number || unOrder.id} (${unOrder.customer_name}) fue omitido o rechazado durante la subida masiva a LightData. No se generó etiqueta y no se envió al Picker para evitar cruces.`,
            type: 'pedido',
            severity: 'critico',
            status: 'pendiente'
          });
      } catch (_) {}
    }

    // 2. Descargar etiqueta térmica individual para cada pedido verificado (en paralelo controlado)
    console.log(`📥 Descargando etiquetas individuales para ${verifiedOrderMatches.length} pedidos verificados...`);
    await runWithConcurrency(verifiedOrderMatches, 6, async (matchItem) => {
      const didNum = parseInt(matchItem.did, 10);
      try {
        const printResponse = await fetch("https://printserver.lightdata.app/print/etiqueta", {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            "didEmpresa": 61,
            "didEnvios": [didNum],
            "tipoEtiqueta": 1, // Formato 10x15
            "calidad": 0,
            "quien": 108
          })
        });

        if (printResponse.ok) {
          const printBuffer = await printResponse.arrayBuffer();
          matchItem.labelBase64 = Buffer.from(printBuffer).toString('base64');
          console.log(`💾 Etiqueta descargada para pedido ${matchItem.order.external_order_number} (DID ${matchItem.did}, ${matchItem.labelBase64.length} chars)`);
        } else {
          console.warn(`⚠️ Error del Print Server al descargar etiqueta para DID ${matchItem.did}: ${printResponse.status}`);
        }
      } catch (printErr) {
        console.error(`❌ Excepción al descargar etiqueta del Print Server para DID ${matchItem.did}:`, printErr.message);
      }
    });

    // 3. Actualizar en Supabase y enviar al Picker únicamente los pedidos con DID verificado
    console.log(`📡 Actualizando ${verifiedOrderMatches.length} pedidos verificados en Supabase y sincronizando al Picker...`);
    const fechaProcesamientoVal = getFechaProcesamiento();

    // Guardar en lightdata_envios con referencia de pedido completa para que envios_unificados funcione de inmediato
    const bulkLdUpserts = verifiedOrderMatches.map(m => {
      const fullDest = [(m.order.shipping_address || '').trim(), (m.order.shipping_city || '').trim()].filter(Boolean).join(' - ');
      return {
        id: String(m.did).trim(),
        tracking: m.order.external_order_number || String(m.order.id),
        comercio: m.order.comercio || null,
        courier: 'CARRIER EXTERNO',
        nombre_destinatario: m.order.customer_name || null,
        direccion_destino: fullDest || null,
        tracking_url: m.trackingUrl,
        status: 'A retirar',
        updated_at: new Date().toISOString()
      };
    });
    if (bulkLdUpserts.length > 0) {
      try {
        await supabase.from('lightdata_envios').upsert(bulkLdUpserts, { onConflict: 'id' });
        console.log(`✅ ${bulkLdUpserts.length} envíos vinculados en lightdata_envios.`);
      } catch (upsertErr) {
        console.warn('⚠️ Error al actualizar lightdata_envios:', upsertErr.message);
      }
    }

    await runWithConcurrency(verifiedOrderMatches, 6, async (matchItem) => {
      const { order, did, trackingUrl, labelBase64 } = matchItem;

      const isLabelOnlyBulk = cliLabelOnly || order.raw_lightdata_data?.label_only === true;
      const isHeldOrderBulk = Boolean(
        order.wms_on_hold === true ||
        order.raw_shopify_data?.wms_on_hold?.active === true ||
        order.raw_woocommerce_data?.wms_on_hold?.active === true ||
        order.raw_jumpseller_data?.wms_on_hold?.active === true
      );
      const updatedOrderData = isLabelOnlyBulk
        ? {
            tracking_number: did,
            tracking_url: trackingUrl,
            label_base64: labelBase64 || null,
            raw_lightdata_data: {
              ...(order.raw_lightdata_data || {}),
              ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
              ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
              did: did,
              id: did,
              tracking: order.external_order_number,
              tracking_url: trackingUrl,
              courier: 'CARRIER EXTERNO',
              comercio: order.comercio,
              status: 'A retirar',
              label_only: false,
              last_mode: 'label_only'
            }
          }
        : {
            tracking_number: did,
            tracking_url: trackingUrl,
            courier: 'CARRIER EXTERNO',
            label_base64: labelBase64 || null,
            ...(!isHeldOrderBulk ? { estado_wms: 'En preparación' } : {}),
            fecha_procesamiento: fechaProcesamientoVal,
            agenda: 'RM',
            operador: 'ALPHA',
            raw_lightdata_data: {
              ...(order.raw_lightdata_data || {}),
              ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
              ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
              did: did,
              id: did,
              tracking: order.external_order_number,
              tracking_url: trackingUrl,
              courier: 'CARRIER EXTERNO',
              comercio: order.comercio,
              status: 'A retirar',
              label_only: false,
              last_mode: 'full'
            }
          };

      if (!isLabelOnlyBulk) {
        const targetWarehouseId = getWarehouseIdFromSucursal(order.sucursal_pickeo);
        const mergedOrder = {
          ...order,
          ...updatedOrderData
        };
        // Actualizar bodega y enviar al Picker ANTES de publicar tracking_number en orders,
        // para evitar condición de carrera con pollForLightDataTracking del navegador WMS.
        await Promise.all([
          supabase
            .from('order_items')
            .update({ warehouse_id: targetWarehouseId })
            .eq('order_id', order.id),
          sendSingleOrderToPicker(mergedOrder).catch((pickerErr) => {
            console.error(`❌ Error al enviar la orden ${order.external_order_number} al Picker:`, pickerErr.message);
          })
        ]);
      } else {
        console.log(`🏷️ [SOLO ETIQUETA] Pedido ${order.external_order_number || order.id}: guardando solo tracking y etiqueta sin modificar bodegas, estado ni Picker.`);
      }

      const { error: updateError } = await supabase
        .from('orders')
        .update(updatedOrderData)
        .eq('id', order.id);

      if (updateError) {
        console.error(`⚠️ Error al actualizar orden ${order.external_order_number}:`, updateError.message);
      }
    });

    console.log(`🎉 Carga masiva completada: ${verifiedOrderMatches.length} pedidos vinculados exactamente, ${unmatchedOrders.length} omitidos sin riesgo de desfase.`);

    // Limpiar archivos temporales
    if (fs.existsSync(excelPath)) fs.unlinkSync(excelPath);

  } catch (err) {
    console.error('❌ Excepción durante handleBulkMode:', err.message);
    throw err;
  } finally {
    if (browser) await browser.close();
  }
}

/**
 * Obtiene la sigla del comercio resolviéndola desde Supabase
 */
async function getCommerceSigla(comercioName) {
  if (!comercioName) return 'STK';
  const key = comercioName.trim();
  if (commerceSiglaCache.has(key)) {
    return commerceSiglaCache.get(key);
  }
  
  const { data, error } = await supabase
    .from('v_comercios_config')
    .select('sigla')
    .eq('nombre', key)
    .maybeSingle();

  if (error || !data) {
    if (!allComerciosConfigCache) {
      const { data: list } = await supabase.from('v_comercios_config').select('sigla, nombre');
      allComerciosConfigCache = list || [];
    }
    const match = allComerciosConfigCache.find(c => c.nombre && c.nombre.toLowerCase().includes(key.toLowerCase()));
    const resolved = match ? match.sigla.trim().toUpperCase() : 'STK';
    commerceSiglaCache.set(key, resolved);
    return resolved;
  }
  
  const resolved = data.sigla.trim().toUpperCase();
  commerceSiglaCache.set(key, resolved);
  return resolved;
}

main();
