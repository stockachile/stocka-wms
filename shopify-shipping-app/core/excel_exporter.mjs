// Excel (.xlsx) and CSV exporter for any compiled Stocka shipping profile.
// Generates a clean, up-to-date cost spreadsheet matching exact checkout prices.

import * as XLSX from 'xlsx';
import { COURIERS, WEIGHT_BRACKETS } from './profiles.mjs';

/**
 * Builds the flat rows for the detailed tariff table (1 row per covered comuna x active courier).
 */
export function buildDetailedExportRows(compiledBundle) {
  const { resolvedMatrix, effectiveProfile } = compiledBundle;
  const labels = effectiveProfile.config.display?.labels || {};
  const rows = [];

  const sortedItems = Object.values(resolvedMatrix).sort((a, b) => {
    const regCmp = a.region.localeCompare(b.region, 'es');
    return regCmp !== 0 ? regCmp : a.comuna.localeCompare(b.comuna, 'es');
  });

  for (const item of sortedItems) {
    if (!item.hasAnyCoverage) {
      rows.push({
        Region: item.region,
        Codigo_Region: item.provinceCode,
        Comuna: item.comuna,
        Cobertura: 'Sin cobertura',
        Courier: '-',
        Nombre_Checkout: '-',
        Dias_Habiles: '',
        '0-1 kg (CLP)': '',
        '1-3 kg (CLP)': '',
        '3-6 kg (CLP)': '',
        '6-9 kg (CLP)': '',
        '9-12 kg (CLP)': '',
        '12-15 kg (CLP)': '',
        '15-18 kg (CLP)': ''
      });
      continue;
    }

    for (const c of COURIERS) {
      if (!item.availableCouriers.includes(c.id)) continue;
      const days = item.transit_days[c.id];
      const baseLabel = labels[c.id] || c.defaultLabel;
      const checkoutTitle =
        effectiveProfile.config.display?.show_transit_days && days
          ? `${baseLabel} (${days} ${days === 1 ? 'día hábil' : 'días hábiles'})`
          : baseLabel;

      const row = {
        Region: item.region,
        Codigo_Region: item.provinceCode,
        Comuna: item.comuna,
        Cobertura: item.hasStockaCoverage ? 'RM Stocka' : 'Nacional / Courier',
        Courier: c.id.toUpperCase(),
        Nombre_Checkout: checkoutTitle,
        Dias_Habiles: days ?? ''
      };

      for (const b of WEIGHT_BRACKETS) {
        row[`${b.key} kg (CLP)`] = item.rates[b.key][c.id] ?? '';
      }

      rows.push(row);
    }
  }

  return rows;
}

/**
 * Builds the side-by-side comparison rows (1 row per comuna showing 0-1 kg & 1-3 kg across couriers).
 */
export function buildComparisonExportRows(compiledBundle) {
  const { resolvedMatrix } = compiledBundle;
  const sortedItems = Object.values(resolvedMatrix).sort((a, b) => {
    const regCmp = a.region.localeCompare(b.region, 'es');
    return regCmp !== 0 ? regCmp : a.comuna.localeCompare(b.comuna, 'es');
  });

  return sortedItems.map((item) => ({
    Region: item.region,
    Comuna: item.comuna,
    Estado: item.hasAnyCoverage ? 'Con cobertura' : 'Bloqueada por perfil',
    Envio_Gratis_Elegible: item.freeEligible ? 'Sí' : 'No',
    'Stocka 0-1kg': item.rates['0-1'].stocka ?? '',
    'Bluexpress 0-1kg': item.rates['0-1'].bluexpress ?? '',
    'Starken 0-1kg': item.rates['0-1'].starken ?? '',
    'Chilexpress 0-1kg': item.rates['0-1'].chilexpress ?? '',
    'Stocka 1-3kg': item.rates['1-3'].stocka ?? '',
    'Bluexpress 1-3kg': item.rates['1-3'].bluexpress ?? '',
    'Starken 1-3kg': item.rates['1-3'].starken ?? '',
    'Chilexpress 1-3kg': item.rates['1-3'].chilexpress ?? ''
  }));
}

/**
 * Generates an Excel (.xlsx) Buffer with 3 sheets: Resumen Perfil, Tarifas por Comuna, Matriz Comparativa.
 */
export function generateProfileExcelBuffer(compiledBundle, meta = {}) {
  const wb = XLSX.utils.book_new();
  const { effectiveProfile, stats } = compiledBundle;
  const pricing = effectiveProfile.config.pricing;

  const summaryRows = [
    { Campo: 'Perfil de Tarifas', Valor: effectiveProfile.name },
    { Campo: 'Código de Perfil', Valor: effectiveProfile.code },
    { Campo: 'Versión Tarifario Maestro', Valor: meta.versionLabel || 'Actual' },
    { Campo: 'Fecha de Generación', Valor: meta.generatedAt || new Date().toISOString() },
    { Campo: 'Tienda Shopify', Valor: meta.shopDomain || 'Vista previa' },
    { Campo: 'Impuesto (IVA)', Valor: pricing.tax_mode === 'iva_included' ? `IVA incluido (+${Math.round(pricing.iva_rate * 100)}%)` : 'Valores Netos (sin IVA)' },
    { Campo: 'Margen / Subsidio', Valor: pricing.margin_type === 'none' ? 'Sin ajuste' : `${pricing.margin_type}: ${pricing.margin_value}` },
    { Campo: 'Redondeo', Valor: pricing.rounding_step > 1 ? `Múltiplo de $${pricing.rounding_step} (${pricing.rounding_mode})` : 'Exacto al peso CLP' },
    { Campo: 'Envío Gratis Condicional', Valor: pricing.free_shipping?.enabled ? `Sí, desde $${pricing.free_shipping.min_subtotal_clp} (${pricing.free_shipping.scope})` : 'Desactivado' },
    { Campo: 'Comunas con Cobertura', Valor: `${stats.coveredComunas} de ${stats.totalComunas}` },
    { Campo: 'Regiones Activas en Shopify', Valor: stats.totalZones },
    { Campo: 'Tarifas Nativas Generadas', Valor: stats.totalNativeRates },
    { Campo: 'Couriers Activos', Valor: compiledBundle.activeCouriers.join(', ').toUpperCase() }
  ];

  const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
  wsSummary['!cols'] = [{ wch: 30 }, { wch: 52 }];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Resumen Perfil');

  const detailedRows = buildDetailedExportRows(compiledBundle);
  const wsDetailed = XLSX.utils.json_to_sheet(detailedRows);
  wsDetailed['!cols'] = [
    { wch: 28 }, { wch: 13 }, { wch: 24 }, { wch: 18 }, { wch: 14 },
    { wch: 34 }, { wch: 12 }, { wch: 13 }, { wch: 13 }, { wch: 13 },
    { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 13 }
  ];
  XLSX.utils.book_append_sheet(wb, wsDetailed, 'Tarifas por Comuna');

  const compRows = buildComparisonExportRows(compiledBundle);
  const wsComp = XLSX.utils.json_to_sheet(compRows);
  wsComp['!cols'] = [
    { wch: 28 }, { wch: 24 }, { wch: 20 }, { wch: 18 },
    { wch: 15 }, { wch: 16 }, { wch: 15 }, { wch: 16 },
    { wch: 15 }, { wch: 16 }, { wch: 15 }, { wch: 16 }
  ];
  XLSX.utils.book_append_sheet(wb, wsComp, 'Matriz Comparativa');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Generates a UTF-8 CSV string (with BOM so Excel in Spanish opens accents properly).
 */
export function generateProfileCsvString(compiledBundle) {
  const rows = buildDetailedExportRows(compiledBundle);
  if (rows.length === 0) return '\uFEFF';
  const headers = Object.keys(rows[0]);
  const escape = (val) => {
    const s = val === null || val === undefined ? '' : String(val);
    if (/[",\n\r;]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [
    headers.join(';'),
    ...rows.map((r) => headers.map((h) => escape(r[h])).join(';'))
  ];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
