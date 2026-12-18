import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { scheduleOrderAddressValidation } from "../_shared/address_validator.ts";

// Configuración cliente Supabase (usando variables de entorno inyectadas por Supabase)
const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const globalShopifyClientSecret = Deno.env.get("SHOPIFY_CLIENT_SECRET") ?? "";

// Configuración de notificaciones WhatsApp
const WHATSAPP_API_URL = Deno.env.get("WHATSAPP_API_URL") || "https://stocka-whatsapp-bot.onrender.com";
const WHATSAPP_API_KEY = Deno.env.get("WHATSAPP_API_KEY") || "stocka_wa_internal_secret_2026";
const GESTION_STOCKA_GROUP_JID = "120363413357945543@g.us"; // NOTIFICACIONES STOX

async function notifyWhatsAppGestion(message: string) {
  try {
    const res = await fetch(`${WHATSAPP_API_URL}/send-message`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": WHATSAPP_API_KEY,
      },
      body: JSON.stringify({
        to: GESTION_STOCKA_GROUP_JID,
        message: message,
        withPrefix: false
      }),
    });
    const resData = await res.json();
    console.log(`[WhatsApp Bot] Notificación enviada a NOTIFICACIONES STOX:`, resData);
    return resData;
  } catch (err: any) {
    console.error(`[WhatsApp Bot] Error enviando mensaje a WhatsApp:`, err.message);
  }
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
      console.log(`[Shopify -> Envíame Sync] ${comercio} ${externalOrderNumber} -> HTTP ${res.status} ${txt.slice(0, 180)}`);
    })
    .catch((err) => {
      console.warn(`[Shopify -> Envíame Sync] Error invocando enviame-webhook para ${externalOrderNumber}:`, err?.message || err);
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
    // 1. Obtener cabeceras de Shopify obligatorias
    const hmacHeader = req.headers.get("x-shopify-hmac-sha256") || "";
    const topic = req.headers.get("x-shopify-topic") || "";
    const shopDomain = req.headers.get("x-shopify-shop-domain") || "";
    const webhookId = req.headers.get("x-shopify-webhook-id") || "";

    if (!hmacHeader || !topic) {
      return new Response("Missing Shopify headers", { status: 400 });
    }

    // 2. Obtener merchant_id y comercio desde la URL (query parameters opcionales)
    const url = new URL(req.url);
    const merchantId = url.searchParams.get("merchant_id") || "";
    const comercioParam = (url.searchParams.get("comercio") || "").trim();

    // 3. Obtener la integración buscando estrictamente por dominio de la tienda (shop_url)
    let integration: any = null;
    const cleanShopDomain = shopDomain.trim().toLowerCase();

    if (cleanShopDomain) {
      let lastDbErr: any = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const { data, error } = await supabase
          .from("merchant_integrations")
          .select("*")
          .ilike("shop_url", cleanShopDomain)
          .eq("platform", "Shopify")
          .eq("is_active", true)
          .order("created_at", { ascending: false })
          .limit(1);

        if (!error) {
          if (data && data.length > 0) {
            integration = data[0];
          }
          lastDbErr = null;
          break;
        }
        lastDbErr = error;
        console.warn(`[Shopify Webhook] Intento ${attempt}/3 falló buscando shop_url=${cleanShopDomain}:`, error.message);
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
        }
      }

      if (lastDbErr && !integration) {
        console.error(`[Shopify Webhook] Error de BD al resolver tienda ${cleanShopDomain}, retornando 500 para reintento de Shopify.`);
        return new Response("Database error resolving integration", { status: 500 });
      }
    } else if (comercioParam) {
      const { data } = await supabase
        .from("merchant_integrations")
        .select("*")
        .ilike("comercio", comercioParam)
        .eq("platform", "Shopify")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(1);
      if (data && data.length > 0) {
        integration = data[0];
      }
    } else if (merchantId) {
      // Solo usar fallback por merchant_id cuando NO viene x-shopify-shop-domain y el merchant tiene una única tienda activa
      const { data } = await supabase
        .from("merchant_integrations")
        .select("*")
        .eq("merchant_id", merchantId)
        .eq("platform", "Shopify")
        .eq("is_active", true)
        .order("created_at", { ascending: false })
        .limit(2);
      if (data && data.length === 1) {
        integration = data[0];
      } else if (data && data.length > 1) {
        console.error(`[Shopify Webhook] Ambigüedad: merchant_id ${merchantId} tiene múltiples tiendas Shopify activas y no se recibió x-shopify-shop-domain.`);
      }
    }

    // Usar el secreto del cliente o el secreto global de la app como fallback
    const webhookSecret = integration?.webhook_secret || globalShopifyClientSecret;

    if (!webhookSecret) {
      console.error("Missing webhook secret for signature verification");
      return new Response("Webhook secret not configured", { status: 200 }); 
    }

    // 4. Verificación de Seguridad HMAC (Shopify)
    const rawBody = await req.text();
    
    // Verificación HMAC nativa con Web Crypto API para evitar empaquetar librerías externas
    const keyBuf = new TextEncoder().encode(webhookSecret);
    const key = await crypto.subtle.importKey(
      "raw",
      keyBuf,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const dataBuf = new TextEncoder().encode(rawBody);
    const signature = await crypto.subtle.sign("HMAC", key, dataBuf);
    const signatureBase64 = btoa(String.fromCharCode(...new Uint8Array(signature)));

    if (signatureBase64 !== hmacHeader) {
      console.error("Firma HMAC inválida");
      return new Response("Unauthorized", { status: 401 });
    }

    // 5. Manejar webhooks de cumplimiento obligatorio GDPR
    if (topic.includes("redact") || topic.includes("data_request")) {
      console.log(`Recibido Webhook de cumplimiento GDPR: ${topic} para ${shopDomain}`);
      return new Response("GDPR Webhook received and processed successfully", { status: 200 });
    }

    // Verificar que la integración exista para temas que no sean de cumplimiento
    if (!integration) {
      console.error("Integración no encontrada para procesamiento de pedidos/productos:", shopDomain || merchantId);
      return new Response("Integration not configured", { status: 200 });
    }

    const effectiveMerchantId = integration.merchant_id || merchantId;
    let effectiveComercio = (integration.comercio || "").trim();

    if (!effectiveComercio && effectiveMerchantId) {
      try {
        const { data: prof } = await supabase
          .from("profiles")
          .select("comercio, company_name")
          .eq("id", effectiveMerchantId)
          .maybeSingle();
        if (prof) {
          const raw = prof.company_name || prof.comercio || "";
          effectiveComercio = raw.split(",")[0].trim();
        }
      } catch (profErr) {
        console.warn("Aviso consultando profile en webhook:", profErr);
      }
    }

    // 6. Parsear el body JSON
    const payload = JSON.parse(rawBody);
    const identifier = payload.name || payload.title || payload.id || "N/A";
    console.log(`Recibido Webhook: ${topic} para la tienda ${shopDomain} (${effectiveComercio} - Ref: ${identifier})`);

    // 7. Lógica según el Topic
    if (topic === "orders/create") {
      await handleOrderCreate(effectiveMerchantId, effectiveComercio, payload);
    } 
    else if (topic === "orders/updated" || topic === "orders/cancelled" || topic === "orders/fulfilled") {
      await handleOrderUpdate(effectiveMerchantId, effectiveComercio, payload, topic, webhookId);
    }
    else if (topic === "products/create" || topic === "products/update") {
      await handleProductSave(effectiveMerchantId, effectiveComercio, payload);
    }
    else if (topic === "products/delete") {
      await handleProductDelete(effectiveMerchantId, effectiveComercio, payload);
    }

    return new Response("Webhook processed", { status: 200 });

  } catch (error) {
    console.error("Error procesando webhook:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
});


// ==========================================
// FUNCIONES DE MANEJO DE ORDENES
// ==========================================

async function resolveShopifyOrderNumber(comercio: string, shopifyOrderName: string): Promise<string> {
  let orderNumber = (shopifyOrderName || "").toString().trim();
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
        const platConfig = (adicionalConfig.plat_siglas_config || {})["Shopify"];
        if (platConfig) {
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || "").trim().toUpperCase();
        }
      }
    } catch (err) {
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

function deriveShopifyOrderStatusFromPayload(order: any, previousStatus?: string | null): { status: string; fulfillmentId: string | null } {
  const activeFulfillments = Array.isArray(order.fulfillments)
    ? order.fulfillments.filter((f: any) => f && f.status !== "cancelled")
    : [];
  const latestFulfillmentId = activeFulfillments.length > 0 ? String(activeFulfillments[0].id) : null;

  if (order.cancelled_at) {
    return { status: "cancelled", fulfillmentId: latestFulfillmentId };
  }
  const fs = String(order.fulfillment_status || "").toLowerCase().trim();
  if (fs === "fulfilled" || activeFulfillments.length > 0) {
    return { status: "fulfilled", fulfillmentId: latestFulfillmentId };
  }
  if (fs === "partial") {
    return { status: "partial", fulfillmentId: latestFulfillmentId };
  }
  const tags = String(order.tags || "");
  if (tags.includes("Stocka: En Espera") || previousStatus === "on_hold") {
    return { status: "on_hold", fulfillmentId: null };
  }
  if (tags.includes("Stocka: Listo para Retiro") || previousStatus === "ready_for_pickup") {
    return { status: "ready_for_pickup", fulfillmentId: null };
  }
  if (tags.includes("Stocka: En Preparación") || previousStatus === "in_progress") {
    return { status: "in_progress", fulfillmentId: null };
  }
  return { status: "unfulfilled", fulfillmentId: null };
}

async function handleOrderCreate(merchantId, comercio, order) {
  const finalOrderNumber = await resolveShopifyOrderNumber(comercio, order.name);
  console.log(`[Shopify Webhook] Resolviendo número de pedido para ${order.name}: ${finalOrderNumber}`);

  const isFulfilledInShopify = order.fulfillment_status === "fulfilled" || (order.fulfillments && order.fulfillments.length > 0);
  const isCancelledInShopify = !!order.cancelled_at;
  const derivedShopify = deriveShopifyOrderStatusFromPayload(order, null);

  // Preparamos los datos del pedido principal
  const orderData: Record<string, any> = {
    merchant_id: merchantId,
    comercio: comercio,
    external_order_number: finalOrderNumber,
    external_platform: "Shopify",
    payment_status: order.financial_status,
    total_value: order.current_total_price,
    customer_email: order.contact_email || order.email || order.customer?.email || null,
    customer_phone: order.shipping_address?.phone || order.billing_address?.phone || order.customer?.phone || null,
    customer_name: (order.shipping_address ? `${order.shipping_address.first_name || ""} ${order.shipping_address.last_name || ""}`.trim() : null) || 
                   (order.billing_address ? `${order.billing_address.first_name || ""} ${order.billing_address.last_name || ""}`.trim() : null) ||
                   (order.customer ? `${order.customer.first_name || ""} ${order.customer.last_name || ""}`.trim() : null) || "No registrado",
    shipping_address: order.shipping_address?.address1,
    shipping_city: order.shipping_address?.city,
    shipping_complement: order.shipping_address?.address2,
    shipping_method: order.shipping_lines && order.shipping_lines.length > 0 ? order.shipping_lines[0].title : null,
    raw_shopify_data: order,
    shopify_order_status: derivedShopify.status,
    shopify_fulfillment_id: derivedShopify.fulfillmentId,
    shopify_status_updated_at: new Date().toISOString(),
    created_at: new Date(order.created_at).toISOString(),
    status: isCancelledInShopify ? "cancelado" : "para procesar",
    estado_wms: isCancelledInShopify ? "Cancelado" : "En procesamiento",
    stock_descontado: false
  };

  // Detección y categorización de pedidos POS (Punto de Venta / Shop Point)
  const rawTags = String(order.tags || "").toLowerCase();
  const rawShipMethod = String(order.shipping_lines && order.shipping_lines.length > 0 ? order.shipping_lines[0].title : "").toLowerCase();
  const isRetiroShipMethod = rawShipMethod.includes("retiro") || rawShipMethod.includes("pickup") || rawShipMethod.includes("recogida");
  const rawSourceName = String(order.source_name || "").toLowerCase();
  const rawName = String(order.name || "").toUpperCase();

  const isPos = rawSourceName === "pos" ||
                Boolean(order.device_id) ||
                Boolean(order.location_id && rawSourceName === "pos") ||
                rawTags.includes("pos-sale") ||
                rawTags.includes("punto de venta") ||
                rawTags.includes("shop-point") ||
                (!isRetiroShipMethod && rawShipMethod.includes("punto de venta")) ||
                rawShipMethod.includes("compra en bodega") ||
                rawShipMethod.includes("venta presencial") ||
                rawName.startsWith("POS-") ||
                rawName.startsWith("VTA-");

  if (isPos) {
    orderData.categoria_entrega = "SHOP POINT (POS)";
    orderData.origen = "Punto de Venta";
    orderData.external_platform = "Punto de Venta";
    orderData.agenda = "COMPRA EN BODEGA";
    orderData.operador = "SUCURSAL ÑUÑOA";
    orderData.courier = "STOCKA";
    orderData.sucursal_pickeo = "Sucursal Ñuñoa";
    if (isFulfilledInShopify && !isCancelledInShopify) {
      orderData.status = "despachado";
      orderData.estado_wms = "Despachado";
    }
  }

  // Verificamos que no exista (por ID interno de Shopify o por número con/sin prefijo)
  const shopifyOrderIdStr = (order.id || "").toString();
  const { data: existing } = await supabase
    .from("orders")
    .select("id")
    .eq("comercio", comercio)
    .in("external_platform", ["Shopify", "Punto de Venta"])
    .or(`raw_shopify_data->>id.eq.${shopifyOrderIdStr},external_order_number.eq.${order.name},external_order_number.eq.${finalOrderNumber}`)
    .limit(1)
    .maybeSingle();

  if (existing) {
    console.log(`El pedido ${finalOrderNumber} ya existe en WMS, omitiendo inserción.`);
    return;
  }

  // Insertar la cabecera del pedido
  const { data: newOrder, error: orderErr } = await supabase
    .from("orders")
    .insert([orderData])
    .select("id")
    .single();

  if (orderErr || !newOrder) {
    const errMsg = orderErr?.message || "No se retornaron datos al insertar";
    const isCollision = orderErr?.code === "23505" || /unique_orders_comercio_clean_number|duplicate key/i.test(errMsg);

    if (isCollision) {
      // Verificar si la colisión es en realidad una race condition entre webhooks simultáneos
      // (p. ej. orders/create + orders/updated o sync_shopify) insertando el MISMO pedido Shopify.
      if (shopifyOrderIdStr) {
        const { data: sameShopifyOrder } = await supabase
          .from("orders")
          .select("id, external_order_number, external_platform")
          .eq("comercio", comercio)
          .filter("raw_shopify_data->>id", "eq", shopifyOrderIdStr)
          .limit(1)
          .maybeSingle();

        if (sameShopifyOrder) {
          console.log(
            `[Shopify Webhook] Inserción concurrente idempotente para ${finalOrderNumber} (Shopify ID ${shopifyOrderIdStr}); ya existe en WMS como ${sameShopifyOrder.external_order_number} (${sameShopifyOrder.id}). Omitiendo alerta de colisión.`
          );
          return;
        }
      }

      // Buscar el pedido existente que bloquea los mismos dígitos (y doble chequeo defensivo del Shopify ID)
      const cleanDigits = String(finalOrderNumber || order.name || "").replace(/\D/g, "");
      let collidingOrder: any = null;
      if (cleanDigits) {
        const { data: candidates } = await supabase
          .from("orders")
          .select("id, external_order_number, external_platform, estado_wms, status, raw_shopify_data")
          .eq("comercio", comercio)
          .ilike("external_order_number", `%${cleanDigits}%`)
          .limit(20);

        if (Array.isArray(candidates) && candidates.length > 0) {
          const sameByCandidate = shopifyOrderIdStr
            ? candidates.find((c: any) => String(c.raw_shopify_data?.id || "") === shopifyOrderIdStr)
            : null;
          if (sameByCandidate) {
            console.log(
              `[Shopify Webhook] Inserción concurrente idempotente (fallback dígitos) para ${finalOrderNumber} (Shopify ID ${shopifyOrderIdStr}); ya existe como ${sameByCandidate.external_order_number}. Omitiendo alerta.`
            );
            return;
          }
          collidingOrder =
            candidates.find((c: any) => String(c.external_order_number || "").replace(/\D/g, "") === cleanDigits) ||
            candidates[0];
        }
      }

      console.error(`[Shopify Webhook] Colisión real creando pedido ${finalOrderNumber} (${comercio}):`, orderErr);
      const conflictInfo = collidingOrder
        ? `\n🔎 *Pedido en conflicto:* ${collidingOrder.external_order_number} (${collidingOrder.external_platform || "WMS"} · ${collidingOrder.estado_wms || collidingOrder.status || "sin estado"})`
        : "";

      try {
        await supabase
          .from("merchant_integrations")
          .update({
            last_sync_error: `Colisión de folio al insertar ${finalOrderNumber} con ${collidingOrder?.external_order_number || "pedido previo"} (${errMsg})`
          })
          .eq("comercio", comercio)
          .eq("platform", "Shopify");
      } catch (_e) {}

      await notifyWhatsAppGestion(
        `⚠️ *ALERTA COLISIÓN DE FOLIO (SHOPIFY → WMS)*\n\n` +
        `🏪 *Comercio:* ${comercio}\n` +
        `📦 *Pedido Shopify:* ${finalOrderNumber} (ID: ${order.id})${conflictInfo}\n` +
        `❌ *Motivo:* No pudo insertarse en WMS porque sus dígitos colisionan con un pedido distinto previo (\`unique_orders_comercio_clean_number\`).\n` +
        `🔧 *Acción:* Revisar el pedido en conflicto (p. ej. \`#MANUAL-\`) y renombrarlo para desbloquear el ingreso.`
      );
      return;
    }

    console.error(`[Shopify Webhook] Error creando pedido ${finalOrderNumber} (${comercio}):`, orderErr);
    return;
  }

  console.log(`Creado pedido cabecera ${finalOrderNumber} con ID: ${newOrder.id}`);
  await scheduleOrderAddressValidation(supabase, newOrder.id, orderData, { supabaseUrl, supabaseServiceKey });

  // Buscar la primera bodega asignada al comerciante (priorizando default_warehouse_id del comercio)
  let warehouseId: string | null = null;
  if (comercio) {
    const { data: adicCfg } = await supabase
      .from("comercios_adicional_config")
      .select("default_warehouse_id")
      .eq("comercio", comercio)
      .maybeSingle();
    if (adicCfg?.default_warehouse_id) {
      warehouseId = adicCfg.default_warehouse_id;
    }
  }
  if (!warehouseId && merchantId) {
    const { data: whRelation } = await supabase
      .from("merchants_warehouses")
      .select("warehouse_id")
      .eq("merchant_id", merchantId)
      .limit(1)
      .maybeSingle();
    warehouseId = whRelation?.warehouse_id || null;
  }

  // Registrar cada item del pedido (excluyendo eliminados)
  // Preparamos mapa de cantidades esperadas por product_id para evitar duplicar filas si el mismo SKU viene varias veces
  const expectedQuantitiesCreate = new Map<string, { product: any, sku: string, quantity: number }>();
  const lineItems = order.line_items || [];

  // Pre-cargar equivalencias de SKU del comercio (normalizadas, con multiplicador y master_product_id, priorizando Shopify sobre Todas)
  const shopifySkuMapCreate: Record<string, string> = {};
  const shopifyMultMapCreate: Record<string, number> = {};
  const shopifyProdIdMapCreate: Record<string, string> = {};
  try {
    let { data: eqRowsCreate, error: eqErrCreate } = await supabase
      .from("sku_equivalences")
      .select("platform_sku, master_sku, platform, quantity_multiplier, master_product_id")
      .eq("comercio", comercio)
      .in("platform", ["Shopify", "Todas"]);
    if (eqErrCreate) {
      ({ data: eqRowsCreate } = await supabase
        .from("sku_equivalences")
        .select("platform_sku, master_sku, platform")
        .eq("comercio", comercio)
        .in("platform", ["Shopify", "Todas"]));
    }

    if (eqRowsCreate) {
      eqRowsCreate.filter((e: any) => e.platform === "Todas").forEach((e: any) => {
        if (e.platform_sku && e.master_sku) {
          const pTrim = e.platform_sku.trim();
          const pClean = pTrim.replace(/\s+/g, "");
          const mTrim = e.master_sku.trim();
          const mult = Math.max(1, Number(e.quantity_multiplier || 1));
          const pid = e.master_product_id || "";
          [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
            shopifySkuMapCreate[k] = mTrim;
            shopifyMultMapCreate[k] = mult;
            if (pid) shopifyProdIdMapCreate[k] = pid;
          });
        }
      });
      eqRowsCreate.filter((e: any) => e.platform === "Shopify").forEach((e: any) => {
        if (e.platform_sku && e.master_sku) {
          const pTrim = e.platform_sku.trim();
          const pClean = pTrim.replace(/\s+/g, "");
          const mTrim = e.master_sku.trim();
          const mult = Math.max(1, Number(e.quantity_multiplier || 1));
          const pid = e.master_product_id || "";
          [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
            shopifySkuMapCreate[k] = mTrim;
            shopifyMultMapCreate[k] = mult;
            if (pid) shopifyProdIdMapCreate[k] = pid;
          });
        }
      });
    }
  } catch (eqErr) {
    console.warn("Aviso cargando equivalencias SKU en handleOrderCreate:", eqErr);
  }

  for (const item of lineItems) {
    const rawEffectiveQty = item.current_quantity !== undefined ? item.current_quantity : item.quantity;
    if (rawEffectiveQty <= 0) {
      console.log(`[Shopify Webhook] Omitiendo ítem SKU ${item.sku} en creación porque fue eliminado en Shopify (cant: 0).`);
      continue;
    }

    let product = null;

    // Buscar si existe equivalencia para el SKU en Shopify o Todas las plataformas (case-insensitive)
    const rawSku = (item.sku || item.variant_id?.toString() || "").trim();
    const cleanSku = rawSku.replace(/\s+/g, '');
    const upperSku = cleanSku.toUpperCase();
    const matchedEqSku = rawSku ? (shopifySkuMapCreate[rawSku] || shopifySkuMapCreate[cleanSku] || shopifySkuMapCreate[upperSku]) : undefined;
    const eqMult = rawSku ? (shopifyMultMapCreate[rawSku] || shopifyMultMapCreate[cleanSku] || shopifyMultMapCreate[upperSku] || 1) : 1;
    const eqMasterProdId = rawSku ? (shopifyProdIdMapCreate[rawSku] || shopifyProdIdMapCreate[cleanSku] || shopifyProdIdMapCreate[upperSku]) : undefined;
    const effectiveQty = rawEffectiveQty * eqMult;
    let mappedSku = matchedEqSku || rawSku;
    let hasEquivalence = Boolean(matchedEqSku);

    // Prioridad 0: buscar directamente por master_product_id si la equivalencia tiene FK fuerte
    if (eqMasterProdId) {
      const { data: prodById } = await supabase.from("products")
        .select("id, sku, barcode_wms, description, image_url")
        .eq("id", eqMasterProdId)
        .eq("comercio", comercio)
        .maybeSingle();
      if (prodById) product = prodById;
    }

    // Buscar el producto en el catálogo por SKU (exacto o sin espacios, priorizando producto maestro con barcode_wms)
    if (!product) {
      const productSkuCandidates = mappedSku !== mappedSku.replace(/\s+/g, '')
        ? [mappedSku, mappedSku.replace(/\s+/g, '')]
        : [mappedSku];
      const { data: foundProducts } = await supabase.from("products")
        .select("id, sku, barcode_wms, description")
        .in("sku", productSkuCandidates)
        .eq("comercio", comercio);
      
      if (foundProducts && foundProducts.length > 0) {
        product =
          foundProducts.find((p: any) => p.barcode_wms && p.sku === mappedSku) ||
          foundProducts.find((p: any) => p.barcode_wms) ||
          foundProducts.find((p: any) => p.sku === mappedSku && !(p.description || "").startsWith("Creado automáticamente")) ||
          foundProducts.find((p: any) => p.sku === mappedSku) ||
          foundProducts[0];
      }
    }

    if (!product && mappedSku) {
      const { data: ilikeProd } = await supabase.from("products")
        .select("id, sku, barcode_wms, description")
        .eq("comercio", comercio)
        .ilike("sku", mappedSku)
        .limit(1)
        .maybeSingle();
      if (ilikeProd) product = ilikeProd;
    }

    // Auto-crear producto si no existe en el catálogo
    if (!product) {
      const targetSku = hasEquivalence ? mappedSku : (item.sku || item.variant_id?.toString() || "NO-SKU");
      const { data: newProd, error: prodErr } = await supabase
        .from("products")
        .insert([{
          merchant_id: merchantId,
          comercio: comercio,
          sku: targetSku,
          name: `${item.title}${item.variant_title && item.variant_title !== "Default Title" ? " - " + item.variant_title : ""}`,
          price: item.price ? parseFloat(item.price) : 0,
          description: "Creado automáticamente desde webhook de Shopify" + (hasEquivalence ? ` (Equivalencia de SKU: ${cleanSku})` : ""),
          status: "active"
        }])
        .select("id")
        .single();

      if (!prodErr && newProd) {
        console.log(`Creado producto faltante SKU ${targetSku} en catálogo.`);
        product = newProd;
      } else {
        console.error(`Error auto-creando producto SKU ${targetSku}:`, prodErr);
      }
    }

    if (product) {
      const grossPrice = eqMult > 1 ? Math.round(Number(item.price || 0) / eqMult) : Math.round(Number(item.price || 0));
      const allocDisc = Array.isArray(item.discount_allocations)
        ? item.discount_allocations.reduce((s: number, a: any) => s + Number(a?.amount || 0), 0)
        : Number(item.total_discount || 0);
      const unitDisc = effectiveQty > 0 ? Math.round(allocDisc / effectiveQty) : 0;
      const effPrice = Math.max(0, grossPrice - unitDisc);

      const current = expectedQuantitiesCreate.get(product.id);
      if (current) {
        current.quantity += effectiveQty;
      } else {
        expectedQuantitiesCreate.set(product.id, {
          product,
          sku: item.sku,
          quantity: effectiveQty,
          unit_price: grossPrice,
          discount_amount: unitDisc,
          effective_unit_price: effPrice,
          image_url: (product as any).image_url || null
        });
      }
    }
  }

  let totalCreatedUnits = 0;
  for (const [prodId, info] of expectedQuantitiesCreate.entries()) {
    totalCreatedUnits += info.quantity;
    const { error: itemErr } = await supabase
      .from("order_items")
      .insert([{
        order_id: newOrder.id,
        product_id: prodId,
        warehouse_id: warehouseId,
        quantity: info.quantity,
        unit_price: info.unit_price ?? 0,
        discount_amount: info.discount_amount ?? 0,
        effective_unit_price: info.effective_unit_price ?? 0,
        image_url: info.image_url || null
      }]);

    if (itemErr) {
      console.error(`Error insertando item SKU ${info.sku} en order_items:`, itemErr);
    } else {
      console.log(`Registrado item SKU ${info.sku} x ${info.quantity} para el pedido.`);
    }
  }

  if (totalCreatedUnits > 0) {
    await supabase
      .from("orders")
      .update({ cantidad: totalCreatedUnits })
      .eq("id", newOrder.id);
  }
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function handleOrderUpdate(merchantId, comercio, order, topic, webhookId = "") {
  const finalOrderNumber = await resolveShopifyOrderNumber(comercio, order.name);
  console.log(`[Shopify Webhook] Buscando pedido para actualizar con Ref: ${finalOrderNumber}`);

  // Buscamos el estado actual del pedido en WMS
  const shopifyOrderIdStr = (order.id || "").toString();
  const { data: existingOrder, error: findErr } = await supabase
    .from("orders")
    .select("id, external_order_number, status, estado_wms, tracking_number, raw_shopify_data, shopify_order_status, shopify_fulfillment_id, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement, categoria_entrega, origen, external_platform, agenda, operador, courier, address_validation_status, address_validation_source")
    .eq("comercio", comercio)
    .in("external_platform", ["Shopify", "Punto de Venta"])
    .or(`raw_shopify_data->>id.eq.${shopifyOrderIdStr},external_order_number.eq.${order.name},external_order_number.eq.${finalOrderNumber}`)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (findErr || !existingOrder) {
    console.log(`Pedido ${finalOrderNumber} no encontrado en WMS al recibir actualización, creándolo automáticamente.`);
    await handleOrderCreate(merchantId, comercio, order);
    return;
  }

  const existingRaw = (existingOrder as any).raw_shopify_data || {};

  // Deduplicar reentrega exacta del mismo webhook de Shopify
  if (webhookId && existingRaw._last_shopify_webhook_id === webhookId) {
    console.log(`[Shopify Webhook] Webhook duplicado ${webhookId} para ${finalOrderNumber}, omitiendo reprocesamiento.`);
    return;
  }

  const isWmsItemsEdited = (existingOrder as any).wms_items_edited === true || existingRaw.wms_items_edited === true;
  const addrValSrc = String((existingOrder as any).address_validation_source || "").toLowerCase();
  const addrValStatus = String((existingOrder as any).address_validation_status || "").toLowerCase();
  const isWmsShippingEdited =
    (existingOrder as any).wms_shipping_edited === true ||
    existingRaw.wms_shipping_edited === true ||
    addrValSrc === "manual_fix" ||
    addrValSrc === "manual" ||
    addrValStatus === "verified_manual";
  const derivedShopify = deriveShopifyOrderStatusFromPayload(order, (existingOrder as any).shopify_order_status);

  // Detectar cambios en datos de despacho desde Shopify antes de sobrescribir
  const shippingChangesLogs: string[] = [];
  if (!isWmsShippingEdited) {
    const norm = (v: any) => String(v ?? "").trim();
    const oldAddr = norm((existingOrder as any).shipping_address);
    const newAddr = norm(order.shipping_address?.address1);
    if (newAddr && newAddr !== oldAddr) {
      shippingChangesLogs.push(`Dirección actualizada desde Shopify: "${oldAddr || "Sin dirección"}" → "${newAddr}"`);
    }
    const oldComp = norm((existingOrder as any).shipping_complement);
    const newComp = norm(order.shipping_address?.address2);
    if (newComp !== oldComp && (newComp || oldComp)) {
      shippingChangesLogs.push(`Complemento/Depto actualizado desde Shopify: "${oldComp || "-"}" → "${newComp || "-"}"`);
    }
    const oldCity = norm((existingOrder as any).shipping_city);
    const newCity = norm(order.shipping_address?.city);
    if (newCity && newCity.toLowerCase() !== oldCity.toLowerCase()) {
      shippingChangesLogs.push(`Comuna/Ciudad actualizada desde Shopify: "${oldCity || "-"}" → "${newCity}"`);
    }
    if (order.shipping_address) {
      const oldName = norm((existingOrder as any).customer_name);
      const newName = norm(`${order.shipping_address.first_name || ""} ${order.shipping_address.last_name || ""}`);
      if (newName && newName !== oldName) {
        shippingChangesLogs.push(`Destinatario actualizado desde Shopify: "${oldName || "-"}" → "${newName}"`);
      }
      const oldPhone = norm((existingOrder as any).customer_phone);
      const newPhone = norm(order.shipping_address.phone);
      if (newPhone && newPhone !== oldPhone) {
        shippingChangesLogs.push(`Teléfono actualizado desde Shopify: "${oldPhone || "-"}" → "${newPhone}"`);
      }
    }
  }

  // Preparamos datos a actualizar protegiendo modificaciones manuales del WMS
  const currentExtNum = ((existingOrder as any).external_order_number || "").toString().trim();
  const rawOrderName = (order.name || "").toString().trim();
  const updatedData: Record<string, any> = {
    ...(currentExtNum === rawOrderName && finalOrderNumber && finalOrderNumber !== rawOrderName ? { external_order_number: finalOrderNumber } : {}),
    payment_status: order.financial_status,
    shipping_method: order.shipping_lines && order.shipping_lines.length > 0 ? order.shipping_lines[0].title : null,
    shopify_order_status: derivedShopify.status,
    shopify_status_updated_at: new Date().toISOString(),
    ...(derivedShopify.fulfillmentId ? { shopify_fulfillment_id: derivedShopify.fulfillmentId, shopify_fulfillment_status: "synced" } : {}),
    raw_shopify_data: {
      ...order,
      line_items: isWmsItemsEdited ? (existingRaw.line_items || order.line_items) : order.line_items,
      shopify_original_line_items: order.line_items,
      ...(existingRaw.admin_notes ? { admin_notes: existingRaw.admin_notes } : {}),
      ...(existingRaw.wms_admin_notes ? { wms_admin_notes: existingRaw.wms_admin_notes } : {}),
      ...(existingRaw.internal_notes ? { internal_notes: existingRaw.internal_notes } : {}),
      ...(existingRaw.wms_on_hold ? { wms_on_hold: existingRaw.wms_on_hold } : {}),
      ...(existingRaw.wms_forced_tracking ? { wms_forced_tracking: existingRaw.wms_forced_tracking } : {}),
      ...(existingRaw._is_consolidated !== undefined ? {
        _is_consolidated: existingRaw._is_consolidated,
        _consolidation_role: existingRaw._consolidation_role,
        _consolidated_into_order_id: existingRaw._consolidated_into_order_id,
        _consolidated_into_folio: existingRaw._consolidated_into_folio,
        _consolidated_children_ids: existingRaw._consolidated_children_ids,
        _consolidated_children_folios: existingRaw._consolidated_children_folios,
        _consolidated_at: existingRaw._consolidated_at,
        _consolidated_by: existingRaw._consolidated_by
      } : {}),
      ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
      ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
      ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {}),
      ...(existingRaw.wms_manual_edits ? { wms_manual_edits: existingRaw.wms_manual_edits } : {}),
      ...(existingRaw.wms_order_edited ? { wms_order_edited: true } : {}),
      ...(Array.isArray(existingRaw.wms_edit_history) ? { wms_edit_history: existingRaw.wms_edit_history } : {}),
      ...(existingRaw._last_items_sync_hash ? { _last_items_sync_hash: existingRaw._last_items_sync_hash } : {}),
      ...(existingRaw._last_shopify_webhook_id ? { _last_shopify_webhook_id: existingRaw._last_shopify_webhook_id } : {})
    }
  };

  // Si el pedido es detectado como POS y no tiene categoría asignada en WMS
  const rawTags = String(order.tags || "").toLowerCase();
  const rawShipMethod = String(order.shipping_lines && order.shipping_lines.length > 0 ? order.shipping_lines[0].title : "").toLowerCase();
  const isRetiroShipMethod = rawShipMethod.includes("retiro") || rawShipMethod.includes("pickup") || rawShipMethod.includes("recogida");
  const rawSourceName = String(order.source_name || "").toLowerCase();
  const rawName = String(order.name || "").toUpperCase();

  const isPos = rawSourceName === "pos" ||
                Boolean(order.device_id) ||
                Boolean(order.location_id && rawSourceName === "pos") ||
                rawTags.includes("pos-sale") ||
                rawTags.includes("punto de venta") ||
                rawTags.includes("shop-point") ||
                (!isRetiroShipMethod && rawShipMethod.includes("punto de venta")) ||
                rawShipMethod.includes("compra en bodega") ||
                rawShipMethod.includes("venta presencial") ||
                rawName.startsWith("POS-") ||
                rawName.startsWith("VTA-");

  if (isPos && !(existingOrder as any).categoria_entrega) {
    updatedData.categoria_entrega = "SHOP POINT (POS)";
    if (!(existingOrder as any).origen) updatedData.origen = "Punto de Venta";
    if (!(existingOrder as any).external_platform) updatedData.external_platform = "Punto de Venta";
    if (!(existingOrder as any).agenda) updatedData.agenda = "COMPRA EN BODEGA";
    if (!(existingOrder as any).operador) updatedData.operador = "SUCURSAL ÑUÑOA";
    if (!(existingOrder as any).courier) updatedData.courier = "STOCKA";
  }

  if (!isWmsItemsEdited) {
    updatedData.total_value = order.current_total_price;
  }

  if (!isWmsShippingEdited) {
    updatedData.shipping_address = order.shipping_address?.address1;
    updatedData.shipping_city = order.shipping_address?.city;
    updatedData.shipping_complement = order.shipping_address?.address2;
    if (order.shipping_address) {
      updatedData.customer_name = `${order.shipping_address.first_name || ''} ${order.shipping_address.last_name || ''}`.trim() || undefined;
      updatedData.customer_phone = order.shipping_address.phone || undefined;
    }
    if (order.contact_email || order.email) {
      updatedData.customer_email = order.contact_email || order.email;
    }
  }

  // Lógica de Alertas Condicionales y Protección de Pedidos Avanzados
  const rawStatus = (existingOrder.status || '').toLowerCase().trim();
  const rawWmsStatus = (existingOrder.estado_wms || '').toLowerCase().trim();
  const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];

  // Si el pedido ya está finalizado e inmutable en 'Entregado', NO mutar la fila ni disparar alertas operativas de "detener despacho"
  if (rawWmsStatus === 'entregado') {
    if (topic === "orders/cancelled" || Boolean(order.cancelled_at)) {
      await supabase.from("order_audit_logs").insert([{
        order_id: existingOrder.id,
        user_email: "Shopify Webhook",
        action: "Evento Post-Entrega en Shopify (Ignorado por Cierre WMS)",
        details: {
          topic,
          shopify_cancelled_at: order.cancelled_at || null,
          financial_status: order.financial_status || null,
          changes: ["El pedido fue marcado como cancelado/reembolsado en Shopify después de haber sido finalizado como 'Entregado' en WMS. El estado cerrado del WMS no fue alterado."]
        }
      }]);
    }
    return;
  }

  // Si es cancelación en origen, reflejamos status = "cancelado", pero SOLO pasamos estado_wms a "Cancelado"
  // si el pedido aún está en procesamiento (NUNCA si ya está En preparación, Pickeado o Despachado).
  if (topic === "orders/cancelled" || Boolean(order.cancelled_at)) {
      updatedData.status = "cancelado";
      if (!estadosWmsProtegidos.includes(rawWmsStatus)) {
          updatedData.estado_wms = "Cancelado";
      }
  }

  // Actualizamos en BD
  const { error: upErr } = await supabase
    .from("orders")
    .update(updatedData)
    .eq("id", existingOrder.id);

  if (upErr) {
    console.error("Error actualizando pedido:", upErr);
    return;
  }

  // Disparo reactivo inmediato a Envíame cuando Shopify marca preparación/fulfillment y el pedido aún no tiene tracking
  const isFulfilledNow = derivedShopify.status === "fulfilled" || derivedShopify.status === "partial";
  const wasFulfilledBefore = ["fulfilled", "partial"].includes(String((existingOrder as any).shopify_order_status || "").toLowerCase().trim());
  const fulfillmentChanged =
    !wasFulfilledBefore ||
    topic === "orders/fulfilled" ||
    Boolean(derivedShopify.fulfillmentId && derivedShopify.fulfillmentId !== (existingOrder as any).shopify_fulfillment_id);
  const existingTrackStr = String((existingOrder as any).tracking_number || "").trim();
  const hasNoValidTrack = !existingTrackStr || /^(no informado|noinformado|null|undefined|n\/a|-|46\d{6,})$/i.test(existingTrackStr);
  const isNotRetiro = String((existingOrder as any).categoria_entrega || "").toUpperCase().trim() !== "RETIRO";
  const isEligibleForTrack = rawWmsStatus === "" || rawWmsStatus === "en procesamiento" || rawWmsStatus === "en preparación";
  if (isFulfilledNow && fulfillmentChanged && hasNoValidTrack && isNotRetiro && isEligibleForTrack && topic !== "orders/cancelled" && !order.cancelled_at) {
    scheduleReactiveEnviameSync(comercio, (existingOrder as any).external_order_number || finalOrderNumber, existingOrder.id);
  }

  const isClosedOrDispatched = ['listo para retiro', 'despachado', 'entregado', 'retirado', 'cancelado'].includes(rawStatus) ||
                               ['listo para retiro', 'despachado', 'entregado', 'retirado', 'cancelado'].includes(rawWmsStatus);

  const wmsStatus = existingOrder.estado_wms || existingOrder.status || 'En procesamiento';
  const isAdvancedOrPrep = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'cancelado'].includes(rawWmsStatus) ||
                           ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'cancelado'].includes(rawStatus);

  // Verificar si hubo un cambio real en los artículos, montos, estado de pago o cancelación (Order Edit)
  // para evitar alertas innecesarias cuando solo cambia el estado de preparación (fulfillment), tags o notas en Shopify.
  const basePrevLineItems = Array.isArray(existingRaw.shopify_original_line_items)
    ? existingRaw.shopify_original_line_items
    : (existingRaw.line_items || []);

  const prevItemsSig = (basePrevLineItems as any[])
    .map((i: any) => `${(i.sku || i.id || '').trim().toLowerCase()}:${i.current_quantity !== undefined ? i.current_quantity : i.quantity}`)
    .sort()
    .join("|");

  const newItemsSig = ((order.line_items || []) as any[])
    .map((i: any) => `${(i.sku || i.id || '').trim().toLowerCase()}:${i.current_quantity !== undefined ? i.current_quantity : i.quantity}`)
    .sort()
    .join("|");

  let itemsChanged = prevItemsSig !== newItemsSig;
  if (itemsChanged && isWmsItemsEdited && !Array.isArray(existingRaw.shopify_original_line_items)) {
    // Si el pedido fue editado manualmente en WMS antes de existir shopify_original_line_items,
    // verificar si en Shopify realmente hubo una edición (current_quantity !== quantity o refunds nuevos)
    const hasShopifyQtyEdit = ((order.line_items || []) as any[]).some(
      (i: any) => i.current_quantity !== undefined && i.current_quantity !== i.quantity
    );
    const prevRefundCount = Array.isArray(existingRaw.refunds) ? existingRaw.refunds.length : 0;
    const newRefundCount = Array.isArray(order.refunds) ? order.refunds.length : 0;
    if (!hasShopifyQtyEdit && newRefundCount === prevRefundCount) {
      itemsChanged = false;
    }
  }
  
  const oldPrice = Number(existingRaw.current_total_price || existingRaw.total_price || (existingOrder as any).total_value || 0);
  const newPrice = Number(order.current_total_price || order.total_price || 0);
  const priceChanged = Math.abs(newPrice - oldPrice) > 1;

  const oldFinStatus = String(existingRaw.financial_status || (existingOrder as any).payment_status || '').toLowerCase().trim();
  const newFinStatus = String(order.financial_status || '').toLowerCase().trim();
  const paymentStatusChanged = newFinStatus !== oldFinStatus && ['partially_refunded', 'refunded', 'partially_paid'].includes(newFinStatus);

  const isCancelled = topic === "orders/cancelled" || (Boolean(order.cancelled_at) && !existingRaw.cancelled_at);
  const shippingChanged = shippingChangesLogs.length > 0;

  const isRealOrderEdit = itemsChanged || priceChanged || paymentStatusChanged || isCancelled || shippingChanged;

  if (!isRealOrderEdit) {
    console.log(`[Shopify Webhook] Actualización de pedido ${order.name} sin cambios en ítems, despacho ni montos (ej. cambio en estado de preparación, tags o notas). Se omite notificación a WhatsApp.`);
    return;
  }

  // Verificar si el pedido realmente tiene ítems registrados en WMS
  const { count: existingItemsCount } = await supabase
    .from("order_items")
    .select("id", { count: "exact", head: true })
    .eq("order_id", existingOrder.id);

  const hasNoExistingItems = !existingItemsCount || existingItemsCount === 0;

  if (!hasNoExistingItems && (isClosedOrDispatched || isAdvancedOrPrep)) {
    let alertMessage = `El pedido ${finalOrderNumber || order.name} ha sido modificado en Shopify mientras estaba en WMS con estado: ${wmsStatus}.`;
    let alertType = 'MODIFICADO_EN_PREPARACION';

    if (topic === "orders/cancelled" || isCancelled) {
        alertMessage = `¡CRÍTICO! El pedido ${finalOrderNumber || order.name} ha sido CANCELADO en Shopify, pero aquí se encuentra en WMS con estado: ${wmsStatus}. El estado WMS no fue modificado para evitar descuadres; detener despacho de inmediato.`;
        alertType = 'CANCELADO_EN_PREPARACION';
    }

    // Evitar alertas y mensajes de WhatsApp duplicados cuando Shopify dispara 2 webhooks simultáneos
    const recentCutoff = new Date(Date.now() - 60 * 1000).toISOString();
    const { data: recentAlert } = await supabase
      .from("order_alerts")
      .select("id")
      .eq("order_id", existingOrder.id)
      .eq("alert_type", alertType)
      .gte("created_at", recentCutoff)
      .limit(1)
      .maybeSingle();

    if (recentAlert) {
      console.log(`[Shopify Webhook] Alerta ${alertType} ya registrada en los últimos 60s para ${order.name}, omitiendo duplicado.`);
      return;
    }

    // Insertar alerta
    const { error: alertErr } = await supabase
      .from("order_alerts")
      .insert([{
        merchant_id: merchantId,
        order_id: existingOrder.id,
        alert_type: alertType,
        message: alertMessage
      }]);
      
    if (alertErr) console.error("Error creando alerta:", alertErr);

    // Registrar intento de modificación en order_audit_logs para trazabilidad visible en el detalle
    try {
      const pendingChanges: string[] = [...shippingChangesLogs];
      if (isCancelled) {
        pendingChanges.push("Pedido marcado como cancelado en Shopify (estado WMS protegido).");
      }
      if (itemsChanged) {
        pendingChanges.push(`Ítems modificados en Shopify mientras el pedido estaba en '${wmsStatus}' (protegido para picking; requiere devolver a 'En procesamiento' y re-sincronizar).`);
      }
      if (priceChanged) {
        pendingChanges.push(`Total en Shopify cambió de $${oldPrice.toLocaleString("es-CL")} a $${newPrice.toLocaleString("es-CL")}.`);
      }
      await supabase.from("order_audit_logs").insert([{
        order_id: existingOrder.id,
        user_email: "Shopify (Seller)",
        action: isCancelled ? "Pedido Cancelado en Shopify (Estado WMS Protegido)" : "Pedido Editado en Shopify (Pendiente Re-sync)",
        details: {
          source: "shopify",
          topic,
          shopify_updated_at: order.updated_at || null,
          changes: pendingChanges.length > 0 ? pendingChanges : [alertMessage]
        }
      }]);
    } catch (auditProtErr) {
      console.warn("Aviso registrando audit log de pedido protegido:", auditProtErr);
    }

    // Notificar al grupo de WhatsApp "Gestión Stocka"
    const activeLineItems = (order.line_items || []).filter((i: any) => (i.current_quantity !== undefined ? i.current_quantity : i.quantity) > 0);
    const totalUnitsPrep = activeLineItems.reduce((s: number, i: any) => s + Number(i.current_quantity !== undefined ? i.current_quantity : i.quantity || 0), 0);
    const formattedPrice = Number(order.current_total_price || order.total_price || 0).toLocaleString('es-CL');
    const waMsg = `⚠️ *ALERTA: Pedido Actualizado en Shopify*\n\n` +
      `🏪 *Comercio:* ${comercio}\n` +
      `📦 *Pedido:* ${finalOrderNumber || order.name}\n` +
      `🏷️ *Estado WMS actual:* ${wmsStatus}\n` +
      `💰 *Total Shopify:* $${formattedPrice} (${totalUnitsPrep} uds.)\n\n` +
      `ℹ️ *Detalle:* El pedido fue modificado en Shopify mientras se encuentra en *${wmsStatus}*. Por seguridad de picking, los ítems en el WMS se han mantenido intactos.\n\n` +
      `👉 *Para procesar los cambios:* Devuelva el pedido a *'En procesamiento'* en el WMS y vuelva a sincronizar desde Shopify.`;

    await notifyWhatsAppGestion(waMsg);
  } else {
    // Bloqueo atómico optimista por firma de ítems/edición para evitar condiciones de carrera
    // cuando Shopify dispara 2 webhooks simultáneos (evita que el trigger expand_pack_order_items sume 1+1=2).
    const editClaimSignature = `${newItemsSig}##${shippingChangesLogs.join("|")}##${isCancelled ? "C" : "A"}`;
    const itemsSyncHash = await sha256Hex(editClaimSignature);
    if (!hasNoExistingItems) {
      const { data: claimedRows, error: claimErr } = await supabase
        .from("orders")
        .update({
          raw_shopify_data: {
            ...updatedData.raw_shopify_data,
            _last_items_sync_hash: itemsSyncHash,
            ...(webhookId ? { _last_shopify_webhook_id: webhookId } : {})
          }
        })
        .eq("id", existingOrder.id)
        .or(`raw_shopify_data->>_last_items_sync_hash.is.null,raw_shopify_data->>_last_items_sync_hash.neq.${itemsSyncHash}`)
        .select("id");

      if (!claimErr && (!claimedRows || claimedRows.length === 0)) {
        console.log(`[Shopify Webhook] Edición ${itemsSyncHash.slice(0, 10)} para ${finalOrderNumber} ya fue procesada concurrentemente por otro webhook. Omitiendo duplicado.`);
        return;
      }
      // Mantener sincronizado updatedData.raw_shopify_data con el hash reclamado
      updatedData.raw_shopify_data._last_items_sync_hash = itemsSyncHash;
      if (webhookId) updatedData.raw_shopify_data._last_shopify_webhook_id = webhookId;
    }

    // Si NO está en un estado crítico (está 'En procesamiento' o 'para procesar'), sincronizamos los items del pedido
    // para mantener el WMS actualizado antes de que comience la preparación, protegiendo ediciones manuales granulares.
    
    // 1. Obtener reglas de ediciones manuales si el pedido fue modificado en WMS
    let manualEdits: {
      deleted_skus: string[];
      added_skus: string[];
      modified_quantities: Record<string, number>;
    } = { deleted_skus: [], added_skus: [], modified_quantities: {} };

    if (isWmsItemsEdited) {
      if (existingRaw.wms_manual_edits) {
        manualEdits = {
          deleted_skus: existingRaw.wms_manual_edits.deleted_skus || [],
          added_skus: existingRaw.wms_manual_edits.added_skus || [],
          modified_quantities: existingRaw.wms_manual_edits.modified_quantities || {}
        };
      } else {
        // Fallback: parsear desde order_audit_logs para retrocompatibilidad
        try {
          const { data: logs } = await supabase
            .from("order_audit_logs")
            .select("details")
            .eq("order_id", existingOrder.id)
            .eq("action", "Modificación de Ítems")
            .order("created_at", { ascending: true });

          if (logs && logs.length > 0) {
            const delSet = new Set<string>();
            const addSet = new Set<string>();
            const modMap: Record<string, number> = {};

            logs.forEach((log: any) => {
              const changes = log.details?.changes || [];
              changes.forEach((ch: string) => {
                const delMatch = ch.match(/Eliminado SKU\s+([^:]+)/i);
                if (delMatch) {
                  const sku = delMatch[1].trim();
                  delSet.add(sku);
                  addSet.delete(sku);
                  delete modMap[sku];
                }
                const addMatch = ch.match(/Agregado SKU\s+([^:]+):.*\(Cant:\s*(\d+)\)/i);
                if (addMatch) {
                  const sku = addMatch[1].trim();
                  const qty = parseInt(addMatch[2], 10);
                  addSet.add(sku);
                  delSet.delete(sku);
                  modMap[sku] = qty;
                }
                const modMatch = ch.match(/Modificado SKU\s+([^:]+):.*de cantidad\s+\d+\s+a\s+(\d+)/i);
                if (modMatch) {
                  const sku = modMatch[1].trim();
                  const qty = parseInt(modMatch[2], 10);
                  modMap[sku] = qty;
                }
              });
            });

            manualEdits = {
              deleted_skus: Array.from(delSet),
              added_skus: Array.from(addSet),
              modified_quantities: modMap
            };
          }
        } catch (auditErr) {
          console.warn("Aviso consultando audit logs para manual edits:", auditErr);
        }
      }
    }

    const manualDeletedSet = new Set((manualEdits.deleted_skus || []).map((s: string) => s.trim().toLowerCase()));
    const manualAddedSet = new Set((manualEdits.added_skus || []).map((s: string) => s.trim().toLowerCase()));
    const protectedManualLogs: string[] = [];
    const appliedChangesLogs: string[] = [];

    // 2. Obtener ítems existentes para Smart Diffing y agrupar por product_id (excluyendo regalos de campañas)
    const { data: existingItems } = await supabase
      .from("order_items")
      .select("id, product_id, quantity, warehouse_id, is_gift, campaign_id, tag, products(sku, name, price)")
      .eq("order_id", existingOrder.id);

    const existingByProduct = new Map<string, any[]>();
    const existingGiftItems: any[] = [];
    (existingItems || []).forEach((i: any) => {
      if (i.is_gift || i.campaign_id || i.tag === "Campaña") {
        existingGiftItems.push(i);
        return;
      }
      if (!existingByProduct.has(i.product_id)) existingByProduct.set(i.product_id, []);
      existingByProduct.get(i.product_id)!.push(i);
    });

    // 3. Obtener primera bodega asignada al comerciante (priorizando default_warehouse_id del comercio)
    let warehouseId: string | null = null;
    if (comercio) {
      const { data: adicCfg } = await supabase
        .from("comercios_adicional_config")
        .select("default_warehouse_id")
        .eq("comercio", comercio)
        .maybeSingle();
      if (adicCfg?.default_warehouse_id) {
        warehouseId = adicCfg.default_warehouse_id;
      }
    }
    if (!warehouseId && merchantId) {
      const { data: whRelation } = await supabase
        .from("merchants_warehouses")
        .select("warehouse_id")
        .eq("merchant_id", merchantId)
        .limit(1)
        .maybeSingle();
      warehouseId = whRelation?.warehouse_id || null;
    }

    // 4. Registrar ítems actualizados de forma inteligente
    const lineItems = order.line_items || [];
    const activeItems = lineItems.filter((item: any) => {
      const effectiveQty = item.current_quantity !== undefined ? item.current_quantity : item.quantity;
      if (effectiveQty <= 0) return false;
      const cleanSku = (item.sku || "").trim().toLowerCase();
      const fallbackSku = (item.variant_id?.toString() || item.id?.toString() || "").trim().toLowerCase();
      if (manualDeletedSet.has(cleanSku) || manualDeletedSet.has(fallbackSku)) {
        protectedManualLogs.push(`SKU ${item.sku || fallbackSku} (${item.title}) se mantiene eliminado por ajuste manual en WMS.`);
        return false;
      }
      return true;
    });

    const deletedShopifyItems = lineItems.filter((item: any) => {
      const effectiveQty = item.current_quantity !== undefined ? item.current_quantity : item.quantity;
      return effectiveQty <= 0;
    });

    const deletedSkusSet = new Set<string>();
    deletedShopifyItems.forEach((item: any) => {
      const sku = (item.sku || "").trim();
      if (sku) deletedSkusSet.add(sku);
      else if (item.title || item.name) deletedSkusSet.add((item.title || item.name).trim());
    });

    // Consolidar cantidades esperadas por product_id (con soporte de packs y precios)
    const { data: packRelations } = await supabase
      .from("product_pack_items")
      .select("pack_product_id, member_product_id, quantity");
    const packMembersMap = new Map<string, Array<{ member_product_id: string; quantity: number }>>();
    (packRelations || []).forEach((pr: any) => {
      if (!packMembersMap.has(pr.pack_product_id)) packMembersMap.set(pr.pack_product_id, []);
      packMembersMap.get(pr.pack_product_id)!.push({
        member_product_id: pr.member_product_id,
        quantity: pr.quantity || 1
      });
    });

    const manualQtyBySkuLower = new Map<string, number>();
    for (const [mSku, mQty] of Object.entries(manualEdits.modified_quantities || {})) {
      const key = String(mSku || "").trim().toLowerCase();
      const qtyNum = Number(mQty);
      if (key && Number.isFinite(qtyNum) && qtyNum > 0) {
        manualQtyBySkuLower.set(key, qtyNum);
      }
    }
    const appliedManualPackKeys = new Set<string>();

    const expectedQuantitiesUpdate = new Map<string, number>();
    const expectedPriceMetaUpdate = new Map<string, { unit_price: number; discount_amount: number; effective_unit_price: number }>();
    const productManualCandidates = new Map<string, Set<string>>();
    const productDisplaySku = new Map<string, string>();
    const productDisplayName = new Map<string, string>();
    const registerProductCandidates = (prodId: string, displaySku: string | null | undefined, candidates: Array<string | null | undefined>, displayName?: string | null) => {
      if (!productManualCandidates.has(prodId)) productManualCandidates.set(prodId, new Set<string>());
      const set = productManualCandidates.get(prodId)!;
      if (displaySku && !productDisplaySku.has(prodId)) productDisplaySku.set(prodId, displaySku);
      if (displayName && !productDisplayName.has(prodId)) productDisplayName.set(prodId, displayName);
      candidates.forEach((c) => {
        const norm = String(c || "").trim().toLowerCase();
        if (norm) set.add(norm);
      });
    };

    // Pre-cargar equivalencias de SKU del comercio (normalizadas, con multiplicador y master_product_id, priorizando Shopify sobre Todas)
    const shopifySkuMapUpdate: Record<string, string> = {};
    const shopifyMultMapUpdate: Record<string, number> = {};
    const shopifyProdIdMapUpdate: Record<string, string> = {};
    try {
      let { data: eqRowsUpdate, error: eqErrUpdate } = await supabase
        .from("sku_equivalences")
        .select("platform_sku, master_sku, platform, quantity_multiplier, master_product_id")
        .eq("comercio", comercio)
        .in("platform", ["Shopify", "Todas"]);
      if (eqErrUpdate) {
        ({ data: eqRowsUpdate } = await supabase
          .from("sku_equivalences")
          .select("platform_sku, master_sku, platform")
          .eq("comercio", comercio)
          .in("platform", ["Shopify", "Todas"]));
      }

      if (eqRowsUpdate) {
        eqRowsUpdate.filter((e: any) => e.platform === "Todas").forEach((e: any) => {
          if (e.platform_sku && e.master_sku) {
            const pTrim = e.platform_sku.trim();
            const pClean = pTrim.replace(/\s+/g, "");
            const mTrim = e.master_sku.trim();
            const mult = Math.max(1, Number(e.quantity_multiplier || 1));
            const pid = e.master_product_id || "";
            [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
              shopifySkuMapUpdate[k] = mTrim;
              shopifyMultMapUpdate[k] = mult;
              if (pid) shopifyProdIdMapUpdate[k] = pid;
            });
          }
        });
        eqRowsUpdate.filter((e: any) => e.platform === "Shopify").forEach((e: any) => {
          if (e.platform_sku && e.master_sku) {
            const pTrim = e.platform_sku.trim();
            const pClean = pTrim.replace(/\s+/g, "");
            const mTrim = e.master_sku.trim();
            const mult = Math.max(1, Number(e.quantity_multiplier || 1));
            const pid = e.master_product_id || "";
            [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
              shopifySkuMapUpdate[k] = mTrim;
              shopifyMultMapUpdate[k] = mult;
              if (pid) shopifyProdIdMapUpdate[k] = pid;
            });
          }
        });
      }
    } catch (eqErr) {
      console.warn("Aviso cargando equivalencias SKU en handleOrderUpdate:", eqErr);
    }

    for (const item of activeItems) {
      const rawEffectiveQty = item.current_quantity !== undefined ? item.current_quantity : item.quantity;
      let product = null;

      // Buscar si existe equivalencia para el SKU en Shopify o Todas las plataformas (case-insensitive)
      const rawSku = (item.sku || item.variant_id?.toString() || "").trim();
      const cleanSku = rawSku.replace(/\s+/g, '');
      const upperSku = cleanSku.toUpperCase();
      const matchedEqSku = rawSku ? (shopifySkuMapUpdate[rawSku] || shopifySkuMapUpdate[cleanSku] || shopifySkuMapUpdate[upperSku]) : undefined;
      const eqMult = rawSku ? (shopifyMultMapUpdate[rawSku] || shopifyMultMapUpdate[cleanSku] || shopifyMultMapUpdate[upperSku] || 1) : 1;
      const eqMasterProdId = rawSku ? (shopifyProdIdMapUpdate[rawSku] || shopifyProdIdMapUpdate[cleanSku] || shopifyProdIdMapUpdate[upperSku]) : undefined;
      const effectiveQty = rawEffectiveQty * eqMult;
      let mappedSku = matchedEqSku || rawSku;
      let hasEquivalence = Boolean(matchedEqSku);

      const cleanLower = cleanSku.toLowerCase();
      const rawLower = rawSku.toLowerCase();
      const varLower = (item.variant_id?.toString() || '').toLowerCase();

      const mappedLower = mappedSku.trim().toLowerCase();
      if (manualDeletedSet.has(mappedLower) || manualDeletedSet.has(rawLower) || manualDeletedSet.has(cleanLower) || (varLower && manualDeletedSet.has(varLower))) {
        protectedManualLogs.push(`SKU ${mappedSku || rawSku} (${item.title}) se mantiene eliminado por ajuste manual en WMS.`);
        continue;
      }

      if (eqMasterProdId) {
        const { data: prodById } = await supabase.from("products")
          .select("id, sku, name, is_pack, barcode_wms, description")
          .eq("id", eqMasterProdId)
          .eq("comercio", comercio)
          .maybeSingle();
        if (prodById) product = prodById;
      }

      // Buscar el producto en el catálogo (exacto o sin espacios, priorizando producto maestro con barcode_wms)
      if (!product) {
        const productSkuCandidates = mappedSku !== mappedSku.replace(/\s+/g, '')
          ? [mappedSku, mappedSku.replace(/\s+/g, '')]
          : [mappedSku];
        const { data: foundProducts } = await supabase.from("products")
          .select("id, sku, name, is_pack, barcode_wms, description")
          .in("sku", productSkuCandidates)
          .eq("comercio", comercio);
        
        if (foundProducts && foundProducts.length > 0) {
          product =
            foundProducts.find((p: any) => p.barcode_wms && p.sku === mappedSku) ||
            foundProducts.find((p: any) => p.barcode_wms) ||
            foundProducts.find((p: any) => p.sku === mappedSku && !(p.description || "").startsWith("Creado automáticamente")) ||
            foundProducts.find((p: any) => p.sku === mappedSku) ||
            foundProducts[0];
        }
      }

      if (!product && mappedSku) {
        const { data: ilikeProd } = await supabase.from("products")
          .select("id, sku, name, is_pack, barcode_wms, description")
          .eq("comercio", comercio)
          .ilike("sku", mappedSku)
          .limit(1)
          .maybeSingle();
        if (ilikeProd) product = ilikeProd;
      }

      // Auto-crear producto si no existe
      if (!product) {
        const targetSku = hasEquivalence ? mappedSku : (item.sku || item.variant_id?.toString() || "NO-SKU");
        const { data: newProd } = await supabase
          .from("products")
          .insert([{
            merchant_id: merchantId,
            comercio: comercio,
            sku: targetSku,
            name: `${item.title}${item.variant_title && item.variant_title !== "Default Title" ? " - " + item.variant_title : ""}`,
            price: item.price ? parseFloat(item.price) : 0,
            description: "Creado automáticamente desde webhook de Shopify al actualizar" + (hasEquivalence ? ` (Equivalencia de SKU: ${cleanSku})` : ""),
            status: "active"
          }])
          .select("id, sku, name, is_pack")
          .single();

        product = newProd;
      }

      if (product) {
        const grossPrice = eqMult > 1 ? Math.round(Number(item.price || 0) / eqMult) : Math.round(Number(item.price || 0));
        const allocDisc = Array.isArray(item.discount_allocations)
          ? item.discount_allocations.reduce((s: number, a: any) => s + Number(a?.amount || 0), 0)
          : Number(item.total_discount || 0);
        const unitDisc = effectiveQty > 0 ? Math.round(allocDisc / effectiveQty) : 0;
        const effPrice = Math.max(0, grossPrice - unitDisc);

        const packMembers = packMembersMap.get(product.id);
        if ((product as any).is_pack && packMembers && packMembers.length > 0) {
          const packCandidates = [product.sku, mappedLower, rawLower, cleanLower, varLower]
            .map((c) => String(c || "").trim().toLowerCase())
            .filter(Boolean);
          const matchedPackKey = packCandidates.find((k) => manualQtyBySkuLower.has(k));
          let packQty = effectiveQty;
          if (matchedPackKey) {
            if (appliedManualPackKeys.has(matchedPackKey)) {
              continue;
            }
            appliedManualPackKeys.add(matchedPackKey);
            packQty = manualQtyBySkuLower.get(matchedPackKey)!;
            protectedManualLogs.push(`Pack SKU ${product.sku || item.sku} mantiene cantidad manual WMS (${packQty}) en lugar de Shopify (${effectiveQty}).`);
          }
          for (const pm of packMembers) {
            const curQty = expectedQuantitiesUpdate.get(pm.member_product_id) || 0;
            expectedQuantitiesUpdate.set(pm.member_product_id, curQty + (packQty * pm.quantity));
          }
        } else {
          const curQty = expectedQuantitiesUpdate.get(product.id) || 0;
          expectedQuantitiesUpdate.set(product.id, curQty + effectiveQty);
          const itemLabelName = product.name || item.name || item.title || "";
          registerProductCandidates(product.id, product.sku || item.sku || mappedSku, [product.sku, mappedSku, rawSku, cleanSku, varLower], itemLabelName);
          expectedPriceMetaUpdate.set(product.id, {
            unit_price: grossPrice,
            discount_amount: unitDisc,
            effective_unit_price: effPrice
          });
        }
      }
    }

    // Aplicar overrides manuales de WMS una sola vez por producto consolidado (evita multiplicar si Shopify trae N líneas del mismo SKU)
    if (manualQtyBySkuLower.size > 0 || manualDeletedSet.size > 0) {
      const missingCandidateProdIds = Array.from(expectedQuantitiesUpdate.keys()).filter((pid) => !productManualCandidates.has(pid));
      if (missingCandidateProdIds.length > 0) {
        const { data: memberProds } = await supabase
          .from("products")
          .select("id, sku")
          .in("id", missingCandidateProdIds);
        (memberProds || []).forEach((mp: any) => {
          if (mp?.id && mp?.sku) registerProductCandidates(mp.id, mp.sku, [mp.sku]);
        });
      }

      for (const [prodId, shopifyQty] of Array.from(expectedQuantitiesUpdate.entries())) {
        const candidates = Array.from(productManualCandidates.get(prodId) || []);
        const displaySku = productDisplaySku.get(prodId) || candidates[0] || prodId;
        const matchedDel = candidates.find((k) => manualDeletedSet.has(k));
        if (matchedDel) {
          expectedQuantitiesUpdate.delete(prodId);
          protectedManualLogs.push(`SKU ${displaySku} se mantiene eliminado por ajuste manual en WMS.`);
          continue;
        }
        const matchedManualKey = candidates.find((k) => manualQtyBySkuLower.has(k));
        if (matchedManualKey) {
          const mQty = manualQtyBySkuLower.get(matchedManualKey)!;
          expectedQuantitiesUpdate.set(prodId, mQty);
          if (mQty !== shopifyQty) {
            protectedManualLogs.push(`SKU ${displaySku} mantiene cantidad manual WMS (${mQty}) en lugar de Shopify (${shopifyQty}).`);
          }
        }
      }
    }

    // Preservar productos agregados manualmente en WMS que no existen en Shopify
    for (const [prodId, rows] of existingByProduct.entries()) {
      const pSku = (rows[0]?.products?.sku || "").trim();
      const pSkuLower = pSku.toLowerCase();
      if (manualAddedSet.has(pSkuLower) && !expectedQuantitiesUpdate.has(prodId)) {
        const manualQty = manualQtyBySkuLower.get(pSkuLower) ?? manualEdits.modified_quantities[pSku] ?? rows[0]?.quantity ?? 1;
        expectedQuantitiesUpdate.set(prodId, manualQty);
        protectedManualLogs.push(`Item "${rows[0]?.products?.name}" (SKU: ${pSku}) se preserva por haber sido agregado manualmente en WMS.`);
      }
    }

    // Completar SKU y nombre de productos miembros de packs si faltan para los logs legibles
    const missingLabelProdIds = Array.from(expectedQuantitiesUpdate.keys()).filter((pid) => !productDisplaySku.has(pid));
    if (missingLabelProdIds.length > 0) {
      const { data: labelProds } = await supabase
        .from("products")
        .select("id, sku, name")
        .in("id", missingLabelProdIds);
      (labelProds || []).forEach((lp: any) => {
        if (lp?.id) {
          if (lp.sku && !productDisplaySku.has(lp.id)) productDisplaySku.set(lp.id, lp.sku);
          if (lp.name && !productDisplayName.has(lp.id)) productDisplayName.set(lp.id, lp.name);
        }
      });
    }

    // Identificar cambios aplicados desde Shopify vs existentes en WMS (con SKU y nombre legibles)
    for (const [prodId, expQty] of expectedQuantitiesUpdate.entries()) {
      const rows = existingByProduct.get(prodId) || [];
      const dispSku = productDisplaySku.get(prodId) || rows[0]?.products?.sku || "";
      const dispName = productDisplayName.get(prodId) || rows[0]?.products?.name || "";
      const itemTag = dispSku
        ? `SKU ${dispSku}${dispName ? ` (${dispName})` : ""}`
        : (dispName || "Producto");
      if (rows.length === 0) {
        appliedChangesLogs.push(`Añadido desde Shopify: ${itemTag} · ${expQty} ud(s)`);
      } else if (rows[0].quantity !== expQty) {
        appliedChangesLogs.push(`Cantidad actualizada desde Shopify: ${itemTag} de ${rows[0].quantity} a ${expQty} ud(s)`);
      }
    }

    // Conciliar contra existingByProduct consolidando duplicados
    let insertedAnyNewRow = false;
    for (const [prodId, expQty] of expectedQuantitiesUpdate.entries()) {
      const rows = existingByProduct.get(prodId) || [];
      const priceMeta = expectedPriceMetaUpdate.get(prodId);
      if (rows.length === 0) {
        insertedAnyNewRow = true;
        await supabase.from("order_items").insert([{
          order_id: existingOrder.id,
          product_id: prodId,
          warehouse_id: warehouseId,
          quantity: expQty,
          ...(priceMeta ? {
            unit_price: priceMeta.unit_price,
            discount_amount: priceMeta.discount_amount,
            effective_unit_price: priceMeta.effective_unit_price
          } : {})
        }]);
      } else {
        const primaryRow = rows[0];
        const targetWarehouseId = primaryRow.warehouse_id || warehouseId;
        if (primaryRow.quantity !== expQty || (!primaryRow.warehouse_id && warehouseId)) {
          await supabase.from("order_items").update({
            quantity: expQty,
            warehouse_id: targetWarehouseId
          }).eq("id", primaryRow.id);
        }
        if (rows.length > 1) {
          for (let k = 1; k < rows.length; k++) {
            await supabase.from("order_items").delete().eq("id", rows[k].id);
          }
        }
      }
    }

    // 5. Eliminar únicamente los ítems que ya no están en la orden (o tenían current_quantity === 0)
    for (const [prodId, rows] of existingByProduct.entries()) {
      if (!expectedQuantitiesUpdate.has(prodId)) {
        for (const row of rows) {
          await supabase.from("order_items").delete().eq("id", row.id);
          const pSku = row.products?.sku;
          const pName = row.products?.name;
          if (pSku) {
            deletedSkusSet.add(pSku.trim());
            appliedChangesLogs.push(`Eliminado por Shopify: SKU ${pSku.trim()}${pName ? ` (${pName})` : ""} · ${row.quantity} ud(s)`);
          }
        }
      }
    }

    // 5.5. Verificación post-conciliación idempotente: si hubo inserciones nuevas y otro proceso concurrente
    // provocó que el trigger expand_pack_order_items() sumara cantidades (ej. 1+1=2), normalizar a la cantidad exacta.
    if (insertedAnyNewRow && expectedQuantitiesUpdate.size > 0) {
      const { data: verifyRows } = await supabase
        .from("order_items")
        .select("id, product_id, quantity, is_gift, campaign_id, tag")
        .eq("order_id", existingOrder.id);

      const verifyByProd = new Map<string, any[]>();
      (verifyRows || []).forEach((r: any) => {
        if (r.is_gift || r.campaign_id || r.tag === "Campaña") return;
        if (!verifyByProd.has(r.product_id)) verifyByProd.set(r.product_id, []);
        verifyByProd.get(r.product_id)!.push(r);
      });

      for (const [prodId, expQty] of expectedQuantitiesUpdate.entries()) {
        const rows = verifyByProd.get(prodId) || [];
        if (rows.length > 0) {
          if (Number(rows[0].quantity) !== Number(expQty)) {
            console.warn(`[Shopify Webhook] Post-check corrigiendo cantidad concurrente para product_id=${prodId} en ${finalOrderNumber}: ${rows[0].quantity} -> ${expQty}`);
            await supabase.from("order_items").update({ quantity: expQty }).eq("id", rows[0].id);
          }
          if (rows.length > 1) {
            for (let k = 1; k < rows.length; k++) {
              await supabase.from("order_items").delete().eq("id", rows[k].id);
            }
          }
        }
      }
    }

    // Incorporar cambios de despacho o monto si existieron
    if (shippingChangesLogs.length > 0) {
      appliedChangesLogs.push(...shippingChangesLogs);
    }
    if (!isWmsItemsEdited && priceChanged) {
      appliedChangesLogs.push(`Total actualizado desde Shopify: $${oldPrice.toLocaleString("es-CL")} → $${newPrice.toLocaleString("es-CL")}`);
    }

    // Asegurar que deletedSkusSet no incluya SKUs que aún tienen unidades activas
    activeItems.forEach((item: any) => {
      const sku = (item.sku || "").trim();
      if (sku) deletedSkusSet.delete(sku);
      if (item.title || item.name) deletedSkusSet.delete((item.title || item.name).trim());
    });

    let totalUpdatedUnits = 0;
    for (const qty of expectedQuantitiesUpdate.values()) {
      totalUpdatedUnits += qty;
    }

    const hasEffectiveChanges = appliedChangesLogs.length > 0 || isCancelled;
    const prevEditHistory = Array.isArray(existingRaw.wms_edit_history) ? existingRaw.wms_edit_history : [];
    const nextEditHistory = hasEffectiveChanges
      ? [
          ...prevEditHistory,
          {
            at: new Date().toISOString(),
            source: "shopify",
            by: "Shopify (Seller)",
            action: isCancelled ? "Pedido Cancelado en Shopify" : "Pedido Editado en Shopify",
            changes: appliedChangesLogs.length > 0 ? appliedChangesLogs : ["Pedido marcado como cancelado en Shopify."]
          }
        ].slice(-20)
      : prevEditHistory;

    const orderUpdatePayload: Record<string, any> = {
      cantidad: totalUpdatedUnits
    };
    if (!isWmsItemsEdited) {
      orderUpdatePayload.total_value = order.current_total_price;
    }
    if (hasEffectiveChanges) {
      orderUpdatePayload.raw_shopify_data = {
        ...updatedData.raw_shopify_data,
        wms_order_edited: true,
        wms_edit_history: nextEditHistory
      };
    }

    await supabase
      .from("orders")
      .update(orderUpdatePayload)
      .eq("id", existingOrder.id);

    if (hasEffectiveChanges) {
      try {
        await supabase.from("order_audit_logs").insert([{
          order_id: existingOrder.id,
          user_email: "Shopify (Seller)",
          action: isCancelled ? "Pedido Cancelado en Shopify" : "Pedido Editado en Shopify",
          details: {
            source: "shopify",
            topic,
            shopify_updated_at: order.updated_at || null,
            changes: appliedChangesLogs.length > 0 ? appliedChangesLogs : ["Pedido marcado como cancelado en Shopify."],
            ...(protectedManualLogs.length > 0 ? { protected_manual: protectedManualLogs } : {})
          }
        }]);
      } catch (auditErr) {
        console.warn("Aviso registrando order_audit_logs en shopify-webhook:", auditErr);
      }
    }

    const deletedSkusList = Array.from(deletedSkusSet);
    const deletedSkusText = deletedSkusList.length > 0 
      ? `(SKU eliminados: ${deletedSkusList.join(", ")})` 
      : `(Sin SKU eliminados)`;
    const activeItemsCount = expectedQuantitiesUpdate.size || activeItems.length;

    console.log(`Ítems actualizados con éxito para el pedido ${order.name} en estado En procesamiento.`);

    if (hasEffectiveChanges) {
      // Notificar al grupo de WhatsApp "Gestión Stocka" solo si hubo cambios efectivos aplicados en esta ejecución
      const formattedPrice = Number(order.current_total_price || order.total_price || 0).toLocaleString('es-CL');
      let waMsg = `ℹ️ *Pedido Actualizado desde Shopify*\n\n` +
        `🏪 *Comercio:* ${comercio}\n` +
        `📦 *Pedido:* ${finalOrderNumber || order.name}\n` +
        `🏷️ *Estado WMS:* ${isCancelled ? 'Cancelado' : 'En procesamiento'}\n` +
        `💰 *Total actualizado:* $${formattedPrice} (${totalUpdatedUnits} uds.)\n` +
        `🛒 *SKU activos:* ${activeItemsCount} ${deletedSkusText}\n\n`;

      if (appliedChangesLogs.length > 0) {
        waMsg += `📋 *Cambios aplicados desde Shopify:*\n` + appliedChangesLogs.map(c => `• ${c}`).join('\n') + '\n\n';
      }

      if (protectedManualLogs.length > 0) {
        waMsg += `🛡️ *Ajustes manuales WMS protegidos:*\n` + protectedManualLogs.map(p => `• ${p}`).join('\n') + '\n\n';
      }

      await notifyWhatsAppGestion(waMsg.trim());
    }
  }
}

// ==========================================
// FUNCIONES DE MANEJO DE PRODUCTOS (REAL-TIME SYNC)
// ==========================================

async function handleProductSave(merchantId, comercio, product) {
  console.log(`Guardando variantes del producto ID ${product.id} ("${product.title}") vía Webhook`);

  // Intentar obtener la imagen principal del producto
  let imageUrl = null;
  if (product.image && product.image.src) {
    imageUrl = product.image.src;
  } else if (product.images && product.images.length > 0) {
    imageUrl = product.images[0].src;
  }

  for (const variant of product.variants) {
    // Si la variante tiene una imagen específica, la usamos, si no usamos la del producto principal
    let varImageUrl = imageUrl;
    if (product.images && variant.image_id) {
      const matchedImg = product.images.find(img => img.id === variant.image_id);
      if (matchedImg && matchedImg.src) {
        varImageUrl = matchedImg.src;
      }
    }

    const rawSku = (variant.sku || "").trim();
    const variantIdStr = variant.id ? variant.id.toString() : "";
    const effectiveSku = rawSku || variantIdStr;
    if (!effectiveSku) continue;

    // Si la variante tiene un SKU real, limpiar cualquier registro huérfano provisional previo
    if (rawSku && variantIdStr && rawSku !== variantIdStr) {
      try {
        await supabase
          .from("synced_products")
          .delete()
          .eq("comercio", comercio)
          .eq("platform", "Shopify")
          .eq("sku", variantIdStr);

        const { data: ghostProd } = await supabase
          .from("products")
          .select("id")
          .eq("comercio", comercio)
          .eq("sku", variantIdStr)
          .maybeSingle();

        if (ghostProd) {
          const { data: realProd } = await supabase
            .from("products")
            .select("id")
            .eq("comercio", comercio)
            .eq("sku", rawSku)
            .maybeSingle();

          if (realProd && realProd.id !== ghostProd.id) {
            // Re-vincular order_items que apuntaban al SKU provisional hacia el SKU real
            await supabase
              .from("order_items")
              .update({ product_id: realProd.id })
              .eq("product_id", ghostProd.id);

            const { data: ghostInv } = await supabase
              .from("inventory")
              .select("quantity")
              .eq("product_id", ghostProd.id);

            const totalStock = (ghostInv || []).reduce((acc, i) => acc + (i.quantity || 0), 0);
            if (totalStock <= 0) {
              await supabase.from("inventory").delete().eq("product_id", ghostProd.id);
              await supabase.from("products").delete().eq("id", ghostProd.id);
              console.log(`Variante huérfana ID ${variantIdStr} fusionada y eliminada al existir SKU real ${rawSku}.`);
            }
          } else if (!realProd) {
            // Actualizar el SKU provisional directamente al SKU real
            await supabase
              .from("products")
              .update({ sku: rawSku })
              .eq("id", ghostProd.id);
            console.log(`Variante provisional ID ${variantIdStr} actualizada a SKU real ${rawSku}.`);
          }
        }
      } catch (cleanErr) {
        console.warn("Aviso al limpiar SKU provisional de variante:", cleanErr);
      }
    }

    const productDataToUpsert = {
      comercio: comercio,
      platform: "Shopify",
      sku: effectiveSku,
      name: `${product.title}${variant.title !== "Default Title" ? " - " + variant.title : ""}`,
      image_url: varImageUrl,
      status: product.status,
      price: parseFloat(variant.price) || 0,
      barcode: variant.barcode || null
    };

    const { error } = await supabase
      .from("synced_products")
      .upsert(productDataToUpsert, { onConflict: "comercio,platform,sku" });

    if (error) {
      console.error(`Error al insertar/actualizar variante de producto SKU ${effectiveSku} en synced_products:`, error);
    } else {
      console.log(`Variante SKU ${effectiveSku} sincronizada con éxito en tiempo real en synced_products.`);
    }
  }
}

async function handleProductDelete(merchantId, comercio, payload) {
  console.log(`Webhook de producto eliminado recibido para ID ${payload.id}. No se realiza acción.`);
}
