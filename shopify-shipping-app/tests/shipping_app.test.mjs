import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';

import { SYSTEM_PROFILES, SYSTEM_PROFILE_BY_CODE, WEIGHT_BRACKETS, resolveEffectiveProfile, computeFinalPrice } from '../core/profiles.mjs';
import { compileProfileBundle, SHOPIFY_METAFIELD_BYTE_LIMIT, RATE_PREFIX } from '../core/rate_compiler.mjs';
import { diffMasterRates, diffCompiledBundles, isProfileAffectedByMasterDiff } from '../core/rate_diff.mjs';
import { generateProfileExcelBuffer, generateProfileCsvString } from '../core/excel_exporter.mjs';
import {
  buildShopifyMethodInput,
  verifySessionTokenJwt,
  verifyShopifyOAuthHmac,
  verifyShopifyWebhookHmac
} from '../server/shopify_graphql.mjs';
import { cartDeliveryOptionsTransformRun } from '../extensions/stocka-delivery-customization/src/cart_delivery_options_transform_run.js';
import { cartValidationsGenerateRun } from '../extensions/stocka-checkout-validation/src/cart_validations_generate_run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ratesFile = path.resolve(__dirname, '..', '..', 'js', 'shipping_rates.js');
const masterRates = new Function(fs.readFileSync(ratesFile, 'utf8').replace('window.shippingRates =', 'return '))();

function simulateCheckout(bundle, { provinceCode, city, weightKg, subtotalClp = 25000, cartAttrComuna = '', extraMerchantRates = [] }) {
  const zone = bundle.shopifyZones.find((z) => z.provinceCode === provinceCode);
  const nativeMethods = zone
    ? zone.methods.filter((m) => {
        if (m.bracketKey === 'FREE') return true;
        const minOk = m.minWeightKg === null || weightKg >= m.minWeightKg;
        const maxOk = m.maxWeightKg === null || weightKg <= m.maxWeightKg;
        return minOk && maxOk;
      })
    : [];

  const deliveryOptions = [
    ...nativeMethods.map((m, idx) => ({
      handle: `stk_${idx}`,
      title: m.title,
      cost: { amount: String(m.priceClp) }
    })),
    ...extraMerchantRates
  ];

  const { operations } = cartDeliveryOptionsTransformRun({
    cart: {
      cost: { subtotalAmount: { amount: String(subtotalClp) } },
      comunaAttr: { value: cartAttrComuna },
      regionAttr: { value: '' },
      deliveryGroups: [
        {
          deliveryAddress: { countryCode: 'CL', provinceCode, city },
          deliveryOptions
        }
      ]
    },
    deliveryCustomization: {
      cfg: { value: bundle.metafields.cfg.value },
      t: { value: bundle.metafields.t.value },
      m1: { value: bundle.metafields.m1.value },
      m2: { value: bundle.metafields.m2.value }
    }
  });

  const hidden = new Set();
  const renamed = new Map();
  const moves = [];
  for (const op of operations) {
    if (op.deliveryOptionHide) hidden.add(op.deliveryOptionHide.deliveryOptionHandle);
    if (op.deliveryOptionRename) renamed.set(op.deliveryOptionRename.deliveryOptionHandle, op.deliveryOptionRename.title);
    if (op.deliveryOptionMove) moves.push(op.deliveryOptionMove);
  }

  const visible = deliveryOptions
    .filter((o) => !hidden.has(o.handle))
    .map((o) => ({
      handle: o.handle,
      title: renamed.get(o.handle) || o.title,
      priceClp: Number(o.cost.amount)
    }));

  for (const mv of moves) {
    const idx = visible.findIndex((o) => o.handle === mv.deliveryOptionHandle);
    if (idx !== -1) {
      const [item] = visible.splice(idx, 1);
      visible.splice(Math.min(mv.index, visible.length), 0, item);
    }
  }

  return visible;
}

test('1. All 4 standard profiles compile cleanly under Shopify metafield & complexity limits', () => {
  for (const prof of SYSTEM_PROFILES) {
    const eff = resolveEffectiveProfile(prof, {
      pricing: { free_shipping: { enabled: true, min_subtotal_clp: 50000 } }
    });
    const bundle = compileProfileBundle(masterRates, eff);

    assert.equal(bundle.stats.totalComunas, 346);
    for (const key of ['cfg', 't', 'm1', 'm2']) {
      assert.ok(
        bundle.stats.metafieldBytes[key] <= SHOPIFY_METAFIELD_BYTE_LIMIT,
        `Profile ${prof.code} metafield ${key} exceeded limit: ${bundle.stats.metafieldBytes[key]}`
      );
    }
    assert.ok(bundle.stats.metafieldBytes.total < 30_000, 'Total metafield bytes must stay well below 128 KB');
    assert.ok(bundle.stats.maxRatesPerZoneBracket <= 25, 'Max native rates per region+bracket should stay tiny');

    if (prof.code === 'stocka_rm_only') {
      assert.equal(bundle.stats.totalZones, 1);
      assert.equal(bundle.shopifyZones[0].provinceCode, 'CL-RM');
      assert.equal(bundle.stats.coveredComunas, 36);
      assert.ok(bundle.stats.totalNativeRates <= 15);
    } else {
      assert.equal(bundle.stats.totalZones, 16);
      assert.equal(bundle.stats.coveredComunas, 346);
    }
  }
});

test('2. Exhaustive Checkout Function verification: ALL 346 comunas x 7 brackets x 4 profiles (9,688 checkouts)', () => {
  const sampleWeights = [0.5, 2.0, 4.5, 7.5, 10.5, 13.5, 16.5];

  for (const prof of SYSTEM_PROFILES) {
    const eff = resolveEffectiveProfile(prof);
    const bundle = compileProfileBundle(masterRates, eff);

    let checks = 0;
    for (const item of Object.values(bundle.resolvedMatrix)) {
      for (let bIdx = 0; bIdx < WEIGHT_BRACKETS.length; bIdx++) {
        const bKey = WEIGHT_BRACKETS[bIdx].key;
        const visible = simulateCheckout(bundle, {
          provinceCode: item.provinceCode,
          city: item.comuna,
          weightKg: sampleWeights[bIdx]
        });

        // Never leak raw _STK| titles to the buyer
        for (const opt of visible) {
          assert.ok(!opt.title.startsWith(RATE_PREFIX), `Raw _STK title leaked: ${opt.title}`);
        }

        const expectedPrices = Object.values(item.rates[bKey])
          .filter((p) => p !== null && p > 0)
          .sort((a, b) => a - b);
        const actualPrices = visible.map((o) => o.priceClp).sort((a, b) => a - b);

        assert.deepEqual(
          actualPrices,
          expectedPrices,
          `Mismatch on profile=${prof.code}, comuna=${item.comuna}, bracket=${bKey}`
        );

        // Verify priority order for stocka_all_plus_couriers in covered RM comunas: Stocka must be index 0!
        if (prof.code === 'stocka_all_plus_couriers' && item.hasStockaCoverage && visible.length > 1) {
          assert.ok(visible[0].title.includes('Stocka'), `Expected Stocka first in ${item.comuna}, got ${visible[0].title}`);
        }
        checks++;
      }
    }
    assert.equal(checks, 346 * 7);
  }
});

test('3. Chilean typos, aliases, empty city placeholder, merchant custom rates preservation, and conditional free shipping', () => {
  const eff = resolveEffectiveProfile(SYSTEM_PROFILE_BY_CODE.stocka_rm_plus_couriers, {
    pricing: {
      free_shipping: {
        enabled: true,
        min_subtotal_clp: 50000,
        scope: 'rm_stocka_only',
        hide_paid_when_free: false,
        label: 'Envío Gratis Stocka'
      }
    }
  });
  const bundle = compileProfileBundle(masterRates, eff);

  // Accents, abbreviations, typos
  for (const [prov, inputCity] of [
    ['CL-RM', 'Ñuñoa'],
    ['CL-RM', 'Nunoa'],
    ['CL-RM', 'Providensia'],
    ['CL-RM', 'stgo'],
    ['CL-RM', 'Pte Alto'],
    ['CL-VS', 'Viña'],
    ['CL-AI', 'Coihaique'],
    ['CL-AI', 'Aisén']
  ]) {
    const res = simulateCheckout(bundle, { provinceCode: prov, city: inputCity, weightKg: 1 });
    assert.ok(res.length >= 1, `Expected match for ${inputCity} (${prov})`);
    assert.ok(!res[0].title.startsWith(RATE_PREFIX));
  }

  // Empty city on initial checkout load -> single clean placeholder, zero raw _STK codes
  const emptyRes = simulateCheckout(bundle, { provinceCode: 'CL-RM', city: '', weightKg: 1 });
  assert.equal(emptyRes.length, 1);
  assert.equal(emptyRes[0].title, 'Ingresa tu comuna para calcular el envío exacto');

  // Merchant custom rate (e.g. Retiro en tienda) is preserved untouched
  const withPickup = simulateCheckout(bundle, {
    provinceCode: 'CL-RM',
    city: 'Providencia',
    weightKg: 1,
    extraMerchantRates: [{ handle: 'merchant_pickup', title: 'Retiro en tienda Ñuñoa', cost: { amount: '0' } }]
  });
  assert.ok(withPickup.some((o) => o.handle === 'merchant_pickup' && o.title === 'Retiro en tienda Ñuñoa'));

  // Free shipping qualifies in RM covered comuna when subtotal >= 50000
  const freeQual = simulateCheckout(bundle, { provinceCode: 'CL-RM', city: 'Providencia', weightKg: 1, subtotalClp: 55000 });
  assert.equal(freeQual[0].title, 'Envío Gratis Stocka');
  assert.equal(freeQual[0].priceClp, 0);

  // Free shipping does NOT qualify below 50000
  const freeBelow = simulateCheckout(bundle, { provinceCode: 'CL-RM', city: 'Providencia', weightKg: 1, subtotalClp: 30000 });
  assert.ok(freeBelow.every((o) => o.priceClp > 0));

  // Free shipping does NOT qualify in Valparaíso when scope === 'rm_stocka_only'
  const freeRegion = simulateCheckout(bundle, { provinceCode: 'CL-VS', city: 'Algarrobo', weightKg: 1, subtotalClp: 80000 });
  assert.ok(freeRegion.every((o) => o.priceClp > 0));
});

test('4. Pricing math: IVA x1.19 default, net mode, % margin, CLP subsidy, and rounding steps', () => {
  assert.equal(computeFinalPrice(3200, { tax_mode: 'iva_included', iva_rate: 0.19, margin_type: 'none', margin_value: 0, rounding_step: 10, rounding_mode: 'ceil' }), 3810);
  assert.equal(computeFinalPrice(3200, { tax_mode: 'iva_included', iva_rate: 0.19, margin_type: 'none', margin_value: 0, rounding_step: 100, rounding_mode: 'ceil' }), 3900);
  assert.equal(computeFinalPrice(3200, { tax_mode: 'net', iva_rate: 0.19, margin_type: 'none', margin_value: 0, rounding_step: 1, rounding_mode: 'ceil' }), 3200);
  assert.equal(computeFinalPrice(3200, { tax_mode: 'iva_included', iva_rate: 0.19, margin_type: 'percent', margin_value: 10, rounding_step: 10, rounding_mode: 'ceil' }), 4190);
  assert.equal(computeFinalPrice(3200, { tax_mode: 'iva_included', iva_rate: 0.19, margin_type: 'fixed_clp', margin_value: -1000, rounding_step: 10, rounding_mode: 'ceil' }), 2810);
});

test('5. Checkout Validation Function gates strictly on CHECKOUT_COMPLETION and skips Local Pickup', () => {
  const eff = resolveEffectiveProfile(SYSTEM_PROFILE_BY_CODE.stocka_rm_only);
  const bundle = compileProfileBundle(masterRates, eff);

  const runVal = (step, addr, deliveryMethodType = 'SHIPPING') =>
    cartValidationsGenerateRun({
      buyerJourney: { step },
      cart: {
        comunaAttr: { value: '' },
        regionAttr: { value: '' },
        deliveryGroups: [{ selectedDeliveryOption: { deliveryMethodType }, deliveryAddress: addr }]
      },
      validation: {
        cfg: { value: bundle.metafields.cfg.value },
        m1: { value: bundle.metafields.m1.value },
        m2: { value: bundle.metafields.m2.value }
      }
    }).operations[0].validationAdd.errors;

  // Never blocks CART_INTERACTION even with uncovered comuna
  assert.equal(runVal('CART_INTERACTION', { countryCode: 'CL', provinceCode: 'CL-VS', city: 'Algarrobo' }).length, 0);

  // Blocks uncovered comuna on CHECKOUT_COMPLETION (Buin is non-Stocka RM, Algarrobo is Valparaíso)
  const buinErrors = runVal('CHECKOUT_COMPLETION', { countryCode: 'CL', provinceCode: 'CL-RM', city: 'Buin' });
  assert.equal(buinErrors.length, 1);
  assert.equal(buinErrors[0].target, '$.cart.deliveryGroups[0].deliveryAddress.city');

  // Never blocks Local Pickup
  assert.equal(runVal('CHECKOUT_COMPLETION', { countryCode: 'CL', provinceCode: 'CL-VS', city: 'Algarrobo' }, 'PICK_UP').length, 0);

  // Allows covered Stocka RM comuna (even with typo)
  assert.equal(runVal('CHECKOUT_COMPLETION', { countryCode: 'CL', provinceCode: 'CL-RM', city: 'Providensia' }).length, 0);
});

test('6. Master diff selectively flags ONLY stores whose active profile uses changed couriers', () => {
  const updatedRates = structuredClone(masterRates);
  updatedRates.algarrobo.rates['0-1'].starken += 500;
  updatedRates.antofagasta.rates['0-1'].starken += 700;

  const masterDiff = diffMasterRates(masterRates, updatedRates);
  assert.deepEqual(masterDiff.changedCouriers, ['starken']);
  assert.equal(masterDiff.summaryByCourier.starken.changedComunas, 2);

  const rmOnlyProfile = resolveEffectiveProfile(SYSTEM_PROFILE_BY_CODE.stocka_rm_only);
  const rmPlusCouriers = resolveEffectiveProfile(SYSTEM_PROFILE_BY_CODE.stocka_rm_plus_couriers);

  assert.equal(isProfileAffectedByMasterDiff(rmOnlyProfile, masterDiff), false);
  assert.equal(isProfileAffectedByMasterDiff(rmPlusCouriers, masterDiff), true);

  const prevBundle = compileProfileBundle(masterRates, rmPlusCouriers);
  const nextBundle = compileProfileBundle(updatedRates, rmPlusCouriers);
  const storeDiff = diffCompiledBundles(prevBundle, nextBundle);
  assert.equal(storeDiff.hasChanges, true);
  assert.equal(storeDiff.changedComunasCount, 2);
  assert.deepEqual(storeDiff.affectedCouriers, ['starken']);
});

test('7. Excel (.xlsx) & CSV export produce valid files matching checkout prices', () => {
  const eff = resolveEffectiveProfile(SYSTEM_PROFILE_BY_CODE.stocka_rm_plus_couriers);
  const bundle = compileProfileBundle(masterRates, eff);

  const xlsxBuf = generateProfileExcelBuffer(bundle, { versionLabel: 'v2026.12', shopDomain: 'tienda.myshopify.com' });
  const wb = XLSX.read(xlsxBuf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['Resumen Perfil', 'Tarifas por Comuna', 'Matriz Comparativa']);

  const detailed = XLSX.utils.sheet_to_json(wb.Sheets['Tarifas por Comuna']);
  const provRow = detailed.find((r) => r.Comuna === 'Providencia');
  assert.ok(provRow, 'Providencia row expected in Excel');
  assert.equal(provRow.Courier, 'STOCKA');
  assert.equal(provRow['0-1 kg (CLP)'], bundle.resolvedMatrix.providencia.rates['0-1'].stocka);

  const csv = generateProfileCsvString(bundle);
  assert.ok(csv.startsWith('\uFEFFRegion;Codigo_Region;Comuna;'));
});

test('8. Shopify GraphQL method builder & OAuth / Webhook / App Bridge JWT security verifiers', () => {
  const methodInput = buildShopifyMethodInput(
    { title: '_STK|B0|3810#0', priceClp: 3810, minWeightKg: 0, maxWeightKg: 1 },
    'CLP'
  );
  assert.equal(methodInput.rateDefinition.price.amount, '3810');
  assert.equal(methodInput.weightConditionsToCreate.length, 2);

  const secret = 'shpss_test_secret_123456';
  // OAuth HMAC
  const params = new URLSearchParams({ code: 'abc', shop: 'demo.myshopify.com', timestamp: '1700000000' });
  const oauthMsg = 'code=abc&shop=demo.myshopify.com&timestamp=1700000000';
  params.set('hmac', crypto.createHmac('sha256', secret).update(oauthMsg).digest('hex'));
  assert.equal(verifyShopifyOAuthHmac(params, secret), true);
  params.set('shop', 'evil.myshopify.com');
  assert.equal(verifyShopifyOAuthHmac(params, secret), false);

  // Webhook HMAC
  const raw = Buffer.from(JSON.stringify({ shop_domain: 'demo.myshopify.com' }), 'utf8');
  const whHmac = crypto.createHmac('sha256', secret).update(raw).digest('base64');
  assert.equal(verifyShopifyWebhookHmac(raw, whHmac, secret), true);
  assert.equal(verifyShopifyWebhookHmac(raw, 'invalid_hmac', secret), false);

  // App Bridge Session Token JWT
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({ aud: 'client_123', dest: 'https://demo.myshopify.com', sub: 'user_1', nbf: now - 10, exp: now + 300 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  const verified = verifySessionTokenJwt(`${header}.${payload}.${sig}`, 'client_123', secret);
  assert.equal(verified?.shopDomain, 'demo.myshopify.com');
  assert.equal(verifySessionTokenJwt(`${header}.${payload}.${sig}`, 'wrong_client', secret), null);
});
