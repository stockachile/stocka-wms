// Generates extensions/stocka-comuna-selector/assets/stocka-comunas-cl.js
// directly from WMS STOCKA's canonical 346 comunas list.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHILE_REGIONS, resolveChileRegion } from '../core/chile_regions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ratesPath = path.resolve(__dirname, '..', '..', 'js', 'shipping_rates.js');
const outPath = path.resolve(__dirname, '..', 'extensions', 'stocka-comuna-selector', 'assets', 'stocka-comunas-cl.js');

const code = fs.readFileSync(ratesPath, 'utf8').replace('window.shippingRates =', 'return ');
const masterRates = new Function(code)();

const grouped = Object.fromEntries(CHILE_REGIONS.map((r) => [r.provinceCode, []]));
for (const entry of Object.values(masterRates)) {
  const reg = resolveChileRegion(entry.region);
  if (!reg) continue;
  grouped[reg.provinceCode].push(entry.comuna);
}

const payload = CHILE_REGIONS.map((r) => ({
  provinceCode: r.provinceCode,
  code2: r.code2,
  name: r.name,
  comunas: [...new Set(grouped[r.provinceCode])].sort((a, b) => a.localeCompare(b, 'es'))
}));

const total = payload.reduce((acc, r) => acc + r.comunas.length, 0);
const outJs = `// Auto-generated from WMS STOCKA master rates (${total} comunas across ${payload.length} regions)\nwindow.STOCKA_CHILE_COMUNAS = ${JSON.stringify(payload)};\n`;

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, outJs, 'utf8');
console.log(`Generated ${outPath} with ${total} comunas across ${payload.length} regions (${Buffer.byteLength(outJs)} bytes).`);
