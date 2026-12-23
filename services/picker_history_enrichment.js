/**
 * WMS STOCKA — Servicio de enriquecimiento de historial Picker -> WMS
 *
 * Recupera y persiste `picker_status`, `picker_operator`, `picker_last_synced_at`,
 * `picker_scanned_label` y `picker_history_snapshot` para pedidos ya procesados
 * (`Pickeado`, `Listo para retiro`, `Despachado`, `Entregado`) que quedaron sin
 * trazabilidad del Picker en la tabla `orders` del WMS.
 *
 * Para pedidos en estado `Entregado`, actualizar `picker_history_snapshot` dispara
 * automáticamente el trigger `zz_seal_order_closed_snapshot`, re-sellando
 * `closed_snapshot.picking` sin reabrir ni alterar el estado del pedido.
 */

const PICKER_DATE_TOLERANCE_MS = 18 * 60 * 60 * 1000;
const COMPLETED_STATUSES = [
  'COMPLETADO',
  'COMPLETADO-ASISTIDO',
  'LISTO PARA RETIRO',
  'RETIRADO'
];
const COMPLETED_STATUSES_SET = new Set(COMPLETED_STATUSES);

function extractPickerOrderPrefix(rawKey) {
  if (!rawKey) return '';
  const clean = String(rawKey).trim().replace(/^#/, '').trim().toUpperCase();
  if (!clean) return '';
  const sepMatch = clean.match(/^([A-Z][A-Z0-9]{1,9})[#\-_\s]+(?=[A-Z0-9#\-_\s]*\d)/);
  if (sepMatch) return sepMatch[1];
  const directMatch = clean.match(/^([A-Z]{2,10})(\d{3,})$/);
  if (directMatch) return directMatch[1];
  return '';
}

function arePickerCommercesCompatible(comA, comB) {
  const a = String(comA || '').trim().toUpperCase();
  const b = String(comB || '').trim().toUpperCase();
  if (!a || !b) return true;
  if (a === b) return true;
  const stripLegal = (s) =>
    s.replace(/\b(LTDA\.?|SPA|S\.?P\.?A\.?|S\.?A\.?|E\.?I\.?R\.?L\.?)\b/gi, '').replace(/[^A-Z0-9]/g, '');
  const na = stripLegal(a);
  const nb = stripLegal(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 4 && (na.startsWith(nb) || nb.startsWith(na));
}

function extractPickerRowTimestampMs(row) {
  if (!row) return 0;
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : 0;
  const updatedMs = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  const rawFechaRetiro = String(row.fecha_retiro || '').trim();
  let retiroMs = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawFechaRetiro)) {
    const rawHoraRetiro = String(row.hora_retiro || '').trim();
    const horaRetPart = /^\d{2}:\d{2}(:\d{2})?$/.test(rawHoraRetiro)
      ? (rawHoraRetiro.length === 5 ? `${rawHoraRetiro}:00` : rawHoraRetiro)
      : '12:00:00';
    const parsedRet = new Date(`${rawFechaRetiro}T${horaRetPart}-03:00`).getTime();
    if (!Number.isNaN(parsedRet)) retiroMs = parsedRet;
  }
  const rawFecha = String(row.fecha || '').trim();
  let fechaMs = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawFecha)) {
    const rawHora = String(row.hora || '').trim();
    const horaPart = /^\d{2}:\d{2}(:\d{2})?$/.test(rawHora)
      ? (rawHora.length === 5 ? `${rawHora}:00` : rawHora)
      : '12:00:00';
    const parsed = new Date(`${rawFecha}T${horaPart}-03:00`).getTime();
    if (!Number.isNaN(parsed)) fechaMs = parsed;
  }
  if (retiroMs) return Math.max(retiroMs, updatedMs || 0);
  if (fechaMs && createdMs) {
    if (Math.abs(createdMs - fechaMs) > 2 * 24 * 60 * 60 * 1000) return fechaMs;
    return createdMs;
  }
  return updatedMs || createdMs || fechaMs || 0;
}

function getOrderPickerSkuTokens(order) {
  const tokens = new Set();
  if (!order) return tokens;
  const addTok = (val) => {
    const clean = String(val || '').trim().replace(/\s*\(x\d+\)\s*$/i, '').trim().toUpperCase();
    if (clean && clean !== '-' && clean !== 'SKU-TEMP') tokens.add(clean);
  };
  if (order.sku) {
    String(order.sku).split(/[,;|/]/).forEach(addTok);
  }
  if (Array.isArray(order.order_items)) {
    order.order_items.forEach(oi => {
      if (!oi) return;
      addTok(oi.sku);
      const p = oi.products;
      if (p) {
        addTok(p.sku);
        addTok(p.barcode);
        addTok(p.barcode_wms);
        if (Array.isArray(p.alternate_barcodes)) p.alternate_barcodes.forEach(addTok);
        if (Array.isArray(p.options?.alternate_barcodes)) p.options.alternate_barcodes.forEach(addTok);
      }
    });
  }
  return tokens;
}

function evaluatePickerRowSkuMatch(order, row) {
  const orderTokens = getOrderPickerSkuTokens(order);
  if (orderTokens.size === 0) return null;
  const rawSummary = String(row?.items_summary || row?.sku || '').trim();
  if (!rawSummary || rawSummary === '-' || /^datos no disponibles$/i.test(rawSummary) || /^sin sku/i.test(rawSummary) || /^#n\/a/i.test(rawSummary)) {
    return null;
  }
  const rowTokens = [];
  rawSummary.split(',').forEach(part => {
    const cleaned = part
      .trim()
      .replace(/\s*\(\d+\/\d+\)\s*$/, '')
      .replace(/\s*\[[^\]]*\]\s*$/g, '')
      .trim();
    cleaned.split('|').forEach(sub => {
      const t = sub.trim().toUpperCase();
      if (t && t !== '-' && t !== 'SIN SKU' && t !== '#N/A') {
        rowTokens.push(t);
        if (t.includes('-')) {
          t.split('-').forEach(seg => {
            const st = seg.trim();
            if (st.length >= 4) rowTokens.push(st);
          });
        }
      }
    });
  });
  if (rowTokens.length === 0) return null;
  return rowTokens.some(rt => orderTokens.has(rt));
}

function resolveCommerceSigla(comercio, siglasMap) {
  const comUpper = String(comercio || '').trim().toUpperCase();
  if (!comUpper) return '';
  if (siglasMap && siglasMap.has(comUpper)) return siglasMap.get(comUpper);
  const alphaOnly = comUpper.replace(/[^A-Z0-9]/g, '');
  return alphaOnly.length >= 3 ? alphaOnly.slice(0, 3) : '';
}

function doesPickerRowMatchOrder(order, row, rowType = 'history_logs', siglasMap = null) {
  if (!order || !row) return false;

  const ordExt = String(order.external_order_number || '').trim();
  const ordClean = ordExt.replace(/^#/, '').trim().toUpperCase();
  const ordCompact = ordClean.replace(/[#\-_\s]+/g, '');
  const ordDigits = ordClean.replace(/\D/g, '');
  const ordPrefix = extractPickerOrderPrefix(ordClean);
  const ordCom = String(order.comercio || '').trim().toUpperCase();
  const ordSigla = resolveCommerceSigla(ordCom, siglasMap);
  const ordIdUp = order.id ? String(order.id).trim().toUpperCase() : '';

  const rowPedRaw = String(row.order_number || row.pedido || '').trim();
  if (!rowPedRaw) return false;
  const rowClean = rowPedRaw.replace(/^#/, '').trim().toUpperCase();
  const rowCompact = rowClean.replace(/[#\-_\s]+/g, '');
  const rowDigits = rowClean.replace(/\D/g, '');
  const rowPrefix = extractPickerOrderPrefix(rowClean);
  const rowCom = String(row.comercio || '').trim().toUpperCase();

  // 1. Identidad de folio / prefijo
  const isUuidMatch = Boolean(ordIdUp && (rowClean === ordIdUp || rowPedRaw.toUpperCase() === ordIdUp));
  if (!isUuidMatch) {
    if (!ordDigits || !rowDigits || ordDigits !== rowDigits) {
      if (rowClean !== ordClean && rowCompact !== ordCompact) return false;
    }
    if (rowPrefix) {
      const ordComAlpha = ordCom.replace(/[^A-Z0-9]/g, '');
      const prefixMatches =
        (ordPrefix && rowPrefix === ordPrefix) ||
        (ordSigla && rowPrefix === ordSigla) ||
        (ordComAlpha && rowPrefix.length >= 3 && ordComAlpha.startsWith(rowPrefix)) ||
        (ordPrefix && ordPrefix.length >= 3 && rowPrefix.startsWith(ordPrefix));
      if (!prefixMatches) return false;
    }
  }

  // 2. Comercio (sucursal_pickups / active_orders)
  if (rowCom && ordCom && !arePickerCommercesCompatible(ordCom, rowCom)) {
    return false;
  }

  // 3. Validación cronológica estricta
  const ordCreatedMs = order.created_at ? new Date(order.created_at).getTime() : 0;
  const rowEventMs = extractPickerRowTimestampMs(row);
  if (ordCreatedMs && rowEventMs && rowEventMs < (ordCreatedMs - PICKER_DATE_TOLERANCE_MS)) {
    return false;
  }

  // 4. Guardia estricta para folios numéricos cortos sin prefijo
  const isRowBareShort = !isUuidMatch && !rowPrefix && rowDigits.length > 0 && rowDigits.length <= 7;
  if (isRowBareShort) {
    const skuMatch = evaluatePickerRowSkuMatch(order, row);
    if (ordPrefix) {
      if (rowType === 'history_logs') {
        if (skuMatch !== true) return false;
      } else {
        if (!rowCom && skuMatch !== true) return false;
      }
    } else if (skuMatch === false) {
      return false;
    }
  } else if (rowType === 'history_logs' && !isUuidMatch) {
    const skuMatch = evaluatePickerRowSkuMatch(order, row);
    if (skuMatch === false && ordCreatedMs && rowEventMs && rowEventMs < ordCreatedMs) {
      return false;
    }
  }

  return true;
}

function buildOrderSearchKeys(order, siglasMap) {
  const keys = new Set();
  const ext = String(order.external_order_number || '').trim();
  const cleanUpper = ext.replace(/^#/, '').trim().toUpperCase();
  const digits = cleanUpper.replace(/\D/g, '');
  const ordPrefix = extractPickerOrderPrefix(cleanUpper);
  const sigla = resolveCommerceSigla(order.comercio, siglasMap);

  if (ext) {
    keys.add(ext);
    keys.add(cleanUpper);
    keys.add('#' + cleanUpper);
    const cleanOrig = ext.replace(/^#/, '').trim();
    keys.add(cleanOrig);
    keys.add('#' + cleanOrig);
  }
  if (ordPrefix && digits) {
    keys.add(`${ordPrefix}${digits}`);
    keys.add(`${ordPrefix}#${digits}`);
    keys.add(`#${ordPrefix}${digits}`);
    keys.add(`${ordPrefix}-${digits}`);
  }
  if (sigla && digits) {
    keys.add(`${sigla}${digits}`);
    keys.add(`${sigla}#${digits}`);
    keys.add(`#${sigla}${digits}`);
    keys.add(`${sigla}-${digits}`);
  }
  if (digits && (!ordPrefix || digits.length >= 8)) {
    keys.add(digits);
    keys.add('#' + digits);
  }
  if (!ext && order.id) {
    keys.add(String(order.id).trim());
  }
  return Array.from(keys).filter(Boolean);
}

function indexPickerRows(rows, field) {
  const map = new Map();
  for (const r of rows) {
    const raw = String(r?.[field] || '').trim();
    if (!raw) continue;
    const cleanUp = raw.replace(/^#/, '').trim().toUpperCase();
    const compact = cleanUp.replace(/[#\-_\s]+/g, '');
    const digits = cleanUp.replace(/\D/g, '');
    const idxKeys = new Set([raw.toUpperCase(), cleanUp, compact]);
    if (digits && digits.length >= 3) idxKeys.add(`D::${digits}`);
    for (const k of idxKeys) {
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    }
  }
  return map;
}

function gatherIndexedCandidates(order, map) {
  const out = [];
  const seen = new Set();
  const ext = String(order.external_order_number || '').trim();
  const cleanUp = ext.replace(/^#/, '').trim().toUpperCase();
  const compact = cleanUp.replace(/[#\-_\s]+/g, '');
  const digits = cleanUp.replace(/\D/g, '');
  const lookupKeys = new Set();
  if (ext) {
    lookupKeys.add(ext.toUpperCase());
    lookupKeys.add(cleanUp);
    lookupKeys.add(compact);
  }
  if (digits && digits.length >= 3) lookupKeys.add(`D::${digits}`);
  if (order.id) lookupKeys.add(String(order.id).trim().toUpperCase());
  for (const k of lookupKeys) {
    const list = map.get(k);
    if (!list) continue;
    for (const item of list) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function hasValidSnapshot(order) {
  const snap = order?.picker_history_snapshot;
  if (!snap || typeof snap !== 'object') return false;
  const logs = Array.isArray(snap.history_logs) && snap.history_logs.length > 0
    ? snap.history_logs
    : (Array.isArray(snap.logs) && snap.logs.length > 0 ? snap.logs : []);
  const op = String(snap.operator || snap.picker || order?.picker_operator || '').trim();
  return Boolean((op && op !== '-' && op.toLowerCase() !== 'no informado') || logs.length > 0);
}

function isPosOrder(order) {
  if (!order) return false;
  return (
    order.closed_by_automation === 'auto-pos-sale-to-entregado' ||
    String(order.categoria_entrega || '').toUpperCase().trim() === 'SHOP POINT (POS)'
  );
}

async function fetchAllPaginated(buildQuery, pageSize = 1000) {
  const rows = [];
  let from = 0;
  while (true) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

async function fetchPickerTableByCursor(pickerClient, table, selectCols, sinceIso) {
  const rows = [];
  let lastId = 0;
  const pageSize = 1000;
  while (true) {
    let q = pickerClient
      .from(table)
      .select(selectCols)
      .gt('id', lastId)
      .order('id', { ascending: true })
      .limit(pageSize);
    if (sinceIso) {
      q = q.gte('created_at', sinceIso);
    }
    const { data, error } = await q;
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    lastId = data[data.length - 1].id;
    if (data.length < pageSize) break;
  }
  return rows;
}

async function fetchPickerByKeyChunks(pickerClient, table, matchCol, selectCols, keys, chunkSize = 120) {
  const rows = [];
  for (let i = 0; i < keys.length; i += chunkSize) {
    const chunk = keys.slice(i, i + chunkSize);
    const chunkRows = await fetchAllPaginated(
      () => pickerClient.from(table).select(selectCols).in(matchCol, chunk).order('id', { ascending: false }),
      1000
    );
    rows.push(...chunkRows);
  }
  return rows;
}

const ORDER_SELECT_FOR_ENRICH =
  'id, created_at, external_order_number, comercio, estado_wms, status, sucursal_pickeo, categoria_entrega, agenda, sku, picker_status, picker_operator, picker_last_synced_at, picker_scanned_label, picker_history_snapshot, closed_by_automation, is_consolidated, consolidated_into_order_id, order_items(quantity, products(sku, barcode, barcode_wms, options))';

async function enrichOrdersPickerHistory({
  wmsClient,
  pickerClient,
  sinceIso = null,
  lookbackDays = 14,
  specificOrderNumber = null,
  limit = 0,
  dryRun = false,
  concurrency = 12,
  logPrefix = '[PICKER ENRICH]'
}) {
  const effectiveSinceIso = sinceIso || new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const processedStates = ['Pickeado', 'Listo para retiro', 'Despachado', 'Entregado'];

  // 1. Cargar siglas de comercios
  const siglasMap = new Map();
  try {
    const { data: cfgRows } = await wmsClient.from('comercios_adicional_config').select('comercio, sigla');
    (cfgRows || []).forEach(c => {
      if (c.comercio && c.sigla) {
        siglasMap.set(String(c.comercio).trim().toUpperCase(), String(c.sigla).trim().toUpperCase());
      }
    });
  } catch (_) {}

  // 2. Cargar órdenes procesadas sin snapshot de Picker
  let rawOrders = [];
  if (specificOrderNumber) {
    const clean = String(specificOrderNumber).trim();
    const bare = clean.replace(/^#+/, '');
    const variants = Array.from(new Set([clean, bare, '#' + bare]));
    const { data, error } = await wmsClient
      .from('orders')
      .select(ORDER_SELECT_FOR_ENRICH)
      .in('external_order_number', variants);
    if (error) throw error;
    rawOrders = data || [];
  } else {
    rawOrders = await fetchAllPaginated(() =>
      wmsClient
        .from('orders')
        .select(ORDER_SELECT_FOR_ENRICH)
        .in('estado_wms', processedStates)
        .gte('created_at', effectiveSinceIso)
        .is('picker_history_snapshot', null)
        .order('created_at', { ascending: false })
    );
  }

  let targetOrders = rawOrders.filter(o => {
    if (!o) return false;
    if (!specificOrderNumber && isPosOrder(o)) return false;
    if (!specificOrderNumber && hasValidSnapshot(o) && o.picker_operator) return false;
    return true;
  });

  if (limit > 0 && targetOrders.length > limit) {
    targetOrders = targetOrders.slice(0, limit);
  }

  if (targetOrders.length === 0) {
    console.log(`✅ ${logPrefix} No hay pedidos procesados pendientes de enriquecimiento Picker.`);
    return { scanned: 0, matched: 0, updated: 0, errors: 0, unmatched: 0 };
  }

  console.log(`🔎 ${logPrefix} Evaluando ${targetOrders.length} pedidos procesados sin snapshot completo de Picker (desde ${specificOrderNumber || effectiveSinceIso.slice(0, 10)})...`);

  // 3. Resolver pedidos primarios de consolidados secundarios para heredar trazabilidad
  const ordersById = new Map();
  targetOrders.forEach(o => ordersById.set(String(o.id), o));
  const missingPrimaryIds = new Set();
  const primaryIdBySecondaryId = new Map();

  // Para consolidados que solo tengan _consolidated_into_order_id en raw_shopify_data, consultar raw_shopify_data solo para ese subconjunto pequeño
  const consolidatedWithoutCol = targetOrders.filter(o => o.is_consolidated && !o.consolidated_into_order_id).map(o => o.id);
  const rawPrimaryByOrderId = new Map();
  if (consolidatedWithoutCol.length > 0) {
    for (let i = 0; i < consolidatedWithoutCol.length; i += 100) {
      const { data: cRows } = await wmsClient
        .from('orders')
        .select('id, raw_shopify_data')
        .in('id', consolidatedWithoutCol.slice(i, i + 100));
      (cRows || []).forEach(r => {
        const intoId = r?.raw_shopify_data?._consolidated_into_order_id;
        if (intoId) rawPrimaryByOrderId.set(String(r.id), String(intoId));
      });
    }
  }

  for (const o of targetOrders) {
    const intoId = o.consolidated_into_order_id || rawPrimaryByOrderId.get(String(o.id)) || null;
    if (intoId && String(intoId) !== String(o.id)) {
      primaryIdBySecondaryId.set(String(o.id), String(intoId));
      if (!ordersById.has(String(intoId))) {
        missingPrimaryIds.add(String(intoId));
      }
    }
  }

  if (missingPrimaryIds.size > 0) {
    const pIds = Array.from(missingPrimaryIds);
    for (let i = 0; i < pIds.length; i += 100) {
      const { data: pRows } = await wmsClient
        .from('orders')
        .select(ORDER_SELECT_FOR_ENRICH)
        .in('id', pIds.slice(i, i + 100));
      (pRows || []).forEach(p => {
        if (p && p.id) ordersById.set(String(p.id), p);
      });
    }
  }

  // 4. Descargar history_logs y sucursal_pickups desde Picker DB
  const historyCols = 'id, pedido, estado, comentarios, picker, scanned_label, sucursal, items_summary, fecha, hora, created_at';
  const pickupCols = 'id, pedido, comercio, estado_pedido, sucursal, fecha_retiro, hora_retiro, created_at, updated_at';

  let historyRows = [];
  let pickupRows = [];

  if (!specificOrderNumber && targetOrders.length > 400) {
    // Modo masivo: barrido por cursor id desde 24h antes de effectiveSinceIso (mucho más rápido y cubre variantes de prefijo)
    const pickerSinceIso = new Date(new Date(effectiveSinceIso).getTime() - 24 * 60 * 60 * 1000).toISOString();
    console.log(`📥 ${logPrefix} Descargando history_logs y sucursal_pickups desde ${pickerSinceIso.slice(0, 10)} (modo cursor)...`);
    [historyRows, pickupRows] = await Promise.all([
      fetchPickerTableByCursor(pickerClient, 'history_logs', historyCols, pickerSinceIso),
      fetchPickerTableByCursor(pickerClient, 'sucursal_pickups', pickupCols, pickerSinceIso)
    ]);
    console.log(`📥 ${logPrefix} Descargados ${historyRows.length} history_logs y ${pickupRows.length} sucursal_pickups.`);
  } else {
    // Modo acotado: consulta por chunks de claves candidatas
    const keySet = new Set();
    for (const o of ordersById.values()) {
      buildOrderSearchKeys(o, siglasMap).forEach(k => keySet.add(k));
    }
    const allKeys = Array.from(keySet);
    [historyRows, pickupRows] = await Promise.all([
      fetchPickerByKeyChunks(pickerClient, 'history_logs', 'pedido', historyCols, allKeys, 120),
      fetchPickerByKeyChunks(pickerClient, 'sucursal_pickups', 'pedido', pickupCols, allKeys, 120)
    ]);
  }

  const histByKey = indexPickerRows(historyRows, 'pedido');
  const pickupByKey = indexPickerRows(pickupRows, 'pedido');

  // 5. Emparejar cada pedido con sus logs estrictamente validados
  const toUpdate = [];
  let unmatched = 0;

  for (const o of targetOrders) {
    const primaryId = primaryIdBySecondaryId.get(String(o.id));
    const matchOrder = (primaryId && ordersById.get(primaryId)) ? ordersById.get(primaryId) : o;

    const matchedLogs = gatherIndexedCandidates(matchOrder, histByKey)
      .filter(l => doesPickerRowMatchOrder(matchOrder, l, 'history_logs', siglasMap))
      .sort((a, b) => extractPickerRowTimestampMs(b) - extractPickerRowTimestampMs(a));

    const matchedPickups = gatherIndexedCandidates(matchOrder, pickupByKey)
      .filter(p => doesPickerRowMatchOrder(matchOrder, p, 'sucursal_pickups', siglasMap))
      .sort((a, b) => extractPickerRowTimestampMs(b) - extractPickerRowTimestampMs(a));

    const isRetiro =
      String(o.categoria_entrega || '').toUpperCase().trim() === 'RETIRO' ||
      String(o.agenda || '').toUpperCase().trim() === 'RETIRO';

    const retiradoLog = matchedLogs.find(l => String(l.estado || '').trim().toUpperCase() === 'RETIRADO') || null;
    const completedLog = matchedLogs.find(l => COMPLETED_STATUSES_SET.has(String(l.estado || '').trim().toUpperCase())) || null;
    const realPickerLog = matchedLogs.find(l => {
      const p = String(l.picker || '').trim();
      return Boolean(p && p !== '-' && p.toLowerCase() !== 'sistema');
    }) || null;

    const primaryLog = (isRetiro && o.estado_wms === 'Entregado' && retiradoLog)
      ? retiradoLog
      : (completedLog || realPickerLog || matchedLogs[0] || null);

    const bestPickup = matchedPickups[0] || null;
    const hasPickupDelivered = bestPickup && ['ENTREGADO', 'RETIRADO'].includes(String(bestPickup.estado_pedido || '').trim().toUpperCase());

    if (!primaryLog && !hasPickupDelivered) {
      unmatched++;
      continue;
    }

    const nowIso = new Date().toISOString();
    const cleanedLogs = matchedLogs.slice(0, 25).map(l => ({
      id: l.id || null,
      pedido: l.pedido || null,
      estado: l.estado || null,
      picker: l.picker || null,
      comentarios: l.comentarios || null,
      sucursal: l.sucursal || null,
      scanned_label: l.scanned_label || null,
      items_summary: l.items_summary || null,
      fecha: l.fecha || null,
      hora: l.hora || null,
      created_at: l.created_at || null
    }));

    const resolvedOp =
      (primaryLog && primaryLog.picker && primaryLog.picker !== '-' ? primaryLog.picker : null) ||
      (realPickerLog && realPickerLog.picker && realPickerLog.picker !== '-' ? realPickerLog.picker : null) ||
      o.picker_operator ||
      (hasPickupDelivered ? 'Punto de Retiro' : null);

    const resolvedStatus =
      primaryLog?.estado ||
      (hasPickupDelivered ? 'Retirado' : null) ||
      o.picker_status ||
      (isRetiro ? 'Listo para retiro' : 'Completado');

    const resolvedSucursal =
      primaryLog?.sucursal ||
      bestPickup?.sucursal ||
      o.sucursal_pickeo ||
      'Sucursal Ñuñoa';

    const resolvedScannedLabel =
      primaryLog?.scanned_label ||
      matchedLogs.find(l => l.scanned_label)?.scanned_label ||
      o.picker_scanned_label ||
      null;

    const pickedAtMs = primaryLog
      ? extractPickerRowTimestampMs(primaryLog)
      : (bestPickup ? extractPickerRowTimestampMs(bestPickup) : 0);
    const resolvedPickedAtIso = pickedAtMs > 0
      ? new Date(pickedAtMs).toISOString()
      : (primaryLog?.created_at || nowIso);

    const snapshot = {
      status: resolvedStatus,
      operator: resolvedOp,
      sucursal: resolvedSucursal,
      picked_at: resolvedPickedAtIso,
      scanned_label: resolvedScannedLabel,
      items_summary: primaryLog?.items_summary || matchedLogs.find(l => l.items_summary)?.items_summary || null,
      observation: primaryLog?.comentarios || null,
      logs: cleanedLogs,
      history_logs: cleanedLogs,
      synced_at: nowIso
    };

    const updatePayload = {
      picker_status: resolvedStatus,
      picker_operator: resolvedOp,
      picker_last_synced_at: resolvedPickedAtIso,
      picker_history_snapshot: snapshot
    };
    if (resolvedScannedLabel) {
      updatePayload.picker_scanned_label = resolvedScannedLabel;
    }

    toUpdate.push({ order: o, updatePayload });
  }

  console.log(`📊 ${logPrefix} Emparejados con Picker: ${toUpdate.length} / ${targetOrders.length} (sin registro en Picker: ${unmatched}).`);

  if (dryRun) {
    const preview = toUpdate.slice(0, 10).map(x => ({
      order: x.order.external_order_number,
      estado_wms: x.order.estado_wms,
      picker_operator: x.updatePayload.picker_operator,
      picker_status: x.updatePayload.picker_status,
      picked_at: x.updatePayload.picker_last_synced_at,
      logs_count: x.updatePayload.picker_history_snapshot.history_logs.length
    }));
    console.log(`🧪 ${logPrefix} [DRY-RUN] Muestra de actualizaciones:`, JSON.stringify(preview, null, 2));
    return { scanned: targetOrders.length, matched: toUpdate.length, updated: 0, errors: 0, unmatched, dryRun: true };
  }

  // 6. Aplicar actualizaciones en lotes controlados
  let updated = 0;
  let errors = 0;
  const progressStep = 250;

  for (let i = 0; i < toUpdate.length; i += concurrency) {
    const batch = toUpdate.slice(i, i + concurrency);
    await Promise.all(batch.map(async ({ order, updatePayload }) => {
      const { error } = await wmsClient
        .from('orders')
        .update(updatePayload)
        .eq('id', order.id);
      if (error) {
        errors++;
        if (errors <= 15) {
          console.warn(`⚠️ ${logPrefix} Error actualizando ${order.external_order_number || order.id}: ${error.message}`);
        }
      } else {
        updated++;
      }
    }));

    const processed = Math.min(i + concurrency, toUpdate.length);
    if (processed === toUpdate.length || processed % progressStep < concurrency) {
      console.log(`   ${logPrefix} Progreso: ${processed} / ${toUpdate.length} (OK: ${updated}, Err: ${errors})`);
    }
  }

  console.log(`✅ ${logPrefix} Finalizado. Actualizados: ${updated}, Errores: ${errors}, Sin registro Picker: ${unmatched}.`);
  return { scanned: targetOrders.length, matched: toUpdate.length, updated, errors, unmatched };
}

module.exports = {
  enrichOrdersPickerHistory,
  doesPickerRowMatchOrder,
  extractPickerRowTimestampMs,
  extractPickerOrderPrefix,
  arePickerCommercesCompatible
};
