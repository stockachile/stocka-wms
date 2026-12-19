/**
 * WMS STOCKA - Módulo de Verificación Inteligente de Direcciones (Fase 1 + Fase 2)
 *
 * Capa 1: Motor determinístico instantáneo ($0) en frontend:
 *   - Sin numeración, solo números, teléfono/RUT en calle, dirección en complemento,
 *     número en complemento, complemento en dirección, texto basura y comuna inválida.
 * Capa 2 + 3: Edge Function `validate-address` (Gemini 2.5 Flash / OpenAI + Google Maps Geocoding + caché Supabase).
 * UI + Compuertas:
 *   - Badges filtrables, banners de alerta y sugerencias en 1 clic.
 *   - Modal interactivo de inspección/corrección con análisis IA + Mapa.
 *   - Compuerta de bloqueo/corrección inline antes de emitir etiquetas (Stocka PDF/ZPL, Alpha/LightData).
 */

import { supabase } from './supabase.js';

const SUPABASE_FUNCTIONS_BASE = 'https://ejtjfaucnxbikrwjwwdu.supabase.co/functions/v1';

// Caché en memoria indexado por firma de dirección para respuesta O(1) durante la sesión
window._wmsAddressValidationCache = window._wmsAddressValidationCache || new Map();

// Catálogo base de comunas oficiales de Chile (para funcionar tanto en admin.html como en dashboard.html)
const FALLBACK_CHILE_COMMUNES_SET = new Set([
  'algarrobo','alhue','alto biobio','alto del carmen','alto hospicio','ancud','andacollo','angol','antartica','antofagasta','antuco','arauco','arica','aysen','buin','bulnes','cabildo','cabo de hornos','cabrero','calama','calbuco','caldera','calera','calera de tango','calle larga','camarones','camina','canela','canete','carahue','cartagena','casablanca','castro','catemu','cauquenes','cerrillos','cerro navia','chaiten','chanaral','chanco','chepica','chiguayante','chile chico','chillan','chillan viejo','chimbarongo','cholchol','chonchi','cisnes','cobquecura','cochamo','cochrane','codegua','coelemu','coihueco','coinco','colbun','colchane','colina','collipulli','coltauco','combarbala','concepcion','conchali','concon','constitucion','contulmo','copiapo','coquimbo','coronel','corral','coyhaique','cunco','curacautin','curacavi','curaco de velez','curanilahue','curarrehue','curepto','curico','dalcahue','diego de almagro','donihue','el bosque','el carmen','el monte','el quisco','el tabo','empedrado','ercilla','estacion central','florida','freire','freirina','fresia','frutillar','futaleufu','futrono','galvarino','general lagos','gorbea','graneros','guaitecas','hijuelas','hualaihue','hualane','hualpen','hualqui','huara','huasco','huechuraba','illapel','independencia','iquique','isla de maipo','isla de pascua','juan fernandez','la cisterna','la cruz','la estrella','la florida','la granja','la higuera','la ligua','la pintana','la reina','la serena','la union','lago ranco','lago verde','laguna blanca','laja','lampa','lanco','las cabras','las condes','lautaro','lebu','licanten','limache','linares','litueche','llaillay','llanquihue','lo barnechea','lo espejo','lo prado','lolol','loncoche','longavi','lonquimay','los alamos','los andes','los angeles','los lagos','los muermos','los sauces','los vilos','lota','lumaco','machali','macul','mafil','maipu','malloa','marchihue','maria elena','maria pinto','mariquina','maule','maullin','mejillones','melipeuco','melipilla','molina','monte patria','mostazal','mulchen','nacimiento','nancagua','natales','navidad','negrete','ninhue','niquen','nogales','nueva imperial','nunoa','ohiggins','olivar','ollague','olmue','osorno','ovalle','padre hurtado','padre las casas','paiguano','paillaco','paine','palena','palmilla','panguipulli','panquehue','papudo','paredones','parral','pedro aguirre cerda','pelarco','pelluhue','pemuco','penaflor','penalolen','pencahue','penco','peralillo','perquenco','petorca','peumo','pica','pichidegua','pichilemu','pinto','pirque','pitrufquen','placilla','portezuelo','porvenir','pozo almonte','primavera','providencia','puchuncavi','pucon','pudahuel','puente alto','puerto montt','puerto octay','puerto varas','pumanque','punitaqui','punta arenas','puqueldon','puren','purranque','putaendo','putre','puyehue','queilen','quellon','quemchi','quilaco','quilicura','quilleco','quillon','quillota','quilpue','quinchao','quinta de tilcoco','quinta normal','quintero','quirihue','rancagua','ranquil','rauco','recoleta','renaico','renca','rengo','requinoa','retiro','rinconada','rio bueno','rio claro','rio hurtado','rio ibanez','rio negro','rio verde','romeral','saavedra','sagrada familia','salamanca','san antonio','san bernardo','san carlos','san clemente','san esteban','san fabian','san felipe','san fernando','san gregorio','san ignacio','san javier','san joaquin','san jose de maipo','san juan de la costa','san miguel','san nicolas','san pablo','san pedro','san pedro de atacama','san pedro de la paz','san rafael','san ramon','san rosendo','san vicente','santa barbara','santa cruz','santa juana','santa maria','santiago','santo domingo','sierra gorda','talagante','talca','talcahuano','taltal','temuco','teno','teodoro schmidt','tierra amarilla','tiltil','timaukel','tirua','tocopilla','tolten','tome','torres del paine','tortel','traiguen','treguaco','tucapel','valdivia','vallenar','valparaiso','vichuquen','victoria','vicuna','vilcun','villa alegre','villa alemana','villarrica','vina del mar','vitacura','yerbas buenas','yumbel','yungay','zapallar',
  'chicureo','batuco','nos','renaca','curauma','la calera','llay llay','til til','san vicente de tagua tagua','coihaique','puerto natales','santiago centro','san francisco de mostazal'
]);

const COMMUNE_ALIASES = {
  'santiago centro': 'santiago',
  'stgo': 'santiago',
  'stgo centro': 'santiago',
  'la calera': 'calera',
  'llay llay': 'llaillay',
  'llay-llay': 'llaillay',
  'til til': 'tiltil',
  'til-til': 'tiltil',
  'puerto natales': 'natales',
  'coihaique': 'coyhaique',
  'aisen': 'aysen',
  'puerto aysen': 'aysen',
  'chicureo': 'colina',
  'renaca': 'vina del mar',
  'san vicente de tagua tagua': 'san vicente',
  'san francisco de mostazal': 'mostazal',
  'est central': 'estacion central',
  'pac': 'pedro aguirre cerda'
};

const PLACEHOLDER_REGEX = /^(no especificada|no registrada|sin direccion|sin dirección|por definir|por confirmar|pendiente|a convenir|n\/a|na|s\/d|sin datos|ninguna|ninguno|none|null|undefined|test|prueba|asdf+|qwer+|xxxx+|aaaa+|[\.\-\_\,\;\:\s\/]+)$/i;
const COMPLEMENT_START_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|condominio|cond\.?|etapa|sector|manzana|mz\.?|portal|modulo|módulo|estacionamiento|conserjeria|conserjería|recepcion|recepción)\b/i;
const COMPLEMENT_ONLY_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|conserjeria|conserjería|recepcion|recepción)(\s*(n[°ºo]?\.?|#|-)?\s*[a-z0-9\-]+){0,3}\s*$/i;
const STREET_PREFIX_REGEX = /\b(av\.?|avda\.?|avenida|calle|c\/|pasaje|pje\.?|psje\.?|camino|cno\.?|alameda|diagonal|paseo|boulevard|blvd\.?|carretera|ruta|circunvalacion|costanera|gran avenida|los |las |santa |san |presidente |general |doctor |dr\.?|pedro |manuel |jose |juan |carlos |luis |francisco |antonio |arturo |bernardo |ramon |diego |miguel |el |la )\b/i;
const RURAL_VALID_REGEX = /\b(s\/n|sin\s+num(ero)?|km\.?\s*\d+|kil[oó]metro\s*\d+|parcela\s*#?\s*[a-z0-9]+|lote\s*#?\s*[a-z0-9]+|sitio\s*#?\s*[a-z0-9]+|hijuela\s*#?\s*[a-z0-9]+|fundo\b|chacra\b|ruta\s*[a-z0-9\-]+)\b/i;
const GENERIC_CITY_REGEX = /^(chile|region metropolitana|región metropolitana|rm|metropolitana|r\.m\.|no especificada|no registrada|sin comuna|por definir|-|\.)$/i;
const PICKUP_REGEX = /(retiro\s+en\s+(tienda|sucursal|bodega|punto|agencia|local|oficina)|punto\s+de\s+retiro|sucursal\s+ñuñoa|sucursal\s+nunoa|pickup|pick\s*up|shop\s*point|click\s*&?\s*collect|agencia\s+(starken|blue|chilexpress|correos)|sucursal\s+(starken|blue|chilexpress|correos))/i;

function escHtml(str) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(String(str ?? ''));
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function normAddrText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ñ/gi, 'n')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isKnownChileCommuneLocal(city) {
  if (!city) return false;
  if (typeof window.isChileComuna === 'function' && window.isChileComuna(city)) return true;
  const rawNorm = normAddrText(city).replace(/[^a-z\s,-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!rawNorm) return false;
  const resolved = COMMUNE_ALIASES[rawNorm] || rawNorm;
  if (FALLBACK_CHILE_COMMUNES_SET.has(rawNorm) || FALLBACK_CHILE_COMMUNES_SET.has(resolved)) return true;
  const firstPart = rawNorm.split(',')[0].trim();
  const firstResolved = COMMUNE_ALIASES[firstPart] || firstPart;
  return FALLBACK_CHILE_COMMUNES_SET.has(firstPart) || FALLBACK_CHILE_COMMUNES_SET.has(firstResolved);
}

function buildAddrSignature(address, complement, city) {
  return `${normAddrText(address)}||${normAddrText(complement)}||${normAddrText(city)}`;
}

function isPickupOrderLocal(order) {
  if (!order) return false;
  const effCat = typeof window.getOrderEffectiveCategoriaEntrega === 'function'
    ? normAddrText(window.getOrderEffectiveCategoriaEntrega(order))
    : normAddrText(order.categoria_entrega);
  if (effCat === 'retiro' || effCat.includes('shop point') || effCat === 'pos') return true;
  const op = normAddrText(order.operador);
  if (op.includes('sucursal') || op.includes('retiro')) return true;
  const method = normAddrText(order.shipping_method);
  if (PICKUP_REGEX.test(method)) return true;
  const addr = normAddrText(order.shipping_address);
  if (addr.includes('punto de retiro stocka')) return true;
  return false;
}

function hasStreetAndNumberLocal(text) {
  const trimmed = String(text || '').trim();
  if (trimmed.length < 5) return false;
  return /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(trimmed) && /\d/.test(trimmed) && !COMPLEMENT_ONLY_REGEX.test(normAddrText(trimmed));
}

function looksLikePhoneOrRutLocal(text) {
  const clean = String(text || '').trim();
  const digits = clean.replace(/[^\d]/g, '');
  if (/^\+?56\s*9\s*\d{8}$/.test(clean.replace(/[\-\s]/g, ''))) return true;
  if (/^9\d{8}$/.test(clean.replace(/[\-\s]/g, ''))) return true;
  if (/^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$/.test(clean)) return true;
  if (/^\d{7}$/.test(clean) && digits.length === 7) return true;
  return false;
}

/**
 * Capa 1: Evaluación determinística inmediata (< 1 ms, costo $0).
 */
window.evaluateOrderAddressLocal = function (order) {
  const rawAddr = String(order?.shipping_address || '').trim();
  const rawComp = String(order?.shipping_complement || '').trim();
  const rawCity = String(order?.shipping_city || '').trim();
  const normAddr = normAddrText(rawAddr);
  const normComp = normAddrText(rawComp);
  const normCity = normAddrText(rawCity);
  const signature = buildAddrSignature(rawAddr, rawComp, rawCity);

  if (isPickupOrderLocal(order)) {
    return {
      status: 'skipped',
      issues: [],
      suggestion: null,
      source: 'rules',
      lat: null,
      lng: null,
      formatted_address: null,
      location_type: null,
      signature
    };
  }

  const issues = [];
  let suggestion = null;

  if (!rawAddr || PLACEHOLDER_REGEX.test(normAddr)) {
    if (rawComp && hasStreetAndNumberLocal(rawComp)) {
      issues.push({
        code: 'ADDRESS_IN_COMPLEMENT',
        severity: 'error',
        message: 'La dirección está vacía, pero el complemento contiene calle y numeración.'
      });
      suggestion = {
        shipping_address: rawComp,
        shipping_complement: '',
        shipping_city: rawCity,
        confidence: 'high',
        source: 'rules',
        reason: 'Se movió la dirección desde Complemento hacia Dirección.',
        can_autofix: true
      };
    } else {
      issues.push({
        code: 'EMPTY_ADDRESS',
        severity: 'error',
        message: 'La dirección de despacho está vacía o contiene un texto genérico no válido.'
      });
    }
  } else if (looksLikePhoneOrRutLocal(rawAddr)) {
    issues.push({
      code: 'PHONE_OR_RUT_IN_ADDRESS',
      severity: 'error',
      message: 'La dirección parece contener un teléfono, RUT o código postal en vez de calle.'
    });
    if (rawComp && hasStreetAndNumberLocal(rawComp)) {
      issues.push({
        code: 'ADDRESS_IN_COMPLEMENT',
        severity: 'error',
        message: 'Se detectó una dirección válida en el campo Complemento.'
      });
      suggestion = {
        shipping_address: rawComp,
        shipping_complement: '',
        shipping_city: rawCity,
        confidence: 'high',
        source: 'rules',
        reason: 'Se movió la dirección real desde Complemento hacia Dirección.',
        can_autofix: true
      };
    }
  } else if (/^[\d\s\-\.\#\/]+$/.test(rawAddr)) {
    const digitsOnly = rawAddr.replace(/[^\d]/g, '');
    issues.push({
      code: 'ONLY_NUMBERS',
      severity: 'error',
      message: 'La dirección contiene solo números y no indica nombre de calle.'
    });
    if (rawComp && /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(rawComp)) {
      const compHasNum = /\d/.test(rawComp);
      issues.push({
        code: 'ADDRESS_IN_COMPLEMENT',
        severity: 'error',
        message: 'El nombre de la calle parece estar en el campo Complemento.'
      });
      if (!compHasNum && digitsOnly.length >= 1 && digitsOnly.length <= 5) {
        suggestion = {
          shipping_address: `${rawComp} ${digitsOnly}`.trim(),
          shipping_complement: '',
          shipping_city: rawCity,
          confidence: 'high',
          source: 'rules',
          reason: 'Se unió la calle ubicada en Complemento con la numeración.',
          can_autofix: true
        };
      } else if (hasStreetAndNumberLocal(rawComp)) {
        suggestion = {
          shipping_address: rawComp,
          shipping_complement: digitsOnly.length <= 5 ? `Depto/Casa ${rawAddr}` : '',
          shipping_city: rawCity,
          confidence: 'medium',
          source: 'rules',
          reason: 'Se movió la calle con numeración desde Complemento hacia Dirección.',
          can_autofix: false
        };
      }
    }
  } else {
    const lettersCount = (rawAddr.match(/[a-zA-ZáéíóúÁÉÍÓÚñÑ]/g) || []).length;
    const hasDigit = /\d/.test(rawAddr);
    const isRuralMarker = RURAL_VALID_REGEX.test(normAddr);
    const addrLooksLikeComplementOnly = COMPLEMENT_ONLY_REGEX.test(normAddr);
    const addrStartsWithComplement = COMPLEMENT_START_REGEX.test(normAddr) && !STREET_PREFIX_REGEX.test(normAddr);

    if (lettersCount < 3 || rawAddr.length < 4) {
      issues.push({
        code: 'TOO_SHORT_ADDRESS',
        severity: 'error',
        message: 'La dirección es demasiado corta o incompleta.'
      });
      if (rawComp && hasStreetAndNumberLocal(rawComp)) {
        issues.push({
          code: 'ADDRESS_IN_COMPLEMENT',
          severity: 'error',
          message: 'Se detectó la dirección completa en el campo Complemento.'
        });
        suggestion = {
          shipping_address: rawComp,
          shipping_complement: rawAddr,
          shipping_city: rawCity,
          confidence: 'high',
          source: 'rules',
          reason: 'Se intercambiaron Dirección y Complemento.',
          can_autofix: true
        };
      }
    }

    if (addrLooksLikeComplementOnly) {
      if (rawComp && hasStreetAndNumberLocal(rawComp)) {
        issues.push({
          code: 'ADDRESS_IN_COMPLEMENT',
          severity: 'error',
          message: `El campo Dirección tiene un complemento ("${rawAddr}") y la calle real está en Complemento.`
        });
        suggestion = {
          shipping_address: rawComp,
          shipping_complement: rawAddr,
          shipping_city: rawCity,
          confidence: 'high',
          source: 'rules',
          reason: 'Se invirtieron Dirección y Complemento porque estaban al revés.',
          can_autofix: true
        };
      } else {
        issues.push({
          code: 'COMPLEMENT_ONLY_IN_ADDRESS',
          severity: 'error',
          message: `El campo Dirección solo indica un complemento ("${rawAddr}") sin nombre de calle.`
        });
      }
    } else if (addrStartsWithComplement && rawComp && STREET_PREFIX_REGEX.test(normComp) && /\d/.test(rawComp)) {
      issues.push({
        code: 'ADDRESS_IN_COMPLEMENT',
        severity: 'error',
        message: 'La dirección y el complemento parecen estar invertidos.'
      });
      suggestion = {
        shipping_address: rawComp,
        shipping_complement: rawAddr,
        shipping_city: rawCity,
        confidence: 'medium',
        source: 'rules',
        reason: 'El campo Complemento parece contener la calle principal.',
        can_autofix: false
      };
    }

    if (!hasDigit && !addrLooksLikeComplementOnly) {
      if (isRuralMarker) {
        issues.push({
          code: 'RURAL_NO_NUMBER',
          severity: 'warning',
          message: 'Dirección rural/parcela sin numeración explícita. Revisar referencias.'
        });
      } else {
        const compLeadingNumMatch = rawComp.match(/^\s*(?:n[°ºo]?\.?\s*|#\s*)?(\d{1,5}[a-zA-Z]?)\b(.*)$/);
        if (compLeadingNumMatch && !COMPLEMENT_START_REGEX.test(normComp)) {
          const extractedNum = compLeadingNumMatch[1].trim();
          const remainingComp = (compLeadingNumMatch[2] || '').replace(/^[\s,\-\/]+/, '').trim();
          issues.push({
            code: 'NUMBER_IN_COMPLEMENT',
            severity: 'error',
            message: `La calle no tiene numeración en Dirección, pero el número "${extractedNum}" aparece en Complemento.`
          });
          suggestion = {
            shipping_address: `${rawAddr} ${extractedNum}`.trim(),
            shipping_complement: remainingComp,
            shipping_city: rawCity,
            confidence: 'high',
            source: 'rules',
            reason: 'Se movió la numeración desde Complemento hacia Dirección.',
            can_autofix: true
          };
        } else if (rawComp && hasStreetAndNumberLocal(rawComp)) {
          const addrIsJustCity = normAddr === normCity || isKnownChileCommuneLocal(rawAddr);
          issues.push({
            code: 'ADDRESS_IN_COMPLEMENT',
            severity: 'error',
            message: 'La dirección principal no tiene número y Complemento contiene calle con numeración.'
          });
          suggestion = {
            shipping_address: rawComp,
            shipping_complement: addrIsJustCity ? '' : rawAddr,
            shipping_city: rawCity,
            confidence: addrIsJustCity ? 'high' : 'medium',
            source: 'rules',
            reason: addrIsJustCity
              ? 'La dirección principal repetía la comuna y la calle real estaba en Complemento.'
              : 'La dirección completa parece estar escrita en Complemento.',
            can_autofix: addrIsJustCity
          };
        } else {
          issues.push({
            code: 'MISSING_NUMBER',
            severity: 'error',
            message: 'La dirección no incluye numeración de calle (ej. 1234).'
          });
        }
      }
    }

    if (/\b(llamar|avisar|preguntar por|frente a|al lado de|cerca de|retirar|retiro en|no se|sin numero|sin número)\b/i.test(normAddr) && !hasDigit && !isRuralMarker) {
      issues.push({
        code: 'REFERENCE_ONLY_ADDRESS',
        severity: 'warning',
        message: 'La dirección contiene indicaciones/referencias en lugar de una calle con número.'
      });
    }

    if (/(.)\1{4,}/.test(normAddr)) {
      issues.push({
        code: 'GIBBERISH_ADDRESS',
        severity: 'error',
        message: 'La dirección contiene caracteres repetidos sospechosos.'
      });
    }
  }

  if (!rawCity || GENERIC_CITY_REGEX.test(normCity)) {
    issues.push({
      code: 'MISSING_CITY',
      severity: 'error',
      message: 'Falta indicar una comuna válida de destino.'
    });
  } else if (/^\d+$/.test(rawCity)) {
    issues.push({
      code: 'INVALID_CITY_NUMBERS',
      severity: 'error',
      message: `La comuna "${rawCity}" contiene solo números.`
    });
  } else if (!isKnownChileCommuneLocal(rawCity)) {
    issues.push({
      code: 'UNKNOWN_COMMUNE',
      severity: 'warning',
      message: `La comuna "${rawCity}" no coincide con el catálogo oficial de comunas de Chile.`
    });
  }

  const hasError = issues.some(i => i.severity === 'error');
  const hasWarning = issues.some(i => i.severity === 'warning');

  return {
    status: hasError ? 'invalid' : (hasWarning ? 'warning' : 'valid'),
    issues,
    suggestion,
    source: 'rules',
    lat: null,
    lng: null,
    formatted_address: null,
    location_type: null,
    signature
  };
};

/**
 * Obtiene la validación efectiva del pedido combinando verificación manual,
 * caché de sesión (IA/Google Maps), columnas persistidas en Supabase y reglas Capa 1.
 */
window.getOrderAddressValidation = function (order) {
  if (!order) {
    return { status: 'invalid', issues: [{ code: 'EMPTY_ADDRESS', severity: 'error', message: 'Pedido sin dirección.' }], suggestion: null, source: 'rules' };
  }

  const sig = buildAddrSignature(order.shipping_address, order.shipping_complement, order.shipping_city);

  // 1. Revisar si ya está cacheado en el objeto del pedido para esta misma firma
  if (order._addrValMemo && order._addrValMemo.signature === sig && order._addrValMemo.dbStatus === (order.address_validation_status || null) && order._addrValMemo.dbAt === (order.address_validated_at || null)) {
    return order._addrValMemo.result;
  }

  let result = null;

  // 2. Respetar verificación manual explícita (columna BD o fallback en raw_shopify_data)
  const rawManualFlag = order.raw_shopify_data?.wms_address_verified_manual_sig;
  if (order.address_validation_status === 'verified_manual' || (rawManualFlag && rawManualFlag === sig)) {
    result = {
      status: 'verified_manual',
      issues: [],
      suggestion: null,
      source: 'manual',
      lat: order.address_lat ?? null,
      lng: order.address_lng ?? null,
      formatted_address: order.address_validation_suggestion?.formatted_address || null,
      location_type: order.address_validation_suggestion?.location_type || null,
      signature: sig
    };
  }

  // 3. Revisar caché de sesión (resultados recientes de Edge Function validate-address)
  if (!result && window._wmsAddressValidationCache.has(sig)) {
    result = { ...window._wmsAddressValidationCache.get(sig), signature: sig };
  }

  // 4. Revisar resultado persistido en BD si proviene de Fase 2 (IA / Google Maps)
  if (!result && order.address_validation_status && order.address_validation_source && order.address_validation_source !== 'rules') {
    const localEval = window.evaluateOrderAddressLocal(order);
    if (localEval.status === 'skipped') {
      result = localEval;
    } else {
      result = {
        status: order.address_validation_status,
        issues: Array.isArray(order.address_validation_issues) ? order.address_validation_issues : localEval.issues,
        suggestion: order.address_validation_suggestion || localEval.suggestion,
        source: order.address_validation_source,
        lat: order.address_lat ?? order.address_validation_suggestion?.lat ?? null,
        lng: order.address_lng ?? order.address_validation_suggestion?.lng ?? null,
        formatted_address: order.address_validation_suggestion?.formatted_address || null,
        location_type: order.address_validation_suggestion?.location_type || null,
        signature: sig
      };
    }
  }

  // 5. Fallback inmediato a Capa 1 (reglas determinísticas locales)
  if (!result) {
    result = window.evaluateOrderAddressLocal(order);
  }

  order._addrValMemo = {
    signature: sig,
    dbStatus: order.address_validation_status || null,
    dbAt: order.address_validated_at || null,
    result
  };
  return result;
};

/**
 * Devuelve la etiqueta de filtro WMS correspondiente para este pedido.
 */
window.getOrderAddressValidationTag = function (order) {
  const val = window.getOrderAddressValidation(order);
  if (!val || val.status === 'skipped') return null;
  if (val.status === 'invalid') return 'DIR. INVÁLIDA';
  if (val.status === 'warning') return 'REVISAR DIR.';
  if (val.status === 'verified_manual' || (val.status === 'valid' && val.source && val.source !== 'rules')) {
    return 'DIR. VERIFICADA';
  }
  return null;
};

/**
 * Helper interno para localizar un pedido en memoria (admin, cliente o página dedicada).
 */
function findOrderInMemoryById(orderId) {
  if (!orderId) return null;
  const sources = [window.loadedOrders, window.clientLoadedOrders];
  for (const list of sources) {
    if (Array.isArray(list)) {
      const found = list.find(o => String(o.id) === String(orderId));
      if (found) return found;
    }
  }
  if (window._activeSingleOrderPageData && String(window._activeSingleOrderPageData.id) === String(orderId)) {
    return window._activeSingleOrderPageData;
  }
  return null;
}

function syncOrderAddressAcrossMemory(orderId, fields) {
  const sources = [window.loadedOrders, window.clientLoadedOrders];
  for (const list of sources) {
    if (!Array.isArray(list)) continue;
    const found = list.find(o => String(o.id) === String(orderId));
    if (found) {
      Object.assign(found, fields);
      delete found._addrValMemo;
      delete found._wmsTags;
      delete found._clientTags;
      delete found._wmsSearchIndex;
    }
  }
  if (window._activeSingleOrderPageData && String(window._activeSingleOrderPageData.id) === String(orderId)) {
    Object.assign(window._activeSingleOrderPageData, fields);
    delete window._activeSingleOrderPageData._addrValMemo;
  }
}

function triggerWmsUiRefreshAfterAddressChange(orderId) {
  try {
    if (typeof window.updateOrderTagFilterOptions === 'function') {
      window.updateOrderTagFilterOptions();
    }
    if (typeof window.applyWmsFiltersAndRender === 'function') {
      window.applyWmsFiltersAndRender();
    } else if (typeof window.applyClientOrdersFilters === 'function') {
      window.applyClientOrdersFilters();
    } else if (typeof window.renderClientOrdersTable === 'function') {
      window.renderClientOrdersTable();
    }
    if (orderId && typeof window.refreshAgendasOrderCell === 'function') {
      const ord = findOrderInMemoryById(orderId);
      if (ord) {
        window.refreshAgendasOrderCell(orderId, 'direccion', ord.shipping_address || '');
        window.refreshAgendasOrderCell(orderId, 'complemento', ord.shipping_complement || '');
        window.refreshAgendasOrderCell(orderId, 'comuna', ord.shipping_city || '');
      }
    }
    if (typeof window.reloadSingleOrderPage === 'function' && window._activeSingleOrderPageData && String(window._activeSingleOrderPageData.id) === String(orderId)) {
      window.reloadSingleOrderPage();
    }
  } catch (e) {
    console.warn('[AddressValidator] Error refrescando UI:', e);
  }
}

/**
 * Invoca la Edge Function `validate-address` con token de sesión vigente.
 */
async function invokeValidateAddressEdge(payload) {
  if (typeof window.fetchWmsEdgeFunction === 'function') {
    const res = await window.fetchWmsEdgeFunction('validate-address', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    return res;
  }

  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token || '';
  const response = await fetch(`${SUPABASE_FUNCTIONS_BASE}/validate-address`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(payload)
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(json.error || `Error HTTP ${response.status} al invocar validate-address`);
  }
  return json;
}

/**
 * Fase 2: Verifica un pedido individual con IA (Gemini/OpenAI) + Google Maps Geocoding.
 */
window.verifyOrderAddressWithAI = async function (orderOrId, opts = {}) {
  const order = typeof orderOrId === 'object' && orderOrId !== null
    ? orderOrId
    : findOrderInMemoryById(orderOrId);

  if (!order) {
    throw new Error('No se encontró el pedido para verificar su dirección.');
  }

  const payload = {
    orderId: order.id || undefined,
    shipping_address: opts.shipping_address !== undefined ? opts.shipping_address : order.shipping_address,
    shipping_complement: opts.shipping_complement !== undefined ? opts.shipping_complement : order.shipping_complement,
    shipping_city: opts.shipping_city !== undefined ? opts.shipping_city : order.shipping_city,
    categoria_entrega: order.categoria_entrega,
    operador: order.operador,
    shipping_method: order.shipping_method,
    courier: order.courier,
    forceRefresh: Boolean(opts.forceRefresh),
    useAI: opts.useAI !== false,
    useGeocode: opts.useGeocode !== false,
    persist: opts.persist !== false && Boolean(order.id)
  };

  const data = await invokeValidateAddressEdge(payload);
  if (!data || data.success === false) {
    throw new Error(data?.error || 'No se pudo completar la verificación con IA/Mapa.');
  }

  const result = data.result;
  if (result) {
    const sig = buildAddrSignature(payload.shipping_address, payload.shipping_complement, payload.shipping_city);
    window._wmsAddressValidationCache.set(sig, result);

    if (order.id && opts.persist !== false) {
      syncOrderAddressAcrossMemory(order.id, {
        address_validation_status: result.status,
        address_validation_issues: result.issues || [],
        address_validation_suggestion: result.suggestion || null,
        address_validation_source: result.source || 'ai',
        address_validated_at: new Date().toISOString(),
        address_lat: result.lat ?? null,
        address_lng: result.lng ?? null
      });
    }
  }
  return result;
};

/**
 * Persiste cambios de dirección + estado de validación en Supabase (tolerante a columnas nuevas).
 */
async function saveOrderAddressUpdateToDb(orderId, { shipping_address, shipping_complement, shipping_city, validationStatus, validationIssues, validationSuggestion, validationSource, lat, lng, manualVerified = false }) {
  const basePayload = {
    shipping_address: String(shipping_address || '').trim() || null,
    shipping_complement: String(shipping_complement || '').trim() || null,
    shipping_city: String(shipping_city || '').trim() || null
  };

  const extendedPayload = {
    ...basePayload,
    address_validation_status: validationStatus || null,
    address_validation_issues: validationIssues || [],
    address_validation_suggestion: validationSuggestion || null,
    address_validation_source: validationSource || 'rules',
    address_validated_at: new Date().toISOString(),
    address_lat: lat ?? null,
    address_lng: lng ?? null
  };

  // Preservar marca de edición manual en raw_shopify_data para que webhooks no sobrescriban
  const order = findOrderInMemoryById(orderId);
  if (order) {
    const rawKey = order.raw_shopify_data ? 'raw_shopify_data'
      : (order.raw_woocommerce_data ? 'raw_woocommerce_data'
      : (order.raw_jumpseller_data ? 'raw_jumpseller_data'
      : (order.raw_tiendanube_data ? 'raw_tiendanube_data'
      : (order.raw_falabella_data ? 'raw_falabella_data'
      : (order.raw_paris_data ? 'raw_paris_data'
      : (order.raw_ripley_data ? 'raw_ripley_data'
      : (order.raw_meli_data ? 'raw_meli_data'
      : (order.raw_walmart_data ? 'raw_walmart_data' : 'raw_shopify_data'))))))));
    if (rawKey) {
      const updatedRaw = {
        ...(order[rawKey] || {}),
        wms_shipping_edited: true,
        wms_custom_edited: true
      };
      if (manualVerified) {
        updatedRaw.wms_address_verified_manual_sig = buildAddrSignature(
          basePayload.shipping_address,
          basePayload.shipping_complement,
          basePayload.shipping_city
        );
      }
      basePayload[rawKey] = updatedRaw;
      extendedPayload[rawKey] = updatedRaw;
    }
  }

  let { error } = await supabase.from('orders').update(extendedPayload).eq('id', orderId);
  if (error && (error.code === '42703' || String(error.message || '').includes('address_validation'))) {
    // Fallback si la migración SQL aún no ha sido ejecutada
    const retry = await supabase.from('orders').update(basePayload).eq('id', orderId);
    error = retry.error;
  }
  if (error) throw error;

  syncOrderAddressAcrossMemory(orderId, {
    ...extendedPayload,
    comuna: basePayload.shipping_city
  });

  const sig = buildAddrSignature(basePayload.shipping_address, basePayload.shipping_complement, basePayload.shipping_city);
  window._wmsAddressValidationCache.set(sig, {
    status: validationStatus || 'valid',
    issues: validationIssues || [],
    suggestion: validationSuggestion || null,
    source: validationSource || 'rules',
    lat: lat ?? null,
    lng: lng ?? null,
    formatted_address: validationSuggestion?.formatted_address || null,
    location_type: validationSuggestion?.location_type || null,
    signature: sig
  });

  triggerWmsUiRefreshAfterAddressChange(orderId);
}

/**
 * Aplica la sugerencia detectada (reglas, IA o Google Maps) en 1 clic.
 */
window.applyAddressSuggestionToOrder = async function (orderId, event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
  const order = findOrderInMemoryById(orderId);
  if (!order) return;

  const val = window.getOrderAddressValidation(order);
  const sug = val?.suggestion;
  if (!sug || !sug.shipping_address) {
    window.openAddressValidationModal(orderId);
    return;
  }

  try {
    if (typeof Swal !== 'undefined') {
      Swal.fire({
        title: 'Aplicando corrección...',
        allowOutsideClick: false,
        didOpen: () => Swal.showLoading()
      });
    }

    const newAddr = String(sug.shipping_address || order.shipping_address || '').trim();
    const newComp = String(sug.shipping_complement ?? order.shipping_complement ?? '').trim();
    const newCity = String(sug.shipping_city || order.shipping_city || '').trim();

    const reEval = window.evaluateOrderAddressLocal({
      ...order,
      shipping_address: newAddr,
      shipping_complement: newComp,
      shipping_city: newCity
    });

    await saveOrderAddressUpdateToDb(orderId, {
      shipping_address: newAddr,
      shipping_complement: newComp,
      shipping_city: newCity,
      validationStatus: reEval.status === 'invalid' ? 'invalid' : 'valid',
      validationIssues: reEval.issues,
      validationSuggestion: reEval.suggestion,
      validationSource: sug.source || 'ai',
      lat: sug.lat ?? val.lat ?? null,
      lng: sug.lng ?? val.lng ?? null
    });

    if (typeof Swal !== 'undefined') {
      Swal.close();
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: 'Dirección corregida y guardada',
        timer: 2200,
        showConfirmButton: false
      });
    }
  } catch (err) {
    console.error('[AddressValidator] Error aplicando sugerencia:', err);
    if (typeof Swal !== 'undefined') {
      Swal.close();
      Swal.fire('Error', 'No se pudo aplicar la corrección: ' + (err.message || err), 'error');
    }
  }
};

/**
 * Marca la dirección como verificada manualmente por un administrador.
 */
window.markOrderAddressVerifiedManual = async function (orderId) {
  const order = findOrderInMemoryById(orderId);
  if (!order) return;

  await saveOrderAddressUpdateToDb(orderId, {
    shipping_address: order.shipping_address,
    shipping_complement: order.shipping_complement,
    shipping_city: order.shipping_city,
    validationStatus: 'verified_manual',
    validationIssues: [],
    validationSuggestion: null,
    validationSource: 'manual',
    lat: order.address_lat ?? null,
    lng: order.address_lng ?? null,
    manualVerified: true
  });
};

/**
 * Renderiza el badge de estado de dirección para la fila del pedido (Admin y Portal Cliente).
 */
window.renderOrderAddressBadgeHtml = function (order, opts = {}) {
  const val = window.getOrderAddressValidation(order);
  if (!val || val.status === 'skipped') return '';

  const selectedTag = opts.selectedTag || '';
  const filterFn = opts.filterFnName || 'filterByOrderTag';
  const isClient = Boolean(opts.isClient);
  const canFilter = opts.allowFilter !== undefined
    ? Boolean(opts.allowFilter)
    : (!isClient && typeof window[filterFn] === 'function');

  if (val.status === 'invalid') {
    const isExactActive = selectedTag === 'DIR. INVÁLIDA';
    const isActive = isExactActive || selectedTag === 'DIRECCIÓN A REVISAR';
    const summary = (val.issues || []).map(i => i.message).join(' · ') || 'Dirección incompleta o inválida';
    const hasAutoSug = Boolean(val.suggestion?.shipping_address);
    const clickAction = isClient
      ? `window.${filterFn}('DIR. INVÁLIDA', event)`
      : `event.stopPropagation(); window.openAddressValidationModal('${order.id}');`;

    const filterBtnHtml = (!isClient && canFilter)
      ? `<span class="wms-addr-badge-filter-btn ${isExactActive ? 'is-active' : ''}"
          onclick="event.stopPropagation(); if (typeof window['${filterFn}'] === 'function') window['${filterFn}']('DIR. INVÁLIDA', event);"
          title="${isExactActive ? 'Quitar filtro DIR. INVÁLIDA' : 'Filtrar todos los pedidos con DIR. INVÁLIDA'}"
          style="display: inline-flex; align-items: center; gap: 0.14rem; margin-left: 0.22rem; padding: 0.04rem 0.28rem; border-radius: 3px; border-left: 1px solid rgba(239, 68, 68, 0.38); background: ${isExactActive ? '#dc2626' : 'rgba(220, 38, 38, 0.12)'}; color: ${isExactActive ? '#ffffff' : '#b91c1c'}; font-size: 0.62rem; font-weight: 800; cursor: pointer;">
          <i class="${isExactActive ? 'ri-close-circle-line' : 'ri-filter-3-line'}" style="font-size: 0.72rem;"></i>
          <span>${isExactActive ? 'Quitar' : 'Filtrar'}</span>
        </span>`
      : '';

    return `<span class="badge wms-order-tag-badge ${isActive ? 'wms-tag-active' : ''}"
      onclick="${clickAction}"
      style="background-color: #fef2f2; color: #b91c1c; border: 1.5px solid #ef4444; font-size: 0.65rem; font-weight: 800; padding: ${filterBtnHtml ? '0.12rem 0.22rem 0.12rem 0.45rem' : '0.15rem 0.45rem'}; border-radius: 4px; display: inline-flex; align-items: center; gap: 0.22rem; width: fit-content; margin-top: 0.25rem; cursor: pointer; box-shadow: 0 1px 3px rgba(239, 68, 68, 0.22); ${isActive ? 'outline: 2px solid #b91c1c; box-shadow: 0 0 6px rgba(185,28,28,0.45);' : ''}"
      title="Dirección con error: ${escHtml(summary)}${hasAutoSug ? ' (Sugerencia lista · Clic para revisar/corregir)' : ' (Clic para corregir dirección)'}${filterBtnHtml ? ' · Usa Filtrar para ver todos los pedidos con este problema' : ''}">
      <i class="ri-map-pin-off-line" style="color: #dc2626; font-size: 0.76rem;"></i> DIR. INVÁLIDA${hasAutoSug ? ' · ✨' : ''}${filterBtnHtml}
    </span>`;
  }

  if (val.status === 'warning') {
    const isExactActive = selectedTag === 'REVISAR DIR.';
    const isActive = isExactActive || selectedTag === 'DIRECCIÓN A REVISAR';
    const summary = (val.issues || []).map(i => i.message).join(' · ') || 'Revisar dirección o comuna';
    const clickAction = isClient
      ? `window.${filterFn}('REVISAR DIR.', event)`
      : `event.stopPropagation(); window.openAddressValidationModal('${order.id}');`;

    const filterBtnHtml = (!isClient && canFilter)
      ? `<span class="wms-addr-badge-filter-btn ${isExactActive ? 'is-active' : ''}"
          onclick="event.stopPropagation(); if (typeof window['${filterFn}'] === 'function') window['${filterFn}']('REVISAR DIR.', event);"
          title="${isExactActive ? 'Quitar filtro REVISAR DIR.' : 'Filtrar todos los pedidos con REVISAR DIR.'}"
          style="display: inline-flex; align-items: center; gap: 0.14rem; margin-left: 0.22rem; padding: 0.04rem 0.28rem; border-radius: 3px; border-left: 1px solid rgba(245, 158, 11, 0.42); background: ${isExactActive ? '#d97706' : 'rgba(217, 119, 6, 0.14)'}; color: ${isExactActive ? '#ffffff' : '#b45309'}; font-size: 0.62rem; font-weight: 800; cursor: pointer;">
          <i class="${isExactActive ? 'ri-close-circle-line' : 'ri-filter-3-line'}" style="font-size: 0.72rem;"></i>
          <span>${isExactActive ? 'Quitar' : 'Filtrar'}</span>
        </span>`
      : '';

    return `<span class="badge wms-order-tag-badge ${isActive ? 'wms-tag-active' : ''}"
      onclick="${clickAction}"
      style="background-color: #fffbeb; color: #b45309; border: 1.5px solid #f59e0b; font-size: 0.65rem; font-weight: 800; padding: ${filterBtnHtml ? '0.12rem 0.22rem 0.12rem 0.45rem' : '0.15rem 0.45rem'}; border-radius: 4px; display: inline-flex; align-items: center; gap: 0.22rem; width: fit-content; margin-top: 0.25rem; cursor: pointer; box-shadow: 0 1px 3px rgba(245, 158, 11, 0.18); ${isActive ? 'outline: 2px solid #b45309; box-shadow: 0 0 6px rgba(180,83,9,0.45);' : ''}"
      title="Revisar dirección: ${escHtml(summary)} (Clic para inspeccionar/corregir)${filterBtnHtml ? ' · Usa Filtrar para ver todos los pedidos con este problema' : ''}">
      <i class="ri-map-pin-time-line" style="color: #d97706; font-size: 0.76rem;"></i> REVISAR DIR.${filterBtnHtml}
    </span>`;
  }

  // Solo mostrar badge verde en fila si fue verificada con IA/Google Maps o manualmente
  if (val.status === 'verified_manual' || (val.status === 'valid' && val.source && val.source !== 'rules')) {
    const isActive = selectedTag === 'DIR. VERIFICADA';
    const label = val.status === 'verified_manual' ? 'DIR. VERIFICADA (MANUAL)' : 'DIR. VERIFICADA';
    const titleTxt = val.formatted_address
      ? `Dirección verificada (${val.source}): ${val.formatted_address}`
      : `Dirección verificada (${val.source})`;
    const clickAction = isClient
      ? `window.${filterFn}('DIR. VERIFICADA', event)`
      : `event.stopPropagation(); window.openAddressValidationModal('${order.id}');`;

    const filterBtnHtml = (!isClient && canFilter)
      ? `<span class="wms-addr-badge-filter-btn ${isActive ? 'is-active' : ''}"
          onclick="event.stopPropagation(); if (typeof window['${filterFn}'] === 'function') window['${filterFn}']('DIR. VERIFICADA', event);"
          title="${isActive ? 'Quitar filtro DIR. VERIFICADA' : 'Filtrar todos los pedidos con DIR. VERIFICADA'}"
          style="display: inline-flex; align-items: center; margin-left: 0.2rem; padding: 0.04rem 0.22rem; border-radius: 3px; border-left: 1px solid rgba(5, 150, 105, 0.35); background: ${isActive ? '#059669' : 'rgba(5, 150, 105, 0.12)'}; color: ${isActive ? '#ffffff' : '#047857'}; font-size: 0.7rem; cursor: pointer;">
          <i class="${isActive ? 'ri-close-circle-line' : 'ri-filter-3-line'}"></i>
        </span>`
      : '';

    return `<span class="badge wms-order-tag-badge ${isActive ? 'wms-tag-active' : ''}"
      onclick="${clickAction}"
      style="background-color: #ecfdf5; color: #047857; border: 1px solid #6ee7b7; font-size: 0.65rem; font-weight: 700; padding: ${filterBtnHtml ? '0.12rem 0.2rem 0.12rem 0.42rem' : '0.14rem 0.42rem'}; border-radius: 4px; display: inline-flex; align-items: center; gap: 0.2rem; width: fit-content; margin-top: 0.25rem; cursor: pointer; ${isActive ? 'outline: 2px solid #047857;' : ''}"
      title="${escHtml(titleTxt)}${filterBtnHtml ? ' · Usa el ícono de filtro para filtrar verificadas' : ''}">
      <i class="ri-map-pin-check-fill" style="color: #059669; font-size: 0.75rem;"></i> ${label}${filterBtnHtml}
    </span>`;
  }

  return '';
};

/**
 * Renderiza el bloque de diagnóstico/alerta de dirección dentro del detalle del pedido y Página Pedido.
 */
window.renderOrderAddressDetailAlertHtml = function (order, opts = {}) {
  const val = window.getOrderAddressValidation(order);
  if (!val || val.status === 'skipped') return '';
  const canEdit = opts.canEdit !== false;
  const mapUrl = (typeof val.lat === 'number' && typeof val.lng === 'number')
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${val.lat},${val.lng}`)}`
    : null;

  if (val.status === 'invalid' || val.status === 'warning') {
    const isErr = val.status === 'invalid';
    const bg = isErr ? '#fef2f2' : '#fffbeb';
    const border = isErr ? '#fca5a5' : '#fde68a';
    const accent = isErr ? '#dc2626' : '#d97706';
    const textCol = isErr ? '#991b1b' : '#92400e';
    const issuesHtml = (val.issues || [])
      .map(i => `<li style="margin: 2px 0;">${escHtml(i.message)}</li>`)
      .join('');

    const sug = val.suggestion;
    const suggestionHtml = sug && sug.shipping_address ? `
      <div style="margin-top: 0.45rem; padding: 0.45rem 0.6rem; background: #ffffff; border: 1px dashed ${isErr ? '#ef4444' : '#f59e0b'}; border-radius: 6px; font-size: 0.78rem; color: #0f172a; display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
        <div>
          <span style="font-weight: 800; color: #059669;"><i class="ri-sparkling-2-fill"></i> Sugerencia lista (${escHtml(sug.source || 'auto')}):</span>
          <span><strong>${escHtml(sug.shipping_address)}</strong>${sug.shipping_complement ? `, ${escHtml(sug.shipping_complement)}` : ''}${sug.shipping_city ? ` · ${escHtml(sug.shipping_city)}` : ''}</span>
          ${sug.reason ? `<div style="font-size: 0.72rem; color: #475569; margin-top: 1px;">${escHtml(sug.reason)}</div>` : ''}
        </div>
        ${canEdit ? `
          <button type="button" onclick="window.applyAddressSuggestionToOrder('${order.id}', event)" class="btn btn-sm" style="background: #059669; color: #ffffff; border: none; padding: 0.24rem 0.6rem; font-size: 0.73rem; font-weight: 700; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 0.25rem; white-space: nowrap;">
            <i class="ri-check-double-line"></i> Aplicar Sugerencia
          </button>
        ` : ''}
      </div>
    ` : '';

    return `
      <div style="margin: 0.5rem 0 0.65rem 0; padding: 0.6rem 0.75rem; background: ${bg}; border: 1px solid ${border}; border-left: 4px solid ${accent}; border-radius: 6px; font-size: 0.78rem; color: ${textCol};">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.25rem;">
          <strong style="display: inline-flex; align-items: center; gap: 0.3rem; font-size: 0.8rem;">
            <i class="${isErr ? 'ri-map-pin-off-line' : 'ri-error-warning-line'}" style="color: ${accent}; font-size: 0.95rem;"></i>
            ${isErr ? 'Dirección con errores críticos (bloqueará emisión de etiqueta)' : 'Advertencia en dirección de despacho'}
          </strong>
          <div style="display: inline-flex; align-items: center; gap: 0.3rem; flex-wrap: wrap;">
            ${mapUrl ? `<a href="${mapUrl}" target="_blank" rel="noopener" style="font-size: 0.71rem; font-weight: 700; color: #2563eb; background: #eff6ff; border: 1px solid #bfdbfe; padding: 0.14rem 0.45rem; border-radius: 5px; text-decoration: none; display: inline-flex; align-items: center; gap: 0.2rem;"><i class="ri-map-2-line"></i> Mapa</a>` : ''}
            ${opts.filterFnName ? `
              <button type="button" onclick="event.stopPropagation(); if (typeof window['${opts.filterFnName}'] === 'function') window['${opts.filterFnName}']('${isErr ? 'DIR. INVÁLIDA' : 'REVISAR DIR.'}', event);" class="btn btn-outline btn-sm" style="padding: 0.14rem 0.48rem; font-size: 0.71rem; font-weight: 700; border-color: ${accent}; color: ${accent}; background: #ffffff; cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;" title="Filtrar todos los pedidos con ${isErr ? 'DIR. INVÁLIDA' : 'REVISAR DIR.'}">
                <i class="ri-filter-3-line"></i> Filtrar ${isErr ? 'Inválidas' : 'A Revisar'}
              </button>
            ` : ''}
            ${canEdit ? `
              <button type="button" onclick="event.stopPropagation(); window.openAddressValidationModal('${order.id}', { autoRunAI: true })" class="btn btn-outline btn-sm" style="padding: 0.14rem 0.48rem; font-size: 0.71rem; font-weight: 700; border-color: #7c3aed; color: #6d28d9; background: #ffffff; cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;">
                <i class="ri-sparkling-2-line"></i> Verificar IA + Mapa
              </button>
              <button type="button" onclick="event.stopPropagation(); window.openAddressValidationModal('${order.id}')" class="btn btn-outline btn-sm" style="padding: 0.14rem 0.48rem; font-size: 0.71rem; font-weight: 700; border-color: ${accent}; color: ${accent}; background: #ffffff; cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem;">
                <i class="ri-edit-line"></i> Corregir
              </button>
            ` : ''}
          </div>
        </div>
        ${issuesHtml ? `<ul style="margin: 0.2rem 0 0 1.15rem; padding: 0; line-height: 1.35;">${issuesHtml}</ul>` : ''}
        ${suggestionHtml}
      </div>
    `;
  }

  // Si fue verificada con IA/Google Maps o manualmente, mostrar pill compacta de confirmación + link a mapa
  if (val.status === 'verified_manual' || (val.source && val.source !== 'rules')) {
    return `
      <div style="margin: 0.35rem 0 0.55rem 0; padding: 0.38rem 0.6rem; background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 6px; font-size: 0.74rem; color: #065f46; display: flex; align-items: center; justify-content: space-between; gap: 0.45rem; flex-wrap: wrap;">
        <span style="display: inline-flex; align-items: center; gap: 0.3rem; font-weight: 600;">
          <i class="ri-map-pin-check-fill" style="color: #059669;"></i>
          ${val.status === 'verified_manual' ? 'Dirección confirmada manualmente' : `Dirección verificada (${escHtml(val.source)})`}
          ${val.formatted_address ? ` · <span style="font-weight: 400; color: #047857;">${escHtml(val.formatted_address)}</span>` : ''}
        </span>
        <span style="display: inline-flex; align-items: center; gap: 0.3rem;">
          ${mapUrl ? `<a href="${mapUrl}" target="_blank" rel="noopener" style="font-size: 0.71rem; font-weight: 700; color: #047857; text-decoration: underline;">Ver en Maps</a>` : ''}
          ${canEdit ? `<button type="button" onclick="event.stopPropagation(); window.openAddressValidationModal('${order.id}')" style="background: transparent; border: none; color: #047857; font-size: 0.71rem; font-weight: 700; cursor: pointer; text-decoration: underline;">Detalles</button>` : ''}
        </span>
      </div>
    `;
  }

  return '';
};

/**
 * Botón compacto inline para verificar cualquier dirección con IA + Mapa bajo demanda.
 */
window.renderOrderAddressInlineActionHtml = function (order) {
  if (!order) return '';
  const val = window.getOrderAddressValidation(order);
  if (val.status === 'skipped') return '';
  const isErr = val.status === 'invalid';
  const isWarn = val.status === 'warning';
  const color = isErr ? '#dc2626' : (isWarn ? '#d97706' : '#6d28d9');
  const bg = isErr ? 'rgba(220,38,38,0.08)' : (isWarn ? 'rgba(217,119,6,0.08)' : 'rgba(109,40,217,0.07)');
  return `<button type="button" onclick="event.stopPropagation(); window.openAddressValidationModal('${order.id}')" class="btn btn-outline btn-sm" style="padding: 0.1rem 0.4rem; font-size: 0.69rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 0.2rem; border-color: ${color}; color: ${color}; background: ${bg}; border-radius: 99px; white-space: nowrap;" title="Verificar o corregir dirección con IA + Google Maps">
    <i class="ri-map-pin-user-line"></i> ${isErr ? 'Corregir Dir.' : (isWarn ? 'Revisar Dir.' : 'Verificar Dir.')}
  </button>`;
};

function buildCommunesDatalistHtml(listId) {
  const names = [];
  if (typeof window.getChileCommunesList === 'function') {
    window.getChileCommunesList().forEach(c => {
      if (c && c.name) names.push(c.name);
    });
  }
  if (names.length === 0) {
    Array.from(FALLBACK_CHILE_COMMUNES_SET)
      .sort()
      .forEach(c => names.push(c.replace(/\b\w/g, l => l.toUpperCase())));
  }
  return `<datalist id="${listId}">${names.map(n => `<option value="${escHtml(n)}"></option>`).join('')}</datalist>`;
}

/**
 * Modal interactivo completo de Verificación & Corrección de Dirección (Fase 1 + Fase 2).
 */
window.openAddressValidationModal = async function (orderId, opts = {}) {
  if (typeof Swal === 'undefined') return;
  const order = findOrderInMemoryById(orderId);
  if (!order) {
    Swal.fire('Error', 'No se encontró el pedido en memoria.', 'error');
    return;
  }

  let currentVal = window.getOrderAddressValidation(order);
  const orderRef = order.external_order_number || String(order.id).slice(0, 8);
  const datalistId = 'wms-addr-communes-datalist';

  const renderDiagnosticBox = (val) => {
    if (!val) return '';
    const isErr = val.status === 'invalid';
    const isWarn = val.status === 'warning';
    const isOk = val.status === 'valid' || val.status === 'verified_manual';
    const bg = isErr ? '#fef2f2' : (isWarn ? '#fffbeb' : '#ecfdf5');
    const border = isErr ? '#fca5a5' : (isWarn ? '#fde68a' : '#a7f3d0');
    const color = isErr ? '#991b1b' : (isWarn ? '#92400e' : '#065f46');
    const title = isErr
      ? '❌ Dirección con errores críticos'
      : (isWarn ? '⚠️ Dirección requiere revisión' : (val.status === 'verified_manual' ? '✅ Verificada manualmente' : '✅ Dirección válida'));

    const issuesList = (val.issues || []).length > 0
      ? `<ul style="margin: 0.35rem 0 0 1.1rem; padding: 0; font-size: 0.79rem; line-height: 1.4;">${val.issues.map(i => `<li>${escHtml(i.message)}</li>`).join('')}</ul>`
      : `<div style="font-size: 0.79rem; margin-top: 0.25rem;">Sin problemas de formato detectados.${val.formatted_address ? ` Ubicación: <strong>${escHtml(val.formatted_address)}</strong>` : ''}</div>`;

    const mapLink = (typeof val.lat === 'number' && typeof val.lng === 'number')
      ? `<a href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${val.lat},${val.lng}`)}" target="_blank" rel="noopener" style="font-size: 0.74rem; font-weight: 700; color: #2563eb; text-decoration: underline;"><i class="ri-map-2-line"></i> Abrir en Google Maps (${val.location_type || 'GPS'})</a>`
      : '';

    const sug = val.suggestion;
    const sugBox = sug && sug.shipping_address ? `
      <div style="margin-top: 0.55rem; padding: 0.55rem 0.7rem; background: #ffffff; border: 1.5px dashed #10b981; border-radius: 8px; color: #0f172a;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <strong style="font-size: 0.78rem; color: #059669;"><i class="ri-sparkling-2-fill"></i> Sugerencia detectada (${escHtml(sug.source || 'auto')} · confianza ${escHtml(sug.confidence || 'media')})</strong>
          <button type="button" id="btn-addr-load-suggestion" class="btn btn-sm" style="background: #10b981; color: #fff; border: none; padding: 0.22rem 0.6rem; font-size: 0.73rem; font-weight: 700; border-radius: 6px; cursor: pointer;">
            <i class="ri-arrow-down-circle-line"></i> Cargar en campos
          </button>
        </div>
        <div style="margin-top: 0.3rem; font-size: 0.8rem; line-height: 1.4;">
          <div><strong>Dirección:</strong> ${escHtml(sug.shipping_address)}</div>
          <div><strong>Complemento:</strong> ${escHtml(sug.shipping_complement || '(vacío)')}</div>
          <div><strong>Comuna:</strong> ${escHtml(sug.shipping_city || '(sin cambios)')}</div>
          ${sug.reason ? `<div style="font-size: 0.73rem; color: #475569; margin-top: 2px;">${escHtml(sug.reason)}</div>` : ''}
        </div>
      </div>
    ` : '';

    const configHint = (val.aiConfigured === false && val.googleMapsConfigured === false)
      ? `<div style="margin-top: 0.4rem; font-size: 0.72rem; color: #64748b;">ℹ️ Solo se ejecutaron reglas locales (configura <code>GEMINI_API_KEY</code> y/o <code>GOOGLE_MAPS_API_KEY</code> en Supabase Secrets para activar IA y Geocoding).</div>`
      : (val.googleMapsConfigured === false
          ? `<div style="margin-top: 0.4rem; font-size: 0.72rem; color: #64748b;">ℹ️ Análisis IA activo · Configura <code>GOOGLE_MAPS_API_KEY</code> en Supabase Secrets para verificación geográfica en mapa.</div>`
          : '');

    return `
      <div style="background: ${bg}; border: 1px solid ${border}; border-left: 4px solid ${color}; border-radius: 8px; padding: 0.65rem 0.8rem; color: ${color}; margin-bottom: 0.85rem;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;">
          <strong style="font-size: 0.85rem;">${title}</strong>
          <span style="font-size: 0.7rem; opacity: 0.85;">Fuente: ${escHtml(val.source || 'rules')}${val.cached ? ' (caché)' : ''}</span>
        </div>
        ${issuesList}
        ${mapLink ? `<div style="margin-top: 0.35rem;">${mapLink}</div>` : ''}
        ${sugBox}
        ${configHint}
      </div>
    `;
  };

  let latestAiResult = currentVal;

  const { value: formValues, isConfirmed, isDenied } = await Swal.fire({
    title: `<span style="display:inline-flex;align-items:center;gap:0.4rem;font-size:1.1rem;"><i class="ri-map-pin-user-line" style="color:#7c3aed;"></i> Verificar Dirección · Pedido #${escHtml(orderRef)}</span>`,
    width: '640px',
    html: `
      <div style="text-align: left; font-size: 0.85rem;">
        <div id="wms-addr-diag-container">${renderDiagnosticBox(currentVal)}</div>

        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.65rem; flex-wrap: wrap;">
          <button type="button" id="btn-addr-run-ai" class="btn btn-sm" style="background: linear-gradient(135deg, #7c3aed, #2563eb); color: #fff; border: none; padding: 0.35rem 0.75rem; font-size: 0.78rem; font-weight: 700; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem;">
            <i class="ri-sparkling-2-fill"></i> Analizar con IA + Google Maps
          </button>
          <button type="button" id="btn-addr-swap-fields" class="btn btn-outline btn-sm" style="padding: 0.3rem 0.65rem; font-size: 0.76rem; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 0.25rem;" title="Intercambia el contenido de Dirección y Complemento">
            <i class="ri-arrow-up-down-line"></i> Intercambiar Dir. ↔ Comp.
          </button>
        </div>

        <div style="display: flex; flex-direction: column; gap: 0.65rem;">
          <div>
            <label style="font-weight: 700; display: block; margin-bottom: 0.2rem; font-size: 0.8rem;">Dirección (Calle y Numeración) *</label>
            <input id="swal-addr-v-address" class="swal2-input" style="width: 100%; margin: 0; font-size: 0.87rem; height: 38px; box-sizing: border-box;" value="${escHtml(order.shipping_address || '')}" placeholder="Ej: Av. Irarrázaval 2821">
          </div>
          <div>
            <label style="font-weight: 700; display: block; margin-bottom: 0.2rem; font-size: 0.8rem;">Complemento (Depto, Casa, Torre, Oficina)</label>
            <input id="swal-addr-v-complement" class="swal2-input" style="width: 100%; margin: 0; font-size: 0.87rem; height: 38px; box-sizing: border-box;" value="${escHtml(order.shipping_complement || '')}" placeholder="Ej: Depto 402, Torre B">
          </div>
          <div>
            <label style="font-weight: 700; display: block; margin-bottom: 0.2rem; font-size: 0.8rem;">Comuna / Ciudad *</label>
            <input id="swal-addr-v-city" list="${datalistId}" class="swal2-input" style="width: 100%; margin: 0; font-size: 0.87rem; height: 38px; box-sizing: border-box;" value="${escHtml(order.shipping_city || '')}" placeholder="Ej: Ñuñoa">
            ${buildCommunesDatalistHtml(datalistId)}
          </div>
        </div>
        <div id="wms-addr-live-preview" style="margin-top: 0.6rem; font-size: 0.76rem; color: var(--color-text-muted, #64748b);"></div>
      </div>
    `,
    showCancelButton: true,
    showDenyButton: true,
    confirmButtonText: '<i class="ri-save-line"></i> Guardar Dirección',
    denyButtonText: '<i class="ri-shield-check-line"></i> Confirmar Manual',
    cancelButtonText: 'Cerrar',
    confirmButtonColor: '#7c3aed',
    denyButtonColor: '#059669',
    didOpen: () => {
      const addrInput = document.getElementById('swal-addr-v-address');
      const compInput = document.getElementById('swal-addr-v-complement');
      const cityInput = document.getElementById('swal-addr-v-city');
      const diagBox = document.getElementById('wms-addr-diag-container');
      const liveBox = document.getElementById('wms-addr-live-preview');
      const btnAi = document.getElementById('btn-addr-run-ai');
      const btnSwap = document.getElementById('btn-addr-swap-fields');

      const bindSuggestionBtn = () => {
        const loadSugBtn = document.getElementById('btn-addr-load-suggestion');
        if (loadSugBtn && latestAiResult?.suggestion) {
          loadSugBtn.onclick = () => {
            const s = latestAiResult.suggestion;
            if (s.shipping_address) addrInput.value = s.shipping_address;
            compInput.value = s.shipping_complement || '';
            if (s.shipping_city) cityInput.value = s.shipping_city;
            refreshLiveEval();
          };
        }
      };

      const refreshLiveEval = () => {
        const live = window.evaluateOrderAddressLocal({
          ...order,
          shipping_address: addrInput.value.trim(),
          shipping_complement: compInput.value.trim(),
          shipping_city: cityInput.value.trim()
        });
        if (live.status === 'invalid') {
          liveBox.innerHTML = `<span style="color:#dc2626; font-weight:700;"><i class="ri-error-warning-fill"></i> Aún presenta error: ${escHtml(live.issues.map(i => i.message).join(' · '))}</span>`;
        } else if (live.status === 'warning') {
          liveBox.innerHTML = `<span style="color:#d97706; font-weight:600;"><i class="ri-alert-line"></i> Advertencia: ${escHtml(live.issues.map(i => i.message).join(' · '))}</span>`;
        } else {
          liveBox.innerHTML = `<span style="color:#059669; font-weight:700;"><i class="ri-checkbox-circle-fill"></i> Formato válido para emitir etiqueta.</span>`;
        }
      };

      [addrInput, compInput, cityInput].forEach(el => {
        if (el) el.addEventListener('input', refreshLiveEval);
      });

      if (btnSwap) {
        btnSwap.onclick = () => {
          const tmp = addrInput.value;
          addrInput.value = compInput.value;
          compInput.value = tmp;
          refreshLiveEval();
        };
      }

      const runAiAnalysis = async () => {
        if (!btnAi) return;
        const origHtml = btnAi.innerHTML;
        btnAi.disabled = true;
        btnAi.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Analizando con IA + Mapa...';
        try {
          const aiResult = await window.verifyOrderAddressWithAI(order, {
            shipping_address: addrInput.value.trim(),
            shipping_complement: compInput.value.trim(),
            shipping_city: cityInput.value.trim(),
            forceRefresh: true,
            persist: false
          });
          latestAiResult = aiResult;
          diagBox.innerHTML = renderDiagnosticBox(aiResult);
          bindSuggestionBtn();
        } catch (err) {
          diagBox.innerHTML = `<div style="background:#fef2f2;border:1px solid #fca5a5;border-radius:8px;padding:0.6rem 0.75rem;color:#991b1b;margin-bottom:0.75rem;font-size:0.8rem;"><strong>No se pudo conectar con IA/Mapa:</strong> ${escHtml(err.message || err)}<br><span style="font-size:0.73rem;">Puedes corregir manualmente o desplegar la Edge Function <code>validate-address</code>.</span></div>` + renderDiagnosticBox(currentVal);
        } finally {
          btnAi.disabled = false;
          btnAi.innerHTML = origHtml;
        }
      };

      if (btnAi) btnAi.onclick = runAiAnalysis;
      bindSuggestionBtn();
      refreshLiveEval();

      if (opts.autoRunAI) {
        runAiAnalysis();
      }
    },
    preConfirm: () => {
      const address = document.getElementById('swal-addr-v-address').value.trim();
      const complement = document.getElementById('swal-addr-v-complement').value.trim();
      const city = document.getElementById('swal-addr-v-city').value.trim();
      if (!address) {
        Swal.showValidationMessage('La dirección es obligatoria.');
        return false;
      }
      if (!city) {
        Swal.showValidationMessage('La comuna/ciudad es obligatoria.');
        return false;
      }
      return { address, complement, city, manual: false };
    },
    preDeny: () => {
      const address = document.getElementById('swal-addr-v-address').value.trim();
      const complement = document.getElementById('swal-addr-v-complement').value.trim();
      const city = document.getElementById('swal-addr-v-city').value.trim();
      return { address: address || order.shipping_address, complement, city: city || order.shipping_city, manual: true };
    }
  });

  if ((isConfirmed || isDenied) && formValues) {
    try {
      Swal.fire({ title: 'Guardando dirección...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
      const evalAfter = window.evaluateOrderAddressLocal({
        ...order,
        shipping_address: formValues.address,
        shipping_complement: formValues.complement,
        shipping_city: formValues.city
      });

      const finalStatus = formValues.manual ? 'verified_manual' : evalAfter.status;
      await saveOrderAddressUpdateToDb(order.id, {
        shipping_address: formValues.address,
        shipping_complement: formValues.complement,
        shipping_city: formValues.city,
        validationStatus: finalStatus,
        validationIssues: formValues.manual ? [] : evalAfter.issues,
        validationSuggestion: formValues.manual ? null : evalAfter.suggestion,
        validationSource: formValues.manual ? 'manual' : (latestAiResult?.source || 'rules'),
        lat: latestAiResult?.lat ?? order.address_lat ?? null,
        lng: latestAiResult?.lng ?? order.address_lng ?? null,
        manualVerified: formValues.manual
      });

      Swal.close();
      Swal.fire({
        toast: true,
        position: 'top-end',
        icon: 'success',
        title: formValues.manual ? 'Dirección confirmada manualmente' : 'Dirección actualizada correctamente',
        timer: 2200,
        showConfirmButton: false
      });
    } catch (err) {
      Swal.close();
      Swal.fire('Error', 'No se pudo guardar la dirección: ' + (err.message || err), 'error');
    }
  }
};

/**
 * COMPUERTA PREVENTIVA ANTES DE EMITIR ETIQUETAS (PDF, ZPL, Impresión rápida, Alpha).
 * Retorna { proceed: boolean, orders: Array } con los pedidos ya corregidos o filtrados.
 */
window.guardOrdersAddressBeforeLabeling = async function (orders, opts = {}) {
  if (!Array.isArray(orders) || orders.length === 0) {
    return { proceed: true, orders: orders || [] };
  }
  if (typeof Swal === 'undefined') {
    return { proceed: true, orders };
  }

  const allowForce = opts.allowForce !== false;
  const problemEntries = [];

  for (const ord of orders) {
    const val = window.getOrderAddressValidation(ord);
    if (val.status === 'invalid') {
      problemEntries.push({ order: ord, val });
    }
  }

  if (problemEntries.length === 0) {
    return { proceed: true, orders };
  }

  const validCount = orders.length - problemEntries.length;
  const datalistId = 'wms-gate-communes-list';
  const draftGateRows = new Map();

  const suggestionsMap = new Map();
  problemEntries.forEach(({ order, val }) => {
    if (val.suggestion) suggestionsMap.set(String(order.id), val.suggestion);
  });

  const renderRows = (entries) => entries.map(({ order, val }) => {
    const ref = order.external_order_number || String(order.id).slice(0, 8);
    const draft = draftGateRows.get(String(order.id)) || null;
    const effAddr = draft ? draft.shipping_address : (order.shipping_address || '');
    const effComp = draft ? draft.shipping_complement : (order.shipping_complement || '');
    const effCity = draft ? draft.shipping_city : (order.shipping_city || '');
    const sug = suggestionsMap.get(String(order.id)) || val.suggestion;
    const effVal = draft
      ? window.evaluateOrderAddressLocal({ ...order, shipping_address: effAddr, shipping_complement: effComp, shipping_city: effCity })
      : val;
    const addrBorder = effVal.status === 'invalid' ? '1.5px solid #ef4444' : (effVal.status === 'warning' ? '1.5px solid #f59e0b' : '1.5px solid #10b981');
    const issuesChips = (val.issues || [])
      .map(i => `<span style="display:inline-block;background:#fee2e2;color:#b91c1c;border:1px solid #fca5a5;border-radius:4px;padding:1px 5px;font-size:0.68rem;font-weight:700;margin:1px 2px 1px 0;">${escHtml(i.message)}</span>`)
      .join('');

    const stoxInfo = typeof window.getOrderStoxContactInfo === 'function' ? window.getOrderStoxContactInfo(order) : null;
    const stoxContacted = Boolean(stoxInfo && stoxInfo.contacted);
    const stoxReplied = Boolean(stoxInfo && stoxInfo.hasReply);
    const stoxBtnBg = stoxReplied ? 'rgba(16, 185, 129, 0.22)' : (stoxContacted ? 'rgba(20, 184, 166, 0.14)' : 'rgba(16, 185, 129, 0.1)');
    const stoxBtnColor = stoxReplied ? '#047857' : (stoxContacted ? '#0f766e' : '#059669');
    const stoxBtnLabel = stoxReplied ? 'Stox · Respondió' : (stoxContacted ? 'Contactado Stox' : 'Contacto Stox');
    const stoxBtnIcon = stoxReplied ? 'ri-chat-check-fill' : (stoxContacted ? 'ri-checkbox-circle-fill' : 'ri-message-3-fill');
    const stoxBtnHtml = typeof window.openStoxControlTowerMessageModal === 'function'
      ? `<button type="button" class="wms-gate-stox-row-btn" data-order-id="${order.id}" style="background: ${stoxBtnBg}; color: ${stoxBtnColor}; border: 1px solid #10b981; border-radius: 5px; padding: 2px 7px; font-size: 0.69rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 3px;" title="Contactar al destinatario por WhatsApp o Correo vía Stox sin perder tus cambios"><i class="${stoxBtnIcon}" style="color: #10b981;"></i> ${stoxBtnLabel}</button>`
      : '';

    return `
      <tr class="wms-addr-gate-row" data-order-id="${order.id}" style="border-bottom: 1px solid var(--color-border, #e2e8f0); transition: opacity 0.15s, background-color 0.15s;">
        <td style="padding: 0.45rem; vertical-align: top; width: 175px;">
          <div class="wms-gate-ref-label" style="font-weight: 800; font-size: 0.82rem; color: var(--color-text-main);">#${escHtml(ref)}</div>
          <div style="font-size: 0.7rem; color: var(--color-text-muted); margin-bottom: 0.25rem;">${escHtml(order.comercio || '')}</div>
          <div class="wms-gate-discard-badge" style="display:none; margin-bottom: 4px;"><span style="display:inline-block;background:#fee2e2;color:#b91c1c;border:1px solid #fca5a5;border-radius:4px;padding:1px 5px;font-size:0.65rem;font-weight:800;">DESCARTADO</span></div>
          <div>${issuesChips}</div>
          <div style="display:flex; flex-direction:column; gap:4px; margin-top: 0.35rem; align-items:flex-start;">
            ${sug && sug.shipping_address ? `
              <button type="button" class="wms-gate-apply-sug-btn" data-order-id="${order.id}" style="background: #ecfdf5; color: #047857; border: 1px solid #6ee7b7; border-radius: 5px; padding: 2px 6px; font-size: 0.69rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 3px;" title="Aplicar sugerencia: ${escHtml(sug.shipping_address)}">
                <i class="ri-sparkling-2-fill"></i> Usar sugerencia
              </button>
            ` : ''}
            ${stoxBtnHtml}
            <button type="button" class="wms-gate-discard-row-btn" data-order-id="${order.id}" style="background: #fff1f2; color: #be123c; border: 1px solid #fda4af; border-radius: 5px; padding: 2px 7px; font-size: 0.69rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 3px;" title="Descartar este pedido y emitir etiquetas solo de los demás">
              <i class="ri-close-circle-line"></i> Descartar
            </button>
          </div>
        </td>
        <td style="padding: 0.45rem; vertical-align: top;">
          <input type="text" class="wms-gate-address" value="${escHtml(effAddr)}" placeholder="Calle y numeración" style="width: 100%; padding: 0.35rem 0.45rem; font-size: 0.8rem; border-radius: 6px; border: ${addrBorder}; background: var(--color-surface); color: var(--color-text-main); box-sizing: border-box;">
          <div style="margin-top: 4px; display: flex; gap: 4px; align-items: center;">
            <input type="text" class="wms-gate-complement" value="${escHtml(effComp)}" placeholder="Complemento (Depto, Casa, Torre)" style="flex: 1; padding: 0.3rem 0.45rem; font-size: 0.77rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); box-sizing: border-box;">
            <button type="button" class="wms-gate-swap-btn" title="Intercambiar Dirección y Complemento" style="padding: 0.28rem 0.45rem; font-size: 0.75rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-bg); color: var(--color-text-main); cursor: pointer;">
              <i class="ri-arrow-up-down-line"></i>
            </button>
          </div>
          <div class="wms-gate-row-feedback" style="font-size: 0.7rem; margin-top: 3px;">${effVal.status === 'valid' ? '<span style="color:#059669; font-weight:700;">✓ Lista para emitir</span>' : ''}</div>
        </td>
        <td style="padding: 0.45rem; vertical-align: top; width: 155px;">
          <input type="text" list="${datalistId}" class="wms-gate-city" value="${escHtml(effCity)}" placeholder="Comuna" style="width: 100%; padding: 0.35rem 0.45rem; font-size: 0.8rem; border-radius: 6px; border: 1px solid var(--color-border); background: var(--color-surface); color: var(--color-text-main); box-sizing: border-box;">
        </td>
      </tr>
    `;
  }).join('');

  let forcedByAdmin = false;
  let skippedInvalidMode = false;
  let pendingGateStoxOrderId = null;
  const discardedGateIds = new Set();
  let swalRes = null;

  while (true) {
    pendingGateStoxOrderId = null;
    forcedByAdmin = false;
    skippedInvalidMode = false;

    swalRes = await Swal.fire({
      title: `<span style="color:#dc2626; display:inline-flex; align-items:center; gap:0.4rem; font-size:1.08rem;"><i class="ri-map-pin-off-line"></i> ${problemEntries.length} dirección(es) con errores antes de etiquetar</span>`,
      width: '880px',
      html: `
        <div style="text-align: left; font-size: 0.83rem;">
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-left: 4px solid #dc2626; border-radius: 6px; padding: 0.6rem 0.8rem; margin-bottom: 0.75rem; color: #7f1d1d; line-height: 1.4;">
            Para evitar problemas de entrega en ruta, corrige las direcciones detectadas antes de emitir las etiquetas${validCount > 0 ? ` (los otros <strong>${validCount}</strong> pedidos seleccionados están OK)` : ''}.
          </div>
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.6rem; flex-wrap: wrap;">
            <button type="button" id="btn-wms-gate-run-ai" class="btn btn-sm" style="background: linear-gradient(135deg, #7c3aed, #2563eb); color: #fff; border: none; padding: 0.32rem 0.72rem; font-size: 0.76rem; font-weight: 700; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem;">
              <i class="ri-sparkling-2-fill"></i> Auto-analizar con IA + Google Maps
            </button>
            <div style="display: flex; gap: 0.4rem; align-items: center;">
              ${validCount > 0 ? `<button type="button" id="btn-wms-gate-skip-invalid" class="btn btn-outline btn-sm" style="padding: 0.28rem 0.6rem; font-size: 0.75rem; font-weight: 700; border-color: #d97706; color: #b45309; cursor: pointer;">Omitir ${problemEntries.length} con error y emitir ${validCount}</button>` : ''}
              ${allowForce ? `<button type="button" id="btn-wms-gate-force-admin" class="btn btn-outline btn-sm" style="padding: 0.28rem 0.55rem; font-size: 0.72rem; font-weight: 600; border-color: #94a3b8; color: #64748b; cursor: pointer;" title="Solo para excepciones rurales o ya confirmadas con el destinatario">Forzar emisión</button>` : ''}
            </div>
          </div>
          <div style="max-height: 360px; overflow-y: auto; border: 1px solid var(--color-border, #e2e8f0); border-radius: 8px;">
            <table style="width: 100%; border-collapse: collapse; text-align: left;">
              <thead style="position: sticky; top: 0; background: var(--color-bg, #f8fafc); z-index: 2;">
                <tr style="border-bottom: 2px solid var(--color-border, #cbd5e1); font-size: 0.72rem; text-transform: uppercase; color: var(--color-text-muted);">
                  <th style="padding: 0.45rem;">Pedido / Error</th>
                  <th style="padding: 0.45rem;">Dirección y Complemento</th>
                  <th style="padding: 0.45rem;">Comuna</th>
                </tr>
              </thead>
              <tbody id="wms-addr-gate-tbody">
                ${renderRows(problemEntries)}
              </tbody>
            </table>
          </div>
          ${buildCommunesDatalistHtml(datalistId)}
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: discardedGateIds.size > 0
        ? `<i class="ri-check-double-line"></i> Continuar y Emitir (${orders.length - discardedGateIds.size})`
        : '<i class="ri-check-double-line"></i> Guardar Correcciones y Emitir',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#059669',
      didOpen: () => {
        const snapshotGateDrafts = () => {
          document.querySelectorAll('.wms-addr-gate-row').forEach(r => {
            const id = r.getAttribute('data-order-id');
            if (!id) return;
            draftGateRows.set(String(id), {
              shipping_address: r.querySelector('.wms-gate-address')?.value ?? '',
              shipping_complement: r.querySelector('.wms-gate-complement')?.value ?? '',
              shipping_city: r.querySelector('.wms-gate-city')?.value ?? ''
            });
          });
        };

        const applyRowDiscardVisual = (row, oid, isDiscarded) => {
          const addrEl = row.querySelector('.wms-gate-address');
          const compEl = row.querySelector('.wms-gate-complement');
          const cityEl = row.querySelector('.wms-gate-city');
          const swapBtn = row.querySelector('.wms-gate-swap-btn');
          const sugBtn = row.querySelector('.wms-gate-apply-sug-btn');
          const discardBtn = row.querySelector('.wms-gate-discard-row-btn');
          const refEl = row.querySelector('.wms-gate-ref-label');
          const badgeEl = row.querySelector('.wms-gate-discard-badge');

          if (isDiscarded) {
            discardedGateIds.add(String(oid));
            row.style.opacity = '0.62';
            row.style.backgroundColor = 'rgba(244, 63, 94, 0.05)';
            if (refEl) refEl.style.textDecoration = 'line-through';
            if (badgeEl) badgeEl.style.display = 'block';
            [addrEl, compEl, cityEl, swapBtn, sugBtn].forEach(el => { if (el) el.disabled = true; });
            if (discardBtn) {
              discardBtn.style.background = '#eff6ff';
              discardBtn.style.color = '#1d4ed8';
              discardBtn.style.borderColor = '#93c5fd';
              discardBtn.innerHTML = '<i class="ri-arrow-go-back-line"></i> Re-incluir';
            }
          } else {
            discardedGateIds.delete(String(oid));
            row.style.opacity = '1';
            row.style.backgroundColor = '';
            if (refEl) refEl.style.textDecoration = 'none';
            if (badgeEl) badgeEl.style.display = 'none';
            [addrEl, compEl, cityEl, swapBtn, sugBtn].forEach(el => { if (el) el.disabled = false; });
            if (discardBtn) {
              discardBtn.style.background = '#fff1f2';
              discardBtn.style.color = '#be123c';
              discardBtn.style.borderColor = '#fda4af';
              discardBtn.innerHTML = '<i class="ri-close-circle-line"></i> Descartar';
            }
          }
          const remTotal = orders.length - discardedGateIds.size;
          const cBtn = Swal.getConfirmButton();
          if (cBtn) {
            cBtn.innerHTML = remTotal <= 0
              ? 'Sin pedidos para emitir (0)'
              : `<i class="ri-check-double-line"></i> Continuar y Emitir (${remTotal})`;
          }
        };

        const bindRowControls = () => {
          document.querySelectorAll('.wms-addr-gate-row').forEach(row => {
            const oid = row.getAttribute('data-order-id');
            const addrEl = row.querySelector('.wms-gate-address');
            const compEl = row.querySelector('.wms-gate-complement');
            const cityEl = row.querySelector('.wms-gate-city');
            const swapBtn = row.querySelector('.wms-gate-swap-btn');
            const sugBtn = row.querySelector('.wms-gate-apply-sug-btn');
            const stoxBtn = row.querySelector('.wms-gate-stox-row-btn');
            const discardBtn = row.querySelector('.wms-gate-discard-row-btn');
            const fbEl = row.querySelector('.wms-gate-row-feedback');
            const targetOrder = orders.find(o => String(o.id) === String(oid));

            if (discardBtn) {
              discardBtn.onclick = () => {
                applyRowDiscardVisual(row, oid, !discardedGateIds.has(String(oid)));
              };
            }

            if (stoxBtn) {
              stoxBtn.onclick = () => {
                snapshotGateDrafts();
                pendingGateStoxOrderId = oid;
                Swal.close();
              };
            }

            const revalidateRow = () => {
              const ev = window.evaluateOrderAddressLocal({
                ...targetOrder,
                shipping_address: addrEl.value.trim(),
                shipping_complement: compEl.value.trim(),
                shipping_city: cityEl.value.trim()
              });
              if (ev.status === 'invalid') {
                addrEl.style.border = '1.5px solid #ef4444';
                fbEl.innerHTML = `<span style="color:#dc2626;">${escHtml(ev.issues.map(i => i.message).join(' · '))}</span>`;
              } else if (ev.status === 'warning') {
                addrEl.style.border = '1.5px solid #f59e0b';
                fbEl.innerHTML = `<span style="color:#d97706;">✓ Formato OK (${escHtml(ev.issues.map(i => i.message).join(' · '))})</span>`;
              } else {
                addrEl.style.border = '1.5px solid #10b981';
                fbEl.innerHTML = `<span style="color:#059669; font-weight:700;">✓ Lista para emitir</span>`;
              }
            };

            [addrEl, compEl, cityEl].forEach(el => el.addEventListener('input', revalidateRow));
            if (swapBtn) {
              swapBtn.onclick = () => {
                const tmp = addrEl.value;
                addrEl.value = compEl.value;
                compEl.value = tmp;
                revalidateRow();
              };
            }
            if (sugBtn) {
              sugBtn.onclick = () => {
                const s = suggestionsMap.get(String(oid));
                if (!s) return;
                if (s.shipping_address) addrEl.value = s.shipping_address;
                compEl.value = s.shipping_complement || '';
                if (s.shipping_city) cityEl.value = s.shipping_city;
                revalidateRow();
              };
            }

            if (discardedGateIds.has(String(oid))) {
              applyRowDiscardVisual(row, oid, true);
            }
          });
        };

        bindRowControls();

        const btnAiAll = document.getElementById('btn-wms-gate-run-ai');
        if (btnAiAll) {
          btnAiAll.onclick = async () => {
            const orig = btnAiAll.innerHTML;
            btnAiAll.disabled = true;
            btnAiAll.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Consultando IA + Mapa...';
            try {
              const batchItems = problemEntries
                .filter(({ order }) => !discardedGateIds.has(String(order.id)))
                .slice(0, 25)
                .map(({ order }) => ({
                  orderId: order.id,
                  shipping_address: order.shipping_address,
                  shipping_complement: order.shipping_complement,
                  shipping_city: order.shipping_city,
                  categoria_entrega: order.categoria_entrega,
                  operador: order.operador,
                  shipping_method: order.shipping_method
                }));
              const resp = await invokeValidateAddressEdge({ orders: batchItems, useAI: true, useGeocode: true, persist: true });
              const results = Array.isArray(resp?.results) ? resp.results : [];
              let autoFilled = 0;
              results.forEach(r => {
                if (!r || !r.orderId) return;
                const row = document.querySelector(`.wms-addr-gate-row[data-order-id="${r.orderId}"]`);
                if (!row || discardedGateIds.has(String(r.orderId))) return;
                if (r.suggestion && r.suggestion.shipping_address) {
                  suggestionsMap.set(String(r.orderId), r.suggestion);
                  if (r.suggestion.can_autofix || r.suggestion.confidence === 'high') {
                    row.querySelector('.wms-gate-address').value = r.suggestion.shipping_address;
                    row.querySelector('.wms-gate-complement').value = r.suggestion.shipping_complement || '';
                    if (r.suggestion.shipping_city) {
                      row.querySelector('.wms-gate-city').value = r.suggestion.shipping_city;
                    }
                    row.querySelector('.wms-gate-address').dispatchEvent(new Event('input'));
                    autoFilled++;
                  }
                }
              });
              btnAiAll.innerHTML = `<i class="ri-checkbox-circle-fill"></i> IA completada (${autoFilled} auto-corregidas)`;
            } catch (err) {
              btnAiAll.innerHTML = orig;
              Swal.showValidationMessage('No se pudo ejecutar IA/Mapa: ' + (err.message || err));
            } finally {
              btnAiAll.disabled = false;
            }
          };
        }

        const btnSkip = document.getElementById('btn-wms-gate-skip-invalid');
        if (btnSkip) {
          btnSkip.onclick = () => {
            skippedInvalidMode = true;
            Swal.close();
          };
        }

        const btnForce = document.getElementById('btn-wms-gate-force-admin');
        if (btnForce) {
          btnForce.onclick = () => {
            forcedByAdmin = true;
            Swal.close();
          };
        }
      },
      preConfirm: () => {
        const remainingOrders = orders.filter(o => !discardedGateIds.has(String(o.id)));
        if (remainingOrders.length === 0) {
          Swal.showValidationMessage('Has descartado todos los pedidos. Re-incluye al menos uno o presiona Cancelar.');
          return false;
        }

        const updates = [];
        let remainingInvalid = 0;
        document.querySelectorAll('.wms-addr-gate-row').forEach(row => {
          const oid = row.getAttribute('data-order-id');
          if (discardedGateIds.has(String(oid))) return;
          const address = row.querySelector('.wms-gate-address').value.trim();
          const complement = row.querySelector('.wms-gate-complement').value.trim();
          const city = row.querySelector('.wms-gate-city').value.trim();
          const targetOrder = orders.find(o => String(o.id) === String(oid));
          const ev = window.evaluateOrderAddressLocal({
            ...targetOrder,
            shipping_address: address,
            shipping_complement: complement,
            shipping_city: city
          });
          if (ev.status === 'invalid') {
            remainingInvalid++;
            row.querySelector('.wms-gate-address').style.border = '1.5px solid #ef4444';
          }
          updates.push({ id: oid, address, complement, city, evalResult: ev });
        });

        if (remainingInvalid > 0) {
          Swal.showValidationMessage(`Todavía hay ${remainingInvalid} dirección(es) con error crítico (marcadas en rojo). Corrígelas, descártalas o usa "Forzar emisión".`);
          return false;
        }
        return { updates, remainingOrders };
      }
    });

    if (pendingGateStoxOrderId && typeof window.openStoxControlTowerMessageModal === 'function') {
      await window.openStoxControlTowerMessageModal(pendingGateStoxOrderId);
      continue;
    }
    break;
  }

  if (skippedInvalidMode) {
    const invalidIdSet = new Set(problemEntries.map(e => String(e.order.id)));
    const filtered = orders.filter(o => !invalidIdSet.has(String(o.id)));
    return { proceed: filtered.length > 0, orders: filtered };
  }

  if (forcedByAdmin) {
    const filteredForced = orders.filter(o => !discardedGateIds.has(String(o.id)));
    return { proceed: filteredForced.length > 0, orders: filteredForced, forced: true };
  }

  if (!swalRes.isConfirmed || !swalRes.value) {
    return { proceed: false, orders: [] };
  }

  const { updates, remainingOrders } = swalRes.value;
  if (!Array.isArray(updates) || updates.length === 0) {
    return { proceed: remainingOrders.length > 0, orders: remainingOrders };
  }

  // Guardar las correcciones en Supabase y actualizar el array `remainingOrders` in-place
  Swal.fire({
    title: 'Guardando direcciones corregidas...',
    allowOutsideClick: false,
    didOpen: () => Swal.showLoading()
  });

  try {
    for (const upd of updates) {
      await saveOrderAddressUpdateToDb(upd.id, {
        shipping_address: upd.address,
        shipping_complement: upd.complement,
        shipping_city: upd.city,
        validationStatus: upd.evalResult.status,
        validationIssues: upd.evalResult.issues,
        validationSuggestion: upd.evalResult.suggestion,
        validationSource: 'manual_fix'
      });
      const ordRef = remainingOrders.find(o => String(o.id) === String(upd.id));
      if (ordRef) {
        ordRef.shipping_address = upd.address;
        ordRef.shipping_complement = upd.complement;
        ordRef.shipping_city = upd.city;
        ordRef.address_validation_status = upd.evalResult.status;
        delete ordRef._addrValMemo;
      }
    }
    Swal.close();
    return { proceed: remainingOrders.length > 0, orders: remainingOrders };
  } catch (err) {
    Swal.close();
    Swal.fire('Error', 'No se pudieron guardar las direcciones corregidas: ' + (err.message || err), 'error');
    return { proceed: false, orders: [] };
  }
};

/**
 * Acción masiva en Admin: verifica los pedidos seleccionados con Fase 2 (IA + Google Maps)
 * y permite aplicar en 1 clic todas las sugerencias de alta confianza.
 */
window.bulkVerifySelectedOrdersAddresses = async function (customIds) {
  if (typeof Swal === 'undefined') return;
  const ids = Array.isArray(customIds) && customIds.length > 0
    ? customIds
    : Array.from(window.wmsSelectedOrderIds || []);

  if (ids.length === 0) {
    Swal.fire({
      icon: 'info',
      title: 'Selecciona pedidos primero',
      text: 'Marca uno o más pedidos con la casilla para verificarlos con IA + Google Maps.',
      confirmButtonColor: '#7c3aed'
    });
    return;
  }

  const targetOrders = (window.loadedOrders || []).filter(o => ids.includes(o.id));
  if (targetOrders.length === 0) return;

  Swal.fire({
    title: 'Verificando direcciones con IA + Mapa...',
    html: `<div id="wms-bulk-addr-progress" style="font-size:0.88rem;color:var(--color-text-muted);">Procesando <strong>0 / ${targetOrders.length}</strong> pedidos...</div>`,
    allowOutsideClick: false,
    allowEscapeKey: false,
    showConfirmButton: false,
    didOpen: () => Swal.showLoading()
  });

  const allResults = [];
  const batchSize = 15;
  let edgeError = null;

  try {
    for (let i = 0; i < targetOrders.length; i += batchSize) {
      const slice = targetOrders.slice(i, i + batchSize);
      const payloadOrders = slice.map(o => ({
        orderId: o.id,
        shipping_address: o.shipping_address,
        shipping_complement: o.shipping_complement,
        shipping_city: o.shipping_city,
        categoria_entrega: o.categoria_entrega,
        operador: o.operador,
        shipping_method: o.shipping_method,
        courier: o.courier
      }));

      try {
        const resp = await invokeValidateAddressEdge({
          orders: payloadOrders,
          useAI: true,
          useGeocode: true,
          persist: true
        });
        const results = Array.isArray(resp?.results) ? resp.results : [];
        results.forEach(r => {
          if (!r) return;
          allResults.push(r);
          const ord = slice.find(o => String(o.id) === String(r.orderId));
          if (ord) {
            const sig = buildAddrSignature(ord.shipping_address, ord.shipping_complement, ord.shipping_city);
            window._wmsAddressValidationCache.set(sig, r);
            syncOrderAddressAcrossMemory(ord.id, {
              address_validation_status: r.status,
              address_validation_issues: r.issues || [],
              address_validation_suggestion: r.suggestion || null,
              address_validation_source: r.source || 'ai',
              address_validated_at: new Date().toISOString(),
              address_lat: r.lat ?? null,
              address_lng: r.lng ?? null
            });
          }
        });
      } catch (err) {
        edgeError = err;
        // Fallback local si la Edge Function aún no está desplegada
        slice.forEach(o => {
          const localRes = window.evaluateOrderAddressLocal(o);
          allResults.push({ ...localRes, orderId: o.id });
        });
      }

      const progressEl = document.getElementById('wms-bulk-addr-progress');
      if (progressEl) {
        const done = Math.min(i + slice.length, targetOrders.length);
        progressEl.innerHTML = `Procesando <strong>${done} / ${targetOrders.length}</strong> pedidos...`;
      }
    }
  } catch (outerErr) {
    edgeError = outerErr;
  }

  triggerWmsUiRefreshAfterAddressChange();

  const validList = allResults.filter(r => r.status === 'valid' || r.status === 'verified_manual');
  const warnList = allResults.filter(r => r.status === 'warning');
  const invalidList = allResults.filter(r => r.status === 'invalid');
  const skippedList = allResults.filter(r => r.status === 'skipped');
  const autoFixable = allResults.filter(r => r.suggestion && r.suggestion.shipping_address && (r.suggestion.can_autofix || r.suggestion.confidence === 'high'));

  const detailsRows = [...invalidList, ...warnList].slice(0, 15).map(r => {
    const ord = targetOrders.find(o => String(o.id) === String(r.orderId));
    const ref = ord ? (ord.external_order_number || String(ord.id).slice(0, 8)) : r.orderId;
    const badge = r.status === 'invalid'
      ? '<span style="background:#fee2e2;color:#b91c1c;padding:1px 6px;border-radius:4px;font-weight:700;font-size:0.7rem;">INVÁLIDA</span>'
      : '<span style="background:#fef3c7;color:#b45309;padding:1px 6px;border-radius:4px;font-weight:700;font-size:0.7rem;">REVISAR</span>';
    const msg = (r.issues || []).map(i => i.message).join(' · ') || 'Revisar';
    const sugTxt = r.suggestion?.shipping_address
      ? `<div style="color:#059669;font-size:0.73rem;margin-top:2px;"><i class="ri-sparkling-2-fill"></i> Sugerencia: <strong>${escHtml(r.suggestion.shipping_address)}</strong>${r.suggestion.shipping_complement ? `, ${escHtml(r.suggestion.shipping_complement)}` : ''}${r.suggestion.shipping_city ? ` · ${escHtml(r.suggestion.shipping_city)}` : ''}</div>`
      : '';
    return `
      <tr style="border-bottom:1px solid var(--color-border);">
        <td style="padding:0.4rem;font-weight:700;font-size:0.78rem;white-space:nowrap;">#${escHtml(ref)}<br>${badge}</td>
        <td style="padding:0.4rem;font-size:0.76rem;">
          <div>${escHtml(ord?.shipping_address || '(vacía)')}${ord?.shipping_complement ? `, ${escHtml(ord.shipping_complement)}` : ''} · <strong>${escHtml(ord?.shipping_city || '-')}</strong></div>
          <div style="color:#b91c1c;font-size:0.72rem;margin-top:2px;">${escHtml(msg)}</div>
          ${sugTxt}
        </td>
      </tr>
    `;
  }).join('');

  const reviewCount = invalidList.length + warnList.length;
  const bulkFilterTag = (invalidList.length > 0 && warnList.length > 0)
    ? 'DIRECCIÓN A REVISAR'
    : (invalidList.length > 0 ? 'DIR. INVÁLIDA' : 'REVISAR DIR.');
  const bulkFilterBtnLabel = (invalidList.length > 0 && warnList.length > 0)
    ? `Filtrar Dir. a Revisar (${reviewCount})`
    : (invalidList.length > 0 ? `Filtrar Inválidas (${invalidList.length})` : `Filtrar En Revisión (${warnList.length})`);

  const summaryRes = await Swal.fire({
    title: 'Resultado de Verificación de Direcciones',
    width: '720px',
    html: `
      <div style="text-align: left; font-size: 0.84rem;">
        ${edgeError ? `<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:6px;padding:0.5rem 0.7rem;color:#92400e;margin-bottom:0.7rem;font-size:0.77rem;">⚠️ Se usó el motor de reglas locales porque la Edge Function <code>validate-address</code> devolvió: ${escHtml(edgeError.message || edgeError)}</div>` : ''}
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:0.5rem;margin-bottom:0.8rem;">
          <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:0.55rem;text-align:center;">
            <div style="font-size:1.3rem;font-weight:800;color:#059669;">${validList.length}</div>
            <div style="font-size:0.7rem;font-weight:700;color:#047857;">Válidas</div>
          </div>
          <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:0.55rem;text-align:center;">
            <div style="font-size:1.3rem;font-weight:800;color:#d97706;">${warnList.length}</div>
            <div style="font-size:0.7rem;font-weight:700;color:#b45309;">En Revisión</div>
          </div>
          <div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:0.55rem;text-align:center;">
            <div style="font-size:1.3rem;font-weight:800;color:#dc2626;">${invalidList.length}</div>
            <div style="font-size:0.7rem;font-weight:700;color:#b91c1c;">Inválidas</div>
          </div>
          <div style="background:#f1f5f9;border:1px solid #cbd5e1;border-radius:8px;padding:0.55rem;text-align:center;">
            <div style="font-size:1.3rem;font-weight:800;color:#475569;">${skippedList.length}</div>
            <div style="font-size:0.7rem;font-weight:700;color:#64748b;">Retiros / Omit.</div>
          </div>
        </div>
        ${detailsRows ? `
          <div style="max-height:280px;overflow-y:auto;border:1px solid var(--color-border);border-radius:8px;">
            <table style="width:100%;border-collapse:collapse;">
              <tbody>${detailsRows}</tbody>
            </table>
          </div>
        ` : `<div style="padding:0.7rem;background:#ecfdf5;border-radius:8px;color:#065f46;font-weight:600;">✅ Todas las direcciones seleccionadas pasaron la verificación sin errores.</div>`}
      </div>
    `,
    showConfirmButton: autoFixable.length > 0,
    confirmButtonText: `<i class="ri-sparkling-2-fill"></i> Aplicar ${autoFixable.length} Sugerencia(s) de Alta Confianza`,
    confirmButtonColor: '#059669',
    showDenyButton: reviewCount > 0,
    denyButtonText: `<i class="ri-filter-3-line"></i> ${bulkFilterBtnLabel}`,
    denyButtonColor: invalidList.length > 0 ? '#dc2626' : '#d97706',
    showCancelButton: true,
    cancelButtonText: 'Cerrar'
  });

  if (summaryRes.isConfirmed && autoFixable.length > 0) {
    Swal.fire({ title: 'Aplicando sugerencias...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });
    let applied = 0;
    for (const item of autoFixable) {
      try {
        const s = item.suggestion;
        const ord = targetOrders.find(o => String(o.id) === String(item.orderId));
        if (!ord || !s?.shipping_address) continue;
        const reEval = window.evaluateOrderAddressLocal({
          ...ord,
          shipping_address: s.shipping_address,
          shipping_complement: s.shipping_complement || '',
          shipping_city: s.shipping_city || ord.shipping_city
        });
        await saveOrderAddressUpdateToDb(ord.id, {
          shipping_address: s.shipping_address,
          shipping_complement: s.shipping_complement || '',
          shipping_city: s.shipping_city || ord.shipping_city,
          validationStatus: reEval.status === 'invalid' ? 'invalid' : 'valid',
          validationIssues: reEval.issues,
          validationSuggestion: reEval.suggestion,
          validationSource: s.source || 'ai',
          lat: s.lat ?? item.lat ?? null,
          lng: s.lng ?? item.lng ?? null
        });
        applied++;
      } catch (e) {
        console.warn('[AddressValidator] Error aplicando sugerencia masiva:', e);
      }
    }
    Swal.fire({
      icon: 'success',
      title: `¡${applied} dirección(es) corregidas!`,
      timer: 2200,
      showConfirmButton: false
    });
  } else if (summaryRes.isDenied && typeof window.filterByOrderTag === 'function') {
    window.filterByOrderTag(bulkFilterTag);
  }
};
