// Stocka Tarifas de Envío Chile — Embedded Shopify Public App Server
// Implements:
//   - Embedded App Security Headers (dynamic frame-ancestors CSP)
//   - OAuth 2.0 Install & Callback (GraphQL-only, Public App Store compliant)
//   - Mandatory GDPR Compliance Webhooks (customers/data_request, customers/redact, shop/redact) + app/uninstalled
//   - App Bridge Session Token JWT Auth (+ local dev preview fallback when ALLOW_DEV_PREVIEW=true)
//   - Profile & Pricing Config API, Manual "Actualizar tarifas en Shopify" Sync, Excel/CSV Download, Live Checkout Simulator

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';

import { SYSTEM_PROFILES, SYSTEM_PROFILE_BY_CODE, resolveEffectiveProfile } from '../core/profiles.mjs';
import { compileProfileBundle } from '../core/rate_compiler.mjs';
import { diffCompiledBundles } from '../core/rate_diff.mjs';
import { generateProfileExcelBuffer, generateProfileCsvString } from '../core/excel_exporter.mjs';
import {
  createShopifyGraphQLClient,
  fetchShopMetadata,
  syncCompiledBundleToShopify,
  verifySessionTokenJwt,
  verifyShopifyOAuthHmac,
  verifyShopifyWebhookHmac
} from './shopify_graphql.mjs';
import { cartDeliveryOptionsTransformRun } from '../extensions/stocka-delivery-customization/src/cart_delivery_options_transform_run.js';
import { cartValidationsGenerateRun } from '../extensions/stocka-checkout-validation/src/cart_validations_generate_run.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3080);
const APP_URL = (process.env.SHOPIFY_APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || '';
const SHOPIFY_SCOPES =
  process.env.SHOPIFY_SCOPES ||
  'read_shipping,write_shipping,read_delivery_customizations,write_delivery_customizations,read_validations,write_validations';
const ALLOW_DEV_PREVIEW = process.env.ALLOW_DEV_PREVIEW === 'true' || !SHOPIFY_CLIENT_ID;

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;

// In-memory store for local preview/testing when Supabase env vars are not configured
const devStateByShop = new Map();

function loadLocalMasterRatesFallback() {
  const localPath = path.resolve(__dirname, '..', '..', 'js', 'shipping_rates.js');
  const code = fs.readFileSync(localPath, 'utf8').replace('window.shippingRates =', 'return ');
  return new Function(code)();
}

async function getCurrentMasterRatesAndVersion() {
  if (supabase) {
    const { data: ver } = await supabase
      .from('shipping_rate_versions')
      .select('id, version_number, label, rates_snapshot, content_hash, changed_couriers, diff_summary, created_at')
      .eq('is_current', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (ver?.rates_snapshot) {
      return {
        version: {
          id: ver.id,
          version_number: ver.version_number,
          label: ver.label,
          content_hash: ver.content_hash,
          changed_couriers: ver.changed_couriers || [],
          diff_summary: ver.diff_summary || {},
          created_at: ver.created_at
        },
        rates: ver.rates_snapshot
      };
    }

    const { data: currentRow } = await supabase
      .from('shipping_rates')
      .select('rates, updated_at')
      .eq('id', 'current')
      .maybeSingle();

    if (currentRow?.rates) {
      return {
        version: {
          id: null,
          version_number: 1,
          label: 'Tarifario Actual WMS Stocka',
          content_hash: null,
          changed_couriers: [],
          diff_summary: {},
          created_at: currentRow.updated_at
        },
        rates: currentRow.rates
      };
    }
  }

  return {
    version: {
      id: 'local-v1',
      version_number: 1,
      label: 'Tarifario Local (js/shipping_rates.js)',
      content_hash: 'local',
      changed_couriers: [],
      diff_summary: {},
      created_at: new Date().toISOString()
    },
    rates: loadLocalMasterRatesFallback()
  };
}

async function listAvailableProfiles() {
  if (supabase) {
    const { data } = await supabase
      .from('shipping_rate_profiles')
      .select('id, code, name, description, sort_order, config')
      .eq('is_active', true)
      .order('sort_order', { ascending: true });
    if (data && data.length > 0) return data;
  }
  return SYSTEM_PROFILES.map((p) => ({ id: p.code, ...p }));
}

async function getOrCreateShopConfig(shopDomain, profiles) {
  const defaultProf = profiles.find((p) => p.code === 'stocka_rm_plus_couriers') || profiles[0];

  if (supabase) {
    const { data: shop } = await supabase
      .from('shopify_shipping_shops')
      .select('*')
      .eq('shop_domain', shopDomain)
      .maybeSingle();

    if (!shop) return { shop: null, config: null };

    let { data: cfg } = await supabase
      .from('shopify_shipping_configs')
      .select('*')
      .eq('shop_domain', shopDomain)
      .maybeSingle();

    if (!cfg) {
      const { data: inserted } = await supabase
        .from('shopify_shipping_configs')
        .insert({
          shop_id: shop.id,
          shop_domain: shopDomain,
          profile_id: defaultProf.id,
          custom_overrides: {}
        })
        .select('*')
        .single();
      cfg = inserted;
    }

    const { data: logs } = await supabase
      .from('shopify_shipping_sync_logs')
      .select('id, profile_code, trigger_type, status, zones_synced, rates_synced, duration_ms, error_message, created_at')
      .eq('shop_domain', shopDomain)
      .order('created_at', { ascending: false })
      .limit(10);

    return { shop, config: cfg, logs: logs || [] };
  }

  // Dev preview in-memory fallback
  if (!devStateByShop.has(shopDomain)) {
    devStateByShop.set(shopDomain, {
      shop: {
        id: 'dev-shop',
        shop_domain: shopDomain,
        shop_name: 'Tienda Demo (Modo Preview Local)',
        shop_plan_name: 'basic',
        currency_code: 'CLP',
        is_active: true
      },
      config: {
        shop_domain: shopDomain,
        profile_id: defaultProf.id,
        profile_code: defaultProf.code,
        custom_overrides: {},
        sync_status: 'never_synced',
        last_synced_at: null,
        last_synced_hash: null,
        has_pending_update: true,
        pending_diff_summary: {
          changedCouriers: ['bluexpress', 'starken'],
          changedComunasCount: 38,
          note: 'Demo: Los proveedores actualizaron tarifas. Revisa o descarga la planilla y presiona Actualizar tarifas.'
        },
        notify_email_on_rate_change: true
      },
      logs: []
    });
  }
  return devStateByShop.get(shopDomain);
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function sanitizeShopDomain(raw) {
  if (!raw) return '';
  const cleaned = String(raw).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(cleaned) ? cleaned : '';
}

function authenticateRequest(req, url) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ') && SHOPIFY_CLIENT_ID && SHOPIFY_CLIENT_SECRET) {
    const token = authHeader.slice(7).trim();
    const verified = verifySessionTokenJwt(token, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET);
    if (verified) return { shopDomain: verified.shopDomain, mode: 'session_token' };
  }

  if (ALLOW_DEV_PREVIEW) {
    const shopParam = sanitizeShopDomain(url.searchParams.get('shop')) || 'demo-basic.myshopify.com';
    return { shopDomain: shopParam, mode: 'dev_preview' };
  }

  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', APP_URL);
  const pathname = url.pathname;

  try {
    // -----------------------------------------------------------------------
    // 1. Health check
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'stocka-shopify-shipping-app',
        mode: ALLOW_DEV_PREVIEW ? 'dev_preview' : 'production'
      });
    }

    // -----------------------------------------------------------------------
    // 2. OAuth 2.0 Install Initiation (/auth?shop=mitienda.myshopify.com)
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && pathname === '/auth') {
      const shop = sanitizeShopDomain(url.searchParams.get('shop'));
      if (!shop) return sendJson(res, 400, { error: 'Parámetro shop inválido (.myshopify.com requerido)' });
      if (!SHOPIFY_CLIENT_ID) return sendJson(res, 500, { error: 'SHOPIFY_CLIENT_ID no configurado' });

      const nonce = crypto.randomBytes(16).toString('hex');
      const redirectUri = `${APP_URL}/auth/callback`;
      const installUrl =
        `https://${shop}/admin/oauth/authorize` +
        `?client_id=${encodeURIComponent(SHOPIFY_CLIENT_ID)}` +
        `&scope=${encodeURIComponent(SHOPIFY_SCOPES)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&state=${encodeURIComponent(nonce)}`;

      res.writeHead(302, {
        Location: installUrl,
        'Set-Cookie': `stocka_oauth_state=${nonce}; Path=/; HttpOnly; SameSite=Lax; Secure`
      });
      return res.end();
    }

    // -----------------------------------------------------------------------
    // 3. OAuth 2.0 Callback (/auth/callback)
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && (pathname === '/auth/callback' || pathname === '/auth/shopify/callback')) {
      const shop = sanitizeShopDomain(url.searchParams.get('shop'));
      const code = url.searchParams.get('code');
      if (!shop || !code) return sendJson(res, 400, { error: 'Faltan parámetros OAuth (shop/code)' });
      if (!verifyShopifyOAuthHmac(url.searchParams, SHOPIFY_CLIENT_SECRET)) {
        return sendJson(res, 401, { error: 'Firma HMAC OAuth inválida' });
      }

      const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: SHOPIFY_CLIENT_ID,
          client_secret: SHOPIFY_CLIENT_SECRET,
          code
        })
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        return sendJson(res, 502, { error: `Error intercambiando token OAuth: ${errText}` });
      }

      const tokenData = await tokenRes.json();
      const accessToken = tokenData.access_token;
      const grantedScopes = String(tokenData.scope || '').split(',').map((s) => s.trim()).filter(Boolean);

      const gqlClient = createShopifyGraphQLClient(shop, accessToken);
      const shopMeta = await fetchShopMetadata(gqlClient);

      if (supabase) {
        const { data: upsertedShop, error: shopErr } = await supabase
          .from('shopify_shipping_shops')
          .upsert(
            {
              shop_domain: shop,
              access_token: accessToken,
              granted_scopes: grantedScopes,
              shop_name: shopMeta?.name || shop,
              shop_email: shopMeta?.email || null,
              shop_plan_name: shopMeta?.plan?.displayName || null,
              currency_code: shopMeta?.currencyCode || 'CLP',
              is_active: true,
              uninstalled_at: null,
              updated_at: new Date().toISOString()
            },
            { onConflict: 'shop_domain' }
          )
          .select('*')
          .single();

        if (shopErr) throw shopErr;

        // Ensure default profile config row exists
        const profiles = await listAvailableProfiles();
        await getOrCreateShopConfig(upsertedShop.shop_domain, profiles);
      }

      const host = url.searchParams.get('host');
      const shopSlug = shop.replace(/\.myshopify\.com$/, '');
      const redirectTo = host
        ? `https://admin.shopify.com/store/${shopSlug}/apps/${SHOPIFY_CLIENT_ID}`
        : `/?shop=${encodeURIComponent(shop)}`;

      res.writeHead(302, { Location: redirectTo });
      return res.end();
    }

    // -----------------------------------------------------------------------
    // 4. Mandatory GDPR Compliance Webhooks & App Uninstalled
    // -----------------------------------------------------------------------
    if (req.method === 'POST' && (pathname === '/webhooks/compliance' || pathname === '/webhooks/app-uninstalled')) {
      const rawBody = await readRawBody(req);
      const hmacHeader = req.headers['x-shopify-hmac-sha256'];
      const topic = String(req.headers['x-shopify-topic'] || '').toLowerCase();
      const shopHeader = sanitizeShopDomain(req.headers['x-shopify-shop-domain']);

      if (SHOPIFY_CLIENT_SECRET && !verifyShopifyWebhookHmac(rawBody, hmacHeader, SHOPIFY_CLIENT_SECRET)) {
        return sendJson(res, 401, { error: 'Invalid webhook HMAC' });
      }

      if (supabase && shopHeader) {
        if (topic === 'app/uninstalled') {
          await supabase
            .from('shopify_shipping_shops')
            .update({ is_active: false, uninstalled_at: new Date().toISOString() })
            .eq('shop_domain', shopHeader);
        } else if (topic === 'shop/redact') {
          await supabase
            .from('shopify_shipping_shops')
            .delete()
            .eq('shop_domain', shopHeader);
        }
        // Note: This app does NOT persist any customer PII (names, emails, addresses or orders),
        // so customers/data_request and customers/redact have zero stored customer records to export/erase.
      }

      return sendJson(res, 200, { received: true, topic });
    }

    // -----------------------------------------------------------------------
    // 5. Embedded App Frontend HTML (with clickjacking CSP headers)
    // -----------------------------------------------------------------------
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const shop = sanitizeShopDomain(url.searchParams.get('shop'));
      const frameAncestors = shop
        ? `frame-ancestors https://${shop} https://admin.shopify.com;`
        : `frame-ancestors https://*.myshopify.com https://admin.shopify.com;`;

      const htmlPath = path.join(__dirname, 'public', 'index.html');
      let html = fs.readFileSync(htmlPath, 'utf8');
      html = html.replace('__SHOPIFY_CLIENT_ID__', SHOPIFY_CLIENT_ID || '');

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': frameAncestors,
        'Cache-Control': 'no-store'
      });
      return res.end(html);
    }

    // -----------------------------------------------------------------------
    // 6. Authenticated Merchant API Endpoints
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/')) {
      const auth = authenticateRequest(req, url);
      if (!auth) {
        return sendJson(res, 401, { error: 'Unauthorized: Sesión de Shopify App Bridge inválida' });
      }

      const profiles = await listAvailableProfiles();
      const { shop, config, logs } = await getOrCreateShopConfig(auth.shopDomain, profiles);
      if (!shop || !config) {
        return sendJson(res, 404, { error: 'Tienda no instalada. Completa OAuth en /auth?shop=...' });
      }

      const activeBaseProfile =
        profiles.find((p) => p.id === config.profile_id || p.code === config.profile_code) ||
        profiles.find((p) => p.code === 'stocka_rm_plus_couriers') ||
        profiles[0];

      const effectiveProfile = resolveEffectiveProfile(activeBaseProfile, config.custom_overrides || {});
      const { version: masterVersion, rates: masterRates } = await getCurrentMasterRatesAndVersion();
      const compiledBundle = compileProfileBundle(masterRates, effectiveProfile);

      // GET /api/state
      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, {
          mode: auth.mode,
          shop: {
            shop_domain: shop.shop_domain,
            shop_name: shop.shop_name,
            shop_plan_name: shop.shop_plan_name,
            currency_code: shop.currency_code
          },
          profiles: profiles.map((p) => ({
            id: p.id,
            code: p.code,
            name: p.name,
            description: p.description,
            config: p.config
          })),
          config: {
            profile_id: activeBaseProfile.id,
            profile_code: activeBaseProfile.code,
            custom_overrides: config.custom_overrides || {},
            effective_config: effectiveProfile.config,
            sync_status: config.sync_status,
            last_synced_at: config.last_synced_at,
            last_synced_hash: config.last_synced_hash,
            has_pending_update: Boolean(config.has_pending_update || (config.last_synced_hash && config.last_synced_hash !== compiledBundle.contentHash)),
            pending_diff_summary: config.pending_diff_summary || {},
            notify_email_on_rate_change: config.notify_email_on_rate_change !== false
          },
          masterVersion,
          compiledStats: compiledBundle.stats,
          contentHash: compiledBundle.contentHash,
          logs
        });
      }

      // POST /api/config (saves profile & pricing overrides without pushing to Shopify until merchant clicks Sync)
      if (req.method === 'POST' && pathname === '/api/config') {
        const body = JSON.parse((await readRawBody(req)).toString('utf8') || '{}');
        const nextProfile =
          profiles.find((p) => p.code === body.profile_code || p.id === body.profile_id) || activeBaseProfile;
        const nextOverrides = body.custom_overrides || {};
        const nextNotify = body.notify_email_on_rate_change !== false;

        const nextEffective = resolveEffectiveProfile(nextProfile, nextOverrides);
        const nextBundle = compileProfileBundle(masterRates, nextEffective);
        const diff = diffCompiledBundles(compiledBundle, nextBundle);
        const needsSync = !config.last_synced_hash || config.last_synced_hash !== nextBundle.contentHash;

        if (supabase) {
          await supabase
            .from('shopify_shipping_configs')
            .update({
              profile_id: nextProfile.id,
              custom_overrides: nextOverrides,
              notify_email_on_rate_change: nextNotify,
              has_pending_update: needsSync,
              updated_at: new Date().toISOString()
            })
            .eq('shop_domain', auth.shopDomain);
        } else {
          config.profile_id = nextProfile.id;
          config.profile_code = nextProfile.code;
          config.custom_overrides = nextOverrides;
          config.notify_email_on_rate_change = nextNotify;
          config.has_pending_update = needsSync;
        }

        return sendJson(res, 200, {
          saved: true,
          needsSync,
          diff,
          compiledStats: nextBundle.stats,
          contentHash: nextBundle.contentHash
        });
      }

      // POST /api/sync (Manual merchant-approved push to Shopify Checkout!)
      if (req.method === 'POST' && pathname === '/api/sync') {
        if (auth.mode === 'dev_preview' && (!shop.access_token || !SHOPIFY_CLIENT_ID)) {
          // Simulate sync cleanly in local preview mode
          const nowIso = new Date().toISOString();
          config.sync_status = 'synced';
          config.last_synced_at = nowIso;
          config.last_synced_hash = compiledBundle.contentHash;
          config.has_pending_update = false;
          config.pending_diff_summary = {};
          logs.unshift({
            id: `dev-${Date.now()}`,
            profile_code: effectiveProfile.code,
            trigger_type: 'manual_merchant',
            status: 'success',
            zones_synced: compiledBundle.stats.totalZones,
            rates_synced: compiledBundle.stats.totalNativeRates,
            duration_ms: 420,
            created_at: nowIso
          });
          return sendJson(res, 200, {
            synced: true,
            simulated: true,
            zonesSynced: compiledBundle.stats.totalZones,
            ratesSynced: compiledBundle.stats.totalNativeRates,
            metafieldBytes: compiledBundle.stats.metafieldBytes
          });
        }

        if (supabase) {
          await supabase
            .from('shopify_shipping_configs')
            .update({ sync_status: 'syncing', sync_error: null, updated_at: new Date().toISOString() })
            .eq('shop_domain', auth.shopDomain);
        }

        try {
          const result = await syncCompiledBundleToShopify({
            shopDomain: shop.shop_domain,
            accessToken: shop.access_token,
            compiledBundle,
            existingCustomizationId: config.shopify_customization_id,
            existingValidationId: config.shopify_validation_id
          });

          const nowIso = new Date().toISOString();
          if (supabase) {
            await supabase
              .from('shopify_shipping_configs')
              .update({
                shopify_delivery_profile_id: result.deliveryProfileId,
                shopify_location_group_id: result.locationGroupId,
                shopify_customization_id: result.customizationId,
                shopify_validation_id: result.validationId,
                last_synced_version_id: masterVersion.id || null,
                last_synced_hash: compiledBundle.contentHash,
                last_synced_at: nowIso,
                sync_status: 'synced',
                sync_error: null,
                has_pending_update: false,
                pending_version_id: null,
                pending_diff_summary: {},
                updated_at: nowIso
              })
              .eq('shop_domain', auth.shopDomain);

            await supabase.from('shopify_shipping_sync_logs').insert({
              shop_id: shop.id,
              shop_domain: shop.shop_domain,
              version_id: masterVersion.id || null,
              profile_code: effectiveProfile.code,
              trigger_type: 'manual_merchant',
              status: 'success',
              zones_synced: result.zonesSynced,
              rates_synced: result.ratesSynced,
              metafield_bytes: result.metafieldBytes,
              duration_ms: result.durationMs
            });
          }

          return sendJson(res, 200, { synced: true, ...result });
        } catch (syncErr) {
          if (supabase) {
            await supabase
              .from('shopify_shipping_configs')
              .update({
                sync_status: 'error',
                sync_error: syncErr.message,
                updated_at: new Date().toISOString()
              })
              .eq('shop_domain', auth.shopDomain);

            await supabase.from('shopify_shipping_sync_logs').insert({
              shop_id: shop.id,
              shop_domain: shop.shop_domain,
              version_id: masterVersion.id || null,
              profile_code: effectiveProfile.code,
              trigger_type: 'manual_merchant',
              status: 'error',
              error_message: syncErr.message
            });
          }
          return sendJson(res, 500, { error: syncErr.message });
        }
      }

      // GET /api/export/excel
      if (req.method === 'GET' && pathname === '/api/export/excel') {
        const buf = generateProfileExcelBuffer(compiledBundle, {
          versionLabel: masterVersion.label,
          shopDomain: shop.shop_domain
        });
        const filename = `tarifas_stocka_${effectiveProfile.code}_${new Date().toISOString().slice(0, 10)}.xlsx`;
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        });
        return res.end(buf);
      }

      // GET /api/export/csv
      if (req.method === 'GET' && pathname === '/api/export/csv') {
        const csv = generateProfileCsvString(compiledBundle);
        const filename = `tarifas_stocka_${effectiveProfile.code}_${new Date().toISOString().slice(0, 10)}.csv`;
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store'
        });
        return res.end(csv);
      }

      // POST /api/simulate — executes the REAL Shopify Function code in-memory to preview exact checkout output!
      if (req.method === 'POST' && pathname === '/api/simulate') {
        const body = JSON.parse((await readRawBody(req)).toString('utf8') || '{}');
        const provinceCode = String(body.provinceCode || 'CL-RM').toUpperCase();
        const city = String(body.city || 'Providencia');
        const weightKg = Math.max(0, Number(body.weightKg ?? 1));
        const subtotalClp = Math.max(0, Number(body.subtotalClp ?? 25000));

        const zone = compiledBundle.shopifyZones.find((z) => z.provinceCode === provinceCode);
        const matchedNativeMethods = zone
          ? zone.methods.filter((m) => {
              if (m.bracketKey === 'FREE') return true;
              const minOk = m.minWeightKg === null || weightKg >= m.minWeightKg;
              const maxOk = m.maxWeightKg === null || weightKg <= m.maxWeightKg;
              return minOk && maxOk;
            })
          : [];

        const deliveryOptions = matchedNativeMethods.map((m, idx) => ({
          handle: `handle_${idx}`,
          title: m.title,
          cost: { amount: String(m.priceClp) }
        }));

        const fnInput = {
          cart: {
            cost: { subtotalAmount: { amount: String(subtotalClp) } },
            comunaAttr: { value: body.cartAttrComuna || '' },
            regionAttr: { value: '' },
            deliveryGroups: [
              {
                deliveryAddress: { countryCode: 'CL', provinceCode, city },
                deliveryOptions
              }
            ]
          },
          deliveryCustomization: {
            cfg: { value: compiledBundle.metafields.cfg.value },
            t: { value: compiledBundle.metafields.t.value },
            m1: { value: compiledBundle.metafields.m1.value },
            m2: { value: compiledBundle.metafields.m2.value }
          }
        };

        const { operations } = cartDeliveryOptionsTransformRun(fnInput);

        // Apply operations exactly as Shopify Checkout does
        const hidden = new Set();
        const renamed = new Map();
        const moves = [];
        for (const op of operations) {
          if (op.deliveryOptionHide) hidden.add(op.deliveryOptionHide.deliveryOptionHandle);
          if (op.deliveryOptionRename) renamed.set(op.deliveryOptionRename.deliveryOptionHandle, op.deliveryOptionRename.title);
          if (op.deliveryOptionMove) moves.push(op.deliveryOptionMove);
        }

        let visible = deliveryOptions
          .filter((o) => !hidden.has(o.handle))
          .map((o) => ({
            handle: o.handle,
            title: renamed.get(o.handle) || o.title,
            priceClp: Number(o.cost.amount)
          }));

        for (const mv of moves) {
          const curIdx = visible.findIndex((o) => o.handle === mv.deliveryOptionHandle);
          if (curIdx !== -1) {
            const [item] = visible.splice(curIdx, 1);
            visible.splice(Math.min(mv.index, visible.length), 0, item);
          }
        }

        // Also run Checkout Validation Function
        const valOut = cartValidationsGenerateRun({
          buyerJourney: { step: 'CHECKOUT_COMPLETION' },
          cart: {
            comunaAttr: { value: body.cartAttrComuna || '' },
            regionAttr: { value: '' },
            deliveryGroups: [
              {
                selectedDeliveryOption: visible[0] ? { deliveryMethodType: 'SHIPPING', title: visible[0].title } : null,
                deliveryAddress: { countryCode: 'CL', provinceCode, city }
              }
            ]
          },
          validation: {
            cfg: { value: compiledBundle.metafields.cfg.value },
            m1: { value: compiledBundle.metafields.m1.value },
            m2: { value: compiledBundle.metafields.m2.value }
          }
        });

        const validationErrors = valOut.operations?.[0]?.validationAdd?.errors || [];

        return sendJson(res, 200, {
          input: { provinceCode, city, weightKg, subtotalClp },
          nativeOptionsConsidered: deliveryOptions.length,
          visibleOptions: visible,
          validationErrors
        });
      }
    }

    return sendJson(res, 404, { error: 'Ruta no encontrada' });
  } catch (err) {
    console.error('[Shopify Shipping App Error]', err);
    return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, () => {
  console.log(`[Stocka Shopify Shipping App] Listening on http://localhost:${PORT} (mode=${ALLOW_DEV_PREVIEW ? 'dev_preview' : 'production'})`);
});
