import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const supabaseUrl = (Deno.env.get("SUPABASE_URL") ?? "").trim();
const supabaseServiceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
const supabaseAnonKey = (Deno.env.get("SUPABASE_ANON_KEY") ?? "").trim();
const MASTER_ENVIAME_KEY = (Deno.env.get("ENVIAME_API_KEY") ?? "").trim();

const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function mapCourierToOperador(courier: string | null | undefined): string {
  if (!courier) return "STOCKA";
  const cUpper = String(courier).trim().toUpperCase();
  if (cUpper.includes("STARKEN") || cUpper === "SKN") return "STARKEN";
  if (cUpper.includes("BLUEXPRESS") || cUpper.includes("BLUE EXPRESS") || cUpper.includes("BLUE") || cUpper === "BLX") return "BLUEXPRESS";
  if (cUpper.includes("CHILEXPRESS") || cUpper === "CHX") return "CHILEXPRESS";
  if (cUpper.includes("CORREOS") || cUpper === "CCH") return "CORREOSCHILE";
  if (cUpper.includes("ALPHA") || cUpper.includes("LIGHTDATA")) return "ALPHA";
  if (cUpper.includes("RECIBELO") || cUpper.includes("RECÍBELO") || cUpper.includes("WELIVERY") || cUpper.includes("WOODELIVERY") || cUpper.includes("WODELY")) {
    return "STOCKA X";
  }
  return cUpper;
}

function defaultServiceForCarrierCode(code: string): string {
  const c = String(code || "").trim().toUpperCase();
  if (c === "SKN") return "normal";
  if (c === "BLX") return "express";
  if (c === "CHX") return "nextday";
  return "";
}

function mapStatusToGlobal(statusName: string | null | undefined): string {
  if (!statusName) return "SIN MOVIMIENTO";
  const s = String(statusName).trim().toLowerCase();
  if (s.includes("rechazado por courier")) return "SIN MOVIMIENTO";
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

function cleanValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const str = String(v).trim();
  if (!str || /^(no informado|noinformado|null|undefined|n\/a|-|sin informaci[oó]n)$/i.test(str)) {
    return null;
  }
  return str;
}

function cleanPhone(p: unknown): string {
  const d = String(p || "").replace(/\D/g, "");
  if (d.startsWith("56") && d.length >= 11) return d.slice(2);
  return d.length >= 8 ? d : "900000000";
}

function normCompact(s: unknown): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function buildFullAddress(addr: unknown, comp: unknown): { full_address: string; information: string } {
  const a = String(addr || "").trim();
  const c = String(comp || "").trim();
  if (!c) return { full_address: a, information: "" };
  if (normCompact(a) === normCompact(c)) {
    return { full_address: c.length >= a.length ? c : a, information: "" };
  }
  if (a.toLowerCase().includes(c.toLowerCase())) {
    return { full_address: a, information: "" };
  }
  if (!/\d/.test(a) && /^(calle|av|avda|avenida|pasaje|psje)\b.*\d/i.test(c)) {
    return { full_address: `${c}, ${a}`, information: a };
  }
  if (!/\d/.test(a) && /^\d+/.test(c)) {
    return { full_address: `${a} ${c}`, information: "" };
  }
  return { full_address: `${a}, ${c}`, information: c };
}

interface CompanyMeta {
  companyId: string;
  companyName: string;
  companyApiKey: string;
  activated: boolean;
  warehouses: Array<{ id: number; code: string; name: string; active: boolean; place: string; full_address: string }>;
  carriers: Array<{ code: string; name: string }>;
}

async function fetchCompanyMeta(companyId: string, cache: Map<string, CompanyMeta>): Promise<CompanyMeta> {
  const cleanId = String(companyId).trim();
  if (cache.has(cleanId)) return cache.get(cleanId)!;

  const headers = { Accept: "application/json", "api-key": MASTER_ENVIAME_KEY };
  const [compRes, whRes, carRes] = await Promise.all([
    fetch(`https://api.enviame.io/api/s1/v1/companies/${encodeURIComponent(cleanId)}`, { headers }),
    fetch(`https://api.enviame.io/api/s1/v1/companies/${encodeURIComponent(cleanId)}/warehouses`, { headers }),
    fetch(`https://api.enviame.io/api/s1/v1/companies/${encodeURIComponent(cleanId)}/carriers`, { headers }),
  ]);

  if (!compRes.ok) {
    const txt = await compRes.text().catch(() => "");
    throw new Error(`No se pudo consultar empresa Envíame ${cleanId} (HTTP ${compRes.status}): ${txt.slice(0, 160)}`);
  }

  const compJson = await compRes.json();
  const compData = compJson?.data || {};
  const companyApiKey = String(compData.api_key || "").trim();
  if (!companyApiKey) {
    throw new Error(`Empresa Envíame ${cleanId} no entregó api_key S2.`);
  }

  const whJson = whRes.ok ? await whRes.json().catch(() => ({})) : {};
  const warehouses = (Array.isArray(whJson?.data) ? whJson.data : []).map((w: any) => ({
    id: Number(w.identifier || w.id || 0),
    code: String(w.code || "").trim(),
    name: String(w.name || "").trim(),
    active: Boolean(w.is_active !== false),
    place: String(w.address?.place || "").trim(),
    full_address: String(w.address?.full_address || "").trim(),
  })).filter((w: any) => w.code);

  const carJson = carRes.ok ? await carRes.json().catch(() => ({})) : {};
  const carriers = (Array.isArray(carJson?.data) ? carJson.data : []).map((c: any) => ({
    code: String(c.code || "").trim().toUpperCase(),
    name: String(c.name || "").trim().toUpperCase(),
  })).filter((c: any) => c.code);

  const meta: CompanyMeta = {
    companyId: cleanId,
    companyName: String(compData.name || "").trim(),
    companyApiKey,
    activated: Boolean(compData.activated),
    warehouses,
    carriers,
  };
  cache.set(cleanId, meta);
  return meta;
}

async function fetchRecentDeliveriesMap(companyId: string, cache: Map<string, Map<string, any>>): Promise<Map<string, any>> {
  const cleanId = String(companyId).trim();
  if (cache.has(cleanId)) return cache.get(cleanId)!;

  const map = new Map<string, any>();
  try {
    const res = await fetch(`https://api.enviame.io/api/s2/v2/companies/${encodeURIComponent(cleanId)}/deliveries?limit=100&page=1`, {
      headers: { Accept: "application/json", "api-key": MASTER_ENVIAME_KEY },
    });
    if (res.ok) {
      const json = await res.json();
      for (const d of (Array.isArray(json?.data) ? json.data : [])) {
        const imp = String(d?.imported_id || "").trim();
        if (imp) {
          map.set(imp.toUpperCase(), d);
          const stripped = imp.replace(/^#+/, "").toUpperCase();
          if (stripped && !map.has(stripped)) map.set(stripped, d);
        }
      }
    }
  } catch (err) {
    console.warn(`[create-enviame-order] Error fetching recent deliveries for ${cleanId}:`, err);
  }
  cache.set(cleanId, map);
  return map;
}

async function syncDeliveryToWms(d: any, order: any, companyId: string) {
  const deliveryId = String(d?.identifier || d?.id || "").trim();
  if (!deliveryId) return null;

  const rawTracking = d.tracking_number || d.carrier_tracking_number || d.barcodes || null;
  const validTracking = cleanValue(rawTracking);
  const courier = cleanValue(d.carrier || d.courier?.name) || "STARKEN";
  const mappedOperator = mapCourierToOperador(courier);
  const statusName = cleanValue(d.status?.name || d.status) || "Creado";
  const globalStatus = mapStatusToGlobal(statusName);
  const importedId = cleanValue(d.imported_id || d.order_number) || String(order.external_order_number || "").trim();
  const comercioDisplay = String(order.comercio || d.company?.name || `ID: ${companyId}`).trim().toUpperCase();

  let labelUrl: string | null = null;
  if (d.label && typeof d.label === "object") {
    const cand = d.label.PDF || d.label.PNG || null;
    if (typeof cand === "string" && /^https?:\/\//i.test(cand.trim())) labelUrl = cand.trim();
  } else if (typeof d.label === "string" && /^https?:\/\//i.test(d.label.trim())) {
    labelUrl = d.label.trim();
  }

  let trackingUrl: string | null = null;
  if (validTracking) {
    const cUp = courier.toUpperCase();
    if (cUp.includes("STARKEN")) {
      trackingUrl = `https://www.starken.cl/seguimiento?codigo=${encodeURIComponent(validTracking)}`;
    } else if (cUp.includes("BLUE")) {
      trackingUrl = `https://tracking-unificado.blue.cl/?n_seguimiento=${encodeURIComponent(validTracking)}`;
    } else if (cUp.includes("CHILEXPRESS")) {
      trackingUrl = `https://centrodeayuda.chilexpress.cl/pre-seguimiento/${encodeURIComponent(validTracking)}`;
    }
  }

  const nowIso = new Date().toISOString();
  const rawWithCompany = { ...d, company: d.company || { id: companyId, name: comercioDisplay } };

  // 1. Upsert enviame_shipments
  const shipmentPayload = {
    id: deliveryId,
    order_id: importedId,
    tracking_number: validTracking || "No informado",
    tracking_url: trackingUrl,
    label_url: labelUrl,
    courier,
    status: statusName,
    seller_name: comercioDisplay,
    service_type: d.service || null,
    recipient_name: cleanValue(d.customer?.full_name),
    recipient_phone: cleanValue(d.customer?.phone),
    recipient_email: cleanValue(d.customer?.email),
    recipient_address: cleanValue(d.shipping_address?.full_address),
    commune: cleanValue(d.shipping_address?.place || d.shipping_address?.county),
    enviame_created_at: d.created_at || null,
    enviame_updated_at: d.updated_at || null,
    raw_payload: rawWithCompany,
    updated_at: nowIso,
  };
  await supabase.from("enviame_shipments").upsert(shipmentPayload, { onConflict: "id" });

  // 2. Upsert envios_unificados
  const unifiedId = `enviame_shipments:${deliveryId}`;
  const unifiedPayload = {
    id: unifiedId,
    source_table: "enviame_shipments",
    source_id: deliveryId,
    empresa_comercio_proveedor: comercioDisplay,
    tracking: validTracking || "No informado",
    tracking_url: trackingUrl,
    courier,
    status: statusName,
    global_status: globalStatus,
    updated_at: nowIso,
    servicio_tipo_envio: d.service || null,
    nombre_destinatario: cleanValue(d.customer?.full_name),
    telefono_destino: cleanValue(d.customer?.phone),
    email_cliente_destino: cleanValue(d.customer?.email),
    direccion_destino: cleanValue(d.shipping_address?.full_address),
    comuna_destino: cleanValue(d.shipping_address?.place || d.shipping_address?.county),
    pedido_referencia: importedId || deliveryId,
    raw_data: rawWithCompany,
  };
  await supabase.from("envios_unificados").upsert(unifiedPayload, { onConflict: "id" });

  // 3. Update orders (respecting forced tracking)
  const orderValidTrack = validTracking && !/^46\d{6,}$/.test(validTracking) ? validTracking : null;
  const ft = order.raw_shopify_data?.wms_forced_tracking;
  const hasDiffForced = Boolean(
    ft &&
    ft.active &&
    ft.tracking_number &&
    (!orderValidTrack || String(ft.tracking_number).trim().toUpperCase() !== orderValidTrack.toUpperCase())
  );

  const orderUpdate: Record<string, any> = {
    enviame_delivery_id: deliveryId,
    enviame_status: statusName,
  };
  if (!hasDiffForced) {
    orderUpdate.courier = courier;
    orderUpdate.operador = mappedOperator;
    if (orderValidTrack) {
      orderUpdate.tracking_number = orderValidTrack;
      if (trackingUrl) orderUpdate.tracking_url = trackingUrl;
    }
  }
  if (labelUrl) {
    orderUpdate.label_url = labelUrl;
  }

  await supabase.from("orders").update(orderUpdate).eq("id", order.id);

  return {
    delivery_id: deliveryId,
    courier,
    operador: mappedOperator,
    service: d.service || null,
    status_name: statusName,
    tracking_number: orderValidTrack,
    tracking_url: trackingUrl,
    label_url: labelUrl,
    unifiedShipment: unifiedPayload,
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Método no permitido" }, 405);
  }

  try {
    if (!MASTER_ENVIAME_KEY) {
      return jsonResponse({ success: false, error: "ENVIAME_API_KEY no está configurada en Supabase Edge Functions." }, 500);
    }

    // 1. Validación ESTRICTA Solo Admin (JWT o Service Role)
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return jsonResponse({ success: false, error: "No autorizado: falta cabecera Authorization." }, 401);
    }
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    let isAdmin = false;

    if (supabaseServiceKey && token === supabaseServiceKey) {
      isAdmin = true;
    } else {
      let verifiedUser: any = null;
      let lastAuthError = "";

      // 1A. Validación estándar vía SDK
      try {
        const { data: { user }, error: authErr } = await supabase.auth.getUser(token);
        if (!authErr && user) {
          verifiedUser = user;
        } else if (authErr) {
          lastAuthError = authErr.message || "getUser error";
        }
      } catch (e: any) {
        lastAuthError = e?.message || "getUser exception";
      }

      // 1B. Respaldo directo a GoTrue /auth/v1/user usando apikey pública/anon (evita incompatibilidad de formato sb_secret con SDK 2.39)
      if (!verifiedUser && supabaseUrl) {
        const apiKeyForAuth = (req.headers.get("apikey") || supabaseAnonKey || supabaseServiceKey).trim();
        try {
          const authRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              ...(apiKeyForAuth ? { apikey: apiKeyForAuth } : {}),
            },
          });
          if (authRes.ok) {
            const uJson = await authRes.json().catch(() => null);
            if (uJson && uJson.id) verifiedUser = uJson;
          } else {
            const errTxt = await authRes.text().catch(() => "");
            lastAuthError = `HTTP ${authRes.status}: ${errTxt.slice(0, 140)}`;
          }
        } catch (e: any) {
          lastAuthError = e?.message || "auth fetch exception";
        }
      }

      if (!verifiedUser || !verifiedUser.id) {
        console.warn("[create-enviame-order] Token rechazado:", lastAuthError);
        return jsonResponse({ success: false, error: "No autorizado: token inválido o expirado.", details: lastAuthError }, 401);
      }

      const { data: profile, error: profErr } = await supabase
        .from("profiles")
        .select("role, comercio")
        .eq("id", verifiedUser.id)
        .maybeSingle();

      const roleNorm = String(profile?.role || "").trim().toLowerCase();
      const comNorm = String(profile?.comercio || "").trim().toLowerCase();
      if (!profErr && profile && (roleNorm === "admin" || roleNorm === "all" || roleNorm === "superadmin" || comNorm === "all")) {
        isAdmin = true;
      }
    }

    if (!isAdmin) {
      return jsonResponse({ success: false, error: "Acceso denegado: solo administradores pueden crear envíos en Envíame." }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "create_batch").trim();

    // Cargar mapa comercio -> enviame_id desde comercios_adicional_config
    const { data: cfgRows } = await supabase
      .from("comercios_adicional_config")
      .select("comercio, enviame_id");

    const commerceToEnviameId = new Map<string, string>();
    for (const r of (cfgRows || [])) {
      if (r.comercio && r.enviame_id) {
        const firstId = String(r.enviame_id).split(",")[0].trim().replace(/^ID\s*:?\s*/i, "");
        if (/^\d+$/.test(firstId) && firstId !== "1" && firstId !== "12345") {
          commerceToEnviameId.set(String(r.comercio).trim().toUpperCase(), firstId);
        }
      }
    }

    const metaCache = new Map<string, CompanyMeta>();

    // ======================================================
    // ACCIÓN 1: inspect_companies (preflight para el modal)
    // ======================================================
    if (action === "inspect_companies") {
      const comercios: string[] = Array.isArray(body?.comercios)
        ? [...new Set(body.comercios.map((c: any) => String(c || "").trim().toUpperCase()).filter(Boolean))]
        : [];

      const companies: Record<string, any> = {};
      for (const com of comercios) {
        const cid = commerceToEnviameId.get(com);
        if (!cid) {
          companies[com] = { configured: false, enviame_id: null, warehouses: [], carriers: [], error: "Comercio sin enviame_id configurado" };
          continue;
        }
        try {
          const meta = await fetchCompanyMeta(cid, metaCache);
          companies[com] = {
            configured: true,
            enviame_id: meta.companyId,
            company_name: meta.companyName,
            activated: meta.activated,
            warehouses: meta.warehouses,
            carriers: meta.carriers,
          };
        } catch (err: any) {
          companies[com] = {
            configured: true,
            enviame_id: cid,
            warehouses: [],
            carriers: [],
            error: err?.message || "Error consultando Envíame",
          };
        }
      }
      return jsonResponse({ success: true, companies });
    }

    // ======================================================
    // ACCIÓN 2: create_batch (creación de 1 o varios envíos)
    // ======================================================
    const items: any[] = Array.isArray(body?.items) ? body.items : [];
    if (items.length === 0) {
      return jsonResponse({ success: false, error: "Debes enviar al menos 1 pedido en 'items'." }, 400);
    }
    if (items.length > 25) {
      return jsonResponse({ success: false, error: "Máximo 25 pedidos por micro-lote." }, 400);
    }

    const orderIds = items.map((it) => String(it?.order_id || "").trim()).filter(Boolean);
    const { data: dbOrders, error: ordErr } = await supabase
      .from("orders")
      .select(`
        id, external_order_number, comercio, status, estado_wms, categoria_entrega,
        customer_name, customer_email, customer_phone,
        shipping_address, shipping_complement, shipping_city,
        total_value, cantidad, item, sku,
        enviame_delivery_id, enviame_status, courier, operador, tracking_number, label_url,
        raw_shopify_data,
        order_items (
          quantity,
          products (name, sku, is_virtual)
        )
      `)
      .in("id", orderIds);

    if (ordErr) {
      return jsonResponse({ success: false, error: `Error leyendo pedidos: ${ordErr.message}` }, 500);
    }

    const orderById = new Map<string, any>();
    for (const o of (dbOrders || [])) {
      orderById.set(String(o.id), o);
    }

    const recentDeliveriesCache = new Map<string, Map<string, any>>();
    const results: any[] = [];

    for (const item of items) {
      const orderId = String(item?.order_id || "").trim();
      const order = orderById.get(orderId);
      if (!order) {
        results.push({ order_id: orderId, status: "failed", error: "Pedido no encontrado en la base de datos." });
        continue;
      }

      const importedId = String(order.external_order_number || order.id).trim();
      const comUpper = String(order.comercio || "").trim().toUpperCase();

      // Bloqueos de seguridad
      if (String(order.categoria_entrega || "").trim().toUpperCase() === "RETIRO") {
        results.push({ order_id: orderId, order_number: importedId, status: "skipped", reason: "Pedido con categoría RETIRO." });
        continue;
      }
      if (["Entregado", "Listo para retiro"].includes(String(order.estado_wms || "").trim())) {
        results.push({ order_id: orderId, order_number: importedId, status: "skipped", reason: `Pedido en estado ${order.estado_wms}.` });
        continue;
      }
      if (order.enviame_delivery_id) {
        results.push({
          order_id: orderId,
          order_number: importedId,
          status: "already_exists",
          delivery_id: String(order.enviame_delivery_id),
          courier: order.courier,
          operador: order.operador,
          status_name: order.enviame_status || "Creado",
          tracking_number: order.tracking_number,
          label_url: order.label_url,
          reason: "El pedido ya tiene enviame_delivery_id vinculado.",
        });
        continue;
      }

      const companyId = commerceToEnviameId.get(comUpper);
      if (!companyId) {
        results.push({ order_id: orderId, order_number: importedId, status: "failed", error: `El comercio ${order.comercio || "(sin comercio)"} no tiene enviame_id configurado.` });
        continue;
      }

      let meta: CompanyMeta;
      try {
        meta = await fetchCompanyMeta(companyId, metaCache);
      } catch (err: any) {
        results.push({ order_id: orderId, order_number: importedId, status: "failed", error: err?.message || "Error consultando configuración Envíame." });
        continue;
      }

      const activeWarehouse = (item.warehouse_code_override
        ? meta.warehouses.find((w) => w.code === String(item.warehouse_code_override).trim())
        : null) || meta.warehouses.find((w) => w.active) || meta.warehouses[0];

      if (!activeWarehouse || !activeWarehouse.code) {
        results.push({ order_id: orderId, order_number: importedId, status: "failed", error: `La empresa Envíame ${companyId} (${meta.companyName}) no tiene bodega activa configurada.` });
        continue;
      }

      // Anti-duplicados en vivo (1: tabla enviame_shipments filtrada por comercio; 2: entregas recientes en Envíame API)
      const { data: existingShipRows } = await supabase
        .from("enviame_shipments")
        .select("id, order_id, courier, status, tracking_number, label_url, seller_name, raw_payload")
        .eq("order_id", importedId)
        .or(`seller_name.ilike.%${order.comercio}%,seller_name.ilike.%${companyId}%`)
        .order("created_at", { ascending: false })
        .limit(1);

      if (existingShipRows && existingShipRows.length > 0 && existingShipRows[0].id) {
        const exShip = existingShipRows[0];
        const rawEx = exShip.raw_payload && exShip.raw_payload.identifier
          ? exShip.raw_payload
          : {
              identifier: exShip.id,
              imported_id: exShip.order_id,
              carrier: exShip.courier,
              tracking_number: exShip.tracking_number,
              status: { name: exShip.status || "Creado" },
              label: { PDF: exShip.label_url || null },
            };
        const synced = await syncDeliveryToWms(rawEx, order, companyId);
        results.push({
          order_id: orderId,
          order_number: importedId,
          status: "already_exists",
          reason: "Ya existía en enviame_shipments; se vinculó al WMS sin duplicar.",
          ...(synced || {}),
        });
        continue;
      }

      const recentMap = await fetchRecentDeliveriesMap(companyId, recentDeliveriesCache);
      const existingLive = recentMap.get(importedId.toUpperCase()) || recentMap.get(importedId.replace(/^#+/, "").toUpperCase());
      if (existingLive && existingLive.identifier) {
        const synced = await syncDeliveryToWms(existingLive, order, companyId);
        results.push({
          order_id: orderId,
          order_number: importedId,
          status: "already_exists",
          reason: "Ya existía en Envíame; se vinculó al WMS sin duplicar.",
          ...(synced || {}),
        });
        continue;
      }

      // Construir datos limpios del envío
      const place = String(item.place_override || order.shipping_city || "").trim();
      if (!place) {
        results.push({ order_id: orderId, order_number: importedId, status: "failed", error: "El pedido no tiene comuna de destino." });
        continue;
      }

      let fullAddress = String(item.full_address_override || "").trim();
      let information = String(item.information_override || "").trim();
      if (!fullAddress) {
        const built = buildFullAddress(order.shipping_address, order.shipping_complement);
        fullAddress = built.full_address;
        if (!information) information = built.information;
      }
      if (!fullAddress) {
        results.push({ order_id: orderId, order_number: importedId, status: "failed", error: "El pedido no tiene dirección de despacho." });
        continue;
      }

      // Descripción de contenido
      const activeItems = (Array.isArray(order.order_items) ? order.order_items : [])
        .filter((oi: any) => !(oi?.products?.is_virtual));
      let contentDesc = "";
      if (activeItems.length > 0) {
        contentDesc = activeItems
          .map((oi: any) => `${oi.quantity || 1}x ${oi.products?.name || oi.products?.sku || "Producto"}`)
          .join(", ")
          .slice(0, 140);
      } else if (Array.isArray(order.raw_shopify_data?.line_items) && order.raw_shopify_data.line_items.length > 0) {
        contentDesc = order.raw_shopify_data.line_items
          .map((li: any) => `${li.quantity || 1}x ${li.title || li.sku || "Producto"}`)
          .join(", ")
          .slice(0, 140);
      } else if (order.item) {
        contentDesc = `${order.cantidad || 1}x ${order.item}`.slice(0, 140);
      } else {
        contentDesc = `Pedido ${importedId}`;
      }

      // Valor declarado (> 0 obligatorio)
      let orderPrice = Math.round(Number(item.order_price_override) || 0);
      if (orderPrice <= 0) orderPrice = Math.round(Number(order.total_value) || 0);
      if (orderPrice <= 0 && Array.isArray(order.raw_shopify_data?.line_items)) {
        orderPrice = Math.round(
          order.raw_shopify_data.line_items.reduce(
            (sum: number, li: any) => sum + (Number(li.price) || 0) * (Number(li.quantity) || 1),
            0
          )
        );
      }
      if (orderPrice <= 0) orderPrice = 10000;

      const weightKg = Math.max(0.1, Number(Number(item.weight_kg || 1).toFixed(2)));
      const volumeM3 = Math.max(0.0005, Number(Number(item.volume_m3 || 0.005).toFixed(5)));
      const nPackages = Math.max(1, parseInt(String(item.n_packages || 1), 10) || 1);

      const activeCodesSet = new Set(meta.carriers.map((c) => c.code));
      const primaryCode = String(item.carrier_code || "SKN").trim().toUpperCase();
      const primaryService = item.carrier_service !== undefined && item.carrier_service !== null
        ? String(item.carrier_service).trim()
        : defaultServiceForCarrierCode(primaryCode);

      const candidateQueue: Array<{ code: string; service: string; isPrimary: boolean }> = [
        { code: primaryCode, service: primaryService, isPrimary: true },
      ];
      if (item.allow_fallback !== false && Array.isArray(item.fallback_carriers)) {
        for (const fb of item.fallback_carriers) {
          const fbCode = String(fb?.carrier_code || fb?.code || "").trim().toUpperCase();
          if (!fbCode || fbCode === primaryCode) continue;
          if (activeCodesSet.size > 0 && !activeCodesSet.has(fbCode)) continue;
          const fbSvc = fb?.carrier_service !== undefined
            ? String(fb.carrier_service).trim()
            : defaultServiceForCarrierCode(fbCode);
          candidateQueue.push({ code: fbCode, service: fbSvc, isPrimary: false });
        }
      }

      let createdData: any = null;
      let usedCandidate: { code: string; service: string; isPrimary: boolean } | null = null;
      const attempts: Array<{ code: string; service: string; http: number; message: string }> = [];

      for (const cand of candidateQueue) {
        if (activeCodesSet.size > 0 && !activeCodesSet.has(cand.code)) {
          attempts.push({ code: cand.code, service: cand.service, http: 0, message: `Courier ${cand.code} no está habilitado en Envíame para ${meta.companyName}` });
          continue;
        }
        const svcVariants = cand.service ? [cand.service, ""] : [""];
        for (const svc of svcVariants) {
          const payload = {
            shipping_order: {
              n_packages: nPackages,
              content_description: contentDesc,
              imported_id: importedId,
              order_price: orderPrice,
              weight: weightKg,
              volume: volumeM3,
              type: "delivery",
            },
            shipping_origin: {
              warehouse_code: activeWarehouse.code,
            },
            shipping_destination: {
              customer: {
                name: String(order.customer_name || "Destinatario").trim(),
                email: String(order.customer_email || "info@stocka.cl").trim(),
                phone: cleanPhone(order.customer_phone),
              },
              delivery_address: {
                home_address: {
                  place,
                  full_address: fullAddress,
                  information,
                },
              },
            },
            carrier: {
              carrier_code: cand.code,
              carrier_service: svc,
              tracking_number: "",
            },
          };

          try {
            const postRes = await fetch(`https://api.enviame.io/api/s2/v2/companies/${encodeURIComponent(companyId)}/deliveries`, {
              method: "POST",
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "api-key": meta.companyApiKey,
              },
              body: JSON.stringify(payload),
            });
            const rawText = await postRes.text();
            let parsed: any = null;
            try { parsed = JSON.parse(rawText); } catch { /* ignore */ }

            if (postRes.ok && parsed?.data?.identifier) {
              createdData = parsed.data;
              usedCandidate = cand;
              attempts.push({ code: cand.code, service: svc, http: postRes.status, message: "OK" });
              break;
            }
            attempts.push({
              code: cand.code,
              service: svc,
              http: postRes.status,
              message: String(parsed?.message || parsed?.errors?.[0]?.message || rawText).slice(0, 220),
            });
          } catch (postErr: any) {
            attempts.push({ code: cand.code, service: svc, http: 0, message: postErr?.message || "Excepción de red" });
          }
        }
        if (createdData) break;
      }

      if (createdData && usedCandidate) {
        recentMap.set(importedId.toUpperCase(), createdData);
        const synced = await syncDeliveryToWms(createdData, order, companyId);
        results.push({
          order_id: orderId,
          order_number: importedId,
          status: usedCandidate.isPrimary ? "created" : "created_fallback",
          warehouse_code: activeWarehouse.code,
          carrier_code: usedCandidate.code,
          weight_kg: weightKg,
          volume_m3: volumeM3,
          order_price: orderPrice,
          attempts,
          ...(synced || {}),
        });
      } else {
        const lastAttempt = attempts[attempts.length - 1];
        results.push({
          order_id: orderId,
          order_number: importedId,
          status: "failed",
          error: lastAttempt ? `HTTP ${lastAttempt.http}: ${lastAttempt.message}` : "No se pudo crear el envío en Envíame.",
          attempts,
        });
      }
    }

    return jsonResponse({
      success: true,
      results,
      summary: {
        total: results.length,
        created: results.filter((r) => r.status === "created").length,
        created_fallback: results.filter((r) => r.status === "created_fallback").length,
        already_exists: results.filter((r) => r.status === "already_exists").length,
        skipped: results.filter((r) => r.status === "skipped").length,
        failed: results.filter((r) => r.status === "failed").length,
      },
    });
  } catch (err: any) {
    console.error("[create-enviame-order] Fatal error:", err);
    return jsonResponse({ success: false, error: err?.message || "Error interno del servidor." }, 500);
  }
});
