import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

serve(async (req) => {
  // Respond only to POST
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    const payload = await req.json();
    console.log("Recibido Webhook MercadoLibre:", JSON.stringify(payload));

    const { resource, user_id, topic } = payload;

    if (!resource || !user_id) {
      return new Response("Missing required parameters in payload", { status: 400 });
    }

    // 1. Find the active integration for this MercadoLibre user
    const { data: integration, error: intErr } = await supabase
      .from("merchant_integrations")
      .select("*")
      .eq("platform", "MercadoLibre")
      .eq("username", String(user_id))
      .eq("is_active", true)
      .maybeSingle();

    if (intErr || !integration) {
      console.warn(`No se encontró integración activa de MercadoLibre para user_id: ${user_id}`);
      // Respond 200 so MercadoLibre does not retry indefinetly
      return new Response("Integration not configured", { status: 200 });
    }

    // 2. Refresh token if expired
    const credentials = await getValidAccessToken(integration);
    if (!credentials) {
      console.error(`No se pudo obtener sesión activa para la integración de ${integration.comercio}`);
      return new Response("Auth failed", { status: 200 });
    }

    const { accessToken } = credentials;

    // 3. Process the notification according to the resource type
    if (resource.startsWith("/orders/")) {
      const orderId = resource.split("/").pop();
      if (orderId) {
        console.log(`Procesando orden en tiempo real: ${orderId} para ${integration.comercio}`);
        await handleOrderNotification(orderId, integration, accessToken);
      }
    } else if (resource.startsWith("/shipments/")) {
      const shipmentId = resource.split("/").pop();
      if (shipmentId) {
        console.log(`Procesando despacho en tiempo real: ${shipmentId} para ${integration.comercio}`);
        // Fetch shipment to get the order_id
        const shipUrl = `https://api.mercadolibre.com/shipments/${shipmentId}`;
        const shipRes = await fetch(shipUrl, {
          headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (shipRes.ok) {
          const shipData = await shipRes.json();
          const orderId = shipData.order_id;
          if (orderId) {
            console.log(`Redireccionando despacho ${shipmentId} a orden ${orderId}`);
            await handleOrderNotification(String(orderId), integration, accessToken);
          }
        }
      }
    } else if (resource.startsWith("/items/")) {
      const itemId = resource.split("/").pop();
      if (itemId) {
        console.log(`Sincronizando producto en tiempo real: ${itemId} para ${integration.comercio}`);
        await handleItemNotification(itemId, integration, accessToken);
      }
    }

    // 4. Actualizar estado de sincronización en merchant_integrations
    try {
      await supabase
        .from("merchant_integrations")
        .update({
          last_sync_at: new Date().toISOString(),
          last_sync_error: null
        })
        .eq("id", integration.id);
      console.log(`✅ Estado de sincronización actualizado vía webhook para ${integration.comercio}`);
    } catch (err) {
      console.warn("No se pudo actualizar last_sync_at en webhook:", err.message);
    }

    return new Response("Webhook processed successfully", { status: 200 });

  } catch (error) {
    console.error("Error procesando webhook MercadoLibre:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
});

async function handleOrderNotification(orderId: string, integration: any, accessToken: string) {
  const orderUrl = `https://api.mercadolibre.com/orders/${orderId}`;
  const response = await fetch(orderUrl, {
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });

  if (!response.ok) {
    throw new Error(`Error fetching order details: ${response.status}`);
  }

  const orderData = await response.json();
  const userId = integration.username;

  // Determine packaging/group
  const groupId = orderData.pack_id ? String(orderData.pack_id) : String(orderData.id);

  let ordersList = [orderData];
  let packShipment = null;
  let packDateCreated = null;
  let packBuyer = null;

  if (orderData.pack_id) {
    try {
      const packUrl = `https://api.mercadolibre.com/packs/${orderData.pack_id}`;
      const packRes = await fetch(packUrl, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });
      if (packRes.ok) {
        const packData = await packRes.json();
        packShipment = packData.shipment;
        packDateCreated = packData.date_created;
        packBuyer = packData.buyer;

        // Fetch other orders in the pack if multiple orders are grouped
        if (Array.isArray(packData.orders) && packData.orders.length > 0) {
          const fetchedOrders = [orderData];
          for (const ordRef of packData.orders) {
            if (String(ordRef.id) !== String(orderData.id)) {
              try {
                const ordRes = await fetch(`https://api.mercadolibre.com/orders/${ordRef.id}`, {
                  headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                if (ordRes.ok) {
                  fetchedOrders.push(await ordRes.json());
                }
              } catch (oErr: any) {
                console.warn(`Error fetching pack order ${ordRef.id}:`, oErr.message);
              }
            }
          }
          ordersList = fetchedOrders;
        }
      }
    } catch (pErr: any) {
      console.warn(`Error fetching pack ${orderData.pack_id}:`, pErr.message);
    }
  }

  const group = {
    groupId: groupId,
    orders: ordersList,
    buyer: orderData.buyer || packBuyer || ordersList[0]?.buyer,
    shipping: packShipment || orderData.shipping || ordersList[0]?.shipping,
    date_created: packDateCreated || orderData.date_created || ordersList[0]?.date_created,
    status: orderData.status,
    total_value: ordersList.reduce((sum: number, o: any) => sum + Number(o.total_amount || 0), 0)
  };

  let shippingStatus = 'pending';
  let shippingData = null;
  let receiverAddress = null;
  let expectedDate = null;
  let logisticsType = 'not_specified';
  let meliTrackingNumber: string | null = null;

  if (group.shipping && group.shipping.id) {
    meliTrackingNumber = String(group.shipping.id).trim();
    try {
      const shipRes = await fetch(`https://api.mercadolibre.com/shipments/${group.shipping.id}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });
      if (shipRes.ok) {
        shippingData = await shipRes.json();
        shippingStatus = shippingData.status || 'pending';
        receiverAddress = shippingData.receiver_address;
        logisticsType = shippingData.logistic_type || 'not_specified';
        if (shippingData.id) {
          meliTrackingNumber = String(shippingData.id).trim();
        }

        const slaRes = await fetch(`https://api.mercadolibre.com/shipments/${group.shipping.id}/sla`, {
          headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        if (slaRes.ok) {
          const slaData = await slaRes.json();
          if (slaData.expected_date) {
            expectedDate = slaData.expected_date;
          }
        }
      }
    } catch (err) {
      console.warn(`Advertencia al consultar despacho ${group.shipping.id}:`, err.message);
    }
  }

  const isFulfillment = logisticsType === 'fulfillment' || 
    packShipment?.logistic_type === 'fulfillment' ||
    group.orders.some((o: any) => o.shipping?.logistic_type === 'fulfillment' || o.order_items?.some((it: any) => it.stock?.node_id === 'CLRM03'));

  if (isFulfillment) {
    console.log(`ℹ️ Pedido ${groupId} omitido por ser logística Full (Fulfillment de MercadoLibre).`);
    try {
      const cleanNum = groupId.replace(/\D/g, "");
      const { data: ex } = await supabase
        .from('orders')
        .select('id')
        .ilike('external_order_number', `%${cleanNum}`);
      if (ex && ex.length > 0) {
        const exIds = ex.map((e: any) => e.id);
        await supabase.from('order_items').delete().in('order_id', exIds);
        await supabase.from('orders').delete().in('id', exIds);
        console.log(`🗑️ Eliminada orden Full existente ${groupId} del WMS.`);
      }
    } catch (e: any) {
      console.warn(`Error limpiando orden Full ${groupId}:`, e.message);
    }
    return;
  }

  const isCancelled = group.status === 'cancelled' || shippingStatus === 'cancelled';

  // Mapear logística y calcular SLA
  const mapLog: Record<string, string> = {
    'self_service': 'FLEX ⚡', 
    'fulfillment': 'Full 📦', 
    'cross_docking': 'Colecta 🚚', 
    'drop_off': 'CENTRO DE ENVIOS 🏪',
    'xd_drop_off': 'CENTRO DE ENVIOS 🏪',
    'custom': 'Acordar / Retiro',
    'not_specified': 'Acordar / Retiro'
  };
  const baseMethod = mapLog[logisticsType] || logisticsType || 'Acordar / Retiro';
  
  let slaDateToFormat = expectedDate;
  let fallbackTime = null;

  if (!slaDateToFormat && shippingData?.shipping_option) {
    const opt = shippingData.shipping_option;
    slaDateToFormat = opt.estimated_delivery_limit?.date || opt.estimated_delivery_time?.date;
    if (opt.estimated_delivery_time?.pay_before) {
      fallbackTime = opt.estimated_delivery_time.pay_before;
    }
  }

  let formattedSla = 'N/A';
  if (slaDateToFormat) {
    try {
      const slaDate = new Date(slaDateToFormat);
      const formatter = new Intl.DateTimeFormat('es-CL', {
        timeZone: 'America/Santiago',
        day: '2-digit',
        month: '2-digit',
        year: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });
      const parts = formatter.formatToParts(slaDate);
      const day = parts.find(p => p.type === 'day')?.value;
      const month = parts.find(p => p.type === 'month')?.value;
      const year = parts.find(p => p.type === 'year')?.value;
      let hour = parts.find(p => p.type === 'hour')?.value;
      let minute = parts.find(p => p.type === 'minute')?.value;

      if (fallbackTime && (hour === '00' || !hour)) {
        try {
          const fbDate = new Date(fallbackTime);
          const fbParts = formatter.formatToParts(fbDate);
          const fbH = fbParts.find(p => p.type === 'hour')?.value;
          const fbM = fbParts.find(p => p.type === 'minute')?.value;
          if (fbH && fbM && (fbH !== '00' || fbM !== '00')) {
            hour = fbH;
            minute = fbM;
          }
        } catch (e: any) {}
      }

      if (day && month && year) {
        formattedSla = `${day}/${month}/${year} ${hour || '23'}:${minute || '59'}`;
      }
    } catch (e: any) {
      console.warn(`Error formateando SLA para ${groupId}:`, e.message);
    }
  }

  const shippingMethod = formattedSla !== 'N/A' ? `${baseMethod} - SLA: ${formattedSla}` : baseMethod;
  const targetStatus = mapMeliStatus(shippingStatus);

  // Determinar comercios operativos del holding (mismo RUT normalizado, excluyendo filas paraguas sin operación)
  const holdingComercios = await resolveHoldingComercios(integration.comercio);

  const cleanMeliId = groupId.replace(/\D/g, "");
  const { data: existingOrders } = await supabase
    .from('orders')
    .select('id, status, estado_wms, comercio, external_order_number, tracking_number, raw_meli_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement')
    .in('comercio', holdingComercios)
    .eq('external_platform', 'MercadoLibre')
    .ilike('external_order_number', `%${cleanMeliId}`);

  const existingOrder = (existingOrders && existingOrders.length > 0) ? existingOrders[0] : null;

  let localOrderId = null;
  let shouldInsertItems = false;

  if (existingOrder) {
    localOrderId = existingOrder.id;
    const existingRaw = (existingOrder as any).raw_meli_data || {};
    const isWmsItemsEdited = (existingOrder as any).wms_items_edited === true || existingRaw.wms_items_edited === true;
    const isWmsShippingEdited = (existingOrder as any).wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;

    if (isCancelled && existingOrder.status !== 'cancelado') {
      const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();
      const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];
      const cancelPayload: Record<string, any> = {
        payment_status: group.status,
        status: 'cancelado'
      };
      if (!estadosWmsProtegidos.includes(currentWmsState)) {
        cancelPayload.estado_wms = 'Cancelado';
      }
      await supabase
        .from('orders')
        .update(cancelPayload)
        .eq('id', existingOrder.id);
    } else {
      const updatePayload: any = {
        payment_status: group.status,
        raw_meli_data: {
          ...(Array.isArray(group.orders) ? { orders: group.orders } : group.orders),
          ...(shippingData ? { shipping: shippingData } : {}),
          ...(shippingStatus ? { shipping_status: shippingStatus } : {}),
          ...(existingRaw.admin_notes ? { admin_notes: existingRaw.admin_notes } : {}),
          ...(existingRaw.wms_admin_notes ? { wms_admin_notes: existingRaw.wms_admin_notes } : {}),
          ...(existingRaw.internal_notes ? { internal_notes: existingRaw.internal_notes } : {}),
          ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
          ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
          ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
        },
        shipping_method: shippingMethod
      };
      
      if (meliTrackingNumber && !existingOrder.tracking_number) {
        updatePayload.tracking_number = meliTrackingNumber;
      }

      const terminalStatuses = ['despachado', 'cancelado', 'entregado', 'retirado'];
      if (!terminalStatuses.includes(existingOrder.status) || (existingOrder.status === 'despachado' && targetStatus === 'entregado')) {
        // SÓLO actualizar estado si MercadoLibre indica despacho/entrega
        // No sobreescribir el avance operacional del WMS (En procesamiento, En preparación, Pickeado)
        if (targetStatus === 'despachado') {
          updatePayload.status = 'despachado';
          updatePayload.estado_wms = 'Despachado';
        }
      }

      await supabase
        .from('orders')
        .update(updatePayload)
        .eq('id', existingOrder.id);
    }

    if (!isWmsItemsEdited) {
      const { data: existingItems, error: itemsCheckErr } = await supabase
        .from('order_items')
        .select('id')
        .eq('order_id', localOrderId);

      if (!itemsCheckErr && (!existingItems || existingItems.length === 0)) {
        shouldInsertItems = true;
      }
    }
  } else {
    if (isCancelled) return;

    // Cargar equivalencias de SKU de todos los comercios del holding
    const { skuMap, skuMultMap, skuEqMeta } = await loadHoldingSkuEquivalences(holdingComercios);

    const itemsList: any[] = [];
    const itemQuantities: Record<string, number> = {};
    const itemNames: string[] = [];
    const skuEqByMappedSku: Record<string, any> = {};

    for (const order of group.orders) {
      for (const item of order.order_items) {
        let sku = item.item.seller_sku || item.item.seller_custom_field || '';
        if ((!sku || sku === 'Sin SKU') && item.item.variation_attributes) {
          const vSku = item.item.variation_attributes.find((a: any) => a.id === 'SELLER_SKU');
          if (vSku && vSku.value_name) sku = vSku.value_name;
        }
        sku = sku ? sku.trim() : '';
        if (!sku || sku === 'Sin SKU' || sku === 'SinSKU') {
          sku = item.item.id || 'Sin SKU';
        }
        sku = sku.trim().replace(/\s+/g, '');
        const eqMeta = skuEqMeta[sku] || skuEqMeta[sku.toUpperCase()] || null;
        const mappedSku = skuMap[sku] || skuMap[sku.toUpperCase()] || sku;
        const eqMult = skuMultMap[sku] || skuMultMap[sku.toUpperCase()] || 1;
        const scaledQty = Number(item.quantity || 1) * eqMult;

        if (eqMeta && !skuEqByMappedSku[mappedSku]) {
          skuEqByMappedSku[mappedSku] = eqMeta;
        }

        itemsList.push({
          itemId: item.item.id,
          variationId: item.item.variation_id ? item.item.variation_id.toString() : null,
          title: item.item.title,
          price: Number(item.unit_price || 0),
          quantity: scaledQty,
          sku: mappedSku,
          rawSku: sku,
          variation: item.item.variation_attributes ? item.item.variation_attributes.map((v: any) => v.value_name).join(', ') : 'N/A'
        });

        itemQuantities[mappedSku] = (itemQuantities[mappedSku] || 0) + scaledQty;
        if (item.item.title && !itemNames.includes(item.item.title)) {
          itemNames.push(item.item.title);
        }
      }
    }

    const flatSku = Object.keys(itemQuantities).join(', ');
    const flatItemName = itemNames.join(', ');
    const flatQuantity = Object.values(itemQuantities).reduce((sum, qty) => sum + qty, 0);

    let customerName = 'Cliente MercadoLibre';
    if (group.buyer) {
      customerName = `${group.buyer.first_name || ''} ${group.buyer.last_name || ''}`.trim() || group.buyer.nickname || 'Cliente MercadoLibre';
    }

    let shippingAddress = 'No especificada';
    let shippingCity = 'No especificada';
    let shippingComplement = '';
    if (receiverAddress) {
      shippingAddress = (receiverAddress.street_name || '') + ' ' + (receiverAddress.street_number || '');
      if (shippingAddress.trim() === '' && receiverAddress.address_line) {
        shippingAddress = receiverAddress.address_line;
      }
      shippingCity = receiverAddress.city?.name || receiverAddress.municipality?.name || 'No especificada';
      shippingComplement = receiverAddress.comment || '';
    }

    const customerPhone = receiverAddress?.receiver_phone || 'No especificado';

    // Determinar comercio a asignar basado en el catálogo activo del holding (con desempate por stock y catálogo maestro)
    const {
      resolvedCommerce,
      matchedProductsBySku,
      resolutionReason
    } = await resolveOrderRoutingForHolding({
      itemQuantities,
      skuEqByMappedSku,
      holdingComercios,
      defaultCommerce: integration.comercio
    });

    const targetCtx = await resolveCommerceOperationalContext(resolvedCommerce, integration.merchant_id);
    const firstMatchedForTarget: any = Object.values(matchedProductsBySku).find(
      (p: any) => p && p.comercio === resolvedCommerce && p.merchant_id
    );
    const resolvedMerchantId = firstMatchedForTarget?.merchant_id || targetCtx.merchantId || integration.merchant_id;
    const warehouseId = targetCtx.warehouseId;
    const sucursalPickeo = targetCtx.sucursalPickeo;

    if (resolvedCommerce !== integration.comercio) {
      console.log(`🎯 [Webhook] Pedido ${groupId} enrutado automáticamente a "${resolvedCommerce}" (Sucursal: ${sucursalPickeo}) [${resolutionReason}]`);
    }

    const finalGroupId = await resolveMeliOrderNumber(resolvedCommerce, groupId);

    const orderDataToSave = {
      merchant_id: resolvedMerchantId,
      comercio: resolvedCommerce,
      external_order_number: finalGroupId,
      external_platform: 'MercadoLibre',
      payment_status: group.status,
      total_value: group.total_value,
      customer_email: 'no-email@mercadolibre.cl',
      customer_phone: customerPhone,
      customer_name: customerName,
      shipping_address: shippingAddress,
      shipping_city: shippingCity,
      shipping_complement: shippingComplement,
      tracking_number: meliTrackingNumber || null,
      raw_meli_data: {
        orders: group.orders,
        ...(shippingData ? { shipping: shippingData } : {}),
        ...(shippingStatus ? { shipping_status: shippingStatus } : {})
      },
      origen: 'MercadoLibre',
      item: flatItemName,
      cantidad: flatQuantity,
      sku: flatSku,
      shipping_method: shippingMethod,
      sucursal_pickeo: sucursalPickeo,
      status: 'para procesar',
      estado_wms: 'En procesamiento',
      created_at: group.date_created
    };

    const { data: newOrder, error: insErr } = await supabase
      .from('orders')
      .insert([orderDataToSave])
      .select('id')
      .single();

    if (insErr) {
      throw new Error(`Error al insertar pedido local ${groupId}: ${insErr.message}`);
    }

    localOrderId = newOrder.id;
    shouldInsertItems = true;

    if (localOrderId && shouldInsertItems) {
      if (!warehouseId) {
        throw new Error("No hay bodega configurada.");
      }

      for (const [sku, qty] of Object.entries(itemQuantities)) {
        let product: any = null;
        let itemWarehouseId = warehouseId;

        // 1. Reusar producto ya identificado exactamente en el comercio resuelto
        const preMatched = matchedProductsBySku[sku];
        if (preMatched && preMatched.comercio === resolvedCommerce && preMatched.status !== 'archived') {
          product = preMatched;
        }

        // 2. Buscar producto activo por SKU (exacto o case-insensitive) en resolvedCommerce
        if (!product && sku) {
          const { data: exactProds } = await supabase
            .from('products')
            .select('id, comercio, status')
            .eq('comercio', resolvedCommerce)
            .eq('sku', sku);
          const activeExact = (exactProds || []).find((p: any) => p.status !== 'archived');
          if (activeExact) product = activeExact;
        }

        if (!product && sku) {
          const { data: ilikeProds } = await supabase
            .from('products')
            .select('id, comercio, status, sku')
            .eq('comercio', resolvedCommerce)
            .ilike('sku', escapeLikePattern(sku));
          const activeIlike = (ilikeProds || []).find(
            (p: any) => p.status !== 'archived' && String(p.sku || '').trim().toUpperCase() === sku.trim().toUpperCase()
          );
          if (activeIlike) product = activeIlike;
        }

        // 3. En pedidos genuinamente mixtos (fallback al comercio por defecto), enlazar al producto real del holding sin duplicarlo
        if (!product && preMatched && preMatched.status !== 'archived') {
          product = preMatched;
          const itemCtx = await resolveCommerceOperationalContext(
            preMatched.comercio,
            preMatched.merchant_id || resolvedMerchantId
          );
          if (itemCtx.warehouseId) {
            itemWarehouseId = itemCtx.warehouseId;
          }
          console.log(`↪️ [Webhook] Pedido mixto: enlazando SKU ${sku} a su producto real en ${preMatched.comercio}`);
        }

        if (!product) {
          const itemDetail = itemsList.find(i => i.sku === sku);
          let barcode = sku;
          let name = 'Producto MercadoLibre ' + sku;
          let price = 0;
          let rawItemData = null;
          let meliItemId = null;
          let meliVariationId = null;

          let meliImageUrl: string | null = null;
          if (itemDetail) {
            name = itemDetail.title;
            price = itemDetail.price;
            meliItemId = itemDetail.itemId;
            meliVariationId = itemDetail.variationId;
            
            try {
              const itemRes = await fetch(`https://api.mercadolibre.com/items/${itemDetail.itemId}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
              });
              if (itemRes.ok) {
                rawItemData = await itemRes.json();
                if (rawItemData.attributes) {
                  const gtinAttr = rawItemData.attributes.find((a: any) => a.id === 'GTIN' || a.id === 'EAN');
                  if (gtinAttr && gtinAttr.value_name) {
                    barcode = gtinAttr.value_name;
                  }
                }
                const rawPic = rawItemData.pictures?.[0]?.secure_url || rawItemData.secure_thumbnail || rawItemData.thumbnail || null;
                if (rawPic) meliImageUrl = String(rawPic).replace(/^http:\/\//i, 'https://');
              }
            } catch (e: any) {
              console.error(`Error al buscar barcode para ${sku}:`, e.message);
            }
          }

          const { data: newProd, error: prodErr } = await supabase
            .from('products')
            .insert([{
              merchant_id: resolvedMerchantId,
              comercio: resolvedCommerce,
              sku: sku,
              name: name,
              barcode: barcode,
              price: price,
              image_url: meliImageUrl,
              description: 'Creado automáticamente desde integración de MercadoLibre',
              meli_item_id: meliItemId,
              meli_variation_id: meliVariationId,
              raw_meli_data: rawItemData
            }])
            .select('id, comercio')
            .single();

          if (!prodErr && newProd) {
            product = newProd;
          }
        }

        if (product) {
          await supabase
            .from('order_items')
            .insert([{
              order_id: localOrderId,
              product_id: product.id,
              warehouse_id: itemWarehouseId,
              quantity: qty
            }]);
        }
      }
    }

    const finalTargetStatus = mapMeliStatus(shippingStatus);
    if (finalTargetStatus === 'despachado' || finalTargetStatus === 'cancelado') {
      const upData: any = { 
        status: finalTargetStatus,
        estado_wms: finalTargetStatus === 'despachado' ? 'Despachado' : 'Cancelado'
      };
      await supabase
        .from('orders')
        .update(upData)
        .eq('id', localOrderId);
    }
  }
}

async function handleItemNotification(itemId: string, integration: any, accessToken: string) {
  const itemUrl = `https://api.mercadolibre.com/items/${itemId}`;
  const response = await fetch(itemUrl, {
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });

  if (!response.ok) {
    throw new Error(`Error fetching item details: ${response.status}`);
  }

  const itemDetail = await response.json();
  const holdingComercios = await resolveHoldingComercios(integration.comercio);
  const { skuMap } = await loadHoldingSkuEquivalences(holdingComercios);

  const mainMeliImgRaw = itemDetail.pictures?.[0]?.secure_url || itemDetail.secure_thumbnail || itemDetail.thumbnail || null;
  const mainMeliImg = mainMeliImgRaw ? String(mainMeliImgRaw).replace(/^http:\/\//i, 'https://') : null;

  const upsertSyncedAndBackfillImage = async (cleanSku: string, mappedSku: string, name: string, imageUrl: string | null) => {
    // Guardar únicamente en synced_products (NO crear/duplicar productos en la tabla maestra `products` bajo integration.comercio)
    const syncedRow = {
      comercio: integration.comercio,
      platform: "MercadoLibre",
      sku: cleanSku,
      name: name,
      image_url: imageUrl
    };

    const { error: syncErr } = await supabase
      .from("synced_products")
      .upsert(syncedRow, { onConflict: "comercio,platform,sku" });

    if (syncErr) {
      console.error(`Error al sincronizar SKU ${cleanSku} en synced_products:`, syncErr.message);
    }

    // Completar image_url faltante solo en productos activos ya existentes dentro del holding (sin alterar comercio ni crear fantasmas)
    if (imageUrl) {
      const targetSkus = [...new Set([cleanSku, mappedSku].filter(Boolean))];
      for (const s of targetSkus) {
        await supabase
          .from("products")
          .update({ image_url: imageUrl })
          .in("comercio", holdingComercios)
          .neq("status", "archived")
          .ilike("sku", escapeLikePattern(s))
          .or("image_url.is.null,image_url.eq.");
      }
    }
  };

  if (itemDetail.variations && itemDetail.variations.length > 0) {
    for (const variation of itemDetail.variations) {
      const rawSku = getMeliSku(variation, variation.id.toString());
      const cleanSku = rawSku.trim().replace(/\s+/g, '');
      const mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;

      let variantName = itemDetail.title;
      if (variation.attribute_combinations && variation.attribute_combinations.length > 0) {
        const combos = variation.attribute_combinations.map((a: any) => a.value_name).filter(Boolean).join(', ');
        if (combos) variantName += ` - ${combos}`;
      }

      let varImg = mainMeliImg;
      if (Array.isArray(variation.picture_ids) && variation.picture_ids.length > 0 && Array.isArray(itemDetail.pictures)) {
        const matchedPic = itemDetail.pictures.find((p: any) => p.id === variation.picture_ids[0]);
        if (matchedPic?.secure_url || matchedPic?.url) {
          varImg = String(matchedPic.secure_url || matchedPic.url).replace(/^http:\/\//i, 'https://');
        }
      }

      await upsertSyncedAndBackfillImage(cleanSku, mappedSku, variantName, varImg);
    }
  } else {
    const rawSku = getMeliSku(itemDetail, itemDetail.id);
    const cleanSku = rawSku.trim().replace(/\s+/g, '');
    const mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;

    await upsertSyncedAndBackfillImage(cleanSku, mappedSku, itemDetail.title, mainMeliImg);
  }
}

// ==========================================
// HELPERS DE HOLDING Y ENRUTAMIENTO POR PRODUCTO
// ==========================================
function normalizeRut(rut: string | null | undefined): string {
  return String(rut || '').replace(/[.\-\s]/g, '').toUpperCase().trim();
}

function escapeLikePattern(val: string | null | undefined): string {
  return String(val || '').replace(/[\\%_]/g, (m) => `\\${m}`);
}

function isAutoCreatedMeliProduct(product: any): boolean {
  const desc = String(product?.description || '').trim().toLowerCase();
  return (
    desc.startsWith('creado automáticamente desde integración de mercadolibre') ||
    desc.startsWith('publicación mercadolibre')
  );
}

async function resolveHoldingComercios(baseCommerce: string): Promise<string[]> {
  if (!baseCommerce) return [];
  const fallback = [baseCommerce];
  try {
    const { data: baseConfig } = await supabase
      .from('comercios_adicional_config')
      .select('comercio, rut')
      .eq('comercio', baseCommerce)
      .maybeSingle();

    const cleanRut = normalizeRut(baseConfig?.rut);
    if (!cleanRut) return fallback;

    const { data: allRutRows } = await supabase
      .from('comercios_adicional_config')
      .select('comercio, rut, comercio_id, default_warehouse_id')
      .not('rut', 'is', null);

    if (!allRutRows || allRutRows.length === 0) return fallback;

    const matched = allRutRows.filter((row: any) => {
      if (!row.comercio) return false;
      if (normalizeRut(row.rut) !== cleanRut) return false;
      if (row.comercio === baseCommerce) return true;
      const upper = String(row.comercio).trim().toUpperCase();
      if (upper === 'BIG BANG' || upper === 'BIG BANG SPA' || upper.startsWith('HOLDING ')) return false;
      if (!row.comercio_id && !row.default_warehouse_id) return false;
      return true;
    });

    const unique = [...new Set([baseCommerce, ...matched.map((r: any) => r.comercio)])];
    return unique.length > 0 ? unique : fallback;
  } catch (err: any) {
    console.warn("Error al obtener holding para el comercio:", baseCommerce, err.message);
    return fallback;
  }
}

async function loadHoldingSkuEquivalences(holdingComercios: string[]) {
  const skuMap: Record<string, string> = {};
  const skuMultMap: Record<string, number> = {};
  const skuEqMeta: Record<string, any> = {};
  if (!holdingComercios || holdingComercios.length === 0) {
    return { skuMap, skuMultMap, skuEqMeta };
  }

  let { data: equivalences, error: eqLoadErr } = await supabase
    .from('sku_equivalences')
    .select('platform_sku, master_sku, platform, comercio, quantity_multiplier, master_product_id')
    .in('comercio', holdingComercios);

  if (eqLoadErr) {
    ({ data: equivalences } = await supabase
      .from('sku_equivalences')
      .select('platform_sku, master_sku, platform, comercio')
      .in('comercio', holdingComercios));
  }

  const registerEq = (e: any) => {
    if (!e.platform_sku || !e.master_sku) return;
    const clean = e.platform_sku.trim().replace(/\s+/g, '');
    const mTrim = e.master_sku.trim();
    const mult = Math.max(1, Number(e.quantity_multiplier || 1));
    const meta = {
      comercio: e.comercio || null,
      masterProductId: e.master_product_id || null,
      masterSku: mTrim,
      mult,
      platform: e.platform || 'Todas'
    };
    skuMap[clean] = mTrim;
    skuMap[clean.toUpperCase()] = mTrim;
    skuMultMap[clean] = mult;
    skuMultMap[clean.toUpperCase()] = mult;
    skuEqMeta[clean] = meta;
    skuEqMeta[clean.toUpperCase()] = meta;
  };

  if (equivalences) {
    equivalences.filter((e: any) => e.platform === 'Todas').forEach(registerEq);
    equivalences.filter((e: any) => e.platform === 'MercadoLibre').forEach(registerEq);
  }

  return { skuMap, skuMultMap, skuEqMeta };
}

async function resolveCommerceOperationalContext(commerce: string, fallbackMerchantId: string) {
  let warehouseId: string | null = null;
  let resolvedMerchantId = fallbackMerchantId;

  if (commerce) {
    const [{ data: cacWh }, { data: activeProd }] = await Promise.all([
      supabase
        .from('comercios_adicional_config')
        .select('default_warehouse_id, comercio_id')
        .eq('comercio', commerce)
        .maybeSingle(),
      supabase
        .from('products')
        .select('merchant_id, status')
        .eq('comercio', commerce)
        .neq('status', 'archived')
        .limit(1)
        .maybeSingle()
    ]);

    if (activeProd?.merchant_id) {
      resolvedMerchantId = activeProd.merchant_id;
    }

    if (cacWh?.default_warehouse_id) {
      warehouseId = cacWh.default_warehouse_id;
    } else if (cacWh?.comercio_id) {
      const { data: whByComercioId } = await supabase
        .from('merchants_warehouses')
        .select('warehouse_id')
        .eq('merchant_id', cacWh.comercio_id)
        .limit(1)
        .maybeSingle();
      if (whByComercioId?.warehouse_id) {
        warehouseId = whByComercioId.warehouse_id;
      }
    }
  }

  if (!warehouseId && resolvedMerchantId) {
    const { data: whRel } = await supabase
      .from('merchants_warehouses')
      .select('warehouse_id')
      .eq('merchant_id', resolvedMerchantId)
      .limit(1)
      .maybeSingle();
    if (whRel?.warehouse_id) {
      warehouseId = whRel.warehouse_id;
    }
  }

  if (!warehouseId && fallbackMerchantId && fallbackMerchantId !== resolvedMerchantId) {
    const { data: whRelFb } = await supabase
      .from('merchants_warehouses')
      .select('warehouse_id')
      .eq('merchant_id', fallbackMerchantId)
      .limit(1)
      .maybeSingle();
    if (whRelFb?.warehouse_id) {
      warehouseId = whRelFb.warehouse_id;
    }
  }

  if (!warehouseId) {
    const { data: defaultWh } = await supabase.from('warehouses').select('id').limit(1).maybeSingle();
    if (defaultWh?.id) {
      warehouseId = defaultWh.id;
    }
  }

  let sucursalPickeo = 'Sucursal Ñuñoa';
  if (warehouseId) {
    try {
      const { data: whRow } = await supabase.from('warehouses').select('name').eq('id', warehouseId).maybeSingle();
      if (whRow?.name) {
        const whNameLower = whRow.name.toLowerCase();
        if (whNameLower.includes('la reina')) {
          sucursalPickeo = 'Sucursal La Reina';
        } else if (whNameLower.includes('recoleta')) {
          sucursalPickeo = 'Sucursal Recoleta';
        } else {
          sucursalPickeo = 'Sucursal Ñuñoa';
        }
      }
    } catch (_whErr) {}
  }

  return {
    comercio: commerce,
    merchantId: resolvedMerchantId,
    warehouseId,
    sucursalPickeo
  };
}

async function matchProductInHolding(sku: string, holdingComercios: string[], eqMeta: any = null) {
  const cleanSku = String(sku || '').trim();
  const skuUpper = cleanSku.toUpperCase();
  if (!cleanSku) return null;

  // 1. Validar master_product_id si proviene de equivalencia explícita
  if (eqMeta?.masterProductId) {
    const { data: eqProd } = await supabase
      .from('products')
      .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
      .eq('id', eqMeta.masterProductId)
      .maybeSingle();
    if (eqProd && eqProd.status !== 'archived' && holdingComercios.includes(eqProd.comercio)) {
      return { comercio: eqProd.comercio, product: eqProd, reason: 'sku_equivalence_master_product_id' };
    }
  }

  // 2. Buscar productos activos por SKU (case-insensitive seguro) dentro del holding
  const { data: skuRows } = await supabase
    .from('products')
    .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
    .in('comercio', holdingComercios)
    .ilike('sku', escapeLikePattern(cleanSku));

  let candidates = (skuRows || []).filter(
    (p: any) => p.status !== 'archived' && String(p.sku || '').trim().toUpperCase() === skuUpper
  );

  // 3. Fallback por barcode / barcode_wms exacto en el holding
  if (candidates.length === 0) {
    const { data: bcRows } = await supabase
      .from('products')
      .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
      .in('comercio', holdingComercios)
      .eq('barcode', cleanSku);
    candidates = (bcRows || []).filter((p: any) => p.status !== 'archived');
  }

  if (candidates.length === 0) {
    const { data: bcWmsRows } = await supabase
      .from('products')
      .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
      .in('comercio', holdingComercios)
      .eq('barcode_wms', cleanSku);
    candidates = (bcWmsRows || []).filter((p: any) => p.status !== 'archived');
  }

  if (candidates.length === 0) {
    if (eqMeta?.comercio && holdingComercios.includes(eqMeta.comercio)) {
      return { comercio: eqMeta.comercio, product: null, reason: 'sku_equivalence_commerce' };
    }
    return null;
  }

  const stockByProdId: Record<string, number> = {};
  if (candidates.length > 1) {
    const { data: invRows } = await supabase
      .from('inventory')
      .select('product_id, quantity')
      .in('product_id', candidates.map((c: any) => c.id));
    (invRows || []).forEach((r: any) => {
      stockByProdId[r.product_id] = (stockByProdId[r.product_id] || 0) + Number(r.quantity || 0);
    });
  }

  const enriched = candidates.map((p: any) => ({
    product: p,
    comercio: p.comercio,
    stock: stockByProdId[p.id] || 0,
    isAutoMeli: isAutoCreatedMeliProduct(p),
    hasDims: Number(p.largo) > 0 && Number(p.ancho) > 0 && Number(p.alto) > 0
  }));

  const compareWithinCommerce = (a: any, b: any) => {
    if (b.stock !== a.stock) return b.stock - a.stock;
    if (a.isAutoMeli !== b.isAutoMeli) return a.isAutoMeli ? 1 : -1;
    if (a.hasDims !== b.hasDims) return a.hasDims ? -1 : 1;
    return 0;
  };

  const bestByCommerce = new Map<string, any>();
  for (const cand of enriched) {
    const prev = bestByCommerce.get(cand.comercio);
    if (!prev || compareWithinCommerce(cand, prev) < 0) {
      bestByCommerce.set(cand.comercio, cand);
    }
  }

  const perCommerce = [...bestByCommerce.values()];
  if (perCommerce.length === 1) {
    return { comercio: perCommerce[0].comercio, product: perCommerce[0].product, reason: 'unique_commerce_match' };
  }

  let remaining = perCommerce;

  const withStock = remaining.filter((x) => x.stock > 0);
  if (withStock.length === 1) {
    return { comercio: withStock[0].comercio, product: withStock[0].product, reason: 'tiebreak_physical_stock' };
  }
  if (withStock.length > 1) remaining = withStock;

  const masterOnly = remaining.filter((x) => !x.isAutoMeli);
  if (masterOnly.length === 1) {
    return { comercio: masterOnly[0].comercio, product: masterOnly[0].product, reason: 'tiebreak_master_catalog' };
  }
  if (masterOnly.length > 1) remaining = masterOnly;

  const withDims = remaining.filter((x) => x.hasDims);
  if (withDims.length === 1) {
    return { comercio: withDims[0].comercio, product: withDims[0].product, reason: 'tiebreak_dimensions' };
  }

  return { comercio: null, product: null, reason: 'ambiguous_multi_commerce', ambiguousComercios: remaining.map((x) => x.comercio) };
}

async function resolveOrderRoutingForHolding(params: {
  itemQuantities: Record<string, number>;
  skuEqByMappedSku: Record<string, any>;
  holdingComercios: string[];
  defaultCommerce: string;
}) {
  const { itemQuantities, skuEqByMappedSku, holdingComercios, defaultCommerce } = params;
  const matchedProductsBySku: Record<string, any> = {};
  const resolvedComercios: string[] = [];
  const reasons: string[] = [];

  if (!Array.isArray(holdingComercios) || holdingComercios.length <= 1) {
    return {
      resolvedCommerce: defaultCommerce,
      matchedProductsBySku,
      resolutionReason: 'single_commerce_account'
    };
  }

  for (const sku of Object.keys(itemQuantities || {})) {
    const eqMeta = skuEqByMappedSku?.[sku] || null;
    const match = await matchProductInHolding(sku, holdingComercios, eqMeta);
    if (match) {
      if (match.product) {
        matchedProductsBySku[sku] = match.product;
      }
      if (match.comercio) {
        resolvedComercios.push(match.comercio);
        reasons.push(`${sku}->${match.comercio}(${match.reason})`);
      } else {
        reasons.push(`${sku}->AMBIGUO(${(match.ambiguousComercios || []).join('/')})`);
      }
    } else {
      reasons.push(`${sku}->NO_IDENTIFICADO`);
    }
  }

  const uniqueComercios = [...new Set(resolvedComercios)];
  if (uniqueComercios.length === 1) {
    return {
      resolvedCommerce: uniqueComercios[0],
      matchedProductsBySku,
      resolutionReason: reasons.join(', ')
    };
  }

  if (uniqueComercios.length > 1) {
    console.log(`⚠️ [Webhook] Pedido mixto real detectado (${uniqueComercios.join(', ')}). Asignando a tienda por defecto: ${defaultCommerce} [${reasons.join('; ')}]`);
    return {
      resolvedCommerce: defaultCommerce,
      matchedProductsBySku,
      resolutionReason: `mixed_order_fallback:${reasons.join(', ')}`
    };
  }

  return {
    resolvedCommerce: defaultCommerce,
    matchedProductsBySku,
    resolutionReason: `unidentified_fallback:${reasons.join(', ')}`
  };
}

async function getValidAccessToken(integration: any) {
  const tokenUrl = 'https://api.mercadolibre.com/oauth/token';

  if (integration.refresh_token) {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: integration.client_id,
      client_secret: integration.client_secret,
      refresh_token: integration.refresh_token
    });

    try {
      const res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString()
      });

      if (!res.ok) throw new Error(`Token refresh failed: ${res.status}`);

      const data = await res.json();
      
      await supabase
        .from('merchant_integrations')
        .update({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          username: String(data.user_id)
        })
        .eq('id', integration.id);

      return { accessToken: data.access_token, userId: data.user_id };
    } catch (e) {
      console.error("Error al renovar token:", e.message);
      return null;
    }
  }

  if (integration.access_token && !integration.refresh_token) {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: integration.client_id,
      client_secret: integration.client_secret,
      code: integration.access_token,
      redirect_uri: integration.shop_url || 'https://www.google.com'
    });

    try {
      const res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString()
      });

      if (!res.ok) throw new Error(`Auth code exchange failed: ${res.status}`);

      const data = await res.json();

      await supabase
        .from('merchant_integrations')
        .update({
          access_token: data.access_token,
          refresh_token: data.refresh_token,
          username: String(data.user_id)
        })
        .eq('id', integration.id);

      return { accessToken: data.access_token, userId: data.user_id };
    } catch (e) {
      console.error(`Error al intercambiar código:`, e.message);
      return null;
    }
  }

  return null;
}

async function downloadMeliLabel(shippingId: string | number, accessToken: string): Promise<string | null> {
  if (!shippingId || shippingId === 'N/A') return null;

  const url = `https://api.mercadolibre.com/shipment_labels?shipment_ids=${shippingId}&savePdf=Y`;

  try {
    const res = await fetch(url, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });

    if (!res.ok) return null;

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      const buffer = await res.arrayBuffer();
      const binary = String.fromCharCode(...new Uint8Array(buffer));
      return btoa(binary);
    }
    return null;
  } catch (e) {
    console.error(`Error descargando etiqueta:`, e.message);
    return null;
  }
}

function mapMeliStatus(meliShippingStatus: string) {
  const s = (meliShippingStatus || '').toLowerCase().trim();
  if (s === 'cancelled') return 'cancelado';
  if (s === 'shipped' || s === 'delivered' || s === 'returned') return 'despachado';
  // En MercadoLibre, ready_to_ship o handling significa que el pedido fue pagado y su etiqueta está lista,
  // pero en el flujo operativo del WMS Stocka debe ingresar a "para procesar" (En procesamiento)
  return 'para procesar';
}

function getMeliSku(itemOrVariation: any, fallback: string): string {
  let sku = itemOrVariation.seller_custom_field || 'Sin SKU';
  if ((sku === 'Sin SKU' || sku === '') && itemOrVariation.attributes) {
    const skuAttr = itemOrVariation.attributes.find((a: any) => a.id === 'SELLER_SKU');
    if (skuAttr && skuAttr.value_name) sku = skuAttr.value_name;
  }
  sku = sku.trim().replace(/\s+/g, '');
  if (sku === 'SinSKU' || sku === 'SinSKU' || sku === '') {
    return fallback;
  }
  return sku;
}

function getBarcodeFromAttributes(attributes: any[] | undefined, fallback: string): string {
  if (!attributes) return fallback;
  const barcodeAttr = attributes.find((a: any) => a.id === 'GTIN' || a.id === 'EAN' || a.id === 'UPC');
  return barcodeAttr && barcodeAttr.value_name ? barcodeAttr.value_name.trim() : fallback;
}

async function resolveMeliOrderNumber(comercio: string, originalGroupId: string): Promise<string> {
  let orderNumber = (originalGroupId || "").toString().trim();
  let siglaComercio = "";
  let prefijoOrigen = "";
  let agregarPrefijo = false;

  if (comercio) {
    try {
      const { data: configData } = await supabase
        .from("v_comercios_config")
        .select("sigla")
        .eq("nombre", comercio)
        .maybeSingle();

      if (configData && configData.sigla) {
        siglaComercio = configData.sigla.trim().toUpperCase();
      }

      const { data: adicionalConfig } = await supabase
        .from("comercios_adicional_config")
        .select("pedido_trae_sigla, plat_siglas_config")
        .eq("comercio", comercio)
        .maybeSingle();

      if (adicionalConfig) {
        const platConfig = (adicionalConfig.plat_siglas_config || {})["MercadoLibre"];
        if (platConfig) {
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || "").trim().toUpperCase();
        }
      }
    } catch (err: any) {
      console.error("⚠️ Error al consultar configuración de sigla para el comercio:", err);
    }
  }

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

  return finalOrderNumber;
}

