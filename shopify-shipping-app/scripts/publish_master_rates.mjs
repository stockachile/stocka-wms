// WMS STOCKA — Master Tariff Publisher & Merchant Update Notifier
// Usage:
//   node shopify-shipping-app/scripts/publish_master_rates.mjs --label "Tarifario Dic 2026" --dry-run
//   node shopify-shipping-app/scripts/publish_master_rates.mjs --label "Ajuste Bluexpress Dic 2026"
//
// Reads js/shipping_rates.js (compiled from downloads/tarifas_actuales.xlsx via `npm run compile-rates`),
// computes courier-level diff vs current Supabase version, publishes a new immutable version in
// `shipping_rate_versions`, updates `shipping_rates ('current')`, marks ONLY affected Shopify stores
// with `has_pending_update = true`, and optionally notifies them by email (Brevo) so each merchant
// can download the updated spreadsheet and click "Actualizar tarifas en Shopify".

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { resolveEffectiveProfile } from '../core/profiles.mjs';
import { compileProfileBundle } from '../core/rate_compiler.mjs';
import { diffCompiledBundles, diffMasterRates, hashMasterRates, isProfileAffectedByMasterDiff } from '../core/rate_diff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

function getArg(flag, fallback = null) {
  const idx = args.indexOf(flag);
  if (idx === -1) return fallback;
  return args[idx + 1] || fallback;
}

const isDryRun = args.includes('--dry-run');
const label = getArg('--label', `Actualización Tarifario ${new Date().toISOString().slice(0, 10)}`);
const ratesJsPath = path.resolve(__dirname, '..', '..', getArg('--rates-file', 'js/shipping_rates.js'));

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';

function loadMasterRatesFromJs(filePath) {
  const code = fs.readFileSync(filePath, 'utf8').replace('window.shippingRates =', 'return ');
  return new Function(code)();
}

async function sendRateChangeEmail({ toEmail, shopName, shopDomain, versionLabel, diff }) {
  if (!BREVO_API_KEY || !toEmail) return false;
  const shopSlug = shopDomain.replace(/\.myshopify\.com$/, '');
  const adminAppUrl = SHOPIFY_CLIENT_ID
    ? `https://admin.shopify.com/store/${shopSlug}/apps/${SHOPIFY_CLIENT_ID}`
    : `https://${shopDomain}/admin/apps`;

  const couriersList = (diff.affectedCouriers || []).map((c) => c.toUpperCase()).join(', ') || 'Proveedores';
  const sampleRows = (diff.samples || [])
    .slice(0, 5)
    .map(
      (s) =>
        `<tr><td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;">${s.comuna} (${s.region})</td>` +
        `<td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;">${s.courier.toUpperCase()}</td>` +
        `<td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;">$${Number(s.beforeClp || 0).toLocaleString('es-CL')} → <strong>$${Number(s.afterClp || 0).toLocaleString('es-CL')}</strong></td></tr>`
    )
    .join('');

  const htmlContent = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#f8fafc;">
      <div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
        <h2 style="margin:0 0 8px;color:#1e1b4b;">Actualización de tarifas disponible para ${shopName}</h2>
        <p style="color:#475569;font-size:14px;line-height:1.6;">
          Se publicó una nueva versión del tarifario maestro (<strong>${versionLabel}</strong>) con cambios en
          <strong>${couriersList}</strong> que impactan a <strong>${diff.changedComunasCount} comunas</strong> de tu perfil activo.
        </p>
        ${
          sampleRows
            ? `<table style="width:100%;border-collapse:collapse;font-size:13px;margin:14px 0;">
                 <thead><tr style="background:#f1f5f9;"><th style="text-align:left;padding:6px 8px;">Comuna</th><th style="text-align:left;padding:6px 8px;">Courier</th><th style="text-align:left;padding:6px 8px;">Tramo 0-1 kg</th></tr></thead>
                 <tbody>${sampleRows}</tbody>
               </table>`
            : ''
        }
        <p style="color:#475569;font-size:13.5px;">
          Tus tarifas en Shopify <strong>no se han modificado todavía</strong>. Ingresa a la app para revisar o descargar la planilla actualizada y presionar <strong>"Actualizar tarifas en Shopify"</strong> cuando desees aplicarlas.
        </p>
        <div style="margin-top:20px;text-align:center;">
          <a href="${adminAppUrl}" style="display:inline-block;background:#5e17eb;color:#fff;text-decoration:none;font-weight:600;padding:11px 22px;border-radius:8px;">
            Revisar y Actualizar Tarifas
          </a>
        </div>
      </div>
    </div>
  `;

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'api-key': BREVO_API_KEY
    },
    body: JSON.stringify({
      sender: { name: 'Stocka Tarifas Shopify', email: 'info@stocka.cl' },
      to: [{ email: toEmail }],
      subject: `[Stocka Tarifas] Actualización disponible (${couriersList}) para ${shopName}`,
      htmlContent
    })
  });
  return res.ok;
}

async function main() {
  if (!fs.existsSync(ratesJsPath)) {
    throw new Error(`No existe el archivo de tarifas: ${ratesJsPath}`);
  }

  const nextRates = loadMasterRatesFromJs(ratesJsPath);
  const nextHash = hashMasterRates(nextRates);
  const totalComunas = Object.keys(nextRates).length;
  console.log(`[Publish] Leídas ${totalComunas} comunas desde ${ratesJsPath} (hash=${nextHash.slice(0, 12)}...)`);

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.log('[Publish] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY no definidos — ejecutando validación local.');
    console.log(`[Publish] Label: "${label}" | DryRun: ${isDryRun}`);
    return;
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // 1. Fetch previous current version
  const { data: prevVersion } = await supabase
    .from('shipping_rate_versions')
    .select('id, version_number, label, rates_snapshot, content_hash')
    .eq('is_current', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (prevVersion && prevVersion.content_hash === nextHash) {
    console.log(`[Publish] Sin cambios respecto a la versión actual (#${prevVersion.version_number}: ${prevVersion.label}).`);
    return;
  }

  const masterDiff = diffMasterRates(prevVersion?.rates_snapshot || {}, nextRates);
  console.log('[Publish] Couriers con cambios:', masterDiff.changedCouriers);
  for (const cId of masterDiff.changedCouriers) {
    const s = masterDiff.summaryByCourier[cId];
    console.log(`  - ${cId}: ${s.changedComunas} comunas modificadas, promedio ${s.avgDeltaPercent}%`);
  }

  if (isDryRun) {
    console.log('[Publish] --dry-run activo: no se escribieron datos en Supabase ni se enviaron correos.');
    return;
  }

  // 2. Mark previous current version as non-current and insert new immutable snapshot
  if (prevVersion?.id) {
    await supabase.from('shipping_rate_versions').update({ is_current: false }).eq('id', prevVersion.id);
  }

  const { data: insertedVersion, error: verErr } = await supabase
    .from('shipping_rate_versions')
    .insert({
      label,
      source: 'excel_upload',
      rates_snapshot: nextRates,
      content_hash: nextHash,
      changed_couriers: masterDiff.changedCouriers,
      diff_summary: masterDiff.summaryByCourier,
      is_current: true
    })
    .select('*')
    .single();

  if (verErr) throw verErr;

  // Keep legacy `public.shipping_rates ('current')` table in sync for WMS Stocka!
  await supabase.from('shipping_rates').upsert({
    id: 'current',
    rates: nextRates,
    updated_at: new Date().toISOString()
  });

  // 3. Notify ONLY active Shopify stores affected by this update (manual merchant approval!)
  const { data: profiles } = await supabase.from('shipping_rate_profiles').select('*');
  const profileById = Object.fromEntries((profiles || []).map((p) => [p.id, p]));

  const { data: shopConfigs } = await supabase
    .from('shopify_shipping_configs')
    .select('*, shop:shopify_shipping_shops!inner(shop_domain, shop_name, shop_email, is_active)')
    .eq('shop.is_active', true);

  let flaggedCount = 0;
  let emailedCount = 0;

  for (const cfg of shopConfigs || []) {
    const baseProfile = profileById[cfg.profile_id];
    if (!baseProfile) continue;

    const effProfile = resolveEffectiveProfile(baseProfile, cfg.custom_overrides || {});
    if (!isProfileAffectedByMasterDiff(effProfile, masterDiff)) {
      continue;
    }

    const prevBundle = prevVersion?.rates_snapshot
      ? compileProfileBundle(prevVersion.rates_snapshot, effProfile)
      : null;
    const nextBundle = compileProfileBundle(nextRates, effProfile);
    const storeDiff = diffCompiledBundles(prevBundle, nextBundle);

    if (!storeDiff.hasChanges && cfg.last_synced_hash === nextBundle.contentHash) {
      continue;
    }

    const nowIso = new Date().toISOString();
    await supabase
      .from('shopify_shipping_configs')
      .update({
        has_pending_update: true,
        pending_version_id: insertedVersion.id,
        pending_diff_summary: {
          versionLabel: label,
          ...storeDiff
        },
        pending_notified_at: nowIso,
        updated_at: nowIso
      })
      .eq('id', cfg.id);

    flaggedCount++;

    if (cfg.notify_email_on_rate_change && cfg.shop?.shop_email) {
      const sent = await sendRateChangeEmail({
        toEmail: cfg.shop.shop_email,
        shopName: cfg.shop.shop_name || cfg.shop_domain,
        shopDomain: cfg.shop_domain,
        versionLabel: label,
        diff: storeDiff
      });
      if (sent) emailedCount++;
    }
  }

  console.log(
    `[Publish] Versión #${insertedVersion.version_number} publicada. Tiendas marcadas con actualización pendiente: ${flaggedCount} (correos enviados: ${emailedCount}).`
  );
}

main().catch((err) => {
  console.error('[Publish Error]', err);
  process.exit(1);
});
