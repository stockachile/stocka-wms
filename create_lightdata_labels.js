const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const { createClient } = require('@supabase/supabase-js');
const { createLightDataPickerSync } = require('./services/lightdata_picker_sync');
const { evaluateOrderAddressNode } = require('./services/address_validator_node');

// Cargar archivo .env localmente de forma manual
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envConfig = fs.readFileSync(envPath, 'utf-8');
  envConfig.split(/\r?\n/).forEach(line => {
    if (!line || line.startsWith('#')) return;
    const [key, ...valueParts] = line.split('=');
    if (key && valueParts.length > 0) {
      const value = valueParts.join('=').trim().replace(/^['"]|['"]$/g, '');
      process.env[key.trim()] = value;
    }
  });
}

const LIGHTDATA_USERNAME = process.env.LIGHTDATA_USERNAME;
const LIGHTDATA_PASSWORD = process.env.LIGHTDATA_PASSWORD;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const STATE_FILE = path.join(__dirname, 'lightdata_state.json');
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const TARGET_URL = 'https://alphagroup.lightdata.com.ar/';

if (!LIGHTDATA_USERNAME || !LIGHTDATA_PASSWORD || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ ERROR: Faltan variables de entorno requeridas en el archivo .env');
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const PICKER_SUPABASE_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';
const pickerSupabase = createClient(PICKER_SUPABASE_URL, PICKER_SUPABASE_ANON_KEY);
const { sendSingleOrderToPicker } = createLightDataPickerSync({ supabase, pickerSupabase });

// Límite máximo de filas por subida Excel NoFlex en LightData.
// LightData procesa todo el sub-lote en un solo POST síncrono a altaEnvio.php cuyo proxy corta
// la conexión HTTP a los ~120s (dejando el PHP corriendo en background sin devolver didsProcesados).
// Con 15 pedidos por archivo (~30–75s), cada POST responde muy por debajo del corte de 120s.
const MAX_BULK_UPLOAD_CHUNK_SIZE = 15;
const LIGHTDATA_ENVIO_UPSERT_BATCH_SIZE = 10;

function sanitizeLightDataText(value, fallback = '') {
  if (value == null) return fallback;
  const cleaned = String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || fallback;
}

function getWarehouseIdFromSucursal(sucursalName) {
  const name = (sucursalName || '').toLowerCase().trim();
  if (name.includes('ñuñoa')) {
    return '973da888-8a63-4790-a08f-919e1af41a93'; // Matriz Ñuñoa
  }
  if (name.includes('la reina')) {
    return '414605cb-f926-43d2-8bd2-d9509f7b458a'; // CDD La Reina
  }
  if (name.includes('recoleta')) {
    return '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a'; // CDD Recoleta
  }
  return 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09'; // Bodega Central / Default
}

function generateTrackingCode(sigla, externalOrderNumber, orderId) {
  const cleanOrderNum = String(externalOrderNumber || orderId).replace(/[^a-zA-Z0-9]/g, '');
  const upperSigla = (sigla || '').trim().toUpperCase();
  const upperOrderNum = cleanOrderNum.toUpperCase();

  if (upperSigla && upperOrderNum.startsWith(upperSigla)) {
    return cleanOrderNum;
  }
  return `${sigla}${cleanOrderNum}`;
}

const SUPPORTED_COMUNAS = [
  'cerrillos', 'cerro navia', 'conchali', 'el bosque', 'estacion central',
  'huechuraba', 'independencia', 'la cisterna', 'la florida', 'la granja',
  'la pintana', 'la reina', 'las condes', 'lo barnechea', 'lo espejo',
  'lo prado', 'macul', 'maipu', 'nunoa', 'pedro aguirre cerda',
  'penalolen', 'providencia', 'pudahuel', 'puente alto', 'quilicura',
  'quinta normal', 'recoleta', 'renca', 'san bernardo', 'san joaquin',
  'san miguel', 'san ramon', 'santiago', 'vitacura', 'padre hurtado',
  'colina'
];

function isComunaSupported(comunaName) {
  if (!comunaName) return false;
  const normalized = comunaName.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z\s]/g, '')
    .trim();
  return SUPPORTED_COMUNAS.includes(normalized);
}

const LIGHTDATA_EXACT_COMUNAS = {
  'cerrillos': 'Cerrillos',
  'cerro navia': 'Cerro Navia',
  'conchali': 'Conchalí',
  'el bosque': 'El Bosque',
  'estacion central': 'Estación Central',
  'huechuraba': 'Huechuraba',
  'independencia': 'Independencia',
  'la cisterna': 'La Cisterna',
  'la florida': 'La Florida',
  'la granja': 'La Granja',
  'la pintana': 'La Pintana',
  'la reina': 'La Reina',
  'las condes': 'Las Condes',
  'lo barnechea': 'Lo Barnechea',
  'lo espejo': 'Lo Espejo',
  'lo prado': 'Lo Prado',
  'macul': 'Macul',
  'maipu': 'Maipú',
  'nunoa': 'Ñuñoa',
  'pedro aguirre cerda': 'Pedro Aguirre Cerda',
  'penalolen': 'Peñalolén',
  'providencia': 'Providencia',
  'pudahuel': 'Pudahuel',
  'puente alto': 'Puente Alto',
  'quilicura': 'Quilicura',
  'quinta normal': 'Quinta Normal',
  'recoleta': 'Recoleta',
  'renca': 'Renca',
  'san bernardo': 'San Bernardo',
  'san joaquin': 'San Joaquín',
  'san miguel': 'San Miguel',
  'san ramon': 'San Ramón',
  'santiago': 'Santiago',
  'vitacura': 'Vitacura',
  'padre hurtado': 'Padre Hurtado',
  'colina': 'Colina',
  'buin': 'Buin',
  'calera de tango': 'Calera de Tango',
  'lampa': 'Lampa',
  'malloco': 'Malloco',
  'paine': 'Paine',
  'pirque': 'Pirque',
  'san jose de maipo': 'San José de Maipo',
  'talagante': 'Talagante'
};

function resolveExactLightDataComuna(comunaName) {
  if (!comunaName) return '';
  const normalized = comunaName.toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/g, 'n')
    .replace(/[^a-z\s]/g, '')
    .trim();
  return LIGHTDATA_EXACT_COMUNAS[normalized] || comunaName;
}

/**
 * Configura la interceptación y bloqueo de recursos pesados (imágenes, fuentes, analíticas)
 * para acelerar significativamente la velocidad de carga de la página.
 */
async function setupPageResourceBlocking(page) {
  await page.route('**/*', (route) => {
    const req = route.request();
    const type = req.resourceType();
    const url = req.url().toLowerCase();
    
    if (
      type === 'image' || 
      type === 'font' || 
      type === 'media' ||
      url.includes('google-analytics') || 
      url.includes('analytics') || 
      url.includes('facebook') || 
      url.includes('hotjar') ||
      url.includes('doubleclick')
    ) {
      route.abort();
    } else {
      route.continue();
    }
  });
}

function getFechaProcesamiento() {
  const d = new Date();
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${day}-${month}`;
}

const commerceSiglaCache = new Map();
const commerceUserIdCache = new Map();
let allComerciosConfigCache = null;

async function runWithConcurrency(items, concurrencyLimit, asyncFn) {
  const results = new Array(items.length);
  let currentIndex = 0;
  const workers = Array.from({ length: Math.min(concurrencyLimit, items.length) }, async () => {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      results[idx] = await asyncFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function chunkArray(items, chunkSize) {
  const chunks = [];
  const size = Math.max(1, parseInt(chunkSize, 10) || 40);
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function extractDidsFromRawPayload(rawVal) {
  if (rawVal == null) return [];
  const str = Array.isArray(rawVal) ? rawVal.join(',') : String(rawVal);
  return str
    .split(/[\s,;]+/)
    .map(d => d.trim())
    .filter(d => /^\d{4,}$/.test(d));
}

async function resolveUserIdForIncident(comercio, fallbackMerchantId) {
  const key = String(comercio || '').trim();
  if (key && commerceUserIdCache.has(key)) {
    return commerceUserIdCache.get(key) || fallbackMerchantId || null;
  }
  if (key) {
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id')
        .eq('comercio', key)
        .maybeSingle();
      if (profile?.id) {
        commerceUserIdCache.set(key, profile.id);
        return profile.id;
      }
      commerceUserIdCache.set(key, null);
    } catch (_) {}
  }
  return fallbackMerchantId || null;
}

async function fetchLightDataTrackingInfo(did, maxAttempts = 2) {
  const trackingUrl = `https://alphagroup.lightdata.com.ar/tracking.php?token=${did}d54df4s8a88`;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(trackingUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const html = await res.text();
        const destMatch = html.match(/id="destinatario"[^>]*><i[^>]*>[^<]*<\/i>([^<]+)<\/p>/i);
        const locMatch = html.match(/id="localidad"[^>]*><i[^>]*>[^<]*<\/i>([^<]+)<\/p>/i);
        const guiaMatch = html.match(/id="nroGuia"[^>]*>([^<]+)<\/p>/i);
        const parsed = {
          did: String(did),
          destinatario: destMatch ? destMatch[1].trim() : null,
          localidad: locMatch ? locMatch[1].trim() : null,
          nroGuia: guiaMatch ? guiaMatch[1].trim() : null,
          trackingUrl
        };
        if (parsed.destinatario || attempt === maxAttempts) {
          return parsed;
        }
      }
    } catch (_) {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }
  return {
    did: String(did),
    destinatario: null,
    localidad: null,
    nroGuia: null,
    trackingUrl
  };
}

async function downloadLightDataLabelBase64(did, maxAttempts = 3) {
  const didNum = parseInt(did, 10);
  if (Number.isNaN(didNum)) return null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const printResponse = await fetch('https://printserver.lightdata.app/print/etiqueta', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          didEmpresa: 61,
          didEnvios: [didNum],
          tipoEtiqueta: 1, // Formato 10x15
          calidad: 0,
          quien: 108
        }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (printResponse.ok) {
        const printBuffer = await printResponse.arrayBuffer();
        if (printBuffer.byteLength > 0) {
          return Buffer.from(printBuffer).toString('base64');
        }
      } else {
        console.warn(`⚠️ Error del Print Server al descargar etiqueta para DID ${did} (intento ${attempt}/${maxAttempts}): ${printResponse.status}`);
      }
    } catch (printErr) {
      clearTimeout(timer);
      console.warn(`⚠️ Excepción al descargar etiqueta del Print Server para DID ${did} (intento ${attempt}/${maxAttempts}): ${printErr.message}`);
    }
    if (attempt < maxAttempts) {
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
  return null;
}

async function dismissInitialLightDataAlerts(page) {
  await page.evaluate(() => {
    try {
      if (typeof Swal !== 'undefined' && typeof Swal.close === 'function') Swal.close();
    } catch (e) {}
    try {
      const btn = document.querySelector('.swal-button, .swal2-confirm, .swal2-close');
      if (btn) btn.click();
    } catch (e) {}
    try {
      document.querySelectorAll('.swal-overlay, .swal2-container, .sweet-alert, .swal-modal').forEach(el => el.remove());
    } catch (e) {}
  });
  await page.waitForTimeout(800);
}

async function waitForLightDataPageState(page, timeoutMs = 35000) {
  const handle = await page.waitForFunction(() => {
    const userInput = document.querySelector('#username');
    const loginVisible = Boolean(
      userInput &&
      (userInput.offsetParent !== null || window.getComputedStyle(userInput).display !== 'none')
    );
    if (loginVisible) return 'login';

    const hasTableRow = document.querySelectorAll('table tbody tr').length > 0;
    const hasAppModule =
      (typeof window.appEnviosNoFlex !== 'undefined' || typeof window.appEnviosFlexIndividual !== 'undefined') &&
      Boolean(document.querySelector('#enviosNoFlex_listado, table')) &&
      document.readyState === 'complete';
    if (hasTableRow || hasAppModule) return 'app';
    return false;
  }, { timeout: timeoutMs });
  return await handle.jsonValue();
}

async function ensureLightDataAppReady(page, context, maxAttempts = 2) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      console.log(`Navegando a: ${TARGET_URL} (intento ${attempt}/${maxAttempts})`);
      await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });

      console.log('⏳ Esperando carga de la app o formulario de login...');
      let state = await waitForLightDataPageState(page, 35000);

      if (state === 'login') {
        console.log('🔐 Iniciando sesión en LightData...');
        await page.fill('#username', LIGHTDATA_USERNAME);
        await page.fill('#password', LIGHTDATA_PASSWORD);
        await page.click('#btnlogin');
        await page.waitForSelector('#username', { state: 'hidden', timeout: 35000 });
        await context.storageState({ path: STATE_FILE });
        console.log('💾 Sesión guardada.');
        state = await waitForLightDataPageState(page, 35000);
      }

      if (state !== 'app') {
        throw new Error(`Estado inesperado tras cargar LightData: ${state}`);
      }

      // Dar un margen breve para que DataTables pinte filas si aún está terminando, sin fallar si no hay filas hoy
      await page.waitForSelector('table tbody tr', { timeout: 8000 }).catch(() => {});

      // Verificar que no haya habido redirección tardía al login tras expirar cookie cacheada
      const lateLoginVisible = await page.locator('#username').isVisible().catch(() => false);
      if (lateLoginVisible) {
        throw new Error('Sesión cacheada expirada detectada tras carga inicial; requiere re-login.');
      }

      console.log('🧹 Limpiando alertas iniciales de la app...');
      await dismissInitialLightDataAlerts(page);
      return;
    } catch (err) {
      lastErr = err;
      console.warn(`⚠️ Fallo cargando LightData (intento ${attempt}/${maxAttempts}): ${err.message}`);
      if (attempt < maxAttempts) {
        console.log('🔄 Limpiando cookies de sesión potencialmente vencidas y reintentando...');
        await context.clearCookies().catch(() => {});
        await page.waitForTimeout(2000);
      }
    }
  }
  throw lastErr;
}

async function openNoFlexBulkUploader(page) {
  console.log('📂 Abriendo importador masivo (NoFlex)...');
  await page.evaluate(() => {
    try {
      window.didaimprimir = '';
      if (typeof didaimprimir !== 'undefined') didaimprimir = '';
    } catch (e) {}
    $(".modulesWin").css("display", "none");
    $("#enviosNoFlex_listado").css("display", "block");
    appEnviosNoFlex.open();
  });

  // Esperar explícitamente a que setCliente() (controlador2.php) pinte las columnas en #theadsubirpaquetes
  await page.waitForFunction(() => {
    const headerCells = document.querySelectorAll('#theadsubirpaquetes td, #theadsubirpaquetes th').length;
    const fileInput = document.querySelector('#fileInputSubirEnviosNoflex');
    return headerCells >= 5 && Boolean(fileInput);
  }, { timeout: 20000 });
  await page.waitForTimeout(500);
}

async function upsertLightDataEnviosInBatches(rows, labelTag = '') {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: true, count: 0 };
  const batches = chunkArray(rows, LIGHTDATA_ENVIO_UPSERT_BATCH_SIZE);
  let totalOk = 0;
  for (let idx = 0; idx < batches.length; idx++) {
    const batch = batches[idx];
    const { error } = await supabase.from('lightdata_envios').upsert(batch, { onConflict: 'id' });
    if (error) {
      console.warn(`⚠️ Error al actualizar lightdata_envios (${labelTag} tanda ${idx + 1}/${batches.length}):`, error.message);
    } else {
      totalOk += batch.length;
    }
  }
  return { ok: totalOk === rows.length, count: totalOk };
}

// Obtener argumentos de consola
const args = {};
process.argv.slice(2).forEach(arg => {
  if (arg.startsWith('--')) {
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      args[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      args[arg.slice(2)] = true;
    }
  }
});

const mode = args.mode || 'individual'; // 'individual' o 'bulk'
const orderId = typeof args.orderId === 'string' ? args.orderId.trim() : null;
const limit = parseInt(args.limit || '10', 10);
const cliLabelOnly = String(args.labelOnly || '').toLowerCase() === 'true' || args.labelOnly === true;

async function main() {
  try {
    if (mode === 'individual') {
      if (!orderId) {
        console.error('❌ ERROR: Se requiere el parámetro --orderId=<UUID> en modo individual.');
        process.exit(1);
      }
      await handleIndividualMode(orderId);
    } else if (mode === 'bulk') {
      await handleBulkMode(limit);
    } else {
      console.error(`❌ ERROR: Modo desconocido: ${mode}`);
    }

    // Limpieza de etiquetas Base64 antiguas (> 7 días) al final para no retrasar la emisión
    await runCleanup();
  } catch (err) {
    console.error('❌ Error en el proceso principal:', err);
    process.exit(1);
  }
}

/**
 * Limpia las etiquetas Base64 en Supabase que tengan más de 7 días de antigüedad
 */
async function runCleanup() {
  console.log('🧹 Ejecutando limpieza de etiquetas temporales antiguas (> 7 días)...');
  const cutoffDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  
  const { data, error, count } = await supabase
    .from('orders')
    .update({ label_base64: null })
    .lt('created_at', cutoffDate)
    .not('label_base64', 'is', null);

  if (error) {
    console.error('⚠️ Error al limpiar etiquetas antiguas:', error.message);
  } else {
    console.log('✅ Limpieza de etiquetas antiguas completada con éxito.');
  }
}

/**
 * Modo Individual: Procesa un solo pedido mediante el alta individual en LightData
 */
async function handleIndividualMode(idPedido) {
  console.log(`🔍 Buscando pedido con ID: ${idPedido} en Supabase...`);
  
  const { data: order, error: orderError } = await supabase
    .from('orders')
    .select('*, order_items (quantity, product_id, warehouse_id, tag, is_gift, campaign_id, is_picking_request, products(id, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2))')
    .eq('id', idPedido)
    .maybeSingle();

  if (orderError || !order) {
    console.error('❌ ERROR: No se encontró el pedido o hubo un error:', orderError?.message);
    return;
  }

  console.log(`📦 Procesando pedido ${order.external_order_number} para el comercio ${order.comercio}...`);

  // Obtener la sigla correspondiente del comercio
  const sigla = await getCommerceSigla(order.comercio);
  const trackingCode = generateTrackingCode(sigla, order.external_order_number, order.id);
  
  console.log(`🏷️ Código de tracking generado: ${trackingCode}`);

  // Validar dirección de despacho antes de emitir etiqueta en LightData (Capa 1 / estado verificado)
  const addrCheckSingle = evaluateOrderAddressNode(order);
  if (addrCheckSingle.status === 'invalid') {
    const issueSummary = (addrCheckSingle.issues || []).map(i => i.message).join(' | ') || 'Dirección incompleta o inválida';
    console.error(`❌ ERROR: Dirección inválida para pedido ${order.external_order_number || order.id}: ${issueSummary}`);
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id')
        .eq('comercio', order.comercio)
        .maybeSingle();
      const userId = profile?.id || order.merchant_id;

      await supabase
        .from('incidencias')
        .insert({
          user_id: userId,
          comercio: order.comercio,
          title: `Dirección inválida - Pedido ${order.external_order_number || order.id}`,
          description: `Se bloqueó la emisión automática de etiqueta LightData para el pedido ${order.external_order_number || order.id}.\nDirección: "${order.shipping_address || '(vacía)'}" | Complemento: "${order.shipping_complement || '-'}" | Comuna: "${order.shipping_city || '(vacía)'}".\nMotivo: ${issueSummary}.\nPor favor corrige la dirección en el WMS antes de reintentar.`,
          type: 'pedido',
          severity: 'critico',
          status: 'pendiente',
          solution: ''
        });
      console.log('✅ Incidencia registrada por dirección inválida.');
    } catch (innerErr) {
      console.error('Error al registrar incidencia de dirección:', innerErr);
    }
    return;
  }

  // Validar si la comuna es soportada (solo si la agenda es RM)
  if (!isComunaSupported(order.shipping_city)) {
    console.error(`❌ ERROR: La comuna "${order.shipping_city}" no es soportada por LightData (NoFlex RM).`);
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id')
        .eq('comercio', order.comercio)
        .maybeSingle();
      const userId = profile?.id || order.merchant_id;
      
      await supabase
        .from('incidencias')
        .insert({
          user_id: userId,
          comercio: order.comercio,
          title: `Comuna no soportada - Pedido ${order.external_order_number || order.id}`,
          description: `El pedido ${order.external_order_number || order.id} tiene la comuna "${order.shipping_city}", la cual no es soportada por LightData (NoFlex RM). Por favor, asigne otro transportista.`,
          type: 'pedido',
          severity: 'critico',
          status: 'pendiente',
          solution: ''
        });
      console.log('✅ Incidencia registrada por comuna no soportada.');
    } catch (innerErr) {
      console.error('Error al registrar incidencia de comuna:', innerErr);
    }
    return;
  }

  const isCI = !!process.env.GITHUB_ACTIONS;
  const browser = await chromium.launch({
    headless: isCI || process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = fs.existsSync(STATE_FILE)
    ? await browser.newContext({ storageState: STATE_FILE })
    : await browser.newContext();

  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await setupPageResourceBlocking(page);

  try {
    await ensureLightDataAppReady(page, context);

    console.log('📂 Abriendo formulario de Alta Individual...');
    await page.evaluate(() => appEnviosFlexIndividual.open());
    await page.waitForSelector('#envio_altaIndividual_destinatario_nombre', { state: 'visible', timeout: 10000 });

    // Rellenar formulario
    console.log('✏️ Rellenando campos del formulario...');
    
    // Formatear fecha de venta a DD/MM/YYYY
    const dateObj = order.created_at ? new Date(order.created_at) : new Date();
    const day = String(dateObj.getDate()).padStart(2, '0');
    const month = String(dateObj.getMonth() + 1).padStart(2, '0');
    const year = dateObj.getFullYear();
    const dateVentaFormatted = `${day}/${month}/${year}`;
    
    await page.fill('#envio_altaIndividual_idml', sanitizeLightDataText(order.external_order_number, ''));
    await page.fill('#envio_altaIndividual_tracking', trackingCode);
    await page.fill('#envio_altaIndividual_fechaventa', dateVentaFormatted); // Campo obligatorio corregido
    let cleanPhone = String(order.customer_phone || '').replace(/[^\d+]/g, '');
    if (cleanPhone.length < 6) {
      cleanPhone = '999999999';
    }
    
    await page.fill('#envio_altaIndividual_destinatario_nombre', sanitizeLightDataText(order.customer_name, 'Sin Nombre'));
    await page.fill('#envio_altaIndividual_destinatario_telefono', cleanPhone);
    await page.fill('#envio_altaIndividual_destinatario_email', sanitizeLightDataText(order.customer_email, 'correo@temp.com'));
    await page.fill('#envio_altaIndividual_referencia', 'CARRIER EXTERNO');
    await page.fill('#envio_altaIndividual_observacion', sanitizeLightDataText(order.shipping_complement, ''));

    // Procesar dirección
    let address = sanitizeLightDataText(order.shipping_address, '');
    let street = address;
    let number = 'S/N'; // Fallback a S/N
    const numMatch = address.match(/^(.*?)\s+(\d+)\s*(.*)$/);
    if (numMatch) {
      street = numMatch[1].trim();
      number = numMatch[2].trim();
      if (numMatch[3]) {
        street += ' ' + numMatch[3].trim();
      }
    }
    await page.fill('#envio_altaIndividual_direccion_calle', street);
    await page.fill('#envio_altaIndividual_direccion_numero', number);

    // Seleccionar Comuna
    const comunaName = order.shipping_city || '';
    console.log(`🏙️ Seleccionando comuna: ${comunaName}`);
    try {
      await page.selectOption('#envio_altaIndividual_direccion_localidad', { label: comunaName });
    } catch (e) {
      console.warn(`⚠️ Advertencia: No se pudo seleccionar la comuna "${comunaName}" exactamente. Buscando coincidencia parcial...`);
      const matchedValue = await page.evaluate((comuna) => {
        const select = document.querySelector('#envio_altaIndividual_direccion_localidad');
        if (!select) return null;
        const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        const target = norm(comuna);
        for (const opt of select.options) {
          if (norm(opt.text).includes(target) || target.includes(norm(opt.text))) {
            return opt.value;
          }
        }
        return null;
      }, comunaName);

      if (matchedValue) {
        await page.selectOption('#envio_altaIndividual_direccion_localidad', matchedValue);
        console.log(`✅ Comuna resuelta a opción valor: ${matchedValue}`);
      } else {
        console.warn(`❌ No se encontró coincidencia de comuna. Se deja la predeterminada.`);
      }
    }

    // Interceptar la respuesta del API de altaEnvio para atrapar el did generado
    let createdDid = null;
    let altaEnvioFailed = false;
    let altaEnvioErrorMsg = null;
    page.on('response', async (response) => {
      if (response.url().includes('altaEnvio')) {
        try {
          const status = response.status();
          const text = await response.text();
          console.log(`🌐 Interceptada respuesta de altaEnvio. Status: ${status}`);
          console.log(`🌐 Contenido crudo de respuesta: ${text.slice(0, 500)}`);

          if (status >= 400) {
            altaEnvioFailed = true;
            altaEnvioErrorMsg = `HTTP ${status}: ${text.slice(0, 200)}`;
            console.error(`❌ API altaEnvio devolvió error HTTP ${status}`);
            return;
          }
          
          let json;
          try {
            json = JSON.parse(text);
          } catch (e) {
            console.error('⚠️ Error al parsear JSON de respuesta:', e.message);
          }

          if (json) {
            if (json.estado) {
              let innerJson = {};
              if (json.response && typeof json.response === 'string') {
                try {
                  innerJson = JSON.parse(json.response);
                } catch (e) {
                  console.error('⚠️ Error al parsear JSON interno de response:', e.message);
                }
              }
              createdDid = json.didsProcesados || json.dids || json.did || innerJson.did || innerJson.idenvio || (json.detalle && json.detalle.dids);
              console.log(`🌐 API altaEnvio respondió con éxito. did/dids capturado: ${createdDid}`);
            } else {
              altaEnvioFailed = true;
              altaEnvioErrorMsg = String(json.mensaje || json.error || JSON.stringify(json));
              console.error(`❌ API altaEnvio reportó error interno en JSON:`, json.mensaje || json.error || json);
            }
          }
        } catch (e) {
          console.error('⚠️ Error al leer respuesta de red:', e.message);
        }
      }
    });

    console.log('💾 Presionando guardar...');
    await page.click('#btnguardarrenvioI');
    
    // Esperar a que aparezca cualquier modal de alerta (SweetAlert)
    console.log('⏳ Esperando modal de SweetAlert...');
    const swalPopupSelector = '.swal2-popup, .swal-modal, .sweet-alert';
    await page.waitForSelector(swalPopupSelector, { state: 'visible', timeout: 5000 }).catch(() => {
      console.warn('⚠️ No se detectó SweetAlert visible en 5 segundos.');
    });

    // Leer el título y texto de la alerta para diagnóstico
    const swalTitle = await page.evaluate(() => {
      const el = document.querySelector('.swal2-title, .swal-title, .sweet-alert h2');
      return el ? el.innerText.trim() : null;
    });
    const swalText = await page.evaluate(() => {
      const el = document.querySelector('.swal2-html-container, .swal2-content, .swal-text, .sweet-alert p');
      return el ? el.innerText.trim() : null;
    });
    console.log(`💬 Alerta SweetAlert detectada: [Título: "${swalTitle}"] [Texto: "${swalText}"]`);

    if (args.dryRun) {
      console.log('🚫 [Dry Run] Cancelando subida para evitar crear envíos reales de prueba.');
      await page.click('button:has-text("Volver"), button.swal2-cancel, button.swal-button--cancel').catch(() => {});
      console.log('🏁 [Dry Run] Prueba individual finalizada con éxito (datos correctos y formulario rellenado).');
      return;
    }

    // Si es una alerta de advertencia o error, no continuar
    const isErrorOrWarning = swalTitle && (
      swalTitle.toLowerCase().includes('error') || 
      swalTitle.toLowerCase().includes('debe') || 
      swalTitle.toLowerCase().includes('vac') ||
      swalTitle.toLowerCase().includes('obligatorio')
    );
    if (isErrorOrWarning) {
      console.error(`❌ ERROR: El alta no pudo continuar debido a una validación fallida de LightData: "${swalTitle}" - "${swalText}"`);
      await page.click('button:has-text("Volver"), button:has-text("OK"), button.swal2-confirm').catch(() => {});
      return;
    }

    // Confirmar en el diálogo Swal si es confirmación
    console.log('🤝 Confirmando alerta SweetAlert...');
    const confirmButton = page.locator('button:has-text("Si, subir"), button.swal2-confirm, button.swal-button--confirm').first();
    if (await confirmButton.isVisible()) {
      await confirmButton.click();
    } else {
      console.warn('⚠️ No se encontró el botón de confirmación "Si, subir". Intentando hacer clic en el botón confirm predeterminado.');
      await page.click('button.swal2-confirm, button.swal-button--confirm').catch(() => {});
    }

    // Esperar respuesta de la creación (AJAX) de forma dinámica (hasta 60s para tolerar lentitud de LightData)
    console.log('⏳ Esperando respuesta de la creación (AJAX, máx 60s)...');
    let retries = 0;
    while (!createdDid && !altaEnvioFailed && retries < 120) {
      await page.waitForTimeout(500);
      retries++;
    }

    if (!createdDid) {
      const reason = altaEnvioErrorMsg ? ` (${altaEnvioErrorMsg})` : '';
      console.error(`❌ ERROR: No se pudo capturar el ID de envío (did) desde la respuesta de red de altaEnvio${reason}.`);
      // Imprimir el estado actual del DOM de SweetAlert por si cambió
      const postSwalTitle = await page.evaluate(() => {
        const el = document.querySelector('.swal2-title, .swal-title');
        return el ? el.innerText.trim() : null;
      }).catch(() => null);
      console.log(`💬 Estado final de alerta SweetAlert: [${postSwalTitle}]`);
      throw new Error(`No se pudo capturar el ID de envío (did) desde altaEnvio${reason}`);
    }

    // Descargar etiqueta usando el did capturado (fetch directo en el navegador)
    console.log(`📥 Descargando etiqueta desde el Print Server para el did: ${createdDid}...`);
    
    if (!fs.existsSync(DOWNLOADS_DIR)){
      fs.mkdirSync(DOWNLOADS_DIR);
    }
    const pdfPath = path.join(DOWNLOADS_DIR, `label_${createdDid}.pdf`);

    let pdfBase64 = null;
    try {
      pdfBase64 = await page.evaluate(async (did) => {
        const planPremiumOMayor = [11, 24, 19, 47, 36, 34, 35, 44, 40, 51, 52];
        const plan = "16";
        const tipo = planPremiumOMayor.includes(plan * 1) ? 1 : 2;

        const data = {
          "didEmpresa": 61,
          "didEnvios": [did],
          "tipoEtiqueta": 1, // Cambiado a formato 10x15
          "calidad": 0,
          "quien": 108
        };

        const response = await fetch("https://printserver.lightdata.app/print/etiqueta", {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(data)
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const buffer = await response.arrayBuffer();
        
        // Convertir ArrayBuffer a Base64 en el navegador
        let binary = '';
        const bytes = new Uint8Array(buffer);
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
      }, createdDid);

      // Guardar localmente
      fs.writeFileSync(pdfPath, Buffer.from(pdfBase64, 'base64'));
      console.log(`💾 Etiqueta guardada localmente en: ${pdfPath} (Tamaño: ${pdfBase64.length} caracteres Base64)`);
    } catch (downloadErr) {
      console.error('❌ ERROR al descargar la etiqueta mediante fetch en página:', downloadErr.message);
      return;
    }

    // Actualizar el pedido en Supabase
    console.log('📡 Actualizando pedido en Supabase...');
    const cleanDid = String(createdDid).trim();
    const trackingUrlVal = `https://alphagroup.lightdata.com.ar/tracking.php?token=${cleanDid}d54df4s8a88`;
    const fechaProcesamientoVal = getFechaProcesamiento();
    const isLabelOnlySingle = cliLabelOnly || order.raw_lightdata_data?.label_only === true;
    const isHeldOrderSingle = Boolean(
      order.wms_on_hold === true ||
      order.raw_shopify_data?.wms_on_hold?.active === true ||
      order.raw_woocommerce_data?.wms_on_hold?.active === true ||
      order.raw_jumpseller_data?.wms_on_hold?.active === true
    );
    const updatedOrderData = isLabelOnlySingle
      ? {
          tracking_number: cleanDid,
          tracking_url: trackingUrlVal,
          label_base64: pdfBase64,
          raw_lightdata_data: {
            ...(order.raw_lightdata_data || {}),
            ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
            ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
            did: cleanDid,
            id: cleanDid,
            tracking: order.external_order_number || String(idPedido),
            tracking_url: trackingUrlVal,
            status: 'A retirar',
            courier: 'CARRIER EXTERNO',
            comercio: order.comercio,
            label_only: false,
            last_mode: 'label_only'
          }
        }
      : {
          tracking_number: cleanDid, // Usar el ID de LightData como tracking
          tracking_url: trackingUrlVal,
          courier: 'CARRIER EXTERNO',
          label_base64: pdfBase64,
          ...(!isHeldOrderSingle ? { estado_wms: 'En preparación' } : {}),
          fecha_procesamiento: fechaProcesamientoVal,
          agenda: 'RM',
          operador: 'ALPHA',
          raw_lightdata_data: {
            ...(order.raw_lightdata_data || {}),
            ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
            ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
            did: cleanDid,
            id: cleanDid,
            tracking: order.external_order_number || String(idPedido),
            tracking_url: trackingUrlVal,
            status: 'A retirar',
            courier: 'CARRIER EXTERNO',
            comercio: order.comercio,
            label_only: false,
            last_mode: 'full'
          }
        };

    if (!isLabelOnlySingle) {
      // Actualizar bodega de los order_items correspondientes a la sucursal de pickeo antes del cambio de estado
      const targetWarehouseId = getWarehouseIdFromSucursal(order.sucursal_pickeo);
      const { error: itemsUpdateError } = await supabase
        .from('order_items')
        .update({ warehouse_id: targetWarehouseId })
        .eq('order_id', idPedido);

      if (itemsUpdateError) {
        console.warn('⚠️ Error al actualizar bodega de los order_items:', itemsUpdateError.message);
      }
    }

    // Sincronizar en lightdata_envios y enviar al Picker ANTES de publicar tracking_number en orders,
    // para que pollForLightDataTracking del navegador encuentre el pedido ya creado en active_orders y no lo inserte por duplicado.
    try {
      const fullDestAddress = [(order.shipping_address || '').trim(), (order.shipping_city || '').trim()].filter(Boolean).join(' - ');
      await supabase.from('lightdata_envios').upsert({
        id: cleanDid,
        tracking: order.external_order_number || String(idPedido),
        comercio: order.comercio || null,
        courier: 'CARRIER EXTERNO',
        nombre_destinatario: order.customer_name || null,
        direccion_destino: fullDestAddress || null,
        tracking_url: trackingUrlVal,
        status: 'A retirar',
        updated_at: new Date().toISOString()
      }, { onConflict: 'id' });
      console.log(`✅ Registro sincronizado en lightdata_envios para DID ${cleanDid} (Pedido: ${order.external_order_number})`);
    } catch (ldErr) {
      console.warn('⚠️ No se pudo guardar en lightdata_envios:', ldErr.message);
    }

    if (!isLabelOnlySingle) {
      const mergedOrder = {
        ...order,
        ...updatedOrderData
      };
      try {
        await sendSingleOrderToPicker(mergedOrder);
      } catch (pickerErr) {
        console.error('❌ Error al enviar al sistema Picker:', pickerErr.message);
      }
    } else {
      console.log(`🏷️ [SOLO ETIQUETA] Pedido ${order.external_order_number || idPedido}: omitiendo actualización de bodegas, estado WMS y envío al Picker.`);
    }

    const { error: updateError } = await supabase
      .from('orders')
      .update(updatedOrderData)
      .eq('id', idPedido);

    if (updateError) {
      console.error('❌ Error al guardar datos en Supabase:', updateError.message);
    } else {
      console.log('🎉 Sincronización individual completada con éxito en orders.');
    }

    // Limpiar archivo temporal
    if (fs.existsSync(pdfPath)) {
      fs.unlinkSync(pdfPath);
    }

  } catch (err) {
    console.error('❌ Excepción durante handleIndividualMode:', err.message);
    throw err;
  } finally {
    await browser.close();
  }
}

/**
 * Modo Masivo: Obtiene órdenes pendientes de un comercio y realiza una carga masiva por Excel
 */
async function handleBulkMode(limiteCarga) {
  console.log(`🔄 Iniciando procesamiento masivo de envíos (límite: ${limiteCarga})...`);

  const bulkOrderSelect = '*, order_items (quantity, product_id, warehouse_id, tag, is_gift, campaign_id, is_picking_request, products(id, sku, name, price, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_to_picker, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2))';
  let pendingOrders = [];
  let fetchError = null;

  if (typeof args.orderIds === 'string' && args.orderIds.trim() !== '') {
    const idsList = Array.from(new Set(args.orderIds.split(',').map(id => id.trim()).filter(Boolean)));
    console.log(`🔍 Filtrando búsqueda por ${idsList.length} IDs específicos seleccionados en el WMS...`);
    const idBatches = chunkArray(idsList, 100);
    for (const batchIds of idBatches) {
      const { data: batchData, error: batchErr } = await supabase
        .from('orders')
        .select(bulkOrderSelect)
        .in('id', batchIds);
      if (batchErr) {
        fetchError = batchErr;
        break;
      }
      if (Array.isArray(batchData)) {
        pendingOrders.push(...batchData);
      }
    }
  } else {
    // Obtener pedidos que tengan courier 'LIGHTDATA' o 'PENDIENTE_LIGHTDATA' u operador 'ALPHA' y no tengan tracking ni etiqueta
    const { data, error } = await supabase
      .from('orders')
      .select(bulkOrderSelect)
      .or('and(operador.eq.ALPHA,tracking_number.is.null),and(operador.eq.ALPHA,tracking_number.eq.No informado),and(courier.eq.LIGHTDATA,tracking_number.is.null),and(courier.eq.PENDIENTE_LIGHTDATA,tracking_number.is.null)')
      .is('label_base64', null)
      .eq('estado_wms', 'En preparación')
      .limit(limiteCarga);
    pendingOrders = data || [];
    fetchError = error;
  }

  if (fetchError) {
    console.error('❌ Error al recuperar pedidos pendientes:', fetchError.message);
    return;
  }

  if (!pendingOrders || pendingOrders.length === 0) {
    console.log('ℹ️ No hay pedidos pendientes de etiqueta en LightData.');
    return;
  }

  console.log(`📦 Encontrados ${pendingOrders.length} pedidos listos para procesar masivamente.`);

  // Filtrar pedidos válidos por dirección y comuna soportada (solo si la agenda es RM)
  const activeOrdersList = [];
  for (const order of pendingOrders) {
    const addrCheckBulk = evaluateOrderAddressNode(order);
    if (addrCheckBulk.status === 'invalid') {
      const issueSummary = (addrCheckBulk.issues || []).map(i => i.message).join(' | ') || 'Dirección incompleta o inválida';
      console.warn(`⚠️ Omitiendo pedido ${order.external_order_number || order.id}: dirección inválida (${issueSummary}).`);
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .eq('comercio', order.comercio)
          .maybeSingle();
        const userId = profile?.id || order.merchant_id;

        await supabase
          .from('incidencias')
          .insert({
            user_id: userId,
            comercio: order.comercio,
            title: `Dirección inválida (Masivo) - Pedido ${order.external_order_number || order.id}`,
            description: `Se omitió el pedido ${order.external_order_number || order.id} de la emisión masiva en LightData por error en dirección.\nDirección: "${order.shipping_address || '(vacía)'}" | Complemento: "${order.shipping_complement || '-'}" | Comuna: "${order.shipping_city || '(vacía)'}".\nMotivo: ${issueSummary}.`,
            type: 'pedido',
            severity: 'critico',
            status: 'pendiente',
            solution: ''
          });
        console.log(`✅ Incidencia registrada por dirección inválida para pedido ${order.external_order_number || order.id}.`);
      } catch (innerErr) {
        console.error('Error al registrar incidencia de dirección en masivo:', innerErr);
      }
      continue;
    }

    if (!isComunaSupported(order.shipping_city)) {
      console.warn(`⚠️ Omitiendo pedido ${order.external_order_number || order.id}: comuna "${order.shipping_city}" no es soportada por LightData (NoFlex RM).`);
      try {
        const { data: profile } = await supabase
          .from('profiles')
          .select('id')
          .eq('comercio', order.comercio)
          .maybeSingle();
        const userId = profile?.id || order.merchant_id;
        
        await supabase
          .from('incidencias')
          .insert({
            user_id: userId,
            comercio: order.comercio,
            title: `Comuna no soportada (Masivo) - Pedido ${order.external_order_number || order.id}`,
            description: `El pedido ${order.external_order_number || order.id} tiene la comuna "${order.shipping_city}", la cual no es soportada por LightData (NoFlex RM). Por favor, asigne otro transportista.`,
            type: 'pedido',
            severity: 'critico',
            status: 'pendiente',
            solution: ''
          });
        console.log(`✅ Incidencia registrada para pedido omitido ${order.external_order_number || order.id}.`);
      } catch (innerErr) {
        console.error('Error al registrar incidencia de comuna en masivo:', innerErr);
      }
      continue;
    }
    activeOrdersList.push(order);
  }

  if (activeOrdersList.length === 0) {
    console.log('ℹ️ No quedan pedidos con comunas soportadas para procesar en LightData en este lote.');
    return;
  }

  // Cabeceras oficiales de la plantilla NoFlex de LightData
  const headers = [
    'Numero de tracking',
    'Fecha de venta',
    'Valor declarado',
    'Peso declarado',
    'Destinatario',
    'Teléfono de contacto',
    'Dirección',
    'Comuna',
    'Observaciones',
    'Email',
    'Referencia',
    '4 Total a cobrar',
    '1 Logistica Inversa'
  ];

  // Funciones auxiliares para normalización y coincidencia estricta 1 a 1
  function normStr(s) {
    return String(s || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');
  }

  function calculateMatchScore(order, ldItem) {
    if (!ldItem || !ldItem.destinatario) return 0;
    let score = 0;

    // 1. Coincidencia con nroGuia si contiene el número de orden externo
    if (ldItem.nroGuia) {
      const guiaNorm = normStr(ldItem.nroGuia);
      const extNorm = normStr(order.external_order_number);
      if (extNorm && (guiaNorm.includes(extNorm) || extNorm.includes(guiaNorm))) {
        score += 100;
      }
    }

    // 2. Coincidencia de nombre de destinatario (palabras completas >= 3 letras)
    const destNorm = normStr(ldItem.destinatario);
    const custWords = String(order.customer_name || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .split(/\s+/).filter(w => w.length >= 3);

    let wordMatches = 0;
    custWords.forEach(w => {
      if (destNorm.includes(w)) wordMatches++;
    });

    if (custWords.length > 0 && wordMatches === custWords.length) {
      score += 70;
    } else if (wordMatches >= 2 || (custWords.length === 1 && wordMatches === 1)) {
      score += 50;
    } else if (wordMatches === 1 && custWords.length > 1) {
      score += 25;
    }

    // 3. Coincidencia de comuna / localidad
    const cityNorm = normStr(order.shipping_city);
    const locNorm = normStr(ldItem.localidad);
    if (cityNorm && locNorm && (locNorm.includes(cityNorm) || cityNorm.includes(locNorm))) {
      score += 30;
    }

    // 4. Coincidencia de número de dirección
    const numMatch = String(order.shipping_address || '').match(/\d+/g);
    if (numMatch) {
      numMatch.forEach(n => {
        if (n.length >= 2 && locNorm.includes(n)) score += 20;
      });
    }

    return score;
  }

  async function buildExcelForOrders(ordersSubset, chunkLabel) {
    const excelRows = [headers];
    for (const order of ordersSubset) {
      const sigla = await getCommerceSigla(order.comercio);
      const trackingCode = generateTrackingCode(sigla, order.external_order_number, order.id);

      const street = sanitizeLightDataText(order.shipping_address, '');
      const comuna = resolveExactLightDataComuna(sanitizeLightDataText(order.shipping_city, ''));
      let phone = String(order.customer_phone || '').replace(/[^\d+]/g, '');
      if (phone.length < 6) {
        phone = '999999999';
      }
      const email = sanitizeLightDataText(order.customer_email, 'correo@temp.com');

      const orderDate = new Date(order.created_at);
      const day = String(orderDate.getDate()).padStart(2, '0');
      const month = String(orderDate.getMonth() + 1).padStart(2, '0');
      const year = orderDate.getFullYear();
      const formattedDate = `${day}/${month}/${year}`;

      excelRows.push([
        trackingCode,                                // Numero de tracking
        formattedDate,                               // Fecha de venta (DD/MM/YYYY)
        order.total_value || 0,                      // Valor declarado
        1,                                           // Peso declarado (por defecto 1 kg)
        sanitizeLightDataText(order.customer_name, 'Sin Nombre'), // Destinatario
        phone,                                       // Teléfono de contacto
        street,                                      // Dirección
        comuna,                                      // Comuna
        sanitizeLightDataText(order.shipping_complement, '-'), // Observaciones
        email,                                       // Email
        'CARRIER EXTERNO',                           // Referencia
        '',                                          // 4 Total a cobrar
        ''                                           // 1 Logistica Inversa
      ]);
    }

    if (!fs.existsSync(DOWNLOADS_DIR)) {
      fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
    }
    const excelPath = path.join(DOWNLOADS_DIR, `import_${Date.now()}_${chunkLabel}.xlsx`);
    const ws = xlsx.utils.aoa_to_sheet(excelRows);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Importacion');
    xlsx.writeFile(wb, excelPath);
    return excelPath;
  }

  // Dividir en sub-lotes seguros (<= 15 pedidos por Excel) para mantener cada POST a altaEnvio.php
  // muy por debajo del corte HTTP de ~120s de LightData y evitar statement timeouts en Supabase.
  const orderChunks = chunkArray(activeOrdersList, MAX_BULK_UPLOAD_CHUNK_SIZE);
  console.log(`📦 Procesamiento masivo estructurado en ${orderChunks.length} sub-lote(s) de máx. ${MAX_BULK_UPLOAD_CHUNK_SIZE} pedidos (${activeOrdersList.length} pedidos válidos totales).`);

  const isCI = !!process.env.GITHUB_ACTIONS;
  const browser = await chromium.launch({
    headless: isCI || process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = fs.existsSync(STATE_FILE)
    ? await browser.newContext({ storageState: STATE_FILE })
    : await browser.newContext();

  const page = await context.newPage();
  await page.setViewportSize({ width: 1280, height: 800 });
  await setupPageResourceBlocking(page);

  let grandTotalVerified = 0;
  let grandTotalUnmatched = 0;
  const failedChunks = [];

  try {
    const fechaProcesamientoVal = getFechaProcesamiento();

    for (let chunkIdx = 0; chunkIdx < orderChunks.length; chunkIdx++) {
      const chunkOrders = orderChunks[chunkIdx];
      const chunkTag = `lote ${chunkIdx + 1}/${orderChunks.length}`;
      console.log(`\n==================== 🚀 Iniciando ${chunkTag} (${chunkOrders.length} pedidos) ====================`);

      let excelPath = null;
      let onRequest = null;
      let onRequestDone = null;
      let onResponse = null;

      try {
        excelPath = await buildExcelForOrders(chunkOrders, `c${chunkIdx + 1}`);
        console.log(`📄 Excel de importación creado (${chunkTag}): ${excelPath}`);

        await ensureLightDataAppReady(page, context);
        await openNoFlexBulkUploader(page);

        // Cargar archivo Excel del sub-lote
        console.log(`📤 Subiendo archivo Excel a LightData (${chunkTag})...`);
        await page.locator('#fileInputSubirEnviosNoflex').first().setInputFiles(excelPath);

        // Esperar a que el Excel sea parseado y cargado en la tabla de pre-subida
        console.log('⏳ Esperando renderizado de la tabla de pre-subida...');
        await page.waitForFunction(() => document.querySelectorAll('#listado_enviosNoflex_presubida tr').length > 0, { timeout: 25000 });
        const loadedRows = await page.locator('#listado_enviosNoflex_presubida tr').count();
        console.log(`📋 Filas cargadas en previsualización (${chunkTag}): ${loadedRows} (esperadas: ${chunkOrders.length})`);

        // Verificar si el validador interno de LightData marcó errores
        const hasFormatError = await page.evaluate(() => {
          const errorCells = document.querySelectorAll('#listado_enviosNoflex_presubida td[style*="background-color:tomato"], #listado_enviosNoflex_presubida td[style*="tomato"]');
          return errorCells.length > 0;
        });

        if (hasFormatError) {
          throw new Error(`El archivo Excel (${chunkTag}) contiene celdas marcadas con error por LightData.`);
        }

        // Interceptar TODAS las llamadas AJAX del procesamiento masivo (soporte multi-respuesta + control de peticiones en vuelo)
        const expectedRows = loadedRows > 0 ? loadedRows : chunkOrders.length;
        const createdDidsSet = new Set();
        const trackedRequests = new Set();
        const uploadHttpErrors = [];
        let hadUploadRequest = false;
        let inFlightUploadRequests = 0;
        let allInFlightEndedAt = 0;
        let pendingResponseParses = 0;
        let lastDidAddedAt = 0;

        const isUploadEndpoint = (url) => Boolean(url && (url.includes('controlador.php') || url.includes('altaEnvio')));

        onRequest = (req) => {
          if (isUploadEndpoint(req.url())) {
            hadUploadRequest = true;
            trackedRequests.add(req);
            inFlightUploadRequests++;
            allInFlightEndedAt = 0;
          }
        };
        onRequestDone = (req) => {
          if (trackedRequests.delete(req)) {
            const failure = typeof req.failure === 'function' ? req.failure() : null;
            if (failure && failure.errorText) {
              const errMsg = `requestfailed (${req.url()}): ${failure.errorText}`;
              uploadHttpErrors.push(errMsg);
              console.warn(`⚠️ ${errMsg}`);
            }
            inFlightUploadRequests = Math.max(0, inFlightUploadRequests - 1);
            if (inFlightUploadRequests === 0) {
              allInFlightEndedAt = Date.now();
            }
          }
        };
        onResponse = async (response) => {
          const url = response.url();
          if (!isUploadEndpoint(url)) return;
          pendingResponseParses++;
          try {
            const status = response.status();
            const text = await response.text();
            if (status >= 400) {
              const errMsg = `HTTP ${status} (${url}): ${text.slice(0, 200)}`;
              uploadHttpErrors.push(errMsg);
              console.warn(`⚠️ Respuesta de error en subida masiva: ${errMsg}`);
              return;
            }
            console.log(`🌐 Interceptada respuesta de subida masiva (${url}). Raw: ${text.slice(0, 300)}`);
            let json;
            try {
              json = JSON.parse(text);
            } catch (e) {}
            if (json) {
              let innerJson = {};
              if (json.response && typeof json.response === 'string') {
                try {
                  innerJson = JSON.parse(json.response);
                } catch (e) {}
              }
              const dids = json.didsProcesados || json.dids || innerJson.dids || innerJson.didsProcesados || innerJson.did || json.did || (json.detalle && json.detalle.dids);
              if (dids) {
                const items = extractDidsFromRawPayload(dids);
                const prevSize = createdDidsSet.size;
                items.forEach(d => createdDidsSet.add(d));
                if (createdDidsSet.size > prevSize) {
                  lastDidAddedAt = Date.now();
                }
                console.log(`🌐 Controlador masivo respondió con ${items.length} did(s) (acumulados: ${createdDidsSet.size}/${expectedRows}): ${items.join(',')}`);
              } else if (json.estado === false) {
                const errMsg = `JSON estado=false (${url}): ${json.mensaje || json.error || text.slice(0, 200)}`;
                uploadHttpErrors.push(errMsg);
                console.warn(`⚠️ ${errMsg}`);
              }
            }
          } catch (e) {
            console.error('⚠️ Error al leer/parsear respuesta masiva:', e.message);
          } finally {
            pendingResponseParses = Math.max(0, pendingResponseParses - 1);
          }
        };

        page.on('request', onRequest);
        page.on('requestfinished', onRequestDone);
        page.on('requestfailed', onRequestDone);
        page.on('response', onResponse);

        console.log(`⚙️ Iniciando procesamiento (${chunkTag})...`);
        await page.locator('a[onclick*="appEnviosNoFlex.subirmodelo"]').first().click();

        // Esperar a que el SweetAlert de confirmación aparezca
        await page.waitForSelector('.swal2-container, .swal-overlay, .swal-modal, .sweet-alert', { state: 'visible', timeout: 15000 });

        // Confirmar diálogo Swal
        console.log('🤝 Confirmando alerta SweetAlert...');
        const confirmButton = page.locator('button:has-text("Si, subir"), button.swal2-confirm, button.swal-button--confirm, button.swal-button').first();
        await confirmButton.click({ timeout: 5000 });

        // Esperar TODAS las respuestas de inserción hasta reunir expectedRows DIDs
        // (margen mínimo de 135s para cubrir por completo la ventana de 120s del proxy de LightData).
        const maxWaitMs = Math.min(210000, Math.max(135000, expectedRows * 9000));
        const deadlineMs = Date.now() + maxWaitMs;
        const partialQuietMs = 10000;
        const partialHardQuietMs = 25000;
        const completeMaxDrainMs = 2500;
        let lastProgressLogAt = Date.now();
        let waitTicks = 0;

        console.log(`⏳ Esperando creación masiva completa (${chunkTag}: objetivo ${expectedRows} DIDs, máx ${Math.round(maxWaitMs / 1000)}s)...`);
        while (Date.now() < deadlineMs) {
          await page.waitForTimeout(500);
          waitTicks++;

          // Fallback/complemento: leer variable global didaimprimir en la página por si agrega DIDs adicionales
          if (waitTicks >= 10 && waitTicks % 4 === 0) {
            try {
              const windowDids = await page.evaluate(() => {
                if (typeof didaimprimir !== 'undefined' && didaimprimir) return String(didaimprimir);
                if (typeof window.didaimprimir !== 'undefined' && window.didaimprimir) return String(window.didaimprimir);
                return null;
              });
              if (windowDids) {
                const items = extractDidsFromRawPayload(windowDids);
                const prevSize = createdDidsSet.size;
                items.forEach(d => createdDidsSet.add(d));
                if (createdDidsSet.size > prevSize) {
                  lastDidAddedAt = Date.now();
                  console.log(`🌐 Capturados DIDs desde didaimprimir (acumulados: ${createdDidsSet.size}/${expectedRows})`);
                }
              }
            } catch (e) {}
          }

          const collected = createdDidsSet.size;
          const quietMs = lastDidAddedAt > 0 ? (Date.now() - lastDidAddedAt) : 0;

          if (collected >= expectedRows && pendingResponseParses === 0 && (inFlightUploadRequests === 0 || quietMs >= completeMaxDrainMs)) {
            console.log(`✅ Recibidos todos los DIDs esperados (${collected}/${expectedRows}) en ${chunkTag}.`);
            break;
          }

          if (collected > 0 && pendingResponseParses === 0) {
            if ((inFlightUploadRequests === 0 && quietMs >= partialQuietMs) || quietMs >= partialHardQuietMs) {
              console.warn(`⚠️ Finalizando espera parcial (${chunkTag}): ${collected}/${expectedRows} DIDs recibidos tras ${Math.round(quietMs / 1000)}s sin nuevas respuestas (en vuelo: ${inFlightUploadRequests}).`);
              break;
            }
          }

          // Corte temprano si el POST ya terminó sin devolver DIDs y LightData mostró error o fallo HTTP
          if (
            collected === 0 &&
            hadUploadRequest &&
            inFlightUploadRequests === 0 &&
            pendingResponseParses === 0 &&
            allInFlightEndedAt > 0 &&
            (Date.now() - allInFlightEndedAt) >= 6000
          ) {
            const errSwalTitle = await page.evaluate(() => {
              const el = document.querySelector('.swal2-title, .swal-title, .sweet-alert h2');
              return el ? el.innerText.trim() : '';
            }).catch(() => '');
            const isExplicitSwalFailure = /error|no se pudieron actualizar|no se puede/i.test(errSwalTitle);
            if (isExplicitSwalFailure || uploadHttpErrors.length > 0) {
              console.warn(`⚠️ Subida masiva finalizada sin DIDs (${chunkTag}) con error explícito [Swal: "${errSwalTitle || 'N/A'}" | HTTP errors: ${uploadHttpErrors.length}].`);
              break;
            }
          }

          if (Date.now() - lastProgressLogAt >= 10000) {
            lastProgressLogAt = Date.now();
            console.log(`⏳ Esperando DIDs (${chunkTag}): ${collected}/${expectedRows} recibidos | en vuelo: ${inFlightUploadRequests} | parseando: ${pendingResponseParses}`);
          }
        }

        if (createdDidsSet.size === 0) {
          console.error(`❌ ERROR (${chunkTag}): No se pudieron capturar los dids de la respuesta de subida.`);
          if (uploadHttpErrors.length > 0) {
            console.error(`🌐 Errores HTTP/AJAX capturados (${chunkTag}): ${uploadHttpErrors.join(' | ')}`);
          }
          const postSwal = await page.evaluate(() => {
            const title = document.querySelector('.swal2-title, .swal-title, .sweet-alert h2')?.innerText;
            const text = document.querySelector('.swal2-html-container, .swal-text, .sweet-alert p')?.innerText;
            return { title, text };
          }).catch(() => null);
          if (postSwal) {
            console.error(`💬 Estado SweetAlert al fallar: [Título: "${postSwal.title}"] [Texto: "${postSwal.text}"]`);
          }
          throw new Error(`No se pudieron capturar los dids de la respuesta de subida (${chunkTag}).`);
        }

        const listDids = Array.from(createdDidsSet);
        console.log(`📋 Total de DIDs únicos reportados por LightData (${chunkTag}): ${listDids.length} / ${chunkOrders.length}`);

        // =========================================================================
        // BLINDAJE: Conciliar DIDs con pedidos reales de forma estricta por referencia/destinatario
        // NUNCA asignar por índice de array (listDids[index]), para evitar desfases si una fila es omitida.
        // =========================================================================
        console.log(`🛡️ [BLINDAJE] Consultando información de seguimiento para ${listDids.length} DIDs (concurrencia controlada)...`);
        const ldTrackingList = await runWithConcurrency(listDids, 8, (did) => fetchLightDataTrackingInfo(did, 2));

        // Generar candidatos de coincidencia orden-DID con puntaje mínimo >= 20
        const candidates = [];
        for (let i = 0; i < chunkOrders.length; i++) {
          const order = chunkOrders[i];
          for (let j = 0; j < ldTrackingList.length; j++) {
            const ld = ldTrackingList[j];
            let score = calculateMatchScore(order, ld);
            // Si la cantidad total coincide y están en la misma posición relativa del Excel, bonificar correspondencia
            if (chunkOrders.length === ldTrackingList.length && i === j) {
              score += 25;
            }
            if (score >= 20) {
              candidates.push({ order, ld, score, orderIdx: i, ldIdx: j });
            }
          }
        }

        // Ordenar de mayor a menor puntuación para asegurar los emparejamientos más fuertes primero
        candidates.sort((a, b) => b.score - a.score);

        const matchedOrderIds = new Set();
        const matchedDids = new Set();
        const verifiedOrderMatches = [];

        for (const cand of candidates) {
          if (!matchedOrderIds.has(cand.order.id) && !matchedDids.has(cand.ld.did)) {
            matchedOrderIds.add(cand.order.id);
            matchedDids.add(cand.ld.did);
            verifiedOrderMatches.push({
              order: cand.order,
              did: cand.ld.did,
              trackingUrl: cand.ld.trackingUrl,
              score: cand.score
            });
            console.log(`🎯 [MATCH EXACTO] Pedido ${cand.order.external_order_number} (${cand.order.customer_name}) -> DID ${cand.ld.did} (${cand.ld.destinatario}) [Score: ${cand.score}]`);
          }
        }

        // Si la cantidad de pedidos y DIDs es idéntica y quedaron pedidos sin emparejar:
        if (chunkOrders.length === ldTrackingList.length && matchedOrderIds.size < chunkOrders.length) {
          const unassignedOrders = chunkOrders.filter(o => !matchedOrderIds.has(o.id));
          const unassignedDids = ldTrackingList.filter(l => !matchedDids.has(l.did));
          if (unassignedOrders.length === unassignedDids.length) {
            for (let k = 0; k < unassignedOrders.length; k++) {
              const uOrder = unassignedOrders[k];
              const uLd = unassignedDids[k];
              matchedOrderIds.add(uOrder.id);
              matchedDids.add(uLd.did);
              verifiedOrderMatches.push({
                order: uOrder,
                did: uLd.did,
                trackingUrl: uLd.trackingUrl,
                score: 50 // Match por correspondencia posicional estricta 1:1
              });
              console.log(`🎯 [MATCH POSICIONAL 1:1] Pedido ${uOrder.external_order_number} -> DID ${uLd.did}`);
            }
          }
        }

        const unmatchedOrders = chunkOrders.filter(o => !matchedOrderIds.has(o.id));
        for (const unOrder of unmatchedOrders) {
          console.warn(`🚨 [OMISIÓN LIGHTDATA] El pedido ${unOrder.external_order_number} (${unOrder.customer_name}) no tuvo coincidencia verificada en LightData (${chunkTag}). NO se le asignará un DID ajeno.`);
          try {
            const userId = await resolveUserIdForIncident(unOrder.comercio, unOrder.merchant_id);
            const { error: incErr } = await supabase
              .from('incidencias')
              .insert({
                user_id: userId,
                comercio: unOrder.comercio,
                title: `Error generación LightData - Pedido ${unOrder.external_order_number || unOrder.id}`,
                description: `El pedido ${unOrder.external_order_number || unOrder.id} (${unOrder.customer_name}) fue omitido o rechazado durante la subida masiva a LightData (${chunkTag}). No se generó etiqueta y no se envió al Picker para evitar cruces.`,
                type: 'pedido',
                severity: 'critico',
                status: 'pendiente',
                solution: ''
              });
            if (incErr) {
              console.warn(`⚠️ No se pudo registrar incidencia para ${unOrder.external_order_number || unOrder.id}:`, incErr.message);
            }
          } catch (incCatchErr) {
            console.warn(`⚠️ Excepción registrando incidencia para ${unOrder.external_order_number || unOrder.id}:`, incCatchErr.message);
          }
        }

        // 2. Descargar etiqueta térmica individual para cada pedido verificado (con reintento controlado)
        console.log(`📥 Descargando etiquetas individuales para ${verifiedOrderMatches.length} pedidos verificados (${chunkTag})...`);
        await runWithConcurrency(verifiedOrderMatches, 6, async (matchItem) => {
          const base64 = await downloadLightDataLabelBase64(matchItem.did, 3);
          if (base64) {
            matchItem.labelBase64 = base64;
            console.log(`💾 Etiqueta descargada para pedido ${matchItem.order.external_order_number} (DID ${matchItem.did}, ${base64.length} chars)`);
          }
        });

        // 3. Actualizar en Supabase y enviar al Picker únicamente los pedidos con DID verificado
        console.log(`📡 Actualizando ${verifiedOrderMatches.length} pedidos verificados en Supabase y sincronizando al Picker (${chunkTag})...`);

        // Guardar en lightdata_envios en tandas pequeñas para evitar statement timeouts en Supabase
        const bulkLdUpserts = verifiedOrderMatches.map(m => {
          const fullDest = [sanitizeLightDataText(m.order.shipping_address), sanitizeLightDataText(m.order.shipping_city)].filter(Boolean).join(' - ');
          return {
            id: String(m.did).trim(),
            tracking: m.order.external_order_number || String(m.order.id),
            comercio: m.order.comercio || null,
            courier: 'CARRIER EXTERNO',
            nombre_destinatario: sanitizeLightDataText(m.order.customer_name) || null,
            direccion_destino: fullDest || null,
            tracking_url: m.trackingUrl,
            status: 'A retirar',
            updated_at: new Date().toISOString()
          };
        });
        if (bulkLdUpserts.length > 0) {
          const upsertRes = await upsertLightDataEnviosInBatches(bulkLdUpserts, chunkTag);
          if (upsertRes.count > 0) {
            console.log(`✅ ${upsertRes.count}/${bulkLdUpserts.length} envíos vinculados en lightdata_envios (${chunkTag}).`);
          }
        }

        await runWithConcurrency(verifiedOrderMatches, 6, async (matchItem) => {
          const { order, did, trackingUrl, labelBase64 } = matchItem;

          const isLabelOnlyBulk = cliLabelOnly || order.raw_lightdata_data?.label_only === true;
          const isHeldOrderBulk = Boolean(
            order.wms_on_hold === true ||
            order.raw_shopify_data?.wms_on_hold?.active === true ||
            order.raw_woocommerce_data?.wms_on_hold?.active === true ||
            order.raw_jumpseller_data?.wms_on_hold?.active === true
          );
          const updatedOrderData = isLabelOnlyBulk
            ? {
                tracking_number: did,
                tracking_url: trackingUrl,
                label_base64: labelBase64 || null,
                raw_lightdata_data: {
                  ...(order.raw_lightdata_data || {}),
                  ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
                  ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
                  did: did,
                  id: did,
                  tracking: order.external_order_number,
                  tracking_url: trackingUrl,
                  courier: 'CARRIER EXTERNO',
                  comercio: order.comercio,
                  status: 'A retirar',
                  label_only: false,
                  last_mode: 'label_only'
                }
              }
            : {
                tracking_number: did,
                tracking_url: trackingUrl,
                courier: 'CARRIER EXTERNO',
                label_base64: labelBase64 || null,
                ...(!isHeldOrderBulk ? { estado_wms: 'En preparación' } : {}),
                fecha_procesamiento: fechaProcesamientoVal,
                agenda: 'RM',
                operador: 'ALPHA',
                raw_lightdata_data: {
                  ...(order.raw_lightdata_data || {}),
                  ...(process.env.GITHUB_RUN_ID ? { github_run_id: String(process.env.GITHUB_RUN_ID) } : {}),
                  ...(process.env.GITHUB_RUN_NUMBER ? { github_run_number: Number(process.env.GITHUB_RUN_NUMBER) } : {}),
                  did: did,
                  id: did,
                  tracking: order.external_order_number,
                  tracking_url: trackingUrl,
                  courier: 'CARRIER EXTERNO',
                  comercio: order.comercio,
                  status: 'A retirar',
                  label_only: false,
                  last_mode: 'full'
                }
              };

          if (!isLabelOnlyBulk) {
            const targetWarehouseId = getWarehouseIdFromSucursal(order.sucursal_pickeo);
            const mergedOrder = {
              ...order,
              ...updatedOrderData
            };
            // Actualizar bodega y enviar al Picker ANTES de publicar tracking_number en orders,
            // para evitar condición de carrera con pollForLightDataTracking del navegador WMS.
            await Promise.all([
              supabase
                .from('order_items')
                .update({ warehouse_id: targetWarehouseId })
                .eq('order_id', order.id),
              sendSingleOrderToPicker(mergedOrder).catch((pickerErr) => {
                console.error(`❌ Error al enviar la orden ${order.external_order_number} al Picker:`, pickerErr.message);
              })
            ]);
          } else {
            console.log(`🏷️ [SOLO ETIQUETA] Pedido ${order.external_order_number || order.id}: guardando solo tracking y etiqueta sin modificar bodegas, estado ni Picker.`);
          }

          const { error: updateError } = await supabase
            .from('orders')
            .update(updatedOrderData)
            .eq('id', order.id);

          if (updateError) {
            console.error(`⚠️ Error al actualizar orden ${order.external_order_number}:`, updateError.message);
          }
        });

        grandTotalVerified += verifiedOrderMatches.length;
        grandTotalUnmatched += unmatchedOrders.length;
        console.log(`✅ Sub-${chunkTag} finalizado: ${verifiedOrderMatches.length} vinculados, ${unmatchedOrders.length} omitidos.`);
      } catch (chunkErr) {
        console.error(`❌ Error en ${chunkTag}:`, chunkErr.message);
        failedChunks.push({ chunkTag, count: chunkOrders.length, error: chunkErr.message });
      } finally {
        if (onRequest) page.off('request', onRequest);
        if (onRequestDone) {
          page.off('requestfinished', onRequestDone);
          page.off('requestfailed', onRequestDone);
        }
        if (onResponse) page.off('response', onResponse);
        if (excelPath && fs.existsSync(excelPath)) {
          try { fs.unlinkSync(excelPath); } catch (_) {}
        }
      }
    }

    console.log(`\n🎉 Carga masiva completada en ${orderChunks.length} sub-lote(s): ${grandTotalVerified} pedidos vinculados exactamente, ${grandTotalUnmatched} omitidos, ${failedChunks.length} sub-lote(s) fallidos.`);

    if (failedChunks.length > 0) {
      throw new Error(`Fallaron ${failedChunks.length} de ${orderChunks.length} sub-lotes en carga masiva LightData: ${failedChunks.map(f => `${f.chunkTag} (${f.error})`).join(' | ')}`);
    }
  } catch (err) {
    console.error('❌ Excepción durante handleBulkMode:', err.message);
    throw err;
  } finally {
    if (browser) await browser.close();
  }
}

/**
 * Obtiene la sigla del comercio resolviéndola desde Supabase
 */
async function getCommerceSigla(comercioName) {
  if (!comercioName) return 'STK';
  const key = comercioName.trim();
  if (commerceSiglaCache.has(key)) {
    return commerceSiglaCache.get(key);
  }
  
  const { data, error } = await supabase
    .from('v_comercios_config')
    .select('sigla')
    .eq('nombre', key)
    .maybeSingle();

  if (error || !data) {
    if (!allComerciosConfigCache) {
      const { data: list } = await supabase.from('v_comercios_config').select('sigla, nombre');
      allComerciosConfigCache = list || [];
    }
    const match = allComerciosConfigCache.find(c => c.nombre && c.nombre.toLowerCase().includes(key.toLowerCase()));
    const resolved = match ? match.sigla.trim().toUpperCase() : 'STK';
    commerceSiglaCache.set(key, resolved);
    return resolved;
  }
  
  const resolved = data.sigla.trim().toUpperCase();
  commerceSiglaCache.set(key, resolved);
  return resolved;
}

main();
