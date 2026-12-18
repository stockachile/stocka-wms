// Core Rate Compiler for Shopify Non-CCS Architecture (Basic / Grow / Advanced / Plus)
// Compiles WMS Stocka master rates + effective profile into:
//   1. Resolved per-comuna final CLP pricing matrix (for Excel/CSV export & UI preview)
//   2. Minimal deduplicated 16-region Shopify native shipping zones & weight-conditional methods
//   3. Ultra-compact flat metafields (< 10,000 bytes each, 4 metafields = 12 GraphQL complexity pts)
//      designed for O(1) zero-JSON-parse lookup inside Shopify Functions (Delivery Customization + Validation).

import crypto from 'node:crypto';
import { CHILE_REGIONS, REGION_BY_CODE2, normalizeComunaKey, resolveChileRegion } from './chile_regions.mjs';
import { COURIERS, WEIGHT_BRACKETS, computeFinalPrice, getActiveCouriersForProfile } from './profiles.mjs';

export const SHOPIFY_METAFIELD_BYTE_LIMIT = 9800; // Hard Shopify Function cap is 10,000 bytes
export const RATE_PREFIX = '_STK';
export const FREE_RATE_TITLE = `${RATE_PREFIX}|FREE`;

/**
 * Encodes a native Shopify method title for a weight bracket and CLP price slot.
 * Example: _STK|B0|3810#0
 */
export function buildNativeRateTitle(bracketIndex, priceClp, slotIndex = 0) {
  return `${RATE_PREFIX}|B${bracketIndex}|${priceClp}#${slotIndex}`;
}

/**
 * Determines which profile rule bucket applies to a given comuna.
 */
export function getRuleBucketKey(regionCode2, hasStockaCoverage) {
  if (regionCode2 === 'RM') {
    return hasStockaCoverage ? 'rm_stocka_covered' : 'rm_non_stocka';
  }
  return 'other_regions';
}

/**
 * Checks whether a comuna qualifies for conditional free shipping under the profile config.
 */
export function isComunaEligibleForFreeShipping(regionCode2, hasStockaCoverage, freeCfg) {
  if (!freeCfg || !freeCfg.enabled) return false;
  if (freeCfg.scope === 'all') return true;
  if (freeCfg.scope === 'rm_only') return regionCode2 === 'RM';
  if (freeCfg.scope === 'rm_stocka_only') return regionCode2 === 'RM' && hasStockaCoverage;
  return false;
}

/**
 * Compiles masterRates + effectiveProfile into a complete deployable bundle.
 *
 * @param {Record<string, any>} masterRates - Map keyed by normalized comuna name (same shape as window.shippingRates / public.shipping_rates.rates)
 * @param {object} effectiveProfile - Resolved profile from resolveEffectiveProfile()
 */
export function compileProfileBundle(masterRates, effectiveProfile) {
  if (!masterRates || typeof masterRates !== 'object') {
    throw new Error('masterRates object is required');
  }

  const { rules, pricing, display } = effectiveProfile.config;
  const resolvedMatrix = {};
  const unmappedRegions = [];

  // Step 1: Resolve final consumer CLP price per comuna x bracket x courier
  const sortedComunaKeys = Object.keys(masterRates).sort();

  for (const rawKey of sortedComunaKeys) {
    const entry = masterRates[rawKey];
    if (!entry || !entry.rates) continue;

    const regionInfo = resolveChileRegion(entry.region);
    if (!regionInfo) {
      unmappedRegions.push({ key: rawKey, region: entry.region });
      continue;
    }

    const comunaKey = normalizeComunaKey(entry.comuna || rawKey);
    const hasStockaCoverage = WEIGHT_BRACKETS.some((b) => {
      const val = entry.rates[b.key]?.stocka;
      return val !== null && val !== undefined && Number(val) > 0;
    });

    const bucketKey = getRuleBucketKey(regionInfo.code2, hasStockaCoverage);
    const bucketRule = rules[bucketKey] || { couriers: [], priority_order: [] };
    const allowedCouriers = new Set(bucketRule.couriers || []);

    const finalRates = {};
    const transitDays = {};
    const availableCouriersSet = new Set();

    for (const c of COURIERS) {
      transitDays[c.id] = allowedCouriers.has(c.id) ? (entry.transit_days?.[c.id] ?? null) : null;
    }

    for (const b of WEIGHT_BRACKETS) {
      finalRates[b.key] = {};
      for (const c of COURIERS) {
        if (!allowedCouriers.has(c.id)) {
          finalRates[b.key][c.id] = null;
          continue;
        }
        const netPrice = entry.rates[b.key]?.[c.id];
        const finalPrice = computeFinalPrice(netPrice, pricing);
        finalRates[b.key][c.id] = finalPrice;
        if (finalPrice !== null && finalPrice > 0) {
          availableCouriersSet.add(c.id);
        }
      }
    }

    const hasAnyCoverage = availableCouriersSet.size > 0;
    const freeEligible = hasAnyCoverage && isComunaEligibleForFreeShipping(regionInfo.code2, hasStockaCoverage, pricing.free_shipping);

    resolvedMatrix[comunaKey] = {
      comunaKey,
      comuna: entry.comuna || rawKey,
      region: regionInfo.name,
      regionCode2: regionInfo.code2,
      provinceCode: regionInfo.provinceCode,
      bucketKey,
      hasStockaCoverage,
      hasAnyCoverage,
      freeEligible,
      availableCouriers: COURIERS.map((c) => c.id).filter((id) => availableCouriersSet.has(id)),
      transit_days: transitDays,
      rates: finalRates
    };
  }

  if (unmappedRegions.length > 0) {
    throw new Error(`Unmapped Chilean regions found: ${JSON.stringify(unmappedRegions.slice(0, 5))}`);
  }

  // Step 2: Build minimal deduplicated native Shopify shipping zones (only active regions)
  const comunasByRegion = {};
  for (const r of CHILE_REGIONS) {
    comunasByRegion[r.code2] = [];
  }
  for (const item of Object.values(resolvedMatrix)) {
    if (item.hasAnyCoverage) {
      comunasByRegion[item.regionCode2].push(item);
    }
  }

  const shopifyZones = [];
  let totalNativeRates = 0;
  let maxRatesPerZoneBracket = 0;

  for (const r of CHILE_REGIONS) {
    const regionComunas = comunasByRegion[r.code2];
    if (regionComunas.length === 0) continue; // E.g. stocka_rm_only skips the other 15 regions completely!

    const methods = [];

    for (const b of WEIGHT_BRACKETS) {
      // Track max multiplicity of any exact CLP price within a single comuna in this region+bracket
      // (so if Bluexpress and Starken cost the exact same in one comuna, we allocate #0 and #1).
      const priceMaxSlots = new Map();

      for (const item of regionComunas) {
        const localCounts = new Map();
        for (const c of COURIERS) {
          const price = item.rates[b.key][c.id];
          if (price !== null && price > 0) {
            const nextCount = (localCounts.get(price) || 0) + 1;
            localCounts.set(price, nextCount);
            if (nextCount > (priceMaxSlots.get(price) || 0)) {
              priceMaxSlots.set(price, nextCount);
            }
          }
        }
      }

      const sortedPrices = [...priceMaxSlots.keys()].sort((a, bPrice) => a - bPrice);
      let bracketSlotsCount = 0;

      for (const price of sortedPrices) {
        const slots = priceMaxSlots.get(price);
        for (let slotIdx = 0; slotIdx < slots; slotIdx++) {
          const isTopBracket = b.index === WEIGHT_BRACKETS.length - 1;
          const maxKg = isTopBracket && pricing.over_max_weight_policy === 'use_top_bracket'
            ? null
            : b.maxKg;

          methods.push({
            title: buildNativeRateTitle(b.index, price, slotIdx),
            priceClp: price,
            bracketKey: b.key,
            bracketIndex: b.index,
            minWeightKg: b.minKg,
            maxWeightKg: maxKg,
            slotIndex: slotIdx
          });
          bracketSlotsCount++;
        }
      }

      if (bracketSlotsCount > maxRatesPerZoneBracket) {
        maxRatesPerZoneBracket = bracketSlotsCount;
      }
    }

    // Add single $0 rate for conditional free shipping if any comuna in this region is eligible
    const regionHasFreeEligible = regionComunas.some((item) => item.freeEligible);
    if (pricing.free_shipping?.enabled && regionHasFreeEligible) {
      methods.push({
        title: FREE_RATE_TITLE,
        priceClp: 0,
        bracketKey: 'FREE',
        bracketIndex: -1,
        minWeightKg: null,
        maxWeightKg: null,
        slotIndex: 0
      });
    }

    totalNativeRates += methods.length;
    shopifyZones.push({
      code2: r.code2,
      provinceCode: r.provinceCode,
      regionName: r.name,
      zoneName: `Stocka - ${r.provinceCode} (${r.name})`,
      coveredComunasCount: regionComunas.length,
      methods
    });
  }

  // Step 3: Build ultra-compact flat metafields (< 10,000 bytes each)
  // Format of `t` (base-36 prices for massive byte savings):
  //   \ns0|2xu,2xu,2xu,2xu,5vo,5vo,5vo\nb0|5xc,7yo,...\n
  // Format of `m1` & `m2`:
  //   \nRM:providencia|0,-1,-1,-1|1,0,0,0|1\n
  //   Fields: REGION2:comunaKey | sIdx,bIdx,kIdx,cIdx | dS,dB,dK,dC | freeFlag(0|1)
  const vecMaps = {};
  const tLines = [];

  for (const c of COURIERS) {
    const vm = new Map();
    let idx = 0;
    for (const item of Object.values(resolvedMatrix)) {
      if (!item.hasAnyCoverage) continue;
      const arr = WEIGHT_BRACKETS.map((b) => item.rates[b.key][c.id] ?? 0);
      if (arr.every((v) => v === 0)) continue;
      const b36Key = arr.map((v) => (v > 0 ? v.toString(36) : '0')).join(',');
      if (!vm.has(b36Key)) {
        vm.set(b36Key, idx);
        tLines.push(`${c.shortCode}${idx}|${b36Key}`);
        idx++;
      }
    }
    vecMaps[c.id] = vm;
  }

  const tStr = tLines.length > 0 ? `\n${tLines.join('\n')}\n` : '\n';

  // Build comuna lookup lines (only covered comunas need entries; uncovered comunas won't match -> blocked/hidden!)
  const mLines = [];
  for (const item of Object.values(resolvedMatrix)) {
    if (!item.hasAnyCoverage) continue;
    const idxs = COURIERS.map((c) => {
      const arr = WEIGHT_BRACKETS.map((b) => item.rates[b.key][c.id] ?? 0);
      if (arr.every((v) => v === 0)) return -1;
      const b36Key = arr.map((v) => (v > 0 ? v.toString(36) : '0')).join(',');
      return vecMaps[c.id].get(b36Key);
    });
    const days = COURIERS.map((c) => item.transit_days[c.id] ?? 0);
    const freeFlag = item.freeEligible ? 1 : 0;
    mLines.push(`${item.regionCode2}:${item.comunaKey}|${idxs.join(',')}|${days.join(',')}|${freeFlag}`);
  }

  // Split mLines evenly by byte size into m1 and m2 so both stay strictly < 9,800 bytes
  const m1Lines = [];
  const m2Lines = [];
  let m1Bytes = 2; // leading + trailing \n
  const targetHalfBytes = Math.ceil(Buffer.byteLength(`\n${mLines.join('\n')}\n`, 'utf8') / 2);

  for (const line of mLines) {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (m1Bytes + lineBytes <= Math.min(targetHalfBytes + 128, SHOPIFY_METAFIELD_BYTE_LIMIT - 200)) {
      m1Lines.push(line);
      m1Bytes += lineBytes;
    } else {
      m2Lines.push(line);
    }
  }

  const m1Str = m1Lines.length > 0 ? `\n${m1Lines.join('\n')}\n` : '\n';
  const m2Str = m2Lines.length > 0 ? `\n${m2Lines.join('\n')}\n` : '\n';

  // Compact cfg JSON (< 1 KB)
  const cfgObj = {
    v: 1,
    p: effectiveProfile.code,
    td: display.show_transit_days ? 1 : 0,
    lbl: {
      s: display.labels?.stocka || 'Despacho Stocka (RM)',
      b: display.labels?.bluexpress || 'Bluexpress Estándar',
      k: display.labels?.starken || 'Starken Domicilio',
      c: display.labels?.chilexpress || 'Chilexpress Express'
    },
    ord: {
      rm_cov: rules.rm_stocka_covered?.priority_order || ['stocka'],
      rm_non: rules.rm_non_stocka?.priority_order || ['cheapest_first'],
      other: rules.other_regions?.priority_order || ['cheapest_first']
    },
    fr: {
      on: pricing.free_shipping?.enabled ? 1 : 0,
      min: pricing.free_shipping?.min_subtotal_clp || 0,
      hp: pricing.free_shipping?.hide_paid_when_free ? 1 : 0,
      lbl: pricing.free_shipping?.label || 'Envío Gratis'
    },
    msg: display.no_coverage_message || 'Sin cobertura en la comuna ingresada.'
  };
  const cfgStr = JSON.stringify(cfgObj);

  const metafields = {
    cfg: { key: 'cfg', type: 'json', value: cfgStr },
    t:   { key: 't',   type: 'multi_line_text_field', value: tStr },
    m1:  { key: 'm1',  type: 'multi_line_text_field', value: m1Str },
    m2:  { key: 'm2',  type: 'multi_line_text_field', value: m2Str }
  };

  const metafieldBytes = {
    cfg: Buffer.byteLength(cfgStr, 'utf8'),
    t:   Buffer.byteLength(tStr, 'utf8'),
    m1:  Buffer.byteLength(m1Str, 'utf8'),
    m2:  Buffer.byteLength(m2Str, 'utf8')
  };
  metafieldBytes.total = metafieldBytes.cfg + metafieldBytes.t + metafieldBytes.m1 + metafieldBytes.m2;

  for (const [key, size] of Object.entries(metafieldBytes)) {
    if (key !== 'total' && size > SHOPIFY_METAFIELD_BYTE_LIMIT) {
      throw new Error(
        `Metafield '${key}' size (${size} bytes) exceeds safe Shopify Function limit (${SHOPIFY_METAFIELD_BYTE_LIMIT} bytes).`
      );
    }
  }

  // Deterministic hash covering zones + metafields (for idempotent sync detection)
  const hashInput = JSON.stringify({
    zones: shopifyZones.map((z) => ({
      p: z.provinceCode,
      m: z.methods.map((m) => [m.title, m.priceClp, m.minWeightKg, m.maxWeightKg])
    })),
    mf: [cfgStr, tStr, m1Str, m2Str]
  });
  const contentHash = crypto.createHash('sha256').update(hashInput).digest('hex');

  const coveredComunas = Object.values(resolvedMatrix).filter((x) => x.hasAnyCoverage).length;
  const totalComunas = Object.keys(resolvedMatrix).length;

  return {
    profileCode: effectiveProfile.code,
    profileName: effectiveProfile.name,
    effectiveProfile,
    activeCouriers: getActiveCouriersForProfile(effectiveProfile),
    resolvedMatrix,
    shopifyZones,
    metafields,
    contentHash,
    stats: {
      totalComunas,
      coveredComunas,
      uncoveredComunas: totalComunas - coveredComunas,
      totalZones: shopifyZones.length,
      totalNativeRates,
      maxRatesPerZoneBracket,
      uniqueVectorsCount: tLines.length,
      metafieldBytes
    }
  };
}
