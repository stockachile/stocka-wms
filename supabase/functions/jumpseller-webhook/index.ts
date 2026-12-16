import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { scheduleOrderAddressValidation } from "../_shared/address_validator.ts";

// Configuración cliente Supabase (usando variables de entorno inyectadas por Supabase)
const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

function parseDateSafe(val: any): string {
  if (!val) return new Date().toISOString();
  try {
    const d = new Date(val);
    if (!isNaN(d.getTime())) return d.toISOString();
  } catch (_e) {}

  try {
    const cleaned = String(val).replace(' UTC', 'Z').replace(' ', 'T');
    const d2 = new Date(cleaned);
    if (!isNaN(d2.getTime())) return d2.toISOString();
  } catch (_e) {}

  return new Date().toISOString();
}

function scheduleReactiveEnviameSync(comercio: string, externalOrderNumber: string, orderId?: string | null) {
  if (!supabaseUrl || !supabaseServiceKey || !comercio || !externalOrderNumber) return;
  const task = fetch(`${supabaseUrl}/functions/v1/enviame-webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${supabaseServiceKey}`,
    },
    body: JSON.stringify({
      mode: "sync_order",
      comercio,
      external_order_number: externalOrderNumber,
      order_id: orderId || null,
      delay_ms: 6000,
      retry_delay_ms: 8000,
    }),
  })
    .then(async (res) => {
      const txt = await res.text().catch(() => "");
      console.log(`[Jumpseller -> Envíame Sync] ${comercio} ${externalOrderNumber} -> HTTP ${res.status} ${txt.slice(0, 180)}`);
    })
    .catch((err) => {
      console.warn(`[Jumpseller -> Envíame Sync] Error invocando enviame-webhook para ${externalOrderNumber}:`, err?.message || err);
    });

  const edgeRuntime = (globalThis as any).EdgeRuntime;
  if (edgeRuntime && typeof edgeRuntime.waitUntil === "function") {
    edgeRuntime.waitUntil(task);
  }
}

serve(async (req) => {
  // Solo aceptamos POST
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    // 1. Obtener merchant_id y comercio desde la URL (query parameters)
    // El webhook idealmente incluye comercio para soportar conglomerados/multi-comercio:
    // https://[PROYECTO].supabase.co/functions/v1/jumpseller-webhook?merchant_id=TU-UUID&comercio=MI_COMERCIO
    const url = new URL(req.url);
    const merchantIdParam = (url.searchParams.get("merchant_id") || "").trim();
    const comercioParam = (url.searchParams.get("comercio") || "").trim();

    if (!merchantIdParam && !comercioParam) {
      return new Response("Missing merchant_id or comercio in URL", { status: 400 });
    }

    // 2. Leer cabeceras y raw body antes para permitir verificación HMAC y desambiguación multi-tienda
    const hmacHeader = req.headers.get("jumpseller-hmac-sha256")
      || req.headers.get("x-jumpseller-hmac-sha256")
      || req.headers.get("x-hook-signature")
      || req.headers.get("x-signature")
      || req.headers.get("x-jumpseller-signature");

    const eventTopic = req.headers.get("jumpseller-event")
      || req.headers.get("x-jumpseller-event")
      || req.headers.get("x-hook-event")
      || "";

    const rawBody = await req.text();

    const computeHmacBase64 = async (secretStr: string) => {
      const keyBuf = new TextEncoder().encode(secretStr.trim());
      const key = await crypto.subtle.importKey(
        "raw",
        keyBuf,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const dataBuf = new TextEncoder().encode(rawBody);
      const signature = await crypto.subtle.sign("HMAC", key, dataBuf);
      return btoa(String.fromCharCode(...new Uint8Array(signature)));
    };

    const verifyIntegrationHmac = async (cand: any): Promise<boolean> => {
      if (!cand?.webhook_secret) return false;
      if (!hmacHeader) return false;
      try {
        const sigPrimary = await computeHmacBase64(cand.webhook_secret);
        if (sigPrimary === hmacHeader.trim()) return true;
        if (cand.access_token) {
          try {
            const parsedCreds = JSON.parse(cand.access_token);
            if (parsedCreds?.auth_token) {
              const sigFallback = await computeHmacBase64(String(parsedCreds.auth_token));
              if (sigFallback === hmacHeader.trim()) return true;
            }
          } catch (_) {}
        }
        return false;
      } catch (_err) {
        return false;
      }
    };

    // 3. Resolver la integración priorizando ?comercio= y desambiguando por HMAC si un usuario tiene varias tiendas Jumpseller
    let integration: any = null;
    let hmacAlreadyVerified = false;

    if (comercioParam) {
      const { data } = await supabase
        .from("merchant_integrations")
        .select("merchant_id, webhook_secret, comercio, access_token")
        .ilike("comercio", comercioParam)
        .eq("platform", "Jumpseller")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(1);
      if (data && data.length > 0) integration = data[0];
    }

    if (!integration && merchantIdParam) {
      const { data: candidates, error: intError } = await supabase
        .from("merchant_integrations")
        .select("merchant_id, webhook_secret, comercio, access_token")
        .eq("merchant_id", merchantIdParam)
        .eq("platform", "Jumpseller")
        .eq("is_active", true)
        .order("created_at", { ascending: false });

      if (!intError && candidates && candidates.length === 1) {
        integration = candidates[0];
      } else if (!intError && candidates && candidates.length > 1) {
        if (!hmacHeader) {
          console.error(`[Jumpseller Webhook] Ambigüedad: merchant_id ${merchantIdParam} tiene ${candidates.length} tiendas Jumpseller activas y falta firma HMAC / ?comercio=.`);
          return new Response("Unauthorized: Missing HMAC signature", { status: 401 });
        }
        for (const cand of candidates) {
          if (await verifyIntegrationHmac(cand)) {
            integration = cand;
            hmacAlreadyVerified = true;
            break;
          }
        }
        if (!integration) {
          console.error(`[Jumpseller Webhook] Ninguna de las ${candidates.length} tiendas Jumpseller del merchant ${merchantIdParam} coincidió con la firma HMAC.`);
          return new Response("Unauthorized: Invalid HMAC signature", { status: 401 });
        }
      }
    }

    if (!integration || !integration.webhook_secret) {
      console.error("Integración inactiva o webhook_secret no encontrado para:", comercioParam || merchantIdParam);
      // Retornar 200 para que Jumpseller no reintente indefinidamente
      return new Response("Integration not active or not configured", { status: 200 });
    }

    const merchantId = integration.merchant_id || merchantIdParam;

    if (integration.webhook_secret && !hmacAlreadyVerified) {
      if (!hmacHeader) {
        console.error("Falta cabecera HMAC en petición de Jumpseller para merchant:", merchantId);
        return new Response("Unauthorized: Missing HMAC signature", { status: 401 });
      }

      const isValidHmac = await verifyIntegrationHmac(integration);
      if (!isValidHmac) {
        console.error("Firma HMAC de Jumpseller inválida para merchant:", merchantId);
        return new Response("Unauthorized: Invalid HMAC signature", { status: 401 });
      }
    }

    // 4. Parsear el body JSON
    let payload: any = {};
    try {
      payload = JSON.parse(rawBody);
    } catch (_e) {
      return new Response("Invalid JSON body", { status: 400 });
    }

    // Jumpseller a veces envuelve el objeto en una clave raíz ('order' o 'product')
    const order = payload.order ? payload.order : (eventTopic.startsWith("order_") || (payload.id && (payload.status || payload.shipment_status)) ? payload : null);
    const product = payload.product ? payload.product : (eventTopic.startsWith("product_") || (payload.id && payload.variants) ? payload : null);

    console.log(`Recibido Webhook Jumpseller: ${eventTopic || 'direct_payload'} (Merchant: ${merchantId})`);

    // 5. Lógica según el Evento
    if (eventTopic.startsWith("order_") || (order && !product)) {
      if (!order) {
        return new Response("Invalid order payload", { status: 400 });
      }

      const appCode = String(order.source?.created_from_app_code || "").toLowerCase();
      if (appCode === "mercadolibre") {
        console.log(`⏭️ Ignorando webhook Jumpseller para orden #JS-${order.id} (proviene de la app de Mercado Libre).`);
        return new Response("Ignored MercadoLibre order in Jumpseller", { status: 200 });
      }

      const statusName = order.status; // 'Pending', 'Paid', 'paid', 'Canceled', 'canceled', 'Abandoned', 'abandoned', 'Open'
      const rawStatus = String(order.status_enum || order.status || '').toLowerCase().trim();
      const rawStatusLabel = String(order.status || '').toLowerCase().trim();
      const isCancelled = ['canceled', 'cancelled', 'cancelado', 'abandoned', 'abandonado', 'open'].includes(rawStatus) ||
                          ['canceled', 'cancelled', 'cancelado', 'abandoned', 'abandonado', 'open'].includes(rawStatusLabel);

      if (eventTopic === "order_canceled" || eventTopic === "order_abandoned" || isCancelled) {
        await handleOrderCancel(merchantId, integration.comercio, order);
      } else {
        // order_pending, order_paid, order_updated, etc.
        await handleOrderSave(merchantId, integration.comercio, order);
      }
    } 
    else if (eventTopic.startsWith("product_")) {
      if (!product) {
        return new Response("Invalid product payload", { status: 400 });
      }

      if (eventTopic === "product_deleted") {
        await handleProductDelete(merchantId, product);
      } else {
        // product_created, product_updated
        await handleProductSave(merchantId, integration.comercio, product);
      }
    }

    return new Response("Webhook processed", { status: 200 });

  } catch (error) {
    console.error("Error procesando webhook Jumpseller:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
});

// ==========================================
// FUNCIONES DE MANEJO DE PEDIDOS
// ==========================================

async function handleOrderSave(merchantId: string, comercio: string, order: any) {
  const orderNumber = `#JS-${order.id}`;
  const statusName = order.status; // 'Pending', 'Paid', etc.

  // Resolver prefijos de forma dinámica similar a sync_jumpseller.js
  let prefix = "";
  let prefijoOrigen = "";
  let agregarPrefijo = false;
  try {
    const { data: configData } = await supabase
      .from("v_comercios_config")
      .select("sigla")
      .eq("nombre", comercio)
      .maybeSingle();

    if (configData && configData.sigla) {
      prefix = configData.sigla.trim().toUpperCase();
    }

    const { data: adicionalConfig } = await supabase
      .from("comercios_adicional_config")
      .select("plat_siglas_config")
      .eq("comercio", comercio)
      .maybeSingle();

    if (adicionalConfig) {
      const platConfig = (adicionalConfig.plat_siglas_config || {})["Jumpseller"];
      if (platConfig) {
        agregarPrefijo = platConfig.agregar_prefijo !== false;
        prefijoOrigen = (platConfig.prefijo_origen || "").trim().toUpperCase();
      }
    }
  } catch (err: any) {
    console.error("⚠️ Error consultando sigla de comercio para Jumpseller:", err.message);
  }

  let baseOrderNumber = orderNumber;
  // 1. Quitar prefijo de origen si coincide
  if (prefijoOrigen && baseOrderNumber.toUpperCase().startsWith(prefijoOrigen)) {
    baseOrderNumber = baseOrderNumber.substring(prefijoOrigen.length).trim();
  }

  // 2. Aplicar prefijo del WMS si corresponde
  const finalOrderNumber = (agregarPrefijo && prefix && !baseOrderNumber.toUpperCase().startsWith(prefix))
    ? `${prefix}${baseOrderNumber}`
    : baseOrderNumber;

  // Clasificación de estados (insensible a mayúsculas/minúsculas e idioma)
  const rawStatus = String(order.status_enum || order.status || '').toLowerCase().trim();
  const rawStatusLabel = String(order.status || '').toLowerCase().trim();
  const rawShipStatus = String(order.shipment_status_enum || order.shipment_status || '').toLowerCase().trim();
  const rawShipLabel = String(order.shipment_status || '').toLowerCase().trim();

  const isPaid = ['paid', 'pagado', 'completed', 'confirmed', 'approved'].includes(rawStatus) ||
                 ['paid', 'pagado', 'completed', 'confirmed', 'approved'].includes(rawStatusLabel);
  const isDelivered = ['shipped', 'delivered', 'entregado', 'despachado'].includes(rawShipStatus) ||
                      ['shipped', 'delivered', 'entregado', 'despachado'].includes(rawShipLabel);
  const isCancelled = ['canceled', 'cancelled', 'cancelado', 'abandoned', 'abandonado', 'open'].includes(rawStatus) ||
                      ['canceled', 'cancelled', 'cancelado', 'abandoned', 'abandonado', 'open'].includes(rawStatusLabel);
  const isActive = !isDelivered && !isCancelled;

  // Cargar equivalencias de SKU (con multiplicador)
  const skuMap: Record<string, string> = {};
  const skuMultMap: Record<string, number> = {};
  try {
    let { data: equivalences, error: eqErr } = await supabase
      .from('sku_equivalences')
      .select('platform_sku, master_sku, platform, quantity_multiplier')
      .eq('comercio', comercio);
    if (eqErr) {
      ({ data: equivalences } = await supabase
        .from('sku_equivalences')
        .select('platform_sku, master_sku, platform')
        .eq('comercio', comercio));
    }
    
    if (equivalences) {
      equivalences.filter((e: any) => e.platform === 'Todas').forEach((e: any) => {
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
      equivalences.filter((e: any) => e.platform === 'Jumpseller').forEach((e: any) => {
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

  // Verificar si existe el pedido (tolerante a cambios de prefijo o ingreso manual)
  const rawIdStr = String(order.id);
  const candidateNumbers = [...new Set([
    orderNumber,
    finalOrderNumber,
    rawIdStr,
    `#${rawIdStr}`,
    ...(prefix ? [`${prefix}${rawIdStr}`, `${prefix}#${rawIdStr}`] : [])
  ])];

  const { data: existingOrder } = await supabase
    .from('orders')
    .select('id, external_order_number, external_platform, origen, created_at, status, estado_wms, operador, tracking_number, categoria_entrega, fecha_procesamiento, stock_descontado, raw_jumpseller_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement')
    .eq('comercio', comercio)
    .in('external_order_number', candidateNumbers)
    .in('external_platform', ['Jumpseller', 'Manual'])
    .limit(1)
    .maybeSingle();

  // Calcular ítems de la orden
  const itemNames: string[] = [];
  const itemQuantities: Record<string, number> = {};

  if (order.products) {
    for (const op of order.products) {
      const prodIdRef = op.product_id || op.id;
      let sku = op.sku || (prodIdRef ? `JS-${prodIdRef}${op.variant_id ? '-' + op.variant_id : ''}` : 'Sin-SKU');
      sku = sku.trim().replace(/\s+/g, '');
      let mappedSku = skuMap[sku] || skuMap[sku.toUpperCase()] || sku;
      const eqMult = skuMultMap[sku] || skuMultMap[sku.toUpperCase()] || 1;

      itemQuantities[mappedSku] = (itemQuantities[mappedSku] || 0) + (Number(op.qty || op.quantity || 1) * eqMult);
      if (op.name && !itemNames.includes(op.name)) {
        itemNames.push(op.name);
      }
    }
  }

  const flatSku = Object.keys(itemQuantities).join(', ');
  const flatItemName = itemNames.join(', ');
  const flatQuantity = Object.values(itemQuantities).reduce((sum, qty) => sum + qty, 0);
  const totalValue = Number(order.total || 0);

  // Extraer nombre y apellido completo del cliente (con filtro de emails)
  const isValidName = (str?: string) => {
    if (!str) return false;
    const s = String(str).trim();
    if (!s || s.includes('@') || s.toLowerCase() === 'no registrado' || s.toLowerCase() === 'cliente jumpseller') {
      return false;
    }
    return true;
  };

  const formatFullName = (fName?: string, lName?: string) => {
    const f = (fName || '').trim();
    const l = (lName || '').trim();
    if (f && l) {
      if (f.toLowerCase().endsWith(l.toLowerCase())) return f;
      return `${f} ${l}`;
    }
    return f || l || '';
  };

  const shippingFullName = formatFullName(
    order.shipping_address?.name || order.shipping_address?.first_name,
    order.shipping_address?.surname || order.shipping_address?.last_name
  );
  const billingFullName = formatFullName(
    order.billing_address?.name || order.billing_address?.first_name,
    order.billing_address?.surname || order.billing_address?.last_name
  );
  const customerFullName = (
    order.customer?.fullname ||
    formatFullName(
      order.customer?.name || order.customer?.first_name,
      order.customer?.surname || order.customer?.last_name
    )
  ).trim();

  const validShip = isValidName(shippingFullName) ? shippingFullName : '';
  const validBill = isValidName(billingFullName) ? billingFullName : '';
  const validCust = isValidName(customerFullName) ? customerFullName : '';

  let finalCustomerName = 'Cliente Jumpseller';
  if (validShip) {
    if (!validShip.includes(' ')) {
      if (validCust && validCust.includes(' ') && validCust.toLowerCase().startsWith(validShip.toLowerCase())) {
        finalCustomerName = validCust;
      } else if (validBill && validBill.includes(' ') && validBill.toLowerCase().startsWith(validShip.toLowerCase())) {
        finalCustomerName = validBill;
      } else {
        finalCustomerName = validShip;
      }
    } else {
      finalCustomerName = validShip;
    }
  } else if (validBill) {
    if (!validBill.includes(' ') && validCust && validCust.includes(' ') && validCust.toLowerCase().startsWith(validBill.toLowerCase())) {
      finalCustomerName = validCust;
    } else {
      finalCustomerName = validBill;
    }
  } else if (validCust) {
    finalCustomerName = validCust;
  }

  const orderData: Record<string, any> = {
    merchant_id: merchantId,
    comercio: comercio,
    external_order_number: finalOrderNumber,
    external_platform: 'Jumpseller',
    origen: 'Jumpseller',
    payment_status: isPaid ? 'PAID' : 'PENDING',
    total_value: totalValue,
    customer_email: order.customer?.email || order.shipping_address?.email || order.billing_address?.email,
    customer_phone: order.customer?.phone || order.shipping_address?.phone || order.billing_address?.phone,
    customer_name: finalCustomerName,
    shipping_address: order.shipping_address?.address || order.billing_address?.address,
    shipping_city: order.shipping_address?.city || order.billing_address?.city,
    shipping_complement: order.shipping_address?.municipality || order.shipping_address?.region || '',
    shipping_method: order.shipping_method_name || (order.shipping_option === 'store_pickup' ? 'Retiro en Tienda' : 'Despacho a Domicilio'),
    sku: flatSku || 'Sin SKU',
    item: flatItemName || 'Sin Nombre',
    cantidad: flatQuantity || 1,
    raw_jumpseller_data: order,
    created_at: parseDateSafe(order.completed_at || order.created_at)
  };

  let localOrderId = null;
  let shouldInsertItems = false;

  if (existingOrder) {
    if (existingOrder.estado_wms === 'Entregado') {
      console.log(`Pedido ${finalOrderNumber} ya está en estado inmutable 'Entregado'. Omitiendo actualización desde Jumpseller.`);
      return;
    }

    const existingRaw = (existingOrder as any).raw_jumpseller_data || {};
    const isWmsItemsEdited = (existingOrder as any).wms_items_edited === true || existingRaw.wms_items_edited === true;
    const isWmsShippingEdited = (existingOrder as any).wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;
    const orderDataToUpdate = { ...orderData };

    // Si el pedido fue ingresado previamente con otro formato de número (ej. Manual), preservar su numeración y fecha
    if (existingOrder.external_order_number && existingOrder.external_order_number !== finalOrderNumber) {
      orderDataToUpdate.external_order_number = existingOrder.external_order_number;
      orderDataToUpdate.external_platform = (existingOrder as any).external_platform || 'Jumpseller';
      orderDataToUpdate.origen = (existingOrder as any).origen || 'Jumpseller';
      orderDataToUpdate.created_at = (existingOrder as any).created_at;
    }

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

    const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();
    const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];
    const wasCancelledInWms =
      (existingOrder.status || '').toLowerCase() === 'cancelado' ||
      currentWmsState === 'cancelado';
    const lastRecordedJsStatus = String(existingRaw.status_enum || existingRaw.status || '').toLowerCase().trim();
    const lastRecordedJsLabel = String(existingRaw.status || '').toLowerCase().trim();
    const jsSystemCancelStatuses = ['canceled', 'cancelled', 'cancelado', 'abandoned', 'abandonado', 'pending payment', 'pending_payment', 'pago pendiente', 'open', 'abierto'];
    const wasSystemPaymentCancelInJs =
      jsSystemCancelStatuses.includes(lastRecordedJsStatus) ||
      jsSystemCancelStatuses.includes(lastRecordedJsLabel);
    const wasCancelledByUserInWms =
      existingRaw.wms_manually_cancelled === true ||
      (wasCancelledInWms && Boolean(lastRecordedJsStatus || lastRecordedJsLabel) && !wasSystemPaymentCancelInJs);
    const normalizedOperador = String((existingOrder as any).operador || '').trim().toUpperCase();
    const isAutoRetiroOperador =
      String((existingOrder as any).categoria_entrega || '').trim().toUpperCase() === 'RETIRO' &&
      (!normalizedOperador || normalizedOperador.startsWith('SUCURSAL') || normalizedOperador === 'RETIRO');
    const hasManualOperador = Boolean(normalizedOperador) && !isAutoRetiroOperador;
    const wasManuallyProcessedInWms =
      hasManualOperador ||
      Boolean((existingOrder as any).tracking_number) ||
      Boolean((existingOrder as any).fecha_procesamiento) ||
      Boolean((existingOrder as any).stock_descontado) ||
      wasCancelledByUserInWms;

    let wasReactivated = false;
    if (!isCancelled && isActive && isPaid && wasCancelledInWms && !wasManuallyProcessedInWms && !estadosWmsProtegidos.includes(currentWmsState)) {
      orderDataToUpdate.status = 'para procesar';
      orderDataToUpdate.estado_wms = 'En procesamiento';
      existingOrder.status = 'para procesar';
      existingOrder.estado_wms = 'En procesamiento';
      wasReactivated = true;
      console.log(`🔄 [Jumpseller Webhook] Pedido ${finalOrderNumber} reactivado automáticamente en WMS tras cambiar de '${existingRaw.status || 'N/A'}' a '${statusName}' en Jumpseller.`);
    }

    orderDataToUpdate.raw_jumpseller_data = {
      ...order,
      ...(wasCancelledByUserInWms ? { wms_manually_cancelled: true } : {}),
      ...(wasCancelledByUserInWms && existingRaw.wms_cancelled_at ? { wms_cancelled_at: existingRaw.wms_cancelled_at } : {}),
      ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
      ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
      ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
    };

    // Si ya existe, actualizamos cabecera
    await supabase.from('orders').update(orderDataToUpdate).eq('id', existingOrder.id);
    if (wasReactivated) {
      try {
        await supabase.rpc('recalculate_committed_stock');
      } catch (_e) {}
    }
    localOrderId = existingOrder.id;

    // Disparo reactivo a Envíame si Jumpseller marca despacho y el pedido WMS aún no tiene tracking
    const prevJsShip = String(existingRaw.shipment_status_enum || existingRaw.shipment_status || '').toLowerCase().trim();
    const wasJsDelivered = ['shipped', 'delivered', 'entregado', 'despachado'].includes(prevJsShip);
    const jsTrack = String((existingOrder as any).tracking_number || '').trim();
    const jsNoValidTrack = !jsTrack || /^(no informado|noinformado|null|undefined|n\/a|-|46\d{6,})$/i.test(jsTrack);
    const jsNotRetiro = String((existingOrder as any).categoria_entrega || '').toUpperCase().trim() !== 'RETIRO';
    const jsWmsLow = String(existingOrder.estado_wms || '').toLowerCase().trim();
    if (isDelivered && !wasJsDelivered && jsNoValidTrack && jsNotRetiro && (jsWmsLow === '' || jsWmsLow === 'en procesamiento' || jsWmsLow === 'en preparación')) {
      scheduleReactiveEnviameSync(comercio, (existingOrder as any).external_order_number || finalOrderNumber, existingOrder.id);
    }

    // Alertas críticas si el pedido ya está siendo preparado o protección si ya está cerrado
    const rawStatus = (existingOrder.status || '').toLowerCase();
    const rawWmsStatus = (existingOrder.estado_wms || '').toLowerCase();
    const isClosedOrDispatched = ['listo para retiro', 'despachado', 'entregado', 'retirado', 'cancelado', 'archivado'].includes(rawStatus) ||
                                 ['listo para retiro', 'despachado', 'entregado', 'retirado', 'cancelado', 'archivado'].includes(rawWmsStatus);
    const wmsStatus = existingOrder.estado_wms || existingOrder.status || 'En procesamiento';
    const estadosCriticos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'cancelado', 'archivado'];

    if (isWmsItemsEdited) {
      console.log(`Pedido ${orderNumber} fue editado manualmente en WMS. Omitiendo sobrescritura de order_items.`);
    } else if (isClosedOrDispatched) {
      console.log(`Pedido ${orderNumber} ya está en estado final (${existingOrder.estado_wms || existingOrder.status}). Omitiendo diffing.`);
    } else if (estadosCriticos.includes(wmsStatus.toLowerCase())) {
      await supabase.from("order_alerts").insert([{
        merchant_id: merchantId,
        order_id: existingOrder.id,
        alert_type: 'MODIFICADO_EN_PREPARACION',
        message: `El pedido ${orderNumber} ha sido modificado en Jumpseller mientras estaba en WMS con estado: ${wmsStatus}.`
      }]);
      console.log(`Alerta emitida para pedido modificado en WMS: ${orderNumber}`);
    } else {
      // Si no es crítico, actualizamos ítems de forma inteligente (Smart Diffing)
      shouldInsertItems = true;
    }
  } else if (isActive) {
    // Si no existe y está activo, lo creamos
    const { data: newOrder, error: insErr } = await supabase
      .from('orders')
      .insert([{ ...orderData, status: 'para procesar' }])
      .select('id')
      .single();

    if (insErr || !newOrder) {
      console.error(`❌ Error al crear orden ${orderNumber}:`, insErr?.message);
      return;
    }
    localOrderId = newOrder.id;
    shouldInsertItems = true;
    console.log(`Pedido ${orderNumber} ingresado en WMS con éxito.`);
    await scheduleOrderAddressValidation(supabase, newOrder.id, orderData, { supabaseUrl, supabaseServiceKey });
  }

  // Insertar/Actualizar ítems con Smart Diffing, pre-expansión de packs y protección contra concurrencia
  if (localOrderId && shouldInsertItems) {
    let warehouseId: string | null = null;
    if (comercio) {
      const { data: cacWh } = await supabase
        .from('comercios_adicional_config')
        .select('default_warehouse_id')
        .eq('comercio', comercio)
        .maybeSingle();
      if (cacWh?.default_warehouse_id) {
        warehouseId = cacWh.default_warehouse_id;
      }
    }

    if (!warehouseId) {
      const { data: whRel } = await supabase
        .from('merchants_warehouses')
        .select('warehouse_id')
        .eq('merchant_id', merchantId)
        .limit(1)
        .maybeSingle();
      warehouseId = whRel?.warehouse_id || null;
    }

    if (!warehouseId) {
      const { data: defaultWh } = await supabase.from('warehouses').select('id').limit(1).maybeSingle();
      if (defaultWh) warehouseId = defaultWh.id;
    }

    const expectedQuantities = new Map<string, number>();

    for (const [sku, qty] of Object.entries(itemQuantities)) {
      let { data: product } = await supabase
        .from('products')
        .select('id, is_pack')
        .eq('comercio', comercio)
        .eq('sku', sku)
        .maybeSingle();

      const itemDetail = order.products?.find((op: any) => {
        const prodIdRef = op.product_id || op.id;
        let opSku = op.sku || (prodIdRef ? `JS-${prodIdRef}${op.variant_id ? '-' + op.variant_id : ''}` : 'Sin-SKU');
        let cleanItemSku = opSku.trim().replace(/\s+/g, '');
        let mappedItemSku = skuMap[cleanItemSku] || skuMap[cleanItemSku.toUpperCase()] || cleanItemSku;
        return mappedItemSku === sku;
      });
      const itemImageUrl = (typeof itemDetail?.image === 'string' ? itemDetail.image : itemDetail?.image?.url) || null;

      if (product && !(product as any).image_url && itemImageUrl) {
        await supabase.from('products').update({ image_url: itemImageUrl }).eq('id', product.id);
        (product as any).image_url = itemImageUrl;
      }

      if (!product) {
        // Auto-crear producto si falta en catálogo
        const productName = itemDetail?.name || 'Producto Jumpseller ' + sku;
        const productPrice = Number(itemDetail?.price || 0);
        const rawJsProdId = itemDetail ? (itemDetail.product_id || itemDetail.id) : null;

        const { data: newProd } = await supabase
          .from('products')
          .insert([{
            merchant_id: merchantId,
            comercio: comercio,
            sku: sku,
            name: productName,
            price: productPrice,
            image_url: itemImageUrl,
            description: 'Creado automáticamente desde webhook de Jumpseller',
            jumpseller_product_id: rawJsProdId ? String(rawJsProdId) : null,
            jumpseller_variant_id: itemDetail && itemDetail.variant_id ? String(itemDetail.variant_id) : null,
            raw_jumpseller_data: itemDetail || null
          }])
          .select('id, is_pack, image_url')
          .single();

        product = newProd;
      }

      if (product) {
        if (product.is_pack) {
          const { data: packMembers } = await supabase
            .from('product_pack_items')
            .select('member_product_id, quantity')
            .eq('pack_product_id', product.id);

          if (packMembers && packMembers.length > 0) {
            for (const pm of packMembers) {
              const currentQty = expectedQuantities.get(pm.member_product_id) || 0;
              expectedQuantities.set(pm.member_product_id, currentQty + (Number(pm.quantity || 1) * Number(qty)));
            }
          } else {
            const currentQty = expectedQuantities.get(product.id) || 0;
            expectedQuantities.set(product.id, currentQty + Number(qty));
          }
        } else {
          const currentQty = expectedQuantities.get(product.id) || 0;
          expectedQuantities.set(product.id, currentQty + Number(qty));
        }
      }
    }

    const { data: existingItems } = await supabase
      .from('order_items')
      .select('id, product_id, quantity, warehouse_id, is_gift, campaign_id, tag')
      .eq('order_id', localOrderId);

    const existingByProduct = new Map<string, any[]>();
    for (const item of (existingItems || [])) {
      if (item.is_gift || item.campaign_id || item.tag) continue;
      if (!existingByProduct.has(item.product_id)) {
        existingByProduct.set(item.product_id, []);
      }
      existingByProduct.get(item.product_id)!.push(item);
    }

    if (warehouseId) {
      for (const [prodId, expQty] of expectedQuantities.entries()) {
        const rows = existingByProduct.get(prodId) || [];

        if (rows.length > 0) {
          const primaryRow = rows[0];
          const targetWh = primaryRow.warehouse_id || warehouseId;
          if (primaryRow.quantity !== expQty || (!primaryRow.warehouse_id && warehouseId)) {
            await supabase.from('order_items').update({
              quantity: expQty,
              warehouse_id: targetWh
            }).eq('id', primaryRow.id);
          }
          if (rows.length > 1) {
            for (let k = 1; k < rows.length; k++) {
              await supabase.from('order_items').delete().eq('id', rows[k].id);
            }
          }
        } else {
          await supabase.from('order_items').insert([{
            order_id: localOrderId,
            product_id: prodId,
            warehouse_id: warehouseId,
            quantity: expQty
          }]);
          // Forzar la cantidad esperada exacta en caso de que un webhook simultáneo haya activado
          // la suma del trigger expand_pack_order_items() en el mismo milisegundo
          const { data: postInsertRows } = await supabase
            .from('order_items')
            .select('id, quantity, is_gift, campaign_id, tag')
            .eq('order_id', localOrderId)
            .eq('product_id', prodId);
          const regularRows = (postInsertRows || []).filter((r: any) => !r.is_gift && !r.campaign_id && !r.tag);
          if (regularRows.length > 0) {
            if (regularRows[0].quantity !== expQty) {
              await supabase.from('order_items').update({ quantity: expQty }).eq('id', regularRows[0].id);
            }
            for (let k = 1; k < regularRows.length; k++) {
              await supabase.from('order_items').delete().eq('id', regularRows[k].id);
            }
          }
        }
      }

      // Eliminar únicamente los ítems normales que ya no están en la orden
      for (const [prodId, rows] of existingByProduct.entries()) {
        if (!expectedQuantities.has(prodId)) {
          for (const r of rows) {
            await supabase.from('order_items').delete().eq('id', r.id);
          }
        }
      }
    }
    console.log(`Ítems sincronizados con éxito para la orden ${orderNumber}.`);
  }
}

async function handleOrderCancel(merchantId: string, comercio: string, order: any) {
  const orderNumber = `#JS-${order.id}`;
  const rawIdStr = String(order.id);

  let prefix = "";
  try {
    const { data: configData } = await supabase
      .from("v_comercios_config")
      .select("sigla")
      .eq("nombre", comercio)
      .maybeSingle();

    if (configData && configData.sigla) {
      prefix = configData.sigla.trim().toUpperCase();
    }
  } catch (_err) {}

  const candidateNumbers = [...new Set([
    orderNumber,
    rawIdStr,
    `#${rawIdStr}`,
    ...(prefix ? [`${prefix}${orderNumber}`, `${prefix}${rawIdStr}`, `${prefix}#${rawIdStr}`] : [])
  ])];

  const { data: existingOrder } = await supabase
    .from('orders')
    .select('id, status, estado_wms, raw_jumpseller_data')
    .eq('comercio', comercio)
    .in('external_order_number', candidateNumbers)
    .in('external_platform', ['Jumpseller', 'Manual'])
    .limit(1)
    .maybeSingle();

  if (!existingOrder) {
    console.log(`Pedido cancelado ${orderNumber} no existía en WMS. Nada que hacer.`);
    return;
  }

  if (existingOrder.estado_wms === 'Entregado') {
    console.log(`Pedido ${orderNumber} ya está en estado inmutable 'Entregado'. Omitiendo cancelación desde Jumpseller.`);
    return;
  }

  // Si está en estado crítico en WMS, emitir alerta en lugar de cancelar a ciegas
  const wmsStatus = existingOrder.estado_wms || 'En procesamiento';
  const estadosCriticosAlerta = ['En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Incidencia'];
  const estadosWmsProtegidos = ['En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Incidencia', 'Entregado', 'Retirado', 'Archivado'];

  if (estadosCriticosAlerta.includes(wmsStatus)) {
    await supabase.from("order_alerts").insert([{
      merchant_id: merchantId,
      order_id: existingOrder.id,
      alert_type: 'CANCELADO_EN_PREPARACION',
      message: `¡CRÍTICO! El pedido ${orderNumber} ha sido CANCELADO en Jumpseller, pero se encuentra en WMS en estado: ${wmsStatus}. Detener preparación de inmediato.`
    }]);
    console.log(`Alerta de cancelación emitida para pedido en WMS: ${orderNumber}`);
  }

  const existingRaw = (existingOrder as any).raw_jumpseller_data || {};
  const wasAlreadyCancelled = (existingOrder.status || '').toLowerCase() === 'cancelado';

  // De todos modos, actualizamos el estado del pedido a cancelado en la BD preservando flags WMS
  const updatePayload: Record<string, any> = {
    status: 'cancelado',
    raw_jumpseller_data: {
      ...order,
      ...(existingRaw.wms_manually_cancelled ? { wms_manually_cancelled: true } : {}),
      ...(existingRaw.wms_cancelled_at ? { wms_cancelled_at: existingRaw.wms_cancelled_at } : {}),
      ...(existingRaw.wms_items_edited ? { wms_items_edited: true } : {}),
      ...(existingRaw.wms_shipping_edited ? { wms_shipping_edited: true } : {}),
      ...(existingRaw.wms_custom_edited ? { wms_custom_edited: true } : {})
    }
  };
  if (!estadosWmsProtegidos.includes(wmsStatus)) {
    updatePayload.estado_wms = 'Cancelado';
  }

  await supabase
    .from('orders')
    .update(updatePayload)
    .eq('id', existingOrder.id);

  if (!wasAlreadyCancelled) {
    try {
      await supabase.rpc('recalculate_committed_stock');
    } catch (_e) {}
  }

  console.log(`Pedido ${orderNumber} marcado como cancelado.`);
}

// ==========================================
// FUNCIONES DE MANEJO DE PRODUCTOS
// ==========================================

async function handleProductSave(merchantId: string, comercio: string, product: any) {
  console.log(`Sincronizando producto Jumpseller ID: ${product.id} ("${product.name}") vía Webhook`);

  // Cargar equivalencias de SKU
  const skuMap: Record<string, string> = {};
  try {
    const { data: equivalences } = await supabase
      .from('sku_equivalences')
      .select('platform_sku, master_sku, platform')
      .eq('comercio', comercio);
    
    if (equivalences) {
      equivalences.filter((e: any) => e.platform === 'Todas').forEach((e: any) => {
        if (e.platform_sku && e.master_sku) {
          const clean = e.platform_sku.trim().replace(/\s+/g, '');
          const mTrim = e.master_sku.trim();
          skuMap[clean] = mTrim;
          skuMap[clean.toUpperCase()] = mTrim;
        }
      });
      equivalences.filter((e: any) => e.platform === 'Jumpseller').forEach((e: any) => {
        if (e.platform_sku && e.master_sku) {
          const clean = e.platform_sku.trim().replace(/\s+/g, '');
          const mTrim = e.master_sku.trim();
          skuMap[clean] = mTrim;
          skuMap[clean.toUpperCase()] = mTrim;
        }
      });
    }
  } catch (err) {
    console.error('⚠️ Error al cargar equivalencias de SKU:', err.message);
  }

  const formatJumpsellerVariantName = (productName: string, variant: any) => {
    const baseName = (productName || '').trim();
    if (Array.isArray(variant?.options) && variant.options.length > 0) {
      const sortedOpts = [...variant.options].sort(
        (a: any, b: any) => (a.product_option_position ?? 999) - (b.product_option_position ?? 999)
      );
      const parts = sortedOpts
        .map((opt: any) => {
          const optName = (opt?.name || '').trim();
          const optVal = (opt?.value || opt?.custom || '').trim();
          if (optName && optVal) return `${optName}: ${optVal}`;
          return optVal || optName;
        })
        .filter(Boolean);
      if (parts.length > 0) {
        return `${baseName} (${parts.join(', ')})`;
      }
    }
    return `${baseName} - Variante ${variant.id}`;
  };

  const seenSkus = new Set<string>();
  const getUniqueSku = (rawSku: string) => {
    let cleanSku = String(rawSku || '').trim().replace(/\s+/g, '');
    const upperSku = cleanSku.toUpperCase();
    if (seenSkus.has(upperSku)) {
      let suffixIndex = 1;
      let newSku = `${cleanSku}-DUP-${suffixIndex}`;
      while (seenSkus.has(newSku.toUpperCase())) {
        suffixIndex++;
        newSku = `${cleanSku}-DUP-${suffixIndex}`;
      }
      cleanSku = newSku;
    }
    seenSkus.add(cleanSku.toUpperCase());
    return cleanSku;
  };

  const mainImageUrl = product.images?.[0]?.url || (typeof product.image === 'string' ? product.image : product.image?.url) || null;

  // Si no tiene variantes
  if (!product.variants || product.variants.length === 0) {
    let variantSku = product.sku || `JS-${product.id}`;
    let cleanSku = getUniqueSku(variantSku);
    let mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;

    const productData: Record<string, any> = {
      merchant_id: merchantId,
      comercio: comercio,
      sku: mappedSku,
      name: (product.name || '').trim(),
      description: product.description || "",
      price: product.price || 0,
      jumpseller_product_id: product.id.toString(),
      jumpseller_variant_id: null,
      raw_jumpseller_data: product
    };
    if (mainImageUrl) productData.image_url = mainImageUrl;

    const { error } = await supabase
      .from("products")
      .upsert(productData, { onConflict: "comercio,sku" });

    if (error) console.error(`Error al guardar producto SKU ${mappedSku}:`, error);
    else console.log(`Producto SKU ${mappedSku} (Simple) sincronizado.`);
  } else {
    // Si tiene variantes, guardamos cada una de ellas
    for (const vItem of product.variants) {
      const v = vItem ? (vItem.variant || vItem) : null;
      if (!v) continue;
      let variantSku = v.sku || `JS-${product.id}-${v.id}`;
      let cleanSku = getUniqueSku(variantSku);
      let mappedSku = skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku;
      const varImg = (typeof v.image === 'string' ? v.image : v.image?.url) || mainImageUrl;

      const productData: Record<string, any> = {
        merchant_id: merchantId,
        comercio: comercio,
        sku: mappedSku,
        name: formatJumpsellerVariantName(product.name, v),
        description: product.description || "",
        price: v.price || product.price || 0,
        jumpseller_product_id: product.id.toString(),
        jumpseller_variant_id: v.id.toString(),
        raw_jumpseller_data: v
      };
      if (varImg) productData.image_url = varImg;

      const { error } = await supabase
        .from("products")
        .upsert(productData, { onConflict: "comercio,sku" });

      if (error) console.error(`Error al guardar variante SKU ${mappedSku}:`, error);
      else console.log(`Variante SKU ${mappedSku} sincronizada.`);
    }
  }
}

async function handleProductDelete(merchantId: string, product: any) {
  const jumpsellerProductId = product.id?.toString();
  if (!jumpsellerProductId) return;

  const { error } = await supabase
    .from("products")
    .delete()
    .eq("merchant_id", merchantId)
    .eq("jumpseller_product_id", jumpsellerProductId);

  if (error) {
    console.error(`Error al borrar producto Jumpseller ID ${jumpsellerProductId}:`, error);
  } else {
    console.log(`Producto Jumpseller ID ${jumpsellerProductId} borrado del catálogo WMS.`);
  }
}
