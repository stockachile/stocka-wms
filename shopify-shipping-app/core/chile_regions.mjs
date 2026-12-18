// Canonical mapping of Chile's 16 official administrative regions (ISO 3166-2:CL)
// Matches Shopify Checkout provinceCode values and WMS STOCKA shipping_rates region strings.

export const CHILE_REGIONS = [
  { code2: 'AP', provinceCode: 'CL-AP', name: 'Arica y Parinacota', aliases: ['arica y parinacota', 'arica'] },
  { code2: 'TA', provinceCode: 'CL-TA', name: 'Tarapacá', aliases: ['tarapaca'] },
  { code2: 'AN', provinceCode: 'CL-AN', name: 'Antofagasta', aliases: ['antofagasta'] },
  { code2: 'AT', provinceCode: 'CL-AT', name: 'Atacama', aliases: ['atacama'] },
  { code2: 'CO', provinceCode: 'CL-CO', name: 'Coquimbo', aliases: ['coquimbo'] },
  { code2: 'VS', provinceCode: 'CL-VS', name: 'Valparaíso', aliases: ['valparaiso'] },
  { code2: 'RM', provinceCode: 'CL-RM', name: 'Metropolitana de Santiago', aliases: ['metropolitana de santiago', 'region metropolitana', 'santiago metropolitan region', 'metropolitana', 'rm'] },
  { code2: 'LI', provinceCode: 'CL-LI', name: "Libertador General Bernardo O'Higgins", aliases: ['del libertador gral bernardo ohiggins', 'libertador general bernardo ohiggins', 'ohiggins', 'o higgins', 'bernardo ohiggins'] },
  { code2: 'ML', provinceCode: 'CL-ML', name: 'Maule', aliases: ['del maule', 'maule'] },
  { code2: 'NB', provinceCode: 'CL-NB', name: 'Ñuble', aliases: ['nuble'] },
  { code2: 'BI', provinceCode: 'CL-BI', name: 'Biobío', aliases: ['del biobio', 'biobio', 'bio bio'] },
  { code2: 'AR', provinceCode: 'CL-AR', name: 'La Araucanía', aliases: ['de la araucania', 'la araucania', 'araucania'] },
  { code2: 'LR', provinceCode: 'CL-LR', name: 'Los Ríos', aliases: ['de los rios', 'los rios'] },
  { code2: 'LL', provinceCode: 'CL-LL', name: 'Los Lagos', aliases: ['de los lagos', 'los lagos'] },
  { code2: 'AI', provinceCode: 'CL-AI', name: 'Aysén del General Carlos Ibáñez del Campo', aliases: ['aysen del gral carlos ibanez del campo', 'aisen del general carlos ibanez del campo', 'aysen', 'aisen'] },
  { code2: 'MA', provinceCode: 'CL-MA', name: 'Magallanes y de la Antártica Chilena', aliases: ['magallanes y de la antartica chilena', 'magallanes'] }
];

export const REGION_BY_CODE2 = Object.fromEntries(CHILE_REGIONS.map((r) => [r.code2, r]));
export const REGION_BY_PROVINCE = Object.fromEntries(CHILE_REGIONS.map((r) => [r.provinceCode, r]));

// Common Chilean comuna abbreviations / spelling variants typed by buyers at checkout
export const COMUNA_ALIASES = {
  stgo: 'santiago',
  'santiago centro': 'santiago',
  'stgo centro': 'santiago',
  vina: 'vina del mar',
  'vina d mar': 'vina del mar',
  valpo: 'valparaiso',
  conce: 'concepcion',
  'pte alto': 'puente alto',
  'puente': 'puente alto',
  'pto montt': 'puerto montt',
  'pto varas': 'puerto varas',
  'pto natales': 'natales',
  'puerto natales': 'natales',
  'pto aysen': 'aysen',
  'puerto aysen': 'aysen',
  aisen: 'aysen',
  coihaique: 'coyhaique',
  'til til': 'tiltil',
  'llay llay': 'llaillay',
  'llayllay': 'llaillay',
  marchigue: 'marchihue',
  paihuano: 'paiguano',
  'san vicente': 'san vicente de tagua tagua',
  'san vicente tt': 'san vicente de tagua tagua',
  'o higgins': 'ohiggins',
  'est central': 'estacion central',
  'estacion': 'estacion central',
  'pedro aguirre': 'pedro aguirre cerda',
  pac: 'pedro aguirre cerda',
  'san jose maipo': 'san jose de maipo',
  'calera tango': 'calera de tango',
  'isla maipo': 'isla de maipo',
  'san joaquin': 'san joaquin',
  'las condes': 'las condes',
  'lo barnechea': 'lo barnechea',
  'la reina': 'la reina',
  'la florida': 'la florida',
  'la granja': 'la granja',
  'la cisterna': 'la cisterna',
  'la pintana': 'la pintana',
  'el bosque': 'el bosque',
  'lo espejo': 'lo espejo',
  'lo prado': 'lo prado',
  'cerro navia': 'cerro navia',
  'quinta normal': 'quinta normal',
  'san bernardo': 'san bernardo',
  'san miguel': 'san miguel',
  'san ramon': 'san ramon',
  'padre hurtado': 'padre hurtado',
  'penaflor': 'penaflor',
  'los angeles': 'los angeles',
  'santa cruz': 'santa cruz',
  'san antonio': 'san antonio',
  'san felipe': 'san felipe',
  'los andes': 'los andes',
  'la serena': 'la serena',
  'la calera': 'calera',
  'la ligua': 'la ligua',
  'la union': 'la union',
  'cabo hornos': 'cabo de hornos',
  'punta arenas': 'punta arenas',
  'alto bio bio': 'alto biobio',
  'san pedro de la paz': 'san pedro de la paz',
  'spdlp': 'san pedro de la paz'
};

export function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .toLowerCase()
    .replace(/ñ/g, 'n')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeComunaKey(raw) {
  const norm = normalizeText(raw);
  if (!norm) return '';
  return COMUNA_ALIASES[norm] || norm;
}

export function resolveChileRegion(rawRegion) {
  if (!rawRegion) return null;
  const trimmed = String(rawRegion).trim().toUpperCase();
  if (REGION_BY_PROVINCE[trimmed]) return REGION_BY_PROVINCE[trimmed];
  if (REGION_BY_CODE2[trimmed]) return REGION_BY_CODE2[trimmed];
  if (trimmed.startsWith('CL-') && REGION_BY_CODE2[trimmed.slice(3)]) {
    return REGION_BY_CODE2[trimmed.slice(3)];
  }
  const norm = normalizeText(rawRegion);
  for (const r of CHILE_REGIONS) {
    if (normalizeText(r.name) === norm) return r;
    if (r.aliases.some((a) => a === norm || norm.includes(a))) return r;
  }
  return null;
}
