import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const shopifyClientId = Deno.env.get("SHOPIFY_CLIENT_ID") ?? "";
const shopifyClientSecret = Deno.env.get("SHOPIFY_CLIENT_SECRET") ?? "";

serve(async (req) => {
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  };

  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // =========================================================================
  // METODO POST: Sincronizar Pedidos y Productos bajo demanda
  // =========================================================================
  if (req.method === "POST") {
    try {
      const authHeader = req.headers.get("Authorization") ?? "";
      if (!authHeader) {
        return new Response(JSON.stringify({ error: "Missing Authorization header" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }
      const token = authHeader.replace("Bearer ", "");
      
      const { data: { user }, error: authErr } = await supabase.auth.getUser(token);

      if (authErr || !user) {
        console.error("Error de autenticación JWT:", authErr);
        return new Response(JSON.stringify({ error: "Unauthorized: Invalid JWT" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const { data: profile } = await supabase
        .from("profiles")
        .select("role, comercio")
        .eq("id", user.id)
        .maybeSingle();
      const rawProfileComercio = String(profile?.comercio || "").trim();
      const isAdmin = profile?.role === "admin" || rawProfileComercio.toLowerCase() === "all";
      const assignedComercios = rawProfileComercio
        .split(",")
        .map((c: string) => c.trim())
        .filter((c: string) => c && c.toLowerCase() !== "no asignado");

      let body: any = {};
      try {
        body = await req.json();
      } catch (e) {}

      let targetMerchantId = user.id;
      let targetComercio = String(body.comercio || "").trim();

      if (isAdmin && body.merchant_id) {
        targetMerchantId = body.merchant_id;
      }

      if (!isAdmin && targetComercio) {
        const matchedComercio = assignedComercios.find(
          (c: string) => c.toLowerCase() === targetComercio.toLowerCase()
        );
        if (!matchedComercio) {
          return new Response(JSON.stringify({ error: "Forbidden: commerce not assigned to user" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
        targetComercio = matchedComercio;
      }

      let query = supabase
        .from("merchant_integrations")
        .select("*")
        .eq("platform", "Shopify")
        .eq("is_active", true);

      if (targetComercio) {
        query = query.ilike("comercio", targetComercio);
      } else if (!isAdmin && assignedComercios.length === 1) {
        query = query.ilike("comercio", assignedComercios[0]);
      } else {
        query = query.eq("merchant_id", targetMerchantId);
      }

      const { data: integrationsFound, error: intErr } = await query
        .order("created_at", { ascending: false })
        .limit(1);
      const integration = integrationsFound && integrationsFound.length > 0 ? integrationsFound[0] : null;

      if (intErr || !integration) {
        return new Response(JSON.stringify({ error: "Active Shopify integration not found" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const accessToken = await getValidShopifyToken(integration);
      integration.access_token = accessToken;

      await registerShopifyWebhooks(integration.shop_url, integration.access_token, integration.merchant_id, integration.comercio);
      const syncedProductsCount = await syncShopifyProducts(integration);
      const syncedOrdersCount = await syncShopifyOrders(integration);

      return new Response(JSON.stringify({ 
        success: true, 
        products_count: syncedProductsCount,
        orders_count: syncedOrdersCount
      }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });

    } catch (e) {
      console.error("Error en sincronización POST:", e);
      return new Response(JSON.stringify({ error: e.message }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }
  }

  // =========================================================================
  // METODO GET: Callback de OAuth 2.0 (Retorno de instalación de Shopify)
  // =========================================================================
  if (req.method === "GET") {
    try {
      const url = new URL(req.url);
      const code = url.searchParams.get("code");
      const shop = url.searchParams.get("shop");
      const hmacParam = url.searchParams.get("hmac");
      const stateParam = url.searchParams.get("state");
      const timestamp = url.searchParams.get("timestamp");
      const host = url.searchParams.get("host");

      if (!code || !shop || !hmacParam || !stateParam || !timestamp || !host) {
        return new Response("Missing required OAuth parameters", { status: 400 });
      }

      const isVerified = await verifyShopifyHmac(url.searchParams, shopifyClientSecret);
      if (!isVerified) {
        console.error("Firma HMAC de OAuth inválida");
        return new Response("Unauthorized: Invalid HMAC", { status: 401 });
      }

      let merchantId = "";
      let comercio = "";
      let redirectBackUrl = "";
      try {
        const decodedState = JSON.parse(atob(stateParam));
        merchantId = decodedState.merchant_id;
        comercio = decodedState.comercio;
        redirectBackUrl = decodedState.redirect_back_url || "";

        // Validar expiración del state si incluye timestamp (ventana de 30 minutos)
        if (decodedState.timestamp && typeof decodedState.timestamp === "number") {
          const ageMs = Date.now() - decodedState.timestamp;
          if (ageMs > 7 * 24 * 60 * 60 * 1000) {
            console.warn("⚠️ State de OAuth expirado:", ageMs, "ms");
            return new Response("OAuth session expired. Please re-initiate connection from WMS dashboard.", { status: 400 });
          }
        }
      } catch (e) {
        console.error("Error decodificando state:", e);
        return new Response("Invalid state parameter", { status: 400 });
      }

      if (!merchantId) {
        return new Response("Missing merchant_id in state", { status: 400 });
      }

      const tokenUrl = `https://${shop}/admin/oauth/access_token`;
      const tokenResponse = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: shopifyClientId,
          client_secret: shopifyClientSecret,
          code: code,
          expiring: 1
        })
      });

      if (!tokenResponse.ok) {
        const errorText = await tokenResponse.text();
        console.error("Error al intercambiar token con Shopify:", errorText);
        return new Response(`Failed to exchange token: ${errorText}`, { status: 500 });
      }

      const tokenData = await tokenResponse.json();
      const accessToken = tokenData.access_token;
      const refreshToken = tokenData.refresh_token || null;
      const grantedScopeStr = tokenData.scope || "";
      const grantedScopes = grantedScopeStr ? grantedScopeStr.split(",").map((s: string) => s.trim()) : [];
      const hasFulfillmentScope = grantedScopes.includes("write_fulfillments") && grantedScopes.includes("write_merchant_managed_fulfillment_orders");

      // Resolver el comercio objetivo respetando la selección de usuarios conglomerado/multi-comercio
      const stateComercio = String(comercio || "").trim();
      let resolvedComercio = stateComercio || "Shopify Store";
      try {
        const { data: userProfile } = await supabase
          .from("profiles")
          .select("role, comercio, company_name")
          .eq("id", merchantId)
          .maybeSingle();

        if (userProfile) {
          const rawProfileComercio = String(userProfile.comercio || "").trim();
          const isProfileAdmin = userProfile.role === "admin" || rawProfileComercio.toLowerCase() === "all";
          const assignedComercios = rawProfileComercio
            .split(",")
            .map((c: string) => c.trim())
            .filter((c: string) => c && c.toLowerCase() !== "no asignado");

          if (isProfileAdmin) {
            resolvedComercio = stateComercio || String(userProfile.company_name || "").trim() || "Shopify Store";
          } else if (assignedComercios.length > 0) {
            if (stateComercio) {
              const canonicalMatch = assignedComercios.find(
                (c: string) => c.toLowerCase() === stateComercio.toLowerCase()
              );
              if (!canonicalMatch) {
                console.error(`[Shopify OAuth] Comercio '${stateComercio}' no pertenece al usuario ${merchantId} (${assignedComercios.join(", ")})`);
                return new Response("Forbidden: Target commerce is not assigned to this user", { status: 403 });
              }
              resolvedComercio = canonicalMatch;
            } else {
              resolvedComercio = assignedComercios[0];
            }
          } else {
            resolvedComercio = stateComercio || String(userProfile.company_name || "").trim() || "Shopify Store";
          }
        }
      } catch (profErr) {
        console.warn("Aviso consultando profile en OAuth:", profErr);
      }

      // Eliminar registros anteriores o duplicados para esta misma tienda que tengan otro comercio o merchant
      try {
        await supabase
          .from("merchant_integrations")
          .delete()
          .eq("platform", "Shopify")
          .eq("shop_url", shop)
          .neq("comercio", resolvedComercio);
      } catch (delErr) {
        console.warn("Aviso eliminando integraciones anteriores duplicadas:", delErr);
      }

      const upsertPayload: Record<string, any> = {
        merchant_id: merchantId,
        platform: "Shopify",
        shop_url: shop,
        access_token: accessToken,
        webhook_secret: shopifyClientSecret,
        is_active: true,
        comercio: resolvedComercio,
        refresh_token: refreshToken
      };

      if (grantedScopes.length > 0) {
        upsertPayload.granted_scopes = grantedScopes;
      }
      if (hasFulfillmentScope) {
        upsertPayload.sync_tracking_enabled = true;
        upsertPayload.sync_intermediate_statuses = true;
        await supabase.from("shopify_fulfillment_queue").update({ status: "pending", attempts: 0, last_error: null, updated_at: new Date().toISOString() }).eq("comercio", resolvedComercio).in("status", ["needs_reauth", "failed"]);
        await supabase.from("orders").update({ shopify_fulfillment_status: null, shopify_sync_last_error: null }).eq("comercio", resolvedComercio).eq("shopify_fulfillment_status", "error");
      }

      const { error: dbError } = await supabase
        .from("merchant_integrations")
        .upsert(upsertPayload, { onConflict: "comercio,platform" });

      if (dbError) {
        console.error("Error guardando la integración en Supabase:", dbError);
        return new Response("Database error saving integration", { status: 500 });
      }

      await registerShopifyWebhooks(shop, accessToken, merchantId, resolvedComercio);

      // EJECUTAR SINCRONIZACION INICIAL DE PRODUCTOS Y PEDIDOS EN BACKGROUND (SIN BLOQUEAR EL REDIRECT 302)
      const integrationObj = {
        shop_url: shop,
        access_token: accessToken,
        merchant_id: merchantId,
        comercio: resolvedComercio
      };

      // @ts-ignore
      if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
        // @ts-ignore
        EdgeRuntime.waitUntil(
          (async () => {
            try {
              await syncShopifyProducts(integrationObj);
              await syncShopifyOrders(integrationObj);
              if (hasFulfillmentScope) {
                await fetch(`${supabaseUrl}/functions/v1/shopify-fulfillment-sync`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "Authorization": `Bearer ${supabaseServiceKey}` },
                  body: JSON.stringify({ limit: 50 })
                }).catch((e) => console.warn("Aviso disparando shopify-fulfillment-sync post-OAuth:", e));
              }
              console.log(`[OAuth Initial Sync Background] Sincronizados exitosamente productos y pedidos para ${shop}`);
            } catch (syncErr) {
              console.error("Error en sincronización inicial en background:", syncErr);
            }

            try {
              const brevoKey = Deno.env.get("BREVO_API_KEY") || "";
              const nowChile = new Date().toLocaleString("es-CL", {
                timeZone: "America/Santiago",
                year: "numeric", month: "2-digit", day: "2-digit",
                hour: "2-digit", minute: "2-digit", second: "2-digit"
              });
              const emailPayload = {
                sender: { name: "WMS STOCKA Integraciones", email: "info@stocka.cl" },
                to: [{ email: "stockachile@gmail.com" }],
                subject: `⚡ [Nueva Integración] ${resolvedComercio} se ha conectado a Shopify en WMS STOCKA`,
                htmlContent: `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f3f4f6; margin: 0; padding: 0;">
  <div style="width: 100%; background-color: #f3f4f6; padding: 40px 0;">
    <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 16px; border: 1px solid #e5e7eb; overflow: hidden; box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.05);">
      <div style="height: 6px; background: linear-gradient(90deg, #5e17eb, #8b5cf6);"></div>
      <div style="padding: 35px 30px 15px 30px; text-align: center;">
        <img src="https://cdn.shopify.com/s/files/1/0625/6141/9483/files/newlogotransp.png?v=1779852093" alt="Stocka Logo" style="height: 48px; margin-bottom: 20px;">
        <h1 style="margin: 0; font-size: 24px; font-weight: 800; color: #1e1b4b;">Nueva Integración Conectada</h1>
        <p style="margin: 6px 0 0 0; font-size: 13.5px; font-weight: 500; color: #6b7280; text-transform: uppercase;">${resolvedComercio}</p>
      </div>
      <div style="padding: 10px 30px 30px 30px;">
        <div style="font-size: 15px; color: #1e293b; margin-bottom: 20px; line-height: 1.6;">
          Se ha completado con éxito la vinculación oficial mediante <strong>OAuth 2.0</strong> de una tienda Shopify con la plataforma WMS STOCKA:
        </div>
        <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 22px; margin-bottom: 24px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 14px; color: #334155;">
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; font-weight: 600; width: 38%; color: #64748b;">Comercio / Tienda:</td>
              <td style="padding: 10px 0; font-weight: 700; color: #1e293b; font-size: 15px;">${resolvedComercio}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; font-weight: 600; color: #64748b;">Plataforma:</td>
              <td style="padding: 10px 0;">
                <span style="display: inline-block; padding: 4px 12px; font-weight: 700; font-size: 12px; border-radius: 9999px; background-color: #eefcf1; color: #008060; border: 1px solid #a7f3d0;">
                  Shopify
                </span>
              </td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; font-weight: 600; color: #64748b;">Dominio / Tienda URL:</td>
              <td style="padding: 10px 0; font-weight: 600; color: #0284c7; word-break: break-all;">${shop}</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; font-weight: 600; color: #64748b;">Método de Conexión:</td>
              <td style="padding: 10px 0; font-weight: 600; color: #334155;">OAuth 2.0 Oficial</td>
            </tr>
            <tr style="border-bottom: 1px solid #e2e8f0;">
              <td style="padding: 10px 0; font-weight: 600; color: #64748b;">Fecha y Hora (Chile):</td>
              <td style="padding: 10px 0; color: #475569;">${nowChile}</td>
            </tr>
            <tr>
              <td style="padding: 10px 0; font-weight: 600; color: #64748b;">Estado Operativo:</td>
              <td style="padding: 10px 0;">
                <span style="display: inline-block; padding: 3px 10px; font-weight: 700; font-size: 11px; border-radius: 4px; background-color: #dcfce7; color: #15803d; text-transform: uppercase;">
                  ✓ Activa y Vinculada
                </span>
              </td>
            </tr>
          </table>
        </div>
        <div style="text-align: center; margin: 25px 0;">
          <a href="https://wms.stocka.cl/admin.html" target="_blank" style="display: inline-block; background-color: #5e17eb; color: #ffffff !important; padding: 12px 28px; font-size: 15px; font-weight: 600; border-radius: 8px; text-decoration: none; box-shadow: 0 4px 10px rgba(94, 23, 235, 0.25);">Ver Integraciones en WMS Admin</a>
        </div>
        <div style="margin-top: 25px; padding: 16px; background-color: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; border-radius: 8px; font-size: 13px; line-height: 1.6; text-align: center;">
          Notificación automática enviada por WMS STOCKA tras finalizar el handshake OAuth con Shopify.
        </div>
      </div>
      <div style="background-color: #f9fafb; padding: 30px 20px; text-align: center; font-size: 12px; color: #6b7280; border-top: 1px solid #f3f4f6; line-height: 1.6;">
        <strong style="color: #111827; font-size: 13px;">Stocka SpA</strong><br>
        Fulfillment & Soporte Logístico para Ecommerce<br>
        Campo de Deportes 405, Ñuñoa.
      </div>
    </div>
  </div>
</body>
</html>
                `
              };
              await fetch("https://api.brevo.com/v3/smtp/email", {
                method: "POST",
                headers: {
                  "accept": "application/json",
                  "content-type": "application/json",
                  "api-key": brevoKey
                },
                body: JSON.stringify(emailPayload)
              });
              console.log(`[OAuth Background] Notificación de integración enviada a stockachile@gmail.com para ${shop}`);
            } catch (mailErr) {
              console.warn("[OAuth Background] Error enviando correo de notificación:", mailErr);
            }
          })()
        );
      }

      const responseHeaders = new Headers();
      const baseRedirect = redirectBackUrl || "https://wms.stocka.cl/dashboard.html";
      const sep = baseRedirect.includes("?") ? "&" : "?";
      const finalRedirect = `${baseRedirect}${sep}integration=success&shop=${encodeURIComponent(shop)}&comercio=${encodeURIComponent(resolvedComercio)}`;
        
      responseHeaders.set("Location", finalRedirect);
      return new Response(null, {
        status: 302,
        headers: responseHeaders
      });

    } catch (error) {
      console.error("Error en flujo OAuth:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  }

  return new Response("Method not allowed", { status: 405 });
});

// ==========================================
// FUNCIONES AUXILIARES
// ==========================================

async function syncShopifyProducts(integration: any): Promise<number> {
  let url = `https://${integration.shop_url}/admin/api/2024-04/products.json?limit=250`;
  let count = 0;

  while (url) {
    let response = await fetch(url, {
      method: "GET",
      headers: {
        "X-Shopify-Access-Token": integration.access_token,
        "Content-Type": "application/json"
      }
    });

    if (response.status === 401 && integration.refresh_token) {
      console.warn("[Shopify OAuth] HTTP 401 en syncShopifyProducts, renovando token...");
      integration.access_token = await getValidShopifyToken(integration, true);
      response = await fetch(url, {
        method: "GET",
        headers: {
          "X-Shopify-Access-Token": integration.access_token,
          "Content-Type": "application/json"
        }
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Shopify API error products: ${response.status} - ${errorText}`);
      break;
    }

    const data = await response.json();
    const products = data.products || [];

    for (const product of products) {
      const productStatus = product.status || "active";

      for (const variant of product.variants) {
        let imageUrl = "";
        if (product.images && product.images.length > 0) {
          const variantImage = product.images.find((img: any) => img.variant_ids && img.variant_ids.includes(variant.id));
          imageUrl = variantImage ? variantImage.src : product.images[0].src;
        }

        const rawSku = (variant.sku || "").trim();
        const variantIdStr = variant.id ? variant.id.toString() : "";
        const skuClean = rawSku || variantIdStr;
        if (!skuClean) continue;

        // Si la variante tiene un SKU real, limpiar cualquier registro huérfano provisional previo
        if (rawSku && variantIdStr && rawSku !== variantIdStr) {
          try {
            await supabase
              .from("synced_products")
              .delete()
              .eq("comercio", integration.comercio)
              .eq("platform", "Shopify")
              .eq("sku", variantIdStr);

            const { data: ghostProd } = await supabase
              .from("products")
              .select("id")
              .eq("sku", variantIdStr)
              .eq("comercio", integration.comercio)
              .maybeSingle();

            if (ghostProd) {
              const { data: ghostInv } = await supabase
                .from("inventory")
                .select("quantity")
                .eq("product_id", ghostProd.id);

              const totalStock = (ghostInv || []).reduce((acc: any, i: any) => acc + (i.quantity || 0), 0);
              if (totalStock <= 0) {
                await supabase.from("inventory").delete().eq("product_id", ghostProd.id);
                await supabase.from("products").delete().eq("id", ghostProd.id);
              }
            }
          } catch (cleanErr) {
            console.warn("Aviso al limpiar huérfano en OAuth sync:", cleanErr);
          }
        }

        const productDataToUpsert = {
          comercio: integration.comercio,
          platform: "Shopify",
          sku: skuClean,
          name: `${product.title}${variant.title !== "Default Title" ? " - " + variant.title : ""}`,
          image_url: imageUrl || null,
          status: productStatus,
          price: parseFloat(variant.price) || 0,
          barcode: variant.barcode || null
        };

        const { error: upsertErr } = await supabase
          .from("synced_products")
          .upsert(productDataToUpsert, { onConflict: "comercio,platform,sku" });

        if (!upsertErr) {
          count++;
        }

        // Auto-crear en la tabla master 'products' si no existe
        const { data: existingProd } = await supabase
          .from("products")
          .select("id")
          .eq("sku", skuClean)
          .eq("comercio", integration.comercio)
          .maybeSingle();

        if (!existingProd) {
          await supabase.from("products").insert([{
            merchant_id: integration.merchant_id,
            comercio: integration.comercio,
            sku: skuClean,
            name: productDataToUpsert.name,
            image_url: productDataToUpsert.image_url,
            status: productDataToUpsert.status,
            price: productDataToUpsert.price,
            barcode: variant.barcode || null,
            shopify_variant_id: variantIdStr || null,
            shopify_product_id: product.id ? product.id.toString() : null,
            description: "Importado automáticamente de Shopify"
          }]);
        }
      }
    }

    const linkHeader = response.headers.get("link");
    url = "";
    if (linkHeader) {
      const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
      if (nextMatch) {
        url = nextMatch[1];
      }
    }
  }

  return count;
}

async function syncShopifyOrders(integration: any): Promise<number> {
  let url = `https://${integration.shop_url}/admin/api/2024-04/orders.json?status=any&limit=250`;
  let count = 0;

  let warehouseId: string | null = null;
  let siglaComercio = "";
  let prefijoOrigen = "";
  let agregarPrefijo = false;

  if (integration.comercio) {
    try {
      const { data: configData } = await supabase
        .from("v_comercios_config")
        .select("sigla")
        .eq("nombre", integration.comercio)
        .maybeSingle();

      if (configData && configData.sigla) {
        siglaComercio = configData.sigla.trim().toUpperCase();
      }

      const { data: comercioCfg } = await supabase
        .from("comercios_adicional_config")
        .select("default_warehouse_id, pedido_trae_sigla, plat_siglas_config")
        .eq("comercio", integration.comercio)
        .maybeSingle();

      if (comercioCfg) {
        if (comercioCfg.default_warehouse_id) {
          warehouseId = comercioCfg.default_warehouse_id;
        }
        const platConfig = (comercioCfg.plat_siglas_config || {})["Shopify"];
        if (platConfig) {
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || "").trim().toUpperCase();
        }
      }
    } catch (cfgErr) {
      console.warn("⚠️ Error consultando configuración de sigla/bodega en syncShopifyOrders:", cfgErr);
    }
  }
  if (!warehouseId && integration.merchant_id) {
    const { data: mwData } = await supabase
      .from("merchants_warehouses")
      .select("warehouse_id")
      .eq("merchant_id", integration.merchant_id)
      .limit(1);
    if (mwData && mwData.length > 0) {
      warehouseId = mwData[0].warehouse_id;
    }
  }
  if (!warehouseId) {
    const { data: defaultWh } = await supabase
      .from("warehouses")
      .select("id")
      .ilike("name", "%Matriz Ñuñoa%")
      .limit(1)
      .maybeSingle();
    if (defaultWh) warehouseId = defaultWh.id;
  }

  while (url) {
    let response = await fetch(url, {
      method: "GET",
      headers: {
        "X-Shopify-Access-Token": integration.access_token,
        "Content-Type": "application/json"
      }
    });

    if (response.status === 401 && integration.refresh_token) {
      console.warn("[Shopify OAuth] HTTP 401 en syncShopifyOrders, renovando token...");
      integration.access_token = await getValidShopifyToken(integration, true);
      response = await fetch(url, {
        method: "GET",
        headers: {
          "X-Shopify-Access-Token": integration.access_token,
          "Content-Type": "application/json"
        }
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`Shopify API error orders: ${response.status} - ${errorText}`);
      break;
    }

    const data = await response.json();
    const orders = data.orders || [];

    for (const order of orders) {
      let orderNumber = (order.name || "").toString().trim();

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

      const isFulfilledInShopify = order.fulfillment_status === "fulfilled" || (order.fulfillments && order.fulfillments.length > 0);
      const isCancelledInShopify = !!order.cancelled_at;
      const orderDate = new Date(order.created_at);
      const orderAgeDays = (Date.now() - orderDate.getTime()) / (1000 * 60 * 60 * 24);

      const initialStatus = isCancelledInShopify ? "cancelado" : (isFulfilledInShopify && orderAgeDays > 60 ? "despachado" : "para procesar");
      const initialEstadoWms = isCancelledInShopify ? "Cancelado" : (isFulfilledInShopify && orderAgeDays > 60 ? "Despachado" : "En procesamiento");

      const orderDataToSave = {
        merchant_id: integration.merchant_id,
        comercio: integration.comercio,
        external_order_number: finalOrderNumber,
        external_platform: "Shopify",
        payment_status: order.financial_status,
        total_value: order.current_total_price,
        customer_email: order.contact_email || order.email || null,
        customer_phone: order.shipping_address?.phone || null,
        customer_name: order.shipping_address ? `${order.shipping_address.first_name || ''} ${order.shipping_address.last_name || ''}`.trim() : "",
        shipping_address: order.shipping_address?.address1 || null,
        shipping_city: order.shipping_address?.city || null,
        shipping_complement: order.shipping_address?.address2 || null,
        shipping_method: order.shipping_lines && order.shipping_lines.length > 0 ? order.shipping_lines[0].title : null,
        raw_shopify_data: order,
        created_at: new Date(order.created_at).toISOString(),
        status: initialStatus,
        estado_wms: initialEstadoWms,
        stock_descontado: isFulfilledInShopify
      };

      const shopifyOrderIdStr = (order.id || "").toString();
      const { data: existingOrder } = await supabase
        .from("orders")
        .select("id, external_order_number, status, estado_wms, raw_shopify_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement")
        .eq("comercio", integration.comercio)
        .in("external_platform", ["Shopify", "Punto de Venta"])
        .or(`raw_shopify_data->>id.eq.${shopifyOrderIdStr},external_order_number.eq.${order.name},external_order_number.eq.${finalOrderNumber}`)
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();

      let orderId: string;
      if (existingOrder) {
        const existingRaw = (existingOrder as any).raw_shopify_data || {};
        const isWmsItemsEdited = (existingOrder as any).wms_items_edited === true || existingRaw.wms_items_edited === true;
        const isWmsShippingEdited = (existingOrder as any).wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;
        
        const orderDataToUpdate = { ...orderDataToSave };

        // Preservar external_order_number existente si ya tiene prefijo o sufijo (ej. split -1),
        // actualizándolo a finalOrderNumber únicamente si había quedado sin prefijo (igual a order.name / orderNumber).
        const currentExtNum = ((existingOrder as any).external_order_number || "").toString().trim();
        if (currentExtNum && currentExtNum !== (order.name || "").toString().trim() && currentExtNum !== orderNumber) {
          delete (orderDataToUpdate as any).external_order_number;
        }

        // Preservar estado operativo del WMS: NUNCA sobrescribir status ni estado_wms
        // a menos que en Shopify el pedido haya sido cancelado
        if (isCancelledInShopify) {
          orderDataToUpdate.status = "cancelado";
          orderDataToUpdate.estado_wms = "Cancelado";
        } else {
          delete (orderDataToUpdate as any).status;
          delete (orderDataToUpdate as any).estado_wms;
          delete (orderDataToUpdate as any).stock_descontado;
        }

        if (isWmsItemsEdited) {
          delete (orderDataToUpdate as any).sku;
          delete (orderDataToUpdate as any).item;
          delete (orderDataToUpdate as any).cantidad;
          delete (orderDataToUpdate as any).total_value;
        }

        if (isWmsShippingEdited) {
          delete (orderDataToUpdate as any).customer_name;
          delete (orderDataToUpdate as any).customer_email;
          delete (orderDataToUpdate as any).customer_phone;
          delete (orderDataToUpdate as any).shipping_address;
          delete (orderDataToUpdate as any).shipping_city;
          delete (orderDataToUpdate as any).shipping_complement;
        }

        orderDataToUpdate.raw_shopify_data = {
          ...order,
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
          ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
        };

        await supabase.from("orders").update(orderDataToUpdate).eq("id", existingOrder.id);
        orderId = existingOrder.id;

        const isProtectedStatus = ["en preparación", "preparado", "listo para despacho", "despachado", "entregado", "retirado", "cancelado"].includes((existingOrder.status || "").toLowerCase()) ||
                                  ["En preparación", "Pickeado", "Despachado", "Cancelado", "Archivado"].includes(existingOrder.estado_wms || "");

        if (isWmsItemsEdited || isProtectedStatus) {
          count++;
          continue;
        }
      } else {
        const { data: newOrder } = await supabase.from("orders").insert([orderDataToSave]).select("id").single();
        if (newOrder) orderId = newOrder.id;
        else continue;
      }

      // Sincronizar ítems con Smart Diffing agrupando duplicados (excluyendo regalos de campaña)
      const { data: existingItems } = await supabase
        .from("order_items")
        .select("id, product_id, quantity, warehouse_id, is_gift, campaign_id, tag")
        .eq("order_id", orderId);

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

      const lineItems = order.line_items || [];
      const expectedQuantities = new Map<string, number>();

      // Pre-cargar equivalencias de SKU del comercio (normalizadas, con multiplicador y master_product_id, priorizando Shopify sobre Todas)
      const shopifySkuMap: Record<string, string> = {};
      const shopifyMultMap: Record<string, number> = {};
      const shopifyProdIdMap: Record<string, string> = {};
      try {
        let { data: eqRows, error: eqErr } = await supabase
          .from("sku_equivalences")
          .select("platform_sku, master_sku, platform, quantity_multiplier, master_product_id")
          .eq("comercio", integration.comercio)
          .in("platform", ["Shopify", "Todas"]);
        if (eqErr) {
          ({ data: eqRows } = await supabase
            .from("sku_equivalences")
            .select("platform_sku, master_sku, platform")
            .eq("comercio", integration.comercio)
            .in("platform", ["Shopify", "Todas"]));
        }

        if (eqRows) {
          eqRows.filter((e: any) => e.platform === "Todas").forEach((e: any) => {
            if (e.platform_sku && e.master_sku) {
              const pTrim = e.platform_sku.trim();
              const pClean = pTrim.replace(/\s+/g, "");
              const mTrim = e.master_sku.trim();
              const mult = Math.max(1, Number(e.quantity_multiplier || 1));
              const pid = e.master_product_id || "";
              [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
                shopifySkuMap[k] = mTrim;
                shopifyMultMap[k] = mult;
                if (pid) shopifyProdIdMap[k] = pid;
              });
            }
          });
          eqRows.filter((e: any) => e.platform === "Shopify").forEach((e: any) => {
            if (e.platform_sku && e.master_sku) {
              const pTrim = e.platform_sku.trim();
              const pClean = pTrim.replace(/\s+/g, "");
              const mTrim = e.master_sku.trim();
              const mult = Math.max(1, Number(e.quantity_multiplier || 1));
              const pid = e.master_product_id || "";
              [pTrim, pClean, pClean.toUpperCase()].forEach((k) => {
                shopifySkuMap[k] = mTrim;
                shopifyMultMap[k] = mult;
                if (pid) shopifyProdIdMap[k] = pid;
              });
            }
          });
        }
      } catch (eqErr) {
        console.warn("Aviso cargando equivalencias SKU en shopify-oauth:", eqErr);
      }

      for (const item of lineItems) {
        const rawEffectiveQty = item.current_quantity !== undefined ? item.current_quantity : item.quantity;
        if (rawEffectiveQty <= 0) continue;

        const targetSku = (item.sku || item.variant_id?.toString() || "").trim();
        if (!targetSku) continue;

        const cleanSku = targetSku.replace(/\s+/g, "");
        const upperSku = cleanSku.toUpperCase();
        const matchedEqSku = shopifySkuMap[targetSku] || shopifySkuMap[cleanSku] || shopifySkuMap[upperSku];
        const eqMult = shopifyMultMap[targetSku] || shopifyMultMap[cleanSku] || shopifyMultMap[upperSku] || 1;
        const eqMasterProdId = shopifyProdIdMap[targetSku] || shopifyProdIdMap[cleanSku] || shopifyProdIdMap[upperSku];
        const effectiveQty = rawEffectiveQty * eqMult;
        let mappedSku = matchedEqSku || targetSku;
        let hasEquivalence = Boolean(matchedEqSku);

        let product: any = null;
        if (eqMasterProdId) {
          const { data: prodById } = await supabase
            .from("products")
            .select("id, sku, barcode_wms, description")
            .eq("id", eqMasterProdId)
            .eq("comercio", integration.comercio)
            .maybeSingle();
          if (prodById) product = prodById;
        }

        if (!product) {
          const productSkuCandidates = mappedSku !== mappedSku.replace(/\s+/g, "")
            ? [mappedSku, mappedSku.replace(/\s+/g, "")]
            : [mappedSku];

          const { data: foundProducts } = await supabase
            .from("products")
            .select("id, sku, barcode_wms, description")
            .in("sku", productSkuCandidates)
            .eq("comercio", integration.comercio);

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
          const { data: ilikeProd } = await supabase
            .from("products")
            .select("id, sku, barcode_wms, description")
            .eq("comercio", integration.comercio)
            .ilike("sku", mappedSku)
            .limit(1)
            .maybeSingle();
          if (ilikeProd) product = ilikeProd;
        }

        if (!product) {
          const finalSku = hasEquivalence ? mappedSku : targetSku;
          const { data: newProd } = await supabase
            .from("products")
            .insert([{
              merchant_id: integration.merchant_id,
              comercio: integration.comercio,
              sku: finalSku,
              name: `${item.title}${item.variant_title && item.variant_title !== 'Default Title' ? ' - ' + item.variant_title : ''}`,
              price: item.price ? parseFloat(item.price) : 0,
              description: "Creado automáticamente desde sincronización inicial de Shopify" + (hasEquivalence ? ` (Equivalencia de SKU: ${targetSku})` : ""),
              status: "active"
            }])
            .select("id")
            .single();
          product = newProd;
        }

        if (product) {
          const curQty = expectedQuantities.get(product.id) || 0;
          expectedQuantities.set(product.id, curQty + effectiveQty);
        }
      }

      let hasTriggeredCampaignEval = false;
      for (const [prodId, expQty] of expectedQuantities.entries()) {
        const rows = existingByProduct.get(prodId) || [];
        if (rows.length === 0) {
          await supabase.from("order_items").insert([{
            order_id: orderId,
            product_id: prodId,
            warehouse_id: warehouseId,
            quantity: expQty
          }]);
          hasTriggeredCampaignEval = true;
        } else {
          const primaryRow = rows[0];
          const shouldTouchForCampaigns = existingGiftItems.length === 0 && !hasTriggeredCampaignEval;
          if (primaryRow.quantity !== expQty || (warehouseId && primaryRow.warehouse_id !== warehouseId) || shouldTouchForCampaigns) {
            await supabase.from("order_items").update({
              quantity: expQty,
              warehouse_id: warehouseId || primaryRow.warehouse_id
            }).eq("id", primaryRow.id);
            hasTriggeredCampaignEval = true;
          }
          if (rows.length > 1) {
            for (let k = 1; k < rows.length; k++) {
              await supabase.from("order_items").delete().eq("id", rows[k].id);
            }
          }
        }
      }

      for (const [prodId, rows] of existingByProduct.entries()) {
        if (!expectedQuantities.has(prodId)) {
          for (const row of rows) {
            await supabase.from("order_items").delete().eq("id", row.id);
          }
        }
      }

      if (warehouseId && existingGiftItems.length > 0 && expectedQuantities.size > 0) {
        for (const giftRow of existingGiftItems) {
          if (!giftRow.warehouse_id) {
            await supabase.from("order_items").update({ warehouse_id: warehouseId }).eq("id", giftRow.id);
          }
        }
      }
      count++;
    }

    const linkHeader = response.headers.get("link");
    url = "";
    if (linkHeader) {
      const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
      if (nextMatch) {
        url = nextMatch[1];
      }
    }
  }

  return count;
}

async function verifyShopifyHmac(searchParams: URLSearchParams, secret: string): Promise<boolean> {
  const hmacParam = searchParams.get("hmac");
  if (!hmacParam) return false;

  const params: { key: string; val: string }[] = [];
  searchParams.forEach((value, key) => {
    if (key !== "hmac") {
      params.push({ key, val: value });
    }
  });

  params.sort((a, b) => a.key.localeCompare(b.key));
  const messageString = params.map(p => `${p.key}=${p.val}`).join("&");

  const encoder = new TextEncoder();
  const keyBuf = encoder.encode(secret);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuf,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const dataBuf = encoder.encode(messageString);
  const signature = await crypto.subtle.sign("HMAC", key, dataBuf);
  
  const hashHex = Array.from(new Uint8Array(signature))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  return hashHex === hmacParam;
}

async function registerShopifyWebhooks(shop: string, accessToken: string, merchantId: string, comercio?: string) {
  const webhookTopics = [
    "orders/create", 
    "orders/updated", 
    "orders/cancelled",
    "products/create",
    "products/update",
    "products/delete"
  ];
  const comercioQuery = comercio ? `&comercio=${encodeURIComponent(comercio.trim())}` : "";
  const webhookTargetUrl = `https://${new URL(supabaseUrl).hostname}/functions/v1/shopify-webhook?merchant_id=${merchantId}${comercioQuery}`;

  // 1. Listar webhooks actuales de la tienda y limpiar cualquier suscripción obsoleta o duplicada hacia nuestro shopify-webhook
  const existingExactTopics = new Set<string>();
  try {
    const listRes = await fetch(`https://${shop}/admin/api/2024-04/webhooks.json`, {
      method: "GET",
      headers: {
        "X-Shopify-Access-Token": accessToken,
        "Content-Type": "application/json"
      }
    });
    if (listRes.ok) {
      const listData = await listRes.json();
      const existingWebhooks = Array.isArray(listData?.webhooks) ? listData.webhooks : [];
      const ourWebhooks = existingWebhooks.filter((w: any) =>
        typeof w?.address === "string" && w.address.includes("/functions/v1/shopify-webhook")
      );

      for (const wh of ourWebhooks) {
        const isTargetTopic = webhookTopics.includes(wh.topic);
        const isExactMatch = isTargetTopic && wh.address === webhookTargetUrl && !existingExactTopics.has(wh.topic);
        if (isExactMatch) {
          existingExactTopics.add(wh.topic);
        } else {
          try {
            const delRes = await fetch(`https://${shop}/admin/api/2024-04/webhooks/${wh.id}.json`, {
              method: "DELETE",
              headers: { "X-Shopify-Access-Token": accessToken }
            });
            if (delRes.ok) {
              console.log(`Webhook obsoleto/duplicado eliminado (${wh.topic}, ID ${wh.id}) en ${shop}`);
            } else {
              console.warn(`No se pudo eliminar webhook obsoleto ${wh.id} (${wh.topic}) en ${shop}: HTTP ${delRes.status}`);
            }
          } catch (delErr) {
            console.warn(`Excepción eliminando webhook obsoleto ${wh.id}:`, delErr);
          }
        }
      }
    }
  } catch (listErr) {
    console.warn(`Aviso listando webhooks previos para ${shop}:`, listErr);
  }

  // 2. Registrar únicamente los topics faltantes con la URL vigente
  const missingTopics = webhookTopics.filter((t) => !existingExactTopics.has(t));
  await Promise.all(
    missingTopics.map(async (topic) => {
      try {
        const response = await fetch(`https://${shop}/admin/api/2024-04/webhooks.json`, {
          method: "POST",
          headers: {
            "X-Shopify-Access-Token": accessToken,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            webhook: {
              topic: topic,
              address: webhookTargetUrl,
              format: "json"
            }
          })
        });

        if (!response.ok) {
          const errText = await response.text();
          console.error(`Error registrando webhook ${topic} para ${shop}:`, errText);
        } else {
          console.log(`Webhook registrado con éxito: ${topic} en ${shop}`);
        }
      } catch (e) {
        console.error(`Excepción registrando webhook ${topic}:`, e);
      }
    })
  );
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

  console.log(`[Shopify OAuth] Renovando token de acceso para ${integration.shop_url}...`);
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
      console.error(`[Shopify OAuth] Error renovando token: ${res.status} - ${errorText}`);
      return integration.access_token;
    }

    const data = await res.json();
    console.log(`[Shopify OAuth] Token renovado con éxito para ${integration.shop_url}. Expira en ${data.expires_in}s.`);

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
  } catch (e: any) {
    console.error("[Shopify OAuth] Excepción renovando token:", e.message);
    return integration.access_token;
  }
}
