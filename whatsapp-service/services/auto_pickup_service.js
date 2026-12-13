/**
 * Servicio de Automatización de Retiros para Stocka WMS
 * 
 * Reglas de Negocio:
 * 1. Categoría de entrega: RETIRO (o método con palabras clave de retiro).
 * 2. Bodega por defecto: Sucursal Ñuñoa (Matriz Ñuñoa).
 * 3. Estado de pago: Pagado ('paid', 'pagado').
 * 4. Control de Stock:
 *    - Si NO hay stock suficiente en Sucursal Ñuñoa: NO se envía a preparación y Stox emite alerta de quiebre.
 *    - Si HAY stock suficiente: Pasa a 'En preparación', se envía al Picker y Stox notifica confirmación.
 * 5. Acción WMS: Pasa a 'En preparación', agenda='RETIRO', operador='SUCURSAL ÑUÑOA', sucursal_pickeo='Sucursal Ñuñoa'.
 * 6. Acción Picker: Se inserta en active_orders del Picker y se registra en store_pickups con PIN.
 * 7. Acción WhatsApp: Stox notifica al grupo de operaciones.
 */

const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const { sendWhatsAppMessage, sendWhatsAppDocument } = require('./whatsapp_client');
const { generatePickupLabelPDF } = require('./label_pdf_service');
const { buildPickerOrderMeta, resolveProductImageForPicker } = require('./picker_order_meta');

// Cargar variables de entorno
const envPath = path.join(__dirname, '../.env');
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

const WMS_URL = process.env.SUPABASE_URL || env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const WMS_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVqdGpmYXVjbnhiaWtyd2p3d2R1Iiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc3OTgzMTE4NSwiZXhwIjoyMDk1NDA3MTg1fQ.YX4okf4XNkkVQaU0XbbRtm4SNRTqvwEVNd7ubc4PGe8';

const PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';

const NUNOA_WAREHOUSE_ID = '973da888-8a63-4790-a08f-919e1af41a93'; // Matriz Ñuñoa

const OLD_COORDINACION_GROUP = '120363043911687615@g.us';
const NOTIFICACIONES_STOX_GROUP = '120363413357945543@g.us';

function resolveTargetGroup(group) {
  const g = group || process.env.TARGET_WA_GROUP;
  if (!g || g === OLD_COORDINACION_GROUP) {
    return NOTIFICACIONES_STOX_GROUP;
  }
  return g;
}

const DEFAULT_GROUP_JID = resolveTargetGroup();
const IMPRESIONES_GROUP_JID = process.env.IMPRESIONES_WA_GROUP || '120363423098929019@g.us'; // IMPRESIONES - general

// Solo procesar pedidos creados desde hoy en adelante (02 de Septiembre de 2026 en adelante)
const AUTO_PICKUP_CUTOFF_DATE = process.env.AUTO_PICKUP_CUTOFF_DATE || '2026-09-02T00:00:00.000-04:00';

// Desfase de seguridad para pedidos de retiro (por defecto 5 minutos)
// Permite que la plataforma de origen termine de ingresar los ítems y que el cliente no edite inmediatamente
const AUTO_PICKUP_DELAY_MINUTES = parseInt(process.env.AUTO_PICKUP_DELAY_MINUTES || '5', 10);

// Archivo persistente para evitar repetir alertas de quiebre de stock sobre el mismo pedido
const SHORTAGE_LOG_FILE = path.join(__dirname, '../shortage_alerts_sent.json');

// Helper para resolver el SKU que se envía al Picker en active_orders (prioridad: CBAR WMS > CBAR Origen > SKU)
function resolvePickerSku(prod, order, commerceStrict = false) {
  const cbarWms = prod?.barcode_wms && String(prod.barcode_wms).trim();
  const originBarcode = prod?.barcode && String(prod.barcode).trim();
  const sendWms = prod?.send_barcode_wms_to_picker !== false;
  const sendOrigin = Boolean(prod?.send_barcode_to_picker || prod?.picking_match_strict || commerceStrict);
  if (cbarWms && sendWms) return cbarWms;
  if (sendOrigin && originBarcode) return originBarcode;
  return (prod?.sku || order?.sku || 'SKU-TEMP');
}

function loadShortageAlertsMap() {
  try {
    if (fs.existsSync(SHORTAGE_LOG_FILE)) {
      return JSON.parse(fs.readFileSync(SHORTAGE_LOG_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('Error cargando shortage_alerts_sent.json:', e.message);
  }
  return {};
}

function saveShortageAlertsMap(map) {
  try {
    fs.writeFileSync(SHORTAGE_LOG_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch (e) {
    console.error('Error guardando shortage_alerts_sent.json:', e.message);
  }
}

function hasShortageBeenNotified(orderId) {
  const map = loadShortageAlertsMap();
  return !!map[orderId];
}

function markShortageAsNotified(orderId, orderNo) {
  const map = loadShortageAlertsMap();
  map[orderId] = { orderNo, notifiedAt: new Date().toISOString() };
  saveShortageAlertsMap(map);
}

function clearShortageNotified(orderId) {
  const map = loadShortageAlertsMap();
  if (map[orderId]) {
    delete map[orderId];
    saveShortageAlertsMap(map);
  }
}

// Horario de Operaciones: Lunes a Sábado de 10:00 a 17:30 hrs (Hora de Chile)
// Los días Domingo y Feriados de Fiestas Patrias (17, 18, 19 Septiembre) el bot no opera ni envía mensajes.
const OPERATING_HOURS = {
  startHour: 10,
  startMinute: 0,
  endHour: 17,
  endMinute: 30,
  timeZone: 'America/Santiago'
};

// Días feriados en los que no opera el bot
const HOLIDAYS_CHILE = [
  '2026-09-17', // Feriado Fiestas Patrias
  '2026-09-18', // Fiestas Patrias (Independencia Nacional)
  '2026-09-19'  // Fiestas Patrias (Glorias del Ejército)
];

function getSantiagoDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: OPERATING_HOURS.timeZone }).format(date);
}

function isSundayInChile(date = new Date()) {
  const dayOfWeek = new Intl.DateTimeFormat('en-US', {
    timeZone: OPERATING_HOURS.timeZone,
    weekday: 'short'
  }).format(date);
  return dayOfWeek === 'Sun';
}

function isHolidayInChile(date = new Date()) {
  const dateStr = getSantiagoDateStr(date);
  return HOLIDAYS_CHILE.includes(dateStr);
}

function isNonWorkingDayInChile(date = new Date()) {
  if (isSundayInChile(date)) {
    return { isNonWorking: true, reason: 'Hoy es Domingo' };
  }
  if (isHolidayInChile(date)) {
    const dateStr = getSantiagoDateStr(date);
    return { isNonWorking: true, reason: `Feriado de Fiestas Patrias (${dateStr})` };
  }
  return { isNonWorking: false };
}

function isWithinOperatingHours() {
  const now = new Date();

  // 1. Validar día de la semana y feriados: No operar domingos ni feriados de Fiestas Patrias
  const nonWorking = isNonWorkingDayInChile(now);
  if (nonWorking.isNonWorking) {
    return false;
  }

  const formatter = new Intl.DateTimeFormat('es-CL', {
    timeZone: OPERATING_HOURS.timeZone,
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(now);
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  const currentTotal = hour * 60 + minute;

  const startTotal = OPERATING_HOURS.startHour * 60 + OPERATING_HOURS.startMinute; // 10:00 -> 600
  const endTotal = OPERATING_HOURS.endHour * 60 + OPERATING_HOURS.endMinute;       // 17:30 -> 1050

  return currentTotal >= startTotal && currentTotal <= endTotal;
}

const wmsClient = createClient(WMS_URL, WMS_KEY);
const pickerClient = createClient(PICKER_URL, PICKER_KEY);

function generatePin() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let pin = '';
  for (let i = 0; i < 6; i++) {
    pin += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return pin;
}

/**
 * Inserta órdenes en active_orders del Picker con reintentos automáticos
 */
async function insertActiveOrdersWithRetry(client, payloads, orderNo, maxRetries = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await client.from('active_orders').delete().eq('order_number', orderNo);
      const { error } = await client.from('active_orders').insert(payloads);
      if (!error) {
        return true;
      }
      lastError = error;
      console.warn(`[AutoPickup] ⚠️ Intento ${attempt}/${maxRetries} falló al insertar en active_orders para ${orderNo}: ${error.message}`);
    } catch (err) {
      lastError = err;
      console.warn(`[AutoPickup] ⚠️ Intento ${attempt}/${maxRetries} excepción al insertar en active_orders para ${orderNo}: ${err.message}`);
    }
    if (attempt < maxRetries) {
      await new Promise(res => setTimeout(res, 500 * attempt));
    }
  }
  throw new Error(`Fallo definitivo insertando en Picker active_orders tras ${maxRetries} intentos: ${lastError?.message || lastError}`);
}

/**
 * Procesa un pedido individual para validarlo, enviarlo a preparación y notificar por WhatsApp
 */
async function autoProcessSinglePickupOrder(orderId, options = {}) {
  const targetGroup = resolveTargetGroup(options.targetGroup);
  const dryRun = options.dryRun || false;

  console.log(`[AutoPickup] Analizando pedido ${orderId}...`);

  // 1. Obtener la orden con sus ítems y productos
  const { data: order, error: orderErr } = await wmsClient
    .from('orders')
    .select(`
      id,
      external_order_number,
      comercio,
      merchant_id,
      customer_name,
      customer_email,
      customer_phone,
      shipping_address,
      shipping_city,
      shipping_complement,
      shipping_method,
      categoria_entrega,
      payment_status,
      origen,
      external_platform,
      status,
      courier,
      raw_shopify_data,
      raw_woocommerce_data,
      raw_tiendanube_data,
      raw_jumpseller_data,
      raw_meli_data,
      raw_falabella_data,
      raw_paris_data,
      raw_walmart_data,
      raw_ripley_data,
      estado_wms,
      agenda,
      operador,
      sucursal_pickeo,
      created_at,
      order_items (
        id,
        product_id,
        quantity,
        warehouse_id,
        tag,
        is_gift,
        campaign_id,
        is_picking_request,
        products (
          id, comercio, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms,
          send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker,
          color, talla, variable_1, variable_2,
          raw_paris_data, raw_falabella_data, raw_jumpseller_data, raw_tiendanube_data, raw_woocommerce_data, raw_meli_data, raw_ripley_data
        )
      )
    `)
    .eq('id', orderId)
    .single();

  if (orderErr || !order) {
    throw new Error(`Orden no encontrada: ${orderErr?.message}`);
  }

  // 2. Validar Condiciones de Negocio
  if (order.created_at && new Date(order.created_at) < new Date(AUTO_PICKUP_CUTOFF_DATE) && !options.force) {
    return { skipped: true, reason: `Pedido anterior a la fecha de activación de automatización (${AUTO_PICKUP_CUTOFF_DATE})` };
  }

  // 2.0 Validar desfase de seguridad (salvo que sea forzado)
  if (order.created_at && !options.force && !options.ignoreDelay) {
    const orderAgeMs = Date.now() - new Date(order.created_at).getTime();
    const minDelayMs = AUTO_PICKUP_DELAY_MINUTES * 60 * 1000;
    if (orderAgeMs < minDelayMs) {
      const remainingSecs = Math.ceil((minDelayMs - orderAgeMs) / 1000);
      const remainingMins = Math.ceil(remainingSecs / 60);
      return {
        skipped: true,
        reason: `Pedido en periodo de desfase de seguridad (${Math.round(orderAgeMs / 1000)}s de creado). Se procesará automáticamente en ~${remainingMins} min para asegurar sincronización completa de productos.`
      };
    }
  }

  const orderNo = String(order.external_order_number || order.id);

  // 2.1 Verificar si el pedido ya registra completado/retirado en el historial del Picker (validando fecha >= creación del pedido)
  const { data: pickerHistoryRaw } = await pickerClient
    .from('history_logs')
    .select('id, estado, fecha, hora, created_at, comentarios')
    .eq('pedido', orderNo)
    .in('estado', ['Completado', 'Completado-Asistido', 'Listo para retiro', 'LISTO PARA RETIRO', 'Retirado', 'RETIRADO'])
    .order('created_at', { ascending: false })
    .limit(5);

  const ordCreatedMs = order.created_at ? new Date(order.created_at).getTime() : 0;
  const pickerHistory = (pickerHistoryRaw || []).filter(h => {
    if (!ordCreatedMs) return true;
    const hCreatedMs = h.created_at ? new Date(h.created_at).getTime() : 0;
    let hMs = hCreatedMs;
    if (h.fecha && /^\d{4}-\d{2}-\d{2}$/.test(String(h.fecha).trim())) {
      const horaPart = /^\d{2}:\d{2}(:\d{2})?$/.test(String(h.hora || '').trim()) ? String(h.hora).trim() : '12:00:00';
      const fMs = new Date(`${String(h.fecha).trim()}T${horaPart.length === 5 ? horaPart + ':00' : horaPart}-03:00`).getTime();
      if (!isNaN(fMs) && (!hCreatedMs || Math.abs(hCreatedMs - fMs) > 2 * 24 * 60 * 60 * 1000)) hMs = fMs;
    }
    return !hMs || hMs >= (ordCreatedMs - 18 * 60 * 60 * 1000);
  });

  if (pickerHistory && pickerHistory.length > 0) {
    const historicalStatus = pickerHistory[0].estado;
    const isHistRetirado = ['RETIRADO', 'ENTREGADO'].includes(String(historicalStatus || '').trim().toUpperCase());
    const targetHistWms = isHistRetirado ? 'Entregado' : 'Listo para retiro';
    const targetHistStatus = isHistRetirado ? 'retirado' : 'listo para retiro';
    console.log(`⚠️ Pedido ${orderNo} YA REGISTRA HISTORIAL en Picker ("${historicalStatus}"). Sincronizando WMS a "${targetHistWms}" sin re-envío.`);
    
    // Sincronizar WMS al estado real de retiro (con salida de stock idempotente)
    await wmsClient
      .from('orders')
      .update({
        estado_wms: targetHistWms,
        status: targetHistStatus,
        stock_descontado: true,
        categoria_entrega: 'RETIRO',
        agenda: 'RETIRO',
        operador: 'SUCURSAL ÑUÑOA'
      })
      .eq('id', order.id);

    return {
      skipped: true,
      reason: `El pedido ya cuenta con registro histórico completado en el Picker ("${historicalStatus}"). Se sincronizó WMS a ${targetHistWms}.`
    };
  }

  const isRetiro = (order.categoria_entrega === 'RETIRO') || 
                   (order.shipping_method && /retiro|pickup|centro|sucursal/i.test(order.shipping_method));
  
  const isManualOrder = /manual/i.test(order.origen || '') ||
                        /manual/i.test(order.external_platform || '') ||
                        order.raw_shopify_data?.manual_order === true;

  const isPaid = (order.payment_status && /paid|pagado/i.test(order.payment_status)) ||
                 (isManualOrder && !order.payment_status);

  // Obtener la configuración del comercio para verificar bodega por defecto
  let commerceDefaultWarehouse = null;
  if (order.comercio) {
    const { data: comConfig } = await wmsClient
      .from('comercios_adicional_config')
      .select('default_warehouse_id')
      .eq('comercio', order.comercio)
      .maybeSingle();
    commerceDefaultWarehouse = comConfig?.default_warehouse_id;
  }

  const sucLow = String(order.sucursal_pickeo || '').trim().toLowerCase();
  const hasExplicitNonNunoaSucursal = Boolean(sucLow && !/ñuñoa|nunoa/i.test(sucLow));
  const opLow = String(order.operador || '').trim().toLowerCase();
  const shipLow = String(order.shipping_method || '').trim().toLowerCase();
  const hasExplicitNonNunoaShip = /la\s*reina|recoleta/i.test(shipLow);

  const isNunoa = !hasExplicitNonNunoaSucursal && (
    /ñuñoa|nunoa/i.test(sucLow) ||
    (!sucLow && !hasExplicitNonNunoaShip && (
      /ñuñoa|nunoa/i.test(opLow) ||
      /ñuñoa|nunoa|campo\s*de\s*deportes|campos\s*de\s*deportes/i.test(shipLow) ||
      commerceDefaultWarehouse === NUNOA_WAREHOUSE_ID ||
      !commerceDefaultWarehouse
    ))
  );

  if (!isRetiro) {
    return { skipped: true, reason: `No es categoría RETIRO (categoria_entrega: ${order.categoria_entrega}, shipping_method: ${order.shipping_method})` };
  }

  if (!isPaid) {
    return { skipped: true, reason: `Estado de pago no es pagado (payment_status: ${order.payment_status})` };
  }

  if (!isNunoa) {
    return { skipped: true, reason: `Bodega no corresponde a Sucursal Ñuñoa (sucursal_pickeo: ${order.sucursal_pickeo}, operador: ${order.operador}, defaultWarehouse: ${commerceDefaultWarehouse})` };
  }

  // 2.4 Validar que el pedido tenga ítems registrados en WMS
  const orderItems = order.order_items || [];
  if (orderItems.length === 0) {
    console.warn(`[AutoPickup] ⚠️ Pedido #${orderNo} no tiene ítems en WMS order_items. Omitiendo auto-procesado a la espera de sincronización de ítems.`);
    return {
      skipped: true,
      reason: `El pedido #${orderNo} aún no tiene ítems registrados en WMS. Se omite para evitar enviar pedidos sin SKU al Picker.`
    };
  }

  // 2.5 Validación de Stock en Bodega Ñuñoa y consulta en otras sucursales
  const physicalItems = orderItems.filter(oi => !oi.products?.is_virtual && oi.products?.id);
  if (physicalItems.length === 0) {
    console.warn(`[AutoPickup] ⚠️ Pedido #${orderNo} no contiene productos físicos con ID válido.`);
    return {
      skipped: true,
      reason: `El pedido #${orderNo} no contiene productos físicos válidos para preparar en bodega.`
    };
  }
  const stockShortages = [];

  if (physicalItems.length > 0) {
    const productIds = Array.from(new Set(physicalItems.map(oi => oi.products.id)));
    const { data: allInvData, error: invErr } = await wmsClient
      .from('inventory')
      .select('product_id, warehouse_id, quantity, reserved_quantity, warehouses (id, name)')
      .in('product_id', productIds);

    if (invErr) {
      console.error(`[AutoPickup] Error consultando inventario para ${orderNo}:`, invErr.message);
    }

    const nunoaInvMap = {};
    const otherBranchesMap = {}; // pId -> Array of { name, quantity }

    (allInvData || []).forEach(inv => {
      const pId = inv.product_id;
      const qty = inv.quantity || 0;
      const reserved = inv.reserved_quantity || 0;
      const available = Math.max(0, qty - reserved);
      const wId = inv.warehouse_id;
      const wName = inv.warehouses?.name || 'Otra Bodega';

      if (wId === NUNOA_WAREHOUSE_ID) {
        nunoaInvMap[pId] = (nunoaInvMap[pId] || 0) + available;
      } else {
        if (!otherBranchesMap[pId]) otherBranchesMap[pId] = [];
        otherBranchesMap[pId].push({ name: wName, quantity: available });
      }
    });

    const requiredMap = {};
    for (const oi of physicalItems) {
      const pId = oi.products.id;
      const qtyReq = parseInt(oi.quantity, 10) || 1;
      requiredMap[pId] = (requiredMap[pId] || 0) + qtyReq;
    }

    for (const pId of Object.keys(requiredMap)) {
      const required = requiredMap[pId];
      const availableNunoa = nunoaInvMap[pId] || 0;
      if (availableNunoa < required) {
        const itemObj = physicalItems.find(oi => oi.products.id === pId);
        
        // Formatear disponibilidad en otras sucursales
        const otherStockList = (otherBranchesMap[pId] || [])
          .filter(b => b.quantity > 0)
          .map(b => `${b.name} (${b.quantity} un)`);
        
        const otherBranchesSummary = otherStockList.length > 0
          ? otherStockList.join(', ')
          : 'Sin stock en otras bodegas';

        stockShortages.push({
          productId: pId,
          sku: itemObj?.products?.sku || 'Sin SKU',
          name: itemObj?.products?.name || 'Producto',
          required,
          availableNunoa,
          otherBranchesSummary
        });
      }
    }
  }

  const nowFormatted = new Date().toLocaleString('es-CL', {
    timeZone: 'America/Santiago',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });

  // SI HAY QUIEBRE DE STOCK: FRENAR Y ALERTAR (UNA SOLA VEZ)
  if (stockShortages.length > 0) {
    console.log(`⚠️ Pedido ${orderNo} NO TIENE STOCK SUFICIENTE en Sucursal Ñuñoa. Frenando envío a preparación...`);

    const alreadyNotified = hasShortageBeenNotified(order.id);
    let waResult = null;

    if (!alreadyNotified && !dryRun) {
      const shortagesText = stockShortages.map(s => [
        `• *${s.sku}* - ${s.name}:`,
        `  📍 _Sucursal Ñuñoa:_ ${s.availableNunoa} un (Requerido: ${s.required} un)`,
        `  🏢 _Otras sucursales:_ ${s.otherBranchesSummary}`
      ].join('\n')).join('\n\n');

      const shortageMessage = [
        `⚠️ *ALERTA: PEDIDO RETIRO SIN STOCK SUFICIENTE*`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `🏷️ *Comercio:* ${order.comercio || 'No asignado'}`,
        `🔢 *Orden:* #${orderNo}`,
        `👤 *Cliente:* ${order.customer_name || 'No informado'}`,
        `━━━━━━━━━━━━━━━━━━━━`,
        `❌ *Detalle de Quiebre:*`,
        shortagesText,
        `━━━━━━━━━━━━━━━━━━━━`,
        `⚠️ *Acción Requerida:* El pedido se mantuvo en espera para que el equipo revise el stock antes de procesar.`,
        `🕒 ${nowFormatted}`
      ].join('\n');

      console.log(`[AutoPickup] Enviando alerta de quiebre de stock por primera vez a ${targetGroup}...`);
      waResult = await sendWhatsAppMessage(targetGroup, shortageMessage);
      markShortageAsNotified(order.id, orderNo);
    } else if (alreadyNotified) {
      console.log(`[AutoPickup] ℹ️ Pedido ${orderNo} ya fue alertado previamente por falta de stock. Omitiendo mensaje repetido.`);
    }

    return {
      success: false,
      hasStockShortage: true,
      alreadyNotified,
      dryRun,
      orderNo,
      comercio: order.comercio,
      shortages: stockShortages,
      whatsappResult: waResult,
      message: alreadyNotified 
        ? 'Frenado por stock insuficiente (Alerta previa ya enviada).' 
        : 'Frenado por stock insuficiente. Alerta de quiebre enviada por Stox.'
    };
  }

  // SI TIENE STOCK SUFICIENTE: LIMPIAR ALERTA PREVIA SI EXISTIERA Y PROCEDER CON ENVÍO A PICKING
  clearShortageNotified(order.id);
  console.log(`✅ Pedido ${orderNo} CUMPLE todas las condiciones y TIENE STOCK. Ejecutando automatización...`);

  if (dryRun) {
    return {
      success: true,
      dryRun: true,
      orderNo,
      comercio: order.comercio,
      message: 'Validación y Stock exitosos (Modo Simulación)'
    };
  }

  // 3. Acción Picker: Insertar en active_orders del Picker (con reintentos automáticos)
  const nonPickingPhysical = physicalItems.filter(oi => !oi.is_picking_request);
  const pickableItems = nonPickingPhysical.length > 0 ? nonPickingPhysical : physicalItems;
  const totu = pickableItems.reduce((sum, oi) => sum + (parseInt(oi.quantity, 10) || 0), 0) || 1;
  const pickerPayloads = [];

  // Cargar Solicitudes de Picking e ítems de campaña en modo Solicitud de Picking
  let prItems = [];
  try {
    const { data: prData } = await wmsClient
      .from('order_picking_requests')
      .select('items, status')
      .eq('order_id', order.id)
      .maybeSingle();
    if (prData && Array.isArray(prData.items)) {
      prItems = [...prData.items];
    }
  } catch (_) {}

  const pickingReqItems = orderItems.filter(oi => oi.is_picking_request);
  pickingReqItems.forEach(pri => {
    const pSku = pri.products?.sku || '-';
    const pName = pri.products?.name || pSku;
    const pQty = parseInt(pri.quantity, 10) || 1;
    const reqId = pri.campaign_id ? `campaign_${pri.campaign_id}` : `item_req_${pri.product_id || pSku}`;
    const exists = prItems.some(r => r && (r.id === reqId || (pri.campaign_id && String(r.campaign_id) === String(pri.campaign_id))));
    if (!exists) {
      prItems.push({
        id: reqId,
        text: `🎁 [Campaña] Incluir ${pQty}x ${pName} (SKU: ${pSku})`,
        checked: false,
        checked_at: null,
        checked_by: null,
        is_campaign: true,
        campaign_id: pri.campaign_id || null,
        gift_sku: pSku,
        quantity: pQty
      });
    }
  });

  const hasPickingReqs = prItems.length > 0;
  const pickingReqsConfirmed = hasPickingReqs && prItems.every(i => i.checked || i.discarded);
  const baseObsText = String(order.raw_shopify_data?.note || order.raw_shopify_data?.notes || order.raw_shopify_data?.customer_note || '').trim();
  const pendingReqTexts = prItems.filter(i => !i.checked && !i.discarded).map(i => i.text);
  const pickingTagStr = pendingReqTexts.length > 0 ? `🚨 [SOLICITUD PICKING: ${pendingReqTexts.join('; ')}]` : '';
  const finalObsText = (pickingTagStr ? (baseObsText ? `${pickingTagStr} | ${baseObsText}` : pickingTagStr) : baseObsText).slice(0, 1000);

  const orderMeta = buildPickerOrderMeta({ ...order, agenda: 'RETIRO', categoria_entrega: 'RETIRO', operador: 'SUCURSAL ÑUÑOA' });

  pickableItems.forEach(oi => {
    const prod = oi.products || {};
    const opt = prod.options || {};
    const colorVal = prod.color || opt.color || null;
    const tallaVal = prod.talla || opt.talla || opt.size || null;
    const mangaVal = prod.variable_1 || opt.var1 || opt.manga || null;
    const cuelloVal = prod.variable_2 || opt.var2 || opt.cuello || null;
    const resolvedImg = resolveProductImageForPicker(prod, order);

    pickerPayloads.push({
      sucursal: 'Sucursal Ñuñoa',
      order_number: orderNo,
      agenda: 'RETIRO',
      quantity: parseInt(oi.quantity, 10) || 1,
      sku: resolvePickerSku(prod, order, prod.picking_match_strict),
      name: (prod.send_alias_to_picker && prod.alias && prod.alias.trim()) ? prod.alias.trim() : (prod.name || 'Producto WMS'),
      color: colorVal ? String(colorVal).trim() : null,
      color_bg: opt.color_bg || null,
      color_text: opt.color_text || null,
      talla: tallaVal ? String(tallaVal).trim() : null,
      manga: mangaVal ? String(mangaVal).trim() : null,
      cuello: cuelloVal ? String(cuelloVal).trim() : null,
      client_name: order.customer_name || 'Sin nombre',
      tracking: String(orderNo).replace(/[^a-zA-Z0-9]/g, '') || orderNo,
      operator: 'SUCURSAL ÑUÑOA',
      totu: totu,
      sheet_status: (hasPickingReqs && !pickingReqsConfirmed) ? 'Pendiente (Obs)' : 'EN PREPARACIÓN',
      observation: finalObsText,
      fecha: new Date().toISOString().split('T')[0],
      contact_data_q: order.customer_email || '',
      contact_data_r: order.customer_phone || '',
      contact_data_s: order.shipping_address || '',
      contact_data_t: order.shipping_city || '',
      contact_data_u: order.shipping_complement || '',
      extra_col_v: resolvedImg || '',
      comercio: order.comercio || 'STOCKA',
      created_by: 'Stox Bot (AutoPickup)',
      picking_match_strict: prod.picking_match_strict || false,
      has_picking_requests: hasPickingReqs,
      picking_requests_json: hasPickingReqs ? prItems : null,
      picking_requests_confirmed: pickingReqsConfirmed,
      platform: orderMeta.platform,
      platform_logo: orderMeta.platform_logo,
      shipping_method: orderMeta.shipping_method,
      payment_status: orderMeta.payment_status,
      coverage: orderMeta.coverage,
      order_tags: orderMeta.order_tags,
      order_sla: orderMeta.order_sla,
      platform_created_at: orderMeta.platform_created_at || null
    });
  });

  if (pickerPayloads.length > 0) {
    await insertActiveOrdersWithRetry(pickerClient, pickerPayloads, orderNo, 3);
    console.log(`[AutoPickup] ✅ Pedido ${orderNo} insertado exitosamente en Picker active_orders.`);
  }

  // 4. Registrar en Punto de Retiro (WMS store_pickups y Picker sucursal_pickups)
  const pin = generatePin();
  
  // 4.1 En WMS (store_pickups)
  try {
    const { data: wmsPickupExists } = await wmsClient
      .from('store_pickups')
      .select('id')
      .eq('pedido', orderNo)
      .maybeSingle();

    if (!wmsPickupExists) {
      const { data: maxIdData } = await wmsClient
        .from('store_pickups')
        .select('id')
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      const nextId = maxIdData ? (parseInt(maxIdData.id, 10) + 1) : 1;

      const { error: wmsInsErr } = await wmsClient.from('store_pickups').insert([{
        id: nextId,
        comercio: order.comercio,
        pedido: orderNo,
        nombre_apellido: order.customer_name,
        estado_pedido: 'NO PREPARADO',
        sucursal: 'Sucursal Ñuñoa',
        observaciones: `${order.customer_name || 'Cliente'} | Auto-ingreso Stox WMS`,
        pin_retiro: pin,
        marcar_retirado_web: false,
        avisado_x_mail: false,
        cant_mails_enviados: 0,
        notificado_automatico: false
      }]);
      if (wmsInsErr) console.error('[AutoPickup] Error insertando en WMS store_pickups:', wmsInsErr.message);
    }
  } catch (e) {
    console.error('[AutoPickup] Error en store_pickups WMS:', e.message);
  }

  // 4.2 En Picker (sucursal_pickups) - Módulo Punto de Retiro
  try {
    const { data: pickerPickupExists } = await pickerClient
      .from('sucursal_pickups')
      .select('id')
      .eq('pedido', orderNo)
      .maybeSingle();

    if (!pickerPickupExists) {
      const { error: pickerInsErr } = await pickerClient.from('sucursal_pickups').insert([{
        comercio: order.comercio,
        pedido: orderNo,
        nombre_apellido: order.customer_name,
        estado_pedido: 'NO PREPARADO',
        sucursal: 'Sucursal Ñuñoa',
        observaciones: `${order.customer_name || 'Cliente'} | Auto-ingreso Stox WMS`,
        pin_retiro: pin,
        marcar_retirado_web: false,
        avisado_x_mail: false,
        cant_mails_enviados: 0,
        notificado_automatico: false
      }]);
      if (pickerInsErr) console.error('[AutoPickup] Error insertando en Picker sucursal_pickups:', pickerInsErr.message);
    }
  } catch (e) {
    console.error('[AutoPickup] Error en sucursal_pickups Picker:', e.message);
  }

  // 5. Acción WMS: SOLO una vez confirmado el Picker, alinear bodega de ítems a Matriz Ñuñoa
  //    y actualizar orden a 'En preparación' (evita falsos quiebres en validación de stock por bodega previa)
  const { error: itemsWhErr } = await wmsClient
    .from('order_items')
    .update({ warehouse_id: NUNOA_WAREHOUSE_ID })
    .eq('order_id', order.id);

  if (itemsWhErr) {
    console.warn(`[AutoPickup] ⚠️ No se pudo pre-alinear warehouse_id en order_items para ${orderNo}:`, itemsWhErr.message);
  }

  const updatePayload = {
    estado_wms: 'En preparación',
    agenda: 'RETIRO',
    operador: 'SUCURSAL ÑUÑOA',
    sucursal_pickeo: 'Sucursal Ñuñoa'
  };

  const { error: updateErr } = await wmsClient
    .from('orders')
    .update(updatePayload)
    .eq('id', order.id);

  if (updateErr) throw new Error(`Error actualizando orden en WMS: ${updateErr.message}`);

  // 6. Acción WhatsApp: Stox notifica confirmación de auto-procesado
  const notificationText = [
    `📦 *NUEVO PEDIDO AUTO PROCESADO A PICKING*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `🏷️ *Comercio:* ${order.comercio || 'No asignado'}`,
    `🔢 *Orden:* #${orderNo}`,
    `👤 *Cliente:* ${order.customer_name || 'No informado'}`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `🚀 *Estado:* Enviado al sistema Picker para preparación inmediata.`,
    `🕒 ${nowFormatted}`
  ].join('\n');

  console.log(`[AutoPickup] Enviando notificación WhatsApp a ${targetGroup}...`);
  const waResult = await sendWhatsAppMessage(targetGroup, notificationText);

  // 7. Enviar Etiqueta PDF 10x15 al grupo IMPRESIONES - general
  let pdfResult = null;
  try {
    console.log(`[AutoPickup] Generando etiqueta PDF 10x15 para orden #${orderNo}...`);
    const labelPdfBuffer = await generatePickupLabelPDF(order, {
      courier: 'RETIRO',
      headComment: 'RETIRO EN SUCURSAL',
      footComment: ''
    });

    const captionText = [
      `🏷️ *ETIQUETA DE DESPACHO - RETIRO EN SUCURSAL*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📦 *Comercio:* ${order.comercio || 'No asignado'}`,
      `🔢 *Orden:* #${orderNo}`,
      `👤 *Cliente:* ${order.customer_name || 'No informado'}`,
      `📍 *Destino:* Sucursal Ñuñoa`,
      `🕒 ${nowFormatted}`
    ].join('\n');

    console.log(`[AutoPickup] Enviando etiqueta PDF a IMPRESIONES - general (${IMPRESIONES_GROUP_JID})...`);
    pdfResult = await sendWhatsAppDocument({
      to: IMPRESIONES_GROUP_JID,
      fileBuffer: labelPdfBuffer,
      fileName: `Etiqueta_${orderNo}.pdf`,
      caption: captionText,
      mimetype: 'application/pdf'
    });
  } catch (pdfErr) {
    console.error('[AutoPickup] Error generando o enviando etiqueta PDF:', pdfErr.message);
  }

  return {
    success: true,
    orderId: order.id,
    orderNo,
    comercio: order.comercio,
    whatsappResult: waResult,
    pdfResult
  };
}

/**
 * Escanea y procesa todos los pedidos pendientes de retiro que cumplan las condiciones
 */
async function processAllPendingPickups(options = {}) {
  // Validar horario de operaciones (10:00 a 17:30 hrs, Lunes a Sábado, excepto feriados)
  if (!options.force && !options.ignoreOperatingHours) {
    const nonWorking = isNonWorkingDayInChile();
    if (nonWorking.isNonWorking) {
      console.log(`[AutoPickup] ⏸️ ${nonWorking.reason}. Stox no envía mensajes ni procesa retiros. Se reanudará el próximo día hábil.`);
      return {
        skipped: true,
        reason: `${nonWorking.reason} (Día no operativo para el bot). Se reanuda el próximo día hábil a las 10:00 hrs.`,
        processed: 0,
        results: []
      };
    }

    if (!isWithinOperatingHours()) {
      const nowTimeStr = new Date().toLocaleTimeString('es-CL', { timeZone: OPERATING_HOURS.timeZone });
      console.log(`[AutoPickup] ⏸️ Fuera de horario operativo (10:00 a 17:30 hrs). Hora actual: ${nowTimeStr}. Los pedidos se procesarán automáticamente a partir de las 10:00 hrs.`);
      return {
        skipped: true,
        reason: `Fuera de horario operativo (10:00 a 17:30 hrs). Hora actual: ${nowTimeStr}`,
        processed: 0,
        results: []
      };
    }
  }

  console.log(`[AutoPickup] Buscando pedidos pendientes de retiro...`);

  // Calcular límite de tiempo según desfase configurado (ej. 5 minutos atrás)
  const cutoffTime = new Date(Date.now() - AUTO_PICKUP_DELAY_MINUTES * 60 * 1000).toISOString();

  let query = wmsClient
    .from('orders')
    .select('id, external_order_number, comercio, created_at')
    .eq('categoria_entrega', 'RETIRO')
    .or('payment_status.in.(paid,PAID,pagado,PAGADO),and(payment_status.is.null,origen.ilike.%manual%),and(payment_status.is.null,external_platform.ilike.%manual%)')
    .in('estado_wms', ['En procesamiento', 'Ingresado', 'no procesado'])
    .gte('created_at', AUTO_PICKUP_CUTOFF_DATE);

  if (!options.force && !options.ignoreDelay) {
    query = query.lte('created_at', cutoffTime);
  }

  const { data: pendingOrders, error } = await query
    .order('created_at', { ascending: false })
    .limit(options.limit || 20);

  if (error) {
    console.error('[AutoPickup] Error buscando órdenes pendientes:', error.message);
    return { error: error.message };
  }

  if (!pendingOrders || pendingOrders.length === 0) {
    console.log('[AutoPickup] No hay pedidos pendientes que requieran procesamiento.');
    return { processed: 0, results: [] };
  }

  console.log(`[AutoPickup] Encontrados ${pendingOrders.length} pedidos potenciales.`);
  const results = [];

  for (const o of pendingOrders) {
    try {
      const res = await autoProcessSinglePickupOrder(o.id, options);
      results.push({ id: o.id, orderNo: o.external_order_number, result: res });
    } catch (err) {
      console.error(`[AutoPickup] Error procesando ${o.external_order_number}:`, err.message);
      results.push({ id: o.id, orderNo: o.external_order_number, error: err.message });
    }
  }

  return { processed: results.length, results };
}

module.exports = {
  autoProcessSinglePickupOrder,
  processAllPendingPickups,
  NUNOA_WAREHOUSE_ID,
  DEFAULT_GROUP_JID
};
