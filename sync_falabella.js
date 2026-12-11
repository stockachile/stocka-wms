const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
// UTILERÍAS DE FIRMA Y API FALABELLA
// ==========================================
function buildSignedUrl(baseUrl, apiKey, userId, action, extraParams = {}) {
  const ahora = new Date();
  const timestamp = ahora.toISOString().split('.')[0] + 'Z';
  
  const params = {
    'Action': action,
    'Format': 'JSON',
    'Timestamp': timestamp,
    'UserID': userId,
    'Version': '1.0',
    ...extraParams
  };

  // Ordenar alfabéticamente por claves para la firma
  const queryString = Object.keys(params)
    .sort()
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
    .join('&');

  const signature = crypto.createHmac('sha256', apiKey).update(queryString).digest('hex');
  
  let finalBaseUrl = baseUrl.trim();
  if (!finalBaseUrl.startsWith('http://') && !finalBaseUrl.startsWith('https://')) {
    finalBaseUrl = 'https://' + finalBaseUrl;
  }
  if (!finalBaseUrl.endsWith('/')) {
    finalBaseUrl += '/';
  }
  
  return `${finalBaseUrl}?${queryString}&Signature=${signature}`;
}

// ==========================================
// FUNCIÓN PRINCIPAL DE SINCRONIZACIÓN
// ==========================================
async function syncFalabellaData() {
  console.log('🔄 Sincronizando con Falabella Seller Center (Mirakl API)...');

  try {
    // 1. Obtener todas las integraciones activas de Falabella en Supabase
    let query = supabase
      .from('merchant_integrations')
      .select('*')
      .eq('platform', 'Falabella')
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
      console.log('ℹ️ No hay integraciones activas de Falabella configuradas.');
      return;
    }

    // 2. Procesar cada integración de forma independiente
    for (const integration of integrations) {
      console.log(`\n========================================`);
      console.log(`👤 Merchant ID: ${integration.merchant_id}`);
      console.log(`🔌 Plataforma: ${integration.platform}`);
      console.log(`🔗 URL Base: ${integration.shop_url}`);
      console.log(`📧 UserID: ${integration.username}`);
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
        console.error(`❌ Error sincronizando Falabella para ${integration.comercio}:`, merchantErr.message);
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
 * Convierte una fecha "YYYY-MM-DD HH:mm:ss" entregada por Falabella (hora local Chile) a ISO UTC
 */
function parseChileDateTimeToIso(dateStr) {
  if (!dateStr) return new Date().toISOString();
  const s = String(dateStr).trim();
  if (/Z$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }
  const isoCandidate = s.replace(' ', 'T');
  const probeUtc = new Date(`${isoCandidate}Z`);
  if (isNaN(probeUtc.getTime())) return new Date().toISOString();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Santiago',
      timeZoneName: 'longOffset'
    }).formatToParts(probeUtc);
    const tzPart = parts.find(p => p.type === 'timeZoneName')?.value || 'GMT-03:00';
    const offsetMatch = tzPart.match(/([+-]\d{2}:\d{2})/);
    const offset = offsetMatch ? offsetMatch[1] : '-03:00';
    const finalDate = new Date(`${isoCandidate}${offset}`);
    return isNaN(finalDate.getTime()) ? probeUtc.toISOString() : finalDate.toISOString();
  } catch (_e) {
    return new Date(`${isoCandidate}-03:00`).toISOString();
  }
}

/**
 * Sincroniza los pedidos de un cliente específico de Falabella
 */
async function syncMerchantOrders(integration) {
  // Obtener sigla del comercio, bodega por defecto y configuración de prefijos por plataforma
  let siglaComercio = '';
  let prefijoOrigen = '';
  let agregarPrefijo = false; // Falabella default is false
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
        const platConfig = (adicionalConfig.plat_siglas_config || {})['Falabella'];
        if (platConfig) {
          hasPlatConfig = true;
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || '').trim().toUpperCase();
        } else {
          agregarPrefijo = false;
        }
      } else {
        agregarPrefijo = false;
      }
      console.log(`ℹ️ Configuración de prefijo para Falabella: Sigla="${siglaComercio}", HasPlatConfig=${hasPlatConfig}, AgregarPrefijo=${agregarPrefijo}, PrefijoOrigen="${prefijoOrigen}"`);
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
    const { data: defaultWh } = await supabase.from('warehouses').select('id').limit(1).maybeSingle();
    if (defaultWh) warehouseId = defaultWh.id;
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
      equivalences.filter(e => e.platform === 'Falabella').forEach(e => {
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

  try {
    // 1. Obtener pedidos de los últimos 7 días
    const hace7Dias = new Date();
    hace7Dias.setDate(hace7Dias.getDate() - 7);
    const createdAfter = hace7Dias.toISOString().split('.')[0] + 'Z';

    console.log(`--> Consultando pedidos creados después de: ${createdAfter}`);
    const urlOrders = buildSignedUrl(integration.shop_url, integration.access_token, integration.username, 'GetOrders', {
      'CreatedAfter': createdAfter
    });

    const response = await fetch(urlOrders);
    if (!response.ok) {
      throw new Error(`Error en API de Falabella (GetOrders): Status ${response.status}`);
    }

    const json = await response.json();
    let ordersObj = json?.SuccessResponse?.Body?.Orders;
    let orders = [];
    if (ordersObj) {
      if (ordersObj.Order) {
        orders = Array.isArray(ordersObj.Order) ? ordersObj.Order : [ordersObj.Order];
      } else if (Array.isArray(ordersObj)) {
        orders = ordersObj;
      }
    }

    console.log(`Se encontraron ${orders.length} pedidos en Falabella.`);

    for (const order of orders) {
      const orderId = order.OrderId;
      let orderNumber = (order.OrderNumber || orderId).toString().trim();

      // 1. Quitar prefijo de origen si coincide
      if (prefijoOrigen && orderNumber.toUpperCase().startsWith(prefijoOrigen)) {
        orderNumber = orderNumber.substring(prefijoOrigen.length).trim();
      }

      // 2. Aplicar prefijo del WMS si corresponde
      let finalOrderNumber = orderNumber;
      if (agregarPrefijo && siglaComercio) {
        if (!orderNumber.toUpperCase().startsWith(siglaComercio)) {
          finalOrderNumber = `${siglaComercio}${orderNumber}`;
        }
      }
      const statusName = (order.Statuses && order.Statuses.Status ? order.Statuses.Status : (order.Status || "")).toLowerCase().trim();
      
      console.log(`\nProcesando pedido Falabella ID: ${orderId} (N° Venta: ${finalOrderNumber}, Estado: ${statusName})`);

      const isCancelled = statusName.includes('cancel') || statusName.includes('refund');
      // En Falabella Seller Center (Marketplace), el pago es procesado y retenido por Falabella
      // antes de enviar el pedido a preparación. 'pending' o 'ready_to_ship' se refieren a la preparación
      // de la orden por parte del vendedor, no a una deuda financiera.
      const falabellaPaymentStatus = isCancelled ? 'refunded' : 'paid';

      // Formatear método de envío y límite de entrega (SLA)
      const shippingType = order.ShippingType || 'Dropshipping';
      const promisedTime = order.PromisedShippingTime || '';
      let shippingMethodVal = shippingType;
      if (promisedTime) {
        try {
          const dateIso = promisedTime.replace(' ', 'T');
          const dateObj = new Date(dateIso);
          if (!isNaN(dateObj.getTime())) {
            const day = String(dateObj.getDate()).padStart(2, '0');
            const month = String(dateObj.getMonth() + 1).padStart(2, '0');
            const year = String(dateObj.getFullYear()).slice(-2);
            const hours = String(dateObj.getHours()).padStart(2, '0');
            const minutes = String(dateObj.getMinutes()).padStart(2, '0');
            shippingMethodVal = `${shippingType} (Límite: ${day}/${month}/${year} ${hours}:${minutes})`;
          }
        } catch (e) {
          console.error("Error formatting PromisedShippingTime:", e);
        }
      }

      // Obtener ítems del pedido desde la API (para rescatar equivalencias de SKU, tracking y courier)
      console.log(`--> Obteniendo ítems para el pedido ${orderId}...`);
      const items = await fetchOrderItems(integration, orderId);
      if (items.length === 0) {
        console.log(`⚠️ No se encontraron ítems para el pedido ${orderId}. Ignorando.`);
        continue;
      }

      // Extraer datos de tracking y courier desde los ítems
      const trackingCodeItem = items.find(item => item.TrackingCode && item.TrackingCode.trim() !== '')?.TrackingCode;
      const trackingNum = trackingCodeItem || orderId;
      const shipmentProviderItem = items.find(item => item.ShipmentProvider && item.ShipmentProvider.trim() !== '')?.ShipmentProvider;
      const courierName = shipmentProviderItem || 'Falabella';

      // Agrupar ítems por SKU y recolectar nombres
      const itemQuantities = {};
      const itemNames = [];
      for (const item of items) {
        let sku = item.Sku || item.SellerSku;
        if (sku) {
          let cleanSku = sku.trim().replace(/\s+/g, '');
          // Aplicar equivalencia de SKU (case-insensitive) y multiplicador
          let mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;
          const eqMult = skuMultMap[cleanSku] || skuMultMap[cleanSku.toUpperCase()] || 1;
          itemQuantities[mappedSku] = (itemQuantities[mappedSku] || 0) + eqMult;
        }
        if (item.Name && !itemNames.includes(item.Name)) {
          itemNames.push(item.Name);
        }
      }

      const flatSku = Object.keys(itemQuantities).join(', ');
      const flatItemName = itemNames.join(', ');
      const flatQuantity = Object.values(itemQuantities).reduce((sum, qty) => sum + qty, 0);

      // Calcular valor total de la orden sumando precios de los ítems
      const totalValue = items.reduce((sum, item) => sum + Number(item.ItemPrice || 0), 0);

      const isDelivered = statusName.includes('deliv') || statusName.includes('receiv');
      const isShipped = !isDelivered && !isCancelled && (statusName === 'shipped' || statusName.includes('transit'));

      // 1. Verificar si el pedido ya existe en el WMS
      const { data: existingOrder } = await supabase
        .from('orders')
        .select('id, status, estado_wms, stock_descontado, label_base64, comercio, raw_falabella_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement')
        .eq('comercio', integration.comercio)
        .in('external_order_number', [orderNumber, finalOrderNumber])
        .eq('external_platform', 'Falabella')
        .maybeSingle();

      let localOrderId = null;
      let shouldInsertItems = false;
      let labelBase64 = existingOrder?.label_base64 || null;

      if (existingOrder) {
        if (existingOrder.estado_wms === 'Entregado') {
          continue;
        }
        localOrderId = existingOrder.id;
        const existingRaw = existingOrder.raw_falabella_data || {};
        const isWmsItemsEdited = existingOrder.wms_items_edited === true || existingRaw.wms_items_edited === true;
        const isWmsShippingEdited = existingOrder.wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;
        const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();

        const updatePayload = {
          payment_status: falabellaPaymentStatus,
          shipping_method: shippingMethodVal,
          tracking_number: trackingNum,
          courier: courierName,
          raw_falabella_data: {
            ...order,
            ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
            ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
            ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
          }
        };

        // Si el pedido se canceló en origen, actualizar su estado en WMS (protegiendo estados operacionales avanzados)
        if (isCancelled && existingOrder.status !== 'cancelado') {
          updatePayload.status = 'cancelado';
          const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];
          if (!estadosWmsProtegidos.includes(currentWmsState)) {
            updatePayload.estado_wms = 'Cancelado';
          }
          await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', existingOrder.id);
          console.log(`🚫 Pedido ${finalOrderNumber} cancelado en Falabella. Actualizado en el WMS (estado_wms: ${updatePayload.estado_wms || existingOrder.estado_wms}).`);
        } else {
          if (isDelivered && !['entregado', 'cancelado', 'archivado'].includes(currentWmsState)) {
            updatePayload.status = 'entregado';
            updatePayload.estado_wms = 'Entregado';
            updatePayload.closed_by_automation = 'auto-marketplace-delivered-to-entregado';
          } else if (isShipped && ['en procesamiento', 'en preparación', 'pickeado'].includes(currentWmsState)) {
            updatePayload.status = 'despachado';
            updatePayload.estado_wms = 'Despachado';
            updatePayload.closed_by_automation = 'auto-transport-in-transit-to-despachado';
          } else if (!isDelivered && !isShipped && existingOrder.status === 'despachado' && !existingOrder.stock_descontado) {
            if (currentWmsState === 'en procesamiento') {
              updatePayload.status = 'para procesar';
            } else if (currentWmsState === 'en preparación') {
              updatePayload.status = 'en preparación';
            } else if (currentWmsState === 'pickeado') {
              updatePayload.status = 'preparado';
            }
          }

          await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', existingOrder.id);
          console.log(`📝 Actualizado pedido local ${finalOrderNumber} (Tracking: ${trackingNum}, Courier: ${courierName})`);
        }

        // Si existe pero no tiene etiqueta de despacho (y no está entregado), intentar descargarla
        if (!labelBase64 && !isDelivered) {
          console.log(`📄 Descargando etiqueta pendiente para pedido existente...`);
          labelBase64 = await downloadLabelBase64(integration, orderId, items);
          if (labelBase64) {
            await supabase
              .from('orders')
              .update({ label_base64: labelBase64 })
              .eq('id', existingOrder.id);
            console.log(`✅ Etiqueta guardada en el WMS.`);
          }
        }

        // Verificar si la orden existente ya tiene items en la tabla order_items (solo si no fue editado en WMS)
        if (!isWmsItemsEdited) {
          const { data: existingItems, error: itemsCheckErr } = await supabase
            .from('order_items')
            .select('id, warehouse_id')
            .eq('order_id', localOrderId);

          if (!itemsCheckErr && (!existingItems || existingItems.length === 0)) {
            console.log(`ℹ️ Pedido existente ${finalOrderNumber} no tiene ítems registrados. Se procederá a ingresarlos.`);
            shouldInsertItems = true;
          } else if (!itemsCheckErr && existingItems && existingItems.length > 0 && defaultWarehouseFromConfig && !existingOrder.stock_descontado) {
            for (const exItem of existingItems) {
              if (!exItem.warehouse_id || exItem.warehouse_id === 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09') {
                await supabase
                  .from('order_items')
                  .update({ warehouse_id: defaultWarehouseFromConfig })
                  .eq('id', exItem.id);
              }
            }
          }
        }
      } else if (!isCancelled && !isDelivered) {
        // Descargar etiqueta de despacho
        console.log(`--> Descargando etiqueta de despacho...`);
        labelBase64 = await downloadLabelBase64(integration, orderId, items);

        // Mapear datos comunes del pedido
        const orderDataToSave = {
          merchant_id: integration.merchant_id,
          comercio: integration.comercio,
          external_order_number: finalOrderNumber,
          external_platform: 'Falabella',
          payment_status: falabellaPaymentStatus,
          total_value: totalValue,
          customer_email: 'no-email@falabella.cl',
          customer_phone: order.AddressShipping?.Phone || 'No especificado',
          customer_name: `${order.CustomerFirstName || ''} ${order.CustomerLastName || ''}`.trim() || 'Cliente Falabella',
          shipping_address: order.AddressShipping?.Address1 || 'No especificada',
          shipping_city: order.AddressShipping?.City || 'No especificada',
          shipping_complement: [order.AddressShipping?.Address2, order.AddressShipping?.Address5].filter(Boolean).join(', ') || '',
          raw_falabella_data: order,
          label_base64: labelBase64,
          shipping_method: shippingMethodVal,
          tracking_number: trackingNum,
          courier: courierName,
          // Nuevas columnas planas
          origen: 'Falabella',
          item: flatItemName,
          cantidad: flatQuantity,
          sku: flatSku,
          created_at: parseChileDateTimeToIso(order.CreatedAt)
        };

        // Insertar nuevo pedido activo en WMS con estado inicial 'para procesar' (estado_wms = 'En procesamiento')
        const { data: newOrder, error: insErr } = await supabase
          .from('orders')
          .insert([{ ...orderDataToSave, status: 'para procesar' }])
          .select('id')
          .single();

        if (insErr) {
          console.error(`❌ Error al insertar pedido local ${finalOrderNumber}:`, insErr.message);
          continue;
        }

        console.log(`📥 Insertado nuevo pedido local ${finalOrderNumber} con estado 'para procesar'`);
        localOrderId = newOrder.id;
        shouldInsertItems = true;
      } else {
        console.log(`ℹ️ Pedido ${finalOrderNumber} ignorado por estar en estado final (${statusName}) y no existir en WMS.`);
      }

      // Registrar ítems en order_items (fuera del if-else para que se ejecute si a un pedido existente le faltan ítems)
      if (localOrderId && shouldInsertItems) {
        for (const [sku, qty] of Object.entries(itemQuantities)) {
          const orderItemDetail = items.find(item => {
            let itemSku = item.Sku || item.SellerSku;
            if (!itemSku) return false;
            let cleanItemSku = itemSku.trim().replace(/\s+/g, '');
            let mappedItemSku = skuMap[cleanItemSku] || skuMap[cleanItemSku.toUpperCase()] || cleanItemSku;
            return mappedItemSku === sku;
          });

          const fallbackFalaImg = orderItemDetail?.ProductMainImage
            || (orderItemDetail?.ShopSku ? `https://media.falabella.com/falabellaCL/${String(orderItemDetail.ShopSku).trim().split('_')[0]}_01` : null);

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

          if (product && !product.image_url) {
            const catInfo = await fetchProductCatalogInfo(integration, sku);
            const resolvedImg = catInfo.imageUrl || fallbackFalaImg;
            if (resolvedImg) {
              await supabase.from('products').update({ image_url: resolvedImg }).eq('id', product.id);
              product.image_url = resolvedImg;
            }
          }

          if (!product) {
            // Buscar barcode e imagen del catálogo de Falabella
            console.log(`🔍 Buscando barcode e imagen en el catálogo Falabella para SKU ${sku}...`);
            const catInfo = await fetchProductCatalogInfo(integration, sku);
            const barcode = catInfo.barcode;
            const resolvedImg = catInfo.imageUrl || fallbackFalaImg;

            const productName = orderItemDetail?.Name || 'Producto Falabella ' + sku;
            const productPrice = Number(orderItemDetail?.ItemPrice || 0);

            const { data: newProd, error: prodErr } = await supabase
              .from('products')
              .insert([{
                merchant_id: integration.merchant_id,
                comercio: integration.comercio,
                sku: sku,
                name: productName,
                barcode: barcode,
                price: productPrice,
                image_url: resolvedImg,
                description: 'Creado automáticamente desde integración de Falabella (Mirakl)',
                raw_falabella_data: orderItemDetail
              }])
              .select('id, image_url')
              .single();

            if (!prodErr && newProd) {
              console.log(`   * Creado automáticamente producto para SKU: ${sku} ("${productName}", Barcode: ${barcode})`);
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
            console.warn(`   ⚠️ SKU ${sku} no encontrado/creado en la base de datos. No se pudo registrar en la orden.`);
          }
        }
      }

      // Si el pedido nuevo ya ingresó desde Falabella en estado 'shipped', avanzarlo a Despachado una vez registrados sus ítems
      if (!existingOrder && isShipped && localOrderId) {
        await supabase
          .from('orders')
          .update({
            status: 'despachado',
            estado_wms: 'Despachado',
            closed_by_automation: 'auto-transport-in-transit-to-despachado'
          })
          .eq('id', localOrderId);
        console.log(`🚚 Pedido nuevo ${finalOrderNumber} ya venía en tránsito en Falabella -> avanzado a Despachado.`);
      }
    }
  } catch (error) {
    console.error(`❌ Error sincronizando pedidos para ${integration.shop_url}:`, error.message);
    throw error;
  }
}

/**
 * Obtiene los items de un pedido desde la API de Falabella
 */
async function fetchOrderItems(integration, orderId) {
  const url = buildSignedUrl(integration.shop_url, integration.access_token, integration.username, 'GetOrderItems', {
    'OrderId': orderId
  });

  try {
    const res = await fetch(url);
    if (!res.ok) return [];
    
    const json = await res.json();
    let itemsObj = json?.SuccessResponse?.Body?.OrderItems;
    let items = [];
    if (itemsObj) {
      if (itemsObj.OrderItem) {
        items = Array.isArray(itemsObj.OrderItem) ? itemsObj.OrderItem : [itemsObj.OrderItem];
      } else if (Array.isArray(itemsObj)) {
        items = itemsObj;
      }
    }
    return items;
  } catch (e) {
    console.error(`Error obteniendo items del pedido ${orderId}:`, e.message);
    return [];
  }
}

/**
 * Obtiene el código de barras e imagen principal desde el catálogo usando el SKU del producto
 */
async function fetchProductCatalogInfo(integration, sku) {
  if (!sku || sku === "S/SKU") return { barcode: sku, imageUrl: null };

  const url = buildSignedUrl(integration.shop_url, integration.access_token, integration.username, 'GetProducts', {
    'Search': sku
  });

  try {
    const res = await fetch(url);
    if (!res.ok) return { barcode: sku, imageUrl: null };
    
    const json = await res.json();
    if (json.SuccessResponse && json.SuccessResponse.Body && json.SuccessResponse.Body.Products) {
      const productos = json.SuccessResponse.Body.Products.Product;
      const list = Array.isArray(productos) ? productos : [productos];
      const prod = list.find(p => p && String(p.SellerSku || '').trim().toUpperCase() === String(sku).trim().toUpperCase()) || list[0];
      if (prod) {
        const barcode = prod.ProductId || prod.MainProduct?.SellerSku || sku;
        const rawImgs = prod.Images?.Image;
        let imageUrl = prod.MainImage || (Array.isArray(rawImgs) ? rawImgs[0] : rawImgs) || null;
        if (!imageUrl && prod.ShopSku) {
          imageUrl = `https://media.falabella.com/falabellaCL/${String(prod.ShopSku).trim().split('_')[0]}_01`;
        }
        return { barcode, imageUrl };
      }
    }
  } catch (e) {
    console.error(`Error buscando datos de catálogo Falabella para ${sku}:`, e.message);
  }
  return { barcode: sku, imageUrl: null };
}

/**
 * Descarga la etiqueta de despacho en PDF y la codifica en Base64
 */
async function downloadLabelBase64(integration, orderId, items = []) {
  const orderItemIds = (items || []).map(i => i.OrderItemId).filter(Boolean);
  const extraParams = {
    'DocumentType': 'shippingLabel'
  };
  if (orderItemIds.length > 0) {
    extraParams['OrderItemIds'] = `[${orderItemIds.join(',')}]`;
  } else {
    extraParams['OrderIdList'] = `[${orderId}]`;
  }

  const url = buildSignedUrl(integration.shop_url, integration.access_token, integration.username, 'GetDocument', extraParams);

  try {
    const res = await fetch(url);
    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      const buffer = await res.arrayBuffer();
      return Buffer.from(buffer).toString('base64');
    }

    const text = await res.text();
    try {
      const json = JSON.parse(text);
      const doc = json?.SuccessResponse?.Body?.Documents?.Document;
      const fileContent = doc?.File || doc?.FileContent;
      if (fileContent) return fileContent;
    } catch (err) {
      // Ignorar error si no es JSON
    }
    return null;
  } catch (e) {
    console.error(`Error descargando etiqueta para pedido ${orderId}:`, e.message);
    return null;
  }
}

// Ejecutar script
syncFalabellaData();
