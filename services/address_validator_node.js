// =========================================================================================
// WMS STOCKA - Motor de Validación de Direcciones para Scripts Node.js (LightData / Syncs)
// Misma lógica determinística de Capa 1 que el frontend y Supabase Edge Functions.
// =========================================================================================

const CHILE_COMMUNES_SET = new Set([
  "algarrobo","alhue","alto biobio","alto del carmen","alto hospicio","ancud","andacollo","angol","antartica","antofagasta","antuco","arauco","arica","aysen","buin","bulnes","cabildo","cabo de hornos","cabrero","calama","calbuco","caldera","calera","calera de tango","calle larga","camarones","camina","canela","canete","carahue","cartagena","casablanca","castro","catemu","cauquenes","cerrillos","cerro navia","chaiten","chanaral","chanco","chepica","chiguayante","chile chico","chillan","chillan viejo","chimbarongo","cholchol","chonchi","cisnes","cobquecura","cochamo","cochrane","codegua","coelemu","coihueco","coinco","colbun","colchane","colina","collipulli","coltauco","combarbala","concepcion","conchali","concon","constitucion","contulmo","copiapo","coquimbo","coronel","corral","coyhaique","cunco","curacautin","curacavi","curaco de velez","curanilahue","curarrehue","curepto","curico","dalcahue","diego de almagro","donihue","el bosque","el carmen","el monte","el quisco","el tabo","empedrado","ercilla","estacion central","florida","freire","freirina","fresia","frutillar","futaleufu","futrono","galvarino","general lagos","gorbea","graneros","guaitecas","hijuelas","hualaihue","hualane","hualpen","hualqui","huara","huasco","huechuraba","illapel","independencia","iquique","isla de maipo","isla de pascua","juan fernandez","la cisterna","la cruz","la estrella","la florida","la granja","la higuera","la ligua","la pintana","la reina","la serena","la union","lago ranco","lago verde","laguna blanca","laja","lampa","lanco","las cabras","las condes","lautaro","lebu","licanten","limache","linares","litueche","llaillay","llanquihue","lo barnechea","lo espejo","lo prado","lolol","loncoche","longavi","lonquimay","los alamos","los andes","los angeles","los lagos","los muermos","los sauces","los vilos","lota","lumaco","machali","macul","mafil","maipu","malloa","marchihue","maria elena","maria pinto","mariquina","maule","maullin","mejillones","melipeuco","melipilla","molina","monte patria","mostazal","mulchen","nacimiento","nancagua","natales","navidad","negrete","ninhue","niquen","nogales","nueva imperial","nunoa","ohiggins","olivar","ollague","olmue","osorno","ovalle","padre hurtado","padre las casas","paiguano","paillaco","paine","palena","palmilla","panguipulli","panquehue","papudo","paredones","parral","pedro aguirre cerda","pelarco","pelluhue","pemuco","penaflor","penalolen","pencahue","penco","peralillo","perquenco","petorca","peumo","pica","pichidegua","pichilemu","pinto","pirque","pitrufquen","placilla","portezuelo","porvenir","pozo almonte","primavera","providencia","puchuncavi","pucon","pudahuel","puente alto","puerto montt","puerto octay","puerto varas","pumanque","punitaqui","punta arenas","puqueldon","puren","purranque","putaendo","putre","puyehue","queilen","quellon","quemchi","quilaco","quilicura","quilleco","quillon","quillota","quilpue","quinchao","quinta de tilcoco","quinta normal","quintero","quirihue","rancagua","ranquil","rauco","recoleta","renaico","renca","rengo","requinoa","retiro","rinconada","rio bueno","rio claro","rio hurtado","rio ibanez","rio negro","rio verde","romeral","saavedra","sagrada familia","salamanca","san antonio","san bernardo","san carlos","san clemente","san esteban","san fabian","san felipe","san fernando","san gregorio","san ignacio","san javier","san joaquin","san jose de maipo","san juan de la costa","san miguel","san nicolas","san pablo","san pedro","san pedro de atacama","san pedro de la paz","san rafael","san ramon","san rosendo","san vicente","santa barbara","santa cruz","santa juana","santa maria","santiago","santo domingo","sierra gorda","talagante","talca","talcahuano","taltal","temuco","teno","teodoro schmidt","tierra amarilla","tiltil","timaukel","tirua","tocopilla","tolten","tome","torres del paine","tortel","traiguen","treguaco","tucapel","valdivia","vallenar","valparaiso","vichuquen","victoria","vicuna","vilcun","villa alegre","villa alemana","villarrica","vina del mar","vitacura","yerbas buenas","yumbel","yungay","zapallar",
  "chicureo","batuco","nos","renaca","curauma","la calera","llay llay","til til","san vicente de tagua tagua","coihaique","puerto natales","santiago centro","san francisco de mostazal"
]);

const COMMUNE_ALIASES = {
  "santiago centro": "santiago",
  "stgo": "santiago",
  "stgo centro": "santiago",
  "la calera": "calera",
  "llay llay": "llaillay",
  "llay-llay": "llaillay",
  "til til": "tiltil",
  "til-til": "tiltil",
  "puerto natales": "natales",
  "coihaique": "coyhaique",
  "aisen": "aysen",
  "puerto aysen": "aysen",
  "chicureo": "colina",
  "renaca": "vina del mar",
  "san vicente de tagua tagua": "san vicente",
  "san francisco de mostazal": "mostazal",
  "est central": "estacion central",
  "pac": "pedro aguirre cerda",
};

function normalizeText(str) {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/gi, "n")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function isKnownChileCommune(city) {
  const rawNorm = normalizeText(city).replace(/[^a-z\s,-]/g, " ").replace(/\s+/g, " ").trim();
  if (!rawNorm) return false;
  const resolved = COMMUNE_ALIASES[rawNorm] || rawNorm;
  if (CHILE_COMMUNES_SET.has(rawNorm) || CHILE_COMMUNES_SET.has(resolved)) return true;
  const firstPart = rawNorm.split(",")[0].trim();
  const firstResolved = COMMUNE_ALIASES[firstPart] || firstPart;
  return CHILE_COMMUNES_SET.has(firstPart) || CHILE_COMMUNES_SET.has(firstResolved);
}

const PLACEHOLDER_REGEX = /^(no especificada|no registrada|sin direccion|sin dirección|por definir|por confirmar|pendiente|a convenir|n\/a|na|s\/d|sin datos|ninguna|ninguno|none|null|undefined|test|prueba|asdf+|qwer+|xxxx+|aaaa+|[\.\-\_\,\;\:\s\/]+)$/i;
const COMPLEMENT_START_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|condominio|cond\.?|etapa|sector|manzana|mz\.?|portal|modulo|módulo|estacionamiento|conserjeria|conserjería|recepcion|recepción)\b/i;
const COMPLEMENT_ONLY_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|conserjeria|conserjería|recepcion|recepción)(\s*(n[°ºo]?\.?|#|-)?\s*[a-z0-9\-]+){0,3}\s*$/i;
const STREET_PREFIX_REGEX = /\b(av\.?|avda\.?|avenida|calle|c\/|pasaje|pje\.?|psje\.?|camino|cno\.?|alameda|diagonal|paseo|boulevard|blvd\.?|carretera|ruta|circunvalacion|costanera|gran avenida|los |las |santa |san |presidente |general |doctor |dr\.?|pedro |manuel |jose |juan |carlos |luis |francisco |antonio |arturo |bernardo |ramon |diego |miguel |el |la )\b/i;
const RURAL_VALID_REGEX = /\b(s\/n|sin\s+num(ero)?|km\.?\s*\d+|kil[oó]metro\s*\d+|parcela\s*#?\s*[a-z0-9]+|lote\s*#?\s*[a-z0-9]+|sitio\s*#?\s*[a-z0-9]+|hijuela\s*#?\s*[a-z0-9]+|fundo\b|chacra\b|ruta\s*[a-z0-9\-]+)\b/i;
const GENERIC_CITY_REGEX = /^(chile|region metropolitana|región metropolitana|rm|metropolitana|r\.m\.|no especificada|no registrada|sin comuna|por definir|-|\.)$/i;
const PICKUP_REGEX = /(retiro\s+en\s+(tienda|sucursal|bodega|punto|agencia|local|oficina)|punto\s+de\s+retiro|sucursal\s+ñuñoa|sucursal\s+nunoa|pickup|pick\s*up|shop\s*point|click\s*&?\s*collect|agencia\s+(starken|blue|chilexpress|correos)|sucursal\s+(starken|blue|chilexpress|correos))/i;

function isPickupOrder(order) {
  const cat = normalizeText(order?.categoria_entrega);
  if (cat === "retiro" || cat.includes("shop point") || cat === "pos") return true;
  const op = normalizeText(order?.operador);
  if (op.includes("sucursal") || op.includes("retiro")) return true;
  const method = normalizeText(order?.shipping_method);
  if (PICKUP_REGEX.test(method)) return true;
  return false;
}

function hasStreetAndNumber(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.length < 5) return false;
  return /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(trimmed) && /\d/.test(trimmed) && !COMPLEMENT_ONLY_REGEX.test(normalizeText(trimmed));
}

function looksLikePhoneOrRut(text) {
  const clean = String(text || "").trim();
  const digits = clean.replace(/[^\d]/g, "");
  if (/^\+?56\s*9\s*\d{8}$/.test(clean.replace(/[\-\s]/g, ""))) return true;
  if (/^9\d{8}$/.test(clean.replace(/[\-\s]/g, ""))) return true;
  if (/^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$/.test(clean)) return true;
  if (/^\d{7}$/.test(clean) && digits.length === 7) return true;
  return false;
}

function evaluateOrderAddressNode(order) {
  if (!order) {
    return { status: "invalid", issues: [{ code: "EMPTY_ADDRESS", severity: "error", message: "Pedido sin dirección." }], suggestion: null };
  }

  // Respetar verificación manual explícita guardada en BD
  if (order.address_validation_status === "verified_manual") {
    return { status: "verified_manual", issues: [], suggestion: null };
  }

  if (isPickupOrder(order)) {
    return { status: "skipped", issues: [], suggestion: null };
  }

  const rawAddr = String(order.shipping_address || "").trim();
  const rawComp = String(order.shipping_complement || "").trim();
  const rawCity = String(order.shipping_city || "").trim();
  const normAddr = normalizeText(rawAddr);
  const normComp = normalizeText(rawComp);
  const normCity = normalizeText(rawCity);

  const issues = [];
  let suggestion = null;

  if (!rawAddr || PLACEHOLDER_REGEX.test(normAddr)) {
    if (rawComp && hasStreetAndNumber(rawComp)) {
      issues.push({
        code: "ADDRESS_IN_COMPLEMENT",
        severity: "error",
        message: "Dirección vacía, pero el campo Complemento contiene calle con numeración.",
      });
      suggestion = { shipping_address: rawComp, shipping_complement: "", shipping_city: rawCity, confidence: "high", can_autofix: true };
    } else {
      issues.push({
        code: "EMPTY_ADDRESS",
        severity: "error",
        message: "La dirección de despacho está vacía o es inválida.",
      });
    }
  } else if (looksLikePhoneOrRut(rawAddr)) {
    issues.push({
      code: "PHONE_OR_RUT_IN_ADDRESS",
      severity: "error",
      message: "La dirección contiene un teléfono, RUT o código postal en vez de calle.",
    });
  } else if (/^[\d\s\-\.\#\/]+$/.test(rawAddr)) {
    issues.push({
      code: "ONLY_NUMBERS",
      severity: "error",
      message: "La dirección solo contiene números (falta nombre de calle).",
    });
  } else {
    const lettersCount = (rawAddr.match(/[a-zA-ZáéíóúÁÉÍÓÚñÑ]/g) || []).length;
    const hasDigit = /\d/.test(rawAddr);
    const isRuralMarker = RURAL_VALID_REGEX.test(normAddr);
    const addrLooksLikeComplementOnly = COMPLEMENT_ONLY_REGEX.test(normAddr);
    const addrStartsWithComplement = COMPLEMENT_START_REGEX.test(normAddr) && !STREET_PREFIX_REGEX.test(normAddr);

    if (lettersCount < 3 || rawAddr.length < 4) {
      issues.push({
        code: "TOO_SHORT_ADDRESS",
        severity: "error",
        message: "La dirección es demasiado corta o incompleta.",
      });
    }

    if (addrLooksLikeComplementOnly) {
      issues.push({
        code: rawComp && hasStreetAndNumber(rawComp) ? "ADDRESS_IN_COMPLEMENT" : "COMPLEMENT_ONLY_IN_ADDRESS",
        severity: "error",
        message: rawComp && hasStreetAndNumber(rawComp)
          ? `Dirección contiene solo un complemento ("${rawAddr}") y la calle está en Complemento.`
          : `Dirección contiene solo un complemento ("${rawAddr}") sin nombre de calle.`,
      });
    } else if (addrStartsWithComplement && rawComp && STREET_PREFIX_REGEX.test(normComp) && /\d/.test(rawComp)) {
      issues.push({
        code: "ADDRESS_IN_COMPLEMENT",
        severity: "error",
        message: "La dirección y el complemento están invertidos.",
      });
    }

    if (!hasDigit && !addrLooksLikeComplementOnly) {
      if (isRuralMarker) {
        issues.push({
          code: "RURAL_NO_NUMBER",
          severity: "warning",
          message: "Dirección rural/parcela sin numeración explícita.",
        });
      } else {
        const compLeadingNumMatch = rawComp.match(/^\s*(?:n[°ºo]?\.?\s*|#\s*)?(\d{1,5}[a-zA-Z]?)\b(.*)$/);
        if (compLeadingNumMatch && !COMPLEMENT_START_REGEX.test(normComp)) {
          issues.push({
            code: "NUMBER_IN_COMPLEMENT",
            severity: "error",
            message: `Dirección sin numeración; el número ("${compLeadingNumMatch[1]}") aparece en Complemento.`,
          });
        } else {
          issues.push({
            code: "MISSING_NUMBER",
            severity: "error",
            message: "La dirección no incluye numeración de calle.",
          });
        }
      }
    }

    if (/(.)\1{4,}/.test(normAddr)) {
      issues.push({
        code: "GIBBERISH_ADDRESS",
        severity: "error",
        message: "La dirección contiene caracteres repetidos sospechosos.",
      });
    }
  }

  if (!rawCity || GENERIC_CITY_REGEX.test(normCity)) {
    issues.push({
      code: "MISSING_CITY",
      severity: "error",
      message: "Falta indicar una comuna válida.",
    });
  } else if (/^\d+$/.test(rawCity)) {
    issues.push({
      code: "INVALID_CITY_NUMBERS",
      severity: "error",
      message: `La comuna "${rawCity}" solo contiene números.`,
    });
  } else if (!isKnownChileCommune(rawCity)) {
    issues.push({
      code: "UNKNOWN_COMMUNE",
      severity: "warning",
      message: `Comuna "${rawCity}" no reconocida en el catálogo de Chile.`,
    });
  }

  const hasError = issues.some((i) => i.severity === "error");
  const hasWarning = issues.some((i) => i.severity === "warning");

  return {
    status: hasError ? "invalid" : (hasWarning ? "warning" : "valid"),
    issues,
    suggestion,
  };
}

module.exports = {
  evaluateOrderAddressNode,
  isKnownChileCommune,
  normalizeText,
};
