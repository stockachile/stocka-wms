const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');

// ==========================================
// CARGAR ARCHIVO .ENV LOCALMENTE
// ==========================================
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

// ==========================================
// CONFIGURACIÓN DE SUPABASE
// ==========================================
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ ERROR: La variable de entorno SUPABASE_SERVICE_ROLE_KEY no está configurada.');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// ==========================================
// FUNCIÓN PRINCIPAL DE SINCRONIZACIÓN
// ==========================================
async function syncParisData() {
  console.log('🔄 Iniciando sincronización con París Marketplace (Cencosud API)...');

  try {
    // 1. Obtener todas las integraciones activas de París en Supabase
    let query = supabase
      .from('merchant_integrations')
      .select('*')
      .eq('platform', 'Paris')
      .eq('is_active', true);

    if (process.env.TARGET_COMERCIO) {
      query = query.ilike('comercio', process.env.TARGET_COMERCIO.trim());
    }

    const { data: integrations, error: intError } = await query;

    if (intError) {
      console.error('❌ Error al obtener integraciones desde Supabase:', intError.message);
      return;
    }

    if (!integrations || integrations.length === 0) {
      console.log('ℹ️ No hay integraciones activas de París configuradas.');
      return;
    }

    // 2. Procesar cada integración de forma independiente
    for (const integration of integrations) {
      console.log(`\n========================================`);
      console.log(`👤 Merchant ID: ${integration.merchant_id}`);
      console.log(`🔌 Plataforma: ${integration.platform}`);
      console.log(`🔗 URL Base: ${integration.shop_url}`);
      console.log(`========================================`);

      // Resolver dinámicamente el merchant_id real usando productos del comercio
      let activeMerchantId = integration.merchant_id;
      try {
        const { data: siblingProd } = await supabase
          .from('products')
          .select('merchant_id')
          .eq('comercio', integration.comercio)
          .limit(1)
          .maybeSingle();
        if (siblingProd && siblingProd.merchant_id) {
          activeMerchantId = siblingProd.merchant_id;
        }
      } catch (err) {
        console.error('Error al resolver merchant_id activo:', err.message);
      }
      
      if (activeMerchantId !== integration.merchant_id) {
        console.log(`Resolved Client Merchant ID: ${activeMerchantId}`);
        integration.merchant_id = activeMerchantId;
      }

      try {
        await syncMerchantOrders(integration);
        await supabase
          .from('merchant_integrations')
          .update({
            last_sync_at: new Date().toISOString(),
            last_sync_error: null
          })
          .eq('id', integration.id);
      } catch (merchantErr) {
        console.error(`❌ Error sincronizando Paris para ${integration.comercio}:`, merchantErr.message);
        await supabase
          .from('merchant_integrations')
          .update({
            last_sync_at: new Date().toISOString(),
            last_sync_error: merchantErr.message
          })
          .eq('id', integration.id);
      }
    }

    console.log('\n🎉 Sincronización finalizada.');
  } catch (err) {
    console.error('❌ Error general durante la sincronización:', err.message);
  }
}

/**
 * Convierte una fecha entregada por la API de París (Cencosud) a ISO UTC real.
 * La API de Cencosud serializa la hora local de Chile (America/Santiago) con un sufijo 'Z'
 * erróneo (ej. "2026-12-17T16:09:01.000Z" corresponde en realidad a las 16:09 hora Chile).
 * Si interpretarla como hora Chile produce un instante >15 min en el futuro, se respeta como UTC real.
 */
function parseParisDateTimeToIso(dateStr) {
  if (!dateStr) return new Date().toISOString();
  const s = String(dateStr).trim();
  if (/[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const rawHasZ = /[zZ]$/.test(s);
  const naiveIso = s.replace(/[zZ]$/, '').replace(' ', 'T');
  const probeUtc = new Date(`${naiveIso}Z`);
  if (isNaN(probeUtc.getTime())) {
    const fallback = new Date(s);
    return isNaN(fallback.getTime()) ? new Date().toISOString() : fallback.toISOString();
  }
  try {
    const getChileOffset = (refDate) => {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Santiago',
        timeZoneName: 'longOffset'
      }).formatToParts(refDate);
      const tzPart = parts.find(p => p.type === 'timeZoneName')?.value || 'GMT-03:00';
      const offsetMatch = tzPart.match(/([+-]\d{2}:\d{2})/);
      return offsetMatch ? offsetMatch[1] : '-03:00';
    };
    const offset = getChileOffset(probeUtc);
    let finalDate = new Date(`${naiveIso}${offset}`);
    if (!isNaN(finalDate.getTime())) {
      const refinedOffset = getChileOffset(finalDate);
      if (refinedOffset !== offset) {
        const refinedDate = new Date(`${naiveIso}${refinedOffset}`);
        if (!isNaN(refinedDate.getTime())) finalDate = refinedDate;
      }
      if (rawHasZ && finalDate.getTime() > Date.now() + 15 * 60 * 1000) {
        return probeUtc.toISOString();
      }
      return finalDate.toISOString();
    }
  } catch (_e) {
    const fallbackChile = new Date(`${naiveIso}-03:00`);
    if (!isNaN(fallbackChile.getTime())) {
      if (rawHasZ && fallbackChile.getTime() > Date.now() + 15 * 60 * 1000) {
        return probeUtc.toISOString();
      }
      return fallbackChile.toISOString();
    }
  }
  return probeUtc.toISOString();
}

/**
 * Sincroniza los pedidos de un cliente específico de París
 */
async function syncMerchantOrders(integration) {
  // Obtener sigla del comercio, bodega por defecto y configuración de prefijos por plataforma
  let siglaComercio = '';
  let prefijoOrigen = '';
  let agregarPrefijo = false; // Paris default is false
  let hasPlatConfig = false;
  let defaultWarehouseFromConfig = null;
  let comercioConfigId = null;

  if (integration.comercio) {
    try {
      const { data: configData } = await supabase
        .from('v_comercios_config')
        .select('id, sigla')
        .eq('nombre', integration.comercio)
        .maybeSingle();

      if (configData) {
        if (configData.sigla) siglaComercio = configData.sigla.trim().toUpperCase();
        if (configData.id) comercioConfigId = configData.id;
      }

      const { data: adicionalConfig } = await supabase
        .from('comercios_adicional_config')
        .select('comercio_id, default_warehouse_id, pedido_trae_sigla, plat_siglas_config')
        .eq('comercio', integration.comercio)
        .maybeSingle();

      if (adicionalConfig) {
        if (adicionalConfig.default_warehouse_id) {
          defaultWarehouseFromConfig = adicionalConfig.default_warehouse_id;
        }
        if (adicionalConfig.comercio_id && !comercioConfigId) {
          comercioConfigId = adicionalConfig.comercio_id;
        }
        const platConfig = (adicionalConfig.plat_siglas_config || {})['Paris'];
        if (platConfig) {
          hasPlatConfig = true;
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || '').trim().toUpperCase();
        } else {
          // Fallback legacy
          agregarPrefijo = false;
        }
      } else {
        // Fallback default
        agregarPrefijo = false;
      }
      console.log(`ℹ️ Configuración de prefijo para Paris: Sigla="${siglaComercio}", HasPlatConfig=${hasPlatConfig}, AgregarPrefijo=${agregarPrefijo}, PrefijoOrigen="${prefijoOrigen}"`);
    } catch (err) {
      console.error('⚠️ Error al consultar configuración de sigla para el comercio:', err.message);
    }
  }

  // A. Obtener o definir la bodega por defecto para el cliente (priorizando default_warehouse_id del comercio)
  let warehouseId = defaultWarehouseFromConfig || null;
  if (!warehouseId && comercioConfigId) {
    const { data: whByComercio } = await supabase
      .from('merchants_warehouses')
      .select('warehouse_id')
      .eq('merchant_id', comercioConfigId)
      .limit(1)
      .maybeSingle();
    if (whByComercio?.warehouse_id) warehouseId = whByComercio.warehouse_id;
  }
  if (!warehouseId) {
    const { data: whRel } = await supabase
      .from('merchants_warehouses')
      .select('warehouse_id')
      .eq('merchant_id', integration.merchant_id)
      .limit(1)
      .maybeSingle();
    if (whRel?.warehouse_id) warehouseId = whRel.warehouse_id;
  }
  if (!warehouseId) {
    // Buscar la primera bodega disponible en el WMS como fallback
    const { data: defaultWh } = await supabase.from('warehouses').select('id').limit(1).maybeSingle();
    if (defaultWh) {
      warehouseId = defaultWh.id;
    }
  }

  if (!warehouseId) {
    console.error(`❌ Error para Merchant ${integration.merchant_id}: No hay ninguna bodega configurada en el WMS.`);
    return;
  }

  // Cargar equivalencias de SKU para este comercio (con soporte de multiplicador)
  const skuMap = {};
  const skuMultMap = {};
  try {
    let { data: equivalences, error: eqErr } = await supabase
      .from('sku_equivalences')
      .select('platform_sku, master_sku, platform, quantity_multiplier')
      .eq('comercio', integration.comercio);
    if (eqErr) {
      ({ data: equivalences } = await supabase
        .from('sku_equivalences')
        .select('platform_sku, master_sku, platform')
        .eq('comercio', integration.comercio));
    }
    
    if (equivalences) {
      equivalences.filter(e => e.platform === 'Todas').forEach(e => {
        if (e.platform_sku && e.master_sku) {
          const clean = e.platform_sku.trim().replace(/\s+/g, '');
          const mTrim = e.master_sku.trim();
          const mult = Math.max(1, Number(e.quantity_multiplier || 1));
          skuMap[clean] = mTrim;
          skuMap[clean.toUpperCase()] = mTrim;
          skuMultMap[clean] = mult;
          skuMultMap[clean.toUpperCase()] = mult;
        }
      });
      equivalences.filter(e => e.platform === 'Paris').forEach(e => {
        if (e.platform_sku && e.master_sku) {
          const clean = e.platform_sku.trim().replace(/\s+/g, '');
          const mTrim = e.master_sku.trim();
          const mult = Math.max(1, Number(e.quantity_multiplier || 1));
          skuMap[clean] = mTrim;
          skuMap[clean.toUpperCase()] = mTrim;
          skuMultMap[clean] = mult;
          skuMultMap[clean.toUpperCase()] = mult;
        }
      });
    }
  } catch (err) {
    console.error('⚠️ Error al cargar equivalencias de SKU:', err.message);
  }

  // B. Normalizar URL base de la API de Cencosud
  let baseUrl = integration.shop_url.trim();
  if (!baseUrl.startsWith('http://') && !baseUrl.startsWith('https://')) {
    baseUrl = 'https://' + baseUrl;
  }
  if (baseUrl.endsWith('/')) {
    baseUrl = baseUrl.slice(0, -1);
  }

  try {
    // 1. Consultar órdenes usando API Key directo como Bearer Token (formato vigente Cencosud),
    //    con fallback automático al intercambio JWT (/v1/auth/apiKey) en caso de 401/403.
    const apiKey = (integration.access_token || '').trim();
    if (!apiKey) {
      throw new Error('Falta API Key / Access Token configurado para París.');
    }

    console.log(`--> Consultando pedidos en la API de París (Cencosud)...`);
    let ordersRes = await fetch(`${baseUrl}/v1/orders?limit=100`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Accept': 'application/json',
        'Content-Type': 'application/json'
      }
    });

    if (ordersRes.status === 401 || ordersRes.status === 403) {
      console.log(`⚠️ Acceso directo devolvió ${ordersRes.status}; intentando intercambio JWT vía /v1/auth/apiKey...`);
      const authRes = await fetch(`${baseUrl}/v1/auth/apiKey`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        }
      });

      if (!authRes.ok) {
        throw new Error(`Error en autenticación API Key Cencosud: Directo=${ordersRes.status}, Auth=${authRes.status}`);
      }

      const authData = await authRes.json();
      const jwtToken = authData.accessToken;
      if (!jwtToken) {
        throw new Error('Error en autenticación API Key Cencosud: /v1/auth/apiKey no devolvió accessToken');
      }
      console.log(`✅ Autenticación JWT exitosa.`);

      ordersRes = await fetch(`${baseUrl}/v1/orders?limit=100`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${jwtToken}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        }
      });
    }

    if (!ordersRes.ok) {
      throw new Error(`Error en API de París (Cencosud): ${ordersRes.status} ${ordersRes.statusText}`);
    }

    const data = await ordersRes.json();
    const orders = data.data || [];
    console.log(`✅ Se encontraron ${orders.length} pedidos.`);

    for (const order of orders) {
      const orderId = order.subOrderNumber || order.originOrderNumber || order.id;
      let orderNumber = orderId.toString().trim();

      // 1. Quitar prefijo de origen si coincide
      if (prefijoOrigen && orderNumber.toUpperCase().startsWith(prefijoOrigen)) {
        orderNumber = orderNumber.substring(prefijoOrigen.length).trim();
      }

      // 2. Aplicar prefijo del WMS si corresponde
      let finalOrderId = orderNumber;
      if (agregarPrefijo && siglaComercio) {
        if (!orderNumber.toUpperCase().startsWith(siglaComercio)) {
          finalOrderId = `${siglaComercio}${orderNumber}`;
        }
      }
      // Resolver estados desde subOrders
      let isCancelled = false;
      let isDelivered = false;
      let isShipped = false;
      let statusName = 'created';

      if (order.subOrders && Array.isArray(order.subOrders) && order.subOrders.length > 0) {
        // Cencosud maneja estados a nivel de subOrders
        isCancelled = order.subOrders.every(so => {
          const sName = (so.status?.name || '').toLowerCase();
          const sDesc = (so.status?.description || '').toLowerCase();
          return sName.includes('cancel') || sDesc.includes('cancel') || so.status?.id === 2;
        });

        isDelivered = order.subOrders.some(so => {
          const sName = (so.status?.name || '').toLowerCase();
          return sName === 'delivered' || so.status?.id === 4;
        });

        isShipped = !isDelivered && !isCancelled && order.subOrders.some(so => {
          const sName = (so.status?.name || '').toLowerCase().trim();
          return sName === 'shipped' || sName === 'shipped_by_seller' || sName.includes('transit');
        });

        // Usar el estado del primer sub-pedido como descriptivo principal
        statusName = order.subOrders[0].status?.name || 'created';
      }

      console.log(`\nProcesando pedido París ID: ${finalOrderId} (Estado actual resolved: ${statusName}, isCancelled: ${isCancelled}, isDelivered: ${isDelivered})`);
      
      const isActive = !isDelivered && !isCancelled;

      // 1. Verificar si el pedido ya existe en el WMS
      const { data: existingOrder, error: checkErr } = await supabase
        .from('orders')
        .select('id, status, estado_wms, tracking_number, courier, tracking_url, label_url, comercio, raw_paris_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement')
        .eq('comercio', integration.comercio)
        .in('external_order_number', [orderNumber, finalOrderId])
        .eq('external_platform', 'Paris')
        .maybeSingle();

      if (checkErr) {
        console.error(`⚠️ Error al buscar pedido existente ${finalOrderId}:`, checkErr.message);
      }

      // Obtener todos los ítems de todos los sub-pedidos y la primera dirección de despacho
      const allItems = [];
      let shippingAddress = null;
      
      if (order.subOrders && Array.isArray(order.subOrders)) {
        for (const subOrder of order.subOrders) {
          if (subOrder.items && Array.isArray(subOrder.items)) {
            allItems.push(...subOrder.items);
          }
          if (subOrder.shippingAddress && !shippingAddress) {
            shippingAddress = subOrder.shippingAddress;
          }
        }
      }
      
      if (!shippingAddress) {
        shippingAddress = order.billingAddress;
      }

      // 1. Agrupar ítems por SKU y recolectar nombres
      const itemQuantities = {};
      const itemNames = [];
      for (const item of allItems) {
        let sku = item.sellerSku || item.sku;
        if (sku) {
          let cleanSku = sku.trim().replace(/\s+/g, '');
          // Aplicar equivalencia de SKU (case-insensitive) y multiplicador
          let mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;
          const eqMult = skuMultMap[cleanSku] || skuMultMap[cleanSku.toUpperCase()] || 1;
          itemQuantities[mappedSku] = (itemQuantities[mappedSku] || 0) + eqMult;
        }
        if (item.name && !itemNames.includes(item.name)) {
          itemNames.push(item.name);
        }
      }

      const flatSku = Object.keys(itemQuantities).join(', ');
      const flatItemName = itemNames.join(', ');
      const flatQuantity = Object.values(itemQuantities).reduce((sum, qty) => sum + qty, 0);

      // Calcular valor total de la orden sumando precios de los ítems
      const totalValue = allItems.reduce((sum, item) => sum + Number(item.priceAfterDiscounts || item.grossPrice || 0), 0);

      // Calcular método de envío y SLA límite
      const mainSubOrder = order.subOrders && order.subOrders[0];
      let baseMethod = 'Despacho París';
      let limitDateStr = null;
      if (mainSubOrder) {
        baseMethod = mainSubOrder.carrier || (mainSubOrder.deliveryOption?.translate || mainSubOrder.deliveryOption?.name || 'Despacho París');
        // Priorizar la fecha límite de despacho (dispatchDate) que es el compromiso del vendedor
        limitDateStr = mainSubOrder.dispatchDate || mainSubOrder.arrivalDateEnd || mainSubOrder.arrivalDate;
        if (limitDateStr && limitDateStr.includes('T')) {
          limitDateStr = limitDateStr.split('T')[0];
        }
      }
      
      let shippingMethodVal = baseMethod;
      if (limitDateStr) {
        const parts = limitDateStr.split('-');
        if (parts.length === 3) {
          const year = parts[0].slice(-2);
          const month = parts[1];
          const day = parts[2];
          shippingMethodVal = `${baseMethod} (Límite: ${day}/${month}/${year})`;
        }
      }

      // Extraer datos de tracking, courier y etiquetas de despacho desde subOrders
      const trackingNumbers = [];
      const couriers = [];
      let labelUrl = null;

      if (order.subOrders && Array.isArray(order.subOrders)) {
        for (const so of order.subOrders) {
          let tNum = so.trackingNumber ? String(so.trackingNumber).trim() : null;

          // Si no viene directo en trackingNumber, buscar en historial de tracking (ej. 'con OT: 2415490206')
          if (!tNum && so.tracking && Array.isArray(so.tracking)) {
            for (const t of so.tracking) {
              const comment = t.comment || '';
              const match = comment.match(/(?:OT|tracking|gu[ií]a):\s*([A-Za-z0-9_-]+)/i);
              if (match && match[1]) {
                tNum = match[1].trim();
                break;
              }
            }
          }

          if (tNum && !trackingNumbers.includes(tNum)) {
            trackingNumbers.push(tNum);
          }

          const carrier = so.carrier ? String(so.carrier).trim() : null;
          if (carrier && !couriers.includes(carrier)) {
            couriers.push(carrier);
          }

          if (!labelUrl) {
            if (so.label && Array.isArray(so.label)) {
              const pdfLabel = so.label.find(l => l.format === 'pdf' || (l.url && l.url.toLowerCase().endsWith('.pdf')));
              if (pdfLabel?.url) {
                labelUrl = pdfLabel.url;
              } else if (so.label[0]?.url) {
                labelUrl = so.label[0].url;
              }
            }
            if (!labelUrl && so.labelId) {
              labelUrl = `https://eiffel-back-files.ecomm.cencosud.com/labels/label_${so.labelId}.pdf`;
            }
          }
        }
      }

      // Fallbacks a nivel raíz
      if (trackingNumbers.length === 0 && order.trackingNumber) {
        trackingNumbers.push(String(order.trackingNumber).trim());
      }
      if (couriers.length === 0 && order.carrier) {
        couriers.push(String(order.carrier).trim());
      }

      const trackingNum = trackingNumbers.length > 0 ? trackingNumbers.join(', ') : null;
      const courierName = couriers.length > 0 ? couriers.join(', ') : (mainSubOrder?.carrier || null);

      // Generar URL de seguimiento según courier
      let trackingUrl = null;
      if (trackingNum) {
        const primaryTrack = trackingNumbers[0];
        const cUpper = (courierName || '').toUpperCase();
        if (cUpper.includes('BLUEXPRESS') || cUpper.includes('BLUE EXPRESS') || cUpper.includes('BLUE')) {
          trackingUrl = `https://tracking-unificado.blue.cl/?n_seguimiento=${primaryTrack}`;
        } else if (cUpper.includes('STARKEN')) {
          trackingUrl = `https://www.starken.cl/seguimiento?codigo=${primaryTrack}`;
        } else if (cUpper.includes('CHILEXPRESS')) {
          trackingUrl = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(primaryTrack)}`;
        }
      }

      // Mapear datos comunes del pedido
      const orderDataToSave = {
        merchant_id: integration.merchant_id,
        comercio: integration.comercio,
        external_order_number: finalOrderId,
        external_platform: 'Paris',
        payment_status: statusName,
        total_value: totalValue,
        customer_email: order.customer?.email || 'no-email@paris.cl',
        customer_phone: shippingAddress?.phone || order.customer?.phone || 'No especificado',
        customer_name: `${shippingAddress?.firstName || order.customer?.firstName || ''} ${shippingAddress?.lastName || order.customer?.lastName || ''}`.trim() || 'Cliente París',
        shipping_address: shippingAddress?.address1 || 'No especificada',
        shipping_city: shippingAddress?.city || 'No especificada',
        shipping_complement: [shippingAddress?.address2, shippingAddress?.address3].filter(Boolean).join(', ') || '',
        raw_paris_data: order,
        shipping_method: shippingMethodVal,
        tracking_number: trackingNum,
        courier: courierName,
        tracking_url: trackingUrl,
        label_url: labelUrl,
        // Nuevas columnas planas solicitadas
        origen: 'Paris',
        item: flatItemName,
        cantidad: flatQuantity,
        sku: flatSku,
        created_at: parseParisDateTimeToIso(order.originOrderDate || order.createdAt)
      };

      let localOrderId = null;
      let shouldInsertItems = false;

      if (existingOrder) {
        if (existingOrder.estado_wms === 'Entregado') {
          continue;
        }
        const existingRaw = existingOrder.raw_paris_data || {};
        const isWmsItemsEdited = existingOrder.wms_items_edited === true || existingRaw.wms_items_edited === true;
        const isWmsShippingEdited = existingOrder.wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;
        const orderDataToUpdate = { ...orderDataToSave };

        if (isWmsItemsEdited) {
          delete orderDataToUpdate.sku;
          delete orderDataToUpdate.item;
          delete orderDataToUpdate.cantidad;
          delete orderDataToUpdate.total_value;
        }

        if (isWmsShippingEdited) {
          delete orderDataToUpdate.customer_name;
          delete orderDataToUpdate.customer_email;
          delete orderDataToUpdate.customer_phone;
          delete orderDataToUpdate.shipping_address;
          delete orderDataToUpdate.shipping_city;
          delete orderDataToUpdate.shipping_complement;
        }

        // Preservar valores existentes si la API de origen no los trajo en esta consulta
        if (!orderDataToUpdate.tracking_number && existingOrder.tracking_number) {
          delete orderDataToUpdate.tracking_number;
        }
        if (!orderDataToUpdate.courier && existingOrder.courier) {
          delete orderDataToUpdate.courier;
        }
        if (!orderDataToUpdate.tracking_url && existingOrder.tracking_url) {
          delete orderDataToUpdate.tracking_url;
        }
        if (!orderDataToUpdate.label_url && existingOrder.label_url) {
          delete orderDataToUpdate.label_url;
        }

        orderDataToUpdate.raw_paris_data = {
          ...order,
          ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
          ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
          ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
        };

        // Si el pedido se canceló en origen, actualizar su estado en WMS (protegiendo estados operacionales avanzados)
        if (isCancelled && existingOrder.status !== 'cancelado') {
          const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();
          const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];
          const cancelUpdate = { ...orderDataToUpdate, status: 'cancelado' };
          if (!estadosWmsProtegidos.includes(currentWmsState)) {
            cancelUpdate.estado_wms = 'Cancelado';
          }
          await supabase
            .from('orders')
            .update(cancelUpdate)
            .eq('id', existingOrder.id);
          console.log(`🚫 Pedido ${finalOrderId} cancelado en París. Actualizado en el WMS (estado_wms: ${cancelUpdate.estado_wms || existingOrder.estado_wms}).`);
        } else {
          const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();
          if (isDelivered && !['entregado', 'cancelado', 'archivado'].includes(currentWmsState)) {
            orderDataToUpdate.status = 'entregado';
            orderDataToUpdate.estado_wms = 'Entregado';
            orderDataToUpdate.closed_by_automation = 'auto-marketplace-delivered-to-entregado';
          } else if (isShipped && ['en procesamiento', 'en preparación', 'pickeado'].includes(currentWmsState)) {
            orderDataToUpdate.status = 'despachado';
            orderDataToUpdate.estado_wms = 'Despachado';
            orderDataToUpdate.closed_by_automation = 'auto-transport-in-transit-to-despachado';
          }
          // Actualizar datos del pedido manteniendo el estado WMS actual (o cerrando en Entregado si corresponde)
          await supabase
            .from('orders')
            .update(orderDataToUpdate)
            .eq('id', existingOrder.id);
          console.log(`📝 Actualizado pedido local ${finalOrderId} (Tracking: ${trackingNum || 'N/A'}, Courier: ${courierName || 'N/A'}, Label: ${labelUrl ? 'SÍ' : 'NO'})`);
        }
        localOrderId = existingOrder.id;

        // Mecanismo de auto-recuperación (Healer):
        // Verificar si la orden existente ya tiene items en la tabla order_items (solo si no fue editada en WMS)
        if (!isWmsItemsEdited) {
          const { data: existingItems, error: itemsCheckErr } = await supabase
            .from('order_items')
            .select('id')
            .eq('order_id', localOrderId);

          if (!itemsCheckErr && (!existingItems || existingItems.length === 0)) {
            console.log(`ℹ️ Pedido existente ${finalOrderId} no tiene ítems registrados. Se procederá a ingresarlos.`);
            shouldInsertItems = true;
          }
        }
      } else if (isActive) {
        // Insertar nuevo pedido activo en WMS
        const { data: newOrder, error: insErr } = await supabase
          .from('orders')
          .insert([{ ...orderDataToSave, status: 'para procesar' }])
          .select('id')
          .single();

        if (insErr) {
          console.error(`❌ Error al insertar pedido local ${finalOrderId}:`, insErr.message);
          continue;
        }

        console.log(`📥 Insertado nuevo pedido local ${finalOrderId} con estado 'para procesar'`);
        localOrderId = newOrder.id;
        shouldInsertItems = true;
      } else {
        console.log(`ℹ️ Pedido ${finalOrderId} ignorado por estar en estado final (cancelado/entregado) y no existir en WMS.`);
      }

      if (localOrderId && shouldInsertItems) {

        for (const [sku, qty] of Object.entries(itemQuantities)) {
          const orderItemDetail = allItems.find(item => {
            let itemSku = item.sellerSku || item.sku;
            if (!itemSku) return false;
            let cleanItemSku = itemSku.trim().replace(/\s+/g, '');
            let mappedItemSku = skuMap[cleanItemSku] || skuMap[cleanItemSku.toUpperCase()] || cleanItemSku;
            return mappedItemSku === sku;
          });
          const itemImageUrl = orderItemDetail?.imagePath || orderItemDetail?.imageUrl || orderItemDetail?.thumbnail || null;

          // Buscar producto por SKU en la base de datos (exacto o case-insensitive)
          let { data: product } = await supabase
            .from('products')
            .select('id, comercio, image_url')
            .eq('comercio', integration.comercio)
            .eq('sku', sku)
            .maybeSingle();

          if (!product && sku) {
            const { data: ilikeProd } = await supabase
              .from('products')
              .select('id, comercio, image_url')
              .eq('comercio', integration.comercio)
              .ilike('sku', sku)
              .limit(1)
              .maybeSingle();
            if (ilikeProd) product = ilikeProd;
          }

          if (product && product.comercio !== integration.comercio) {
            await supabase
              .from('products')
              .update({ comercio: integration.comercio })
              .eq('id', product.id);
            product.comercio = integration.comercio;
          }

          if (product && !product.image_url && itemImageUrl) {
            await supabase.from('products').update({ image_url: itemImageUrl }).eq('id', product.id);
            product.image_url = itemImageUrl;
          }

          if (!product) {
            const productName = orderItemDetail?.name || 'Producto París ' + sku;
            const productPrice = Number(orderItemDetail?.priceAfterDiscounts || orderItemDetail?.grossPrice || 0);

            const { data: newProd, error: prodErr } = await supabase
              .from('products')
              .insert([{
                merchant_id: integration.merchant_id,
                comercio: integration.comercio,
                sku: sku,
                name: productName,
                price: productPrice,
                image_url: itemImageUrl,
                description: 'Creado automáticamente desde integración de París (Cencosud)',
                raw_paris_data: orderItemDetail
              }])
              .select('id, image_url')
              .single();

            if (!prodErr && newProd) {
              console.log(`   * Creado automáticamente producto para SKU: ${sku} ("${productName}")`);
              product = newProd;
            } else {
              console.error(`   ❌ Error al crear producto para SKU ${sku}:`, prodErr?.message);
            }
          }

          if (product) {
            const { error: itemErr } = await supabase
              .from('order_items')
              .insert([{
                order_id: localOrderId,
                product_id: product.id,
                warehouse_id: warehouseId,
                quantity: qty
              }]);

            if (itemErr) {
              console.error(`   ❌ Error al registrar ítem SKU ${sku} para la orden:`, itemErr.message);
            } else {
              console.log(`   + Registrado ítem: SKU ${sku} x ${qty} (Stock Reservado)`);
            }
          } else {
            console.warn(`   ⚠️ SKU ${sku} no encontrado en base de datos. No se pudo registrar en la orden.`);
          }
        }
      }
    }
  } catch (error) {
    console.error(`❌ Error sincronizando pedidos para ${integration.shop_url}:`, error.message);
    throw error;
  }
}

// Ejecutar script
syncParisData();
