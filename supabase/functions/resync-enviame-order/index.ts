import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const API_KEY = Deno.env.get("ENVIAME_API_KEY") ?? "";

const supabase = createClient(supabaseUrl, supabaseServiceKey);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Mapeo estandarizado de Courier a Operador WMS STOCKA
function mapCourierToOperador(courier: string | null | undefined): string {
  if (!courier) return "STOCKA";
  const cUpper = String(courier).trim().toUpperCase();
  if (cUpper.includes("STARKEN")) return "STARKEN";
  if (cUpper.includes("BLUEXPRESS") || cUpper.includes("BLUE EXPRESS") || cUpper.includes("BLUE")) return "BLUEXPRESS";
  if (cUpper.includes("CHILEXPRESS")) return "CHILEXPRESS";
  if (cUpper.includes("ALPHA") || cUpper.includes("LIGHTDATA")) return "ALPHA";
  if (cUpper.includes("FALABELLA")) return "FALABELLA";
  if (cUpper.includes("MERCADO")) return "MERCADOLIBRE";
  if (cUpper.includes("PARIS")) return "PARIS";
  if (cUpper.includes("RIPLEY")) return "RIPLEY";
  if (cUpper.includes("WALMART")) return "WALMART";
  if (cUpper.includes("RECIBELO") || cUpper.includes("RECÍBELO") || cUpper.includes("WELIVERY") || cUpper.includes("WOODELIVERY") || cUpper.includes("WODELY")) {
    return "STOCKA X";
  }
  return cUpper;
}

// Mapeo a estado global (DESPACHADO, SIN MOVIMIENTO, ALERTA)
function mapStatusToGlobal(statusName: string | null | undefined): string {
  if (!statusName) return "SIN MOVIMIENTO";
  const s = String(statusName).trim().toLowerCase();
  if (s.includes("rechazado por courier")) {
    return "SIN MOVIMIENTO";
  }
  if (
    /(devoluci[oó]n|devuelto|returned|return_delivered|entregado al remitente|entregado en origen|devuelto a origen|retorno a origen)/i.test(s) ||
    /(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|failed_delivery|delivery_failed|attempted_delivery)/i.test(s) ||
    /(requiere soluci[oó]n|pendiente - requiere|retenid|excepci[oó]n|siniestr|extraviad|allegedly_lost|da[nñ]ad|averiad|expirad|no hay quien reciba|sin moradores|domicilio cerrado|fallid|failed|cancel|anula|rechazad)/i.test(s)
  ) {
    return "ALERTA";
  }
  if (s.includes("transito") || s.includes("tránsito") || s.includes("ruta") || s.includes("reparto") || s.includes("camino") || s.includes("planta") || s.includes("admitid") || s.includes("disponible para retiro") || s.includes("cambio de direcci") || s.includes("cambió de direcci") || (s.includes("retirado por courier") && !s.includes("no retirado")) || s.includes("entregad") || s.includes("delivered")) {
    return "DESPACHADO";
  }
  return "SIN MOVIMIENTO";
}

function cleanValue(v: any): string | null {
  if (!v) return null;
  const str = String(v).trim();
  if (!str || /^(no informado|noinformado|null|undefined|n\/a|-|sin informaci[oó]n)$/i.test(str)) {
    return null;
  }
  return str;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // 1. Validar autenticación JWT o Service Role (VULN-18)
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "No autorizado: Falta cabecera Authorization" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    let isServiceOrAdmin = false;
    let allowedComercios: string[] = [];

    if (supabaseServiceKey && token === supabaseServiceKey.trim()) {
      isServiceOrAdmin = true;
    } else {
      const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
      if (authErr || !user) {
        return new Response(JSON.stringify({ error: "No autorizado: Token inválido o expirado" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const { data: profile } = await supabase
        .from("profiles")
        .select("role, comercio")
        .eq("id", user.id)
        .maybeSingle();

      if (!profile) {
        return new Response(JSON.stringify({ error: "No autorizado: Perfil no encontrado" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const userComercioRaw = String(profile.comercio || "").trim();
      if (profile.role === "admin" || userComercioRaw.toLowerCase() === "all") {
        isServiceOrAdmin = true;
      } else {
        allowedComercios = userComercioRaw
          .split(",")
          .map((c: string) => c.trim().toLowerCase())
          .filter(Boolean);
      }
    }

    if (!API_KEY) {
      return new Response(JSON.stringify({ error: "ENVIAME_API_KEY no está configurada en los secretos del servidor" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const body = await req.json().catch(() => ({}));
    const orderId = body.order_id || body.orderId;
    let deliveryId = body.delivery_id || body.deliveryId;
    const requestedComercio = body.comercio ? String(body.comercio).trim() : null;

    if (!orderId && !deliveryId) {
      return new Response(JSON.stringify({ error: "Se requiere 'order_id' o 'delivery_id'" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Los usuarios no administradores siempre deben proporcionar un order_id perteneciente a su comercio
    if (!isServiceOrAdmin && !orderId) {
      return new Response(JSON.stringify({ error: "Se requiere 'order_id' para usuarios de comercio" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    let targetOrder: any = null;

    if (orderId) {
      const rawOrderStr = String(orderId).trim();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawOrderStr);
      let q = supabase.from("orders").select("id, estado_wms, external_order_number, tracking_number, tracking_url, courier, operador, label_url, enviame_delivery_id, comercio, categoria_entrega, raw_shopify_data");
      if (isUuid) {
        q = q.eq("id", rawOrderStr);
      } else {
        // Sanitizar contra inyección de filtros PostgREST (eliminar comas, paréntesis, puntos y comodines)
        const safeOrderId = rawOrderStr.replace(/[,().*"'\\]/g, "").slice(0, 80);
        if (!safeOrderId) {
          return new Response(JSON.stringify({ error: "Formato de 'order_id' inválido" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        q = q.or(`external_order_number.eq.${safeOrderId},external_order_number.eq.#${safeOrderId},enviame_delivery_id.eq.${safeOrderId}`);
      }
      const { data: oList } = await q.limit(1);
      if (oList && oList.length > 0) {
        targetOrder = oList[0];
      }
    }

    if (targetOrder && ["Entregado", "Listo para retiro"].includes(String(targetOrder.estado_wms || "").trim())) {
      return new Response(JSON.stringify({
        error: `Este pedido ya se encuentra finalizado en estado '${targetOrder.estado_wms}'; no requiere nuevas consultas externas.`
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (targetOrder && String(targetOrder.categoria_entrega || "").toUpperCase().trim() === "RETIRO") {
      return new Response(JSON.stringify({
        error: "Los pedidos con categoría RETIRO tienen bloqueada la asignación de courier o tracking desde Envíame."
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (!isServiceOrAdmin) {
      if (!targetOrder || !targetOrder.comercio || !allowedComercios.includes(String(targetOrder.comercio).trim().toLowerCase())) {
        return new Response(JSON.stringify({ error: "No tienes permisos sobre el comercio de este pedido" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
    }

    const orderComercio = targetOrder?.comercio || requestedComercio;
    let expectedEnviameId: string | null = null;
    let comercioSigla: string | null = null;

    if (orderComercio) {
      const { data: cConfig } = await supabase
        .from("comercios_adicional_config")
        .select("comercio, enviame_id")
        .ilike("comercio", orderComercio)
        .maybeSingle();

      if (cConfig?.enviame_id) {
        expectedEnviameId = String(cConfig.enviame_id).trim();
      }

      const { data: vCom } = await supabase
        .from("v_comercios_config")
        .select("sigla")
        .ilike("nombre", orderComercio)
        .maybeSingle();
      if (vCom?.sigla) comercioSigla = String(vCom.sigla).trim().toUpperCase();
    }

    // Resolver deliveryId
    if (!deliveryId && targetOrder?.enviame_delivery_id) {
      deliveryId = targetOrder.enviame_delivery_id;
    }

    if (!deliveryId && targetOrder?.external_order_number) {
      const extNum = String(targetOrder.external_order_number);
      let cleanNum = extNum.replace(/^#+/, "");
      if (comercioSigla) {
        cleanNum = cleanNum.replace(new RegExp(`^${comercioSigla}[#\\-_]?`, "i"), "");
      }
      cleanNum = cleanNum.replace(/^[A-Za-z]{2,5}/, "");

      const candidateNumbers = [
        extNum,
        `#${cleanNum}`,
        cleanNum,
        comercioSigla ? `${comercioSigla}#${cleanNum}` : null,
        comercioSigla ? `${comercioSigla}${cleanNum}` : null
      ].filter(Boolean);

      let shipQ = supabase
        .from("enviame_shipments")
        .select("id, seller_name, raw_payload")
        .in("order_id", candidateNumbers)
        .order("created_at", { ascending: false });

      if (expectedEnviameId) {
        const allowed = expectedEnviameId.split(",").map(x => x.trim().replace(/^ID\s*:?\s*/i, ""));
        const orClauses = allowed.map(id => `seller_name.ilike.%${id}%`).concat(`seller_name.ilike.%${orderComercio}%`).join(",");
        shipQ = shipQ.or(orClauses);
      } else if (orderComercio) {
        shipQ = shipQ.ilike("seller_name", `%${orderComercio}%`);
      }

      const { data: shipRows } = await shipQ.limit(1);

      if (shipRows && shipRows.length > 0) {
        deliveryId = shipRows[0].id;
      }
    }

    if (!deliveryId) {
      return new Response(JSON.stringify({
        error: `No se encontró un delivery ID de Envíame para el pedido ${targetOrder?.external_order_number || orderId} en el comercio ${orderComercio || "desconocido"}.`
      }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const cleanDeliveryId = String(deliveryId).trim();
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(cleanDeliveryId)) {
      return new Response(JSON.stringify({ error: "Formato de 'delivery_id' inválido" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Consultar directamente a la API de Envíame desde el backend Deno
    const enviameRes = await fetch(`https://api.enviame.io/api/s2/v2/deliveries/${encodeURIComponent(cleanDeliveryId)}`, {
      headers: {
        "Accept": "application/json",
        "api-key": API_KEY
      }
    });

    if (!enviameRes.ok) {
      const errTxt = await enviameRes.text();
      return new Response(JSON.stringify({
        error: `Envíame API respondió con error ${enviameRes.status}: ${errTxt}`
      }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const enviameJson = await enviameRes.json();
    const d = enviameJson.data;
    if (!d) {
      return new Response(JSON.stringify({ error: "No se recibieron datos de Envíame para esta entrega" }), {
        status: 502,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // ==========================================
    // VALIDACIÓN DOBLE-CHECK POR ID DE ENVÍAME
    // ==========================================
    let delCompanyId: string | null = d.company?.id ? String(d.company.id).trim() : null;
    if (!delCompanyId && d.seller_id) delCompanyId = String(d.seller_id).trim();
    if (!delCompanyId && d.links && Array.isArray(d.links)) {
      const link = d.links.find((l: any) => l.href && l.href.includes("/companies/"));
      const m = link?.href?.match(/\/companies\/(\d+)\//);
      if (m) delCompanyId = m[1];
    }
    const delCompanyName = d.company?.name ? d.company.name.trim().toUpperCase() : null;
    const ordComercioUpper = (orderComercio || "").trim().toUpperCase();

    if (targetOrder && expectedEnviameId && delCompanyId) {
      const allowedIds = expectedEnviameId.split(",").map((s: string) => s.trim().replace(/^ID\s*:?\s*/i, ""));
      if (!allowedIds.includes(delCompanyId)) {
        return new Response(JSON.stringify({
          error: `Discrepancia de comercio: El delivery ${deliveryId} en Envíame pertenece a la empresa ID ${delCompanyId} (${delCompanyName || 'Otro comercio'}), pero este pedido es de '${targetOrder.comercio}' (ID Envíame asignado: ${expectedEnviameId}). Asignación rechazada para prevenir cruce de pedidos.`
        }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
    } else if (targetOrder && delCompanyName && ordComercioUpper && !delCompanyName.includes(ordComercioUpper) && !ordComercioUpper.includes(delCompanyName)) {
      return new Response(JSON.stringify({
        error: `Discrepancia de comercio: El delivery ${deliveryId} pertenece a '${delCompanyName}', pero el pedido es de '${targetOrder.comercio}'. Asignación rechazada para evitar cruce de pedidos.`
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const rawTracking = d.tracking_number || d.carrier_tracking_number || d.barcodes || null;
    const validTracking = cleanValue(rawTracking);
    const courier = cleanValue(d.carrier || d.courier?.name) || targetOrder?.courier || "STARKEN";
    const statusName = d.status?.name || d.status || "Creado";
    const mappedOperador = mapCourierToOperador(courier);
    const globalStatus = mapStatusToGlobal(statusName);

    let labelUrl: string | null = null;
    if (d.label && typeof d.label === "object") {
      labelUrl = d.label.PDF || d.label.PNG || null;
    } else if (typeof d.label === "string" && d.label.startsWith("http")) {
      labelUrl = d.label;
    }

    let trackingUrl: string | null = null;
    if (validTracking) {
      const cUpper = String(courier || "").toUpperCase();
      if (cUpper.includes("STARKEN")) {
        trackingUrl = `https://www.starken.cl/seguimiento?codigo=${encodeURIComponent(validTracking)}`;
      } else if (cUpper.includes("BLUE") || cUpper === "BX" || cUpper.includes("BLUEXPRESS")) {
        trackingUrl = `https://tracking-unificado.blue.cl/?n_seguimiento=${encodeURIComponent(validTracking)}`;
      } else if (cUpper.includes("CHILEXPRESS") || cUpper === "CXP") {
        trackingUrl = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(validTracking)}`;
      }
    }
    if (!trackingUrl && validTracking && d.links && Array.isArray(d.links)) {
      const webLink = d.links.find((l: any) => l.rel === "tracking-web");
      if (webLink?.href && /^https?:\/\//i.test(String(webLink.href)) && !/(no\s*informado|no%20informado)/i.test(String(webLink.href))) {
        trackingUrl = webLink.href;
      }
    }

    const sellerNameRecord = delCompanyName || (delCompanyId ? `ID: ${delCompanyId}` : (orderComercio || null));

    // 1. Actualizar enviame_shipments
    await supabase.from("enviame_shipments").upsert({
      id: String(deliveryId),
      order_id: d.imported_id || targetOrder?.external_order_number || String(deliveryId),
      tracking_number: validTracking || "No informado",
      tracking_url: trackingUrl,
      label_url: labelUrl,
      courier: courier,
      status: statusName,
      seller_name: sellerNameRecord,
      service_type: d.service || null,
      recipient_name: cleanValue(d.customer?.full_name),
      recipient_phone: cleanValue(d.customer?.phone),
      recipient_email: cleanValue(d.customer?.email),
      recipient_address: cleanValue(d.shipping_address?.full_address),
      commune: cleanValue(d.shipping_address?.place || d.shipping_address?.county),
      enviame_created_at: d.created_at || null,
      enviame_updated_at: d.updated_at || null,
      raw_payload: d,
      updated_at: new Date().toISOString()
    }, { onConflict: "id" });

    // 2. Actualizar envios_unificados
    const unifiedPayload = {
      id: `enviame_shipments:${deliveryId}`,
      source_table: "enviame_shipments",
      source_id: String(deliveryId),
      empresa_comercio_proveedor: orderComercio || delCompanyName || null,
      tracking: validTracking || "No informado",
      tracking_url: trackingUrl,
      courier: courier,
      status: statusName,
      global_status: globalStatus,
      updated_at: new Date().toISOString(),
      servicio_tipo_envio: d.service || null,
      nombre_destinatario: cleanValue(d.customer?.full_name),
      telefono_destino: cleanValue(d.customer?.phone),
      email_cliente_destino: cleanValue(d.customer?.email),
      direccion_destino: cleanValue(d.shipping_address?.full_address),
      comuna_destino: cleanValue(d.shipping_address?.place || d.shipping_address?.county),
      pedido_referencia: d.imported_id || targetOrder?.external_order_number || deliveryId,
      raw_data: d
    };
    await supabase.from("envios_unificados").upsert(unifiedPayload, { onConflict: "id" });

    // 3. Actualizar tabla orders sólo si targetOrder coincide de manera validada
    if (targetOrder) {
      const ft = targetOrder.raw_shopify_data?.wms_forced_tracking;
      const orderValidTrack = validTracking && !/^46\d{6,}$/.test(validTracking) ? validTracking : null;
      const hasDifferentForcedTrack = Boolean(
        ft &&
        ft.active &&
        ft.tracking_number &&
        (!orderValidTrack || String(ft.tracking_number).trim().toUpperCase() !== orderValidTrack.toUpperCase())
      );

      const orderUpdate: any = {
        enviame_delivery_id: String(deliveryId),
        enviame_status: statusName
      };

      if (!hasDifferentForcedTrack) {
        orderUpdate.courier = courier;
        orderUpdate.operador = mappedOperador;

        if (orderValidTrack) {
          orderUpdate.tracking_number = orderValidTrack;
          if (trackingUrl) orderUpdate.tracking_url = trackingUrl;
        } else {
          if (targetOrder.tracking_number && /^(no informado|noinformado|null|undefined|n\/a|-)$/i.test(String(targetOrder.tracking_number).trim())) {
            orderUpdate.tracking_number = null;
          }
          if (targetOrder.tracking_url && /(no\s*informado|no%20informado)/i.test(String(targetOrder.tracking_url))) {
            orderUpdate.tracking_url = null;
          }
        }
      }

      if (labelUrl) {
        orderUpdate.label_url = labelUrl;
      } else if (targetOrder.label_url && !/^https?:\/\//i.test(String(targetOrder.label_url).trim())) {
        orderUpdate.label_url = null;
      }

      await supabase.from("orders").update(orderUpdate).eq("id", targetOrder.id);
    }

    return new Response(JSON.stringify({
      success: true,
      deliveryId: String(deliveryId),
      orderId: targetOrder?.id || null,
      externalOrderNumber: targetOrder?.external_order_number || d.imported_id,
      comercio: orderComercio,
      courier: courier,
      operador: mappedOperador,
      trackingNumber: validTracking,
      trackingUrl: trackingUrl,
      labelUrl: labelUrl,
      status: statusName,
      globalStatus: globalStatus,
      unifiedShipment: unifiedPayload,
      message: validTracking
        ? `Sincronizado [${orderComercio}]: Courier ${courier}, Tracking ${validTracking}`
        : `Envíame consultado [${orderComercio}]: Estado '${statusName}' (Courier aún no asigna tracking)`
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });

  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message || "Error interno en resync-enviame-order" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
