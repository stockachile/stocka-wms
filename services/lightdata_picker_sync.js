const { buildPickerOrderMeta, resolveProductImageForPicker } = require('./picker_order_meta');

const PICKER_DATE_TOLERANCE_MS = 18 * 60 * 60 * 1000;

const PICKER_SKU_MAX_LEN = 100;

function resolvePickerSku(prod, order, commerceStrict = false) {
  const codes = [];
  const seen = new Set();
  const addCode = (val) => {
    const clean = String(val || '').trim();
    if (!clean) return;
    const upper = clean.toUpperCase();
    if (!seen.has(upper)) {
      seen.add(upper);
      codes.push(clean);
    }
  };

  const baseSku = (prod?.sku || order?.sku || '').trim();
  const cbarWms = prod?.barcode_wms && String(prod.barcode_wms).trim();
  const originBarcode = prod?.barcode && String(prod.barcode).trim();
  const sendWms = prod?.send_barcode_wms_to_picker !== false;
  const rawAlt = Array.isArray(prod?.alternate_barcodes)
    ? prod.alternate_barcodes
    : (Array.isArray(prod?.options?.alternate_barcodes) ? prod.options.alternate_barcodes : []);

  if (baseSku) addCode(baseSku);
  if (cbarWms && sendWms) addCode(cbarWms);
  if (originBarcode) addCode(originBarcode);
  rawAlt.forEach(b => addCode(b));

  if (codes.length === 0) return 'SKU-TEMP';

  const joined = codes.join(' | ');
  if (joined.length <= PICKER_SKU_MAX_LEN) return joined;

  const fittingCodes = [];
  let currentLen = 0;
  for (const code of codes) {
    const addedLen = fittingCodes.length === 0 ? code.length : (3 + code.length);
    if (currentLen + addedLen <= PICKER_SKU_MAX_LEN) {
      fittingCodes.push(code);
      currentLen += addedLen;
    } else {
      break;
    }
  }
  return fittingCodes.length > 0
    ? fittingCodes.join(' | ')
    : (codes[0] || 'SKU-TEMP').slice(0, PICKER_SKU_MAX_LEN);
}

function arePickerCommercesCompatible(comA, comB) {
  const a = String(comA || '').trim().toUpperCase();
  const b = String(comB || '').trim().toUpperCase();
  if (!a || !b) return true;
  if (a === b) return true;
  const stripLegal = (s) => s.replace(/\b(LTDA\.?|SPA|S\.?P\.?A\.?|S\.?A\.?|E\.?I\.?R\.?L\.?)\b/gi, '').replace(/[^A-Z0-9]/g, '');
  const na = stripLegal(a);
  const nb = stripLegal(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 4 && (na.startsWith(nb) || nb.startsWith(na));
}

function isOrderHeld(order) {
  if (!order) return false;
  return Boolean(
    order.wms_on_hold === true ||
    order.raw_shopify_data?.wms_on_hold?.active === true ||
    order.raw_woocommerce_data?.wms_on_hold?.active === true ||
    order.raw_jumpseller_data?.wms_on_hold?.active === true
  );
}

function isOrderSecondaryConsolidated(order) {
  if (!order) return false;
  const rawShopOrder = (order.raw_shopify_data && typeof order.raw_shopify_data === 'object') ? order.raw_shopify_data : {};
  const intoOrderId = order.consolidated_into_order_id || rawShopOrder._consolidated_into_order_id || null;
  return Boolean((intoOrderId && String(intoOrderId) !== String(order.id)) || rawShopOrder._consolidation_role === 'secondary');
}

function buildSearchNumbers(orderNumber) {
  const raw = String(orderNumber || '').trim();
  const clean = raw.replace(/^#/, '').trim();
  return Array.from(new Set([raw, clean ? '#' + clean : '', clean].filter(Boolean)));
}

function extractPickerRowTimestampMs(row) {
  if (!row) return 0;
  const createdMs = row.created_at ? new Date(row.created_at).getTime() : 0;
  const updatedMs = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  const rawFecha = String(row.fecha || '').trim();
  let fechaMs = 0;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawFecha)) {
    const rawHora = String(row.hora || '').trim();
    const horaPart = /^\d{2}:\d{2}(:\d{2})?$/.test(rawHora) ? (rawHora.length === 5 ? `${rawHora}:00` : rawHora) : '12:00:00';
    const parsed = new Date(`${rawFecha}T${horaPart}-03:00`).getTime();
    if (!Number.isNaN(parsed)) fechaMs = parsed;
  }
  if (fechaMs && createdMs) {
    if (Math.abs(createdMs - fechaMs) > 2 * 24 * 60 * 60 * 1000) {
      return fechaMs;
    }
    return createdMs;
  }
  return updatedMs || createdMs || fechaMs || 0;
}

const FULL_ORDER_SELECT_FOR_PICKER =
  '*, order_items (quantity, product_id, warehouse_id, tag, is_gift, campaign_id, is_picking_request, products(id, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2))';

function createLightDataPickerSync({ supabase, pickerSupabase }) {
  const commerceStrictCache = new Map();

  async function getCommerceStrictPicking(comercioName) {
    if (!comercioName) return false;
    const key = comercioName.trim();
    if (commerceStrictCache.has(key)) {
      return commerceStrictCache.get(key);
    }
    const { data: commConfig } = await supabase
      .from('comercios_adicional_config')
      .select('picking_match_strict')
      .eq('comercio', key)
      .maybeSingle();
    const isStrict = Boolean(commConfig && commConfig.picking_match_strict);
    commerceStrictCache.set(key, isStrict);
    return isStrict;
  }

  async function sendSingleOrderToPicker(order) {
    if (!pickerSupabase || !order) return;

    // 0. Resolver grupo consolidado (<24h) si aplica
    const rawShopOrder = (order.raw_shopify_data && typeof order.raw_shopify_data === 'object') ? order.raw_shopify_data : {};
    const intoOrderId = order.consolidated_into_order_id || rawShopOrder._consolidated_into_order_id || null;
    const isSecondaryConsolidated = isOrderSecondaryConsolidated(order);

    if (isSecondaryConsolidated) {
      const secVariants = buildSearchNumbers(order.external_order_number || order.id);
      if (secVariants.length > 0) {
        let delQ = pickerSupabase.from('active_orders').delete().in('order_number', secVariants);
        if (order.comercio) delQ = delQ.eq('comercio', order.comercio);
        await delQ;
      }
      if (intoOrderId) {
        const { data: primaryOrd } = await supabase
          .from('orders')
          .select(FULL_ORDER_SELECT_FOR_PICKER)
          .eq('id', intoOrderId)
          .maybeSingle();
        if (primaryOrd) {
          return await sendSingleOrderToPicker(primaryOrd);
        }
      }
      return;
    }

    let secondaryConsolidatedOrders = [];
    if (order.id) {
      try {
        const childIdsFromRaw = Array.isArray(rawShopOrder._consolidated_children_ids) ? rawShopOrder._consolidated_children_ids.filter(Boolean) : [];
        const orParts = [`consolidated_into_order_id.eq.${order.id}`];
        if (childIdsFromRaw.length > 0) {
          orParts.push(`id.in.(${childIdsFromRaw.join(',')})`);
        }
        const { data: secRows } = await supabase
          .from('orders')
          .select(FULL_ORDER_SELECT_FOR_PICKER)
          .or(orParts.join(','));
        if (Array.isArray(secRows) && secRows.length > 0) {
          secondaryConsolidatedOrders = secRows
            .filter(s => s && s.id && String(s.id) !== String(order.id))
            .sort((a, b) => String(a.external_order_number || a.id || '').localeCompare(String(b.external_order_number || b.id || ''), undefined, { numeric: true }));
        }
      } catch (secErr) {
        console.warn(`Aviso consultando pedidos secundarios consolidados para ${order.external_order_number || order.id}:`, secErr.message);
      }
    }

    const isConsolidatedGroupPrimary = secondaryConsolidatedOrders.length > 0;
    const groupOrders = isConsolidatedGroupPrimary ? [order, ...secondaryConsolidatedOrders] : [order];
    if (isConsolidatedGroupPrimary) {
      order._consolidated_folios = groupOrders.map(o => '#' + String(o.external_order_number || o.id || '').replace(/^#/, '').trim());
      for (const secOrd of secondaryConsolidatedOrders) {
        const secVariants = buildSearchNumbers(secOrd.external_order_number || secOrd.id);
        if (secVariants.length > 0) {
          let delQ = pickerSupabase.from('active_orders').delete().in('order_number', secVariants);
          if (secOrd.comercio || order.comercio) delQ = delQ.eq('comercio', secOrd.comercio || order.comercio);
          await delQ;
        }
      }
    }

    const orderNumber = String(order.external_order_number || order.id);
    const isStk = Boolean(order.agenda && order.agenda.trim().toUpperCase() === 'STK');
    const isRetiro = Boolean(order.agenda && order.agenda.trim().toUpperCase() === 'RETIRO');
    const trk = String(order.tracking_number || '').trim();
    if (!isStk && !isRetiro && (!trk || trk.toLowerCase() === 'no informado')) {
      console.warn(`⏳ [PICKER GUARD] Pedido ${orderNumber} sin tracking válido. No se envía al Picker.`);
      return;
    }
    console.log(`📡 Enviando pedido ${orderNumber} al Picker (tracking: ${order.tracking_number}${isConsolidatedGroupPrimary ? `, consolidado con ${secondaryConsolidatedOrders.length} secundario(s)` : ''})...`);

    const commerceStrict = await getCommerceStrictPicking(order.comercio);

    const cleanDid = String(order.raw_lightdata_data?.did || order.raw_lightdata_data?.id || order.tracking_number || '').trim();
    const searchNumbers = buildSearchNumbers(orderNumber);

    // Consultar si la orden tiene solicitudes especiales de picking en WMS
    let pickingReq = null;
    try {
      const { data: prData } = await supabase
        .from('order_picking_requests')
        .select('*')
        .or(`order_id.eq.${order.id},external_order_number.eq.${orderNumber}`)
        .maybeSingle();
      if (prData && Array.isArray(prData.items) && prData.items.length > 0) {
        pickingReq = prData;
      }
    } catch (prErr) {
      console.warn(`Error consultando order_picking_requests para ${orderNumber}:`, prErr.message);
    }

    // Construir entradas físicas (unificando todos los pedidos del grupo consolidado si es Principal)
    const pickableEntries = [];
    const pickingRequestItems = [];
    const totalOrdersInGroup = groupOrders.length;

    groupOrders.forEach((subOrd, idx) => {
      const subItems = (subOrd.order_items || []).filter(item => {
        const qty = parseInt(item.quantity, 10);
        if (!isNaN(qty) && qty <= 0) return false;
        if (item.is_eliminated === true || item.eliminated === true) return false;
        return true;
      });
      const subAllPhysical = subItems.filter(item => !item.products?.is_virtual);
      const subPickingReq = subItems.filter(item => item.is_picking_request);
      subPickingReq.forEach(pri => pickingRequestItems.push(pri));
      const subNonPicking = subAllPhysical.filter(item => !item.is_picking_request);
      const subPhysical = subNonPicking.length > 0 ? subNonPicking : subAllPhysical;

      const cleanSubFolio = String(subOrd.external_order_number || subOrd.id || '').replace(/^#/, '').trim();
      const roleTag = idx === 0 ? 'PRINCIPAL' : 'CONSOLIDADO';
      const iconPrefix = idx === 0 ? '📦' : '🔗';
      const headerPrefix = totalOrdersInGroup > 1
        ? `${iconPrefix} [PEDIDO ${idx + 1}/${totalOrdersInGroup} · #${cleanSubFolio} ${roleTag}] `
        : '';

      subPhysical.forEach(item => {
        pickableEntries.push({ item, subOrder: subOrd, headerPrefix });
      });
    });

    const totu = pickableEntries.reduce((sum, entry) => sum + (parseInt(entry.item.quantity, 10) || 0), 0) || parseInt(order.cantidad, 10) || 1;

    let mergedPickingReqItems = (pickingReq && Array.isArray(pickingReq.items)) ? [...pickingReq.items] : [];
    if (pickingRequestItems.length > 0) {
      pickingRequestItems.forEach(pri => {
        const pSku = pri.products?.sku || '-';
        const pName = pri.products?.name || pSku;
        const pQty = parseInt(pri.quantity, 10) || 1;
        const reqId = pri.campaign_id ? `campaign_${pri.campaign_id}` : `item_req_${pri.product_id || pSku}`;
        const idx = mergedPickingReqItems.findIndex(r => r && (r.id === reqId || (pri.campaign_id && String(r.campaign_id) === String(pri.campaign_id))));
        const textVal = `🎁 [Campaña] Incluir ${pQty}x ${pName} (SKU: ${pSku})`;
        if (idx === -1) {
          mergedPickingReqItems.push({
            id: reqId,
            text: textVal,
            checked: false,
            checked_at: null,
            checked_by: null,
            is_campaign: true,
            campaign_id: pri.campaign_id || null,
            gift_sku: pSku,
            quantity: pQty
          });
        } else if (mergedPickingReqItems[idx].quantity !== pQty) {
          mergedPickingReqItems[idx] = {
            ...mergedPickingReqItems[idx],
            quantity: pQty,
            text: mergedPickingReqItems[idx].text ? mergedPickingReqItems[idx].text.replace(/Incluir\s+\d+x/i, `Incluir ${pQty}x`) : textVal
          };
        }
      });
    }

    const hasPickingReq = mergedPickingReqItems.length > 0;
    const pickingReqJson = hasPickingReq ? mergedPickingReqItems : [];
    const pickingReqConfirmed = Boolean(hasPickingReq && ((pickingReq && pickingReq.status === 'completada' && pickingRequestItems.length === 0) || mergedPickingReqItems.every(i => i.checked || i.discarded)));
    const pickingReqOperator = pickingReq ? pickingReq.completed_by_operator : null;
    const pickingReqConfirmedAt = pickingReq ? pickingReq.completed_at : null;

    let pickingTag = '';
    if (hasPickingReq) {
      const allChecked = mergedPickingReqItems.every(i => i.checked);
      const allResolved = mergedPickingReqItems.every(i => i.checked || i.discarded);
      const discardedCount = mergedPickingReqItems.filter(i => i.discarded).length;
      if (allChecked) {
        pickingTag = '✅ [SOLICITUD PICKING: COMPLETADA]';
      } else if (allResolved) {
        pickingTag = `⚠️ [SOLICITUD PICKING: REVISADA (${discardedCount} descartadas)]`;
      } else {
        const pendingItems = mergedPickingReqItems.filter(i => !i.checked && !i.discarded).map(i => i.text);
        if (pendingItems.length > 0) {
          pickingTag = `🚨 [SOLICITUD PICKING: ${pendingItems.join('; ')}]`;
        }
      }
    }

    // Si ya existe en active_orders (filtrado por comercio compatible), actualizar el tracking y operador directamente
    const { data: existingActiveRaw } = await pickerSupabase
      .from('active_orders')
      .select('id, comercio, name, totu, tracking, observation, sheet_status')
      .in('order_number', searchNumbers);

    const existingActive = (existingActiveRaw || []).filter(r => arePickerCommercesCompatible(order.comercio, r.comercio));
    const needsConsolidatedRebuild = isConsolidatedGroupPrimary && existingActive.length > 0 && !existingActive.some(r => String(r.name || '').includes('[PEDIDO 2/'));

    if (existingActive.length > 0 && !needsConsolidatedRebuild) {
      const orderMeta = buildPickerOrderMeta({ ...order, operador: 'ALPHA' });
      const updPayload = {
        tracking: String(cleanDid || '').slice(0, 255),
        operator: 'ALPHA',
        sucursal: String(order.sucursal_pickeo || 'Sucursal Virtual (Hub)').slice(0, 100),
        platform: orderMeta.platform,
        platform_logo: orderMeta.platform_logo,
        shipping_method: orderMeta.shipping_method,
        payment_status: orderMeta.payment_status,
        coverage: orderMeta.coverage,
        order_tags: orderMeta.order_tags,
        order_sla: orderMeta.order_sla,
        platform_created_at: orderMeta.platform_created_at || null,
        is_priority: Boolean(orderMeta.is_priority),
        priority_reason: orderMeta.priority_reason || null,
        priority_at: orderMeta.priority_at || null,
        priority_by: orderMeta.priority_by || null
      };
      if (hasPickingReq) {
        updPayload.has_picking_requests = true;
        updPayload.picking_requests_json = pickingReqJson;
        updPayload.picking_requests_confirmed = pickingReqConfirmed;
        updPayload.picking_requests_operator = pickingReqOperator;
        updPayload.picking_requests_confirmed_at = pickingReqConfirmedAt;

        let currentObs = String(existingActive[0].observation || '')
          .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[\s\S]*?\](?=\s*(?:\||$))\s*(?:\|\s*)?/gi, '')
          .replace(/(?:🚨|✅|⚠️)?\s*\[SOLICITUD PICKING:[^\]]*\]\s*(?:\|\s*)?/gi, '')
          .replace(/(?:\|\s*)?en UN SOLO PAQUETE F[IÍ]SICO[^\]]*\]\s*(?:\|\s*)?/gi, '')
          .replace(/(?:\|\s*)?NO despachar en paquete separado[^\]]*\]\s*(?:\|\s*)?/gi, '')
          .replace(/(?:\|\s*)?separados visualmente por pedido en pantalla[^\]]*\]\s*(?:\|\s*)?/gi, '')
          .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
          .trim();
        updPayload.observation = (currentObs ? `${pickingTag} | ${currentObs}` : pickingTag).slice(0, 1000);
        if (!pickingReqConfirmed && existingActive[0].sheet_status === 'EN PREPARACIÓN') {
          updPayload.sheet_status = 'Pendiente (Obs)';
        }
      }

      const existingIds = existingActive.map(r => r.id).filter(Boolean);
      const { error: updErr } = await pickerSupabase
        .from('active_orders')
        .update(updPayload)
        .in('id', existingIds);

      if (updErr) {
        console.warn(`⚠️ Error actualizando tracking en active_orders para ${orderNumber}:`, updErr.message);
      } else {
        console.log(`✅ Tracking y Solicitudes actualizados exitosamente en Picker active_orders para ${orderNumber}: ${cleanDid}`);
      }
      return { action: 'updated', count: existingIds.length };
    }

    if (needsConsolidatedRebuild && existingActive.length > 0) {
      const stalePartialIds = existingActive.map(r => r.id).filter(Boolean);
      if (stalePartialIds.length > 0) {
        await pickerSupabase.from('active_orders').delete().in('id', stalePartialIds);
      }
    }

    const payloads = [];
    const orderMeta = buildPickerOrderMeta({ ...order, operador: 'ALPHA' });

    for (const entry of pickableEntries) {
      const item = entry.item;
      const subOrd = entry.subOrder || order;
      const prod = item.products || {};
      const opt = prod.options || {};
      const colorVal = prod.color || opt.color || null;
      const tallaVal = prod.talla || opt.talla || opt.size || null;
      let mangaVal = prod.variable_1 || opt.var1 || opt.manga || null;
      let cuelloVal = prod.variable_2 || opt.var2 || opt.cuello || null;

      const v1Str = String(mangaVal || '').toUpperCase().trim();
      const v2Str = String(cuelloVal || '').toUpperCase().trim();
      const isManga = val => val.includes('LARGA') || val.includes('CORTA') || val.includes('MANGA') || val.includes('M LARGA') || val.includes('M. LARGA');
      const isCuello = val => val.includes('CUELLO') || val.includes('REDONDO') || val.includes('POLO') || val.includes('V-NECK') || val.includes('CUELLO V');

      if (isManga(v2Str) && !isManga(v1Str)) {
        const tmp = mangaVal;
        mangaVal = cuelloVal;
        cuelloVal = tmp;
      } else if (isCuello(v1Str) && !isCuello(v2Str)) {
        const tmp = mangaVal;
        mangaVal = cuelloVal;
        cuelloVal = tmp;
      }

      let finalObs = (order.observation || prod.description || '').trim();
      if (pickingTag) {
        finalObs = finalObs ? `${pickingTag} | ${finalObs}` : pickingTag;
      }
      const resolvedImg = resolveProductImageForPicker(prod, subOrd);
      const baseProdName = (prod.send_alias_to_picker && prod.alias && prod.alias.trim())
        ? prod.alias.trim()
        : (prod.name || subOrd.item || order.item || 'Producto WMS');

      const finalTrack = (order.agenda && order.agenda.trim().toUpperCase() === 'STK')
        ? (String(orderNumber).replace(/[^a-zA-Z0-9]/g, '') || orderNumber)
        : cleanDid;

      payloads.push({
        sucursal: String(order.sucursal_pickeo || 'Sucursal Virtual (Hub)').slice(0, 100),
        order_number: String(orderNumber).slice(0, 100),
        agenda: String(order.agenda || 'STK').slice(0, 100),
        quantity: parseInt(item.quantity, 10) || 1,
        sku: (resolvePickerSku(prod, subOrd, commerceStrict) || 'SKU-TEMP').slice(0, 100),
        name: `${entry.headerPrefix || ''}${baseProdName}`.slice(0, 255),
        color: colorVal ? String(colorVal).trim().slice(0, 100) : null,
        color_bg: opt.color_bg ? String(opt.color_bg).slice(0, 50) : null,
        color_text: opt.color_text ? String(opt.color_text).slice(0, 50) : null,
        talla: tallaVal ? String(tallaVal).trim().slice(0, 100) : null,
        manga: mangaVal ? String(mangaVal).trim().slice(0, 100) : null,
        cuello: cuelloVal ? String(cuelloVal).trim().slice(0, 100) : null,
        client_name: String(order.customer_name || 'Sin nombre').slice(0, 255),
        tracking: String(finalTrack || '').slice(0, 255),
        operator: 'ALPHA',
        totu: totu,
        sheet_status: ((hasPickingReq && !pickingReqConfirmed) ? 'Pendiente (Obs)' : 'EN PREPARACIÓN').slice(0, 100),
        observation: finalObs.slice(0, 1000),
        contact_data_q: String(order.customer_email || '').slice(0, 255),
        contact_data_r: String(order.customer_phone || '').slice(0, 255),
        contact_data_s: String(order.shipping_address || '').slice(0, 255),
        contact_data_t: String(order.shipping_city || '').slice(0, 255),
        contact_data_u: String(order.shipping_complement || '').slice(0, 255),
        extra_col_v: String(resolvedImg || '').slice(0, 500),
        comercio: String(order.comercio || 'MAGIC MAKEUP').slice(0, 100),
        created_by: 'Sistema WMS',
        picking_match_strict: commerceStrict || prod.picking_match_strict || false,
        has_picking_requests: hasPickingReq,
        picking_requests_json: pickingReqJson,
        picking_requests_confirmed: pickingReqConfirmed,
        picking_requests_operator: pickingReqOperator,
        picking_requests_confirmed_at: pickingReqConfirmedAt,
        platform: orderMeta.platform,
        platform_logo: orderMeta.platform_logo,
        shipping_method: orderMeta.shipping_method,
        payment_status: orderMeta.payment_status,
        coverage: orderMeta.coverage,
        order_tags: orderMeta.order_tags,
        order_sla: orderMeta.order_sla,
        platform_created_at: orderMeta.platform_created_at || null,
        is_priority: Boolean(orderMeta.is_priority),
        priority_reason: orderMeta.priority_reason || null,
        priority_at: orderMeta.priority_at || null,
        priority_by: orderMeta.priority_by || null
      });
    }

    if (payloads.length > 0) {
      const { error: insErr } = await pickerSupabase
        .from('active_orders')
        .insert(payloads);
      if (insErr) {
        console.error(`❌ Error al insertar en Picker para la orden ${orderNumber}:`, insErr.message);
        throw insErr;
      }
      // Salvaguarda post-inserción contra condiciones de carrera concurrentes (filtrada por comercio compatible)
      try {
        const { data: postRowsRaw } = await pickerSupabase
          .from('active_orders')
          .select('id, created_at, comercio')
          .in('order_number', searchNumbers)
          .order('id', { ascending: true });
        const postRows = (postRowsRaw || []).filter(r => arePickerCommercesCompatible(order.comercio, r.comercio));
        if (postRows.length > payloads.length) {
          const groupsByTs = new Map();
          postRows.forEach(r => {
            const ts = String(r.created_at || '');
            if (!groupsByTs.has(ts)) groupsByTs.set(ts, []);
            groupsByTs.get(ts).push(r);
          });
          let keepIds;
          if (groupsByTs.size > 1) {
            const batches = Array.from(groupsByTs.values());
            const matching = batches.filter(b => b.length === payloads.length);
            const winner = matching.length > 0 ? matching[matching.length - 1] : batches[batches.length - 1];
            keepIds = new Set(winner.slice(-payloads.length).map(r => r.id));
          } else {
            keepIds = new Set(postRows.slice(-payloads.length).map(r => r.id));
          }
          const staleIds = postRows.filter(r => !keepIds.has(r.id)).map(r => r.id);
          if (staleIds.length > 0) {
            console.warn(`🧹 [PICKER DEDUPE] Limpiando ${staleIds.length} fila(s) duplicada(s) por inserción concurrente en ${orderNumber}...`);
            await pickerSupabase.from('active_orders').delete().in('id', staleIds);
          }
        }
      } catch (_) {}
      console.log(`✅ Pedido ${orderNumber} enviado correctamente al Picker con ${payloads.length} productos.`);
      return { action: 'inserted', count: payloads.length };
    }
    return { action: 'skipped_empty', count: 0 };
  }

  /**
   * Sincroniza tracking en active_orders (filtrado por comercio) y auto-repara pedidos Alpha
   * que estén en 'En preparación' con DID válido pero sin registro en Picker.
   */
  async function syncOrHealAlphaOrderInPicker(dbOrder, activeTrack, options = {}) {
    if (!pickerSupabase || !dbOrder) return { action: 'noop' };
    const extNum = String(dbOrder.external_order_number || '').trim();
    const trk = String(activeTrack || '').trim();
    if (!extNum || !trk || trk.startsWith('460') || /^46\d{7,}$/.test(trk) || trk === extNum) {
      return { action: 'noop' };
    }

    const searchNumbers = buildSearchNumbers(extNum);
    const { data: activeRowsRaw, error: actErr } = await pickerSupabase
      .from('active_orders')
      .select('id, comercio, tracking, operator')
      .in('order_number', searchNumbers);

    if (actErr) {
      console.warn(`⚠️ [PICKER SYNC] Error consultando active_orders para ${extNum}:`, actErr.message);
      return { action: 'error', error: actErr.message };
    }

    const compatibleActive = (activeRowsRaw || []).filter(r => arePickerCommercesCompatible(dbOrder.comercio, r.comercio));

    if (compatibleActive.length > 0) {
      const needsTrackingOrOpUpdate = compatibleActive.some(
        r => String(r.tracking || '').trim() !== trk || String(r.operator || '').trim().toUpperCase() !== 'ALPHA'
      );
      if (needsTrackingOrOpUpdate) {
        const ids = compatibleActive.map(r => r.id).filter(Boolean);
        const { error: updErr } = await pickerSupabase
          .from('active_orders')
          .update({ tracking: trk, operator: 'ALPHA' })
          .in('id', ids);
        if (updErr) {
          console.warn(`⚠️ [PICKER SYNC] Error actualizando active_orders para ${extNum}:`, updErr.message);
          return { action: 'error', error: updErr.message };
        }
        return { action: 'updated', count: ids.length };
      }
      return { action: 'already_synced', count: compatibleActive.length };
    }

    // Auto-reparación segura: solo para pedidos Alpha 'En preparación' que llevan > graceMs sin llegar al Picker
    const allowAutoHeal = options.allowAutoHeal !== false;
    const graceMs = typeof options.graceMs === 'number' ? options.graceMs : 5 * 60 * 1000;
    if (!allowAutoHeal) return { action: 'missing_skipped' };

    if (dbOrder.estado_wms !== 'En preparación') return { action: 'noop_not_prep' };
    if (String(dbOrder.categoria_entrega || '').toUpperCase().trim() === 'RETIRO') return { action: 'noop_retiro' };
    if (isOrderHeld(dbOrder)) return { action: 'noop_held' };
    if (isOrderSecondaryConsolidated(dbOrder)) return { action: 'noop_secondary' };
    if (dbOrder.raw_lightdata_data?.label_only === true || dbOrder.raw_lightdata_data?.last_mode === 'label_only') {
      return { action: 'noop_label_only' };
    }
    const dbOp = String(dbOrder.operador || '').toUpperCase().trim();
    const dbCourier = String(dbOrder.courier || '').toUpperCase().trim();
    if (dbOp !== 'ALPHA' && dbCourier !== 'CARRIER EXTERNO' && dbCourier !== 'LIGHTDATA') {
      return { action: 'noop_non_alpha' };
    }
    const existingPickerSt = String(dbOrder.picker_status || '').toUpperCase().trim();
    if (['COMPLETADO', 'COMPLETADO-ASISTIDO', 'LISTO PARA RETIRO', 'RETIRADO'].includes(existingPickerSt)) {
      return { action: 'noop_completed_col' };
    }

    const dispatchedAtRaw = dbOrder.raw_lightdata_data?.alpha_dispatched_at;
    if (dispatchedAtRaw) {
      const dispatchedMs = Date.parse(dispatchedAtRaw);
      if (!Number.isNaN(dispatchedMs) && (Date.now() - dispatchedMs) < graceMs) {
        return { action: 'noop_in_grace_period' };
      }
    }

    // Verificar que no exista historial reciente en history_logs ni sucursal_pickups (evita reinsertar pedidos ya pickeados/archivados)
    const ordCreatedMs = dbOrder.created_at ? new Date(dbOrder.created_at).getTime() : 0;
    const [{ data: histRows }, { data: pickupRows }] = await Promise.all([
      pickerSupabase
        .from('history_logs')
        .select('id, pedido, estado, fecha, hora, created_at')
        .in('pedido', searchNumbers)
        .order('created_at', { ascending: false })
        .limit(10),
      pickerSupabase
        .from('sucursal_pickups')
        .select('id, pedido, comercio, created_at, updated_at')
        .in('pedido', searchNumbers)
        .limit(5)
    ]);

    const hasRecentHistory = (histRows || []).some(h => {
      const ts = extractPickerRowTimestampMs(h);
      return !ordCreatedMs || !ts || ts >= (ordCreatedMs - PICKER_DATE_TOLERANCE_MS);
    });
    const hasRecentPickup = (pickupRows || []).some(p => {
      if (p.comercio && dbOrder.comercio && !arePickerCommercesCompatible(dbOrder.comercio, p.comercio)) return false;
      const ts = extractPickerRowTimestampMs(p);
      return !ordCreatedMs || !ts || ts >= (ordCreatedMs - PICKER_DATE_TOLERANCE_MS);
    });

    if (hasRecentHistory || hasRecentPickup) {
      return { action: 'noop_has_history' };
    }

    // Cargar la orden completa con order_items + products y reinyectarla en Picker
    const { data: fullOrder, error: fullErr } = await supabase
      .from('orders')
      .select(FULL_ORDER_SELECT_FOR_PICKER)
      .eq('id', dbOrder.id)
      .maybeSingle();

    if (fullErr || !fullOrder) {
      console.warn(`⚠️ [AUTO-HEAL PICKER] No se pudo cargar orden completa ${extNum}:`, fullErr?.message);
      return { action: 'error', error: fullErr?.message || 'not_found' };
    }

    if (fullOrder.estado_wms !== 'En preparación' || isOrderHeld(fullOrder) || isOrderSecondaryConsolidated(fullOrder)) {
      return { action: 'noop_recheck' };
    }

    console.log(`🩹 [AUTO-HEAL PICKER] Pedido ${extNum} (DID ${trk}) en 'En preparación' sin registro en Picker; inyectando automáticamente...`);
    const res = await sendSingleOrderToPicker({
      ...fullOrder,
      tracking_number: trk,
      operador: 'ALPHA',
      raw_lightdata_data: {
        ...(fullOrder.raw_lightdata_data || {}),
        did: trk,
        id: trk
      }
    });
    return { action: res?.action === 'inserted' ? 'healed_inserted' : (res?.action || 'healed') };
  }

  return {
    getCommerceStrictPicking,
    sendSingleOrderToPicker,
    syncOrHealAlphaOrderInPicker
  };
}

module.exports = {
  resolvePickerSku,
  arePickerCommercesCompatible,
  isOrderHeld,
  isOrderSecondaryConsolidated,
  buildSearchNumbers,
  FULL_ORDER_SELECT_FOR_PICKER,
  createLightDataPickerSync
};
