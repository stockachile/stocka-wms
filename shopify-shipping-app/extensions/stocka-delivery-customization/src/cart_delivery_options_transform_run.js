// Shopify Delivery Customization Function (API 2026-07: cart.delivery-options.transform.run)
// Ultra-fast O(1) flat-string metafield lookup (zero JSON.parse over the 346-comuna matrix).
// Works on Shopify Basic / Grow / Advanced / Plus without Carrier-Calculated Shipping (CCS).

const RATE_PREFIX = "_STK|";
const FREE_RATE_TITLE = "_STK|FREE";
const COURIER_CODES = ["s", "b", "k", "c"]; // 0=stocka, 1=bluexpress, 2=starken, 3=chilexpress
const COURIER_ID_BY_CODE = { s: "stocka", b: "bluexpress", k: "starken", c: "chilexpress" };

// Common Chilean abbreviations / spelling variants typed by buyers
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

// Accent map (avoids heavy Intl / Unicode regex overhead in QuickJS WASM)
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
      // Strip apostrophes (O'Higgins -> ohiggins)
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

// Fast bounded Levenshtein distance (early exit if > maxDist)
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

// Finds comuna entry line in m1/m2:
// Line format: \n{REG2}:{comunaKey}|{sIdx},{bIdx},{kIdx},{cIdx}|{dS},{dB},{dK},{dC}|{freeFlag}\n
function findComunaRecord(m1, m2, region2, normCity) {
  if (!normCity) return null;

  // 1. Exact O(1) lookup scoped to buyer's region
  if (region2) {
    const exactNeedle = `\n${region2}:${normCity}|`;
    const found = sliceLineAfter(m1, exactNeedle) || sliceLineAfter(m2, exactNeedle);
    if (found) return parseComunaPayload(region2, normCity, found);
  }

  // 2. Exact O(1) lookup across all regions (handles buyers who chose wrong region or blank province)
  const crossNeedle = `:${normCity}|`;
  const crossFound = sliceLineWithRegion(m1, crossNeedle) || sliceLineWithRegion(m2, crossNeedle);
  if (crossFound) return crossFound;

  // 3. Fuzzy match (Levenshtein <= 2) ONLY within the buyer's region (at most 52 candidates!)
  if (region2 && normCity.length >= 4) {
    const maxDist = normCity.length >= 7 ? 2 : 1;
    let bestDist = maxDist + 1;
    let bestRecord = null;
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
        const dist = levenshteinBounded(normCity, candidate, bestDist - 1);
        if (dist < bestDist) {
          const nl = src.indexOf("\n", pipeIdx);
          const payload = nl === -1 ? src.slice(pipeIdx + 1) : src.slice(pipeIdx + 1, nl);
          bestDist = dist;
          bestRecord = parseComunaPayload(region2, candidate, payload);
          if (bestDist === 1) break;
        }
        pos = pipeIdx + 1;
      }
      if (bestDist === 1) break;
    }
    if (bestRecord) return bestRecord;
  }

  return null;
}

function sliceLineAfter(src, needle) {
  if (!src) return null;
  const idx = src.indexOf(needle);
  if (idx === -1) return null;
  const start = idx + needle.length;
  const end = src.indexOf("\n", start);
  return end === -1 ? src.slice(start) : src.slice(start, end);
}

function sliceLineWithRegion(src, needle) {
  if (!src) return null;
  const idx = src.indexOf(needle);
  if (idx === -1 || idx < 3) return null;
  const lineStart = src.lastIndexOf("\n", idx);
  const reg2 = src.slice(lineStart + 1, idx);
  if (reg2.length !== 2) return null;
  const start = idx + needle.length;
  const end = src.indexOf("\n", start);
  const payload = end === -1 ? src.slice(start) : src.slice(start, end);
  const comuna = needle.slice(1, -1);
  return parseComunaPayload(reg2, comuna, payload);
}

function parseComunaPayload(reg2, comunaKey, payload) {
  const parts = payload.split("|");
  if (parts.length < 3) return null;
  const vecIdxs = parts[0].split(",").map((x) => parseInt(x, 10));
  const days = parts[1].split(",").map((x) => parseInt(x, 10));
  const freeEligible = parts[2] === "1";
  return { reg2, comunaKey, vecIdxs, days, freeEligible };
}

// Looks up a base-36 encoded 7-bracket price vector in table `t` and returns CLP integer for bracketIdx
function lookupBracketPrice(tStr, courierShortCode, vecIdx, bracketIdx) {
  if (!tStr || vecIdx < 0 || bracketIdx < 0 || bracketIdx > 6) return 0;
  const needle = `\n${courierShortCode}${vecIdx}|`;
  const line = sliceLineAfter(tStr, needle);
  if (!line) return 0;
  const cols = line.split(",");
  if (bracketIdx >= cols.length) return 0;
  const raw = cols[bracketIdx];
  if (!raw || raw === "0") return 0;
  return parseInt(raw, 36) || 0;
}

// Parses native Stocka method title `_STK|B2|10764#0` -> { bracketIdx: 2, priceClp: 10764, slotIdx: 0 }
function parseStockaOptionTitle(title) {
  if (!title || !title.startsWith(RATE_PREFIX)) return null;
  if (title === FREE_RATE_TITLE) return { isFree: true, bracketIdx: -1, priceClp: 0, slotIdx: 0 };
  // Format: _STK|B{b}|{price}#{slot}
  const rest = title.slice(RATE_PREFIX.length);
  if (!rest.startsWith("B")) return null;
  const pipeIdx = rest.indexOf("|");
  if (pipeIdx === -1) return null;
  const bracketIdx = parseInt(rest.slice(1, pipeIdx), 10);
  const priceAndSlot = rest.slice(pipeIdx + 1);
  const hashIdx = priceAndSlot.indexOf("#");
  const priceClp = parseInt(hashIdx === -1 ? priceAndSlot : priceAndSlot.slice(0, hashIdx), 10);
  const slotIdx = hashIdx === -1 ? 0 : parseInt(priceAndSlot.slice(hashIdx + 1), 10);
  if (Number.isNaN(bracketIdx) || Number.isNaN(priceClp)) return null;
  return { isFree: false, bracketIdx, priceClp, slotIdx };
}

function formatOptionTitle(cfg, courierCode, transitDays) {
  const base = (cfg.lbl && cfg.lbl[courierCode]) || courierCode;
  if (cfg.td === 1 && transitDays > 0) {
    return `${base} (${transitDays} ${transitDays === 1 ? "día hábil" : "días hábiles"})`;
  }
  return base;
}

function getOrderRules(cfg, reg2, hasStocka) {
  if (reg2 === "RM") {
    return hasStocka ? (cfg.ord?.rm_cov || ["stocka"]) : (cfg.ord?.rm_non || ["cheapest_first"]);
  }
  return cfg.ord?.other || ["cheapest_first"];
}

function sortChosenCouriers(chosen, orderRules) {
  const priorityIds = orderRules.filter((r) => r !== "cheapest_first");
  const cheapestFirst = orderRules.includes("cheapest_first");

  return chosen.sort((a, b) => {
    const aPri = priorityIds.indexOf(a.courierId);
    const bPri = priorityIds.indexOf(b.courierId);
    if (aPri !== -1 && bPri !== -1 && aPri !== bPri) return aPri - bPri;
    if (aPri !== -1 && bPri === -1) return -1;
    if (aPri === -1 && bPri !== -1) return 1;
    if (cheapestFirst && a.priceClp !== b.priceClp) return a.priceClp - b.priceClp;
    return a.priceClp - b.priceClp;
  });
}

/**
 * Main entrypoint for Shopify Delivery Customization Function (`cart.delivery-options.transform.run`).
 */
export function cartDeliveryOptionsTransformRun(input) {
  const dc = input?.deliveryCustomization;
  const cfgRaw = dc?.cfg?.value;
  const tStr = dc?.t?.value || "";
  const m1 = dc?.m1?.value || "";
  const m2 = dc?.m2?.value || "";

  // If app is not configured yet, do not touch checkout delivery options
  if (!cfgRaw) return { operations: [] };

  let cfg;
  try {
    cfg = JSON.parse(cfgRaw);
  } catch (_e) {
    return { operations: [] };
  }

  const operations = [];
  const subtotal = parseFloat(input?.cart?.cost?.subtotalAmount?.amount || "0") || 0;
  const attrComuna = input?.cart?.comunaAttr?.value || "";
  const attrRegion = input?.cart?.regionAttr?.value || "";
  const groups = input?.cart?.deliveryGroups || [];

  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    const addr = group.deliveryAddress || {};
    const options = group.deliveryOptions || [];

    // Partition delivery options into Stocka-managed (`_STK|...`) vs merchant custom rates (never touch custom rates!)
    const stockaOptions = [];
    let freeOption = null;
    let detectedBracketIdx = -1;

    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      const parsed = parseStockaOptionTitle(opt.title);
      if (!parsed) continue;
      if (parsed.isFree) {
        freeOption = opt;
      } else {
        stockaOptions.push({ opt, parsed });
        if (detectedBracketIdx === -1) {
          detectedBracketIdx = parsed.bracketIdx;
        }
      }
    }

    // No Stocka rates in this delivery group (e.g. non-Chile or custom profile)
    if (stockaOptions.length === 0 && !freeOption) continue;

    // Only apply Chile logic when countryCode is CL (or unset during initial checkout render)
    if (addr.countryCode && addr.countryCode !== "CL") continue;

    const region2 = extractRegion2(addr.provinceCode) || extractRegion2(attrRegion);
    const cityNorm = normalizeComuna(addr.city);
    const attrNorm = normalizeComuna(attrComuna);

    // If buyer hasn't entered a city yet AND no cart attribute was provided (e.g., initial checkout load / Apple Pay partial):
    // Hide all Stocka internal `_STK|` slots except the cheapest 1 as a neutral placeholder renamed cleanly,
    // so the buyer never sees 20 raw `_STK|B0|...` codes before typing their comuna!
    if (!cityNorm && !attrNorm) {
      let cheapest = null;
      for (let i = 0; i < stockaOptions.length; i++) {
        if (!cheapest || stockaOptions[i].parsed.priceClp < cheapest.parsed.priceClp) {
          cheapest = stockaOptions[i];
        }
      }
      if (freeOption) {
        operations.push({ deliveryOptionHide: { deliveryOptionHandle: freeOption.handle } });
      }
      for (let i = 0; i < stockaOptions.length; i++) {
        const entry = stockaOptions[i];
        if (cheapest && entry.opt.handle === cheapest.opt.handle) {
          operations.push({
            deliveryOptionRename: {
              deliveryOptionHandle: entry.opt.handle,
              title: "Ingresa tu comuna para calcular el envío exacto"
            }
          });
        } else {
          operations.push({ deliveryOptionHide: { deliveryOptionHandle: entry.opt.handle } });
        }
      }
      continue;
    }

    // Prefer checkout's city field when valid; fall back to Cart Theme Extension selector attribute
    let record = cityNorm ? findComunaRecord(m1, m2, region2, cityNorm) : null;
    if (!record && attrNorm && attrNorm !== cityNorm) {
      record = findComunaRecord(m1, m2, region2, attrNorm);
    }

    // Comuna unrecognized or outside this profile's coverage -> hide ALL Stocka options
    if (!record) {
      if (freeOption) {
        operations.push({ deliveryOptionHide: { deliveryOptionHandle: freeOption.handle } });
      }
      for (let i = 0; i < stockaOptions.length; i++) {
        operations.push({ deliveryOptionHide: { deliveryOptionHandle: stockaOptions[i].opt.handle } });
      }
      continue;
    }

    // Evaluate conditional Free Shipping
    const qualifiesForFree =
      freeOption !== null &&
      cfg.fr?.on === 1 &&
      record.freeEligible &&
      subtotal >= (cfg.fr?.min || 0);

    const hidePaidDueToFree = qualifiesForFree && cfg.fr?.hp === 1;

    // Resolve target price for each active courier in this comuna + weight bracket
    const desired = [];
    if (!hidePaidDueToFree && detectedBracketIdx >= 0) {
      for (let c = 0; c < 4; c++) {
        const vecIdx = record.vecIdxs[c];
        if (vecIdx < 0 || Number.isNaN(vecIdx)) continue;
        const code = COURIER_CODES[c];
        const priceClp = lookupBracketPrice(tStr, code, vecIdx, detectedBracketIdx);
        if (priceClp > 0) {
          desired.push({
            courierCode: code,
            courierId: COURIER_ID_BY_CODE[code],
            priceClp,
            transitDays: record.days[c] || 0
          });
        }
      }
    }

    const hasStockaOption = desired.some((d) => d.courierCode === "s");
    const orderRules = getOrderRules(cfg, record.reg2, hasStockaOption);
    sortChosenCouriers(desired, orderRules);

    // Match each desired courier to an available unclaimed Stocka native slot with the exact price
    const claimedHandles = new Set();
    const keptOrdered = [];

    if (qualifiesForFree && freeOption) {
      claimedHandles.add(freeOption.handle);
      keptOrdered.push({
        handle: freeOption.handle,
        title: cfg.fr?.lbl || "Envío Gratis"
      });
    }

    for (let d = 0; d < desired.length; d++) {
      const target = desired[d];
      let matched = null;
      for (let i = 0; i < stockaOptions.length; i++) {
        const candidate = stockaOptions[i];
        if (claimedHandles.has(candidate.opt.handle)) continue;
        if (candidate.parsed.priceClp === target.priceClp) {
          matched = candidate;
          break;
        }
      }
      if (matched) {
        claimedHandles.add(matched.opt.handle);
        keptOrdered.push({
          handle: matched.opt.handle,
          title: formatOptionTitle(cfg, target.courierCode, target.transitDays)
        });
      }
    }

    // 1. Hide free option if not claimed
    if (freeOption && !claimedHandles.has(freeOption.handle)) {
      operations.push({ deliveryOptionHide: { deliveryOptionHandle: freeOption.handle } });
    }

    // 2. Hide all unclaimed Stocka price slots
    for (let i = 0; i < stockaOptions.length; i++) {
      const handle = stockaOptions[i].opt.handle;
      if (!claimedHandles.has(handle)) {
        operations.push({ deliveryOptionHide: { deliveryOptionHandle: handle } });
      }
    }

    // 3. Rename & reorder all kept options
    for (let k = 0; k < keptOrdered.length; k++) {
      operations.push({
        deliveryOptionRename: {
          deliveryOptionHandle: keptOrdered[k].handle,
          title: keptOrdered[k].title
        }
      });
      if (keptOrdered.length > 1) {
        operations.push({
          deliveryOptionMove: {
            deliveryOptionHandle: keptOrdered[k].handle,
            index: k
          }
        });
      }
    }
  }

  return { operations };
}
