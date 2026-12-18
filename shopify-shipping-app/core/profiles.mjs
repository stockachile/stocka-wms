// Declarative shipping rate profile definitions, defaults, merging, and pricing math.
// Matches public.shipping_rate_profiles in Supabase 1:1.

export const WEIGHT_BRACKETS = [
  { key: '0-1',   index: 0, minKg: 0,      maxKg: 1,  label: 'Hasta 1 kg' },
  { key: '1-3',   index: 1, minKg: 1.001,  maxKg: 3,  label: '1 a 3 kg' },
  { key: '3-6',   index: 2, minKg: 3.001,  maxKg: 6,  label: '3 a 6 kg' },
  { key: '6-9',   index: 3, minKg: 6.001,  maxKg: 9,  label: '6 a 9 kg' },
  { key: '9-12',  index: 4, minKg: 9.001,  maxKg: 12, label: '9 a 12 kg' },
  { key: '12-15', index: 5, minKg: 12.001, maxKg: 15, label: '12 a 15 kg' },
  { key: '15-18', index: 6, minKg: 15.001, maxKg: 18, label: '15 a 18 kg' }
];

// Canonical courier order (indices 0..3 used inside compact metafields)
export const COURIERS = [
  { id: 'stocka',      shortCode: 's', index: 0, defaultLabel: 'Despacho Stocka (RM)' },
  { id: 'bluexpress',  shortCode: 'b', index: 1, defaultLabel: 'Bluexpress Estándar' },
  { id: 'starken',     shortCode: 'k', index: 2, defaultLabel: 'Starken Domicilio' },
  { id: 'chilexpress', shortCode: 'c', index: 3, defaultLabel: 'Chilexpress Express' }
];

export const COURIER_BY_ID = Object.fromEntries(COURIERS.map((c) => [c.id, c]));

export const DEFAULT_PRICING_CONFIG = {
  tax_mode: 'iva_included', // 'iva_included' | 'net'
  iva_rate: 0.19,
  margin_type: 'none',      // 'none' | 'percent' | 'fixed_clp'
  margin_value: 0,
  rounding_step: 10,        // 1 | 10 | 100 | 500
  rounding_mode: 'ceil',    // 'ceil' | 'round'
  over_max_weight_policy: 'use_top_bracket', // 'use_top_bracket' | 'block'
  free_shipping: {
    enabled: false,
    min_subtotal_clp: 50000,
    scope: 'rm_stocka_only', // 'all' | 'rm_stocka_only' | 'rm_only'
    hide_paid_when_free: false,
    label: 'Envío Gratis'
  }
};

export const DEFAULT_DISPLAY_CONFIG = {
  show_transit_days: true,
  labels: {
    stocka: 'Despacho Stocka (RM)',
    bluexpress: 'Bluexpress Estándar',
    starken: 'Starken Domicilio',
    chilexpress: 'Chilexpress Express'
  },
  no_coverage_message: 'Lo sentimos, actualmente no tenemos cobertura de despacho en la comuna ingresada.'
};

export const SYSTEM_PROFILES = [
  {
    code: 'stocka_rm_plus_couriers',
    name: 'Stocka RM + Couriers Nacionales',
    description:
      'Usa tarifa STOCKA para las 36 comunas con cobertura RM y ofrece Bluexpress, Starken y Chilexpress para comunas periféricas de RM y todas las demás regiones de Chile.',
    sort_order: 10,
    config: {
      rules: {
        rm_stocka_covered: { couriers: ['stocka'], priority_order: ['stocka'] },
        rm_non_stocka:     { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] },
        other_regions:     { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] }
      },
      pricing: { ...DEFAULT_PRICING_CONFIG },
      display: { ...DEFAULT_DISPLAY_CONFIG }
    }
  },
  {
    code: 'stocka_rm_only',
    name: 'Solo Despachos RM (Cobertura Stocka)',
    description:
      'Ofrece despachos exclusivamente en las 36 comunas de la Región Metropolitana con cobertura directa STOCKA. Bloquea otras comunas y regiones en el checkout.',
    sort_order: 20,
    config: {
      rules: {
        rm_stocka_covered: { couriers: ['stocka'], priority_order: ['stocka'] },
        rm_non_stocka:     { couriers: [], priority_order: [] },
        other_regions:     { couriers: [], priority_order: [] }
      },
      pricing: {
        ...DEFAULT_PRICING_CONFIG,
        free_shipping: {
          ...DEFAULT_PRICING_CONFIG.free_shipping,
          hide_paid_when_free: true,
          label: 'Envío Gratis RM'
        }
      },
      display: {
        ...DEFAULT_DISPLAY_CONFIG,
        no_coverage_message:
          'Lo sentimos, actualmente solo despachamos a comunas urbanas de la Región Metropolitana.'
      }
    }
  },
  {
    code: 'couriers_only',
    name: 'Solo Couriers (Todo Chile)',
    description:
      'Ofrece Bluexpress, Starken y Chilexpress en las 346 comunas de Chile (incluyendo RM), ordenado automáticamente desde la alternativa más económica.',
    sort_order: 30,
    config: {
      rules: {
        rm_stocka_covered: { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] },
        rm_non_stocka:     { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] },
        other_regions:     { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] }
      },
      pricing: {
        ...DEFAULT_PRICING_CONFIG,
        free_shipping: {
          ...DEFAULT_PRICING_CONFIG.free_shipping,
          min_subtotal_clp: 60000,
          scope: 'all',
          label: 'Envío Gratis Estándar'
        }
      },
      display: {
        ...DEFAULT_DISPLAY_CONFIG,
        no_coverage_message:
          'Lo sentimos, no encontramos cobertura de courier para la comuna ingresada.'
      }
    }
  },
  {
    code: 'stocka_all_plus_couriers',
    name: 'Stocka + Couriers en RM (Cliente elige)',
    description:
      'En comunas RM con cobertura Stocka muestra la tarifa Stocka primero junto a Bluexpress, Starken y Chilexpress. En el resto del país ofrece los 3 couriers.',
    sort_order: 40,
    config: {
      rules: {
        rm_stocka_covered: {
          couriers: ['stocka', 'bluexpress', 'starken', 'chilexpress'],
          priority_order: ['stocka', 'cheapest_first']
        },
        rm_non_stocka: { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] },
        other_regions: { couriers: ['bluexpress', 'starken', 'chilexpress'], priority_order: ['cheapest_first'] }
      },
      pricing: { ...DEFAULT_PRICING_CONFIG },
      display: { ...DEFAULT_DISPLAY_CONFIG }
    }
  }
];

export const SYSTEM_PROFILE_BY_CODE = Object.fromEntries(SYSTEM_PROFILES.map((p) => [p.code, p]));

function deepMerge(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return source !== undefined ? source : target;
  }
  const out = { ...(target && typeof target === 'object' ? target : {}) };
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merges a base profile definition with merchant-level overrides (IVA, margin, rounding, free shipping, labels, courier toggles).
 */
export function resolveEffectiveProfile(baseProfile, customOverrides = {}) {
  if (!baseProfile || !baseProfile.config) {
    throw new Error('Base profile with config object is required');
  }
  const mergedConfig = deepMerge(
    {
      rules: baseProfile.config.rules,
      pricing: DEFAULT_PRICING_CONFIG,
      display: DEFAULT_DISPLAY_CONFIG
    },
    deepMerge(baseProfile.config, customOverrides || {})
  );

  // Sanitize courier lists against known courier IDs
  const validIds = new Set(COURIERS.map((c) => c.id));
  for (const bucketKey of ['rm_stocka_covered', 'rm_non_stocka', 'other_regions']) {
    const bucket = mergedConfig.rules[bucketKey] || { couriers: [], priority_order: [] };
    bucket.couriers = (bucket.couriers || []).filter((id) => validIds.has(id));
    mergedConfig.rules[bucketKey] = bucket;
  }

  // Validate numeric pricing parameters
  const p = mergedConfig.pricing;
  p.iva_rate = Number.isFinite(Number(p.iva_rate)) ? Number(p.iva_rate) : 0.19;
  p.margin_value = Number.isFinite(Number(p.margin_value)) ? Number(p.margin_value) : 0;
  const allowedSteps = [1, 10, 50, 100, 500, 1000];
  p.rounding_step = allowedSteps.includes(Number(p.rounding_step)) ? Number(p.rounding_step) : 10;
  p.rounding_mode = p.rounding_mode === 'round' ? 'round' : 'ceil';
  p.tax_mode = p.tax_mode === 'net' ? 'net' : 'iva_included';
  p.over_max_weight_policy = p.over_max_weight_policy === 'block' ? 'block' : 'use_top_bracket';

  if (p.free_shipping) {
    p.free_shipping.enabled = Boolean(p.free_shipping.enabled);
    p.free_shipping.min_subtotal_clp = Math.max(0, Math.round(Number(p.free_shipping.min_subtotal_clp) || 0));
  }

  return {
    code: baseProfile.code,
    name: baseProfile.name,
    description: baseProfile.description || '',
    config: mergedConfig
  };
}

/**
 * Computes final CLP checkout price from a net tariff value using profile pricing rules.
 * Returns null if netClp is null/undefined/<=0.
 */
export function computeFinalPrice(netClp, pricingConfig = DEFAULT_PRICING_CONFIG) {
  if (netClp === null || netClp === undefined) return null;
  const raw = Number(netClp);
  if (!Number.isFinite(raw) || raw <= 0) return null;

  let value = raw;

  // 1. Apply IVA (default x1.19)
  if (pricingConfig.tax_mode !== 'net') {
    value = value * (1 + (pricingConfig.iva_rate ?? 0.19));
  }

  // 2. Apply merchant margin or subsidy
  if (pricingConfig.margin_type === 'percent' && pricingConfig.margin_value) {
    value = value * (1 + pricingConfig.margin_value / 100);
  } else if (pricingConfig.margin_type === 'fixed_clp' && pricingConfig.margin_value) {
    value = value + pricingConfig.margin_value;
  }

  // Never negative
  if (value <= 0) return 0;

  // 3. Apply commercial rounding
  const step = pricingConfig.rounding_step || 1;
  if (step <= 1) {
    return Math.round(value);
  }
  if (pricingConfig.rounding_mode === 'round') {
    return Math.round(value / step) * step;
  }
  return Math.ceil(value / step) * step;
}

/**
 * Lists the union of all couriers referenced by an effective profile.
 */
export function getActiveCouriersForProfile(effectiveProfile) {
  const r = effectiveProfile.config.rules;
  const set = new Set([
    ...(r.rm_stocka_covered?.couriers || []),
    ...(r.rm_non_stocka?.couriers || []),
    ...(r.other_regions?.couriers || [])
  ]);
  return COURIERS.map((c) => c.id).filter((id) => set.has(id));
}
