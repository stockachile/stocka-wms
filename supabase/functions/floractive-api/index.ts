import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

// Configuración de Supabase
const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

// Bodega Central por defecto en WMS Stocka
const DEFAULT_WAREHOUSE_ID = "ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-api-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PATCH, DELETE"
};

// =========================================================================
// HELPER DE RESPUESTAS JSON (CON REQUEST_ID)
// =========================================================================
function jsonResponse(data: any, status = 200, requestId?: string) {
  const payload = requestId && data && typeof data === "object" && !Array.isArray(data)
    ? { request_id: requestId, ...data }
    : data;
  const headers: Record<string, string> = {
    ...corsHeaders,
    "Content-Type": "application/json"
  };
  if (requestId) {
    headers["x-request-id"] = requestId;
  }
  return new Response(JSON.stringify(payload), {
    status,
    headers
  });
}

// =========================================================================
// NORMALIZACIÓN DE COURIER, FLETE Y VERIFICACIÓN DE GUÍA
// =========================================================================
function normalizeCourier(raw: unknown): string | null {
  const cleaned = String(raw ?? "").trim().toUpperCase();
  if (!cleaned) return null;
  if (["BLUEX", "BLUE EXPRESS", "BLUEXPRESS", "BLUEEXPRESS", "BX"].includes(cleaned)) {
    return "BLUEXPRESS";
  }
  if (cleaned === "STARKEN") return "STARKEN";
  if (cleaned === "CHILEXPRESS") return "CHILEXPRESS";
  return cleaned;
}

function parseFreightMode(raw: unknown, isWarehousePickup: boolean): { value: "pagado" | "por_pagar" | "no_aplica"; error?: string } {
  if (isWarehousePickup) {
    return { value: "no_aplica" };
  }
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: "pagado" }; // Por defecto: flete pagado (Stocka paga al courier y factura a fin de mes)
  }
  const norm = String(raw)
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\s-]+/g, "_");

  if (["pagado", "prepago", "prepaid", "origen", "pagado_origen"].includes(norm)) {
    return { value: "pagado" };
  }
  if (["por_pagar", "porpagar", "collect", "destino", "por_pagar_destino", "envio_por_pagar"].includes(norm)) {
    return { value: "por_pagar" };
  }
  return {
    value: "pagado",
    error: `El valor '${raw}' en 'modalidad_flete' no es válido. Usa 'pagado' o 'por_pagar'.`
  };
}

function extractShippingVerification(order: any) {
  const apiCfg = order?.raw_shopify_data?.api_shipping_config || null;
  const methodStr = String(order?.shipping_method || "").toLowerCase();
  const catUpper = String(order?.categoria_entrega || "").toUpperCase();

  if (apiCfg) {
    return {
      tipo_entrega: apiCfg.tipo_entrega || "despacho",
      modalidad_flete: apiCfg.modalidad_flete || (catUpper === "RETIRO" ? "no_aplica" : (methodStr.includes("por pagar") ? "por_pagar" : "pagado")),
      courier_solicitado: apiCfg.courier_solicitado || null,
      destino_guia: apiCfg.destino_guia || {
        tipo: apiCfg.tipo_entrega === "retiro_sucursal" ? "sucursal" : (apiCfg.tipo_entrega === "retiro" ? "bodega_stocka" : "domicilio"),
        direccion: order?.shipping_address || null,
        departamento: null,
        comuna: order?.shipping_city || null,
        region: null,
        sucursal_nombre: null,
        sucursal_codigo: null
      },
      metodo_envio_wms: order?.shipping_method || null
    };
  }

  const isRetiroBodega = catUpper === "RETIRO";
  const isSucursal = !isRetiroBodega && (methodStr.includes("sucursal") || methodStr.includes("agencia"));
  const tipoEntrega = isRetiroBodega ? "retiro" : (isSucursal ? "retiro_sucursal" : "despacho");
  const modalidadFlete = isRetiroBodega
    ? "no_aplica"
    : (methodStr.includes("por pagar") || String(order?.operador || "").toUpperCase() === "POR PAGAR" ? "por_pagar" : "pagado");
  const courierSolicitado = isRetiroBodega
    ? null
    : normalizeCourier(order?.courier || (String(order?.operador || "").toUpperCase() !== "POR PAGAR" ? order?.operador : null));

  return {
    tipo_entrega: tipoEntrega,
    modalidad_flete: modalidadFlete,
    courier_solicitado: courierSolicitado,
    destino_guia: {
      tipo: isSucursal ? "sucursal" : (isRetiroBodega ? "bodega_stocka" : "domicilio"),
      direccion: order?.shipping_address || null,
      departamento: null,
      comuna: order?.shipping_city || null,
      region: null,
      sucursal_nombre: isSucursal ? (order?.shipping_address || null) : null,
      sucursal_codigo: null
    },
    metodo_envio_wms: order?.shipping_method || null
  };
}

// =========================================================================
// MAPEO DE ESTADOS WMS -> ESTADOS API
// =========================================================================
function mapWmsStatus(estadoWms: string | null, status: string | null): string {
  const normWms = (estadoWms || "").trim().toLowerCase();
  const normStatus = (status || "").trim().toLowerCase();

  if (normWms === "despachado" || normStatus === "despachado") {
    return "despachado";
  }
  if (normWms === "cancelado" || normStatus === "cancelado") {
    return "cancelado";
  }
  if (["en preparación", "en preparacion", "pickeado"].includes(normWms)) {
    return "en_preparacion";
  }
  return "recibido";
}

// =========================================================================
// FIRMA HMAC SHA-256 PARA WEBHOOKS SALIENTES
// =========================================================================
async function generateHmacSignature(secret: string, bodyText: string): Promise<string> {
  const keyBuf = new TextEncoder().encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const dataBuf = new TextEncoder().encode(bodyText);
  const signature = await crypto.subtle.sign("HMAC", key, dataBuf);
  return Array.from(new Uint8Array(signature))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

// =========================================================================
// SERVIDOR PRINCIPAL
// =========================================================================
serve(async (req: Request) => {
  // Manejo de pre-flight CORS
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const requestId = `req_${crypto.randomUUID()}`;
  const respond = (data: any, status = 200) => jsonResponse(data, status, requestId);

  try {
    const url = new URL(req.url);
    const rawPath = url.pathname;
    
    // Normalizar sub-ruta: remover prefijo de funciones
    // Soporta llamadas como /functions/v1/floractive-api/orders o /floractive-api/orders o /orders
    let path = rawPath
      .replace(/^\/functions\/v1\/floractive-api\/?/, "")
      .replace(/^\/floractive-api\/?/, "")
      .replace(/^\//, "");

    // Si viene por query param ?action=...
    const queryAction = url.searchParams.get("action") || "";
    if (!path && queryAction) {
      path = queryAction;
    }

    // =========================================================================
    // 1. AUTENTICACIÓN POR API KEY
    // =========================================================================
    const rawApiKeyHeader = req.headers.get("x-api-key") || "";
    const rawAuthHeader = req.headers.get("authorization") || "";
    const rawQueryKey = url.searchParams.get("api_key") || "";
    const rawApiKey = rawApiKeyHeader || rawAuthHeader || rawQueryKey;
    const apiKey = rawApiKey.trim().replace(/^Bearer\s+/i, "").trim();

    if (!apiKey) {
      console.warn(`[API 401] req=${requestId} method=${req.method} path=${path} reason=missing_api_key`);
      return respond({
        success: false,
        error: "Unauthorized",
        message: "Falta la cabecera 'x-api-key' con tu API Key autorizada."
      }, 401);
    }

    // Validar API Key en client_api_keys
    const { data: clientAuth, error: authErr } = await supabase
      .from("client_api_keys")
      .select("id, merchant_id, comercio, webhook_url, webhook_secret, is_active")
      .eq("api_key", apiKey)
      .eq("is_active", true)
      .maybeSingle();

    if (authErr || !clientAuth) {
      console.warn(
        `[API 403] req=${requestId} method=${req.method} path=${path} keyLen=${apiKey.length} prefix=${apiKey.slice(0, 7)}... source=${rawApiKeyHeader ? "x-api-key" : rawAuthHeader ? "authorization" : "query"} dbErr=${authErr?.message || "none"}`
      );
      return respond({
        success: false,
        error: "Forbidden",
        message: "API Key inválida o inactiva."
      }, 403);
    }

    const { merchant_id: merchantId, comercio } = clientAuth;
    const isReadOnlyKey = apiKey.startsWith("stk_ro_");

    if (isReadOnlyKey && req.method !== "GET" && req.method !== "OPTIONS") {
      return respond({
        success: false,
        error: "Forbidden (Read-Only Key)",
        message: "Esta API Key tiene permisos exclusivos de Solo Lectura (GET). No se permiten operaciones de escritura o modificación."
      }, 403);
    }

    // Actualizar asíncronamente fecha de último uso
    supabase
      .from("client_api_keys")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", clientAuth.id)
      .then();

    // =========================================================================
    // 2. ENRUTAMIENTO DE ENDPOINTS
    // =========================================================================

    // -------------------------------------------------------------------------
    // RUTA: GET / o GET /health
    // -------------------------------------------------------------------------
    if (req.method === "GET" && (path === "" || path === "health")) {
      return respond({
        success: true,
        service: "WMS Stocka - Client Integration API",
        comercio: comercio,
        merchant_id: merchantId,
        mode: isReadOnlyKey ? "read_only" : "read_write",
        status: "active",
        timestamp: new Date().toISOString(),
        endpoints: {
          stock: "GET /stock (opcional: ?sku=XYZ&since=ISO8601)",
          listar_pedidos: "GET /orders (opcional: ?from=YYYY-MM-DD&to=YYYY-MM-DD&estado=...&plataforma=...)",
          consultar_pedido: "GET /orders/:numero_pedido",
          movimientos: "GET /movements (opcional: ?sku=XYZ&type=in|out&from=YYYY-MM-DD&to=YYYY-MM-DD)",
          recepciones: "GET /receptions (opcional: ?status=...&from=YYYY-MM-DD)",
          ...(isReadOnlyKey ? {} : {
            crear_pedido: "POST /orders",
            cancelar_pedido: "POST /orders/:numero_pedido/cancel"
          })
        }
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: GET /stock (Consulta de stock físico, disponible y en recepción)
    // -------------------------------------------------------------------------
    if (req.method === "GET" && path === "stock") {
      const skuFilter = url.searchParams.get("sku")?.trim() || "";
      const sinceParam = url.searchParams.get("since")?.trim() || url.searchParams.get("desde")?.trim() || "";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "1000", 10), 5000);
      const offset = parseInt(url.searchParams.get("offset") || "0", 10);

      // 1. Consultar productos del comercio
      let prodQuery = supabase
        .from("products")
        .select("id, sku, name, barcode, is_virtual, created_at")
        .eq("comercio", comercio)
        .order("sku", { ascending: true })
        .range(offset, offset + limit - 1);

      if (skuFilter) {
        prodQuery = prodQuery.eq("sku", skuFilter);
      }

      // Si solicitan filtrar por fecha de actualización
      if (sinceParam) {
        const { data: florProds } = await supabase
          .from("products")
          .select("id")
          .eq("comercio", comercio);
        
        const florPids = (florProds || []).map((x: any) => x.id);

        if (florPids.length === 0) {
          return respond({
            success: true,
            comercio: comercio,
            total: 0,
            data: []
          });
        }

        const { data: recentInv } = await supabase
          .from("inventory")
          .select("product_id")
          .in("product_id", florPids)
          .gte("updated_at", sinceParam);
        
        const recentPids = (recentInv || []).map((x: any) => x.product_id);
        if (recentPids.length > 0) {
          prodQuery = prodQuery.in("id", recentPids);
        } else {
          return respond({
            success: true,
            comercio: comercio,
            total: 0,
            data: []
          });
        }
      }

      const { data: products, error: prodErr } = await prodQuery;

      if (prodErr) {
        console.error("Error consultando productos:", prodErr);
        return respond({ success: false, error: prodErr.message }, 500);
      }

      if (!products || products.length === 0) {
        return respond({
          success: true,
          comercio: comercio,
          total: 0,
          data: []
        });
      }

      // 2. Consultar inventario de esos productos
      const productIds = products.map(p => p.id);
      const { data: inventoryData, error: invErr } = await supabase
        .from("inventory")
        .select("product_id, warehouse_id, quantity, committed_quantity, reserved_quantity, updated_at")
        .in("product_id", productIds);

      if (invErr) {
        console.error("Error consultando inventario:", invErr);
        return respond({ success: false, error: invErr.message }, 500);
      }

      // 2.5 Consultar mercadería en recepción (declaraciones de ingreso activas)
      const inReceptionMap: Record<string, number> = {};
      const { data: activeDecls } = await supabase
        .from("stock_declarations")
        .select("products_list, status")
        .eq("comercio", comercio)
        .in("status", [
          "Creada",
          "Bodega Asignada",
          "En Recepción - Pendiente Conteo",
          "En proceso de conteo/clasificación",
          "Recepción Parcial"
        ]);

      if (activeDecls && Array.isArray(activeDecls)) {
        for (const decl of activeDecls) {
          const pList = Array.isArray(decl.products_list) ? decl.products_list : [];
          for (const item of pList) {
            const itemSku = String(item.sku || "").trim();
            if (!itemSku) continue;
            const declaredQty = Number(item.qty || 0);
            const alreadyAdded = Number(item.qty_inventory_added || 0);
            const pendingToReceive = Math.max(0, declaredQty - alreadyAdded);
            if (pendingToReceive > 0) {
              inReceptionMap[itemSku] = (inReceptionMap[itemSku] || 0) + pendingToReceive;
            }
          }
        }
      }

      // 3. Mapear y consolidar cantidades
      const invMap: Record<string, { physical: number; committed: number; reserved: number; updatedAt: string }> = {};

      (inventoryData || []).forEach(inv => {
        const pid = inv.product_id;
        if (!invMap[pid]) {
          invMap[pid] = { physical: 0, committed: 0, reserved: 0, updatedAt: inv.updated_at || "" };
        }
        invMap[pid].physical += (inv.quantity || 0);
        invMap[pid].committed += (inv.committed_quantity || 0);
        invMap[pid].reserved += (inv.reserved_quantity || 0);
        if (inv.updated_at && (!invMap[pid].updatedAt || inv.updated_at > invMap[pid].updatedAt)) {
          invMap[pid].updatedAt = inv.updated_at;
        }
      });

      const responseData = products.map(p => {
        const inv = invMap[p.id] || { physical: 0, committed: 0, reserved: 0, updatedAt: p.created_at || "" };
        const available = Math.max(0, inv.physical - (inv.committed + inv.reserved));
        const inReception = inReceptionMap[String(p.sku || "").trim()] || 0;

        return {
          sku: p.sku,
          nombre: p.name,
          barcode: p.barcode || null,
          es_virtual: !!p.is_virtual,
          stock_fisico: inv.physical,
          stock_comprometido: inv.committed,
          stock_reservado: inv.reserved,
          stock_disponible: available,
          stock_en_recepcion: inReception,
          actualizado_al: inv.updatedAt || new Date().toISOString()
        };
      });

      return respond({
        success: true,
        comercio: comercio,
        total: responseData.length,
        data: responseData
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: GET /orders (Listado paginado de pedidos con filtros)
    // -------------------------------------------------------------------------
    if (req.method === "GET" && path === "orders" && !url.searchParams.get("numero_pedido")) {
      const fromDate = url.searchParams.get("from")?.trim() || url.searchParams.get("desde")?.trim() || "";
      const toDate = url.searchParams.get("to")?.trim() || url.searchParams.get("hasta")?.trim() || "";
      const estadoFilter = url.searchParams.get("estado")?.trim().toLowerCase() || url.searchParams.get("status")?.trim().toLowerCase() || "";
      const plataformaFilter = url.searchParams.get("plataforma")?.trim() || url.searchParams.get("platform")?.trim() || "";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10), 1000);
      const offset = parseInt(url.searchParams.get("offset") || "0", 10);

      let ordQuery = supabase
        .from("orders")
        .select("id, external_order_number, external_platform, origen, status, estado_wms, courier, operador, tracking_number, tracking_url, customer_name, shipping_address, shipping_city, shipping_method, categoria_entrega, raw_shopify_data, total_value, created_at, fecha_procesamiento, item, cantidad, sku")
        .eq("comercio", comercio)
        .order("created_at", { ascending: false })
        .range(offset, offset + limit - 1);

      if (fromDate) {
        ordQuery = ordQuery.gte("created_at", fromDate);
      }
      if (toDate) {
        ordQuery = ordQuery.lte("created_at", toDate);
      }
      if (plataformaFilter) {
        ordQuery = ordQuery.ilike("external_platform", `%${plataformaFilter}%`);
      }
      if (estadoFilter) {
        if (estadoFilter === "despachado") {
          ordQuery = ordQuery.eq("estado_wms", "Despachado");
        } else if (estadoFilter === "en_preparacion" || estadoFilter === "en preparación") {
          ordQuery = ordQuery.in("estado_wms", ["En preparación", "Pickeado"]);
        } else if (estadoFilter === "cancelado") {
          ordQuery = ordQuery.eq("estado_wms", "Cancelado");
        } else if (estadoFilter === "recibido" || estadoFilter === "en_procesamiento") {
          ordQuery = ordQuery.eq("estado_wms", "En procesamiento");
        }
      }

      const { data: ordersList, error: ordErr } = await ordQuery;

      if (ordErr) {
        return respond({ success: false, error: ordErr.message }, 500);
      }

      const mappedOrders = (ordersList || []).map(order => {
        const shipInfo = extractShippingVerification(order);
        return {
          order_id: order.id,
          numero_pedido: order.external_order_number,
          plataforma: order.external_platform || order.origen || "Manual",
          estado: mapWmsStatus(order.estado_wms, order.status),
          estado_wms: order.estado_wms || "En procesamiento",
          categoria_entrega: order.categoria_entrega || "DISTRIBUCIÓN",
          tipo_entrega: shipInfo.tipo_entrega,
          modalidad_flete: shipInfo.modalidad_flete,
          courier_solicitado: shipInfo.courier_solicitado,
          courier: order.courier || null,
          tracking_number: order.tracking_number || null,
          tracking_url: order.tracking_url || null,
          destino_guia: shipInfo.destino_guia,
          metodo_envio_wms: shipInfo.metodo_envio_wms,
          cliente: order.customer_name || null,
          ciudad: order.shipping_city || null,
          total_unidades: order.cantidad || 0,
          resumen_items: order.item || null,
          sku: order.sku || null,
          fecha_creacion: order.created_at,
          fecha_procesamiento: order.fecha_procesamiento || null
        };
      });

      return respond({
        success: true,
        comercio: comercio,
        total: mappedOrders.length,
        limit,
        offset,
        data: mappedOrders
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: GET /movements (Kardex de ingresos y salidas por SKU)
    // -------------------------------------------------------------------------
    if (req.method === "GET" && (path === "movements" || path === "kardex")) {
      const skuFilter = url.searchParams.get("sku")?.trim() || "";
      const typeFilter = url.searchParams.get("type")?.trim().toLowerCase() || url.searchParams.get("tipo")?.trim().toLowerCase() || "";
      const fromDate = url.searchParams.get("from")?.trim() || url.searchParams.get("desde")?.trim() || "";
      const toDate = url.searchParams.get("to")?.trim() || url.searchParams.get("hasta")?.trim() || "";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "200", 10), 1000);
      const offset = parseInt(url.searchParams.get("offset") || "0", 10);

      // 1. Obtener productos del comercio
      let prodQuery = supabase
        .from("products")
        .select("id, sku, name")
        .eq("comercio", comercio);

      if (skuFilter) {
        prodQuery = prodQuery.eq("sku", skuFilter);
      }

      const { data: prods, error: pErr } = await prodQuery;
      if (pErr) {
        return respond({ success: false, error: pErr.message }, 500);
      }

      if (!prods || prods.length === 0) {
        return respond({
          success: true,
          comercio: comercio,
          total: 0,
          data: []
        });
      }

      const prodMap: Record<string, { sku: string; name: string }> = {};
      const pids: string[] = [];
      for (const p of prods) {
        prodMap[p.id] = { sku: p.sku, name: p.name };
        pids.push(p.id);
      }

      // 2. Consultar movimientos de esos productos
      let movQuery = supabase
        .from("movements")
        .select("id, product_id, warehouse_id, type, quantity, date, reference_doc, order_id")
        .in("product_id", pids)
        .order("date", { ascending: false })
        .range(offset, offset + limit - 1);

      if (typeFilter === "in" || typeFilter === "ingreso") {
        movQuery = movQuery.eq("type", "in");
      } else if (typeFilter === "out" || typeFilter === "salida") {
        movQuery = movQuery.eq("type", "out");
      }

      if (fromDate) {
        movQuery = movQuery.gte("date", fromDate);
      }
      if (toDate) {
        movQuery = movQuery.lte("date", toDate);
      }

      const { data: movs, error: mErr } = await movQuery;
      if (mErr) {
        return respond({ success: false, error: mErr.message }, 500);
      }

      const mappedMovs = (movs || []).map(m => {
        const pInfo = prodMap[m.product_id] || { sku: "N/A", name: "Producto" };
        return {
          movement_id: m.id,
          sku: pInfo.sku,
          nombre: pInfo.name,
          tipo: m.type, // 'in' (ingreso) | 'out' (salida)
          cantidad: m.quantity,
          fecha: m.date,
          documento_referencia: m.reference_doc || null,
          order_id: m.order_id || null
        };
      });

      return respond({
        success: true,
        comercio: comercio,
        total: mappedMovs.length,
        limit,
        offset,
        data: mappedMovs
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: GET /receptions y GET /receptions/:id (Declaraciones de Ingreso)
    // -------------------------------------------------------------------------
    if (req.method === "GET" && (path === "receptions" || path.startsWith("receptions/") || path === "declarations" || path.startsWith("declarations/"))) {
      const receptionId = path.includes("/") ? decodeURIComponent(path.split("/")[1] || "").trim() : (url.searchParams.get("id")?.trim() || "");
      const statusFilter = url.searchParams.get("status")?.trim() || url.searchParams.get("estado")?.trim() || "";
      const fromDate = url.searchParams.get("from")?.trim() || url.searchParams.get("desde")?.trim() || "";
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100", 10), 500);
      const offset = parseInt(url.searchParams.get("offset") || "0", 10);

      let declQuery = supabase
        .from("stock_declarations")
        .select("id, title, status, estimated_arrival_type, estimated_arrival_date, estimated_arrival_period, quantity_declared, quantity_received, quantity_incidents, package_count, package_type, delivery_method, carrier_info, notes, admin_notes, products_list, incidents_list, created_at, updated_at")
        .eq("comercio", comercio)
        .order("created_at", { ascending: false });

      if (receptionId) {
        declQuery = declQuery.eq("id", receptionId);
      } else {
        declQuery = declQuery.range(offset, offset + limit - 1);
      }

      if (statusFilter) {
        declQuery = declQuery.ilike("status", `%${statusFilter}%`);
      }
      if (fromDate) {
        declQuery = declQuery.gte("created_at", fromDate);
      }

      const { data: decls, error: dErr } = await declQuery;
      if (dErr) {
        return respond({ success: false, error: dErr.message }, 500);
      }

      const mappedDecls = (decls || []).map(d => {
        const rawItems = Array.isArray(d.products_list) ? d.products_list : [];
        const cleanItems = rawItems.map((it: any) => ({
          sku: it.sku || null,
          nombre: it.name || it.label_name || null,
          barcode: it.barcode && it.barcode !== "N/A" ? it.barcode : null,
          cantidad_declarada: Number(it.qty || 0),
          cantidad_confirmada: Number(it.qty_confirmed ?? 0),
          cantidad_ingresada_stock: Number(it.qty_inventory_added ?? 0)
        }));

        return {
          reception_id: d.id,
          titulo: d.title,
          estado: d.status,
          fecha_estimada_llegada: d.estimated_arrival_date || d.estimated_arrival_period || null,
          tipo_bulto: d.package_type,
          cantidad_bultos: d.package_count,
          metodo_entrega: d.delivery_method,
          transporte: d.carrier_info || null,
          unidades_declaradas: d.quantity_declared || 0,
          unidades_recibidas: d.quantity_received || 0,
          unidades_incidencias: d.quantity_incidents || 0,
          notas_cliente: d.notes || null,
          notas_bodega: d.admin_notes || null,
          incidencias: Array.isArray(d.incidents_list) ? d.incidents_list : [],
          fecha_creacion: d.created_at,
          fecha_actualizacion: d.updated_at,
          items: cleanItems
        };
      });

      return respond({
        success: true,
        comercio: comercio,
        total: mappedDecls.length,
        data: mappedDecls
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: GET /orders/:numero_pedido o GET /orders?numero_pedido=...
    // -------------------------------------------------------------------------
    if (req.method === "GET" && (path.startsWith("orders/") || (path === "orders" && url.searchParams.get("numero_pedido")))) {
      let orderNumber = "";
      if (path.startsWith("orders/")) {
        orderNumber = decodeURIComponent(path.replace(/^orders\//, "")).trim();
      } else {
        orderNumber = (url.searchParams.get("numero_pedido") || "").trim();
      }

      if (!orderNumber) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "Debes especificar el número de pedido en la URL (/orders/:numero_pedido)"
        }, 400);
      }

      const { data: order, error: ordErr } = await supabase
        .from("orders")
        .select("id, external_order_number, status, estado_wms, courier, operador, tracking_number, tracking_url, customer_name, shipping_address, shipping_city, shipping_complement, shipping_method, categoria_entrega, raw_shopify_data, total_value, created_at, item, cantidad, sku")
        .eq("comercio", comercio)
        .eq("external_order_number", orderNumber)
        .maybeSingle();

      if (ordErr) {
        return respond({ success: false, error: ordErr.message }, 500);
      }

      if (!order) {
        return respond({
          success: false,
          error: "Not Found",
          message: `El pedido '${orderNumber}' no fue encontrado en WMS Stocka para la cuenta ${comercio}.`
        }, 404);
      }

      const shipInfo = extractShippingVerification(order);

      return respond({
        success: true,
        order_id: order.id,
        numero_pedido: order.external_order_number,
        estado: mapWmsStatus(order.estado_wms, order.status),
        estado_wms: order.estado_wms || "En procesamiento",
        tipo_entrega: shipInfo.tipo_entrega,
        modalidad_flete: shipInfo.modalidad_flete,
        courier_solicitado: shipInfo.courier_solicitado,
        courier: order.courier || null,
        tracking_number: order.tracking_number || null,
        tracking_url: order.tracking_url || null,
        destino_guia: shipInfo.destino_guia,
        metodo_envio_wms: shipInfo.metodo_envio_wms,
        cliente: order.customer_name,
        resumen_items: order.item,
        total_unidades: order.cantidad,
        fecha_creacion: order.created_at
      });
    }

    // -------------------------------------------------------------------------
    // RUTA: POST /orders/:numero_pedido/cancel o POST /orders/cancel
    // -------------------------------------------------------------------------
    if (req.method === "POST" && (path.endsWith("/cancel") || path === "orders/cancel")) {
      let orderNumber = "";
      if (path.startsWith("orders/") && path.endsWith("/cancel")) {
        orderNumber = decodeURIComponent(path.replace(/^orders\//, "").replace(/\/cancel$/, "")).trim();
      } else {
        const body = await req.json().catch(() => ({}));
        orderNumber = (body.numero_pedido || body.order_number || url.searchParams.get("numero_pedido") || "").trim();
      }

      if (!orderNumber) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "Debes indicar el 'numero_pedido' a cancelar."
        }, 400);
      }

      const { data: order, error: ordErr } = await supabase
        .from("orders")
        .select("id, external_order_number, status, estado_wms, courier, tracking_number")
        .eq("comercio", comercio)
        .eq("external_order_number", orderNumber)
        .maybeSingle();

      if (ordErr || !order) {
        return respond({
          success: false,
          error: "Not Found",
          message: `El pedido '${orderNumber}' no fue encontrado en WMS Stocka.`
        }, 404);
      }

      const currentWms = (order.estado_wms || "").toLowerCase();
      const currentStatus = (order.status || "").toLowerCase();

      // Si ya está despachado, NO se puede cancelar
      if (currentWms === "despachado" || currentStatus === "despachado") {
        return respond({
          success: false,
          error: "Conflict",
          message: `El pedido '${orderNumber}' ya fue despachado (Courier: ${order.courier || 'N/A'}, Tracking: ${order.tracking_number || 'N/A'}) y no puede ser cancelado en WMS.`,
          estado_wms: order.estado_wms,
          tracking_number: order.tracking_number
        }, 409);
      }

      // Si ya estaba cancelado
      if (currentWms === "cancelado" || currentStatus === "cancelado") {
        return respond({
          success: true,
          message: `El pedido '${orderNumber}' ya se encontraba cancelado previamente.`,
          numero_pedido: orderNumber,
          estado: "cancelado",
          estado_wms: "Cancelado"
        }, 200);
      }

      // Proceder con la cancelación
      // El trigger handle_order_status_change() liberará automáticamente committed_quantity y reserved_quantity
      const { error: upErr } = await supabase
        .from("orders")
        .update({
          status: "cancelado",
          estado_wms: "Cancelado"
        })
        .eq("id", order.id);

      if (upErr) {
        return respond({
          success: false,
          error: "Database Error",
          message: `Error al actualizar estado del pedido: ${upErr.message}`
        }, 500);
      }

      console.log(`🚫 [Floractive API] Pedido ${orderNumber} cancelado exitosamente en WMS.`);

      return respond({
        success: true,
        message: `El pedido '${orderNumber}' fue cancelado exitosamente en WMS Stocka. El inventario comprometido fue liberado.`,
        numero_pedido: orderNumber,
        estado: "cancelado",
        estado_wms: "Cancelado"
      }, 200);
    }

    // -------------------------------------------------------------------------
    // RUTA: POST /orders (Creación de pedidos pagados en WMS)
    // -------------------------------------------------------------------------
    if (req.method === "POST" && (path === "orders" || path === "")) {
      const rawText = await req.text();
      let payload: any = {};
      try {
        payload = JSON.parse(rawText);
      } catch (_e) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "El cuerpo de la petición debe ser un JSON válido."
        }, 400);
      }

      // 1. Validar campos obligatorios
      const rawOrderNumber = payload.numero_pedido || payload.order_number || payload.external_order_number || "";
      const numeroPedido = String(rawOrderNumber).trim();

      if (!numeroPedido) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "El campo 'numero_pedido' es obligatorio."
        }, 400);
      }

      const rawItems = payload.items || payload.line_items || [];
      if (!Array.isArray(rawItems) || rawItems.length === 0) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "El pedido debe contener al menos un ítem en la lista 'items'."
        }, 400);
      }

      // Validar cada ítem
      for (let i = 0; i < rawItems.length; i++) {
        const it = rawItems[i];
        if (!it.sku || typeof it.sku !== "string" || !it.sku.trim()) {
          return respond({
            success: false,
            error: "Bad Request",
            message: `El ítem en la posición ${i} no tiene un 'sku' válido.`
          }, 400);
        }
        const qty = Number(it.cantidad ?? it.quantity ?? 1);
        if (isNaN(qty) || qty <= 0) {
          return respond({
            success: false,
            error: "Bad Request",
            message: `La cantidad del ítem '${it.sku}' debe ser un número entero mayor a 0.`
          }, 400);
        }
      }

      // 2. IDEMPOTENCIA: Verificar si el pedido ya existe en Stocka
      const { data: existingOrder } = await supabase
        .from("orders")
        .select("id, external_order_number, status, estado_wms, courier, operador, tracking_number, tracking_url, shipping_address, shipping_city, shipping_method, categoria_entrega, raw_shopify_data, created_at")
        .eq("comercio", comercio)
        .eq("external_order_number", numeroPedido)
        .maybeSingle();

      if (existingOrder) {
        const existingShip = extractShippingVerification(existingOrder);
        return respond({
          success: true,
          already_exists: true,
          message: "El pedido ya fue registrado previamente en WMS Stocka.",
          order_id: existingOrder.id,
          numero_pedido: existingOrder.external_order_number,
          estado: mapWmsStatus(existingOrder.estado_wms, existingOrder.status),
          estado_wms: existingOrder.estado_wms || "En procesamiento",
          tipo_entrega: existingShip.tipo_entrega,
          modalidad_flete: existingShip.modalidad_flete,
          courier_solicitado: existingShip.courier_solicitado,
          courier: existingOrder.courier || null,
          tracking_number: existingOrder.tracking_number || null,
          tracking_url: existingOrder.tracking_url || null,
          destino_guia: existingShip.destino_guia,
          metodo_envio_wms: existingShip.metodo_envio_wms,
          fecha_creacion: existingOrder.created_at
        }, 200);
      }

      // 3. Extraer y formatear datos del cliente
      const isTestMode = !!(payload.modo_prueba || payload.test || numeroPedido.toUpperCase().startsWith("TEST-"));
      const cliente = payload.cliente || payload.customer || {};
      const customerName = (
        cliente.nombre || 
        cliente.name || 
        `${cliente.first_name || ""} ${cliente.last_name || ""}`.trim() || 
        `Cliente ${comercio}`
      ).trim();
      const customerEmail = (cliente.email || `no-email@${comercio.toLowerCase().replace(/[^a-z0-9]/g, "")}.cl`).trim();
      const customerPhone = (cliente.telefono || cliente.phone || "No especificado").trim();

      // 4. Tipo de entrega, courier preferido, sucursal y modalidad de flete
      const dirData = payload.direccion_entrega || payload.shipping_address || payload.direccion || {};
      const sucursalObj = payload.sucursal_courier || payload.sucursal || dirData.sucursal_courier || dirData.sucursal || null;
      const tipoEntregaRaw = String(payload.tipo_entrega || payload.shipping_type || "despacho").trim().toLowerCase();

      const hasSucursalPayload = Boolean(
        sucursalObj && (sucursalObj.nombre || sucursalObj.name || sucursalObj.codigo || sucursalObj.code)
      );
      const isBranchPickup =
        tipoEntregaRaw.includes("sucursal") ||
        tipoEntregaRaw.includes("agencia") ||
        (hasSucursalPayload && !tipoEntregaRaw.includes("bodega"));
      const isWarehousePickup =
        !isBranchPickup &&
        (tipoEntregaRaw.includes("retiro") || tipoEntregaRaw.includes("pickup") || tipoEntregaRaw.includes("bodega"));

      const canonicalTipoEntrega: "despacho" | "retiro_sucursal" | "retiro" = isBranchPickup
        ? "retiro_sucursal"
        : (isWarehousePickup ? "retiro" : "despacho");

      // Modalidad de flete: "pagado" | "por_pagar" (default: "pagado"; en retiro bodega: "no_aplica")
      const rawFreight =
        payload.modalidad_flete ??
        payload.flete ??
        payload.condicion_flete ??
        payload.pago_flete ??
        dirData.modalidad_flete ??
        dirData.flete;
      const freightParsed = parseFreightMode(rawFreight, isWarehousePickup);
      if (freightParsed.error) {
        return respond({
          success: false,
          error: "Bad Request",
          message: freightParsed.error
        }, 400);
      }
      const modalidadFlete = freightParsed.value;
      const fleteLabel = modalidadFlete === "por_pagar" ? "Por Pagar" : "Pagado";

      // Courier preferido (ej: STARKEN, CHILEXPRESS, BLUEX -> BLUEXPRESS)
      const rawCourier = dirData.courier_preferido || payload.courier_preferido || payload.courier || sucursalObj?.courier || "";
      const normalizedCourier = isWarehousePickup ? null : normalizeCourier(rawCourier);

      const sucursalNombre = String(sucursalObj?.nombre || sucursalObj?.name || "").trim();
      const sucursalCodigo = String(sucursalObj?.codigo || sucursalObj?.code || "").trim();
      const sucursalDireccion = String(sucursalObj?.direccion || sucursalObj?.address || dirData.direccion || "").trim();

      if (isBranchPickup && !sucursalNombre && !sucursalCodigo) {
        return respond({
          success: false,
          error: "Bad Request",
          message: "Para 'tipo_entrega: retiro_sucursal' debes enviar el objeto 'sucursal_courier' con al menos 'nombre' o 'codigo'."
        }, 400);
      }

      let shippingAddress = "No especificada";
      let shippingCity = "Santiago";
      let shippingComplement = "";
      let shippingMethodWms = "";
      let wmsOperador: string | null = null;
      let wmsAgenda: string | null = null;

      const departamentoVal = String(dirData.departamento || dirData.depto || dirData.address_2 || dirData.complemento || "").trim();
      const regionVal = String(dirData.region || dirData.state || sucursalObj?.region || "").trim();
      const notasVal = String(payload.notas || payload.notes || "").trim();

      if (isWarehousePickup) {
        shippingAddress = "Retiro en Punto STOCKA (Avenida Campo de Deportes 405, Ñuñoa)";
        shippingCity = "Ñuñoa";
        shippingMethodWms = "Retiro en Punto STOCKA";
        wmsOperador = "SUCURSAL ÑUÑOA";
        wmsAgenda = "RETIRO";
        shippingComplement = [
          isTestMode ? "[MODO PRUEBA - NO DESPACHAR]" : "",
          "RETIRO EN PUNTO STOCKA",
          notasVal
        ].filter(Boolean).join(" | ");
      } else if (isBranchPickup) {
        const courierTag = normalizedCourier || "COURIER";
        const branchLabel = [
          sucursalNombre || "Sucursal",
          sucursalCodigo ? `[Cod: ${sucursalCodigo}]` : ""
        ].filter(Boolean).join(" ");

        shippingAddress = `SUCURSAL ${courierTag}: ${branchLabel}${sucursalDireccion ? ` - ${sucursalDireccion}` : ""}`;
        shippingCity = (dirData.comuna || dirData.ciudad || dirData.city || sucursalObj?.comuna || "Santiago").trim();
        // Importante: NO usar la palabra "Retiro" en shipping_method para que el trigger de BD
        // mantenga categoria_entrega = 'DISTRIBUCIÓN' y permita asignar courier y tracking.
        shippingMethodWms = `Despacho a Sucursal ${courierTag} - ${branchLabel} (${fleteLabel})`;
        wmsOperador = normalizedCourier || (modalidadFlete === "por_pagar" ? "POR PAGAR" : null);

        const complementParts = [
          isTestMode ? "[MODO PRUEBA - NO DESPACHAR]" : "",
          `[SUCURSAL ${courierTag}: ${branchLabel}]`,
          `[FLETE: ${fleteLabel.toUpperCase()}]`,
          normalizedCourier ? `[RESPETAR COURIER: ${normalizedCourier}]` : "",
          regionVal,
          notasVal
        ].filter(Boolean);

        shippingComplement = complementParts.join(" | ");
      } else {
        shippingAddress = (dirData.direccion || dirData.address_1 || dirData.calle || "No especificada").trim();
        shippingCity = (dirData.comuna || dirData.ciudad || dirData.city || "Santiago").trim();
        shippingMethodWms = normalizedCourier
          ? `Despacho Domicilio - ${normalizedCourier} (${fleteLabel})`
          : `Despacho Domicilio (${fleteLabel})`;
        wmsOperador = normalizedCourier || (modalidadFlete === "por_pagar" ? "POR PAGAR" : null);

        const complementParts = [
          isTestMode ? "[MODO PRUEBA - NO DESPACHAR]" : "",
          `[FLETE: ${fleteLabel.toUpperCase()}]`,
          normalizedCourier ? `[RESPETAR COURIER: ${normalizedCourier}]` : "",
          departamentoVal,
          regionVal,
          notasVal
        ].filter(Boolean);

        shippingComplement = complementParts.join(" | ");
      }

      // 5. Documento tributario (Boleta o Factura)
      const doc = payload.documento || payload.invoice || {};
      const docTipo = String(doc.tipo || doc.type || (doc.rut ? "factura" : "boleta")).toUpperCase();
      let docText = `[DOC: ${docTipo}]`;
      if (doc.rut) docText += ` RUT: ${doc.rut}`;
      if (doc.razon_social) docText += ` Razón: ${doc.razon_social}`;
      if (doc.giro) docText += ` Giro: ${doc.giro}`;

      if (docText) {
        shippingComplement = shippingComplement ? `${shippingComplement} // ${docText}` : docText;
      }

      // 6. Consolidar ítems y totales
      const itemNames: string[] = [];
      const itemQuantities: Record<string, number> = {};
      let calculatedTotal = 0;

      for (const item of rawItems) {
        const skuClean = String(item.sku).trim();
        const qty = Number(item.cantidad ?? item.quantity ?? 1);
        const price = Number(item.precio_unitario ?? item.precio ?? item.price ?? 0);

        itemQuantities[skuClean] = (itemQuantities[skuClean] || 0) + qty;
        calculatedTotal += price * qty;

        const itemName = item.nombre || item.name || `Producto ${skuClean}`;
        if (!itemNames.includes(itemName)) {
          itemNames.push(itemName);
        }
      }

      const flatSku = Object.keys(itemQuantities).join(", ");
      const flatItemName = itemNames.join(", ");
      const flatQuantity = Object.values(itemQuantities).reduce((sum, q) => sum + q, 0);
      const finalTotalValue = Number(payload.total ?? payload.total_value ?? calculatedTotal);

      const apiShippingConfig = {
        tipo_entrega: canonicalTipoEntrega,
        modalidad_flete: modalidadFlete,
        courier_solicitado: normalizedCourier,
        respetar_courier: Boolean(normalizedCourier),
        destino_guia: {
          tipo: isBranchPickup ? "sucursal" : (isWarehousePickup ? "bodega_stocka" : "domicilio"),
          direccion: isBranchPickup ? (sucursalDireccion || shippingAddress) : shippingAddress,
          departamento: canonicalTipoEntrega === "despacho" ? (departamentoVal || null) : null,
          comuna: shippingCity,
          region: regionVal || null,
          sucursal_nombre: isBranchPickup ? (sucursalNombre || null) : null,
          sucursal_codigo: isBranchPickup ? (sucursalCodigo || null) : null
        }
      };

      // 7. Insertar orden en public.orders
      const platformLabel = comercio === "FLORACTIVE" ? "Floractive API" : `${comercio} API`;
      const orderInsertData: Record<string, any> = {
        merchant_id: merchantId,
        comercio: comercio,
        external_order_number: numeroPedido,
        external_platform: platformLabel,
        payment_status: "PAID",
        total_value: finalTotalValue,
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerPhone,
        shipping_address: shippingAddress,
        shipping_city: shippingCity,
        shipping_complement: shippingComplement,
        shipping_method: shippingMethodWms,
        operador: wmsOperador,
        agenda: wmsAgenda,
        origen: platformLabel,
        item: flatItemName,
        cantidad: flatQuantity,
        sku: flatSku,
        status: "para procesar",
        estado_wms: "En procesamiento",
        categoria_entrega: isWarehousePickup ? "RETIRO" : "DISTRIBUCIÓN",
        raw_shopify_data: {
          ...payload,
          api_shipping_config: apiShippingConfig
        }
      };

      const { data: newOrder, error: insErr } = await supabase
        .from("orders")
        .insert([orderInsertData])
        .select("id, created_at")
        .single();

      if (insErr || !newOrder) {
        console.error("❌ Error al insertar pedido en WMS:", insErr);
        return respond({
          success: false,
          error: "Database Error",
          message: `No se pudo registrar el pedido en WMS: ${insErr?.message}`
        }, 500);
      }

      console.log(`✅ [Floractive API] Nuevo pedido ${numeroPedido} registrado con ID: ${newOrder.id}`);

      // 8. Insertar ítems en order_items y asegurar productos
      // Nota: Al insertar en order_items, el trigger de Supabase incrementa automáticamente committed_quantity
      for (const [sku, qty] of Object.entries(itemQuantities)) {
        let { data: product } = await supabase
          .from("products")
          .select("id")
          .eq("sku", sku)
          .eq("comercio", comercio)
          .maybeSingle();

        if (!product) {
          // Si el SKU no está registrado aún en WMS, lo creamos
          const itemDetail = rawItems.find((it: any) => String(it.sku).trim() === sku);
          const productName = itemDetail?.nombre || itemDetail?.name || `Producto ${comercio} ${sku}`;
          const productPrice = Number(itemDetail?.precio_unitario ?? itemDetail?.precio ?? itemDetail?.price ?? 0);

          const { data: newProd, error: prodErr } = await supabase
            .from("products")
            .insert([{
              merchant_id: merchantId,
              comercio: comercio,
              sku: sku,
              name: productName,
              price: productPrice
            }])
            .select("id")
            .single();

          if (prodErr || !newProd) {
            console.error(`⚠️ Error creando producto ${sku}:`, prodErr);
          } else {
            product = newProd;
          }
        }

        if (product) {
          // Determinar la bodega activa del producto (priorizando donde tenga inventario físico o Matriz Ñuñoa)
          let targetWarehouseId = "973da888-8a63-4790-a08f-919e1af41a93"; // Matriz Ñuñoa por defecto operativo
          const { data: existingInvRows } = await supabase
            .from("inventory")
            .select("id, warehouse_id, quantity")
            .eq("product_id", product.id)
            .order("quantity", { ascending: false });

          if (existingInvRows && existingInvRows.length > 0) {
            const withStock = existingInvRows.find((r: any) => (r.quantity || 0) > 0);
            if (withStock) {
              targetWarehouseId = withStock.warehouse_id;
            } else {
              const nunoaRow = existingInvRows.find((r: any) => r.warehouse_id === "973da888-8a63-4790-a08f-919e1af41a93");
              targetWarehouseId = nunoaRow ? nunoaRow.warehouse_id : existingInvRows[0].warehouse_id;
            }
          } else {
            // Asegurar que exista la fila en inventory antes de insertar order_items para que el trigger sume committed_quantity
            await supabase
              .from("inventory")
              .insert([{
                product_id: product.id,
                warehouse_id: targetWarehouseId,
                quantity: 0,
                committed_quantity: 0,
                reserved_quantity: 0
              }]);
          }

          const { error: itemErr } = await supabase
            .from("order_items")
            .insert([{
              order_id: newOrder.id,
              product_id: product.id,
              warehouse_id: targetWarehouseId,
              quantity: qty
            }]);

          if (itemErr) {
            console.error(`⚠️ Error insertando order_item para SKU ${sku}:`, itemErr);
          }
        }
      }

      // 9. Respuesta exitosa
      return respond({
        success: true,
        message: "Pedido recibido exitosamente en WMS Stocka",
        order_id: newOrder.id,
        numero_pedido: numeroPedido,
        estado: "recibido",
        estado_wms: "En procesamiento",
        tipo_entrega: canonicalTipoEntrega,
        modalidad_flete: modalidadFlete,
        courier_solicitado: normalizedCourier,
        destino_guia: apiShippingConfig.destino_guia,
        metodo_envio_wms: shippingMethodWms,
        fecha_creacion: newOrder.created_at
      }, 201);
    }

    // -------------------------------------------------------------------------
    // RUTA: POST /webhook-test (Probar entrega de Webhooks hacia Floractive)
    // -------------------------------------------------------------------------
    if (req.method === "POST" && path === "webhook-test") {
      const reqBody = await req.json().catch(() => ({}));
      const targetWebhookUrl = (reqBody.webhook_url || clientAuth.webhook_url || "").trim();

      if (!targetWebhookUrl) {
        return respond({
          success: false,
          error: "Webhook Not Configured",
          message: "No tienes una URL de webhook configurada en Stocka. Puedes enviarla en el body {\"webhook_url\": \"https://...\"} o indicarla al equipo de Stocka."
        }, 400);
      }

      // Validar URL contra SSRF (exigir HTTPS y bloquear rangos privados/loopback) (VULN-26)
      try {
        const parsedWebhook = new URL(targetWebhookUrl);
        const host = parsedWebhook.hostname.toLowerCase();
        const isPrivateOrLocal =
          parsedWebhook.protocol !== "https:" ||
          host === "localhost" ||
          host === "0.0.0.0" ||
          host === "::1" ||
          host === "[::1]" ||
          host.endsWith(".local") ||
          host.endsWith(".internal") ||
          /^127\./.test(host) ||
          /^10\./.test(host) ||
          /^192\.168\./.test(host) ||
          /^169\.254\./.test(host) ||
          /^172\.(1[6-9]|2\d|3[0-1])\./.test(host);

        if (isPrivateOrLocal) {
          return respond({
            success: false,
            error: "Invalid Webhook URL",
            message: "La URL del webhook debe utilizar HTTPS y apuntar a un dominio público válido."
          }, 400);
        }
      } catch {
        return respond({
          success: false,
          error: "Invalid Webhook URL",
          message: "El formato de 'webhook_url' no es una URL HTTPS válida."
        }, 400);
      }

      // Si enviaron webhook_url y aún no estaba guardada, actualizarla en client_api_keys
      if (reqBody.webhook_url && reqBody.webhook_url !== clientAuth.webhook_url) {
        await supabase
          .from("client_api_keys")
          .update({ webhook_url: targetWebhookUrl })
          .eq("id", clientAuth.id);
      }

      const nowIso = new Date().toISOString();
      const eventId = `evt_${crypto.randomUUID()}`;
      const testPayload = {
        event_id: eventId,
        event: "test.ping",
        message: "Ping de prueba desde WMS Stocka",
        timestamp: nowIso
      };

      const payloadText = JSON.stringify(testPayload);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "x-stocka-event-id": eventId,
        "x-stocka-timestamp": nowIso
      };

      if (clientAuth.webhook_secret) {
        headers["x-stocka-signature"] = await generateHmacSignature(clientAuth.webhook_secret, payloadText);
      }

      try {
        const destRes = await fetch(targetWebhookUrl, {
          method: "POST",
          headers,
          body: payloadText
        });

        return respond({
          success: true,
          webhook_url: targetWebhookUrl,
          response_status: destRes.status,
          response_status_text: destRes.statusText,
          headers_sent: headers,
          raw_body_sent: payloadText
        });
      } catch (err: any) {
        return respond({
          success: false,
          error: "Webhook Delivery Failed",
          message: err.message
        }, 502);
      }
    }

    // Ruta no encontrada
    return respond({
      success: false,
      error: "Not Found",
      message: `Ruta '${path}' no encontrada para el método ${req.method}.`
    }, 404);

  } catch (err: any) {
    console.error("❌ Excepción no controlada en floractive-api:", err);
    return respond({
      success: false,
      error: "Internal Server Error",
      message: err.message || "Error interno al procesar la solicitud"
    }, 500);
  }
});
