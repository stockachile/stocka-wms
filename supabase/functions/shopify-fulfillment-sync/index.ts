import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const shopifyClientId = Deno.env.get("SHOPIFY_CLIENT_ID") ?? "4d04c58f432c53fb870d1fbcad92431c";
const shopifyClientSecret = Deno.env.get("SHOPIFY_CLIENT_SECRET") ?? "";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // Validar autenticación JWT o Service Role
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "No autorizado: Falta cabecera Authorization" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    const anonKey = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();
    let isAuthorized = (supabaseServiceKey && token === supabaseServiceKey.trim()) || (anonKey && token === anonKey);

    if (!isAuthorized) {
      try {
        const parts = token.split(".");
        if (parts.length === 3) {
          const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
          if (payload && payload.ref === "ejtjfaucnxbikrwjwwdu" && ["service_role", "authenticated", "anon"].includes(payload.role)) {
            isAuthorized = true;
          }
        }
      } catch (_) {}
    }

    if (!isAuthorized) {
      const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !user) {
        return new Response(JSON.stringify({ error: "No autorizado: Token inválido o expirado" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
    }

    let body: any = {};
    if (req.method === "POST") {
      try {
        body = await req.json();
      } catch (_) {}
    }

    const specificOrderId = body.order_id || null;
    const specificQueueId = body.queue_id || null;
    const isManualRequest = body.manual === true || Boolean(specificQueueId);
    const batchLimit = Math.min(parseInt(body.limit || "20", 10), 50);

    // MODO DIRECTO: Consultar y sincronizar estado real en vivo desde Shopify para un pedido
    if (body.mode === "fetch_live_status" && specificOrderId) {
      const liveResult = await handleFetchLiveShopifyStatus(specificOrderId);
      return new Response(JSON.stringify(liveResult), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // MODO REPORTE DE VERIFICACIÓN EOD (Envía resumen ejecutivo por correo a contacto@stocka.cl)
    if (body.mode === "daily_verification_report") {
      const reportResult = await handleDailyVerificationReport(body.recipient_email || "contacto@stocka.cl", body.send_email !== false);
      return new Response(JSON.stringify(reportResult), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    console.log(`[Shopify Fulfillment Sync] Iniciando procesamiento (order_id: ${specificOrderId}, queue_id: ${specificQueueId}, limit: ${batchLimit})`);

    // 1. Obtener registros pendientes de la cola
    let queueQuery = supabase
      .from("shopify_fulfillment_queue")
      .select("*")
      .in("status", ["pending", "processing"])
      .order("created_at", { ascending: true })
      .limit(batchLimit);

    if (specificQueueId) {
      queueQuery = supabase
        .from("shopify_fulfillment_queue")
        .select("*")
        .eq("id", specificQueueId);
    } else if (specificOrderId) {
      queueQuery = supabase
        .from("shopify_fulfillment_queue")
        .select("*")
        .eq("order_id", specificOrderId)
        .in("status", ["pending", "processing"]);
    }

    const { data: queueItems, error: queueErr } = await queueQuery;

    if (queueErr) {
      console.error("Error al consultar cola:", queueErr);
      return new Response(JSON.stringify({ error: queueErr.message }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (!queueItems || queueItems.length === 0) {
      return new Response(JSON.stringify({ message: "No pending items in queue", processed: 0 }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const results = [];

    // Cache local de integraciones para no re-consultar la misma tienda en el mismo lote
    const integrationCache = new Map<string, any>();

    for (const item of queueItems) {
      // Marcar item como 'processing' e incrementar contador de intentos
      await supabase
        .from("shopify_fulfillment_queue")
        .update({
          status: "processing",
          attempts: (item.attempts || 0) + 1,
          updated_at: new Date().toISOString()
        })
        .eq("id", item.id);

      try {
        // Cargar o recuperar de cache la integración de la tienda
        let integration = integrationCache.get(item.comercio);
        if (!integration) {
          const { data: intData } = await supabase
            .from("merchant_integrations")
            .select("*")
            .eq("platform", "Shopify")
            .eq("comercio", item.comercio)
            .eq("is_active", true)
            .maybeSingle();

          if (intData) {
            integration = intData;
            integrationCache.set(item.comercio, intData);
          }
        }

        if (!integration) {
          throw new Error(`Integración activa no encontrada para el comercio ${item.comercio}`);
        }

        // Si el comercio tiene desactivada la sincronización inversa automática y NO fue una acción manual explícita, descartar
        if (integration.sync_tracking_enabled !== true && !isManualRequest) {
          await supabase
            .from("shopify_fulfillment_queue")
            .delete()
            .eq("id", item.id);
          results.push({ id: item.id, status: "skipped_disabled", action: item.action_type });
          continue;
        }

        // Obtener token válido (renovando si tiene refresh_token)
        const validToken = await getValidShopifyToken(integration);
        integration.access_token = validToken;

        // Comprobar scopes según el tipo de acción
        if (integration.granted_scopes && Array.isArray(integration.granted_scopes)) {
          if (item.action_type === "set_in_progress" || item.action_type === "revert_in_progress") {
            if (!integration.granted_scopes.includes("write_orders")) {
              await markQueueNeedsReauth(item.id, item.order_id, "La tienda no ha otorgado el permiso 'write_orders'. Requiere actualizar permisos en Shopify.");
              results.push({ id: item.id, status: "needs_reauth", error: "Missing write_orders scope" });
              continue;
            }
          } else {
            const hasFoScope =
              integration.granted_scopes.includes("write_fulfillments") &&
              integration.granted_scopes.includes("write_merchant_managed_fulfillment_orders");
            if (!hasFoScope) {
              await markQueueNeedsReauth(item.id, item.order_id, "La tienda requiere actualizar permisos en Shopify ('write_merchant_managed_fulfillment_orders').");
              results.push({ id: item.id, status: "needs_reauth", error: "Missing write_merchant_managed_fulfillment_orders scope" });
              continue;
            }
          }
        }

        // Ejecutar acción según action_type
        if (item.action_type === "set_in_progress") {
          await handleSetInProgress(item, integration);
          results.push({ id: item.id, status: "completed", action: "set_in_progress", shopify_order_status: "in_progress" });
        } else if (item.action_type === "set_ready_for_pickup") {
          await handleSetReadyForPickup(item, integration);
          results.push({ id: item.id, status: "completed", action: "set_ready_for_pickup", shopify_order_status: "ready_for_pickup" });
        } else if (item.action_type === "create_fulfillment") {
          const fulfillmentId = await handleCreateFulfillment(item, integration);
          results.push({ id: item.id, status: "completed", action: "create_fulfillment", fulfillment_id: fulfillmentId, shopify_order_status: "fulfilled" });
        } else if (item.action_type === "update_tracking") {
          await handleUpdateTracking(item, integration);
          results.push({ id: item.id, status: "completed", action: "update_tracking", shopify_order_status: "fulfilled" });
        } else if (item.action_type === "set_in_transit") {
          const fulfillmentId = await handleSetInTransit(item, integration);
          results.push({ id: item.id, status: "completed", action: "set_in_transit", fulfillment_id: fulfillmentId, shopify_order_status: "in_transit" });
        } else if (item.action_type === "set_delivered") {
          const fulfillmentId = await handleSetDelivered(item, integration);
          results.push({ id: item.id, status: "completed", action: "set_delivered", fulfillment_id: fulfillmentId, shopify_order_status: "delivered" });
        } else if (item.action_type === "set_on_hold") {
          await handleSetOnHold(item, integration);
          results.push({ id: item.id, status: "completed", action: "set_on_hold", shopify_order_status: "on_hold" });
        } else if (item.action_type === "release_hold") {
          await handleReleaseHold(item, integration);
          results.push({ id: item.id, status: "completed", action: "release_hold", shopify_order_status: "unfulfilled" });
        } else if (item.action_type === "cancel_fulfillment") {
          await handleCancelFulfillment(item, integration);
          results.push({ id: item.id, status: "completed", action: "cancel_fulfillment", shopify_order_status: "unfulfilled" });
        } else if (item.action_type === "revert_in_progress") {
          await handleRevertInProgress(item, integration);
          results.push({ id: item.id, status: "completed", action: "revert_in_progress", shopify_order_status: "unfulfilled" });
        }

        // Delay de cortesía de 500ms entre llamadas para respetar Rate Limits de Shopify (2 req/s)
        await delay(500);

      } catch (err: any) {
        console.error(`Error procesando item ${item.id} (Orden: ${item.order_id}):`, err.message);

        const errMsg = String(err.message || err);
        const isIpRestriction = /IP restrictions/i.test(errMsg);
        const isForbidden = !isIpRestriction && (errMsg.includes("403") || errMsg.toLowerCase().includes("scope"));
        const maxAttempts = isIpRestriction ? Math.max(item.max_attempts || 5, 10) : (item.max_attempts || 5);
        const newStatus = isForbidden
          ? "needs_reauth"
          : (item.attempts + 1 >= maxAttempts ? "failed" : "pending");

        await supabase
          .from("shopify_fulfillment_queue")
          .update({
            status: newStatus,
            last_error: errMsg,
            updated_at: new Date().toISOString()
          })
          .eq("id", item.id);

        await supabase
          .from("orders")
          .update({
            shopify_fulfillment_status: "error",
            shopify_sync_last_error: errMsg
          })
          .eq("id", item.order_id);

        results.push({ id: item.id, status: newStatus, error: errMsg });
      }
    }

    return new Response(JSON.stringify({ success: true, processed: results.length, results }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });

  } catch (globalErr: any) {
    console.error("Error global en shopify-fulfillment-sync:", globalErr);
    return new Response(JSON.stringify({ error: globalErr.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});


// =============================================================================
// LOGICA DE ACCIONES DE SHOPIFY (FULFILLMENT ORDERS API)
// =============================================================================

/**
 * Pasa la orden a estado nativo "En curso" (IN_PROGRESS) mediante fulfillmentOrderReportProgress (API 2026-04)
 * y agrega el tag visual "Stocka: En Preparación" a la orden en Shopify
 */
async function handleSetInProgress(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;
  let alreadyFulfilled = false;

  // 1. Cambiar estado nativo del FulfillmentOrder a IN_PROGRESS ("En curso") en Shopify
  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    }
  });

  if (!foRes.ok) {
    const errText = await foRes.text();
    const isMissingFoScope =
      foRes.status === 403 &&
      !/IP restrictions/i.test(errText) &&
      Array.isArray(integration.granted_scopes) &&
      !integration.granted_scopes.includes("write_merchant_managed_fulfillment_orders");
    if (!isMissingFoScope) {
      throw new Error(`Shopify API error consultando fulfillment_orders en set_in_progress [HTTP ${foRes.status}]: ${errText}`);
    }
    console.warn(`[SetInProgress] Sin scope de fulfillment_orders para orden ${shopifyOrderId}, continuando con tag.`);
  } else {
    const foData = await foRes.json();
    const fulfillmentOrders = foData.fulfillment_orders || [];
    const openFos = fulfillmentOrders.filter((fo: any) => fo.status === "open");

    if (openFos.length > 0) {
      const progressMutation = `
        mutation fulfillmentOrderReportProgress($id: ID!, $progressReport: FulfillmentOrderReportProgressInput) {
          fulfillmentOrderReportProgress(id: $id, progressReport: $progressReport) {
            fulfillmentOrder { id status }
            userErrors { field message }
          }
        }
      `;
      for (const fo of openFos) {
        const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2026-04/graphql.json`, {
          method: "POST",
          headers: {
            "X-Shopify-Access-Token": token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            query: progressMutation,
            variables: {
              id: `gid://shopify/FulfillmentOrder/${fo.id}`,
              progressReport: {
                reasonNotes: "Pedido en preparación en Stocka WMS"
              }
            }
          })
        });
        if (!gqlRes.ok) {
          const gqlErrText = await gqlRes.text();
          throw new Error(`Shopify GraphQL error en set_in_progress para FO ${fo.id} [HTTP ${gqlRes.status}]: ${gqlErrText}`);
        }
        const gqlData = await gqlRes.json();
        if (Array.isArray(gqlData?.errors) && gqlData.errors.length > 0) {
          throw new Error(`Shopify GraphQL errors en set_in_progress para FO ${fo.id}: ${JSON.stringify(gqlData.errors)}`);
        }
        const userErrors = gqlData?.data?.fulfillmentOrderReportProgress?.userErrors || [];
        if (userErrors.length > 0) {
          console.warn(`[SetInProgress] Aviso GraphQL en FO ${fo.id}:`, JSON.stringify(userErrors));
        } else {
          console.log(`✅ [SetInProgress] FO ${fo.id} de orden ${shopifyOrderId} pasado nativamente a IN_PROGRESS ("En curso").`);
        }
      }
    } else if (fulfillmentOrders.length > 0 && fulfillmentOrders.every((fo: any) => fo.status === "closed")) {
      alreadyFulfilled = true;
    }
  }

  // 2. Obtener tags actuales de la orden para añadir etiqueta visual
  if (!alreadyFulfilled) {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags,fulfillment_status`, {
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json"
      }
    });

    if (!orderRes.ok) {
      const errText = await orderRes.text();
      throw new Error(`Shopify API error consultando orden en set_in_progress [HTTP ${orderRes.status}]: ${errText}`);
    }

    const orderData = await orderRes.json();
    if (orderData.order?.fulfillment_status === "fulfilled") {
      alreadyFulfilled = true;
    } else {
      const currentTags = orderData.order?.tags || "";
      if (!currentTags.includes("Stocka: En Preparación")) {
        const newTags = currentTags ? `${currentTags}, Stocka: En Preparación` : "Stocka: En Preparación";
        const putRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
          method: "PUT",
          headers: {
            "X-Shopify-Access-Token": token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            order: {
              id: shopifyOrderId,
              tags: newTags
            }
          })
        });
        if (!putRes.ok) {
          const putErrText = await putRes.text();
          throw new Error(`Shopify API error actualizando tag en set_in_progress [HTTP ${putRes.status}]: ${putErrText}`);
        }
      }
    }
  }

  // 3. Actualizar estado Shopify en orders y marcar queue como completado
  await supabase
    .from("orders")
    .update({
      shopify_order_status: alreadyFulfilled ? "fulfilled" : "in_progress",
      shopify_status_updated_at: new Date().toISOString(),
      shopify_sync_last_error: null
    })
    .eq("id", item.order_id);

  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "completed",
      last_error: null,
      processed_at: new Date().toISOString()
    })
    .eq("id", item.id);
}

/**
 * Marca un pedido de retiro como "Listo para retirar" (Ready for pickup) en Shopify
 * usando la mutación nativa GraphQL fulfillmentOrderLineItemsPreparedForPickup y etiqueta visual
 */
async function handleSetReadyForPickup(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;
  let alreadyFulfilled = false;

  // 1. Obtener fulfillment_orders abiertos para marcarlos como preparados para retiro
  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    }
  });

  if (!foRes.ok) {
    const errText = await foRes.text();
    const isMissingFoScope =
      foRes.status === 403 &&
      !/IP restrictions/i.test(errText) &&
      Array.isArray(integration.granted_scopes) &&
      !integration.granted_scopes.includes("write_merchant_managed_fulfillment_orders");
    if (!isMissingFoScope) {
      throw new Error(`Shopify API error consultando fulfillment_orders en set_ready_for_pickup [HTTP ${foRes.status}]: ${errText}`);
    }
  } else {
    const foData = await foRes.json();
    const fulfillmentOrders = foData.fulfillment_orders || [];
    const openFulfillmentOrders = fulfillmentOrders.filter((fo: any) =>
      fo.status === "open" || fo.status === "in_progress"
    );

    if (openFulfillmentOrders.length > 0) {
      const lineItemsByFulfillmentOrder = openFulfillmentOrders.map((fo: any) => ({
        fulfillmentOrderId: `gid://shopify/FulfillmentOrder/${fo.id}`
      }));

      const graphqlQuery = `
        mutation fulfillmentOrderLineItemsPreparedForPickup($input: FulfillmentOrderLineItemsPreparedForPickupInput!) {
          fulfillmentOrderLineItemsPreparedForPickup(input: $input) {
            userErrors {
              field
              message
            }
          }
        }
      `;

      const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/graphql.json`, {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": token,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          query: graphqlQuery,
          variables: {
            input: {
              lineItemsByFulfillmentOrder
            }
          }
        })
      });

      if (!gqlRes.ok) {
        const gqlErrText = await gqlRes.text();
        throw new Error(`Shopify GraphQL error en set_ready_for_pickup [HTTP ${gqlRes.status}]: ${gqlErrText}`);
      }
      const gqlData = await gqlRes.json();
      if (Array.isArray(gqlData?.errors) && gqlData.errors.length > 0) {
        throw new Error(`Shopify GraphQL errors en set_ready_for_pickup: ${JSON.stringify(gqlData.errors)}`);
      }
      const userErrors = gqlData?.data?.fulfillmentOrderLineItemsPreparedForPickup?.userErrors || [];
      if (userErrors.length > 0) {
        console.warn(`[ReadyForPickup] Aviso GraphQL en orden ${shopifyOrderId} (posible retiro configurado como tarifa de envío estándar):`, JSON.stringify(userErrors));
      } else {
        console.log(`✅ [ReadyForPickup] Orden ${shopifyOrderId} marcada nativamente como 'Listo para retirar' en Shopify.`);
      }
    } else if (fulfillmentOrders.length > 0 && fulfillmentOrders.every((fo: any) => fo.status === "closed")) {
      alreadyFulfilled = true;
    }
  }

  // 2. Agregar etiqueta visual "Stocka: Listo para Retiro" en la orden de Shopify (si no está ya preparada)
  if (!alreadyFulfilled) {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags,fulfillment_status`, {
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json"
      }
    });

    if (!orderRes.ok) {
      const errText = await orderRes.text();
      throw new Error(`Shopify API error consultando orden en set_ready_for_pickup [HTTP ${orderRes.status}]: ${errText}`);
    }

    const orderData = await orderRes.json();
    if (orderData.order?.fulfillment_status === "fulfilled") {
      alreadyFulfilled = true;
    } else {
      const currentTags = orderData.order?.tags || "";
      if (!currentTags.includes("Stocka: Listo para Retiro")) {
        const newTags = currentTags ? `${currentTags}, Stocka: Listo para Retiro` : "Stocka: Listo para Retiro";
        const putRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
          method: "PUT",
          headers: {
            "X-Shopify-Access-Token": token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            order: {
              id: shopifyOrderId,
              tags: newTags
            }
          })
        });
        if (!putRes.ok) {
          const putErrText = await putRes.text();
          throw new Error(`Shopify API error actualizando tag en set_ready_for_pickup [HTTP ${putRes.status}]: ${putErrText}`);
        }
      }
    }
  }

  // 3. Actualizar estado Shopify en orders y marcar queue como completado
  await supabase
    .from("orders")
    .update({
      shopify_order_status: alreadyFulfilled ? "fulfilled" : "ready_for_pickup",
      shopify_status_updated_at: new Date().toISOString(),
      shopify_sync_last_error: null
    })
    .eq("id", item.order_id);

  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "completed",
      last_error: null,
      processed_at: new Date().toISOString()
    })
    .eq("id", item.id);
}

/**
 * Crea el fulfillment en Shopify con número de seguimiento y link
 */
async function handleCreateFulfillment(item: any, integration: any): Promise<string> {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;

  const cleanTrack = (item.tracking_number || "").trim();
  const isTempAlphaTrack = cleanTrack.startsWith("460") || /^46\d{7,}$/.test(cleanTrack);
  const hasRealTracking = cleanTrack !== "" && cleanTrack.toUpperCase() !== "N/A" && cleanTrack.toUpperCase() !== "NO INFORMADO" && !isTempAlphaTrack;
  const cLower = `${item.courier || ""} ${item.operador || ""}`.toLowerCase();
  const isOptiroute = cLower.includes("optiroute") || cLower.includes("stocka x") || (item.tracking_url && String(item.tracking_url).toLowerCase().includes("optiroute.cl"));
  if (isOptiroute && (item.order_id || hasRealTracking)) {
    item.tracking_url = `https://wms.stocka.cl/seguimiento.html?t=${encodeURIComponent(item.order_id || cleanTrack)}`;
  } else if (hasRealTracking && (cLower.includes("chilexpress") || /chilexpress\.cl\/(seguimiento-envio|tracking-resultado|orden-transporte)|^https?:\/\/(www\.)?chilexpress\.cl\/?$/i.test(String(item.tracking_url || "")))) {
    item.tracking_url = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(cleanTrack)}`;
  }
  const hasTrackUrl = Boolean(item.tracking_url && item.tracking_url.startsWith("http"));

  // 1. Consultar fulfillment orders asociados al pedido
  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    }
  });

  if (!foRes.ok) {
    const errText = await foRes.text();
    throw new Error(`Shopify API error fetching fulfillment_orders (${foRes.status}): ${errText}`);
  }

  const foData = await foRes.json();
  const fulfillmentOrders = foData.fulfillment_orders || [];

  // Si algún fulfillment_order está en 'on_hold', liberarlo primero para poder crear el fulfillment
  const onHoldOrders = fulfillmentOrders.filter((fo: any) => fo.status === "on_hold");
  if (onHoldOrders.length > 0) {
    for (const holdFo of onHoldOrders) {
      try {
        const releaseMutation = `
          mutation fulfillmentOrderReleaseHold($id: ID!) {
            fulfillmentOrderReleaseHold(id: $id) {
              fulfillmentOrder { id status }
              userErrors { field message }
            }
          }
        `;
        await shopifyFetch(`https://${shop}/admin/api/2024-04/graphql.json`, {
          method: "POST",
          headers: {
            "X-Shopify-Access-Token": token,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            query: releaseMutation,
            variables: { id: `gid://shopify/FulfillmentOrder/${holdFo.id}` }
          })
        });
        holdFo.status = "open";
      } catch (relErr) {
        console.warn(`Aviso liberando hold previo a fulfillment en FO ${holdFo.id}:`, relErr);
      }
    }
  }

  // Filtrar fulfillment orders abiertos o en progreso
  const openFulfillmentOrders = fulfillmentOrders.filter((fo: any) => 
    fo.status === "open" || fo.status === "in_progress"
  );

  // Si ya no hay órdenes de fulfillment abiertas, verificar en el endpoint de la orden si ya fue preparada o cancelada
  if (openFulfillmentOrders.length === 0) {
    const hasClosedFo = fulfillmentOrders.some((fo: any) => fo.status === "closed");
    const allCancelledFo = fulfillmentOrders.length > 0 && fulfillmentOrders.every((fo: any) => fo.status === "cancelled");

    let existingFulfillmentId: string | null = null;
    let existingTrackingNumber: string | null = null;
    let isOrderFulfilled = hasClosedFo;
    let isOrderCancelled = allCancelledFo;

    try {
      const ordCheckRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,name,fulfillment_status,cancelled_at,fulfillments`, {
        headers: {
          "X-Shopify-Access-Token": token,
          "Content-Type": "application/json"
        }
      });

      if (ordCheckRes.ok) {
        const ordCheckData = await ordCheckRes.json();
        const ordObj = ordCheckData.order || {};
        const activeFulfillments = (ordObj.fulfillments || []).filter((f: any) => f.status !== "cancelled");
        if (activeFulfillments.length > 0) {
          existingFulfillmentId = String(activeFulfillments[0].id);
          existingTrackingNumber = activeFulfillments[0].tracking_number || null;
          isOrderFulfilled = true;
        } else if (ordObj.fulfillment_status === "fulfilled") {
          isOrderFulfilled = true;
        }
        if (ordObj.cancelled_at) {
          isOrderCancelled = true;
        }
      } else if (ordCheckRes.status === 404) {
        isOrderCancelled = true;
      }
    } catch (checkErr) {
      console.warn(`Aviso verificando estado de orden cerrada ${shopifyOrderId}:`, checkErr);
    }

    if (isOrderFulfilled) {
      const resolvedId = existingFulfillmentId || "already_fulfilled";
      console.log(`La orden ${shopifyOrderId} ya se encontraba preparada en Shopify (fulfillment ID: ${resolvedId})`);

      // Si el fulfillment existente en Shopify no tenía tracking y nosotros sí tenemos tracking real, inyectarlo silenciosamente
      if (existingFulfillmentId && !existingTrackingNumber && (hasRealTracking || hasTrackUrl)) {
        try {
          const companyName = mapCourierToShopify(item.courier, item.operador);
          const trackingInfo: any = {
            number: hasRealTracking ? cleanTrack : "N/A",
            company: companyName
          };
          if (hasTrackUrl) trackingInfo.url = item.tracking_url;
          await shopifyFetch(`https://${shop}/admin/api/2024-04/fulfillments/${existingFulfillmentId}/update_tracking.json`, {
            method: "POST",
            headers: {
              "X-Shopify-Access-Token": token,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              fulfillment: {
                tracking_info: trackingInfo,
                notify_customer: false
              }
            })
          });
        } catch (_) {}
      }

      await supabase.from("orders").update({
        shopify_fulfillment_id: resolvedId,
        shopify_fulfillment_status: "synced",
        shopify_order_status: "fulfilled",
        shopify_status_updated_at: new Date().toISOString(),
        shopify_sync_last_error: null
      }).eq("id", item.order_id);

      await supabase.from("shopify_fulfillment_queue").update({
        status: "completed",
        shopify_fulfillment_id: resolvedId,
        last_error: null,
        processed_at: new Date().toISOString()
      }).eq("id", item.id);

      return resolvedId;
    }

    if (isOrderCancelled) {
      console.log(`La orden ${shopifyOrderId} se encuentra cancelada/eliminada en Shopify.`);
      await supabase.from("orders").update({
        shopify_order_status: "cancelled",
        shopify_fulfillment_status: null,
        shopify_status_updated_at: new Date().toISOString(),
        shopify_sync_last_error: null
      }).eq("id", item.order_id);

      await supabase.from("shopify_fulfillment_queue").update({
        status: "completed",
        last_error: "Pedido cancelado en Shopify",
        processed_at: new Date().toISOString()
      }).eq("id", item.id);

      return "cancelled";
    }

    throw new Error(`No se encontraron fulfillment_orders en estado abierto o en progreso para el pedido ${shopifyOrderId}`);
  }

  // 2. Construir desglose de fulfillment orders
  const lineItemsByFulfillmentOrder = openFulfillmentOrders.map((fo: any) => ({
    fulfillment_order_id: fo.id
  }));

  // 3. Mapear Courier y Tracking Info (omitir tracking_info si aún no tiene tracking real o es pedido de retiro)
  // Si el pedido se está marcando como Preparado al pasar a Pickeado pero aún no tiene tracking real,
  // no enviamos el correo al comprador todavía (se enviará cuando se asigne el tracking o pase a En tránsito)
  let notifyCustomer = integration.notify_customer_on_fulfillment !== false;
  if (typeof item.notify_customer === "boolean") {
    notifyCustomer = item.notify_customer;
  } else if (!hasRealTracking && !hasTrackUrl) {
    try {
      const { data: ordCheck } = await supabase
        .from("orders")
        .select("status, estado_wms, categoria_entrega, agenda")
        .eq("id", item.order_id)
        .maybeSingle();
      const isPickupOrd = String(ordCheck?.categoria_entrega || "").toUpperCase().trim() === "RETIRO" ||
                          String(ordCheck?.agenda || "").toUpperCase().trim() === "RETIRO";
      const wmsSt = String(ordCheck?.estado_wms || ordCheck?.status || "").toLowerCase().trim();
      if (!isPickupOrd && wmsSt === "pickeado") {
        notifyCustomer = false;
      }
    } catch (_) {}
  }

  const fulfillmentObj: any = {
    line_items_by_fulfillment_order: lineItemsByFulfillmentOrder,
    notify_customer: notifyCustomer
  };

  if (hasRealTracking || hasTrackUrl) {
    const companyName = mapCourierToShopify(item.courier, item.operador);
    const trackingInfo: any = {
      number: hasRealTracking ? cleanTrack : "N/A",
      company: companyName
    };
    if (hasTrackUrl) {
      trackingInfo.url = item.tracking_url;
    }
    fulfillmentObj.tracking_info = trackingInfo;
  }

  const fulfillmentPayload = {
    fulfillment: fulfillmentObj
  };

  console.log(`Enviando fulfillment a Shopify para orden ${shopifyOrderId}:`, JSON.stringify(fulfillmentPayload));

  // 4. Crear Fulfillment en Shopify
  const createRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/fulfillments.json`, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(fulfillmentPayload)
  });

  if (!createRes.ok) {
    const createErrText = await createRes.text();
    throw new Error(`Shopify API error creando fulfillment (${createRes.status}): ${createErrText}`);
  }

  const createData = await createRes.json();
  const createdFulfillment = createData.fulfillment;
  const fulfillmentId = (createdFulfillment?.id || "").toString();

  // 5. Actualizar orden en WMS y registro de cola
  await supabase
    .from("orders")
    .update({
      shopify_fulfillment_id: fulfillmentId,
      shopify_fulfillment_status: "synced",
      shopify_order_status: "fulfilled",
      shopify_status_updated_at: new Date().toISOString(),
      shopify_sync_last_error: null
    })
    .eq("id", item.order_id);

  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "completed",
      shopify_fulfillment_id: fulfillmentId,
      last_error: null,
      processed_at: new Date().toISOString()
    })
    .eq("id", item.id);

  console.log(`Fulfillment creado exitosamente en Shopify con ID ${fulfillmentId} para orden ${shopifyOrderId}`);
  return fulfillmentId;
}

/**
 * Actualiza el tracking de un fulfillment ya existente en Shopify
 */
async function handleUpdateTracking(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  let fulfillmentId = item.shopify_fulfillment_id;

  const { data: ordData } = await supabase
    .from("orders")
    .select("shopify_fulfillment_id, shopify_order_status, external_order_number, tracking_number, tracking_url, courier, operador")
    .eq("id", item.order_id)
    .maybeSingle();

  if (!fulfillmentId && ordData?.shopify_fulfillment_id) {
    fulfillmentId = ordData.shopify_fulfillment_id;
  }
  if (ordData) {
    if (!item.tracking_number && ordData.tracking_number) item.tracking_number = ordData.tracking_number;
    if (!item.tracking_url && ordData.tracking_url) item.tracking_url = ordData.tracking_url;
    if (!item.courier && ordData.courier) item.courier = ordData.courier;
    if (!item.operador && ordData.operador) item.operador = ordData.operador;
    item._current_shopify_order_status = ordData.shopify_order_status;
    item._external_order_number = ordData.external_order_number;
  }

  const cleanTrack = String(item.tracking_number || "").trim();
  const isTempAlpha = /^46\d{6,}$/.test(cleanTrack);
  const isOrderRef = Boolean(item._external_order_number && cleanTrack === String(item._external_order_number).trim());
  const isInvalidTrack = !cleanTrack || ["N/A", "S/N", "NO INFORMADO", "NOINFORMADO", "NULL", "-"].includes(cleanTrack.toUpperCase()) || isTempAlpha || isOrderRef;

  if (!fulfillmentId) {
    // Si aún no existe fulfillment_id, delegar a handleCreateFulfillment (que lo crea o recupera)
    await handleCreateFulfillment(item, integration);
    return;
  }

  // Si el tracking es temporal (46...) o inválido, o ya fue sincronizado previamente y no es un envío manual explícito, omitir llamada a Shopify
  if (isInvalidTrack) {
    await supabase
      .from("shopify_fulfillment_queue")
      .update({
        status: "completed",
        shopify_fulfillment_id: fulfillmentId,
        last_error: "Omitido: tracking temporal o inválido para update_tracking",
        processed_at: new Date().toISOString()
      })
      .eq("id", item.id);
    return;
  }

  if (item.notify_customer !== true) {
    const { data: prevSent } = await supabase
      .from("shopify_fulfillment_queue")
      .select("id")
      .eq("order_id", item.order_id)
      .in("action_type", ["create_fulfillment", "update_tracking"])
      .eq("status", "completed")
      .eq("tracking_number", cleanTrack)
      .neq("id", item.id)
      .limit(1);

    if (prevSent && prevSent.length > 0) {
      console.log(`⏭️ [UpdateTracking] Tracking ${cleanTrack} ya había sido enviado a Shopify para orden ${item.shopify_order_id}. Omitiendo re-envío.`);
      await supabase
        .from("shopify_fulfillment_queue")
        .update({
          status: "completed",
          shopify_fulfillment_id: fulfillmentId,
          last_error: null,
          processed_at: new Date().toISOString()
        })
        .eq("id", item.id);
      return;
    }
  }

  const companyName = mapCourierToShopify(item.courier, item.operador);
  // En actualizaciones posteriores de tracking (update_tracking), no re-enviar correos al cliente salvo que se solicite explícitamente de forma manual
  const notifyCustomer = item.notify_customer === true;

  const cLowerUpd = `${item.courier || ""} ${item.operador || ""}`.toLowerCase();
  const isOptirouteUpd = cLowerUpd.includes("optiroute") || cLowerUpd.includes("stocka x") || (item.tracking_url && String(item.tracking_url).toLowerCase().includes("optiroute.cl"));
  if (isOptirouteUpd && (item.order_id || item.tracking_number)) {
    item.tracking_url = `https://wms.stocka.cl/seguimiento.html?t=${encodeURIComponent(item.order_id || item.tracking_number)}`;
  } else if (item.tracking_number && item.tracking_number !== "N/A" && (cLowerUpd.includes("chilexpress") || /chilexpress\.cl\/(seguimiento-envio|tracking-resultado|orden-transporte)|^https?:\/\/(www\.)?chilexpress\.cl\/?$/i.test(String(item.tracking_url || "")))) {
    item.tracking_url = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(String(item.tracking_number).trim())}`;
  }

  const trackingInfo: any = {
    number: item.tracking_number || "N/A",
    company: companyName
  };

  if (item.tracking_url && item.tracking_url.startsWith("http")) {
    trackingInfo.url = item.tracking_url;
  }

  const updatePayload = {
    fulfillment: {
      tracking_info: trackingInfo,
      notify_customer: notifyCustomer
    }
  };

  const updateRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/fulfillments/${fulfillmentId}/update_tracking.json`, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(updatePayload)
  });

  if (!updateRes.ok) {
    const errText = await updateRes.text();
    throw new Error(`Shopify API error actualizando tracking (${updateRes.status}): ${errText}`);
  }

  const preservedStatus = (item._current_shopify_order_status === "in_transit" || item._current_shopify_order_status === "delivered")
    ? item._current_shopify_order_status
    : "fulfilled";

  await supabase
    .from("orders")
    .update({
      shopify_fulfillment_id: fulfillmentId,
      shopify_fulfillment_status: "synced",
      shopify_order_status: preservedStatus,
      shopify_status_updated_at: new Date().toISOString(),
      shopify_sync_last_error: null
    })
    .eq("id", item.order_id);

  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "completed",
      shopify_fulfillment_id: fulfillmentId,
      last_error: null,
      processed_at: new Date().toISOString()
    })
    .eq("id", item.id);

  console.log(`Tracking actualizado con éxito en Shopify para fulfillment ${fulfillmentId}`);
}

/**
 * Registra un evento de envío en Shopify (in_transit o delivered) sobre el Fulfillment de la orden.
 * Si la orden aún no tiene un Fulfillment creado en Shopify, lo crea primero automáticamente.
 */
async function handleSetShipmentEvent(item: any, integration: any, eventStatus: "in_transit" | "delivered") {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;
  let fulfillmentId = item.shopify_fulfillment_id || null;

  const { data: ordData } = await supabase
    .from("orders")
    .select("shopify_fulfillment_id, tracking_number, tracking_url, courier, operador")
    .eq("id", item.order_id)
    .maybeSingle();

  if (!fulfillmentId && ordData?.shopify_fulfillment_id) {
    fulfillmentId = String(ordData.shopify_fulfillment_id);
  }
  if (ordData) {
    if (!item.tracking_number && ordData.tracking_number) item.tracking_number = ordData.tracking_number;
    if (!item.tracking_url && ordData.tracking_url) item.tracking_url = ordData.tracking_url;
    if (!item.courier && ordData.courier) item.courier = ordData.courier;
    if (!item.operador && ordData.operador) item.operador = ordData.operador;
  }

  // Si aún no tenemos fulfillmentId en BD, buscamos en Shopify o lo creamos
  if (!fulfillmentId) {
    fulfillmentId = await handleCreateFulfillment(item, integration);
  }

  if (!fulfillmentId) {
    throw new Error(`No se pudo obtener ni crear un fulfillment_id en Shopify para registrar el evento ${eventStatus} en la orden ${shopifyOrderId}`);
  }

  // Si hay tracking real disponible, aseguramos que el fulfillment tenga el tracking actualizado
  const rawTrack = String(item.tracking_number || "").trim();
  const isTempAlpha = /^46\d{6,}$/.test(rawTrack);
  if (rawTrack && rawTrack !== "S/N" && rawTrack !== "N/A" && !isTempAlpha) {
    try {
      const companyName = mapCourierToShopify(item.courier, item.operador);
      const trackingInfo: any = { number: rawTrack, company: companyName };
      const cLowerEvt = `${item.courier || ""} ${item.operador || ""}`.toLowerCase();
      if (cLowerEvt.includes("chilexpress") || /chilexpress\.cl\/(seguimiento-envio|tracking-resultado|orden-transporte)|^https?:\/\/(www\.)?chilexpress\.cl\/?$/i.test(String(item.tracking_url || ""))) {
        item.tracking_url = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(rawTrack)}`;
      }
      if (item.tracking_url && item.tracking_url.startsWith("http")) {
        trackingInfo.url = item.tracking_url;
      }
      await shopifyFetch(`https://${shop}/admin/api/2024-04/fulfillments/${fulfillmentId}/update_tracking.json`, {
        method: "POST",
        headers: {
          "X-Shopify-Access-Token": token,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          fulfillment: {
            tracking_info: trackingInfo,
            notify_customer: false
          }
        })
      });
    } catch (trackErr: any) {
      console.warn(`Aviso actualizando tracking previo a ${eventStatus} para ${shopifyOrderId}:`, trackErr.message);
    }
  }

  // Crear FulfillmentEvent en Shopify REST API
  const eventUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillments/${fulfillmentId}/events.json`;
  const eventRes = await shopifyFetch(eventUrl, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      event: {
        status: eventStatus
      }
    })
  });

  if (!eventRes.ok) {
    const errText = await eventRes.text();
    // Fallback GraphQL fulfillmentEventCreate por si REST falla en alguna versión
    const gqlStatus = eventStatus === "delivered" ? "DELIVERED" : "IN_TRANSIT";
    const gqlMutation = `
      mutation fulfillmentEventCreate($fulfillmentEvent: FulfillmentEventInput!) {
        fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
          fulfillmentEvent { id status }
          userErrors { field message }
        }
      }
    `;
    const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/graphql.json`, {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query: gqlMutation,
        variables: {
          fulfillmentEvent: {
            fulfillmentId: `gid://shopify/Fulfillment/${fulfillmentId}`,
            status: gqlStatus
          }
        }
      })
    });
    const gqlData = await gqlRes.json().catch(() => ({}));
    const userErrors = gqlData?.data?.fulfillmentEventCreate?.userErrors || [];
    if (!gqlRes.ok || gqlData?.errors || userErrors.length > 0) {
      throw new Error(`Shopify API error creando FulfillmentEvent (${eventStatus}) [HTTP ${eventRes.status}]: ${errText}`);
    }
  }

  const tagToAdd = eventStatus === "delivered" ? "Stocka: Entregado" : "Stocka: En Tránsito";
  const tagsToRemove = eventStatus === "delivered"
    ? ["Stocka: En Preparación", "Stocka: En Espera", "Stocka: Listo para Retiro", "Stocka: En Tránsito"]
    : ["Stocka: En Preparación", "Stocka: En Espera", "Stocka: Listo para Retiro"];
  await updateOrderShopifyTags(shop, token, shopifyOrderId, [tagToAdd], tagsToRemove);

  const nowIso = new Date().toISOString();
  await supabase
    .from("orders")
    .update({
      shopify_fulfillment_id: String(fulfillmentId),
      shopify_fulfillment_status: "synced",
      shopify_order_status: eventStatus,
      shopify_status_updated_at: nowIso,
      shopify_sync_last_error: null
    })
    .eq("id", item.order_id);

  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "completed",
      shopify_fulfillment_id: String(fulfillmentId),
      last_error: null,
      processed_at: nowIso
    })
    .eq("id", item.id);

  console.log(`Orden ${shopifyOrderId} marcada como ${eventStatus.toUpperCase()} en Shopify (fulfillment ${fulfillmentId})`);
}

async function handleSetInTransit(item: any, integration: any) {
  await handleSetShipmentEvent(item, integration, "in_transit");
}

async function handleSetDelivered(item: any, integration: any) {
  await handleSetShipmentEvent(item, integration, "delivered");
}

/**
 * Pone la orden de fulfillment en espera (ON_HOLD) en Shopify mediante GraphQL
 */
async function handleSetOnHold(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;
  const holdReason = item.hold_reason || "OTHER";
  const holdNotes = item.hold_notes || "Retenido en espera desde Stocka WMS";

  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
  });

  if (!foRes.ok) {
    const errText = await foRes.text();
    throw new Error(`Shopify API error fetching fulfillment_orders (${foRes.status}): ${errText}`);
  }

  const foData = await foRes.json();
  const fulfillmentOrders = foData.fulfillment_orders || [];
  const targetFos = fulfillmentOrders.filter((fo: any) => fo.status === "open" || fo.status === "in_progress");

  if (targetFos.length === 0) {
    const alreadyHold = fulfillmentOrders.find((fo: any) => fo.status === "on_hold");
    if (!alreadyHold) {
      throw new Error(`No hay fulfillment_orders abiertos para poner en espera en la orden ${shopifyOrderId}`);
    }
  } else {
    const holdMutation = `
      mutation fulfillmentOrderHold($fulfillmentHold: FulfillmentOrderHoldInput!, $id: ID!) {
        fulfillmentOrderHold(fulfillmentHold: $fulfillmentHold, id: $id) {
          fulfillmentOrder { id status }
          userErrors { field message }
        }
      }
    `;

    for (const fo of targetFos) {
      const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/graphql.json`, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: holdMutation,
          variables: {
            id: `gid://shopify/FulfillmentOrder/${fo.id}`,
            fulfillmentHold: {
              reason: holdReason,
              reasonNotes: holdNotes
            }
          }
        })
      });

      if (gqlRes.ok) {
        const gqlData = await gqlRes.json();
        const userErrors = gqlData?.data?.fulfillmentOrderHold?.userErrors || [];
        if (userErrors.length > 0) {
          throw new Error(`Shopify GraphQL error en fulfillmentOrderHold: ${JSON.stringify(userErrors)}`);
        }
      }
    }
  }

  // Añadir tag visual 'Stocka: En Espera'
  try {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags`, {
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
    });
    if (orderRes.ok) {
      const orderData = await orderRes.json();
      const currentTags = orderData.order?.tags || "";
      if (!currentTags.includes("Stocka: En Espera")) {
        const newTags = currentTags ? `${currentTags}, Stocka: En Espera` : "Stocka: En Espera";
        await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
          method: "PUT",
          headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
          body: JSON.stringify({ order: { id: shopifyOrderId, tags: newTags } })
        });
      }
    }
  } catch (_) {}

  await supabase.from("orders").update({
    shopify_order_status: "on_hold",
    shopify_status_updated_at: new Date().toISOString(),
    shopify_sync_last_error: null
  }).eq("id", item.order_id);

  await supabase.from("shopify_fulfillment_queue").update({
    status: "completed",
    last_error: null,
    processed_at: new Date().toISOString()
  }).eq("id", item.id);
}

/**
 * Libera una orden que estaba en espera (ON_HOLD) en Shopify y la devuelve a No preparado
 */
async function handleReleaseHold(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;

  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
  });

  if (!foRes.ok) {
    const errText = await foRes.text();
    throw new Error(`Shopify API error fetching fulfillment_orders (${foRes.status}): ${errText}`);
  }

  const foData = await foRes.json();
  const fulfillmentOrders = foData.fulfillment_orders || [];
  const holdFos = fulfillmentOrders.filter((fo: any) => fo.status === "on_hold");

  const releaseMutation = `
    mutation fulfillmentOrderReleaseHold($id: ID!) {
      fulfillmentOrderReleaseHold(id: $id) {
        fulfillmentOrder { id status }
        userErrors { field message }
      }
    }
  `;

  for (const fo of holdFos) {
    const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/graphql.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: releaseMutation,
        variables: { id: `gid://shopify/FulfillmentOrder/${fo.id}` }
      })
    });
    if (gqlRes.ok) {
      const gqlData = await gqlRes.json();
      const userErrors = gqlData?.data?.fulfillmentOrderReleaseHold?.userErrors || [];
      if (userErrors.length > 0) {
        throw new Error(`Shopify GraphQL error en fulfillmentOrderReleaseHold: ${JSON.stringify(userErrors)}`);
      }
    }
  }

  // Quitar tag 'Stocka: En Espera'
  try {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags`, {
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
    });
    if (orderRes.ok) {
      const orderData = await orderRes.json();
      const currentTags = String(orderData.order?.tags || "");
      const cleanedTags = currentTags
        .split(",")
        .map((t: string) => t.trim())
        .filter((t: string) => t && t !== "Stocka: En Espera")
        .join(", ");
      await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
        method: "PUT",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ order: { id: shopifyOrderId, tags: cleanedTags } })
      });
    }
  } catch (_) {}

  await supabase.from("orders").update({
    shopify_order_status: "unfulfilled",
    shopify_status_updated_at: new Date().toISOString(),
    shopify_sync_last_error: null
  }).eq("id", item.order_id);

  await supabase.from("shopify_fulfillment_queue").update({
    status: "completed",
    last_error: null,
    processed_at: new Date().toISOString()
  }).eq("id", item.id);
}

/**
 * Cancela un Fulfillment activo en Shopify para revertir el pedido de "Preparado" a "No preparado"
 */
async function handleCancelFulfillment(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;
  let fulfillmentId = item.shopify_fulfillment_id;

  if (!fulfillmentId) {
    const { data: ordData } = await supabase
      .from("orders")
      .select("shopify_fulfillment_id")
      .eq("id", item.order_id)
      .maybeSingle();
    if (ordData?.shopify_fulfillment_id) {
      fulfillmentId = ordData.shopify_fulfillment_id;
    }
  }

  if (!fulfillmentId) {
    // Consultar fulfillments activos directamente en la orden de Shopify
    const ordRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,fulfillments`, {
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
    });
    if (ordRes.ok) {
      const ordJson = await ordRes.json();
      const activeFulfillments = (ordJson.order?.fulfillments || []).filter((f: any) => f.status !== "cancelled");
      if (activeFulfillments.length > 0) {
        fulfillmentId = String(activeFulfillments[0].id);
      }
    }
  }

  if (fulfillmentId) {
    const cancelRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/fulfillments/${fulfillmentId}/cancel.json`, {
      method: "POST",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({})
    });

    if (!cancelRes.ok) {
      const errText = await cancelRes.text();
      throw new Error(`Shopify API error cancelando fulfillment ${fulfillmentId} (${cancelRes.status}): ${errText}`);
    }
  }

  // Limpiar tags de Stocka en la orden
  try {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags`, {
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
    });
    if (orderRes.ok) {
      const orderData = await orderRes.json();
      const currentTags = String(orderData.order?.tags || "");
      const cleanedTags = currentTags
        .split(",")
        .map((t: string) => t.trim())
        .filter((t: string) => t && !["Stocka: En Preparación", "Stocka: Listo para Retiro", "Stocka: En Espera"].includes(t))
        .join(", ");
      await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
        method: "PUT",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({ order: { id: shopifyOrderId, tags: cleanedTags } })
      });
    }
  } catch (_) {}

  await supabase.from("orders").update({
    shopify_fulfillment_id: null,
    shopify_fulfillment_status: null,
    shopify_order_status: "unfulfilled",
    shopify_status_updated_at: new Date().toISOString(),
    shopify_sync_last_error: null
  }).eq("id", item.order_id);

  await supabase.from("shopify_fulfillment_queue").update({
    status: "completed",
    last_error: null,
    processed_at: new Date().toISOString()
  }).eq("id", item.id);
}

/**
 * Revierte un pedido que estaba en "En curso" o "Listo para retirar" de vuelta a "No preparado" (OPEN)
 */
async function handleRevertInProgress(item: any, integration: any) {
  const shop = integration.shop_url;
  const token = integration.access_token;
  const shopifyOrderId = item.shopify_order_id;

  // 1. Revertir FulfillmentOrders de IN_PROGRESS a OPEN usando fulfillmentOrderOpen (API 2026-04)
  const foUrl = `https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`;
  const foRes = await shopifyFetch(foUrl, {
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
  });
  if (!foRes.ok) {
    const errText = await foRes.text();
    const isMissingFoScope =
      foRes.status === 403 &&
      !/IP restrictions/i.test(errText) &&
      Array.isArray(integration.granted_scopes) &&
      !integration.granted_scopes.includes("write_merchant_managed_fulfillment_orders");
    if (!isMissingFoScope) {
      throw new Error(`Shopify API error consultando fulfillment_orders en revert_in_progress [HTTP ${foRes.status}]: ${errText}`);
    }
  } else {
    const foData = await foRes.json();
    const inProgressFos = (foData.fulfillment_orders || []).filter((fo: any) => fo.status === "in_progress");
    const openMutation = `
      mutation fulfillmentOrderOpen($id: ID!) {
        fulfillmentOrderOpen(id: $id) {
          fulfillmentOrder { id status }
          userErrors { field message }
        }
      }
    `;
    for (const fo of inProgressFos) {
      const gqlRes = await shopifyFetch(`https://${shop}/admin/api/2026-04/graphql.json`, {
        method: "POST",
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
        body: JSON.stringify({
          query: openMutation,
          variables: { id: `gid://shopify/FulfillmentOrder/${fo.id}` }
        })
      });
      if (!gqlRes.ok) {
        const gqlErrText = await gqlRes.text();
        throw new Error(`Shopify GraphQL error en revert_in_progress para FO ${fo.id} [HTTP ${gqlRes.status}]: ${gqlErrText}`);
      }
      const gqlData = await gqlRes.json();
      if (Array.isArray(gqlData?.errors) && gqlData.errors.length > 0) {
        throw new Error(`Shopify GraphQL errors en revert_in_progress para FO ${fo.id}: ${JSON.stringify(gqlData.errors)}`);
      }
    }
  }

  // 2. Limpiar tags visuales en la orden
  const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags`, {
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
  });
  if (!orderRes.ok) {
    const errText = await orderRes.text();
    throw new Error(`Shopify API error consultando orden en revert_in_progress [HTTP ${orderRes.status}]: ${errText}`);
  }
  const orderData = await orderRes.json();
  const currentTags = String(orderData.order?.tags || "");
  const cleanedTags = currentTags
    .split(",")
    .map((t: string) => t.trim())
    .filter((t: string) => t && !["Stocka: En Preparación", "Stocka: Listo para Retiro", "Stocka: En Espera"].includes(t))
    .join(", ");
  const putRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
    method: "PUT",
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ order: { id: shopifyOrderId, tags: cleanedTags } })
  });
  if (!putRes.ok) {
    const putErrText = await putRes.text();
    throw new Error(`Shopify API error limpiando tags en revert_in_progress [HTTP ${putRes.status}]: ${putErrText}`);
  }

  await supabase.from("orders").update({
    shopify_order_status: "unfulfilled",
    shopify_status_updated_at: new Date().toISOString(),
    shopify_sync_last_error: null
  }).eq("id", item.order_id);

  await supabase.from("shopify_fulfillment_queue").update({
    status: "completed",
    last_error: null,
    processed_at: new Date().toISOString()
  }).eq("id", item.id);
}

/**
 * Consulta en vivo en Shopify el estado real del pedido y sus FulfillmentOrders y actualiza la tabla orders
 */
async function handleFetchLiveShopifyStatus(orderId: string) {
  const { data: ord, error: ordErr } = await supabase
    .from("orders")
    .select("id, comercio, raw_shopify_data, shopify_order_status, shopify_fulfillment_id, shopify_fulfillment_order_id")
    .eq("id", orderId)
    .single();

  if (ordErr || !ord) {
    throw new Error("No se encontró el pedido en el WMS.");
  }

  const shopifyOrderId = ord.raw_shopify_data?.id ? String(ord.raw_shopify_data.id) : null;
  if (!shopifyOrderId) {
    throw new Error("El pedido no posee un ID de orden de Shopify en raw_shopify_data.");
  }

  const { data: integration } = await supabase
    .from("merchant_integrations")
    .select("*")
    .eq("platform", "Shopify")
    .eq("comercio", ord.comercio)
    .eq("is_active", true)
    .maybeSingle();

  if (!integration) {
    throw new Error(`No hay integración activa de Shopify para ${ord.comercio}.`);
  }

  const token = await getValidShopifyToken(integration);
  const shop = integration.shop_url;
  const scopes = Array.isArray(integration.granted_scopes) ? integration.granted_scopes : [];
  const hasFoScope = scopes.includes("write_fulfillments") && scopes.includes("write_merchant_managed_fulfillment_orders");

  // 1. Consultar la orden en Shopify
  const ordRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,name,fulfillment_status,cancelled_at,tags,fulfillments`, {
    headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
  });

  if (!ordRes.ok) {
    const errTxt = await ordRes.text();
    throw new Error(`Error consultando orden en Shopify (${ordRes.status}): ${errTxt}`);
  }

  const ordJson = await ordRes.json();
  const shopifyOrder = ordJson.order || {};
  const activeFulfillments = (shopifyOrder.fulfillments || []).filter((f: any) => f.status !== "cancelled");
  let resolvedFulfillmentId = activeFulfillments.length > 0 ? String(activeFulfillments[0].id) : null;
  let resolvedFoId = ord.shopify_fulfillment_order_id || null;
  let foStatuses: string[] = [];

  // 2. Consultar fulfillment_orders si tiene permisos
  if (hasFoScope) {
    try {
      const foRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}/fulfillment_orders.json`, {
        headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
      });
      if (foRes.ok) {
        const foData = await foRes.json();
        const fos = foData.fulfillment_orders || [];
        foStatuses = fos.map((f: any) => String(f.status || "").toLowerCase());
        const activeFo = fos.find((f: any) => f.status === "open" || f.status === "in_progress" || f.status === "on_hold") || fos[0];
        if (activeFo) {
          resolvedFoId = String(activeFo.id);
        }
      }
    } catch (_) {}
  }

  // 3. Determinar estado exacto
  let liveStatus = "unfulfilled";
  const tags = String(shopifyOrder.tags || "");
  const primaryShipmentStatus = activeFulfillments.length > 0
    ? String(activeFulfillments[0].shipment_status || "").toLowerCase()
    : "";

  if (shopifyOrder.cancelled_at) {
    liveStatus = "cancelled";
  } else if (shopifyOrder.fulfillment_status === "fulfilled" || activeFulfillments.length > 0) {
    if (primaryShipmentStatus === "delivered" || tags.includes("Stocka: Entregado")) {
      liveStatus = "delivered";
    } else if (
      ["in_transit", "out_for_delivery", "attempted_delivery", "ready_for_pickup"].includes(primaryShipmentStatus) ||
      tags.includes("Stocka: En Tránsito")
    ) {
      liveStatus = "in_transit";
    } else {
      liveStatus = "fulfilled";
    }
  } else if (shopifyOrder.fulfillment_status === "partial") {
    liveStatus = "partial";
  } else if (foStatuses.includes("on_hold") || tags.includes("Stocka: En Espera")) {
    liveStatus = "on_hold";
  } else if (tags.includes("Stocka: Listo para Retiro") || ord.shopify_order_status === "ready_for_pickup") {
    liveStatus = "ready_for_pickup";
  } else if (foStatuses.includes("in_progress") || tags.includes("Stocka: En Preparación")) {
    liveStatus = "in_progress";
  }

  const nowIso = new Date().toISOString();
  await supabase
    .from("orders")
    .update({
      shopify_order_status: liveStatus,
      shopify_fulfillment_id: resolvedFulfillmentId,
      shopify_fulfillment_order_id: resolvedFoId,
      shopify_fulfillment_status: ["fulfilled", "in_transit", "delivered"].includes(liveStatus) ? "synced" : null,
      shopify_status_updated_at: nowIso
    })
    .eq("id", ord.id);

  return {
    success: true,
    order_id: ord.id,
    shopify_order_id: shopifyOrderId,
    shopify_order_status: liveStatus,
    shopify_fulfillment_id: resolvedFulfillmentId,
    shopify_fulfillment_order_id: resolvedFoId,
    shopify_status_updated_at: nowIso,
    has_fo_scope: hasFoScope,
    tags
  };
}


// =============================================================================
// FUNCIONES AUXILIARES
// =============================================================================

async function shopifyFetch(url: string, options: RequestInit = {}, maxRetries = 4): Promise<Response> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, options);
    if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
      if (attempt < maxRetries) {
        const retryAfterHeader = res.headers.get("Retry-After");
        const retryWaitMs = retryAfterHeader ? Math.ceil(parseFloat(retryAfterHeader) * 1000) : (1400 * attempt);
        console.warn(`[Shopify Rate Limit/Retry] HTTP ${res.status} en ${url}. Reintentando en ${retryWaitMs}ms (intento ${attempt}/${maxRetries})...`);
        await delay(Math.max(retryWaitMs, 1000));
        continue;
      }
    }
    return res;
  }
  return fetch(url, options);
}

async function updateOrderShopifyTags(shop: string, token: string, shopifyOrderId: string, tagsToAdd: string[] = [], tagsToRemove: string[] = []) {
  try {
    const orderRes = await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json?fields=id,tags`, {
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" }
    });
    if (!orderRes.ok) return;
    const orderData = await orderRes.json();
    const currentTags = String(orderData.order?.tags || "")
      .split(",")
      .map((t: string) => t.trim())
      .filter((t: string) => t && !tagsToRemove.includes(t));
    for (const tag of tagsToAdd) {
      if (tag && !currentTags.includes(tag)) currentTags.push(tag);
    }
    await shopifyFetch(`https://${shop}/admin/api/2024-04/orders/${shopifyOrderId}.json`, {
      method: "PUT",
      headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ order: { id: shopifyOrderId, tags: currentTags.join(", ") } })
    });
  } catch (err) {
    console.warn(`Aviso actualizando tags en Shopify para orden ${shopifyOrderId}:`, err);
  }
}

function mapCourierToShopify(courier: string, operador: string): string {
  const raw = `${courier || ""} ${operador || ""}`.toUpperCase();
  if (raw.includes("CHILEXPRESS")) return "Chilexpress";
  if (raw.includes("STARKEN")) return "Starken";
  if (raw.includes("BLUEXPRESS") || raw.includes("BLUE EXPRESS") || raw.includes("BLUE")) return "Blue Express";
  if (raw.includes("CORREOS")) return "Correos de Chile";
  if (raw.includes("RECIBELO") || raw.includes("RECÍBELO")) return "Recíbelo";
  if (raw.includes("SAMEDAY")) return "Sameday";
  if (raw.includes("LIGHTDATA") || raw.includes("ALPHA")) return "LightData";
  if (raw.includes("ENVIAME") || raw.includes("ENVÍAME")) return "Envíame";
  if (raw.includes("STOCKA") || raw.includes("CARRIER EXTERNO")) return "Stocka Logistics";
  return courier && courier.trim() ? courier.trim() : "Other";
}

async function markQueueNeedsReauth(queueId: string, orderId: string, reason: string) {
  await supabase
    .from("shopify_fulfillment_queue")
    .update({
      status: "needs_reauth",
      last_error: reason,
      updated_at: new Date().toISOString()
    })
    .eq("id", queueId);

  await supabase
    .from("orders")
    .update({
      shopify_fulfillment_status: "error",
      shopify_sync_last_error: reason
    })
    .eq("id", orderId);
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function getValidShopifyToken(integration: any, forceRefresh = false): Promise<string> {
  if (!integration.refresh_token) {
    return integration.access_token;
  }

  const shopKey = integration.shop_url;
  const cached = tokenCache.get(shopKey);
  const now = Date.now();

  if (!forceRefresh && cached && now < (cached.expiresAt - 5 * 60 * 1000)) {
    return cached.token;
  }

  const clientSecret = shopifyClientSecret || integration.webhook_secret;
  if (!clientSecret) {
    return integration.access_token;
  }

  const tokenUrl = `https://${integration.shop_url}/admin/oauth/access_token`;
  try {
    const params = new URLSearchParams({
      client_id: shopifyClientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: integration.refresh_token
    });

    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json"
      },
      body: params.toString()
    });

    if (!res.ok) {
      const errorText = await res.text();
      console.error(`[Shopify Sync] Error renovando token: ${res.status} - ${errorText}`);
      return integration.access_token;
    }

    const data = await res.json();
    console.log(`[Shopify Sync] Token renovado con éxito para ${integration.shop_url}. Expira en ${data.expires_in}s.`);

    const expiresInSec = Number(data.expires_in) || 3600;
    tokenCache.set(shopKey, {
      token: data.access_token,
      expiresAt: Date.now() + expiresInSec * 1000
    });

    integration.access_token = data.access_token;
    if (data.refresh_token) {
      integration.refresh_token = data.refresh_token;
    }

    await supabase
      .from("merchant_integrations")
      .update({
        access_token: data.access_token,
        refresh_token: data.refresh_token || integration.refresh_token,
        last_sync_at: new Date().toISOString()
      })
      .eq("id", integration.id);

    return data.access_token;
  } catch (err: any) {
    console.error("[Shopify Sync] Excepción renovando token:", err.message);
    return integration.access_token;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleDailyVerificationReport(recipientEmail: string, sendEmail: boolean = true) {
  const patchDeployedAt = "2026-11-11T14:30:00.000Z"; // 11:30 AM Chile
  const nowIso = new Date().toISOString();

  // 1. Verificar pedido GLS28406 específicamente
  const { data: glsOrder } = await supabase
    .from("orders")
    .select("id, external_order_number, status, estado_wms, tracking_number, courier, operador, lightdata_status, shopify_order_status")
    .eq("id", "a21a72a9-9a9f-46a5-88ab-96d415129acc")
    .maybeSingle();

  const { data: glsQueueAfterPatch } = await supabase
    .from("shopify_fulfillment_queue")
    .select("id, action_type, tracking_number, status, created_at")
    .eq("order_id", "a21a72a9-9a9f-46a5-88ab-96d415129acc")
    .gte("created_at", patchDeployedAt);

  // 2. Verificar todos los eventos encolados después del parche (11:30 AM Chile)
  const { data: postPatchQueue } = await supabase
    .from("shopify_fulfillment_queue")
    .select("id, order_id, comercio, shopify_order_id, action_type, tracking_number, courier, status, last_error, created_at, processed_at")
    .gte("created_at", patchDeployedAt)
    .order("created_at", { ascending: false });

  const items = postPatchQueue || [];
  const updateTrackingByOrder: Record<string, number> = {};
  const actionCounts: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};

  for (const row of items) {
    actionCounts[row.action_type] = (actionCounts[row.action_type] || 0) + 1;
    statusCounts[row.status] = (statusCounts[row.status] || 0) + 1;
    if (row.action_type === "update_tracking") {
      updateTrackingByOrder[row.order_id] = (updateTrackingByOrder[row.order_id] || 0) + 1;
    }
  }

  const repeatedUpdateTrackingOrders = Object.entries(updateTrackingByOrder).filter(([_, count]) => count > 1);

  // 3. Verificar comercios con bidirección activa
  const { data: activeIntegrations } = await supabase
    .from("merchant_integrations")
    .select("comercio, shop_url, is_active, sync_tracking_enabled, sync_intermediate_statuses, granted_scopes, last_sync_at")
    .eq("platform", "Shopify")
    .eq("is_active", true)
    .eq("sync_tracking_enabled", true)
    .order("comercio", { ascending: true });

  const glsNewEventsCount = (glsQueueAfterPatch || []).length;
  const isHealthy = glsNewEventsCount === 0 && repeatedUpdateTrackingOrders.length === 0;

  const clTimeStr = new Date().toLocaleString("es-CL", { timeZone: "America/Santiago" });
  const subject = isHealthy
    ? `✅ [Verificación 21:00 hrs] Sincronización Shopify & Anti-Duplicados OK (${clTimeStr})`
    : `⚠️ [Verificación 21:00 hrs] Alerta en Auditoría de Sincronización Shopify (${clTimeStr})`;

  const merchantsRowsHtml = (activeIntegrations || []).map((m: any) => {
    const scopes = Array.isArray(m.granted_scopes) ? m.granted_scopes : [];
    const hasFullPerms = scopes.includes("write_fulfillments") && scopes.includes("write_merchant_managed_fulfillment_orders");
    return `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;">${m.comercio}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;color:#475569;">${m.shop_url}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">
          <span style="background:${hasFullPerms ? "#d1fae5" : "#fef3c7"};color:${hasFullPerms ? "#065f46" : "#92400e"};padding:2px 8px;border-radius:999px;font-size:12px;font-weight:700;">
            ${hasFullPerms ? "ACTIVA (Permisos OK)" : "Permisos Pendientes"}
          </span>
        </td>
      </tr>
    `;
  }).join("");

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 680px; margin: 0 auto; color: #1e293b; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden;">
      <div style="background: ${isHealthy ? "#059669" : "#d97706"}; color: #ffffff; padding: 20px 24px;">
        <h2 style="margin: 0; font-size: 18px;">Informe de Verificación Nocturna · Sincronización Bidireccional Shopify</h2>
        <p style="margin: 6px 0 0 0; font-size: 13px; opacity: 0.9;">Fecha y hora de revisión: ${clTimeStr} (Chile)</p>
      </div>

      <div style="padding: 20px 24px;">
        <div style="background: ${isHealthy ? "#ecfdf5" : "#fffbeb"}; border: 1px solid ${isHealthy ? "#6ee7b7" : "#fde68a"}; border-radius: 8px; padding: 14px 16px; margin-bottom: 18px;">
          <strong style="color: ${isHealthy ? "#065f46" : "#92400e"}; font-size: 14px;">
            ${isHealthy
              ? "✅ Todo operando con normalidad: 0 envíos duplicados de tracking y 0 correos repetidos detectados desde la aplicación del parche."
              : "⚠️ Se detectaron observaciones que requieren revisión en la cola de Shopify."}
          </strong>
        </div>

        <h3 style="font-size: 15px; margin: 0 0 10px 0; color: #0f172a;">1. Estado del Caso Testigo: Pedido GLS28406 (JOYAS GLOSS)</h3>
        <ul style="font-size: 13.5px; line-height: 1.6; margin: 0 0 18px 0; padding-left: 20px;">
          <li><strong>Estado actual en WMS / Transporte:</strong> ${glsOrder?.estado_wms || glsOrder?.status || "-"} / Lightdata: <code>${glsOrder?.lightdata_status || "-"}</code></li>
          <li><strong>Tracking fijado sin oscilación:</strong> <code>${glsOrder?.tracking_number || "-"}</code> (${glsOrder?.courier || "-"})</li>
          <li><strong>Estado Shopify en BD:</strong> <code>${glsOrder?.shopify_order_status || "-"}</code></li>
          <li><strong>Nuevos eventos/correos disparados tras el parche (11:30 hrs):</strong> <strong style="color:${glsNewEventsCount === 0 ? "#059669" : "#dc2626"};">${glsNewEventsCount} eventos</strong></li>
        </ul>

        <h3 style="font-size: 15px; margin: 0 0 10px 0; color: #0f172a;">2. Auditoría Global de Cola Shopify (Post-Parche 11:30 hrs → ${clTimeStr})</h3>
        <ul style="font-size: 13.5px; line-height: 1.6; margin: 0 0 18px 0; padding-left: 20px;">
          <li><strong>Total de eventos procesados en la cola:</strong> ${items.length}</li>
          <li><strong>Pedidos con <code>update_tracking</code> repetido (ping-pong):</strong> <strong style="color:${repeatedUpdateTrackingOrders.length === 0 ? "#059669" : "#dc2626"};">${repeatedUpdateTrackingOrders.length} pedidos</strong></li>
          <li><strong>Desglose por tipo de acción:</strong>
            <ul>
              <li>En curso (<code>set_in_progress</code>): ${actionCounts["set_in_progress"] || 0}</li>
              <li>Preparado (<code>create_fulfillment</code>): ${actionCounts["create_fulfillment"] || 0}</li>
              <li>Listo para retiro (<code>set_ready_for_pickup</code>): ${actionCounts["set_ready_for_pickup"] || 0}</li>
              <li>En tránsito (<code>set_in_transit</code>): ${actionCounts["set_in_transit"] || 0}</li>
              <li>Entregado (<code>set_delivered</code>): ${actionCounts["set_delivered"] || 0}</li>
              <li>Actualización de tracking (<code>update_tracking</code>): ${actionCounts["update_tracking"] || 0}</li>
            </ul>
          </li>
          <li><strong>Desglose por estado de ejecución:</strong> Completados: ${statusCounts["completed"] || 0} · Pendientes: ${statusCounts["pending"] || 0} · Con error: ${statusCounts["failed"] || 0}</li>
        </ul>

        <h3 style="font-size: 15px; margin: 0 0 10px 0; color: #0f172a;">3. Comercios con Bidirección Shopify Activa</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 12px;">
          <thead>
            <tr style="background: #f8fafc; text-align: left;">
              <th style="padding: 8px 12px; border-bottom: 1px solid #cbd5e1;">Comercio</th>
              <th style="padding: 8px 12px; border-bottom: 1px solid #cbd5e1;">Tienda Shopify</th>
              <th style="padding: 8px 12px; border-bottom: 1px solid #cbd5e1;">Estado Bidirección</th>
            </tr>
          </thead>
          <tbody>
            ${merchantsRowsHtml}
          </tbody>
        </table>
      </div>

      <div style="background: #f8fafc; padding: 12px 24px; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
        Reporte generado automáticamente por el Guardián de Sincronización de Stocka WMS.
      </div>
    </div>
  `;

  let emailSent = false;
  let emailError: string | null = null;
  const brevoApiKey = Deno.env.get("BREVO_API_KEY") ?? "";

  if (sendEmail && brevoApiKey) {
    try {
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "accept": "application/json",
          "api-key": brevoApiKey,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          sender: { name: "Guardián WMS STOCKA", email: "no-reply@stocka.cl" },
          to: [{ email: recipientEmail, name: "Equipo Stocka" }],
          subject,
          htmlContent
        })
      });
      if (res.ok) {
        emailSent = true;
      } else {
        emailError = await res.text();
      }
    } catch (e: any) {
      emailError = e.message;
    }
  } else if (sendEmail && !brevoApiKey) {
    emailError = "BREVO_API_KEY no configurada en entorno de Edge Function";
  }

  return {
    success: true,
    checked_at: nowIso,
    is_healthy: isHealthy,
    gls28406: {
      order: glsOrder,
      new_events_since_patch: glsNewEventsCount
    },
    stats_since_patch: {
      total_events: items.length,
      repeated_update_tracking_orders: repeatedUpdateTrackingOrders.length,
      action_counts: actionCounts,
      status_counts: statusCounts
    },
    email_sent: emailSent,
    recipient: recipientEmail,
    email_error: emailError
  };
}
