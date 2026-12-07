// =========================================================================================
// WMS STOCKA - Motor Compartido de Validación Determinística de Direcciones (Capa 1 - Deno/TS)
// Usado por Edge Function validate-address y webhooks de ingreso de pedidos.
// =========================================================================================

export type AddressValidationStatus =
  | "valid"
  | "warning"
  | "invalid"
  | "verified_manual"
  | "skipped";

export interface AddressIssue {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface AddressSuggestion {
  shipping_address: string;
  shipping_complement: string;
  shipping_city: string;
  confidence: "high" | "medium" | "low";
  source: string;
  reason?: string;
  can_autofix?: boolean;
  lat?: number | null;
  lng?: number | null;
  formatted_address?: string | null;
  location_type?: string | null;
}

export interface AddressEvalInput {
  shipping_address?: string | null;
  shipping_complement?: string | null;
  shipping_city?: string | null;
  categoria_entrega?: string | null;
  operador?: string | null;
  shipping_method?: string | null;
  courier?: string | null;
}

export interface AddressEvalResult {
  status: AddressValidationStatus;
  issues: AddressIssue[];
  suggestion: AddressSuggestion | null;
  source: string;
  needsAI: boolean;
  needsGeocode: boolean;
  signature: string;
}

export const CHILE_COMMUNES_SET = new Set<string>([
  "algarrobo","alhue","alto biobio","alto del carmen","alto hospicio","ancud","andacollo","angol","antartica","antofagasta","antuco","arauco","arica","aysen","buin","bulnes","cabildo","cabo de hornos","cabrero","calama","calbuco","caldera","calera","calera de tango","calle larga","camarones","camina","canela","canete","carahue","cartagena","casablanca","castro","catemu","cauquenes","cerrillos","cerro navia","chaiten","chanaral","chanco","chepica","chiguayante","chile chico","chillan","chillan viejo","chimbarongo","cholchol","chonchi","cisnes","cobquecura","cochamo","cochrane","codegua","coelemu","coihueco","coinco","colbun","colchane","colina","collipulli","coltauco","combarbala","concepcion","conchali","concon","constitucion","contulmo","copiapo","coquimbo","coronel","corral","coyhaique","cunco","curacautin","curacavi","curaco de velez","curanilahue","curarrehue","curepto","curico","dalcahue","diego de almagro","donihue","el bosque","el carmen","el monte","el quisco","el tabo","empedrado","ercilla","estacion central","florida","freire","freirina","fresia","frutillar","futaleufu","futrono","galvarino","general lagos","gorbea","graneros","guaitecas","hijuelas","hualaihue","hualane","hualpen","hualqui","huara","huasco","huechuraba","illapel","independencia","iquique","isla de maipo","isla de pascua","juan fernandez","la cisterna","la cruz","la estrella","la florida","la granja","la higuera","la ligua","la pintana","la reina","la serena","la union","lago ranco","lago verde","laguna blanca","laja","lampa","lanco","las cabras","las condes","lautaro","lebu","licanten","limache","linares","litueche","llaillay","llanquihue","lo barnechea","lo espejo","lo prado","lolol","loncoche","longavi","lonquimay","los alamos","los andes","los angeles","los lagos","los muermos","los sauces","los vilos","lota","lumaco","machali","macul","mafil","maipu","malloa","marchihue","maria elena","maria pinto","mariquina","maule","maullin","mejillones","melipeuco","melipilla","molina","monte patria","mostazal","mulchen","nacimiento","nancagua","natales","navidad","negrete","ninhue","niquen","nogales","nueva imperial","nunoa","ohiggins","olivar","ollague","olmue","osorno","ovalle","padre hurtado","padre las casas","paiguano","paillaco","paine","palena","palmilla","panguipulli","panquehue","papudo","paredones","parral","pedro aguirre cerda","pelarco","pelluhue","pemuco","penaflor","penalolen","pencahue","penco","peralillo","perquenco","petorca","peumo","pica","pichidegua","pichilemu","pinto","pirque","pitrufquen","placilla","portezuelo","porvenir","pozo almonte","primavera","providencia","puchuncavi","pucon","pudahuel","puente alto","puerto montt","puerto octay","puerto varas","pumanque","punitaqui","punta arenas","puqueldon","puren","purranque","putaendo","putre","puyehue","queilen","quellon","quemchi","quilaco","quilicura","quilleco","quillon","quillota","quilpue","quinchao","quinta de tilcoco","quinta normal","quintero","quirihue","rancagua","ranquil","rauco","recoleta","renaico","renca","rengo","requinoa","retiro","rinconada","rio bueno","rio claro","rio hurtado","rio ibanez","rio negro","rio verde","romeral","saavedra","sagrada familia","salamanca","san antonio","san bernardo","san carlos","san clemente","san esteban","san fabian","san felipe","san fernando","san gregorio","san ignacio","san javier","san joaquin","san jose de maipo","san juan de la costa","san miguel","san nicolas","san pablo","san pedro","san pedro de atacama","san pedro de la paz","san rafael","san ramon","san rosendo","san vicente","santa barbara","santa cruz","santa juana","santa maria","santiago","santo domingo","sierra gorda","talagante","talca","talcahuano","taltal","temuco","teno","teodoro schmidt","tierra amarilla","tiltil","timaukel","tirua","tocopilla","tolten","tome","torres del paine","tortel","traiguen","treguaco","tucapel","valdivia","vallenar","valparaiso","vichuquen","victoria","vicuna","vilcun","villa alegre","villa alemana","villarrica","vina del mar","vitacura","yerbas buenas","yumbel","yungay","zapallar",
  "chicureo","batuco","lampa","nos","reñaca","renaca","curauma","placilla de penuelas","lonquen","calera","la calera","llay llay","til til","san vicente de tagua tagua","coyhaique","coihaique","puerto natales","santiago centro","san francisco de mostazal"
]);

export const COMMUNE_ALIASES: Record<string, string> = {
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
  "cabo de hornos": "cabo de hornos",
  "puerto williams": "cabo de hornos",
  "est central": "estacion central",
  "pac": "pedro aguirre cerda",
  "nunoa": "nunoa",
  "penalolen": "penalolen",
  "maipu": "maipu",
  "conchali": "conchali",
  "concon": "concon",
  "quilpue": "quilpue",
  "vina del mar": "vina del mar",
  "valparaiso": "valparaiso",
  "concepcion": "concepcion",
  "chillan": "chillan",
  "curico": "curico",
  "copiapo": "copiapo",
  "los angeles": "los angeles",
  "pucon": "pucon",
  "san joaquin": "san joaquin",
  "san ramon": "san ramon",
  "los alamos": "los alamos",
  "rio bueno": "rio bueno",
  "santa barbara": "santa barbara",
};

export function normalizeText(str: string | null | undefined): string {
  return String(str || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/gi, "n")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCommune(city: string | null | undefined): string {
  const n = normalizeText(city).replace(/[^a-z\s-]/g, " ").replace(/\s+/g, " ").trim();
  if (!n) return "";
  return COMMUNE_ALIASES[n] || n;
}

export function isKnownChileCommune(city: string | null | undefined): boolean {
  const rawNorm = normalizeText(city).replace(/[^a-z\s-]/g, " ").replace(/\s+/g, " ").trim();
  if (!rawNorm) return false;
  const resolved = COMMUNE_ALIASES[rawNorm] || rawNorm;
  if (CHILE_COMMUNES_SET.has(rawNorm) || CHILE_COMMUNES_SET.has(resolved)) return true;
  // Revisar si contiene comuna separada por coma (ej. "Providencia, Región Metropolitana")
  const firstPart = rawNorm.split(",")[0].trim();
  const firstResolved = COMMUNE_ALIASES[firstPart] || firstPart;
  return CHILE_COMMUNES_SET.has(firstPart) || CHILE_COMMUNES_SET.has(firstResolved);
}

export function buildAddressSignature(
  address?: string | null,
  complement?: string | null,
  city?: string | null
): string {
  return `${normalizeText(address)}||${normalizeText(complement)}||${normalizeText(city)}`;
}

const PLACEHOLDER_REGEX = /^(no especificada|no registrada|sin direccion|sin dirección|por definir|por confirmar|pendiente|a convenir|n\/a|na|s\/d|sin datos|ninguna|ninguno|none|null|undefined|test|prueba|asdf+|qwer+|xxxx+|aaaa+|[\.\-\_\,\;\:\s\/]+)$/i;

const COMPLEMENT_START_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|condominio|cond\.?|etapa|sector|manzana|mz\.?|portal|modulo|módulo|estacionamiento|conserjeria|conserjería|recepcion|recepción)\b/i;

const COMPLEMENT_ONLY_REGEX = /^(depto\.?|dpto\.?|departamento|dept\.?|of\.?|oficina|casa|torre|bloque|block|blk|piso|local|loc\.?|bodega|interior|int\.?|edificio|edif\.?|conserjeria|conserjería|recepcion|recepción)(\s*(n[°ºo]?\.?|#|-)?\s*[a-z0-9\-]+){0,3}\s*$/i;

const STREET_PREFIX_REGEX = /\b(av\.?|avda\.?|avenida|calle|c\/|pasaje|pje\.?|psje\.?|camino|cno\.?|alameda|diagonal|paseo|boulevard|blvd\.?|carretera|ruta|circunvalacion|costanera|gran avenida|los |las |santa |san |presidente |general |doctor |dr\.?|pedro |manuel |jose |juan |carlos |luis |francisco |antonio |arturo |bernardo |ramon |diego |miguel |el |la )\b/i;

const RURAL_VALID_REGEX = /\b(s\/n|sin\s+num(ero)?|km\.?\s*\d+|kil[oó]metro\s*\d+|parcela\s*#?\s*[a-z0-9]+|lote\s*#?\s*[a-z0-9]+|sitio\s*#?\s*[a-z0-9]+|hijuela\s*#?\s*[a-z0-9]+|fundo\b|chacra\b|ruta\s*[a-z0-9\-]+)\b/i;

const GENERIC_CITY_REGEX = /^(chile|region metropolitana|región metropolitana|rm|metropolitana|r\.m\.|no especificada|no registrada|sin comuna|por definir|-|\.)$/i;

const PICKUP_REGEX = /(retiro\s+en\s+(tienda|sucursal|bodega|punto|agencia|local|oficina)|punto\s+de\s+retiro|sucursal\s+ñuñoa|sucursal\s+nunoa|pickup|pick\s*up|shop\s*point|click\s*&?\s*collect|agencia\s+(starken|blue|chilexpress|correos)|sucursal\s+(starken|blue|chilexpress|correos))/i;

function isPickupOrder(input: AddressEvalInput): boolean {
  const cat = normalizeText(input.categoria_entrega);
  if (cat === "retiro" || cat.includes("shop point") || cat === "pos") return true;

  const op = normalizeText(input.operador);
  if (op.includes("sucursal") || op.includes("retiro")) return true;

  const method = normalizeText(input.shipping_method);
  if (PICKUP_REGEX.test(method)) return true;

  const addr = normalizeText(input.shipping_address);
  if (addr.includes("punto de retiro stocka") || addr.includes("campo de deportes 405") && method.includes("retiro")) {
    return true;
  }
  return false;
}

function hasStreetAndNumber(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 5) return false;
  const hasLetters = /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(trimmed);
  const hasNumber = /\d/.test(trimmed);
  return hasLetters && hasNumber && !COMPLEMENT_ONLY_REGEX.test(normalizeText(trimmed));
}

function looksLikePhoneOrRut(text: string): boolean {
  const clean = text.trim();
  // Teléfono chileno (+569XXXXXXXX o 9XXXXXXXX o 569XXXXXXXX)
  const digits = clean.replace(/[^\d]/g, "");
  if (/^\+?56\s*9\s*\d{8}$/.test(clean.replace(/[\-\s]/g, ""))) return true;
  if (/^9\d{8}$/.test(clean.replace(/[\-\s]/g, ""))) return true;
  // RUT chileno (12.345.678-9 o 12345678-k)
  if (/^\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]$/.test(clean)) return true;
  // Código postal de 7 dígitos solo
  if (/^\d{7}$/.test(clean) && digits.length === 7) return true;
  return false;
}

export function evaluateAddressDeterministic(input: AddressEvalInput): AddressEvalResult {
  const rawAddr = String(input.shipping_address || "").trim();
  const rawComp = String(input.shipping_complement || "").trim();
  const rawCity = String(input.shipping_city || "").trim();
  const normAddr = normalizeText(rawAddr);
  const normComp = normalizeText(rawComp);
  const normCity = normalizeText(rawCity);
  const signature = buildAddressSignature(rawAddr, rawComp, rawCity);

  if (isPickupOrder(input)) {
    return {
      status: "skipped",
      issues: [],
      suggestion: null,
      source: "rules",
      needsAI: false,
      needsGeocode: false,
      signature,
    };
  }

  const issues: AddressIssue[] = [];
  let suggestion: AddressSuggestion | null = null;
  let needsAI = false;

  // 1. Dirección vacía o placeholder
  if (!rawAddr || PLACEHOLDER_REGEX.test(normAddr)) {
    // Revisar si la dirección real fue escrita en el campo complemento
    if (rawComp && hasStreetAndNumber(rawComp)) {
      issues.push({
        code: "ADDRESS_IN_COMPLEMENT",
        severity: "error",
        message: "La dirección principal está vacía, pero el complemento contiene una calle con numeración.",
      });
      suggestion = {
        shipping_address: rawComp,
        shipping_complement: "",
        shipping_city: rawCity,
        confidence: "high",
        source: "rules",
        reason: "Se movió la dirección desde Complemento hacia Dirección.",
        can_autofix: true,
      };
    } else {
      issues.push({
        code: "EMPTY_ADDRESS",
        severity: "error",
        message: "La dirección de despacho está vacía o contiene texto genérico no válido.",
      });
    }
  } else {
    // 2. Revisar si escribió un teléfono, RUT o código postal en lugar de la dirección
    if (looksLikePhoneOrRut(rawAddr)) {
      issues.push({
        code: "PHONE_OR_RUT_IN_ADDRESS",
        severity: "error",
        message: "El campo dirección parece contener un teléfono, RUT o código postal en lugar de una calle.",
      });
      if (rawComp && hasStreetAndNumber(rawComp)) {
        issues.push({
          code: "ADDRESS_IN_COMPLEMENT",
          severity: "error",
          message: "Se detectó una dirección válida en el campo Complemento.",
        });
        suggestion = {
          shipping_address: rawComp,
          shipping_complement: "",
          shipping_city: rawCity,
          confidence: "high",
          source: "rules",
          reason: "La dirección estaba en Complemento y el campo principal tenía solo un número/código.",
          can_autofix: true,
        };
      }
    } else if (/^[\d\s\-\.\#\/]+$/.test(rawAddr)) {
      // 3. Solo números
      const digitsOnly = rawAddr.replace(/[^\d]/g, "");
      if (rawComp && /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(rawComp)) {
        // Caso frecuente: puso el número en Dirección y la calle en Complemento (o toda la calle en Complemento)
        const compHasNum = /\d/.test(rawComp);
        issues.push({
          code: "ONLY_NUMBERS",
          severity: "error",
          message: "La dirección principal solo contiene números (sin nombre de calle).",
        });
        issues.push({
          code: "ADDRESS_IN_COMPLEMENT",
          severity: "error",
          message: "El nombre de calle parece estar escrito en el campo Complemento.",
        });
        if (!compHasNum && digitsOnly.length >= 1 && digitsOnly.length <= 5) {
          suggestion = {
            shipping_address: `${rawComp} ${digitsOnly}`.trim(),
            shipping_complement: "",
            shipping_city: rawCity,
            confidence: "high",
            source: "rules",
            reason: "Se unió la calle ubicada en Complemento con la numeración.",
            can_autofix: true,
          };
        } else if (hasStreetAndNumber(rawComp)) {
          suggestion = {
            shipping_address: rawComp,
            shipping_complement: digitsOnly.length <= 5 ? `Depto/Casa ${rawAddr}` : "",
            shipping_city: rawCity,
            confidence: "medium",
            source: "rules",
            reason: "Se movió la calle con numeración desde Complemento hacia Dirección.",
            can_autofix: false,
          };
          needsAI = true;
        } else {
          needsAI = true;
        }
      } else {
        issues.push({
          code: "ONLY_NUMBERS",
          severity: "error",
          message: "La dirección contiene únicamente números y no indica nombre de calle.",
        });
      }
    } else {
      const lettersCount = (rawAddr.match(/[a-zA-ZáéíóúÁÉÍÓÚñÑ]/g) || []).length;
      const hasDigit = /\d/.test(rawAddr);
      const isRuralMarker = RURAL_VALID_REGEX.test(normAddr);

      // 4. Demasiado corta o sin letras suficientes
      if (lettersCount < 3 || rawAddr.length < 4) {
        issues.push({
          code: "TOO_SHORT_ADDRESS",
          severity: "error",
          message: "La dirección es demasiado corta o incompleta.",
        });
        if (rawComp && hasStreetAndNumber(rawComp)) {
          issues.push({
            code: "ADDRESS_IN_COMPLEMENT",
            severity: "error",
            message: "Se detectó la dirección completa dentro del campo Complemento.",
          });
          suggestion = {
            shipping_address: rawComp,
            shipping_complement: rawAddr,
            shipping_city: rawCity,
            confidence: "high",
            source: "rules",
            reason: "Se intercambiaron Dirección y Complemento.",
            can_autofix: true,
          };
        }
      }

      // 5. Dirección parece ser SOLO un complemento (ej. "Depto 402", "Casa 12", "Oficina 305")
      const addrLooksLikeComplementOnly = COMPLEMENT_ONLY_REGEX.test(normAddr);
      const addrStartsWithComplement = COMPLEMENT_START_REGEX.test(normAddr) && !STREET_PREFIX_REGEX.test(normAddr);

      if (addrLooksLikeComplementOnly) {
        if (rawComp && hasStreetAndNumber(rawComp)) {
          issues.push({
            code: "ADDRESS_IN_COMPLEMENT",
            severity: "error",
            message: `El campo Dirección contiene un complemento ("${rawAddr}") y la calle real está en Complemento.`,
          });
          suggestion = {
            shipping_address: rawComp,
            shipping_complement: rawAddr,
            shipping_city: rawCity,
            confidence: "high",
            source: "rules",
            reason: "Se invirtieron Dirección y Complemento porque estaban al revés.",
            can_autofix: true,
          };
        } else {
          issues.push({
            code: "COMPLEMENT_ONLY_IN_ADDRESS",
            severity: "error",
            message: `El campo Dirección solo indica un complemento ("${rawAddr}") sin nombre de calle.`,
          });
          if (rawComp) needsAI = true;
        }
      } else if (addrStartsWithComplement && rawComp && STREET_PREFIX_REGEX.test(normComp) && /\d/.test(rawComp)) {
        issues.push({
          code: "ADDRESS_IN_COMPLEMENT",
          severity: "error",
          message: "La dirección y el complemento parecen estar invertidos.",
        });
        suggestion = {
          shipping_address: rawComp,
          shipping_complement: rawAddr,
          shipping_city: rawCity,
          confidence: "medium",
          source: "rules",
          reason: "El campo Complemento parece contener la calle principal.",
          can_autofix: false,
        };
        needsAI = true;
      }

      // 6. Sin numeración en la dirección principal
      if (!hasDigit && !addrLooksLikeComplementOnly) {
        if (isRuralMarker) {
          issues.push({
            code: "RURAL_NO_NUMBER",
            severity: "warning",
            message: "Dirección rural/parcela sin numeración explícita. Confirmar referencias de entrega.",
          });
        } else {
          // Revisar si el número fue escrito al comienzo del complemento (ej. Address: "Av. Providencia", Comp: "1650 Depto 304")
          const compLeadingNumMatch = rawComp.match(/^\s*(?:n[°ºo]?\.?\s*|#\s*)?(\d{1,5}[a-zA-Z]?)\b(.*)$/);
          if (compLeadingNumMatch && !COMPLEMENT_START_REGEX.test(normComp)) {
            const extractedNum = compLeadingNumMatch[1].trim();
            const remainingComp = (compLeadingNumMatch[2] || "").replace(/^[\s,\-\/]+/, "").trim();
            issues.push({
              code: "NUMBER_IN_COMPLEMENT",
              severity: "error",
              message: `La calle no tiene numeración en Dirección, pero parece estar en Complemento ("${extractedNum}").`,
            });
            suggestion = {
              shipping_address: `${rawAddr} ${extractedNum}`.trim(),
              shipping_complement: remainingComp,
              shipping_city: rawCity,
              confidence: "high",
              source: "rules",
              reason: "Se movió la numeración desde el campo Complemento a la Dirección.",
              can_autofix: true,
            };
          } else if (rawComp && hasStreetAndNumber(rawComp)) {
            issues.push({
              code: "ADDRESS_IN_COMPLEMENT",
              severity: "error",
              message: "La dirección principal no tiene número y el campo Complemento contiene calle con numeración.",
            });
            suggestion = {
              shipping_address: rawComp,
              shipping_complement: rawAddr,
              shipping_city: rawCity,
              confidence: "medium",
              source: "rules",
              reason: "La dirección completa parece haber sido escrita en Complemento.",
              can_autofix: false,
            };
            needsAI = true;
          } else {
            issues.push({
              code: "MISSING_NUMBER",
              severity: "error",
              message: "La dirección no incluye numeración de calle (ej. 1234).",
            });
            if (rawComp && /\d/.test(rawComp)) {
              needsAI = true;
            }
          }
        }
      }

      // 7. Palabras sospechosas de instrucción / referencia en vez de dirección
      if (/\b(llamar|avisar|preguntar por|frente a|al lado de|cerca de|retirar|retiro en|no se|sin numero|sin número)\b/i.test(normAddr) && !hasDigit && !isRuralMarker) {
        issues.push({
          code: "REFERENCE_ONLY_ADDRESS",
          severity: "warning",
          message: "La dirección contiene indicaciones o referencias en lugar de una calle con numeración.",
        });
        needsAI = true;
      }

      // 8. Caracteres repetidos sin sentido (ej. "aaaa", "ssssss")
      if (/(.)\1{4,}/.test(normAddr)) {
        issues.push({
          code: "GIBBERISH_ADDRESS",
          severity: "error",
          message: "La dirección contiene caracteres repetidos sospechosos.",
        });
      }
    }
  }

  // 9. Validación de Comuna / Ciudad
  if (!rawCity || GENERIC_CITY_REGEX.test(normCity)) {
    issues.push({
      code: "MISSING_CITY",
      severity: "error",
      message: "Falta indicar una comuna válida de destino.",
    });
    needsAI = true;
  } else if (/^\d+$/.test(rawCity)) {
    issues.push({
      code: "INVALID_CITY_NUMBERS",
      severity: "error",
      message: `La comuna "${rawCity}" contiene solo números.`,
    });
    needsAI = true;
  } else if (!isKnownChileCommune(rawCity)) {
    issues.push({
      code: "UNKNOWN_COMMUNE",
      severity: "warning",
      message: `La comuna "${rawCity}" no coincide con el catálogo oficial de comunas de Chile.`,
    });
    needsAI = true;
  }

  // Determinar severidad final
  const hasError = issues.some((i) => i.severity === "error");
  const hasWarning = issues.some((i) => i.severity === "warning");

  let status: AddressValidationStatus = "valid";
  if (hasError) status = "invalid";
  else if (hasWarning) status = "warning";

  // Si está válida por reglas pero tiene complemento largo o posible ambigüedad, geocode puede confirmar existencia real
  const needsGeocode = status !== "invalid" || Boolean(suggestion);

  return {
    status,
    issues,
    suggestion,
    source: "rules",
    needsAI: needsAI || hasError || hasWarning,
    needsGeocode,
    signature,
  };
}

/**
 * Ejecuta validación rápida Capa 1, guarda el resultado en `orders` (con tolerancia si la
 * migración SQL aún no corre) y, si detecta errores o advertencias, programa en segundo plano
 * la Edge Function `validate-address` (Fase 2: Gemini/OpenAI + Google Maps) sin bloquear el webhook.
 */
export async function scheduleOrderAddressValidation(
  supabase: any,
  orderId: string,
  input: AddressEvalInput,
  opts?: { supabaseUrl?: string; supabaseServiceKey?: string }
): Promise<void> {
  if (!orderId) return;
  try {
    const det = evaluateAddressDeterministic(input);
    const { error } = await supabase
      .from("orders")
      .update({
        address_validation_status: det.status,
        address_validation_issues: det.issues,
        address_validation_suggestion: det.suggestion,
        address_validation_source: det.source,
        address_validated_at: new Date().toISOString(),
      })
      .eq("id", orderId);

    if (error) {
      // Tolerar si la columna todavía no existe en BD para nunca afectar el ingreso del pedido
      return;
    }

    const sbUrl = (opts?.supabaseUrl || Deno.env.get("SUPABASE_URL") || "").trim();
    const sbKey = (opts?.supabaseServiceKey || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
    if (det.needsAI && sbUrl && sbKey) {
      const task = fetch(`${sbUrl}/functions/v1/validate-address`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${sbKey}`,
        },
        body: JSON.stringify({
          orderId,
          shipping_address: input.shipping_address,
          shipping_complement: input.shipping_complement,
          shipping_city: input.shipping_city,
          categoria_entrega: input.categoria_entrega,
          operador: input.operador,
          shipping_method: input.shipping_method,
          courier: input.courier,
          useAI: true,
          useGeocode: true,
          persist: true,
        }),
      }).catch(() => {});

      const edgeRuntime = (globalThis as any).EdgeRuntime;
      if (edgeRuntime && typeof edgeRuntime.waitUntil === "function") {
        edgeRuntime.waitUntil(task);
      }
    }
  } catch (_e) {
    // Nunca interrumpir el flujo principal del webhook
  }
}

