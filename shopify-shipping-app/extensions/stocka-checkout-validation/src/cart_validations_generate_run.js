// Shopify Cart & Checkout Validation Function (API 2026-07: cart.validations.generate.run)
// Strictly gated on CHECKOUT_COMPLETION so it never locks cart edits (Add/Remove items).
// Highlights $.cart.deliveryGroups[0].deliveryAddress.city with a clear Spanish message if
// the buyer typed an invalid or uncovered comuna under the active Stocka profile.

const ALIASES = {
  stgo: "santiago",
  "santiago centro": "santiago",
  "stgo centro": "santiago",
  vina: "vina del mar",
  "vina d mar": "vina del mar",
  valpo: "valparaiso",
  conce: "concepcion",
  "pte alto": "puente alto",
  puente: "puente alto",
  "pto montt": "puerto montt",
  "pto varas": "puerto varas",
  "pto natales": "natales",
  "puerto natales": "natales",
  "pto aysen": "aysen",
  "puerto aysen": "aysen",
  aisen: "aysen",
  coihaique: "coyhaique",
  "til til": "tiltil",
  "llay llay": "llaillay",
  llayllay: "llaillay",
  marchigue: "marchihue",
  paihuano: "paiguano",
  "san vicente": "san vicente de tagua tagua",
  "o higgins": "ohiggins",
  "est central": "estacion central",
  pac: "pedro aguirre cerda",
  "san jose maipo": "san jose de maipo",
  "calera tango": "calera de tango",
  "isla maipo": "isla de maipo",
  "la calera": "calera",
  "cabo hornos": "cabo de hornos",
  "alto bio bio": "alto biobio",
  spdlp: "san pedro de la paz"
};

const ACCENT_MAP = {
  á: "a", à: "a", ä: "a", â: "a", ã: "a",
  é: "e", è: "e", ë: "e", ê: "e",
  í: "i", ì: "i", ï: "i", î: "i",
  ó: "o", ò: "o", ö: "o", ô: "o", õ: "o",
  ú: "u", ù: "u", ü: "u", û: "u",
  ñ: "n", ç: "c"
};

function normalizeComuna(raw) {
  if (!raw) return "";
  const lower = String(raw).toLowerCase();
  let out = "";
  let prevSpace = true;
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    const mapped = ACCENT_MAP[ch] || ch;
    const code = mapped.charCodeAt(0);
    const isAlphaNum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (isAlphaNum) {
      out += mapped;
      prevSpace = false;
    } else if (mapped === "'" || mapped === "\u2019" || mapped === "`") {
      // Strip apostrophes
    } else if (!prevSpace) {
      out += " ";
      prevSpace = true;
    }
  }
  const trimmed = prevSpace && out.length > 0 ? out.slice(0, -1) : out;
  return ALIASES[trimmed] || trimmed;
}

function extractRegion2(provinceCode) {
  if (!provinceCode) return "";
  const up = String(provinceCode).trim().toUpperCase();
  if (up.length === 5 && up.startsWith("CL-")) return up.slice(3);
  if (up.length === 2) return up;
  return "";
}

function levenshteinBounded(a, b, maxDist) {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > maxDist) return maxDist + 1;
  if (al === 0) return bl;
  if (bl === 0) return al;

  let prev = new Array(bl + 1);
  let curr = new Array(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;

  for (let i = 1; i <= al; i++) {
    curr[0] = i;
    let rowMin = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= bl; j++) {
      const cost = ac === b.charCodeAt(j - 1) ? 0 : 1;
      let val = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      if (ins < val) val = ins;
      if (sub < val) val = sub;
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[bl];
}

function hasComunaCoverage(m1, m2, region2, normCity) {
  if (!normCity) return false;
  if (region2) {
    const exact = `\n${region2}:${normCity}|`;
    if ((m1 && m1.indexOf(exact) !== -1) || (m2 && m2.indexOf(exact) !== -1)) return true;
  }
  const cross = `:${normCity}|`;
  if ((m1 && m1.indexOf(cross) !== -1) || (m2 && m2.indexOf(cross) !== -1)) return true;

  if (region2 && normCity.length >= 4) {
    const maxDist = normCity.length >= 7 ? 2 : 1;
    const regPrefix = `\n${region2}:`;
    for (let s = 0; s < 2; s++) {
      const src = s === 0 ? m1 : m2;
      if (!src) continue;
      let pos = 0;
      while (true) {
        const idx = src.indexOf(regPrefix, pos);
        if (idx === -1) break;
        const nameStart = idx + regPrefix.length;
        const pipeIdx = src.indexOf("|", nameStart);
        if (pipeIdx === -1) break;
        const candidate = src.slice(nameStart, pipeIdx);
        if (levenshteinBounded(normCity, candidate, maxDist) <= maxDist) {
          return true;
        }
        pos = pipeIdx + 1;
      }
    }
  }
  return false;
}

export function cartValidationsGenerateRun(input) {
  // Never block cart mutations (adding/removing products); only validate when finalizing checkout
  const step = input?.buyerJourney?.step;
  if (step !== "CHECKOUT_COMPLETION") {
    return { operations: [{ validationAdd: { errors: [] } }] };
  }

  const val = input?.validation;
  const cfgRaw = val?.cfg?.value;
  if (!cfgRaw) {
    return { operations: [{ validationAdd: { errors: [] } }] };
  }

  let cfg;
  try {
    cfg = JSON.parse(cfgRaw);
  } catch (_e) {
    return { operations: [{ validationAdd: { errors: [] } }] };
  }

  const m1 = val?.m1?.value || "";
  const m2 = val?.m2?.value || "";
  const attrComuna = normalizeComuna(input?.cart?.comunaAttr?.value || "");
  const attrRegion = extractRegion2(input?.cart?.regionAttr?.value || "");
  const groups = input?.cart?.deliveryGroups || [];
  const errors = [];

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const selected = group.selectedDeliveryOption;

    // Never block Local Pickup ("Retiro en tienda") or Pickup Point orders
    if (selected?.deliveryMethodType === "PICK_UP" || selected?.deliveryMethodType === "PICKUP_POINT") {
      continue;
    }

    const addr = group.deliveryAddress || {};
    if (addr.countryCode && addr.countryCode !== "CL") continue;

    const region2 = extractRegion2(addr.provinceCode) || attrRegion;
    const cityNorm = normalizeComuna(addr.city);

    if (!cityNorm && !attrComuna) {
      errors.push({
        localizedMessage: "Por favor ingresa tu comuna en el campo Ciudad para calcular el despacho.",
        target: `$.cart.deliveryGroups[${i}].deliveryAddress.city`
      });
      continue;
    }

    const covered =
      (cityNorm && hasComunaCoverage(m1, m2, region2, cityNorm)) ||
      (attrComuna && hasComunaCoverage(m1, m2, region2, attrComuna));

    if (!covered) {
      errors.push({
        localizedMessage:
          cfg.msg ||
          "Lo sentimos, la comuna ingresada no fue reconocida o no cuenta con cobertura de despacho.",
        target: `$.cart.deliveryGroups[${i}].deliveryAddress.city`
      });
    }
  }

  return {
    operations: [
      {
        validationAdd: {
          errors
        }
      }
    ]
  };
}
