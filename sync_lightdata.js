const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const { createClient } = require('@supabase/supabase-js');
const {
  arePickerCommercesCompatible,
  buildSearchNumbers,
  createLightDataPickerSync
} = require('./services/lightdata_picker_sync');

// Cargar archivo .env localmente de forma manual si existe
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

// ==========================================
// CONFIGURACIÓN DE LIGHTDATA, SUPABASE & ENTORNO
// ==========================================
const LIGHTDATA_USERNAME = process.env.LIGHTDATA_USERNAME;
const LIGHTDATA_PASSWORD = process.env.LIGHTDATA_PASSWORD;
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ejtjfaucnxbikrwjwwdu.supabase.co';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const STATE_FILE = path.join(__dirname, 'lightdata_state.json');
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
const TARGET_URL = 'https://alphagroup.lightdata.com.ar/';

// Validar variables de entorno requeridas
if (!LIGHTDATA_USERNAME || !LIGHTDATA_PASSWORD) {
  console.error('❌ ERROR: Las variables de entorno LIGHTDATA_USERNAME y LIGHTDATA_PASSWORD no están configuradas.');
  process.exit(1);
}

if (!SUPABASE_SERVICE_ROLE_KEY) {
  console.error('❌ ERROR: La variable de entorno SUPABASE_SERVICE_ROLE_KEY no está configurada.');
  process.exit(1);
}

// Inicializar cliente de Supabase WMS
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Inicializar cliente de Supabase Picker para autorrecuperación de trackings y respaldo de inyección
const PICKER_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';
const pickerClient = createClient(PICKER_URL, PICKER_KEY);
const { syncOrHealAlphaOrderInPicker } = createLightDataPickerSync({ supabase, pickerSupabase: pickerClient });

/**
 * Mapea los estados de envío de LightData a los estados internos del WMS STOCKA
 */
function mapLightDataStatusToWms(statusStr) {
  if (!statusStr) return null;
  const status = statusStr.trim().toLowerCase();

  switch (status) {
    case 'a retirar':
      return 'preparado';
    case 'en camino al destinatario':
      return 'en tránsito';
    case 'entregado':
    case 'entregado 2da visita':
      return 'entregado';
    case 'cancelado':
      return 'cancelado';
    default:
      // Si el estado es otro, retornamos null para no sobrescribir el del WMS
      return null;
  }
}

/**
 * Helper para parsear la fecha de LightData "DD/MM/YYYY HH:mm" a formato ISO para Postgres TIMESTAMPTZ
 */
function parseAlphaGroupDate(dateStr) {
  if (!dateStr) return null;
  try {
    const parts = String(dateStr).trim().split(' ');
    const dateParts = parts[0].split('/');
    const day = parseInt(dateParts[0], 10);
    const month = parseInt(dateParts[1], 10) - 1; // 0-indexed
    const year = parseInt(dateParts[2], 10);
    
    let hour = 0;
    let minute = 0;
    if (parts[1]) {
      const timeParts = parts[1].split(':');
      hour = parseInt(timeParts[0], 10);
      minute = parseInt(timeParts[1], 10);
    }
    
    const date = new Date(year, month, day, hour, minute);
    return isNaN(date.getTime()) ? null : date.toISOString();
  } catch (e) {
    return null;
  }
}

/**
 * Genera candidatos de búsqueda para vincular órdenes (con almohadilla #, sin #, con sigla, sin sigla, etc.)
 */
function buildOrderCandidates(tracking, idml) {
  const candidates = new Set();
  
  [tracking, idml].forEach(val => {
    if (!val) return;
    const s = String(val).trim();
    if (!s) return;
    
    candidates.add(s);
    
    // Si tiene formato SIGLA + NUMEROS (ej: SFP3586) -> añadir SFP#3586, #3586, 3586
    const matchSiglaNum = s.match(/^([a-zA-Z]+)(\d+)$/);
    if (matchSiglaNum) {
      const sigla = matchSiglaNum[1];
      const num = matchSiglaNum[2];
      candidates.add(`${sigla}#${num}`);
      candidates.add(`#${num}`);
      candidates.add(num);
    }
    
    // Si tiene formato SIGLA#NUMEROS (ej: SFP#3586) -> añadir SFP3586, #3586, 3586
    const matchSiglaHashNum = s.match(/^([a-zA-Z]+)#(\d+)$/);
    if (matchSiglaHashNum) {
      const sigla = matchSiglaHashNum[1];
      const num = matchSiglaHashNum[2];
      candidates.add(`${sigla}${num}`);
      candidates.add(`#${num}`);
      candidates.add(num);
    }
    
    // Si tiene almohadilla e.g. #3586
    if (s.includes('#')) {
      candidates.add(s.replace(/#/g, ''));
    }
  });

  return Array.from(candidates).filter(Boolean);
}

async function syncLightData() {
  console.log('🔄 Iniciando sincronización de LightData a Supabase vía Excel...');

  // 1. Obtener la tabla de comercios_config para el mapeo de siglas en memoria
  console.log('📡 Recuperando configuraciones de v_comercios_config desde Supabase...');
  const { data: configRows, error: configError } = await supabase
    .from('v_comercios_config')
    .select('sigla, nombre');

  if (configError) {
    console.error('⚠️ Advertencia: No se pudo obtener v_comercios_config:', configError.message);
  }

  const configMap = {};
  if (configRows) {
    configRows.forEach(row => {
      if (row.sigla && row.nombre) {
        configMap[row.sigla.trim().toUpperCase()] = row.nombre.trim();
      }
    });
    console.log(`✅ Mapa de siglas cargado: ${Object.keys(configMap).length} comercios registrados.`);
  }

  // Determinar si corremos en segundo plano (headless)
  const isCI = !!process.env.GITHUB_ACTIONS;
  const browser = await chromium.launch({ 
    headless: isCI || process.env.HEADLESS === 'true',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  let context;

  // Cargar sesión guardada si existe
  if (fs.existsSync(STATE_FILE)) {
    console.log('Cargando sesión persistida desde:', STATE_FILE);
    context = await browser.newContext({ storageState: STATE_FILE });
  } else {
    console.log('No se encontró sesión previa. Iniciando nueva sesión.');
    context = await browser.newContext();
  }

  const page = await context.newPage();

  try {
    await page.setViewportSize({ width: 1280, height: 800 });

    console.log(`Navegando a: ${TARGET_URL}`);
    await page.goto(TARGET_URL);

    // Evaluar si es necesario iniciar sesión
    const isLoginPage = await page.locator('#username').isVisible().catch(() => false);

    if (isLoginPage) {
      console.log('🔐 Sesión no activa. Autenticando...');
      await page.fill('#username', LIGHTDATA_USERNAME);
      await page.fill('#password', LIGHTDATA_PASSWORD);

      await page.waitForTimeout(500);
      await page.click('#btnlogin');

      // Esperar a que el campo de inicio de sesión desaparezca
      await page.waitForSelector('#username', { state: 'hidden', timeout: 30000 });

      // Guardar el estado de la sesión
      await context.storageState({ path: STATE_FILE });
      console.log('💾 Sesión guardada con éxito.');
    } else {
      console.log('🔓 Sesión activa cargada con éxito.');
    }

    // Esperar a que cargue la página y el selector de estados esté disponible
    console.log('⏳ Esperando a que el selector de filtros esté disponible...');
    await page.waitForSelector('select#envios_f_estado', { timeout: 15000 });

    // 1. Cambiar el filtro "Estados del envio" a "Todos" (valor '-1')
    console.log('🔍 Cambiando filtro "Estados del envio" a "Todos"...');
    await page.locator('select#envios_f_estado').first().selectOption('-1');
    
    // 2. Hacer clic en el botón FILTRAR
    console.log('🖱️ Aplicando filtros...');
    await page.locator('a.btnVioleta:has-text("FILTRAR")').first().click();

    // Esperar a que la tabla se recargue con los nuevos filtros
    await page.waitForTimeout(4000);
    await page.waitForSelector('table tbody tr', { timeout: 15000 });

    // Asegurarse de que exista el directorio de descargas
    if (!fs.existsSync(DOWNLOADS_DIR)){
      fs.mkdirSync(DOWNLOADS_DIR);
    }

    const excelPath = path.join(DOWNLOADS_DIR, 'lightdata_temp.xlsx');

    // 3. Descargar el Excel
    console.log('📥 Iniciando descarga del archivo Excel...');
    const downloadButtonSelector = 'a[onclick="appEnviosListados.downloadExcel();"]';
    
    // Esperar que el botón de descarga esté visible
    await page.locator(downloadButtonSelector).first().waitFor({ state: 'visible', timeout: 15000 });

    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 45000 }), // Esperar inicio descarga
      page.locator(downloadButtonSelector).first().click()
    ]);

    await download.saveAs(excelPath);
    console.log('💾 Archivo Excel descargado y guardado temporalmente.');

    // 4. Leer y procesar el Excel con xlsx
    console.log('📖 Leyendo datos desde el Excel...');
    const workbook = xlsx.readFile(excelPath);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    
    // Convertir a JSON crudo (array de arrays) para controlar las filas de metadatos
    const rawRows = xlsx.utils.sheet_to_json(worksheet, { header: 1 });
    
    // Las filas 1-4 son filtros/metadatos del reporte. La fila 5 son los headers.
    // La data útil comienza en la fila 6 (índice 5 en el array).
    const dataRows = rawRows.slice(5);
    console.log(`📊 Se encontraron ${dataRows.length} envíos en el archivo Excel.`);

    let dbUpsertCount = 0;
    let matchingOrdersCount = 0;
    const upsertPayloads = [];
    const orderSyncTasks = [];

    for (const row of dataRows) {
      // Omitir filas vacías
      if (!row || row.length === 0) continue;

      const id = String(row[0] || '').trim(); // ID (Interno)
      const tracking = String(row[1] || '').trim(); // Número Tracking
      const idml = String(row[2] || '').trim(); // ID venta ML

      if (!id) continue;

      // Resolver comercio según sigla de tracking (primeras 3 letras)
      let resolvedComercio = String(row[10] || '').trim() || null; // Fallback al Nombre Fantasia original
      if (tracking && tracking.length >= 3) {
        const sigla = tracking.substring(0, 3).toUpperCase();
        if (configMap[sigla]) {
          resolvedComercio = configMap[sigla];
        }
      }

      const rawCreatedDateStr = row[6]; // Fecha AlphaGroup (Creado en LightData)
      const rawUpdatedDateStr = row[25]; // Fecha estado (Última actualización en LightData)
      const isoCreatedDate = parseAlphaGroupDate(rawCreatedDateStr);
      const isoUpdatedDate = parseAlphaGroupDate(rawUpdatedDateStr);

      const shipmentPayload = {
        id: id,
        empresa_comercio: String(row[10] || '').trim() || null, // Nombre Fantasia
        comercio: resolvedComercio,
        tracking: tracking || null,
        tracking_url: String(row[31] || '').trim() || null, // URL Tracking
        courier: 'CARRIER EXTERNO',
        status: String(row[23] || '').trim() || null, // Estado
        servicio_tipo_envio: 'SAME DAY/24 HRS',
        nombre_destinatario: String(row[12] || '').trim() || null, // Nombre Destinatario
        telefono_destino: String(row[13] || '').trim() || null, // Tel. Destinatario
        email_cliente_destino: String(row[14] || '').trim() || null, // Email Destinatario
        direccion_destino: String(row[17] || '').trim() || null, // Dirección
        complemento_destino: [row[15], row[30]].filter(x => x && String(x).trim()).map(x => String(x).trim()).join(', ') || null, // Observaciones
        comuna_destino: String(row[19] || '').trim() || null, // Localidad
        fecha_creacion_lightdata: isoCreatedDate,
        fecha_actualizacion_lightdata: isoUpdatedDate,
        fecha_venta: String(row[4] || '').trim() || null, // Fecha Venta
        raw_data: row,
        updated_at: new Date().toISOString()
      };

      upsertPayloads.push(shipmentPayload);

      const candidates = buildOrderCandidates(tracking, idml);
      if (candidates.length > 0) {
        orderSyncTasks.push({ id, tracking, idml, resolvedComercio, shipmentPayload, candidates });
      }
    }

    // 4.1 Diff previo contra lightdata_envios para subir SOLO registros nuevos o modificados (evita Disk IO y tormentas Realtime)
    let skippedUnchangedCount = 0;
    const changedIds = new Set();
    let changedPayloads = upsertPayloads;

    if (upsertPayloads.length > 0) {
      const existingById = new Map();
      const allIds = upsertPayloads.map(p => String(p.id));
      let fetchFailed = false;

      for (let i = 0; i < allIds.length; i += 500) {
        const chunkIds = allIds.slice(i, i + 500);
        const { data: exRows, error: exErr } = await supabase
          .from('lightdata_envios')
          .select('id, status, tracking, tracking_url, comuna_destino, fecha_actualizacion_lightdata, comercio')
          .in('id', chunkIds);
        if (exErr) {
          console.warn('⚠️ No se pudo leer estado previo de lightdata_envios, se hará upsert completo:', exErr.message);
          fetchFailed = true;
          break;
        }
        (exRows || []).forEach(r => existingById.set(String(r.id), r));
      }

      if (!fetchFailed) {
        const normStr = (v) => String(v || '').trim();
        const normTs = (v) => {
          if (!v) return 0;
          const ms = Date.parse(v);
          return Number.isNaN(ms) ? 0 : Math.floor(ms / 60000); // precisión minuto (LightData entrega DD/MM/YYYY HH:mm)
        };

        changedPayloads = upsertPayloads.filter(item => {
          const ex = existingById.get(String(item.id));
          if (!ex) return true;
          const isDiff =
            normStr(ex.status) !== normStr(item.status) ||
            normStr(ex.tracking) !== normStr(item.tracking) ||
            normStr(ex.tracking_url) !== normStr(item.tracking_url) ||
            normStr(ex.comuna_destino) !== normStr(item.comuna_destino) ||
            normStr(ex.comercio) !== normStr(item.comercio) ||
            normTs(ex.fecha_actualizacion_lightdata) !== normTs(item.fecha_actualizacion_lightdata);
          return isDiff;
        });
        skippedUnchangedCount = upsertPayloads.length - changedPayloads.length;
      }

      changedPayloads.forEach(p => changedIds.add(String(p.id)));
      console.log(`🔎 Diff LightData: ${changedPayloads.length} nuevos/modificados | ${skippedUnchangedCount} sin cambios (omitidos).`);

      if (changedPayloads.length > 0) {
        console.log(`🚀 Subiendo ${changedPayloads.length} registros a la tabla lightdata_envios...`);
        const batchSize = 100;
        for (let i = 0; i < changedPayloads.length; i += batchSize) {
          const batch = changedPayloads.slice(i, i + batchSize);
          const { error: upsertError } = await supabase
            .from('lightdata_envios')
            .upsert(batch, { onConflict: 'id' });

          if (upsertError) {
            console.warn(`⚠️ Advertencia: Error al subir lote en bloque, reintentando de a uno por uno:`, upsertError.message);
            for (const item of batch) {
              const { error: singleError } = await supabase
                .from('lightdata_envios')
                .upsert([item], { onConflict: 'id' });
              if (singleError) {
                console.error(`❌ Error al subir envío individual ID ${item.id} (${item.tracking}):`, singleError.message);
              } else {
                dbUpsertCount++;
              }
            }
          } else {
            dbUpsertCount += batch.length;
          }
        }
      }
    }

    // 4.2 Sincronizar con orders SOLO para envíos nuevos/modificados, pedidos abiertos aún sin tracking Alpha vinculado
    //     o pedidos Alpha 'En preparación' sin registro en Picker active_orders (auto-reparación).
    const openOrderRefsNeedingAlpha = new Set();
    const missingPickerOrderIds = new Set();
    let healedPickerCount = 0;

    const addRefToNeedingSet = (extVal) => {
      if (!extVal) return;
      const ext = String(extVal).trim();
      if (!ext) return;
      openOrderRefsNeedingAlpha.add(ext);
      openOrderRefsNeedingAlpha.add(ext.toUpperCase());
      openOrderRefsNeedingAlpha.add(ext.replace(/^#/, ''));
      openOrderRefsNeedingAlpha.add(ext.replace(/^#/, '').toUpperCase());
    };

    try {
      const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
      const { data: openOrders } = await supabase
        .from('orders')
        .select('id, external_order_number, comercio, tracking_number, lightdata_status, estado_wms, operador, courier, categoria_entrega, wms_on_hold, consolidated_into_order_id, picker_status, raw_lightdata_data')
        .in('estado_wms', ['En procesamiento', 'En preparación', 'Pickeado'])
        .gte('created_at', fourteenDaysAgo)
        .limit(2000);

      const alphaPrepCandidates = [];
      (openOrders || []).forEach(o => {
        const trk = String(o.tracking_number || '').trim();
        const needsLink =
          !trk ||
          trk.toLowerCase() === 'no informado' ||
          trk.startsWith('460') ||
          /^46\d{7,}$/.test(trk) ||
          !o.lightdata_status;
        if (needsLink && o.external_order_number) {
          addRefToNeedingSet(o.external_order_number);
        }

        const opUp = String(o.operador || '').toUpperCase().trim();
        const crUp = String(o.courier || '').toUpperCase().trim();
        const isAlphaOrd = opUp === 'ALPHA' || crUp === 'CARRIER EXTERNO' || crUp === 'LIGHTDATA';
        const isLabelOnlyOrd = o.raw_lightdata_data?.label_only === true || o.raw_lightdata_data?.last_mode === 'label_only';
        const isRetiroOrd = String(o.categoria_entrega || '').toUpperCase().trim() === 'RETIRO';
        if (
          o.estado_wms === 'En preparación' &&
          isAlphaOrd &&
          !isRetiroOrd &&
          !o.wms_on_hold &&
          !o.consolidated_into_order_id &&
          !isLabelOnlyOrd &&
          !o.picker_status &&
          o.external_order_number
        ) {
          alphaPrepCandidates.push(o);
        }
      });

      // Detectar en masa qué pedidos Alpha 'En preparación' no figuran aún en Picker active_orders
      if (alphaPrepCandidates.length > 0 && pickerClient) {
        const searchKeysSet = new Set();
        alphaPrepCandidates.forEach(o => {
          buildSearchNumbers(o.external_order_number).forEach(k => searchKeysSet.add(k));
        });
        const allKeys = Array.from(searchKeysSet);
        const activeRowsByNum = new Map();
        for (let kIdx = 0; kIdx < allKeys.length; kIdx += 80) {
          const keyChunk = allKeys.slice(kIdx, kIdx + 80);
          const { data: actRows, error: actErr } = await pickerClient
            .from('active_orders')
            .select('order_number, comercio')
            .in('order_number', keyChunk);
          if (!actErr && Array.isArray(actRows)) {
            actRows.forEach(r => {
              const norm = String(r.order_number || '').replace(/^#/, '').trim().toUpperCase();
              if (!norm) return;
              if (!activeRowsByNum.has(norm)) activeRowsByNum.set(norm, []);
              activeRowsByNum.get(norm).push(r.comercio || '');
            });
          }
        }
        alphaPrepCandidates.forEach(o => {
          const norm = String(o.external_order_number || '').replace(/^#/, '').trim().toUpperCase();
          const matchedComs = activeRowsByNum.get(norm) || [];
          const hasInPicker = matchedComs.some(c => arePickerCommercesCompatible(o.comercio, c));
          if (!hasInPicker) {
            missingPickerOrderIds.add(o.id);
            addRefToNeedingSet(o.external_order_number);
          }
        });
        if (missingPickerOrderIds.size > 0) {
          console.log(`🩺 Detectados ${missingPickerOrderIds.size} pedido(s) Alpha 'En preparación' sin registro en Picker; incluidos para conciliación/auto-reparación.`);
        }
      }
    } catch (openErr) {
      console.warn('⚠️ Aviso consultando pedidos abiertos sin tracking Alpha / Picker:', openErr.message);
    }

    const filteredOrderSyncTasks = orderSyncTasks.filter(task => {
      if (changedIds.has(String(task.id))) return true;
      if (openOrderRefsNeedingAlpha.size === 0) return false;
      return task.candidates.some(c =>
        openOrderRefsNeedingAlpha.has(c) || openOrderRefsNeedingAlpha.has(String(c).toUpperCase())
      );
    });
    console.log(`🔗 Conciliando ${filteredOrderSyncTasks.length} envíos relevantes contra public.orders (de ${orderSyncTasks.length} totales en Excel)...`);

    const concurrency = 15;
    for (let i = 0; i < filteredOrderSyncTasks.length; i += concurrency) {
      const chunk = filteredOrderSyncTasks.slice(i, i + concurrency);
      await Promise.all(chunk.map(async ({ id, resolvedComercio, shipmentPayload, candidates }) => {
        const candidateFilters = candidates.map(c => `"${c}"`).join(',');
        let orderQuery = supabase
          .from('orders')
          .select('id, status, estado_wms, created_at, external_order_number, tracking_number, tracking_url, courier, operador, lightdata_status, raw_lightdata_data, comercio, categoria_entrega, agenda, wms_on_hold, consolidated_into_order_id, picker_status')
          .or(`external_order_number.in.(${candidateFilters}),tracking_number.in.(${candidateFilters})`);

        // Solo filtrar por comercio en orders si resolvedComercio no es la cuenta genérica "Stocka 1" / "Stocka CL"
        if (resolvedComercio && !resolvedComercio.toUpperCase().includes('STOCKA')) {
          orderQuery = orderQuery.ilike('comercio', resolvedComercio);
        }

        const { data: dbOrders } = await orderQuery;

        if (dbOrders && dbOrders.length > 0) {
          matchingOrdersCount++;
          for (const dbOrder of dbOrders) {
            if (dbOrder.estado_wms === 'Entregado') {
              continue;
            }
            if (String(dbOrder.categoria_entrega || '').toUpperCase().trim() === 'RETIRO') {
              continue;
            }
            const updatePayload = {
              lightdata_status: shipmentPayload.status,
              raw_lightdata_data: {
                ...(dbOrder.raw_lightdata_data || {}),
                ...shipmentPayload,
                did: id
              }
            };

            const currentTrack = String(dbOrder.tracking_number || '').trim();
            const extNum = String(dbOrder.external_order_number || '').trim();
            const dbCourier = String(dbOrder.courier || '').toUpperCase().trim();
            const dbOperador = String(dbOrder.operador || '').toUpperCase().trim();

            const isIgnoredCourier = dbCourier.includes('RECIBELO') || dbCourier.includes('RECÍBELO') || 
                                     dbCourier.includes('WELIVERY') || dbCourier.includes('WOODELIVERY') || dbCourier.includes('WODELY') ||
                                     dbOperador.includes('RECIBELO') || dbOperador.includes('RECÍBELO') || dbOperador.includes('WELIVERY');

            const isAlpha = dbOperador === 'ALPHA' || dbCourier === 'LIGHTDATA' || dbCourier === 'CARRIER EXTERNO';
            const isGenericTrack = !currentTrack || currentTrack.toLowerCase() === 'no informado' || currentTrack === extNum || currentTrack.startsWith('460') || /^46\d{7,}$/.test(currentTrack);
            const isDifferentTrack = id && currentTrack && currentTrack !== id && (isAlpha || isIgnoredCourier);

            if (isGenericTrack || isDifferentTrack || isIgnoredCourier || isAlpha) {
              updatePayload.tracking_number = id;
            }

            const currentTrackUrl = String(dbOrder.tracking_url || '').trim();
            const hasWooDeliveryUrl = currentTrackUrl.toLowerCase().includes('app.woodelivery.com/t?q=');

            if (shipmentPayload.tracking_url && !hasWooDeliveryUrl) {
              updatePayload.tracking_url = shipmentPayload.tracking_url;
            }

            if (dbOrder.courier !== 'LIGHTDATA' && dbOrder.courier !== 'CARRIER EXTERNO') {
              updatePayload.courier = 'CARRIER EXTERNO';
            }

            const existingDid = String(dbOrder.raw_lightdata_data?.did || dbOrder.raw_lightdata_data?.id || '').trim();
            const hasLightDataStatusChange = dbOrder.lightdata_status !== shipmentPayload.status || existingDid !== id;
            const hasCourierChange = dbOrder.courier !== 'CARRIER EXTERNO' && dbOrder.courier !== 'LIGHTDATA';
            const hasTrackingChange = Boolean(updatePayload.tracking_number && updatePayload.tracking_number !== currentTrack);
            const needsUpdate = hasLightDataStatusChange || hasCourierChange || hasTrackingChange;
            const needsPickerCheck = needsUpdate || missingPickerOrderIds.has(dbOrder.id);

            if (needsUpdate) {
              await supabase
                .from('orders')
                .update(updatePayload)
                .eq('id', dbOrder.id);
            }

            if (needsPickerCheck && pickerClient && extNum) {
              const activeTrack = updatePayload.tracking_number || currentTrack || id;
              const mergedOrderSummary = needsUpdate ? { ...dbOrder, ...updatePayload } : dbOrder;
              try {
                const pickerRes = await syncOrHealAlphaOrderInPicker(mergedOrderSummary, activeTrack, {
                  allowAutoHeal: true,
                  graceMs: 5 * 60 * 1000
                });
                if (pickerRes?.action === 'healed_inserted') {
                  healedPickerCount++;
                }
              } catch (pErr) {
                console.warn(`⚠️ Aviso sincronizando/reparando Picker para ${extNum}:`, pErr.message);
              }
            }
          }
        }
      }));
    }

    // 5. Eliminar el archivo Excel temporal
    if (fs.existsSync(excelPath)) {
      fs.unlinkSync(excelPath);
      console.log('🗑️ Archivo Excel temporal eliminado.');
    }

    console.log(`\n========================================`);
    console.log(`Sincronización finalizada:`);
    console.log(`- Envíos upsertados en tabla dedicada (lightdata_envios): ${dbUpsertCount}`);
    console.log(`- Pedidos coincidentes actualizados en WMS (orders): ${matchingOrdersCount}`);
    console.log(`- Pedidos Alpha auto-reparados en Picker: ${healedPickerCount}`);
    console.log(`========================================`);

  } catch (error) {
    console.error('❌ Error durante la ejecución del script:', error);
    try {
      if (page) {
        await page.screenshot({ path: path.join(DOWNLOADS_DIR, 'error_screenshot.png') });
        console.log('📸 Captura de pantalla de error guardada en downloads/error_screenshot.png');
      }
    } catch (e) {
      console.error('No se pudo guardar la captura de pantalla:', e);
    }
  } finally {
    console.log('Cerrando navegador...');
    await browser.close();
  }
}

// Ejecutar
syncLightData();
