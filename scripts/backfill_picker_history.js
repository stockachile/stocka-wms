/**
 * WMS STOCKA — Backfill de trazabilidad Picker -> WMS para pedidos ya procesados
 *
 * Uso:
 *   node scripts/backfill_picker_history.js --since 2026-11-16          (dry-run)
 *   node scripts/backfill_picker_history.js --order REL721171 --apply   (un pedido)
 *   node scripts/backfill_picker_history.js --since 2026-11-16 --apply  (masivo)
 */

const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const { enrichOrdersPickerHistory } = require('../services/picker_history_enrichment');

const envPath = path.resolve(__dirname, '..', '.env');
const env = {};
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
    const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
    if (m) {
      env[m[1]] = (m[2] || '').trim().replace(/^['"]|['"]$/g, '');
    }
  });
}

const WMS_URL = process.env.SUPABASE_URL || env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const WMS_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
const PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';

if (!WMS_KEY) {
  console.error('❌ SUPABASE_SERVICE_ROLE_KEY no configurado.');
  process.exit(1);
}

const args = process.argv.slice(2);
const hasFlag = (flag) => args.includes(flag);
const getArgVal = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  return (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) ? args[idx + 1] : fallback;
};

const apply = hasFlag('--apply');
const specificOrder = getArgVal('--order', null);
const sinceArg = getArgVal('--since', '2026-11-16');
const limitArg = parseInt(getArgVal('--limit', '0'), 10) || 0;
const concurrencyArg = parseInt(getArgVal('--concurrency', '15'), 10) || 15;

const sinceIso = /^\d{4}-\d{2}-\d{2}$/.test(sinceArg) ? `${sinceArg}T00:00:00.000Z` : sinceArg;

const wmsClient = createClient(WMS_URL, WMS_KEY);
const pickerClient = createClient(PICKER_URL, PICKER_KEY);

(async () => {
  const start = Date.now();
  console.log(`🚀 Iniciando backfill Picker -> WMS (${apply ? 'APPLY' : 'DRY-RUN'}) | order=${specificOrder || 'ALL'} | since=${sinceIso} | limit=${limitArg || 'NONE'}`);
  const result = await enrichOrdersPickerHistory({
    wmsClient,
    pickerClient,
    sinceIso,
    specificOrderNumber: specificOrder,
    limit: limitArg,
    dryRun: !apply,
    concurrency: concurrencyArg,
    logPrefix: '[BACKFILL PICKER]'
  });
  const sec = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`🏁 Resultado final (${sec}s):`, JSON.stringify(result));
})().catch(err => {
  console.error('❌ Error fatal en backfill_picker_history:', err);
  process.exit(1);
});
