/**
 * WMS STOCKA - Carga Masiva de Pedidos vía CSV / Excel (.csv, .xlsx, .xls)
 *
 * Módulo reutilizable para Portal Cliente (dashboard.html) y Panel Admin (admin.html).
 * Soporta:
 * - Descarga de plantillas modelo (.csv con BOM UTF-8 y .xlsx con hoja de instrucciones).
 * - Agrupación automática de múltiples SKUs bajo un mismo `numero_pedido`.
 * - Modalidad de flete explícita (`modalidad_flete`: `pagado` | `por_pagar`, default `pagado`).
 * - Selección de courier (`STARKEN`, `CHILEXPRESS`, `BLUEX` / `BLUEXPRESS`).
 * - Tipos de entrega: `despacho` (domicilio), `retiro_sucursal` (agencia courier) y `retiro` (Punto Stocka).
 * - Validación completa en previsualización contra Catálogo Master, Stock disponible,
 *   reglas de unicidad (`unique_orders_comercio_clean_number`) y prevención de falsos
 *   disparos del trigger `RETIRO` en sucursales de courier.
 */

import supabase from './supabase.js';

const MATRIX_NUNOA_WH_ID = '973da888-8a63-4790-a08f-919e1af41a93';
const DEFAULT_CENTRAL_WH_ID = 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
const MODAL_ID = 'modal-bulk-orders-csv';

const bulkOrdersState = {
  mode: 'client', // 'client' | 'admin'
  selectedCommerce: '',
  availableCommerces: [],
  warehouses: [],
  selectedWarehouseId: 'auto',
  allowBackorder: false,
  applyCommercePrefix: false,
  commerceMeta: { sigla: '', agregarPrefijo: false, prefijoOrigen: '' },
  parsedRowsCount: 0,
  groupedOrders: [],
  fileName: '',
  isImporting: false
};

function escHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normHeader(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function normSkuKey(sku) {
  return String(sku || '').trim().toUpperCase().replace(/\s+/g, '');
}

function extractCleanDigits(orderNumber) {
  return String(orderNumber || '').replace(/[^0-9]/g, '');
}

function normalizeCourierCsv(raw) {
  const cleaned = String(raw ?? '').trim().toUpperCase();
  if (!cleaned) return null;
  if (['BLUEX', 'BLUE EXPRESS', 'BLUEXPRESS', 'BLUEEXPRESS', 'BX', 'BLUE'].includes(cleaned)) {
    return 'BLUEXPRESS';
  }
  if (cleaned.includes('STARKEN')) return 'STARKEN';
  if (cleaned.includes('CHILEXPRESS') || cleaned === 'CHX') return 'CHILEXPRESS';
  if (cleaned.includes('STOCKA')) return 'STOCKA';
  return cleaned;
}

function parseFreightModeCsv(raw, isWarehousePickup, shippingMethodHint = '') {
  if (isWarehousePickup) return { value: 'no_aplica', invalid: false };
  const candidate = String(raw ?? '').trim();
  const hint = String(shippingMethodHint || '').toLowerCase();

  if (!candidate) {
    if (hint.includes('por pagar')) return { value: 'por_pagar', invalid: false };
    return { value: 'pagado', invalid: false };
  }

  const norm = candidate
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\s-]+/g, '_');

  if (['pagado', 'prepago', 'prepaid', 'origen', 'pagado_origen', 'si', 'no_por_pagar'].includes(norm)) {
    return { value: 'pagado', invalid: false };
  }
  if (['por_pagar', 'porpagar', 'collect', 'destino', 'por_pagar_destino', 'envio_por_pagar', 'contra_entrega'].includes(norm)) {
    return { value: 'por_pagar', invalid: false };
  }
  return { value: 'pagado', invalid: true, raw: candidate };
}

function parseDeliveryTypeCsv(raw, sucursalNombre, sucursalCodigo, shippingMethodHint = '') {
  const norm = String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\s-]+/g, '_');

  const hint = String(shippingMethodHint || '').toLowerCase();
  const hasBranch = Boolean((sucursalNombre && sucursalNombre.trim()) || (sucursalCodigo && sucursalCodigo.trim()));

  if (
    norm.includes('sucursal') ||
    norm.includes('agencia') ||
    norm === 'branch' ||
    (hasBranch && !norm.includes('bodega') && !norm.includes('stocka'))
  ) {
    return 'retiro_sucursal';
  }
  if (
    norm === 'retiro' ||
    norm.includes('retiro_bodega') ||
    norm.includes('punto_stocka') ||
    norm.includes('bodega') ||
    norm === 'pickup' ||
    (!norm && (hint.includes('punto stocka') || hint.includes('retiro en bodega')))
  ) {
    return 'retiro';
  }
  return 'despacho';
}

function parseNumberCsv(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val)
    .trim()
    .replace(/\$/g, '')
    .replace(/\s+/g, '')
    .replace(/\.(?=\d{3}(?:\D|$))/g, '')
    .replace(',', '.');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : fallback;
}

// =========================================================================
// PLANTILLAS DE DESCARGA (CSV y XLSX)
// =========================================================================

const TEMPLATE_HEADERS = [
  'numero_pedido',
  'sku',
  'cantidad',
  'nombre_cliente',
  'telefono',
  'email',
  'tipo_entrega',
  'modalidad_flete',
  'courier',
  'direccion',
  'departamento',
  'comuna',
  'region',
  'sucursal_nombre',
  'sucursal_codigo',
  'documento_tipo',
  'documento_rut',
  'notas',
  'total'
];

function getTemplateSampleRows() {
  return [
    [
      'PED-1001', 'SKU-EJEMPLO-01', 2, 'María González', '+56912345678', 'maria@ejemplo.cl',
      'despacho', 'pagado', 'STARKEN', 'Av. Providencia 1234', 'Depto 501', 'Providencia', 'Metropolitana',
      '', '', 'boleta', '', 'Dejar en conserjería', 29990
    ],
    [
      'PED-1001', 'SKU-EJEMPLO-02', 1, 'María González', '+56912345678', 'maria@ejemplo.cl',
      'despacho', 'pagado', 'STARKEN', 'Av. Providencia 1234', 'Depto 501', 'Providencia', 'Metropolitana',
      '', '', 'boleta', '', 'Dejar en conserjería', 29990
    ],
    [
      'PED-1002', 'SKU-EJEMPLO-01', 1, 'Carolina Pérez', '+56987654321', 'carolina@ejemplo.cl',
      'retiro_sucursal', 'por_pagar', 'BLUEX', '', '', 'Concepción', 'Biobío',
      'Punto Blue Express Concepción Centro', 'BX-CONC-01', 'factura', '76.123.456-7', 'Retira titular con carnet', 15990
    ],
    [
      'PED-1003', 'SKU-EJEMPLO-03', 3, 'Sofía Rojas', '+56955554444', 'sofia@ejemplo.cl',
      'retiro', '', '', '', '', 'Ñuñoa', 'Metropolitana',
      '', '', 'boleta', '', 'Retiro en Punto Stocka', 45000
    ]
  ];
}

export function downloadBulkOrdersTemplateCsv() {
  const escapeCell = (val) => {
    const s = val === null || val === undefined ? '' : String(val);
    if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes(';')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  const lines = [
    TEMPLATE_HEADERS.join(','),
    ...getTemplateSampleRows().map(row => row.map(escapeCell).join(','))
  ];
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'plantilla_pedidos_masivos_stocka.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadBulkOrdersTemplateExcel() {
  if (typeof window.XLSX === 'undefined') {
    downloadBulkOrdersTemplateCsv();
    return;
  }
  const wb = window.XLSX.utils.book_new();
  const wsOrders = window.XLSX.utils.aoa_to_sheet([TEMPLATE_HEADERS, ...getTemplateSampleRows()]);
  wsOrders['!cols'] = TEMPLATE_HEADERS.map(h => ({ wch: Math.max(14, h.length + 4) }));
  window.XLSX.utils.book_append_sheet(wb, wsOrders, 'Pedidos');

  const guideRows = [
    ['Columna', 'Obligatoria', 'Valores Permitidos / Formato', 'Descripción'],
    ['numero_pedido', 'Sí (o vacío = auto)', 'Texto alfanumérico (ej: F002160)', 'Repite el mismo numero_pedido en varias filas para agregar múltiples SKUs al mismo pedido.'],
    ['sku', 'Sí', 'SKU exacto del Catálogo Master', 'Debe existir en tu catálogo de WMS Stocka (se valida automáticamente).'],
    ['cantidad', 'Sí', 'Número entero > 0', 'Unidades del SKU en este pedido.'],
    ['nombre_cliente', 'Sí', 'Texto', 'Nombre completo de quien recibe el pedido.'],
    ['telefono', 'Sí', 'Ej: +56912345678', 'Teléfono de contacto obligatorio para el courier o retiro.'],
    ['email', 'Sí', 'Ej: cliente@dominio.cl', 'Correo electrónico obligatorio del destinatario (ej. notificaciones y tracking).'],
    ['tipo_entrega', 'Opcional', 'despacho | retiro_sucursal | retiro', 'Por defecto: despacho. Usa retiro_sucursal para agencias Starken/BlueExpress y retiro para Punto Stocka Ñuñoa.'],
    ['modalidad_flete', 'Opcional', 'pagado | por_pagar', 'Por defecto: pagado (Stocka paga al courier y factura a fin de mes). Usa por_pagar si la clienta paga al recibir/retirar.'],
    ['courier', 'Recomendada', 'STARKEN | CHILEXPRESS | BLUEX', 'Courier elegido para la emisión de guía.'],
    ['direccion', 'Sí (si despacho)', 'Calle y número', 'Dirección de entrega a domicilio.'],
    ['departamento', 'Opcional', 'Depto / Casa / Oficina', 'Complemento de dirección.'],
    ['comuna', 'Sí (si despacho/sucursal)', 'Ej: Providencia, Concepción', 'Comuna o ciudad de destino.'],
    ['region', 'Opcional', 'Ej: Metropolitana, Biobío', 'Región de destino.'],
    ['sucursal_nombre', 'Si retiro_sucursal', 'Nombre de agencia/sucursal', 'Nombre de la sucursal Starken, BlueExpress o Chilexpress.'],
    ['sucursal_codigo', 'Opcional (sucursal)', 'Código interno courier', 'Código de sucursal en el courier (ej: BX-CONC-01).'],
    ['documento_tipo', 'Opcional', 'boleta | factura', 'Por defecto: boleta.'],
    ['documento_rut', 'Opcional', 'Ej: 76.123.456-7', 'RUT de facturación cuando corresponde factura.'],
    ['notas', 'Opcional', 'Texto libre', 'Indicaciones especiales de entrega para bodega o courier.'],
    ['total', 'Opcional', 'Número entero CLP', 'Monto total del pedido (si se omite, se calcula según precios del catálogo).']
  ];
  const wsGuide = window.XLSX.utils.aoa_to_sheet(guideRows);
  wsGuide['!cols'] = [{ wch: 20 }, { wch: 22 }, { wch: 32 }, { wch: 68 }];
  window.XLSX.utils.book_append_sheet(wb, wsGuide, 'Instrucciones');

  window.XLSX.writeFile(wb, 'plantilla_pedidos_masivos_stocka.xlsx');
}

// =========================================================================
// MAPEO INTELIGENTE DE COLUMNAS DEL ARCHIVO SUBIDO
// =========================================================================

const COLUMN_ALIASES = {
  numero_pedido: ['numeropedido', 'nropedido', 'npedido', 'pedido', 'orden', 'numeroorden', 'ordernumber', 'externalordernumber', 'idpedido', 'folio', 'name'],
  sku: ['sku', 'codigosku', 'codigo', 'lineitemsku', 'skumaster', 'productsku'],
  cantidad: ['cantidad', 'cant', 'qty', 'quantity', 'unidades', 'lineitemquantity'],
  nombre_cliente: ['nombrecliente', 'cliente', 'destinatario', 'nombre', 'recibe', 'customername', 'shippingname', 'billingname', 'quienrecibe'],
  telefono: ['telefono', 'fono', 'celular', 'phone', 'customerphone', 'shippingphone', 'tel'],
  email: ['email', 'correo', 'correoelectronico', 'mail', 'customeremail'],
  tipo_entrega: ['tipoentrega', 'tipodespacho', 'modalidadentrega', 'entrega', 'shippingtype', 'categoriaentrega'],
  modalidad_flete: ['modalidadflete', 'flete', 'condicionflete', 'pagoflete', 'tipoflete', 'pagodeenvio', 'condicionenvio', 'fletepagadoporpagar', 'envioporpagar'],
  courier: ['courier', 'courierpreferido', 'transportista', 'operador', 'empresaenvio', 'carrier', 'shippingcarrier'],
  metodo_envio_raw: ['metodoenvio', 'metododeenvio', 'shippingmethod', 'envio'],
  direccion: ['direccion', 'direccionentrega', 'calle', 'shippingaddress', 'shippingaddress1', 'address', 'address1', 'domicilio'],
  departamento: ['departamento', 'depto', 'complemento', 'direccion2', 'shippingcomplement', 'shippingaddress2', 'address2', 'oficina', 'casa'],
  comuna: ['comuna', 'ciudad', 'comunaciudad', 'city', 'shippingcity'],
  region: ['region', 'provincia', 'estado', 'state', 'shippingprovince', 'shippingregion'],
  sucursal_nombre: ['sucursalnombre', 'nombresucursal', 'sucursal', 'agencia', 'sucursalcourier', 'puntosucursal', 'branchname'],
  sucursal_codigo: ['sucursalcodigo', 'codigosucursal', 'codsucursal', 'codigoagencia', 'branchcode'],
  documento_tipo: ['documentotipo', 'tipodocumento', 'documento', 'boletafactura', 'invoicetype'],
  documento_rut: ['documentorut', 'rut', 'rutfactura', 'rutfacturacion', 'rutcliente'],
  documento_razon: ['razonsocial', 'documentorazonsocial', 'empresa'],
  documento_giro: ['giro', 'documentogiro'],
  notas: ['notas', 'nota', 'observaciones', 'comentarios', 'indicaciones', 'indicacionesentrega', 'notes', 'note'],
  total: ['total', 'valortotal', 'monto', 'totalvalue', 'montototal', 'precio']
};

function detectColumnMap(sampleRow) {
  const keys = Object.keys(sampleRow || {});
  const map = {};
  const usedKeys = new Set();

  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    // 1. Coincidencia exacta normalizada
    for (const k of keys) {
      if (usedKeys.has(k)) continue;
      const nk = normHeader(k);
      if (aliases.includes(nk)) {
        map[field] = k;
        usedKeys.add(k);
        break;
      }
    }
  }
  return map;
}

// =========================================================================
// FETCH COMPLETO DE CATÁLOGO, INVENTARIO, PACKS Y PEDIDOS EXISTENTES
// =========================================================================

async function fetchAllRowsPaginated(table, selectCols, filterFn) {
  let all = [];
  let from = 0;
  const step = 1000;
  while (true) {
    let q = supabase.from(table).select(selectCols).range(from, from + step - 1);
    if (filterFn) q = filterFn(q);
    const { data, error } = await q;
    if (error) throw error;
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < step) break;
    from += step;
  }
  return all;
}

async function loadCommerceValidationContext(commerce) {
  const [products, equivalences, existingOrders] = await Promise.all([
    fetchAllRowsPaginated(
      'products',
      'id, sku, name, price, is_virtual, is_pack, merchant_id',
      q => q.eq('comercio', commerce)
    ),
    fetchAllRowsPaginated(
      'sku_equivalences',
      'platform_sku, master_sku, quantity_multiplier',
      q => q.eq('comercio', commerce)
    ).catch(() => []),
    fetchAllRowsPaginated(
      'orders',
      'id, external_order_number, estado_wms, status, created_at',
      q => q.eq('comercio', commerce)
    )
  ]);

  const prodIds = products.map(p => p.id);
  let inventoryRows = [];
  let packItemsRows = [];

  if (prodIds.length > 0) {
    // Consultar inventory y product_pack_items en lotes de 400 IDs
    for (let i = 0; i < prodIds.length; i += 400) {
      const chunk = prodIds.slice(i, i + 400);
      const { data: invChunk } = await supabase
        .from('inventory')
        .select('id, product_id, warehouse_id, quantity, committed_quantity, reserved_quantity')
        .in('product_id', chunk);
      if (invChunk) inventoryRows = inventoryRows.concat(invChunk);
    }

    const packIds = products.filter(p => p.is_pack).map(p => p.id);
    if (packIds.length > 0) {
      for (let i = 0; i < packIds.length; i += 400) {
        const chunk = packIds.slice(i, i + 400);
        const { data: pkChunk } = await supabase
          .from('product_pack_items')
          .select('pack_product_id, member_product_id, quantity')
          .in('pack_product_id', chunk);
        if (pkChunk) packItemsRows = packItemsRows.concat(pkChunk);
      }
    }
  }

  // Indexar productos por SKU normalizado y por ID
  const prodBySku = new Map();
  const prodById = new Map();
  let merchantIdFromProducts = null;
  for (const p of products) {
    prodById.set(p.id, p);
    if (p.sku) prodBySku.set(normSkuKey(p.sku), p);
    if (!merchantIdFromProducts && p.merchant_id) merchantIdFromProducts = p.merchant_id;
  }

  // Indexar equivalencias (por si suben un SKU de plataforma mapeado a SKU Master)
  const equivBySku = new Map();
  for (const eq of equivalences || []) {
    if (eq.platform_sku && eq.master_sku) {
      equivBySku.set(normSkuKey(eq.platform_sku), {
        masterSku: eq.master_sku,
        multiplier: Math.max(1, parseInt(eq.quantity_multiplier, 10) || 1)
      });
    }
  }

  // Indexar packs
  const packComponentsMap = new Map();
  for (const pi of packItemsRows) {
    if (!packComponentsMap.has(pi.pack_product_id)) packComponentsMap.set(pi.pack_product_id, []);
    packComponentsMap.get(pi.pack_product_id).push({
      member_product_id: pi.member_product_id,
      quantity: Number(pi.quantity) || 1
    });
  }

  // Indexar inventario por product_id (stock disponible total + filas por bodega)
  const invByProduct = new Map();
  for (const inv of inventoryRows) {
    if (!invByProduct.has(inv.product_id)) {
      invByProduct.set(inv.product_id, {
        totalAvailable: 0,
        totalPhysical: 0,
        rows: []
      });
    }
    const entry = invByProduct.get(inv.product_id);
    const phys = Number(inv.quantity) || 0;
    const com = Number(inv.committed_quantity) || 0;
    const res = Number(inv.reserved_quantity) || 0;
    const avail = Math.max(0, phys - (com + res));
    entry.totalPhysical += phys;
    entry.totalAvailable += avail;
    entry.rows.push({
      warehouse_id: inv.warehouse_id,
      quantity: phys,
      committed_quantity: com,
      reserved_quantity: res,
      available: avail
    });
  }

  // Indexar pedidos existentes (exacto + dígitos limpios para `unique_orders_comercio_clean_number`)
  const existingExact = new Map();
  const existingDigits = new Map();
  for (const o of existingOrders) {
    const ext = String(o.external_order_number || '').trim();
    if (!ext) continue;
    const up = ext.toUpperCase();
    const noHash = up.replace(/^[#\s]+/, '');
    if (!existingExact.has(up)) existingExact.set(up, o);
    if (noHash && !existingExact.has(noHash)) existingExact.set(noHash, o);
    const digits = extractCleanDigits(ext);
    if (digits && !existingDigits.has(digits)) existingDigits.set(digits, o);
  }

  // Obtener metadata de sigla del comercio
  let commerceMeta = { sigla: '', agregarPrefijo: false, prefijoOrigen: '' };
  if (typeof window.getManualOrderCommerceMeta === 'function') {
    commerceMeta = await window.getManualOrderCommerceMeta(commerce);
  }

  return {
    products,
    prodBySku,
    prodById,
    equivBySku,
    packComponentsMap,
    invByProduct,
    existingExact,
    existingDigits,
    merchantIdFromProducts,
    commerceMeta
  };
}

// =========================================================================
// PARSEO Y VALIDACIÓN COMPLETA DEL ARCHIVO CSV / EXCEL
// =========================================================================

async function parseAndValidateFile(file) {
  if (typeof window.XLSX === 'undefined') {
    throw new Error('La librería SheetJS (XLSX) no está cargada en esta página.');
  }

  const commerce = bulkOrdersState.selectedCommerce;
  if (!commerce) {
    throw new Error('Debes seleccionar un comercio antes de cargar la planilla.');
  }

  const arrayBuffer = await file.arrayBuffer();
  const isCsv = /\.csv$/i.test(file.name);
  let workbook;

  if (isCsv) {
    // Decodificar UTF-8 (con fallback a ISO-8859-1 / Windows-1252 si trae tildes de Excel antiguo)
    let text = new TextDecoder('utf-8').decode(arrayBuffer);
    if (text.includes('\uFFFD')) {
      text = new TextDecoder('windows-1252').decode(arrayBuffer);
    }
    // Eliminar BOM si viene al inicio
    text = text.replace(/^\uFEFF/, '');
    // Detectar separador predominante en la primera línea (';' común en Excel español vs ',')
    const firstLine = text.split(/\r?\n/)[0] || '';
    const semiCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const fsOpt = semiCount > commaCount ? ';' : ',';
    workbook = window.XLSX.read(text, { type: 'string', FS: fsOpt, raw: false });
  } else {
    workbook = window.XLSX.read(new Uint8Array(arrayBuffer), { type: 'array' });
  }

  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error('El archivo no contiene hojas de datos.');
  }
  const worksheet = workbook.Sheets[sheetName];
  const rawRows = window.XLSX.utils.sheet_to_json(worksheet, { defval: '', raw: false });

  // Filtrar filas completamente vacías
  const nonEmptyRows = (rawRows || []).filter(row =>
    Object.values(row).some(v => String(v ?? '').trim() !== '')
  );

  if (nonEmptyRows.length === 0) {
    throw new Error('La planilla no contiene filas con datos.');
  }

  const colMap = detectColumnMap(nonEmptyRows[0]);
  if (!colMap.sku) {
    throw new Error('No se encontró la columna obligatoria "sku". Descarga la plantilla modelo para ver las columnas requeridas.');
  }
  if (!colMap.cantidad) {
    throw new Error('No se encontró la columna obligatoria "cantidad". Descarga la plantilla modelo para ver las columnas requeridas.');
  }

  const ctx = await loadCommerceValidationContext(commerce);
  bulkOrdersState.commerceMeta = ctx.commerceMeta;
  bulkOrdersState.parsedRowsCount = nonEmptyRows.length;

  const getCell = (row, field) => {
    const key = colMap[field];
    return key !== undefined ? String(row[key] ?? '').trim() : '';
  };

  // Agrupar filas por numero_pedido (si viene vacío en una fila, genera un folio único por fila)
  const orderGroupsMap = new Map();
  let autoSeq = 1;
  const nowStamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(2, 12);

  nonEmptyRows.forEach((row, idx) => {
    const rowNum = idx + 2; // +1 encabezado +1 base 1
    let rawOrderNum = getCell(row, 'numero_pedido');
    let isAutoGenerated = false;
    if (!rawOrderNum) {
      isAutoGenerated = true;
      const sigla = ctx.commerceMeta?.sigla || '';
      rawOrderNum = `${sigla ? sigla : 'CSV'}${nowStamp}${String(autoSeq++).padStart(3, '0')}`;
    }

    const groupKey = rawOrderNum.toUpperCase();
    if (!orderGroupsMap.has(groupKey)) {
      orderGroupsMap.set(groupKey, {
        groupKey,
        rawOrderNum,
        isAutoGenerated,
        firstRowNum: rowNum,
        rowNums: [],
        headerRow: row,
        rawItems: []
      });
    }
    const grp = orderGroupsMap.get(groupKey);
    grp.rowNums.push(rowNum);
    grp.rawItems.push({
      rowNum,
      skuRaw: getCell(row, 'sku'),
      qtyRaw: getCell(row, 'cantidad')
    });
  });

  // Validar cada grupo de pedido y calcular consumo acumulado de stock en el lote
  const seenDigitsInBatch = new Map();
  const batchStockUsage = new Map(); // product_id -> cumulative units required by valid-so-far orders
  const validatedOrders = [];

  for (const grp of orderGroupsMap.values()) {
    const row = grp.headerRow;
    const errors = [];
    const warnings = [];

    // 1. Resolver número de pedido
    let resolvedOrderNumber = grp.rawOrderNum;
    if (
      bulkOrdersState.applyCommercePrefix &&
      !grp.isAutoGenerated &&
      typeof window.resolveClientManualOrderNumber === 'function'
    ) {
      resolvedOrderNumber = window.resolveClientManualOrderNumber(grp.rawOrderNum, ctx.commerceMeta);
    }

    // Validar unicidad contra BD (exacta + dígitos limpios)
    const upNum = resolvedOrderNumber.toUpperCase();
    const noHashNum = upNum.replace(/^[#\s]+/, '');
    const digitsNum = extractCleanDigits(resolvedOrderNumber);

    const dbExactMatch = ctx.existingExact.get(upNum) || ctx.existingExact.get(noHashNum);
    const dbDigitsMatch = digitsNum ? ctx.existingDigits.get(digitsNum) : null;
    if (dbExactMatch) {
      errors.push(`Pedido duplicado: ya existe "${dbExactMatch.external_order_number}" en ${commerce} (${dbExactMatch.estado_wms || dbExactMatch.status || 'Registrado'}).`);
    } else if (dbDigitsMatch) {
      errors.push(`Colisión numérica en BD: los dígitos (${digitsNum}) ya existen en el pedido "${dbDigitsMatch.external_order_number}" de ${commerce}.`);
    }

    // Validar colisión numérica dentro del mismo archivo CSV
    if (digitsNum) {
      if (seenDigitsInBatch.has(digitsNum)) {
        const prevNum = seenDigitsInBatch.get(digitsNum);
        errors.push(`Colisión dentro del CSV: comparte los mismos dígitos (${digitsNum}) que el pedido "${prevNum}".`);
      } else {
        seenDigitsInBatch.set(digitsNum, resolvedOrderNumber);
      }
    }

    // 2. Datos de cliente (nombre, teléfono y email obligatorios)
    const customerName = getCell(row, 'nombre_cliente');
    const customerPhone = getCell(row, 'telefono');
    const customerEmail = getCell(row, 'email');
    if (!customerName) {
      errors.push(`Fila ${grp.firstRowNum}: falta el nombre del destinatario (nombre_cliente).`);
    }
    if (!customerPhone) {
      errors.push(`Fila ${grp.firstRowNum}: falta el teléfono de contacto (telefono).`);
    }
    if (!customerEmail) {
      errors.push(`Fila ${grp.firstRowNum}: falta el correo electrónico del destinatario (email).`);
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      errors.push(`Fila ${grp.firstRowNum}: el formato de email ("${customerEmail}") no es válido.`);
    }

    // 3. Entrega, courier, sucursal y modalidad de flete
    const shippingMethodHint = getCell(row, 'metodo_envio_raw');
    const sucursalNombre = getCell(row, 'sucursal_nombre');
    const sucursalCodigo = getCell(row, 'sucursal_codigo');
    const tipoEntrega = parseDeliveryTypeCsv(getCell(row, 'tipo_entrega'), sucursalNombre, sucursalCodigo, shippingMethodHint);
    const isWarehousePickup = tipoEntrega === 'retiro';
    const isBranchPickup = tipoEntrega === 'retiro_sucursal';

    const freightResult = parseFreightModeCsv(getCell(row, 'modalidad_flete'), isWarehousePickup, shippingMethodHint);
    if (freightResult.invalid) {
      errors.push(`modalidad_flete inválida ("${freightResult.raw}"). Usa "pagado" o "por_pagar".`);
    }
    const modalidadFlete = freightResult.value;
    const fleteLabel = modalidadFlete === 'por_pagar' ? 'Por Pagar' : 'Pagado';

    const rawCourier = getCell(row, 'courier');
    const normalizedCourier = isWarehousePickup ? null : normalizeCourierCsv(rawCourier);

    const direccionRaw = getCell(row, 'direccion');
    const departamentoVal = getCell(row, 'departamento');
    const comunaVal = getCell(row, 'comuna');
    const regionVal = getCell(row, 'region');
    const notasVal = getCell(row, 'notas');

    if (tipoEntrega === 'despacho') {
      if (!direccionRaw) errors.push(`Fila ${grp.firstRowNum}: falta la dirección (direccion) para despacho a domicilio.`);
      if (!comunaVal) errors.push(`Fila ${grp.firstRowNum}: falta la comuna (comuna) para despacho a domicilio.`);
    } else if (isBranchPickup) {
      if (!sucursalNombre && !sucursalCodigo) {
        errors.push(`Fila ${grp.firstRowNum}: para retiro_sucursal debes indicar sucursal_nombre o sucursal_codigo.`);
      }
      if (!normalizedCourier) {
        warnings.push('No se indicó courier para el retiro en sucursal (se recomienda STARKEN, BLUEX o CHILEXPRESS).');
      }
    }

    // Construir campos de envío compatibles con triggers de BD (sin la palabra "Retiro" en retiro_sucursal!)
    let shippingAddress = '';
    let shippingCity = '';
    let shippingMethodWms = '';
    let wmsOperador = null;
    let wmsAgenda = null;
    let categoriaEntrega = 'DISTRIBUCIÓN';
    let shippingComplement = '';

    if (isWarehousePickup) {
      categoriaEntrega = 'RETIRO';
      shippingAddress = 'Retiro en Punto STOCKA (Avenida Campo de Deportes 405, Ñuñoa)';
      shippingCity = 'Ñuñoa';
      shippingMethodWms = 'Retiro en Punto STOCKA';
      wmsOperador = 'SUCURSAL ÑUÑOA';
      wmsAgenda = 'RETIRO';
      shippingComplement = ['RETIRO EN PUNTO STOCKA', notasVal].filter(Boolean).join(' | ');
    } else if (isBranchPickup) {
      categoriaEntrega = 'DISTRIBUCIÓN';
      const courierTag = normalizedCourier || 'COURIER';
      const branchLabel = [sucursalNombre || 'Sucursal', sucursalCodigo ? `[Cod: ${sucursalCodigo}]` : ''].filter(Boolean).join(' ');
      shippingAddress = `SUCURSAL ${courierTag}: ${branchLabel}${direccionRaw ? ` - ${direccionRaw}` : ''}`;
      shippingCity = comunaVal || 'Santiago';
      shippingMethodWms = `Despacho a Sucursal ${courierTag} - ${branchLabel} (${fleteLabel})`;
      wmsOperador = normalizedCourier || (modalidadFlete === 'por_pagar' ? 'POR PAGAR' : null);
      shippingComplement = [
        `[SUCURSAL ${courierTag}: ${branchLabel}]`,
        `[FLETE: ${fleteLabel.toUpperCase()}]`,
        normalizedCourier ? `[RESPETAR COURIER: ${normalizedCourier}]` : '',
        regionVal,
        notasVal
      ].filter(Boolean).join(' | ');
    } else {
      categoriaEntrega = 'DISTRIBUCIÓN';
      shippingAddress = direccionRaw;
      shippingCity = comunaVal;
      shippingMethodWms = normalizedCourier
        ? `Despacho Domicilio - ${normalizedCourier} (${fleteLabel})`
        : `Despacho Domicilio (${fleteLabel})`;
      wmsOperador = normalizedCourier || (modalidadFlete === 'por_pagar' ? 'POR PAGAR' : null);
      shippingComplement = [
        `[FLETE: ${fleteLabel.toUpperCase()}]`,
        normalizedCourier ? `[RESPETAR COURIER: ${normalizedCourier}]` : '',
        departamentoVal,
        regionVal,
        notasVal
      ].filter(Boolean).join(' | ');
    }

    // Documento tributario
    const docTipoRaw = getCell(row, 'documento_tipo');
    const docRut = getCell(row, 'documento_rut');
    const docRazon = getCell(row, 'documento_razon');
    const docGiro = getCell(row, 'documento_giro');
    const docTipo = (docTipoRaw || (docRut ? 'factura' : 'boleta')).toUpperCase();
    let docText = `[DOC: ${docTipo}]`;
    if (docRut) docText += ` RUT: ${docRut}`;
    if (docRazon) docText += ` Razón: ${docRazon}`;
    if (docGiro) docText += ` Giro: ${docGiro}`;
    if (docText) {
      shippingComplement = shippingComplement ? `${shippingComplement} // ${docText}` : docText;
    }

    // 4. Validar ítems (SKUs contra Catálogo Master y cantidades)
    const consolidatedItemsMap = new Map(); // product_id -> { product, sku, name, quantity, price }
    let calculatedTotal = 0;

    for (const rawIt of grp.rawItems) {
      if (!rawIt.skuRaw) {
        errors.push(`Fila ${rawIt.rowNum}: el campo "sku" está vacío.`);
        continue;
      }
      const parsedQty = Math.round(parseNumberCsv(rawIt.qtyRaw, NaN));
      if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
        errors.push(`Fila ${rawIt.rowNum}: cantidad inválida ("${rawIt.qtyRaw}") para SKU ${rawIt.skuRaw}. Debe ser entero > 0.`);
        continue;
      }

      const skuKey = normSkuKey(rawIt.skuRaw);
      let product = ctx.prodBySku.get(skuKey);
      let effectiveQty = parsedQty;

      // Fallback inteligente: verificar equivalencias SKU
      if (!product && ctx.equivBySku.has(skuKey)) {
        const eq = ctx.equivBySku.get(skuKey);
        const masterProd = ctx.prodBySku.get(normSkuKey(eq.masterSku));
        if (masterProd) {
          product = masterProd;
          effectiveQty = parsedQty * eq.multiplier;
          warnings.push(`SKU "${rawIt.skuRaw}" mapeado automáticamente por equivalencia a "${masterProd.sku}" (x${effectiveQty}).`);
        }
      }

      if (!product) {
        errors.push(`Fila ${rawIt.rowNum}: SKU "${rawIt.skuRaw}" no existe en el Catálogo Master de ${commerce}.`);
        continue;
      }

      const price = Number(product.price) || 0;
      calculatedTotal += price * effectiveQty;

      if (consolidatedItemsMap.has(product.id)) {
        consolidatedItemsMap.get(product.id).quantity += effectiveQty;
      } else {
        consolidatedItemsMap.set(product.id, {
          product,
          product_id: product.id,
          sku: product.sku,
          name: product.name || product.sku,
          quantity: effectiveQty,
          price
        });
      }
    }

    const items = Array.from(consolidatedItemsMap.values());
    if (items.length === 0 && errors.length === 0) {
      errors.push('El pedido no tiene ítems válidos.');
    }

    // 5. Verificar stock disponible acumulado por SKU (considerando desglose de packs)
    const stockIssues = [];
    if (items.length > 0) {
      const requiredPerPhysicalProd = new Map();
      for (const it of items) {
        if (it.product.is_virtual) continue;
        if (it.product.is_pack && ctx.packComponentsMap.has(it.product_id)) {
          for (const comp of ctx.packComponentsMap.get(it.product_id)) {
            const need = comp.quantity * it.quantity;
            requiredPerPhysicalProd.set(
              comp.member_product_id,
              (requiredPerPhysicalProd.get(comp.member_product_id) || 0) + need
            );
          }
        } else {
          requiredPerPhysicalProd.set(
            it.product_id,
            (requiredPerPhysicalProd.get(it.product_id) || 0) + it.quantity
          );
        }
      }

      for (const [pid, reqQty] of requiredPerPhysicalProd.entries()) {
        const prodRef = ctx.prodById.get(pid);
        if (prodRef?.is_virtual) continue;
        const invInfo = ctx.invByProduct.get(pid);
        const totalAvail = invInfo ? invInfo.totalAvailable : 0;
        const alreadyUsedInBatch = batchStockUsage.get(pid) || 0;
        const remainingBeforeOrder = Math.max(0, totalAvail - alreadyUsedInBatch);

        if (reqQty > remainingBeforeOrder) {
          stockIssues.push({
            sku: prodRef?.sku || pid,
            required: reqQty,
            available: remainingBeforeOrder
          });
        }
      }

      // Si no tiene errores duros, descontar de la cuota virtual del lote para detectar quiebres acumulados
      if (errors.length === 0) {
        for (const [pid, reqQty] of requiredPerPhysicalProd.entries()) {
          batchStockUsage.set(pid, (batchStockUsage.get(pid) || 0) + reqQty);
        }
      }
    }

    const explicitTotal = parseNumberCsv(getCell(row, 'total'), NaN);
    const totalValue = Number.isFinite(explicitTotal) && explicitTotal >= 0 ? explicitTotal : calculatedTotal;
    const totalUnits = items.reduce((s, it) => s + it.quantity, 0);

    const apiShippingConfig = {
      tipo_entrega: tipoEntrega,
      modalidad_flete: modalidadFlete,
      courier_solicitado: normalizedCourier,
      respetar_courier: Boolean(normalizedCourier),
      destino_guia: {
        tipo: isBranchPickup ? 'sucursal' : (isWarehousePickup ? 'bodega_stocka' : 'domicilio'),
        direccion: isBranchPickup ? (direccionRaw || shippingAddress) : shippingAddress,
        departamento: tipoEntrega === 'despacho' ? (departamentoVal || null) : null,
        comuna: shippingCity,
        region: regionVal || null,
        sucursal_nombre: isBranchPickup ? (sucursalNombre || null) : null,
        sucursal_codigo: isBranchPickup ? (sucursalCodigo || null) : null
      }
    };

    validatedOrders.push({
      rawOrderNum: grp.rawOrderNum,
      orderNumber: resolvedOrderNumber,
      isAutoGenerated: grp.isAutoGenerated,
      rowNums: grp.rowNums,
      customerName,
      customerPhone,
      customerEmail,
      tipoEntrega,
      modalidadFlete,
      courier: normalizedCourier,
      categoriaEntrega,
      shippingAddress,
      shippingCity,
      shippingComplement,
      shippingMethodWms,
      wmsOperador,
      wmsAgenda,
      notas: notasVal,
      totalValue,
      totalUnits,
      items,
      apiShippingConfig,
      errors,
      warnings,
      stockIssues,
      invByProduct: ctx.invByProduct,
      merchantIdFallback: ctx.merchantIdFromProducts
    });
  }

  return validatedOrders;
}

// =========================================================================
// MOTOR DE CREACIÓN MASIVA EN SUPABASE
// =========================================================================

async function resolveTargetMerchantId(commerce, merchantIdFallback) {
  if (bulkOrdersState.mode === 'client') {
    const { data: userAuth } = await supabase.auth.getUser();
    if (userAuth?.user?.id) return userAuth.user.id;
  }
  if (merchantIdFallback) return merchantIdFallback;

  try {
    const { data: prof } = await supabase
      .from('profiles')
      .select('id')
      .ilike('comercio', `%${commerce}%`)
      .limit(1)
      .maybeSingle();
    if (prof?.id) return prof.id;
  } catch (_) {}

  const { data: userAuth } = await supabase.auth.getUser();
  return userAuth?.user?.id || null;
}

function chooseBestWarehouseForProduct(productId, invByProduct, explicitWarehouseId) {
  if (explicitWarehouseId && explicitWarehouseId !== 'auto') {
    return explicitWarehouseId;
  }
  const info = invByProduct?.get(productId);
  if (info && Array.isArray(info.rows) && info.rows.length > 0) {
    // Priorizar bodega con mayor stock disponible > 0, luego Matriz Ñuñoa, luego primera fila
    const sorted = [...info.rows].sort((a, b) => (b.available - a.available) || (b.quantity - a.quantity));
    if (sorted[0].quantity > 0 || sorted[0].available > 0) {
      return sorted[0].warehouse_id;
    }
    const nunoa = info.rows.find(r => r.warehouse_id === MATRIX_NUNOA_WH_ID);
    if (nunoa) return nunoa.warehouse_id;
    return sorted[0].warehouse_id;
  }
  return MATRIX_NUNOA_WH_ID || DEFAULT_CENTRAL_WH_ID;
}

async function ensureInventoryRowExists(productId, warehouseId, invByProduct) {
  const info = invByProduct?.get(productId);
  const exists = Boolean(info && info.rows.some(r => r.warehouse_id === warehouseId));
  if (exists) return;

  try {
    const { data: existingRow } = await supabase
      .from('inventory')
      .select('id')
      .eq('product_id', productId)
      .eq('warehouse_id', warehouseId)
      .maybeSingle();
    if (!existingRow) {
      await supabase.from('inventory').insert([{
        product_id: productId,
        warehouse_id: warehouseId,
        quantity: 0,
        committed_quantity: 0,
        reserved_quantity: 0
      }]);
    }
  } catch (err) {
    console.warn('[BulkCSV] Aviso asegurando fila inventory:', err?.message || err);
  }
}

async function sendBulkBatchSummaryEmail(commerce, createdOrders, mode) {
  if (!createdOrders || createdOrders.length === 0) return;
  try {
    const BREVO_API_KEY = ['xkeysib', '27c9fbab0935cd3133d9f56db07a69afc87a4edfbc40165dca119dc156ae58e1', 'NIW2n77ElvT27lPo'].join('-');
    const sourceLabel = mode === 'admin' ? 'Panel Admin WMS' : 'Portal Cliente';
    const rowsHtml = createdOrders.slice(0, 50).map(o => `
      <tr style="border-bottom: 1px solid #e2e8f0;">
        <td style="padding: 6px 8px; font-weight: 600;">${escHtml(o.external_order_number)}</td>
        <td style="padding: 6px 8px;">${escHtml(o.customer_name)}</td>
        <td style="padding: 6px 8px;">${escHtml(o.shipping_method)}</td>
        <td style="padding: 6px 8px; text-align: center;">${o.cantidad}</td>
      </tr>
    `).join('');
    const moreNote = createdOrders.length > 50
      ? `<p style="font-size: 12px; color: #64748b;">... y ${createdOrders.length - 50} pedidos adicionales en este lote.</p>`
      : '';

    await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'STOCKA WMS', email: 'hola@stocka.cl' },
        to: [{ email: 'contacto@stocka.cl', name: 'Equipo Operaciones Stocka' }],
        subject: `📦 Carga Masiva CSV: ${createdOrders.length} pedidos creados - ${commerce}`,
        htmlContent: `
          <div style="font-family: sans-serif; max-width: 650px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff; color: #1a202c;">
            <h2 style="color: #2563eb; margin-top: 0;">Carga Masiva de Pedidos (CSV)</h2>
            <p>Se han creado <strong>${createdOrders.length} pedidos</strong> para <strong>${escHtml(commerce)}</strong> desde <strong>${sourceLabel}</strong>.</p>
            <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 12px;">
              <thead>
                <tr style="background: #f8fafc; border-bottom: 2px solid #cbd5e1; text-align: left;">
                  <th style="padding: 8px;">N° Pedido</th>
                  <th style="padding: 8px;">Destinatario</th>
                  <th style="padding: 8px;">Método de Envío</th>
                  <th style="padding: 8px; text-align: center;">Uds.</th>
                </tr>
              </thead>
              <tbody>${rowsHtml}</tbody>
            </table>
            ${moreNote}
          </div>
        `
      })
    });
  } catch (err) {
    console.warn('[BulkCSV] Aviso enviando correo resumen:', err?.message || err);
  }
}

async function executeBulkOrderCreation() {
  if (bulkOrdersState.isImporting) return;

  const commerce = bulkOrdersState.selectedCommerce;
  const eligibleOrders = getEligibleOrdersForImport();
  if (eligibleOrders.length === 0) {
    window.Swal?.fire('Sin pedidos válidos', 'No hay pedidos listos para importar. Revisa los errores o habilita la opción de stock insuficiente si corresponde.', 'warning');
    return;
  }

  // Verificar pausa por facturación en modo cliente antes de insertar
  if (bulkOrdersState.mode === 'client' && typeof window.checkIsCommercePaused === 'function') {
    const isPaused = await window.checkIsCommercePaused(commerce);
    if (isPaused) {
      window.Swal?.fire('Servicio pausado', 'No es posible crear pedidos porque el comercio tiene su servicio pausado por facturación.', 'error');
      return;
    }
  }

  bulkOrdersState.isImporting = true;
  const btnConfirm = document.getElementById('bulk-csv-btn-confirm');
  const progressBox = document.getElementById('bulk-csv-progress-box');
  const progressBar = document.getElementById('bulk-csv-progress-bar');
  const progressLabel = document.getElementById('bulk-csv-progress-label');

  if (btnConfirm) {
    btnConfirm.disabled = true;
    btnConfirm.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Creando pedidos...';
  }
  if (progressBox) progressBox.style.display = 'block';

  const creatorMeta = bulkOrdersState.mode === 'admin'
    ? (typeof window.getCurrentWmsUserCreatorMeta === 'function'
        ? await window.getCurrentWmsUserCreatorMeta('Carga Masiva CSV · Panel Admin WMS')
        : {
            created_by_email: window.currentAdminProfile?.email || window.currentAdminUser?.email || 'admin@stocka.cl',
            created_by_name: window.currentAdminProfile?.full_name || 'Administrador WMS',
            created_by_role: 'admin',
            created_from: 'Carga Masiva CSV · Panel Admin WMS'
          })
    : (typeof window.getCurrentClientUserCreatorMeta === 'function'
        ? window.getCurrentClientUserCreatorMeta('Carga Masiva CSV · Portal Cliente')
        : {
            created_by_email: window.currentUserProfile?.email || null,
            created_by_name: window.currentUserProfile?.full_name || commerce,
            created_by_role: 'client',
            created_from: 'Carga Masiva CSV · Portal Cliente'
          });

  const merchantId = await resolveTargetMerchantId(commerce, eligibleOrders[0]?.merchantIdFallback);
  const createdOrders = [];
  const failedOrders = [];

  for (let i = 0; i < eligibleOrders.length; i++) {
    const ord = eligibleOrders[i];
    const pct = Math.round(((i + 1) / eligibleOrders.length) * 100);
    if (progressBar) progressBar.style.width = `${pct}%`;
    if (progressLabel) progressLabel.textContent = `Creando pedido ${i + 1} de ${eligibleOrders.length}: ${ord.orderNumber}...`;

    try {
      const flatSkus = ord.items.map(it => it.sku).join(', ');
      const flatNames = ord.items.map(it => it.name).join(', ');

      const rawShopifyData = {
        manual_order: true,
        csv_bulk_import: true,
        csv_file_name: bulkOrdersState.fileName || null,
        ...(ord.notas ? { note: ord.notas, notes: ord.notas, customer_note: ord.notas } : {}),
        api_shipping_config: ord.apiShippingConfig,
        ...creatorMeta
      };

      const orderPayload = {
        merchant_id: merchantId,
        comercio: commerce,
        external_order_number: ord.orderNumber,
        origen: 'Manual',
        external_platform: 'Manual',
        payment_status: 'pagado',
        status: 'para procesar',
        estado_wms: 'En procesamiento',
        total_value: ord.totalValue,
        cantidad: ord.totalUnits,
        sku: flatSkus,
        item: flatNames,
        customer_name: ord.customerName,
        customer_email: ord.customerEmail,
        customer_phone: ord.customerPhone,
        shipping_address: ord.shippingAddress,
        shipping_city: ord.shippingCity,
        shipping_complement: ord.shippingComplement || null,
        shipping_method: ord.shippingMethodWms,
        operador: ord.wmsOperador,
        agenda: ord.wmsAgenda,
        categoria_entrega: ord.categoriaEntrega,
        ...(ord.categoriaEntrega === 'RETIRO' ? { sucursal_pickeo: 'Sucursal Ñuñoa' } : {}),
        raw_shopify_data: rawShopifyData
      };

      const { data: insertedOrder, error: insErr } = await supabase
        .from('orders')
        .insert([orderPayload])
        .select('*')
        .single();

      if (insErr || !insertedOrder) {
        throw new Error(insErr?.message || 'Error al insertar orden en base de datos.');
      }

      // Insertar order_items en la mejor bodega
      const itemsToInsert = [];
      for (const it of ord.items) {
        const targetWh = chooseBestWarehouseForProduct(
          it.product_id,
          ord.invByProduct,
          bulkOrdersState.selectedWarehouseId
        );
        await ensureInventoryRowExists(it.product_id, targetWh, ord.invByProduct);
        itemsToInsert.push({
          order_id: insertedOrder.id,
          product_id: it.product_id,
          warehouse_id: targetWh,
          quantity: it.quantity
        });
      }

      const { error: itemsErr } = await supabase
        .from('order_items')
        .insert(itemsToInsert);

      if (itemsErr) {
        // Limpiar cabecera huérfana si fallan los ítems
        await supabase.from('orders').delete().eq('id', insertedOrder.id);
        throw new Error(`Error insertando ítems: ${itemsErr.message}`);
      }

      createdOrders.push(insertedOrder);

      // Si estamos en Admin, inyectar en caché en memoria inmediatamente
      if (bulkOrdersState.mode === 'admin' && typeof window.upsertWmsLoadedOrder === 'function') {
        window.upsertWmsLoadedOrder(insertedOrder, { prepend: true });
      }
    } catch (err) {
      failedOrders.push({
        orderNumber: ord.orderNumber,
        reason: err?.message || String(err)
      });
    }
  }

  bulkOrdersState.isImporting = false;
  if (progressBox) progressBox.style.display = 'none';

  // Notificación consolidada asíncrona a Operaciones
  if (createdOrders.length > 0) {
    sendBulkBatchSummaryEmail(commerce, createdOrders, bulkOrdersState.mode);
  }

  // Refrescar tabla de pedidos en la vista activa
  if (createdOrders.length > 0) {
    try {
      if (bulkOrdersState.mode === 'client' && typeof window.renderOrders === 'function') {
        window.renderOrders();
      } else if (bulkOrdersState.mode === 'admin') {
        if (typeof window.refreshWmsOrders === 'function') {
          window.refreshWmsOrders(null, 'filtered');
        } else if (typeof window.renderOrdersTable === 'function') {
          window.renderOrdersTable();
        }
      }
    } catch (refErr) {
      console.warn('[BulkCSV] Aviso refrescando lista de pedidos:', refErr);
    }
  }

  // Mostrar resumen final
  if (failedOrders.length === 0) {
    closeBulkOrdersCsvModal();
    if (window.Swal) {
      window.Swal.fire({
        icon: 'success',
        title: `¡${createdOrders.length} ${createdOrders.length === 1 ? 'pedido creado' : 'pedidos creados'}!`,
        html: `Los pedidos para <strong>${escHtml(commerce)}</strong> fueron cargados en estado <strong>En procesamiento</strong> con su inventario comprometido.`,
        confirmButtonColor: '#2563eb'
      });
    } else {
      alert(`¡${createdOrders.length} pedidos creados con éxito!`);
    }
  } else {
    const errListHtml = failedOrders
      .slice(0, 15)
      .map(f => `<li style="margin-bottom:4px;"><strong>${escHtml(f.orderNumber)}</strong>: ${escHtml(f.reason)}</li>`)
      .join('');
    if (window.Swal) {
      window.Swal.fire({
        icon: createdOrders.length > 0 ? 'warning' : 'error',
        title: `Importación finalizada con observaciones`,
        html: `
          <div style="text-align:left; font-size:0.9rem;">
            <p><strong>Creados exitosamente:</strong> ${createdOrders.length}</p>
            <p><strong>Con error:</strong> ${failedOrders.length}</p>
            <ul style="margin-top:8px; max-height:180px; overflow-y:auto; padding-left:18px; color:#b91c1c;">
              ${errListHtml}
            </ul>
          </div>
        `,
        confirmButtonColor: '#2563eb'
      });
    }
    if (createdOrders.length > 0) closeBulkOrdersCsvModal();
    else renderPreviewSection();
  }
}

function getEligibleOrdersForImport() {
  return bulkOrdersState.groupedOrders.filter(o => {
    if (o.errors.length > 0) return false;
    if (o.stockIssues.length > 0 && !bulkOrdersState.allowBackorder) return false;
    return true;
  });
}

// =========================================================================
// INTERFAZ DE MODAL (COMPATIBLE CON TEMA CLARO / OSCURO DE STOCKA WMS)
// =========================================================================

function ensureModalDom() {
  let modal = document.getElementById(MODAL_ID);
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = MODAL_ID;
  modal.className = 'modal-overlay';
  modal.style.zIndex = '2500';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 1100px; width: 95vw; max-height: 92vh; display: flex; flex-direction: column; padding: 0; overflow: hidden; background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-lg);">
      <!-- Header -->
      <div class="modal-header" style="padding: 1rem 1.4rem; border-bottom: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center; background: var(--color-surface);">
        <div style="display: flex; align-items: center; gap: 0.65rem;">
          <div style="width: 38px; height: 38px; border-radius: 10px; background: rgba(37, 99, 235, 0.12); color: #2563eb; display: flex; align-items: center; justify-content: center; font-size: 1.25rem;">
            <i class="ri-file-upload-line"></i>
          </div>
          <div>
            <h3 style="margin: 0; font-size: 1.08rem; font-weight: 700; color: var(--color-text-main);">Carga Masiva de Pedidos (CSV / Excel)</h3>
            <p style="margin: 0; font-size: 0.78rem; color: var(--color-text-muted);">Sube múltiples pedidos en una planilla con soporte para flete Pagado/Por Pagar, courier y retiro en sucursal.</p>
          </div>
        </div>
        <button type="button" class="modal-close" id="bulk-csv-btn-close-x" style="font-size: 1.45rem; background: transparent; border: none; color: var(--color-text-muted); cursor: pointer;">&times;</button>
      </div>

      <!-- Body -->
      <div class="modal-body" style="padding: 1.15rem 1.4rem; overflow-y: auto; flex: 1; display: flex; flex-direction: column; gap: 1rem;">

        <!-- Fila 1: Selector de comercio, bodega (solo admin) y plantillas -->
        <div style="display: flex; flex-wrap: wrap; gap: 0.85rem; align-items: flex-end; justify-content: space-between; background: var(--color-bg); border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: 0.85rem 1rem;">
          <div style="display: flex; flex-wrap: wrap; gap: 0.85rem; align-items: flex-end; flex: 1; min-width: 260px;">
            <div style="min-width: 210px; flex: 1;">
              <label style="display: block; font-size: 0.76rem; font-weight: 700; color: var(--color-text-muted); margin-bottom: 0.25rem; text-transform: uppercase;">Comercio</label>
              <select id="bulk-csv-commerce-select" class="form-input" style="width: 100%; padding: 0.45rem 0.65rem; font-size: 0.86rem;"></select>
            </div>
            <div id="bulk-csv-warehouse-wrap" style="min-width: 200px; flex: 1; display: none;">
              <label style="display: block; font-size: 0.76rem; font-weight: 700; color: var(--color-text-muted); margin-bottom: 0.25rem; text-transform: uppercase;">Bodega de Stock</label>
              <select id="bulk-csv-warehouse-select" class="form-input" style="width: 100%; padding: 0.45rem 0.65rem; font-size: 0.86rem;">
                <option value="auto">Automática (mayor disponibilidad)</option>
              </select>
            </div>
          </div>

          <div style="display: flex; gap: 0.5rem; flex-wrap: wrap;">
            <button type="button" id="bulk-csv-dl-csv" class="btn btn-outline btn-sm" style="display: inline-flex; align-items: center; gap: 0.35rem; font-weight: 600; font-size: 0.8rem; padding: 0.45rem 0.75rem;">
              <i class="ri-file-text-line" style="color: #2563eb;"></i> Plantilla CSV
            </button>
            <button type="button" id="bulk-csv-dl-xlsx" class="btn btn-outline btn-sm" style="display: inline-flex; align-items: center; gap: 0.35rem; font-weight: 600; font-size: 0.8rem; padding: 0.45rem 0.75rem; border-color: #107c41; color: #107c41;">
              <i class="ri-file-excel-2-line"></i> Plantilla Excel + Guía
            </button>
          </div>
        </div>

        <!-- Fila 2: Dropzone -->
        <div id="bulk-csv-dropzone" style="border: 2px dashed var(--color-border); border-radius: var(--radius-md); padding: 1.45rem 1rem; text-align: center; cursor: pointer; background: var(--color-bg); transition: all 0.2s;">
          <i class="ri-upload-cloud-2-line" style="font-size: 2.3rem; color: #2563eb; display: block; margin-bottom: 0.3rem;"></i>
          <div id="bulk-csv-dropzone-title" style="font-size: 0.94rem; font-weight: 700; color: var(--color-text-main);">Haz clic o arrastra aquí tu archivo .CSV o .XLSX</div>
          <div id="bulk-csv-dropzone-sub" style="font-size: 0.78rem; color: var(--color-text-muted); margin-top: 0.2rem;">
            Soporta separador coma (,) o punto y coma (;). Filas con el mismo <code>numero_pedido</code> se agrupan en un solo pedido.
          </div>
          <input type="file" id="bulk-csv-file-input" accept=".csv,.xlsx,.xls" style="display: none;">
        </div>

        <!-- Opciones de validación -->
        <div style="display: flex; flex-wrap: wrap; gap: 1.25rem; align-items: center; font-size: 0.82rem; color: var(--color-text-main);">
          <label style="display: inline-flex; align-items: center; gap: 0.45rem; cursor: pointer;">
            <input type="checkbox" id="bulk-csv-allow-backorder" style="cursor: pointer;">
            <span>Permitir pedidos con stock insuficiente (<strong>preventa / backorder</strong>)</span>
          </label>
          <label style="display: inline-flex; align-items: center; gap: 0.45rem; cursor: pointer;">
            <input type="checkbox" id="bulk-csv-apply-prefix" style="cursor: pointer;">
            <span>Anteponer sigla del comercio al <code>numero_pedido</code> si no la incluye</span>
          </label>
        </div>

        <!-- Barra de progreso -->
        <div id="bulk-csv-progress-box" style="display: none; background: rgba(37, 99, 235, 0.08); border: 1px solid rgba(37, 99, 235, 0.25); border-radius: var(--radius-md); padding: 0.75rem 1rem;">
          <div id="bulk-csv-progress-label" style="font-size: 0.82rem; font-weight: 600; color: #2563eb; margin-bottom: 0.4rem;">Procesando...</div>
          <div style="width: 100%; height: 8px; background: rgba(37, 99, 235, 0.15); border-radius: 999px; overflow: hidden;">
            <div id="bulk-csv-progress-bar" style="width: 0%; height: 100%; background: #2563eb; transition: width 0.2s;"></div>
          </div>
        </div>

        <!-- Contenedor de errores / vista previa -->
        <div id="bulk-csv-alert-box" style="display: none;"></div>
        <div id="bulk-csv-preview-wrap" style="display: none;"></div>
      </div>

      <!-- Footer -->
      <div class="modal-footer" style="padding: 0.85rem 1.4rem; border-top: 1px solid var(--color-border); display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; background: var(--color-surface);">
        <div id="bulk-csv-footer-summary" style="font-size: 0.8rem; color: var(--color-text-muted);">
          Sube un archivo para previsualizar y validar tus pedidos antes de crearlos.
        </div>
        <div style="display: flex; gap: 0.6rem;">
          <button type="button" class="btn btn-outline" id="bulk-csv-btn-cancel">Cerrar</button>
          <button type="button" class="btn btn-primary" id="bulk-csv-btn-confirm" disabled style="display: inline-flex; align-items: center; gap: 0.4rem;">
            <i class="ri-check-double-line"></i> Confirmar e Importar
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  bindModalEvents(modal);
  return modal;
}

function bindModalEvents(modal) {
  modal.querySelector('#bulk-csv-btn-close-x').addEventListener('click', closeBulkOrdersCsvModal);
  modal.querySelector('#bulk-csv-btn-cancel').addEventListener('click', closeBulkOrdersCsvModal);
  modal.querySelector('#bulk-csv-dl-csv').addEventListener('click', downloadBulkOrdersTemplateCsv);
  modal.querySelector('#bulk-csv-dl-xlsx').addEventListener('click', downloadBulkOrdersTemplateExcel);
  modal.querySelector('#bulk-csv-btn-confirm').addEventListener('click', executeBulkOrderCreation);

  const dropzone = modal.querySelector('#bulk-csv-dropzone');
  const fileInput = modal.querySelector('#bulk-csv-file-input');

  dropzone.addEventListener('click', () => {
    if (!bulkOrdersState.isImporting) fileInput.click();
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = '#2563eb';
    dropzone.style.background = 'rgba(37, 99, 235, 0.05)';
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.style.borderColor = 'var(--color-border)';
    dropzone.style.background = 'var(--color-bg)';
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.style.borderColor = 'var(--color-border)';
    dropzone.style.background = 'var(--color-bg)';
    const file = e.dataTransfer?.files?.[0];
    if (file) handleFileSelected(file);
  });

  fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) handleFileSelected(file);
    fileInput.value = '';
  });

  modal.querySelector('#bulk-csv-commerce-select').addEventListener('change', (e) => {
    bulkOrdersState.selectedCommerce = e.target.value;
    if (bulkOrdersState._lastFile) {
      handleFileSelected(bulkOrdersState._lastFile);
    }
  });

  modal.querySelector('#bulk-csv-warehouse-select').addEventListener('change', (e) => {
    bulkOrdersState.selectedWarehouseId = e.target.value;
  });

  modal.querySelector('#bulk-csv-allow-backorder').addEventListener('change', (e) => {
    bulkOrdersState.allowBackorder = e.target.checked;
    if (bulkOrdersState.groupedOrders.length > 0) renderPreviewSection();
  });

  modal.querySelector('#bulk-csv-apply-prefix').addEventListener('change', (e) => {
    bulkOrdersState.applyCommercePrefix = e.target.checked;
    if (bulkOrdersState._lastFile) {
      handleFileSelected(bulkOrdersState._lastFile);
    }
  });
}

async function handleFileSelected(file) {
  bulkOrdersState._lastFile = file;
  bulkOrdersState.fileName = file.name;

  const alertBox = document.getElementById('bulk-csv-alert-box');
  const previewWrap = document.getElementById('bulk-csv-preview-wrap');
  const dzTitle = document.getElementById('bulk-csv-dropzone-title');
  const btnConfirm = document.getElementById('bulk-csv-btn-confirm');

  if (alertBox) alertBox.style.display = 'none';
  if (dzTitle) dzTitle.innerHTML = `<i class="ri-loader-4-line ri-spin"></i> Analizando "${escHtml(file.name)}" contra Catálogo Master y BD...`;
  if (btnConfirm) btnConfirm.disabled = true;

  try {
    const validatedOrders = await parseAndValidateFile(file);
    bulkOrdersState.groupedOrders = validatedOrders;
    if (dzTitle) dzTitle.innerHTML = `<i class="ri-file-check-line" style="color:#16a34a;"></i> Archivo cargado: <strong>${escHtml(file.name)}</strong> (${bulkOrdersState.parsedRowsCount} filas → ${validatedOrders.length} pedidos)`;
    renderPreviewSection();
  } catch (err) {
    bulkOrdersState.groupedOrders = [];
    if (dzTitle) dzTitle.textContent = 'Haz clic o arrastra aquí tu archivo .CSV o .XLSX';
    if (previewWrap) previewWrap.style.display = 'none';
    if (alertBox) {
      alertBox.style.display = 'block';
      alertBox.innerHTML = `
        <div style="padding: 0.75rem 1rem; border-radius: var(--radius-md); background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3); color: #dc2626; font-size: 0.85rem;">
          <strong>Error leyendo el archivo:</strong> ${escHtml(err?.message || err)}
        </div>
      `;
    }
    updateFooterButtons();
  }
}

function renderPreviewSection() {
  const previewWrap = document.getElementById('bulk-csv-preview-wrap');
  if (!previewWrap) return;

  const orders = bulkOrdersState.groupedOrders;
  if (!orders || orders.length === 0) {
    previewWrap.style.display = 'none';
    updateFooterButtons();
    return;
  }

  const eligible = getEligibleOrdersForImport();
  const hardErrors = orders.filter(o => o.errors.length > 0);
  const stockBlocked = orders.filter(o => o.errors.length === 0 && o.stockIssues.length > 0 && !bulkOrdersState.allowBackorder);
  const stockBackorderAllowed = orders.filter(o => o.errors.length === 0 && o.stockIssues.length > 0 && bulkOrdersState.allowBackorder);

  const rowsHtml = orders.map(o => {
    const hasHardErr = o.errors.length > 0;
    const hasStockWarn = o.stockIssues.length > 0;
    const isBlockedByStock = !hasHardErr && hasStockWarn && !bulkOrdersState.allowBackorder;

    let statusBadge = '<span style="background: rgba(16,185,129,0.12); color:#059669; padding: 2px 7px; border-radius: 999px; font-weight:700; font-size:0.72rem;">Listo</span>';
    let rowBg = '';
    if (hasHardErr) {
      statusBadge = '<span style="background: rgba(239,68,68,0.12); color:#dc2626; padding: 2px 7px; border-radius: 999px; font-weight:700; font-size:0.72rem;">Error</span>';
      rowBg = 'background: rgba(239,68,68,0.04);';
    } else if (isBlockedByStock) {
      statusBadge = '<span style="background: rgba(245,158,11,0.15); color:#b45309; padding: 2px 7px; border-radius: 999px; font-weight:700; font-size:0.72rem;">Sin Stock</span>';
      rowBg = 'background: rgba(245,158,11,0.05);';
    } else if (hasStockWarn) {
      statusBadge = '<span style="background: rgba(59,130,246,0.14); color:#1d4ed8; padding: 2px 7px; border-radius: 999px; font-weight:700; font-size:0.72rem;">Preventa</span>';
    }

    const fleteBadge = o.modalidadFlete === 'por_pagar'
      ? '<span style="background: rgba(245,158,11,0.15); color:#b45309; padding: 1px 6px; border-radius: 4px; font-weight:700; font-size:0.7rem;">Por Pagar</span>'
      : (o.modalidadFlete === 'no_aplica'
        ? '<span style="background: rgba(100,116,139,0.15); color:#475569; padding: 1px 6px; border-radius: 4px; font-weight:600; font-size:0.7rem;">Retiro Bodega</span>'
        : '<span style="background: rgba(16,185,129,0.12); color:#059669; padding: 1px 6px; border-radius: 4px; font-weight:700; font-size:0.7rem;">Pagado</span>');

    const tipoLabel = o.tipoEntrega === 'retiro_sucursal'
      ? 'Sucursal Courier'
      : (o.tipoEntrega === 'retiro' ? 'Punto Stocka' : 'Domicilio');

    const itemsSummary = o.items.map(it => `<code>${escHtml(it.sku)}</code> ×${it.quantity}`).join(', ') || '—';

    const detailMsgs = [];
    o.errors.forEach(e => detailMsgs.push(`<div style="color:#dc2626;">• ${escHtml(e)}</div>`));
    o.stockIssues.forEach(s => detailMsgs.push(`<div style="color:${isBlockedByStock ? '#b45309' : '#1d4ed8'};">• Stock ${escHtml(s.sku)}: disp. ${s.available} / req. ${s.required}</div>`));
    o.warnings.forEach(w => detailMsgs.push(`<div style="color:#64748b;">• ${escHtml(w)}</div>`));

    return `
      <tr style="${rowBg} border-bottom: 1px solid var(--color-border); font-size: 0.78rem;">
        <td style="padding: 0.5rem 0.6rem; font-weight: 700; white-space: nowrap;">${escHtml(o.orderNumber)}</td>
        <td style="padding: 0.5rem 0.6rem;">${escHtml(o.customerName || '—')}<div style="font-size:0.7rem; color:var(--color-text-muted);">${escHtml(o.shippingCity || '')}</div></td>
        <td style="padding: 0.5rem 0.6rem;">
          <div style="font-weight: 600;">${tipoLabel}${o.courier ? ` · ${escHtml(o.courier)}` : ''}</div>
          <div style="margin-top: 2px;">${fleteBadge}</div>
        </td>
        <td style="padding: 0.5rem 0.6rem; max-width: 210px; overflow: hidden; text-overflow: ellipsis;">${escHtml(o.shippingAddress || '—')}</td>
        <td style="padding: 0.5rem 0.6rem;">${itemsSummary} <span style="color:var(--color-text-muted);">(${o.totalUnits} u.)</span></td>
        <td style="padding: 0.5rem 0.6rem; text-align: center;">${statusBadge}</td>
        <td style="padding: 0.5rem 0.6rem; font-size: 0.73rem; line-height: 1.35;">${detailMsgs.length ? detailMsgs.join('') : '<span style="color:#059669;">Validado OK</span>'}</td>
      </tr>
    `;
  }).join('');

  previewWrap.style.display = 'block';
  previewWrap.innerHTML = `
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 0.65rem; margin-bottom: 0.75rem;">
      <div style="padding: 0.6rem 0.8rem; border-radius: var(--radius-md); border: 1px solid var(--color-border); background: var(--color-bg); text-align: center;">
        <div style="font-size: 0.68rem; font-weight: 700; text-transform: uppercase; color: var(--color-text-muted);">Pedidos en Archivo</div>
        <div style="font-size: 1.3rem; font-weight: 800; color: var(--color-text-main);">${orders.length}</div>
      </div>
      <div style="padding: 0.6rem 0.8rem; border-radius: var(--radius-md); border: 1px solid rgba(16,185,129,0.35); background: rgba(16,185,129,0.06); text-align: center;">
        <div style="font-size: 0.68rem; font-weight: 700; text-transform: uppercase; color: #059669;">Listos para Crear</div>
        <div style="font-size: 1.3rem; font-weight: 800; color: #059669;">${eligible.length}</div>
      </div>
      <div style="padding: 0.6rem 0.8rem; border-radius: var(--radius-md); border: 1px solid rgba(245,158,11,0.35); background: rgba(245,158,11,0.06); text-align: center;">
        <div style="font-size: 0.68rem; font-weight: 700; text-transform: uppercase; color: #b45309;">Avisos de Stock</div>
        <div style="font-size: 1.3rem; font-weight: 800; color: #b45309;">${stockBlocked.length + stockBackorderAllowed.length}</div>
      </div>
      <div style="padding: 0.6rem 0.8rem; border-radius: var(--radius-md); border: 1px solid rgba(239,68,68,0.35); background: rgba(239,68,68,0.06); text-align: center;">
        <div style="font-size: 0.68rem; font-weight: 700; text-transform: uppercase; color: #dc2626;">Con Errores</div>
        <div style="font-size: 1.3rem; font-weight: 800; color: #dc2626;">${hardErrors.length}</div>
      </div>
    </div>

    <div style="max-height: 310px; overflow: auto; border: 1px solid var(--color-border); border-radius: var(--radius-md);">
      <table style="width: 100%; border-collapse: collapse; text-align: left;">
        <thead style="position: sticky; top: 0; background: var(--color-surface); z-index: 2; border-bottom: 2px solid var(--color-border); font-size: 0.72rem; text-transform: uppercase; color: var(--color-text-muted);">
          <tr>
            <th style="padding: 0.55rem 0.6rem;">N° Pedido</th>
            <th style="padding: 0.55rem 0.6rem;">Cliente</th>
            <th style="padding: 0.55rem 0.6rem;">Envío / Flete</th>
            <th style="padding: 0.55rem 0.6rem;">Destino</th>
            <th style="padding: 0.55rem 0.6rem;">SKUs</th>
            <th style="padding: 0.55rem 0.6rem; text-align: center;">Estado</th>
            <th style="padding: 0.55rem 0.6rem;">Detalle Validación</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;

  updateFooterButtons();
}

function updateFooterButtons() {
  const btnConfirm = document.getElementById('bulk-csv-btn-confirm');
  const footerSummary = document.getElementById('bulk-csv-footer-summary');
  const eligible = getEligibleOrdersForImport();
  const total = bulkOrdersState.groupedOrders.length;

  if (btnConfirm) {
    btnConfirm.disabled = eligible.length === 0 || bulkOrdersState.isImporting;
    btnConfirm.innerHTML = eligible.length > 0
      ? `<i class="ri-check-double-line"></i> Crear ${eligible.length} ${eligible.length === 1 ? 'Pedido' : 'Pedidos'}`
      : '<i class="ri-check-double-line"></i> Confirmar e Importar';
  }
  if (footerSummary) {
    if (total === 0) {
      footerSummary.textContent = 'Sube un archivo para previsualizar y validar tus pedidos antes de crearlos.';
    } else if (eligible.length === total) {
      footerSummary.innerHTML = `<span style="color:#059669; font-weight:600;">Todos los pedidos (${eligible.length}) pasaron la validación y están listos para importarse.</span>`;
    } else {
      footerSummary.innerHTML = `Se importarán únicamente los <strong>${eligible.length}</strong> pedidos válidos (los ${total - eligible.length} restantes serán omitidos).`;
    }
  }
}

// =========================================================================
// APERTURA Y CIERRE DEL MODAL (CLIENTE Y ADMIN)
// =========================================================================

export async function openBulkOrdersCsvModal(mode = 'client') {
  bulkOrdersState.mode = mode === 'admin' ? 'admin' : 'client';
  bulkOrdersState.groupedOrders = [];
  bulkOrdersState.parsedRowsCount = 0;
  bulkOrdersState.fileName = '';
  bulkOrdersState._lastFile = null;
  bulkOrdersState.isImporting = false;
  bulkOrdersState.selectedWarehouseId = 'auto';

  // Validaciones de acceso en modo cliente
  if (bulkOrdersState.mode === 'client') {
    if (window.currentUserProfile?.role === 'observer') {
      alert('Acceso denegado: El rol de Observador no permite crear pedidos.');
      return;
    }
    const rawCompanies = String(window.currentCompany || window.currentUserProfile?.comercio || '')
      .split(',')
      .map(c => c.trim())
      .filter(Boolean);
    const deactivatedSet = new Set((window.deactivatedComercios || []).map(c => c.trim().toLowerCase()));
    const activeCompanies = rawCompanies.filter(c => !deactivatedSet.has(c.toLowerCase()));

    if (rawCompanies.length > 0 && activeCompanies.length === 0) {
      alert('Modo Solo Lectura: Tu comercio se encuentra desactivado y no puede crear nuevos pedidos.');
      return;
    }

    let availableCompanies = activeCompanies;
    if (activeCompanies.length > 0 && typeof window.checkIsCommercePaused === 'function') {
      const checks = await Promise.all(
        activeCompanies.map(async c => ({ commerce: c, paused: await window.checkIsCommercePaused(c) }))
      );
      availableCompanies = checks.filter(x => !x.paused).map(x => x.commerce);
      if (availableCompanies.length === 0) {
        alert('La creación de pedidos se encuentra bloqueada debido a que el comercio tiene su servicio pausado por facturación.');
        return;
      }
    }
    bulkOrdersState.availableCommerces = availableCompanies.length > 0 ? availableCompanies : rawCompanies;
  } else {
    // Modo Admin: cargar todos los comercios activos
    try {
      const { data: coms } = await supabase.from('v_comercios_config').select('nombre').order('nombre');
      const inactiveSet = typeof window.fetchInactiveMerchantsSet === 'function'
        ? await window.fetchInactiveMerchantsSet()
        : new Set();
      bulkOrdersState.availableCommerces = (coms || [])
        .map(c => c.nombre)
        .filter(n => n && !inactiveSet.has(n.trim().toUpperCase()));
    } catch (_) {
      bulkOrdersState.availableCommerces = [];
    }
  }

  const modal = ensureModalDom();
  const commerceSelect = modal.querySelector('#bulk-csv-commerce-select');
  const whWrap = modal.querySelector('#bulk-csv-warehouse-wrap');
  const whSelect = modal.querySelector('#bulk-csv-warehouse-select');
  const dzTitle = modal.querySelector('#bulk-csv-dropzone-title');
  const alertBox = modal.querySelector('#bulk-csv-alert-box');
  const previewWrap = modal.querySelector('#bulk-csv-preview-wrap');
  const backorderChk = modal.querySelector('#bulk-csv-allow-backorder');
  const prefixChk = modal.querySelector('#bulk-csv-apply-prefix');

  if (dzTitle) dzTitle.textContent = 'Haz clic o arrastra aquí tu archivo .CSV o .XLSX';
  if (alertBox) alertBox.style.display = 'none';
  if (previewWrap) previewWrap.style.display = 'none';
  if (backorderChk) {
    bulkOrdersState.allowBackorder = bulkOrdersState.mode === 'admin';
    backorderChk.checked = bulkOrdersState.allowBackorder;
  }
  if (prefixChk) {
    bulkOrdersState.applyCommercePrefix = false;
    prefixChk.checked = false;
  }

  // Poblar selector de comercios
  if (bulkOrdersState.availableCommerces.length > 0) {
    commerceSelect.innerHTML = bulkOrdersState.availableCommerces
      .map(c => `<option value="${escHtml(c)}">${escHtml(c)}</option>`)
      .join('');
    const preFilter = bulkOrdersState.mode === 'admin'
      ? document.getElementById('filter-commerce')?.value
      : document.getElementById('filter-client-commerce')?.value;
    if (preFilter && bulkOrdersState.availableCommerces.includes(preFilter)) {
      commerceSelect.value = preFilter;
    }
    bulkOrdersState.selectedCommerce = commerceSelect.value;
    commerceSelect.disabled = bulkOrdersState.mode === 'client' && bulkOrdersState.availableCommerces.length === 1;
  } else {
    commerceSelect.innerHTML = '<option value="">Sin comercios disponibles</option>';
    bulkOrdersState.selectedCommerce = '';
  }

  // Selector de bodega (visible en Admin)
  if (bulkOrdersState.mode === 'admin') {
    whWrap.style.display = 'block';
    try {
      const { data: whs } = await supabase.from('warehouses').select('id, name').order('name');
      whSelect.innerHTML = '<option value="auto">Automática (mayor disponibilidad)</option>' +
        (whs || []).map(w => `<option value="${escHtml(w.id)}">${escHtml(w.name)}</option>`).join('');
    } catch (_) {}
  } else {
    whWrap.style.display = 'none';
  }

  updateFooterButtons();
  modal.classList.add('active');
}

export function closeBulkOrdersCsvModal() {
  if (bulkOrdersState.isImporting) return;
  const modal = document.getElementById(MODAL_ID);
  if (modal) modal.classList.remove('active');
}

// Exponer globalmente para uso desde HTML/botones en Admin y Portal Cliente
window.openBulkOrdersCsvModal = openBulkOrdersCsvModal;
window.closeBulkOrdersCsvModal = closeBulkOrdersCsvModal;
window.downloadBulkOrdersTemplateCsv = downloadBulkOrdersTemplateCsv;
window.downloadBulkOrdersTemplateExcel = downloadBulkOrdersTemplateExcel;
