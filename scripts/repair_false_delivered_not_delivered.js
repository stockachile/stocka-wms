const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (m) process.env[m[1]] = (m[2] || '').trim().replace(/^['"]|['"]$/g, '');
  });
}

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const ENVIAME_API_KEY = process.env.ENVIAME_API_KEY;

function mapStatusToGlobal(statusName, code) {
  const c = String(code || '').trim().toUpperCase();
  const s = String(statusName || '').trim().toLowerCase();
  if (s.includes('rechazado por courier')) return 'SIN MOVIMIENTO';
  if (
    ['NOT_DELIVERED', 'RETURN_DELIVERED', 'RETURNED', 'RETURN_IN_TRANSIT', 'RETURN_TO_ORIGIN', 'ALLEGEDLY_LOST_SHIPMENT', 'LOST', 'LOST_SHIPMENT', 'DAMAGED', 'DAMAGED_SHIPMENT', 'EXPIRED', 'ON_HOLD', 'HOLD', 'EXCEPTION', 'CANCELLED', 'CANCELED', 'FAILED_DELIVERY'].includes(c) ||
    /(devoluci[oó]n|devuelto|returned|return_delivered|entregado al remitente|entregado en origen|devuelto a origen|retorno a origen)/i.test(s) ||
    /(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|failed_delivery|delivery_failed|attempted_delivery)/i.test(s) ||
    /(requiere soluci[oó]n|pendiente - requiere|retenid|excepci[oó]n|siniestr|extraviad|allegedly_lost|da[nñ]ad|averiad|expirad|no hay quien reciba|sin moradores|domicilio cerrado|fallid|failed|cancel|anula|rechazad)/i.test(s)
  ) {
    return 'ALERTA';
  }
  if (
    c === 'DELIVERED_PUDO' ||
    /(transito|tránsito|ruta|reparto|camino|planta|admitid|disponible para retiro|cambio de direcci|cambió de direcci|entregad|delivered)/i.test(s) ||
    (s.includes('retirado por courier') && !s.includes('no retirado'))
  ) {
    return 'DESPACHADO';
  }
  return 'SIN MOVIMIENTO';
}

function classifyLiveEnviame(statusName, statusCode) {
  const c = String(statusCode || '').trim().toUpperCase();
  const s = String(statusName || '').trim().toLowerCase();

  if (['RETURN_DELIVERED', 'RETURNED', 'RETURN_IN_TRANSIT', 'RETURN_TO_ORIGIN'].includes(c) || /(devoluci[oó]n|devuelto|returned|return_delivered)/i.test(s)) {
    return { norm: 'DEVOLUCIÓN', isDelivered: false };
  }
  if (
    ['NOT_DELIVERED', 'ALLEGEDLY_LOST_SHIPMENT', 'LOST', 'LOST_SHIPMENT', 'DAMAGED', 'DAMAGED_SHIPMENT', 'EXPIRED', 'ON_HOLD', 'HOLD', 'EXCEPTION', 'CANCELLED', 'CANCELED', 'FAILED_DELIVERY'].includes(c) ||
    /(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|not_delivered|not delivered|undelivered|extraviad|allegedly_lost|da[nñ]ad|expirad|retenid|no hay quien reciba|fallid|failed|siniestr|cancel|anula)/i.test(s)
  ) {
    return { norm: 'ALERTA', isDelivered: false };
  }
  if (c === 'DELIVERED_PUDO' || s.includes('disponible para retiro')) {
    return { norm: 'EN TRÁNSITO', isDelivered: false };
  }
  if (
    ['DELIVERED_DOM', 'DELIVERED', 'DELIVERED_OFFICE'].includes(c) ||
    (/(entregad|delivered|entrega exitosa|recibido conforme)/i.test(s) && !/(no pudo|no entregad|devoluc|devuel|remitente|origen|disponible para retiro)/i.test(s))
  ) {
    return { norm: 'ENTREGADO', isDelivered: true };
  }
  if (/(reparto|tránsito|transito|planta|ruta|camino|admitid|retirado por courier|cambio de direcci|cambió de direcci)/i.test(s)) {
    return { norm: 'EN TRÁNSITO', isDelivered: false };
  }
  return { norm: 'SIN MOVIMIENTO', isDelivered: false };
}

function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function parseChileTsSql(rawTs) {
  if (!rawTs || !/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(String(rawTs).trim())) {
    return 'NOW()';
  }
  return `(TIMESTAMP ${sqlLiteral(String(rawTs).trim())} AT TIME ZONE 'America/Santiago')`;
}

function repairTrackingHistory(hist, liveStatusName, liveNorm, liveTsIso) {
  const arr = Array.isArray(hist) ? hist.map(e => ({ ...e })) : [];
  for (const item of arr) {
    const st = String(item?.status || '').toLowerCase();
    if (/(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|not_delivered)/i.test(st)) {
      item.norm = 'ALERTA';
    } else if (/(devoluci[oó]n|devuel|return_delivered)/i.test(st)) {
      item.norm = 'DEVOLUCIÓN';
    } else if (/(extraviad|da[nñ]ad|retenid|expirad|no hay quien reciba)/i.test(st)) {
      item.norm = 'ALERTA';
    }
  }
  const last = arr.length > 0 ? arr[arr.length - 1] : null;
  if (!last || String(last.status || '').toLowerCase() !== String(liveStatusName || '').toLowerCase() || last.norm !== liveNorm) {
    arr.push({
      at: liveTsIso,
      norm: liveNorm,
      source: 'enviame_shipments',
      status: liveStatusName
    });
  }
  return arr;
}

async function fetchLiveDelivery(deliveryId) {
  const res = await fetch(`https://api.enviame.io/api/s2/v2/deliveries/${deliveryId}`, {
    headers: { Accept: 'application/json', 'api-key': ENVIAME_API_KEY }
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json.data || null;
}

async function runInBatches(items, concurrency, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const res = await Promise.all(items.slice(i, i + concurrency).map(fn));
    out.push(...res);
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const syncShipments = args.includes('--sync-shipments');
  const sqlOutIdx = args.indexOf('--generate-sql');
  const sqlOutPath = sqlOutIdx !== -1 ? args[sqlOutIdx + 1] : null;

  console.log(`=== REPAIR FALSE DELIVERED ("Envío no pudo ser entregado") ===`);
  console.log(`Options: syncShipments=${syncShipments}, sqlOutPath=${sqlOutPath || '(none)'}`);

  // 1. Find ALL orders with estado_wms='Entregado' whose closed_snapshot->shipment->>status matches negative delivery
  const affectedOrders = [];
  let from = 0;
  while (true) {
    const { data, error } = await sb
      .from('orders')
      .select('id, external_order_number, comercio, external_platform, estado_wms, status, transport_status_normalized, enviame_delivery_id, enviame_status, tracking_number, courier, delivered_at, closed_at, closed_by_automation, shopify_order_status, raw_shopify_data, tracking_history, closed_snapshot')
      .eq('estado_wms', 'Entregado')
      .filter('closed_snapshot->shipment->>status', 'ilike', '%no pudo ser entregad%')
      .range(from, from + 199);
    if (error) { console.error(error); process.exit(1); }
    if (!data || data.length === 0) break;
    affectedOrders.push(...data);
    if (data.length < 200) break;
    from += 200;
  }

  console.log(`Found ${affectedOrders.length} Entregado orders closed on "Envío no pudo ser entregado"`);

  // 2. Fetch live Envíame delivery data in batches of 5
  const results = await runInBatches(affectedOrders, 5, async (o) => {
    const deliveryId = String(o.enviame_delivery_id || o.closed_snapshot?.shipment?.source_id || '').trim();
    if (!deliveryId) return { order: o, deliveryId: null, live: null };
    const live = await fetchLiveDelivery(deliveryId);
    return { order: o, deliveryId, live };
  });

  const toReopen = [];
  const toRefreshDelivered = [];
  const skipped = [];
  const shopifyDeliveredConflict = [];

  for (const r of results) {
    if (!r.live) {
      skipped.push(r);
      continue;
    }
    const liveStatusName = String(r.live.status?.name || r.live.status || '').trim();
    const liveStatusCode = String(r.live.status?.code || '').trim().toUpperCase();
    const liveAtRaw = r.live.status?.created_at || r.live.updated_at || null;
    const cls = classifyLiveEnviame(liveStatusName, liveStatusCode);
    const liveGlobal = mapStatusToGlobal(liveStatusName, liveStatusCode);

    // Check raw_shopify_data.fulfillments for shipment_status === 'delivered'
    const fulfillments = Array.isArray(r.order.raw_shopify_data?.fulfillments) ? r.order.raw_shopify_data.fulfillments : [];
    const hasShopifyDeliveredFulfillment = fulfillments.some(f =>
      String(f?.status || 'success').toLowerCase() !== 'cancelled' &&
      String(f?.shipment_status || '').toLowerCase() === 'delivered'
    );

    const entry = {
      ...r,
      liveStatusName,
      liveStatusCode,
      liveAtRaw,
      liveNorm: cls.norm,
      isDelivered: cls.isDelivered,
      liveGlobal,
      hasShopifyDeliveredFulfillment
    };

    if (cls.isDelivered) {
      toRefreshDelivered.push(entry);
    } else {
      toReopen.push(entry);
      if (hasShopifyDeliveredFulfillment) {
        shopifyDeliveredConflict.push(entry);
      }
    }
  }

  console.log(`\nLive breakdown:`);
  console.log(`  -> NOT DELIVERED (to reopen): ${toReopen.length}`);
  const byReopenStatus = {};
  for (const x of toReopen) {
    const k = `${x.liveStatusName} (${x.liveStatusCode}) -> norm=${x.liveNorm}`;
    byReopenStatus[k] = (byReopenStatus[k] || 0) + 1;
  }
  Object.entries(byReopenStatus).sort((a,b) => b[1]-a[1]).forEach(([k,v]) => console.log(`       [${v}] ${k}`));
  console.log(`  -> ACTUALLY DELIVERED LATER (to refresh snapshot/delivered_at): ${toRefreshDelivered.length}`);
  console.log(`  -> SKIPPED (no live Envíame data): ${skipped.length}`);
  console.log(`  -> Case A with raw_shopify_data.fulfillments[].shipment_status='delivered': ${shopifyDeliveredConflict.length}`);
  for (const c of shopifyDeliveredConflict) {
    console.log(`       CONFLICT: ${c.order.external_order_number} (${c.order.comercio})`);
  }

  // 3. Optionally sync enviame_shipments and envios_unificados FIRST (when --sync-shipments is passed)
  if (syncShipments) {
    console.log('\nSyncing enviame_shipments and envios_unificados with live Envíame payloads...');
    let updatedShipCount = 0;
    let updatedUniCount = 0;
    const allLive = [...toReopen, ...toRefreshDelivered];

    // Fetch current DB statuses for these delivery IDs so we only update what differs
    const delIds = allLive.map(x => x.deliveryId);
    const dbShipMap = new Map();
    for (let i = 0; i < delIds.length; i += 100) {
      const { data } = await sb.from('enviame_shipments').select('id, status, enviame_updated_at').in('id', delIds.slice(i, i + 100));
      for (const row of (data || [])) dbShipMap.set(String(row.id), row);
    }
    const uniIds = delIds.map(id => `enviame_shipments:${id}`);
    const dbUniMap = new Map();
    for (let i = 0; i < uniIds.length; i += 100) {
      const { data } = await sb.from('envios_unificados').select('id, status, global_status').in('id', uniIds.slice(i, i + 100));
      for (const row of (data || [])) dbUniMap.set(String(row.id), row);
    }

    for (const item of allLive) {
      const d = item.live;
      const curShip = dbShipMap.get(item.deliveryId);
      const curUni = dbUniMap.get(`enviame_shipments:${item.deliveryId}`);
      const nowIso = new Date().toISOString();

      if (!curShip || curShip.status !== item.liveStatusName) {
        const { error: eS } = await sb
          .from('enviame_shipments')
          .update({
            status: item.liveStatusName,
            enviame_updated_at: d.updated_at || null,
            raw_payload: d,
            updated_at: nowIso
          })
          .eq('id', item.deliveryId);
        if (eS) console.error(`  err enviame_shipments ${item.deliveryId}:`, eS.message);
        else updatedShipCount++;
      }

      if (!curUni || curUni.status !== item.liveStatusName || curUni.global_status !== item.liveGlobal) {
        const { error: eU } = await sb
          .from('envios_unificados')
          .update({
            status: item.liveStatusName,
            global_status: item.liveGlobal,
            raw_data: d,
            updated_at: nowIso
          })
          .eq('id', `enviame_shipments:${item.deliveryId}`);
        if (eU) console.error(`  err envios_unificados ${item.deliveryId}:`, eU.message);
        else updatedUniCount++;
      }
    }
    console.log(`Synced: enviame_shipments updated=${updatedShipCount}, envios_unificados updated=${updatedUniCount}`);
  }

  // 4. Generate exact SQL repair transaction if requested
  if (sqlOutPath) {
    const sqlLines = [];
    sqlLines.push('-- Auto-generated remediation SQL for false Entregado orders caused by "Envío no pudo ser entregado"');
    sqlLines.push(`-- Generated at: ${new Date().toISOString()}`);
    sqlLines.push(`-- Reopen (not delivered live): ${toReopen.length} | Refresh snapshot (delivered later): ${toRefreshDelivered.length}`);
    sqlLines.push('BEGIN;');
    sqlLines.push("SELECT set_config('app.allow_admin_reopen', 'true', true);");
    sqlLines.push("SELECT set_config('app.refresh_closed_snapshot', 'true', true);");
    sqlLines.push('');

    // Case A: Reopen non-delivered orders
    sqlLines.push('-- =====================================================================');
    sqlLines.push(`-- CASE A: Reopen ${toReopen.length} orders that are NOT delivered live`);
    sqlLines.push('-- =====================================================================');
    for (const item of toReopen) {
      const o = item.order;
      const targetWms = (item.liveNorm === 'ALERTA' || item.liveNorm === 'DEVOLUCIÓN') ? 'Incidencia' : 'Despachado';
      const targetStatus = targetWms === 'Incidencia' ? 'incidencia' : 'despachado';
      const liveTsIso = item.liveAtRaw ? `${item.liveAtRaw.replace(' ', 'T')}-03:00` : new Date().toISOString();
      const fixedHist = repairTrackingHistory(o.tracking_history, item.liveStatusName, item.liveNorm, liveTsIso);

      // If raw_shopify_data.fulfillments had shipment_status='delivered' from the erroneous sync, neutralize it so extract_marketplace_or_pos_delivery won't immediately re-close
      let extraRawShopifySql = '';
      if (item.hasShopifyDeliveredFulfillment) {
        const cleanedRaw = JSON.parse(JSON.stringify(o.raw_shopify_data));
        cleanedRaw.fulfillments = (cleanedRaw.fulfillments || []).map(f => {
          if (String(f?.shipment_status || '').toLowerCase() === 'delivered') {
            return { ...f, shipment_status: targetWms === 'Incidencia' ? 'attempted_delivery' : 'in_transit' };
          }
          return f;
        });
        extraRawShopifySql = `,\n  raw_shopify_data = ${sqlLiteral(JSON.stringify(cleanedRaw))}::jsonb`;
      }

      sqlLines.push(`-- ${o.comercio} | ${o.external_order_number} (track=${o.tracking_number}, delId=${item.deliveryId}): "${item.liveStatusName}" (${item.liveStatusCode}) -> ${targetWms} (${item.liveNorm})`);
      sqlLines.push(`UPDATE public.orders
SET
  estado_wms = ${sqlLiteral(targetWms)},
  status = ${sqlLiteral(targetStatus)},
  transport_status_normalized = ${sqlLiteral(item.liveNorm)},
  enviame_status = ${sqlLiteral(item.liveStatusName)},
  delivered_at = NULL,
  closed_at = NULL,
  closed_by_automation = NULL,
  closed_snapshot = NULL,
  admin_reopened_at = NULL,
  tracking_history = ${sqlLiteral(JSON.stringify(fixedHist))}::jsonb${extraRawShopifySql}
WHERE id = ${sqlLiteral(o.id)}::uuid
  AND estado_wms = 'Entregado';`);

      const auditDetails = {
        previous_wms_status: 'Entregado',
        new_wms_status: targetWms,
        live_enviame_status: item.liveStatusName,
        live_enviame_code: item.liveStatusCode,
        normalized_status: item.liveNorm,
        delivery_id: item.deliveryId,
        tracking: o.tracking_number,
        reason: 'Corrección automática de falso cierre Entregado provocado por "Envío no pudo ser entregado" (migración 20261228)',
        changes: [
          `Pedido reabierto de "Entregado" a "${targetWms}" según estado real en Envíame: "${item.liveStatusName}" (${item.liveNorm})`
        ]
      };
      sqlLines.push(`INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
VALUES (
  ${sqlLiteral(o.id)}::uuid,
  NULL,
  'Sistema WMS (Corrección 20261228)',
  'Corrección de Falso Entregado por Transporte',
  ${sqlLiteral(JSON.stringify(auditDetails))}::jsonb
);`);
      sqlLines.push('');
    }

    // Case B: Refresh delivered_at, tracking_history and closed_snapshot for orders that WERE delivered later
    sqlLines.push('-- =====================================================================');
    sqlLines.push(`-- CASE B: Refresh ${toRefreshDelivered.length} orders that WERE delivered later`);
    sqlLines.push('-- =====================================================================');
    for (const item of toRefreshDelivered) {
      const o = item.order;
      const liveTsSql = parseChileTsSql(item.liveAtRaw);
      const liveTsIso = item.liveAtRaw ? `${item.liveAtRaw.replace(' ', 'T')}-03:00` : new Date().toISOString();
      const fixedHist = repairTrackingHistory(o.tracking_history, item.liveStatusName, 'ENTREGADO', liveTsIso);

      sqlLines.push(`-- ${o.comercio} | ${o.external_order_number} (delId=${item.deliveryId}): delivered at ${item.liveAtRaw}`);
      sqlLines.push(`UPDATE public.orders
SET
  enviame_status = ${sqlLiteral(item.liveStatusName)},
  delivered_at = ${liveTsSql},
  tracking_history = ${sqlLiteral(JSON.stringify(fixedHist))}::jsonb,
  closed_snapshot = NULL
WHERE id = ${sqlLiteral(o.id)}::uuid
  AND estado_wms = 'Entregado';`);
    }

    sqlLines.push('');
    sqlLines.push('COMMIT;');
    fs.writeFileSync(sqlOutPath, sqlLines.join('\n'), 'utf8');
    console.log(`\nGenerated SQL remediation file: ${sqlOutPath} (${sqlLines.length} lines)`);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
