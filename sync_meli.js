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
// FUNCIÓN AUXILIAR PARA ALERTAS POR CORREO (BREVO)
// ==========================================
async function sendEmailAlert(subject, htmlContent) {
  const apiKey = process.env.BREVO_API_KEY;
  const toEmail = 'stockachile@gmail.com';
  
  if (!apiKey) {
    console.log('ℹ️ Brevo API Key (BREVO_API_KEY) not configured. Email alert skipped.');
    return;
  }

  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'Alertas WMS STOCKA', email: 'no-reply@stocka.cl' },
        to: [{ email: toEmail, name: 'Stocka Chile' }],
        subject: subject,
        htmlContent: htmlContent
      })
    });
    if (!res.ok) {
      const errText = await res.text();
      console.error(`⚠️ Failed to send Brevo email alert: ${res.status} - ${errText}`);
    } else {
      console.log(`✉️ Email alert sent to ${toEmail}`);
    }
  } catch (err) {
    console.error('⚠️ Error sending Brevo email alert:', err.message);
  }
}

// ==========================================
// MAPEO DE ESTADO LOGÍSTICO MERCADOLIBRE A WMS
// ==========================================
function mapMeliStatus(meliShippingStatus) {
  const s = (meliShippingStatus || '').toLowerCase().trim();
  if (s === 'cancelled') {
    return 'cancelado';
  }
  if (s === 'delivered') {
    return 'entregado';
  }
  if (s === 'shipped' || s === 'returned') {
    return 'despachado';
  }
  // En MercadoLibre, ready_to_ship o handling significa que el pedido fue pagado y su etiqueta está lista,
  // pero operativamente en el WMS Stocka debe ingresar a "para procesar" (En procesamiento) para su revisión y flujo normal.
  return 'para procesar';
}

// ==========================================
// FUNCIÓN PRINCIPAL DE SINCRONIZACIÓN
// ==========================================
async function syncMeliData() {
  console.log('🔄 Sincronizando con MercadoLibre API...');

  try {
    // 1. Obtener todas las integraciones activas de MercadoLibre en Supabase
    const { data: integrations, error: intError } = await supabase
      .from('merchant_integrations')
      .select('*')
      .eq('platform', 'MercadoLibre')
      .eq('is_active', true);

    if (intError) {
      console.error('❌ Error al obtener integraciones desde Supabase:', intError.message);
      return;
    }

    if (!integrations || integrations.length === 0) {
      console.log('ℹ️ No hay integraciones activas de MercadoLibre configuradas.');
      return;
    }

    // 2. Procesar cada integración de forma independiente
    for (const integration of integrations) {
      console.log(`\n========================================`);
      console.log(`👤 Merchant ID: ${integration.merchant_id}`);
      console.log(`🔌 Plataforma: ${integration.platform}`);
      console.log(`🏢 Comercio: ${integration.comercio}`);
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

      let syncError = null;
      try {
        await syncMerchantOrders(integration);
      } catch (err) {
        console.error(`❌ Error al sincronizar pedidos de ${integration.comercio}:`, err.message);
        syncError = `Pedidos: ${err.message}`;
      }

      const nowUtc = new Date();
      const isScheduledCatalogWindow = (nowUtc.getUTCHours() === 6 || nowUtc.getUTCHours() === 18) && nowUtc.getUTCMinutes() < 30;
      const shouldSyncProducts =
        process.env.SKIP_PRODUCTS_SYNC !== 'true' &&
        (process.env.FORCE_PRODUCTS_SYNC === 'true' || !!process.env.TARGET_COMERCIO || isScheduledCatalogWindow);

      if (shouldSyncProducts) {
        try {
          await syncMerchantProducts(integration);
        } catch (err) {
          console.error(`❌ Error al sincronizar catálogo de ${integration.comercio}:`, err.message);
          syncError = syncError ? `${syncError} | Catálogo: ${err.message}` : `Catálogo: ${err.message}`;
        }
      } else {
        console.log(`⏭️ Omitiendo catálogo MeLi de ${integration.comercio} en esta corrida (ventana 2x/día para optimizar Disk IO).`);
      }

      // Escribir estado en la base de datos
      try {
        await supabase
          .from('merchant_integrations')
          .update({
            last_sync_at: new Date().toISOString(),
            last_sync_error: syncError
          })
          .eq('id', integration.id);
        console.log(`✅ Estado de sincronización de ${integration.comercio} actualizado.`);

        if (syncError) {
          const emailSubject = `⚠️ ALERTA: Fallo de Sincronización - ${integration.comercio}`;
          const emailBody = `
            <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px; border: 1px solid #ddd; border-radius: 8px;">
              <h2 style="color: #b91c1c; margin-top: 0;">Alerta de Sincronización WMS STOCKA</h2>
              <p>Se ha detectado un problema al sincronizar la integración del comercio en el WMS.</p>
              <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
              <ul style="list-style: none; padding-left: 0;">
                <li style="margin-bottom: 10px;"><strong>Comercio:</strong> ${integration.comercio}</li>
                <li style="margin-bottom: 10px;"><strong>Plataforma:</strong> ${integration.platform}</li>
                <li style="margin-bottom: 10px;"><strong>Fecha/Hora:</strong> ${new Date().toLocaleString('es-CL', { timeZone: 'America/Santiago' })}</li>
                <li style="margin-bottom: 10px;">
                  <strong>Detalle del Error:</strong><br>
                  <pre style="background-color: #fef2f2; color: #991b1b; padding: 10px; border-radius: 4px; border: 1px solid #fee2e2; font-family: monospace; overflow-x: auto; margin-top: 5px;">${syncError}</pre>
                </li>
              </ul>
              <p style="margin-top: 20px; font-size: 0.9rem; color: #666;">Por favor, ingresa al panel de administración del WMS para revisar o re-sincronizar manualmente.</p>
            </div>
          `;
          await sendEmailAlert(emailSubject, emailBody);
        }
      } catch (dbErr) {
        console.error(`❌ Error al registrar estado de sincronización en DB:`, dbErr.message);
      }
    }

    console.log('\n🎉 Sincronización finalizada.');
  } catch (err) {
    console.error('❌ Error general durante la sincronización:', err.message);
  }
}

/**
 * Realiza el flujo OAuth2 para obtener un token de acceso válido
 */
async function getValidAccessToken(integration) {
  const tokenUrl = 'https://api.mercadolibre.com/oauth/token';

  // Caso A: Existe un refresh token guardado
  if (integration.refresh_token) {
    console.log(`🔄 Renovando access token para el comercio ${integration.comercio}...`);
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

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Error en refresh_token flow: ${res.status} - ${errorText}`);
      }

      const data = await res.json();
      console.log(`✅ Token renovado con éxito.`);
      
      // Actualizar en base de datos inmediatamente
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
      console.error(`❌ Error al renovar token:`, e.message);
      return null;
    }
  }

  // Caso B: Es una nueva integración y tenemos el authorization code en access_token
  if (integration.access_token && !integration.refresh_token) {
    console.log(`🔌 Realizando intercambio de código inicial (authorization_code) para ${integration.comercio}...`);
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

      if (!res.ok) {
        const errorText = await res.text();
        throw new Error(`Error en authorization_code flow: ${res.status} - ${errorText}`);
      }

      const data = await res.json();
      console.log(`✅ Código intercambiado correctamente. Registrando refresh_token...`);

      // Guardar el access_token y refresh_token reales en Supabase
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
      console.error(`❌ Error al intercambiar código:`, e.message);
      return null;
    }
  }

  console.error(`❌ Error: La integración no tiene un refresh_token ni un código de autorización en access_token.`);
  return null;
}

// ==========================================
// HELPERS DE HOLDING Y ENRUTAMIENTO POR PRODUCTO
// ==========================================
function normalizeRut(rut) {
  return String(rut || '').replace(/[.\-\s]/g, '').toUpperCase().trim();
}

function escapeLikePattern(val) {
  return String(val || '').replace(/[\\%_]/g, m => `\\${m}`);
}

function isAutoCreatedMeliProduct(product) {
  const desc = String(product?.description || '').trim().toLowerCase();
  return (
    desc.startsWith('creado automáticamente desde integración de mercadolibre') ||
    desc.startsWith('publicación mercadolibre')
  );
}

/**
 * Resuelve todos los comercios operativos pertenecientes al mismo holding (RUT normalizado compartido).
 * Excluye filas paraguas de holding/razón social sin operación propia (ej. BIG BANG / BIG BANG SPA).
 */
async function resolveHoldingComercios(baseCommerce) {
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

    const matched = allRutRows.filter(row => {
      if (!row.comercio) return false;
      if (normalizeRut(row.rut) !== cleanRut) return false;
      if (row.comercio === baseCommerce) return true;
      const upper = row.comercio.trim().toUpperCase();
      if (upper === 'BIG BANG' || upper === 'BIG BANG SPA' || upper.startsWith('HOLDING ')) return false;
      if (!row.comercio_id && !row.default_warehouse_id) return false;
      return true;
    });

    const unique = [...new Set([baseCommerce, ...matched.map(r => r.comercio)])];
    return unique.length > 0 ? unique : fallback;
  } catch (err) {
    console.warn(`⚠️ Error al resolver comercios del holding para ${baseCommerce}:`, err.message);
    return fallback;
  }
}

/**
 * Carga equivalencias de SKU para todos los comercios del holding (priorizando MercadoLibre sobre Todas).
 */
async function loadHoldingSkuEquivalences(holdingComercios) {
  const skuMap = {};
  const skuMultMap = {};
  const skuEqMeta = {};
  if (!Array.isArray(holdingComercios) || holdingComercios.length === 0) {
    return { skuMap, skuMultMap, skuEqMeta };
  }

  try {
    let { data: equivalences, error: eqErr } = await supabase
      .from('sku_equivalences')
      .select('platform_sku, master_sku, platform, comercio, quantity_multiplier, master_product_id')
      .in('comercio', holdingComercios);

    if (eqErr) {
      ({ data: equivalences } = await supabase
        .from('sku_equivalences')
        .select('platform_sku, master_sku, platform, comercio')
        .in('comercio', holdingComercios));
    }

    const registerEq = (e) => {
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
      equivalences.filter(e => e.platform === 'Todas').forEach(registerEq);
      equivalences.filter(e => e.platform === 'MercadoLibre').forEach(registerEq);
    }
  } catch (err) {
    console.error('⚠️ Error al cargar equivalencias de SKU del holding:', err.message);
  }

  return { skuMap, skuMultMap, skuEqMeta };
}

/**
 * Resuelve el contexto operativo (bodega por defecto, sucursal de pickeo, merchant_id y prefijos)
 * para un comercio específico, con caché por corrida.
 */
async function resolveCommerceOperationalContext(commerce, fallbackMerchantId, cache = {}) {
  const targetCommerce = commerce || '';
  if (targetCommerce && cache[targetCommerce]) {
    return cache[targetCommerce];
  }

  let warehouseId = null;
  let siglaComercio = '';
  let prefijoOrigen = '';
  let agregarPrefijo = false;
  let hasPlatConfig = false;
  let resolvedMerchantId = fallbackMerchantId;

  if (targetCommerce) {
    try {
      const [{ data: configData }, { data: adicionalConfig }, { data: activeProd }] = await Promise.all([
        supabase.from('v_comercios_config').select('sigla').eq('nombre', targetCommerce).maybeSingle(),
        supabase.from('comercios_adicional_config').select('default_warehouse_id, comercio_id, pedido_trae_sigla, plat_siglas_config').eq('comercio', targetCommerce).maybeSingle(),
        supabase.from('products').select('merchant_id, status').eq('comercio', targetCommerce).neq('status', 'archived').limit(1).maybeSingle()
      ]);

      if (configData?.sigla) {
        siglaComercio = configData.sigla.trim().toUpperCase();
      }

      if (activeProd?.merchant_id) {
        resolvedMerchantId = activeProd.merchant_id;
      }

      if (adicionalConfig) {
        const platConfig = (adicionalConfig.plat_siglas_config || {})['MercadoLibre'];
        if (platConfig) {
          hasPlatConfig = true;
          agregarPrefijo = platConfig.agregar_prefijo !== false;
          prefijoOrigen = (platConfig.prefijo_origen || '').trim().toUpperCase();
        }
        if (adicionalConfig.default_warehouse_id) {
          warehouseId = adicionalConfig.default_warehouse_id;
        } else if (adicionalConfig.comercio_id) {
          const { data: whByComercioId } = await supabase
            .from('merchants_warehouses')
            .select('warehouse_id')
            .eq('merchant_id', adicionalConfig.comercio_id)
            .limit(1)
            .maybeSingle();
          if (whByComercioId?.warehouse_id) {
            warehouseId = whByComercioId.warehouse_id;
          }
        }
      }
    } catch (err) {
      console.warn(`⚠️ Error resolviendo contexto operativo de ${targetCommerce}:`, err.message);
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
    } catch (err) {
      console.warn('⚠️ Error al consultar bodega para sucursal:', err.message);
    }
  }

  const ctx = {
    comercio: targetCommerce,
    merchantId: resolvedMerchantId,
    warehouseId,
    sucursalPickeo,
    siglaComercio,
    prefijoOrigen,
    agregarPrefijo,
    hasPlatConfig
  };
  if (targetCommerce) {
    cache[targetCommerce] = ctx;
  }
  return ctx;
}

/**
 * Busca el producto dueño de un SKU dentro de los comercios del holding (solo activos),
 * aplicando desempate por stock físico > 0, catálogo maestro (no auto-creado MeLi) y dimensiones.
 */
async function matchProductInHolding(sku, holdingComercios, eqMeta = null) {
  const cleanSku = String(sku || '').trim();
  const skuUpper = cleanSku.toUpperCase();
  if (!cleanSku) return null;

  // 1. Si existe equivalencia explícita con master_product_id, validarla primero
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
    p => p.status !== 'archived' && String(p.sku || '').trim().toUpperCase() === skuUpper
  );

  // 3. Fallback: buscar por barcode / barcode_wms exacto en el holding si no hubo match por SKU
  if (candidates.length === 0) {
    const { data: bcRows } = await supabase
      .from('products')
      .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
      .in('comercio', holdingComercios)
      .eq('barcode', cleanSku);
    candidates = (bcRows || []).filter(p => p.status !== 'archived');
  }

  if (candidates.length === 0) {
    const { data: bcWmsRows } = await supabase
      .from('products')
      .select('id, merchant_id, comercio, sku, barcode, barcode_wms, status, description, largo, ancho, alto')
      .in('comercio', holdingComercios)
      .eq('barcode_wms', cleanSku);
    candidates = (bcWmsRows || []).filter(p => p.status !== 'archived');
  }

  if (candidates.length === 0) {
    if (eqMeta?.comercio && holdingComercios.includes(eqMeta.comercio)) {
      return { comercio: eqMeta.comercio, product: null, reason: 'sku_equivalence_commerce' };
    }
    return null;
  }

  // Consultar inventario físico si hay más de un candidato (para elegir el mejor producto o desempatar comercios)
  const stockByProdId = {};
  if (candidates.length > 1) {
    const { data: invRows } = await supabase
      .from('inventory')
      .select('product_id, quantity')
      .in('product_id', candidates.map(c => c.id));
    (invRows || []).forEach(r => {
      stockByProdId[r.product_id] = (stockByProdId[r.product_id] || 0) + Number(r.quantity || 0);
    });
  }

  const enriched = candidates.map(p => ({
    product: p,
    comercio: p.comercio,
    stock: stockByProdId[p.id] || 0,
    isAutoMeli: isAutoCreatedMeliProduct(p),
    hasDims: Number(p.largo) > 0 && Number(p.ancho) > 0 && Number(p.alto) > 0
  }));

  const compareWithinCommerce = (a, b) => {
    if (b.stock !== a.stock) return b.stock - a.stock;
    if (a.isAutoMeli !== b.isAutoMeli) return a.isAutoMeli ? 1 : -1;
    if (a.hasDims !== b.hasDims) return a.hasDims ? -1 : 1;
    return 0;
  };

  // Agrupar mejor candidato por comercio
  const bestByCommerce = new Map();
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

  // Desempate determinista entre comercios cuando existe SKU duplicado en el holding
  let remaining = perCommerce;

  const withStock = remaining.filter(x => x.stock > 0);
  if (withStock.length === 1) {
    return { comercio: withStock[0].comercio, product: withStock[0].product, reason: 'tiebreak_physical_stock' };
  }
  if (withStock.length > 1) remaining = withStock;

  const masterOnly = remaining.filter(x => !x.isAutoMeli);
  if (masterOnly.length === 1) {
    return { comercio: masterOnly[0].comercio, product: masterOnly[0].product, reason: 'tiebreak_master_catalog' };
  }
  if (masterOnly.length > 1) remaining = masterOnly;

  const withDims = remaining.filter(x => x.hasDims);
  if (withDims.length === 1) {
    return { comercio: withDims[0].comercio, product: withDims[0].product, reason: 'tiebreak_dimensions' };
  }

  // Ambigüedad real entre comercios activos del holding
  return { comercio: null, product: null, reason: 'ambiguous_multi_commerce', ambiguousComercios: remaining.map(x => x.comercio) };
}

/**
 * Determina el comercio destino del pedido según sus productos dentro del holding.
 * Si no se identifica con ningún comercio (o mezcla comercios distintos), asigna defaultCommerce (ej. RELAJARTE).
 */
async function resolveOrderRoutingForHolding({ itemQuantities, skuEqByMappedSku, holdingComercios, defaultCommerce }) {
  const matchedProductsBySku = {};
  const resolvedComercios = [];
  const reasons = [];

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
    console.log(`⚠️ Pedido mixto real detectado (${uniqueComercios.join(', ')}). Asignando a tienda por defecto: ${defaultCommerce} [${reasons.join('; ')}]`);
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

/**
 * Registra o crea productos faltantes e inserta los items en order_items
 */
async function insertOrderItems(
  localOrderId,
  itemQuantities,
  itemsList,
  resolvedCommerce,
  resolvedMerchantId,
  warehouseId,
  accessToken,
  matchedProductsBySku = {},
  commerceContextCache = {},
  fallbackMerchantId = null
) {
  const effectiveMerchantId = resolvedMerchantId || fallbackMerchantId;
  for (const [sku, qty] of Object.entries(itemQuantities)) {
    let product = null;
    let itemWarehouseId = warehouseId;

    // 1. Reusar producto ya identificado exactamente para el comercio resuelto
    const preMatched = matchedProductsBySku?.[sku];
    if (preMatched && preMatched.comercio === resolvedCommerce && preMatched.status !== 'archived') {
      product = preMatched;
    }

    // 2. Buscar producto activo por SKU (exacto o case-insensitive) en resolvedCommerce
    if (!product && sku) {
      const { data: exactProds } = await supabase
        .from('products')
        .select('id, status, comercio')
        .eq('sku', sku)
        .eq('comercio', resolvedCommerce);
      const activeExact = (exactProds || []).find(p => p.status !== 'archived');
      if (activeExact) product = activeExact;
    }

    if (!product && sku) {
      const { data: ilikeProds } = await supabase
        .from('products')
        .select('id, status, comercio')
        .ilike('sku', escapeLikePattern(sku))
        .eq('comercio', resolvedCommerce);
      const activeIlike = (ilikeProds || []).find(
        p => p.status !== 'archived' && String(p.sku || '').trim().toUpperCase() === sku.trim().toUpperCase()
      );
      if (activeIlike) product = activeIlike;
    }

    // 3. En pedidos genuinamente mixtos (donde el encabezado cayó a RELAJARTE por defecto),
    // si el ítem sí pertenece a otro comercio activo del holding, enlazar ese producto real
    // en lugar de crear un fantasma duplicado en el comercio por defecto.
    if (!product && preMatched && preMatched.status !== 'archived') {
      product = preMatched;
      const itemCtx = await resolveCommerceOperationalContext(
        preMatched.comercio,
        preMatched.merchant_id || effectiveMerchantId,
        commerceContextCache
      );
      if (itemCtx?.warehouseId) {
        itemWarehouseId = itemCtx.warehouseId;
      }
      console.log(`   ↪️ Pedido mixto: enlazando SKU ${sku} a su producto real en ${preMatched.comercio} (sin duplicar en ${resolvedCommerce})`);
    }

    if (!product) {
      // Buscar información y barcode (GTIN) en la API de MercadoLibre
      const itemDetail = itemsList.find(i => i.sku === sku);
      let barcode = sku;
      let name = 'Producto MercadoLibre ' + sku;
      let price = 0;
      let rawItemData = null;
      let imageUrl = null;

      if (itemDetail) {
        name = itemDetail.title;
        price = itemDetail.price;
        
        console.log(`🔍 Buscando datos, imagen y barcode en MercadoLibre para ítem ID ${itemDetail.itemId}...`);
        try {
          const itemRes = await fetch(`https://api.mercadolibre.com/items/${itemDetail.itemId}`, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });
          if (itemRes.ok) {
            rawItemData = await itemRes.json();
            if (rawItemData.attributes) {
              const gtinAttr = rawItemData.attributes.find(a => a.id === 'GTIN' || a.id === 'EAN');
              if (gtinAttr && gtinAttr.value_name) {
                barcode = gtinAttr.value_name;
              }
            }
            const rawPic = rawItemData.pictures?.[0]?.secure_url || rawItemData.secure_thumbnail || rawItemData.thumbnail || null;
            if (rawPic) imageUrl = String(rawPic).replace(/^http:\/\//i, 'https://');
          }
        } catch (e) {
          console.error(`⚠️ Error al buscar barcode para ${sku}:`, e.message);
        }
      }

      // Auto-crear producto faltante únicamente en el comercio resuelto
      const { data: newProd, error: prodErr } = await supabase
        .from('products')
        .insert([{
          merchant_id: effectiveMerchantId,
          comercio: resolvedCommerce,
          sku: sku,
          name: name,
          barcode: barcode,
          price: price,
          image_url: imageUrl,
          raw_meli_data: rawItemData,
          description: 'Creado automáticamente desde integración de MercadoLibre'
        }])
        .select('id')
        .single();

      if (!prodErr && newProd) {
        console.log(`   * Creado automáticamente producto en ${resolvedCommerce} para SKU: ${sku} ("${name}", Barcode: ${barcode})`);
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
          warehouse_id: itemWarehouseId,
          quantity: qty
        }]);

      if (itemErr) {
        console.error(`   ❌ Error al registrar ítem SKU ${sku}:`, itemErr.message);
      } else {
        console.log(`   + Registrado ítem: SKU ${sku} x ${qty} (Comercio: ${product.comercio || resolvedCommerce}, Stock Reservado)`);
      }
    }
  }
}

/**
 * Sincroniza los pedidos de un cliente específico de MercadoLibre
 */
async function syncMerchantOrders(integration) {
  const commerceContextCache = {};

  // A. Resolver contexto operativo base y comercios del holding (RUT normalizado compartido)
  const defaultCtx = await resolveCommerceOperationalContext(
    integration.comercio,
    integration.merchant_id,
    commerceContextCache
  );

  if (!defaultCtx.warehouseId) {
    throw new Error("No hay bodega configurada para este comercio");
  }

  const holdingComercios = await resolveHoldingComercios(integration.comercio);
  console.log(`ℹ️ Configuración base MercadoLibre (${integration.comercio}): Sigla="${defaultCtx.siglaComercio}", HasPlatConfig=${defaultCtx.hasPlatConfig}, AgregarPrefijo=${defaultCtx.agregarPrefijo}, PrefijoOrigen="${defaultCtx.prefijoOrigen}", Sucursal="${defaultCtx.sucursalPickeo}", Holding=[${holdingComercios.join(', ')}]`);

  // Cargar equivalencias de SKU para todos los comercios del holding
  const { skuMap, skuMultMap, skuEqMeta } = await loadHoldingSkuEquivalences(holdingComercios);

  // B. Obtener credenciales OAuth activas
  const credentials = await getValidAccessToken(integration);
  if (!credentials) {
    throw new Error("No se pudo obtener sesión activa (token expirado o inválido)");
  }

  const { accessToken, userId } = credentials;

  try {
    // 1. Obtener pedidos creados en los últimos 7 días
    const hace7Dias = new Date();
    hace7Dias.setDate(hace7Dias.getDate() - 7);
    const createdAfter = hace7Dias.toISOString(); // Ej: 2026-06-15T21:49:34.123Z

    console.log(`--> Consultando pedidos MercadoLibre creados después de: ${createdAfter}`);
    
    let offset = 0;
    let hasMore = true;
    let rawOrders = [];

    while (hasMore) {
      const searchUrl = `https://api.mercadolibre.com/orders/search?seller=${userId}&order.date_created.from=${createdAfter}&offset=${offset}&limit=50&sort=date_desc`;
      const response = await fetch(searchUrl, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });

      if (!response.ok) {
        throw new Error(`Error al buscar pedidos (search): Status ${response.status}`);
      }

      const json = await response.json();
      const results = json.results || [];
      rawOrders.push(...results);

      offset += results.length;
      hasMore = results.length > 0 && json.paging && json.paging.total > offset && offset < 300;
    }

    console.log(`Se encontraron ${rawOrders.length} pedidos crudos en MercadoLibre.`);

    // 2. Agrupar pedidos por pack_id o por id (para consolidar envíos)
    const orderGroups = {};
    for (const order of rawOrders) {
      const groupId = order.pack_id ? String(order.pack_id) : String(order.id);
      if (!orderGroups[groupId]) {
        orderGroups[groupId] = {
          groupId: groupId,
          orders: [],
          buyer: order.buyer,
          shipping: order.shipping,
          date_created: order.date_created,
          status: order.status,
          total_value: 0
        };
      }
      orderGroups[groupId].orders.push(order);
      // Sumar el total de la orden
      orderGroups[groupId].total_value += Number(order.total_amount || 0);
    }

    // 3. Procesar cada grupo de pedidos consolidado
    for (const group of Object.values(orderGroups)) {
      const groupId = group.groupId;
      console.log(`\nProcesando grupo de venta MercadoLibre N°: ${groupId} (${group.orders.length} pedido(s))`);

      // A. Consultar detalles de despacho y SLA en MercadoLibre API
      let shippingStatus = 'pending';
      let shippingData = null;
      let receiverAddress = null;
      let expectedDate = null;
      let logisticsType = 'not_specified';
      let meliTrackingNumber = null;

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
          console.warn(`⚠️ Advertencia al consultar despacho ${group.shipping.id}:`, err.message);
        }
      }

      // Omitir pedidos que son Meli Full (Fulfillment)
      const isFulfillment = logisticsType === 'fulfillment' || 
        group.orders.some(o => o.shipping?.logistic_type === 'fulfillment' || o.order_items?.some(it => it.stock?.node_id === 'CLRM03'));

      if (isFulfillment) {
        console.log(`ℹ️ Pedido ${groupId} omitido por ser logística Full (Fulfillment de MercadoLibre).`);
        try {
          const cleanMeliId = groupId.replace(/\D/g, "");
          const { data: exFull } = await supabase
            .from('orders')
            .select('id')
            .in('comercio', holdingComercios)
            .eq('external_platform', 'MercadoLibre')
            .ilike('external_order_number', `%${cleanMeliId}`);
          if (exFull && exFull.length > 0) {
            const exIds = exFull.map(e => e.id);
            await supabase.from('order_items').delete().in('order_id', exIds);
            await supabase.from('orders').delete().in('id', exIds);
            console.log(`🗑️ Eliminada orden Full existente ${groupId} del WMS.`);
          }
        } catch (e) {
          console.warn(`Error limpiando orden Full ${groupId}:`, e.message);
        }
        continue;
      }

      const isCancelled = group.status === 'cancelled' || shippingStatus === 'cancelled';

      // Mapear logística y calcular SLA
      const mapLog = {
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
            } catch (e) {}
          }

          if (day && month && year) {
            formattedSla = `${day}/${month}/${year} ${hour || '23'}:${minute || '59'}`;
          }
        } catch (e) {
          console.warn(`Error formateando SLA para ${groupId}:`, e.message);
        }
      }
      const shippingMethod = formattedSla !== 'N/A' ? `${baseMethod} - SLA: ${formattedSla}` : baseMethod;
      const targetStatus = mapMeliStatus(shippingStatus);

      // Agrupar ítems por SKU y recolectar nombres (aplicando equivalencias de todo el holding)
      const itemsList = [];
      const itemQuantities = {};
      const itemNames = [];
      const skuEqByMappedSku = {};

      for (const order of (group.orders || [])) {
        for (const item of (order.order_items || [])) {
          let sku = item.item.seller_sku || item.item.seller_custom_field || '';
          if ((!sku || sku === 'Sin SKU') && item.item.variation_attributes) {
            const vSku = item.item.variation_attributes.find(a => a.id === 'SELLER_SKU');
            if (vSku && vSku.value_name) sku = vSku.value_name;
          }
          sku = sku ? sku.trim() : '';
          if (!sku || sku === 'Sin SKU' || sku === 'SinSKU') {
            sku = item.item.id || 'Sin SKU';
          }
          sku = sku.trim().replace(/\s+/g, '');
          // Aplicar equivalencia de SKU (case-insensitive) y multiplicador (multipacks)
          const eqMeta = skuEqMeta[sku] || skuEqMeta[sku.toUpperCase()] || null;
          let mappedSku = skuMap[sku] || skuMap[sku.toUpperCase()] || sku;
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
            variation: item.item.variation_attributes ? item.item.variation_attributes.map(v => v.value_name).join(', ') : 'N/A'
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

      // Mapear campos comunes del destinatario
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

      // Resolver el comercio del holding dueño de los productos (con fallback a integration.comercio)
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

      const targetCtx = await resolveCommerceOperationalContext(
        resolvedCommerce,
        integration.merchant_id,
        commerceContextCache
      );
      const firstMatchedForTarget = Object.values(matchedProductsBySku).find(
        p => p && p.comercio === resolvedCommerce && p.merchant_id
      );
      const resolvedMerchantId = firstMatchedForTarget?.merchant_id || targetCtx.merchantId || integration.merchant_id;
      const resolvedWarehouseId = targetCtx.warehouseId || defaultCtx.warehouseId;
      const resolvedSucursalPickeo = targetCtx.sucursalPickeo || defaultCtx.sucursalPickeo;

      if (resolvedCommerce !== integration.comercio) {
        console.log(`🎯 Pedido ${groupId} enrutado automáticamente a "${resolvedCommerce}" (Sucursal: ${resolvedSucursalPickeo}) [${resolutionReason}]`);
      }

      // Resolver número de pedido usando la configuración de prefijos del comercio resuelto
      let orderNumber = groupId.trim();
      if (targetCtx.prefijoOrigen && orderNumber.toUpperCase().startsWith(targetCtx.prefijoOrigen)) {
        orderNumber = orderNumber.substring(targetCtx.prefijoOrigen.length).trim();
      }
      let finalGroupId = orderNumber;
      if (targetCtx.agregarPrefijo && targetCtx.siglaComercio) {
        if (!orderNumber.toUpperCase().startsWith(targetCtx.siglaComercio)) {
          finalGroupId = `${targetCtx.siglaComercio}${orderNumber}`;
        }
      }

      // B. Verificar si el pedido ya existe en el WMS (buscando dentro de los comercios del holding y número de pedido base para evitar duplicados por marcas hermanas)
      const cleanMeliId = groupId.replace(/\D/g, "");
      const { data: existingOrders } = await supabase
        .from('orders')
        .select('id, status, estado_wms, stock_descontado, comercio, external_order_number, tracking_number, raw_meli_data, total_value, sku, item, cantidad, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_complement, created_at, sucursal_pickeo')
        .in('comercio', holdingComercios)
        .eq('external_platform', 'MercadoLibre')
        .ilike('external_order_number', `%${cleanMeliId}`);

      const existingOrder = (existingOrders && existingOrders.length > 0) ? existingOrders[0] : null;

      let localOrderId = null;

      if (existingOrder) {
        if (existingOrder.estado_wms === 'Entregado') {
          continue;
        }
        localOrderId = existingOrder.id;
        const existingRaw = existingOrder.raw_meli_data || {};
        const isWmsItemsEdited = existingOrder.wms_items_edited === true || existingRaw.wms_items_edited === true;
        const isWmsShippingEdited = existingOrder.wms_shipping_edited === true || existingRaw.wms_shipping_edited === true;

        // Detectar si el pedido local es un registro viejo/fantasma colisionado
        const incomingDate = group.date_created ? new Date(group.date_created) : new Date();
        const existingDate = existingOrder.created_at ? new Date(existingOrder.created_at) : null;
        const daysDiff = existingDate ? (incomingDate - existingDate) / (1000 * 60 * 60 * 24) : 0;
        const isStaleCollision = (daysDiff > 15 || daysDiff < -15 || (existingOrder.status === 'despachado' && ['ready_to_ship', 'handling'].includes(shippingStatus)));

        // Si se canceló en MercadoLibre, reflejar status='cancelado' y cancelar estado_wms SOLO si aún no está en preparación/pickeado/despachado
        if (isCancelled && existingOrder.status !== 'cancelado') {
          const currentWmsState = (existingOrder.estado_wms || 'En procesamiento').trim().toLowerCase();
          const estadosWmsProtegidos = ['en preparación', 'pickeado', 'listo para retiro', 'despachado', 'incidencia', 'entregado', 'retirado', 'archivado'];
          const cancelPayload = {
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
          console.log(`🚫 Pedido ${finalGroupId} cancelado en MercadoLibre. Actualizado en WMS (estado_wms: ${cancelPayload.estado_wms || existingOrder.estado_wms}).`);
        } else if (isStaleCollision) {
          console.log(`⚠️ Colisión o desactualización detectada para pedido ${finalGroupId} (WMS: ${existingOrder.status} ${existingOrder.created_at}, ML: ${shippingStatus} ${group.date_created}). Sobreescribiendo con datos reales de MercadoLibre.`);

          const updatePayload = {
            merchant_id: resolvedMerchantId,
            comercio: resolvedCommerce,
            payment_status: group.status,
            total_value: group.total_value,
            customer_name: customerName,
            customer_phone: customerPhone,
            shipping_address: shippingAddress,
            shipping_city: shippingCity,
            shipping_complement: shippingComplement,
            tracking_number: meliTrackingNumber || existingOrder.tracking_number,
            raw_meli_data: {
              ...(Array.isArray(group.orders) ? { orders: group.orders } : group.orders),
              ...(shippingData ? { shipping: shippingData } : {}),
              ...(shippingStatus ? { shipping_status: shippingStatus } : {})
            },
            shipping_method: shippingMethod,
            item: flatItemName,
            cantidad: flatQuantity,
            sku: flatSku,
            status: targetStatus,
            estado_wms: targetStatus === 'entregado'
              ? 'Entregado'
              : (targetStatus === 'despachado' ? 'Despachado' : (targetStatus === 'cancelado' ? 'Cancelado' : (existingOrder.estado_wms || 'En procesamiento'))),
            sucursal_pickeo: resolvedSucursalPickeo || existingOrder.sucursal_pickeo,
            created_at: group.date_created
          };

          await supabase.from('orders').update(updatePayload).eq('id', existingOrder.id);

          // Eliminar items obsoletos y registrar los reales
          await supabase.from('order_items').delete().eq('order_id', localOrderId);
          await insertOrderItems(
            localOrderId,
            itemQuantities,
            itemsList,
            resolvedCommerce,
            resolvedMerchantId,
            resolvedWarehouseId,
            accessToken,
            matchedProductsBySku,
            commerceContextCache,
            integration.merchant_id
          );
          console.log(`✅ Pedido ${finalGroupId} reactivado y sincronizado con éxito (${resolvedCommerce}).`);
        } else {
          // Actualización normal (respetando el comercio actual del pedido, incl. reasignaciones manuales)
          const existingCtx = await resolveCommerceOperationalContext(
            existingOrder.comercio || resolvedCommerce,
            integration.merchant_id,
            commerceContextCache
          );
          const updatePayload = {
            payment_status: group.status,
            raw_meli_data: {
              ...(Array.isArray(group.orders) ? { orders: group.orders } : group.orders),
              ...(shippingData ? { shipping: shippingData } : {}),
              ...(shippingStatus ? { shipping_status: shippingStatus } : {}),
              ...(existingRaw.admin_notes ? { admin_notes: existingRaw.admin_notes } : {}),
              ...(existingRaw.wms_admin_notes ? { wms_admin_notes: existingRaw.wms_admin_notes } : {}),
              ...(existingRaw.internal_notes ? { internal_notes: existingRaw.internal_notes } : {}),
              ...(existingRaw.wms_on_hold ? { wms_on_hold: existingRaw.wms_on_hold } : {}),
              ...(isWmsItemsEdited ? { wms_items_edited: true } : {}),
              ...(isWmsShippingEdited ? { wms_shipping_edited: true } : {}),
              ...((existingRaw.wms_custom_edited || isWmsItemsEdited || isWmsShippingEdited) ? { wms_custom_edited: true } : {})
            },
            shipping_method: shippingMethod
          };

          if (meliTrackingNumber && !existingOrder.tracking_number) {
            updatePayload.tracking_number = meliTrackingNumber;
          }

          if (!existingOrder.sucursal_pickeo) {
            updatePayload.sucursal_pickeo = existingCtx.sucursalPickeo || resolvedSucursalPickeo;
          }

          const existingWmsLow = (existingOrder.estado_wms || '').toLowerCase().trim();
          if (targetStatus === 'entregado' && !['entregado', 'cancelado', 'archivado'].includes(existingWmsLow)) {
            updatePayload.status = 'entregado';
            updatePayload.estado_wms = 'Entregado';
            updatePayload.closed_by_automation = 'auto-marketplace-delivered-to-entregado';
          } else {
            const terminalStatuses = ['despachado', 'listo para retiro', 'cancelado', 'entregado', 'retirado'];
            const wmsAlreadyTerminal = ['despachado', 'listo para retiro', 'cancelado', 'archivado', 'entregado', 'retirado'].includes(existingWmsLow) || existingOrder.stock_descontado === true;
            if (!wmsAlreadyTerminal && !terminalStatuses.includes(existingOrder.status)) {
              if (targetStatus === 'despachado') {
                updatePayload.status = 'despachado';
                updatePayload.estado_wms = 'Despachado';
              }
            }
          }

          await supabase
            .from('orders')
            .update(updatePayload)
            .eq('id', existingOrder.id);
          console.log(`📝 Actualizado pedido local ${finalGroupId} (Comercio: ${existingOrder.comercio}, Estado: ${targetStatus}, SLA: ${formattedSla})`);

          // Verificar si tiene ítems registrados (solo si no fue editado en WMS)
          if (!isWmsItemsEdited) {
            const { data: existingItems, error: itemsCheckErr } = await supabase
              .from('order_items')
              .select('id')
              .eq('order_id', localOrderId);

            if (!itemsCheckErr && (!existingItems || existingItems.length === 0)) {
              const effComercio = existingOrder.comercio || resolvedCommerce;
              const effCtx = await resolveCommerceOperationalContext(effComercio, integration.merchant_id, commerceContextCache);
              await insertOrderItems(
                localOrderId,
                itemQuantities,
                itemsList,
                effComercio,
                effCtx.merchantId || resolvedMerchantId,
                effCtx.warehouseId || resolvedWarehouseId,
                accessToken,
                matchedProductsBySku,
                commerceContextCache,
                integration.merchant_id
              );
            }
          }
        }
      } else {
        // C. Es un pedido nuevo: registrar en WMS
        if (isCancelled) {
          console.log(`ℹ️ Pedido ${groupId} está cancelado en origen y no existe localmente. Omitiendo creación.`);
          continue;
        }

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
          sucursal_pickeo: resolvedSucursalPickeo,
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
          console.error(`❌ Error al insertar pedido local ${finalGroupId}:`, insErr.message);
          continue;
        }

        console.log(`📥 Insertado nuevo pedido local ${finalGroupId} en comercio "${resolvedCommerce}" (Sucursal: ${resolvedSucursalPickeo}) con estado 'para procesar'`);
        localOrderId = newOrder.id;

        // Registrar items en order_items
        if (localOrderId) {
          await insertOrderItems(
            localOrderId,
            itemQuantities,
            itemsList,
            resolvedCommerce,
            resolvedMerchantId,
            resolvedWarehouseId,
            accessToken,
            matchedProductsBySku,
            commerceContextCache,
            integration.merchant_id
          );
        }

        // Transicionar al estado real final mapeado sólo si el pedido ya venía despachado o cancelado desde MercadoLibre
        if (targetStatus === 'despachado' || targetStatus === 'cancelado') {
          console.log(`🔄 Transicionando estado final de la orden a '${targetStatus}'...`);
          const { error: statusUpdateErr } = await supabase
            .from('orders')
            .update({ 
              status: targetStatus, 
              estado_wms: targetStatus === 'despachado' ? 'Despachado' : 'Cancelado' 
            })
            .eq('id', localOrderId);

          if (statusUpdateErr) {
            console.error(`   ❌ Error al transicionar a estado ${targetStatus}:`, statusUpdateErr.message);
          } else {
            console.log(`   ✅ Estado de la orden transicionado exitosamente a '${targetStatus}' (Trigger de stock disparado).`);
          }
        }
      }
    }
  } catch (error) {
    console.error(`❌ Error sincronizando pedidos para el comercio ${integration.comercio}:`, error.message);
    throw error;
  }
}

/**
 * Descarga la etiqueta de despacho en PDF y la codifica en Base64
 */
async function downloadMeliLabel(shippingId, accessToken) {
  if (!shippingId || shippingId === 'N/A') return null;

  const url = `https://api.mercadolibre.com/shipment_labels?shipment_ids=${shippingId}&savePdf=Y`;

  try {
    const res = await fetch(url, {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });

    if (!res.ok) {
      console.warn(`⚠️ No se pudo descargar la etiqueta para despacho ${shippingId}. Status: ${res.status}`);
      return null;
    }

    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      const buffer = await res.arrayBuffer();
      return Buffer.from(buffer).toString('base64');
    }

    return null;
  } catch (e) {
    console.error(`Error descargando etiqueta MercadoLibre para despacho ${shippingId}:`, e.message);
    return null;
  }
}

/**
 * Sincroniza el catálogo completo de productos (publicaciones y variaciones) de un vendedor
 */
async function syncMerchantProducts(integration) {
  console.log('\n--> Sincronizando catálogo de productos desde MercadoLibre...');

  // 1. Cargar equivalencias de SKU para todo el holding
  const holdingComercios = await resolveHoldingComercios(integration.comercio);
  const { skuMap } = await loadHoldingSkuEquivalences(holdingComercios);

  // 2. Obtener credenciales OAuth activas
  const credentials = await getValidAccessToken(integration);
  if (!credentials) {
    throw new Error("No se pudo obtener sesión activa (token expirado o inválido)");
  }

  const { accessToken, userId } = credentials;

  try {
    let offset = 0;
    let limit = 50;
    let hasMore = true;
    let allItemIds = [];

    // Fase A: Obtener todos los item IDs del seller
    while (hasMore) {
      const searchUrl = `https://api.mercadolibre.com/users/${userId}/items/search?limit=${limit}&offset=${offset}`;
      const response = await fetch(searchUrl, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });

      if (!response.ok) {
        throw new Error(`Error al buscar items del vendedor: Status ${response.status}`);
      }

      const json = await response.json();
      const results = json.results || [];
      allItemIds.push(...results);

      offset += results.length;
      hasMore = results.length > 0 && json.paging && json.paging.total > offset;
    }

    console.log(`Se encontraron ${allItemIds.length} publicaciones de productos en MercadoLibre.`);

    // Fase B: Obtener detalles de productos en lotes y guardar/actualizar en Supabase
    const batchSize = 20;
    for (let i = 0; i < allItemIds.length; i += batchSize) {
      const batch = allItemIds.slice(i, i + batchSize);
      console.log(`Procesando lote de productos ${i + 1} a ${Math.min(i + batchSize, allItemIds.length)} de ${allItemIds.length}...`);

      const multigetUrl = `https://api.mercadolibre.com/items?ids=${batch.join(',')}`;
      const response = await fetch(multigetUrl, {
        headers: { 'Authorization': `Bearer ${accessToken}` }
      });

      if (!response.ok) {
        console.error(`⚠️ Error al obtener detalles de lote: Status ${response.status}`);
        continue;
      }

      const itemsDetails = await response.json();

      for (const itemWrapper of itemsDetails) {
        if (itemWrapper.code !== 200 || !itemWrapper.body) {
          console.warn(`⚠️ Error en publicación individual de lote: Code ${itemWrapper.code}`);
          continue;
        }

        const itemDetail = itemWrapper.body;
        const mainMeliImgRaw = itemDetail.pictures?.[0]?.secure_url || itemDetail.secure_thumbnail || itemDetail.thumbnail || null;
        const mainMeliImg = mainMeliImgRaw ? String(mainMeliImgRaw).replace(/^http:\/\//i, 'https://') : null;

        // Comprobar si el producto tiene variaciones
        if (itemDetail.variations && itemDetail.variations.length > 0) {
          for (const variation of itemDetail.variations) {
            let rawSku = getMeliSku(variation, variation.id.toString());
            let cleanSku = rawSku.trim().replace(/\s+/g, '');

            // Nombre descriptivo de la variación
            let variantName = itemDetail.title;
            if (variation.attribute_combinations && variation.attribute_combinations.length > 0) {
              const combos = variation.attribute_combinations.map(a => a.value_name).filter(Boolean).join(', ');
              if (combos) variantName += ` - ${combos}`;
            }

            let varImg = mainMeliImg;
            if (Array.isArray(variation.picture_ids) && variation.picture_ids.length > 0 && Array.isArray(itemDetail.pictures)) {
              const matchedPic = itemDetail.pictures.find(p => p.id === variation.picture_ids[0]);
              if (matchedPic?.secure_url || matchedPic?.url) {
                varImg = String(matchedPic.secure_url || matchedPic.url).replace(/^http:\/\//i, 'https://');
              }
            }

            const productDataToSave = {
              comercio: integration.comercio,
              platform: 'MercadoLibre',
              sku: cleanSku,
              name: variantName,
              image_url: varImg
            };

            await saveOrUpdateProduct(productDataToSave, skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku, holdingComercios);
          }
        } else {
          // Publicación sin variaciones
          let rawSku = getMeliSku(itemDetail, itemDetail.id);
          let cleanSku = rawSku.trim().replace(/\s+/g, '');

          const productDataToSave = {
            comercio: integration.comercio,
            platform: 'MercadoLibre',
            sku: cleanSku,
            name: itemDetail.title,
            image_url: mainMeliImg
          };

          await saveOrUpdateProduct(productDataToSave, skuMap[cleanSku] || skuMap[cleanSku.toUpperCase()] || cleanSku, holdingComercios);
        }
      }
    }
  } catch (error) {
    console.error(`❌ Error sincronizando catálogo para el comercio ${integration.comercio}:`, error.message);
    throw error;
  }
}

// Helper para guardar o actualizar producto
async function saveOrUpdateProduct(productData, masterSku = null, holdingComercios = null) {
  try {
    const { error } = await supabase
      .from('synced_products')
      .upsert([productData], { onConflict: 'comercio,platform,sku' });

    if (error) {
      console.error(`   ❌ Error al sincronizar SKU ${productData.sku} en synced_products:`, error.message);
    } else {
      console.log(`   📥 Sincronizado SKU ${productData.sku} en synced_products`);
    }

    if (productData.image_url && productData.comercio) {
      const targetComercios = Array.isArray(holdingComercios) && holdingComercios.length > 0
        ? holdingComercios
        : [productData.comercio];
      const targetSkus = [...new Set([productData.sku, masterSku].filter(Boolean))];
      for (const s of targetSkus) {
        await supabase
          .from('products')
          .update({ image_url: productData.image_url })
          .in('comercio', targetComercios)
          .neq('status', 'archived')
          .ilike('sku', escapeLikePattern(s))
          .or('image_url.is.null,image_url.eq.');
      }
    }
  } catch (err) {
    console.error(`   ❌ Error general al procesar SKU ${productData.sku}:`, err.message);
  }
}

// Helper para obtener SKU de MercadoLibre
function getMeliSku(itemOrVariation, fallback) {
  let sku = itemOrVariation.seller_custom_field || 'Sin SKU';
  if ((sku === 'Sin SKU' || sku === '') && itemOrVariation.attributes) {
    const skuAttr = itemOrVariation.attributes.find(a => a.id === 'SELLER_SKU');
    if (skuAttr && skuAttr.value_name) sku = skuAttr.value_name;
  }
  sku = sku.trim().replace(/\s+/g, '');
  if (sku === 'SinSKU' || sku === 'SinSKU' || sku === '') {
    return fallback;
  }
  return sku;
}

// Helper para obtener código de barras
function getBarcodeFromAttributes(attributes, fallback) {
  if (!attributes) return fallback;
  const barcodeAttr = attributes.find(a => a.id === 'GTIN' || a.id === 'EAN' || a.id === 'UPC');
  return barcodeAttr && barcodeAttr.value_name ? barcodeAttr.value_name.trim() : fallback;
}

// Ejecutar script solo cuando se invoca directamente desde CLI
if (require.main === module) {
  syncMeliData();
}

module.exports = {
  normalizeRut,
  escapeLikePattern,
  isAutoCreatedMeliProduct,
  resolveHoldingComercios,
  loadHoldingSkuEquivalences,
  resolveCommerceOperationalContext,
  matchProductInHolding,
  resolveOrderRoutingForHolding
};
