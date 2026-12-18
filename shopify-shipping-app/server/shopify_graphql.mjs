// Pure Shopify GraphQL Admin API (2026-07) Sync Engine & Security Helpers
// Synchronizes compiled non-CCS regional shipping zones (<= 5 zones/batch),
// Delivery Customization Function + metafields, and Checkout Validation Function + metafields.

import crypto from 'node:crypto';
import { RATE_PREFIX } from '../core/rate_compiler.mjs';

export const SHOPIFY_API_VERSION = '2026-07';
export const METAFIELD_NAMESPACE = '$app:stocka_shipping';
const ZONES_PER_MUTATION_BATCH = 5; // Shopify official recommendation

/**
 * Verifies Shopify OAuth query-string HMAC (timing-safe).
 */
export function verifyShopifyOAuthHmac(searchParams, clientSecret) {
  const hmac = searchParams.get('hmac');
  if (!hmac || !clientSecret) return false;

  const entries = [];
  for (const [k, v] of searchParams.entries()) {
    if (k === 'hmac' || k === 'signature') continue;
    entries.push([k, v]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const message = entries.map(([k, v]) => `${k}=${v}`).join('&');

  const expected = crypto.createHmac('sha256', clientSecret).update(message).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(hmac, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Verifies Shopify Webhook HMAC-SHA256 header against raw body bytes.
 */
export function verifyShopifyWebhookHmac(rawBodyBuffer, hmacHeader, clientSecret) {
  if (!hmacHeader || !clientSecret || !rawBodyBuffer) return false;
  const expected = crypto.createHmac('sha256', clientSecret).update(rawBodyBuffer).digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(hmacHeader, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * Verifies Shopify App Bridge Session Token (HS256 JWT signed with app client secret).
 */
export function verifySessionTokenJwt(token, clientId, clientSecret) {
  if (!token || !clientId || !clientSecret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto.createHmac('sha256', clientSecret).update(signingInput).digest('base64url');

  try {
    if (!crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sigB64))) {
      return null;
    }
  } catch {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== clientId) return null;
  if (payload.exp && payload.exp < now - 30) return null;
  if (payload.nbf && payload.nbf > now + 30) return null;
  if (!payload.dest) return null;

  const shopDomain = payload.dest.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return { shopDomain, sub: payload.sub, payload };
}

/**
 * Creates a Shopify GraphQL Admin API client with automatic throttle/retry handling.
 */
export function createShopifyGraphQLClient(shopDomain, accessToken, apiVersion = SHOPIFY_API_VERSION) {
  const endpoint = `https://${shopDomain}/admin/api/${apiVersion}/graphql.json`;

  async function query(graphqlQuery, variables = {}, attempt = 0) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': accessToken
      },
      body: JSON.stringify({ query: graphqlQuery, variables })
    });

    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const waitMs = Math.min(4000, 600 * Math.pow(2, attempt));
      await new Promise((r) => setTimeout(r, waitMs));
      return query(graphqlQuery, variables, attempt + 1);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shopify GraphQL HTTP ${res.status}: ${text}`);
    }

    const json = await res.json();
    if (json.errors && json.errors.length > 0) {
      const isThrottled = json.errors.some((e) => e.extensions?.code === 'THROTTLED');
      if (isThrottled && attempt < 4) {
        const waitMs = 1000 * (attempt + 1);
        await new Promise((r) => setTimeout(r, waitMs));
        return query(graphqlQuery, variables, attempt + 1);
      }
      throw new Error(`Shopify GraphQL errors: ${JSON.stringify(json.errors)}`);
    }

    return json.data;
  }

  return { shopDomain, apiVersion, query };
}

/**
 * Fetches core shop info (name, email, currency, plan).
 */
export async function fetchShopMetadata(client) {
  const data = await client.query(`
    query ShopMetadata {
      shop {
        name
        email
        currencyCode
        myshopifyDomain
        plan {
          displayName
          shopifyPlus
        }
      }
    }
  `);
  return data.shop;
}

/**
 * Fetches the store's default (General) DeliveryProfile, its primary locationGroup, and all existing zones.
 */
export async function fetchGeneralDeliveryProfile(client) {
  const data = await client.query(`
    query GeneralDeliveryProfile {
      deliveryProfiles(first: 10) {
        nodes {
          id
          name
          default
          profileLocationGroups {
            locationGroup {
              id
            }
            locationGroupZones(first: 100) {
              nodes {
                zone {
                  id
                  name
                  countries {
                    code {
                      countryCode
                    }
                    provinces {
                      code
                    }
                  }
                }
                methodDefinitions(first: 250) {
                  nodes {
                    id
                    name
                    active
                  }
                }
              }
            }
          }
        }
      }
    }
  `);

  const profiles = data.deliveryProfiles?.nodes || [];
  const general = profiles.find((p) => p.default) || profiles[0];
  if (!general) {
    throw new Error('No se encontró el perfil de envío general en la tienda Shopify.');
  }

  const primaryGroup = general.profileLocationGroups?.[0];
  if (!primaryGroup?.locationGroup?.id) {
    throw new Error('El perfil de envío general no tiene un grupo de ubicaciones (locationGroup) activo.');
  }

  return {
    profileId: general.id,
    profileName: general.name,
    locationGroupId: primaryGroup.locationGroup.id,
    existingZones: primaryGroup.locationGroupZones?.nodes || []
  };
}

/**
 * Converts a compiled method entry into Shopify's DeliveryMethodDefinitionInput shape.
 */
export function buildShopifyMethodInput(method, currencyCode = 'CLP') {
  const input = {
    name: method.title,
    active: true,
    rateDefinition: {
      price: {
        amount: String(method.priceClp),
        currencyCode
      }
    }
  };

  const weightConditions = [];
  if (method.minWeightKg !== null && method.minWeightKg !== undefined) {
    weightConditions.push({
      operator: 'GREATER_THAN_OR_EQUAL_TO',
      criteria: {
        unit: 'KILOGRAMS',
        value: method.minWeightKg
      }
    });
  }
  if (method.maxWeightKg !== null && method.maxWeightKg !== undefined) {
    weightConditions.push({
      operator: 'LESS_THAN_OR_EQUAL_TO',
      criteria: {
        unit: 'KILOGRAMS',
        value: method.maxWeightKg
      }
    });
  }
  if (weightConditions.length > 0) {
    input.weightConditionsToCreate = weightConditions;
  }

  return input;
}

const DELIVERY_PROFILE_UPDATE_MUTATION = `
  mutation DeliveryProfileUpdate($id: ID!, $profile: DeliveryProfileInput!) {
    deliveryProfileUpdate(id: $id, profile: $profile) {
      profile {
        id
      }
      userErrors {
        field
        message
      }
    }
  }
`;

/**
 * Synchronizes all compiled Chilean regional zones into the store's General Delivery Profile.
 * - Updates in safe batches of <= 5 zones per mutation (Shopify official limit recommendation).
 * - Preserves merchant's non-`_STK|` manual rates (e.g., Retiro en tienda) when updating an existing Stocka zone.
 * - Cleans up obsolete Stocka zones when switching to a narrower profile (e.g. Solo RM Stocka).
 */
export async function syncDeliveryProfileZones(client, compiledBundle, currencyCode = 'CLP') {
  const general = await fetchGeneralDeliveryProfile(client);
  const targetProvinceCodes = new Set(compiledBundle.shopifyZones.map((z) => z.provinceCode));

  // Index existing Stocka zones by provinceCode and detect any legacy CL zones that overlap
  const existingStockaByProvince = new Map();
  const zonesToDelete = [];

  for (const node of general.existingZones) {
    const z = node.zone;
    if (!z) continue;
    const isStockaZone = z.name.startsWith('Stocka - CL-');
    const clCountry = (z.countries || []).find((c) => c.code?.countryCode === 'CL');
    const clProvinces = (clCountry?.provinces || []).map((p) => p.code);

    if (isStockaZone && clProvinces.length === 1) {
      const pCode = clProvinces[0];
      if (targetProvinceCodes.has(pCode)) {
        existingStockaByProvince.set(pCode, node);
      } else {
        // Profile switched (e.g., to stocka_rm_only): remove obsolete regional Stocka zone
        zonesToDelete.push(z.id);
      }
    } else if (isStockaZone) {
      zonesToDelete.push(z.id);
    }
  }

  // Step A: Delete obsolete Stocka zones first so provinces are released cleanly
  if (zonesToDelete.length > 0) {
    const delRes = await client.query(DELIVERY_PROFILE_UPDATE_MUTATION, {
      id: general.profileId,
      profile: {
        locationGroupsToUpdate: [
          {
            id: general.locationGroupId,
            zonesToDelete
          }
        ]
      }
    });
    const delErrs = delRes.deliveryProfileUpdate?.userErrors || [];
    if (delErrs.length > 0) {
      throw new Error(`Error eliminando zonas obsoletas en Shopify: ${JSON.stringify(delErrs)}`);
    }
  }

  // Step B: Create/update active regional zones in batches of <= 5
  const zones = compiledBundle.shopifyZones;
  let totalRatesCreated = 0;

  for (let i = 0; i < zones.length; i += ZONES_PER_MUTATION_BATCH) {
    const batch = zones.slice(i, i + ZONES_PER_MUTATION_BATCH);
    const zonesToCreate = [];
    const zonesToUpdate = [];

    for (const z of batch) {
      const existingNode = existingStockaByProvince.get(z.provinceCode);
      const methodDefinitionsToCreate = z.methods.map((m) => buildShopifyMethodInput(m, currencyCode));
      totalRatesCreated += methodDefinitionsToCreate.length;

      if (existingNode) {
        // Delete only old Stocka-managed `_STK|` methods; keep merchant's own custom rates untouched!
        const oldStockaMethodIds = (existingNode.methodDefinitions?.nodes || [])
          .filter((m) => m.name && m.name.startsWith(RATE_PREFIX))
          .map((m) => m.id);

        zonesToUpdate.push({
          id: existingNode.zone.id,
          name: z.zoneName,
          countries: [
            {
              code: 'CL',
              provinces: [{ code: z.provinceCode }]
            }
          ],
          methodDefinitionsToDelete: oldStockaMethodIds,
          methodDefinitionsToCreate
        });
      } else {
        zonesToCreate.push({
          name: z.zoneName,
          countries: [
            {
              code: 'CL',
              provinces: [{ code: z.provinceCode }]
            }
          ],
          methodDefinitionsToCreate
        });
      }
    }

    const locationGroupUpdate = { id: general.locationGroupId };
    if (zonesToCreate.length > 0) locationGroupUpdate.zonesToCreate = zonesToCreate;
    if (zonesToUpdate.length > 0) locationGroupUpdate.zonesToUpdate = zonesToUpdate;

    const res = await client.query(DELIVERY_PROFILE_UPDATE_MUTATION, {
      id: general.profileId,
      profile: {
        locationGroupsToUpdate: [locationGroupUpdate]
      }
    });

    const userErrors = res.deliveryProfileUpdate?.userErrors || [];
    if (userErrors.length > 0) {
      throw new Error(
        `Error sincronizando lote de zonas (${batch.map((b) => b.provinceCode).join(', ')}): ${JSON.stringify(userErrors)}`
      );
    }
  }

  return {
    deliveryProfileId: general.profileId,
    locationGroupId: general.locationGroupId,
    zonesSynced: zones.length,
    ratesSynced: totalRatesCreated
  };
}

/**
 * Discovers deployed Shopify Function IDs for our Delivery Customization and Cart Validation extensions.
 */
export async function discoverAppFunctions(client) {
  const data = await client.query(`
    query AppFunctions {
      shopifyFunctions(first: 25) {
        nodes {
          id
          title
          apiType
          app {
            title
          }
        }
      }
    }
  `);

  const nodes = data.shopifyFunctions?.nodes || [];
  const deliveryFn = nodes.find(
    (f) => f.apiType === 'delivery_customization' && /stocka/i.test(f.title || '')
  ) || nodes.find((f) => f.apiType === 'delivery_customization');

  const validationFn = nodes.find(
    (f) => f.apiType === 'cart_checkout_validation' && /stocka/i.test(f.title || '')
  ) || nodes.find((f) => f.apiType === 'cart_checkout_validation');

  return {
    deliveryFunctionId: deliveryFn?.id || null,
    validationFunctionId: validationFn?.id || null
  };
}

const METAFIELDS_SET_MUTATION = `
  mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields {
        id
        namespace
        key
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

/**
 * Creates or updates the Delivery Customization record and writes the 4 compact metafields (< 10 KB each).
 */
export async function syncDeliveryCustomization(client, compiledBundle, deliveryFunctionId, existingCustomizationId) {
  let customizationId = existingCustomizationId || null;

  if (!customizationId) {
    // Check if one already exists in the shop for this function
    const listData = await client.query(`
      query ExistingDeliveryCustomizations {
        deliveryCustomizations(first: 25) {
          nodes {
            id
            title
            enabled
            functionId
          }
        }
      }
    `);
    const found = (listData.deliveryCustomizations?.nodes || []).find(
      (n) => n.functionId === deliveryFunctionId
    );
    if (found) customizationId = found.id;
  }

  const title = `Stocka Tarifas — ${compiledBundle.profileName}`;

  if (!customizationId) {
    const createRes = await client.query(
      `
      mutation CreateDeliveryCustomization($input: DeliveryCustomizationInput!) {
        deliveryCustomizationCreate(deliveryCustomization: $input) {
          deliveryCustomization {
            id
          }
          userErrors {
            field
            message
          }
        }
      }
      `,
      {
        input: {
          functionId: deliveryFunctionId,
          title,
          enabled: true
        }
      }
    );
    const errs = createRes.deliveryCustomizationCreate?.userErrors || [];
    if (errs.length > 0) {
      throw new Error(`Error creando DeliveryCustomization: ${JSON.stringify(errs)}`);
    }
    customizationId = createRes.deliveryCustomizationCreate.deliveryCustomization.id;
  } else {
    const updateRes = await client.query(
      `
      mutation UpdateDeliveryCustomization($id: ID!, $input: DeliveryCustomizationInput!) {
        deliveryCustomizationUpdate(id: $id, deliveryCustomization: $input) {
          deliveryCustomization {
            id
          }
          userErrors {
            field
            message
          }
        }
      }
      `,
      {
        id: customizationId,
        input: { title, enabled: true }
      }
    );
    const errs = updateRes.deliveryCustomizationUpdate?.userErrors || [];
    if (errs.length > 0) {
      throw new Error(`Error actualizando DeliveryCustomization: ${JSON.stringify(errs)}`);
    }
  }

  // Write all 4 compact metafields in a single atomic GraphQL call
  const mf = compiledBundle.metafields;
  const mfInputs = ['cfg', 't', 'm1', 'm2'].map((k) => ({
    ownerId: customizationId,
    namespace: METAFIELD_NAMESPACE,
    key: mf[k].key,
    type: mf[k].type,
    value: mf[k].value
  }));

  const mfRes = await client.query(METAFIELDS_SET_MUTATION, { metafields: mfInputs });
  const mfErrs = mfRes.metafieldsSet?.userErrors || [];
  if (mfErrs.length > 0) {
    throw new Error(`Error guardando metafields de DeliveryCustomization: ${JSON.stringify(mfErrs)}`);
  }

  return { customizationId };
}

/**
 * Creates or updates the Cart & Checkout Validation function and writes its 3 compact metafields (`cfg`, `m1`, `m2`).
 */
export async function syncCheckoutValidation(client, compiledBundle, validationFunctionId, existingValidationId) {
  if (!validationFunctionId) {
    return { validationId: null };
  }

  let validationId = existingValidationId || null;
  if (!validationId) {
    const listData = await client.query(`
      query ExistingValidations {
        validations(first: 25) {
          nodes {
            id
            title
            enabled
            shopifyFunction {
              id
            }
          }
        }
      }
    `);
    const found = (listData.validations?.nodes || []).find(
      (n) => n.shopifyFunction?.id === validationFunctionId
    );
    if (found) validationId = found.id;
  }

  const title = `Stocka Validación Comuna — ${compiledBundle.profileName}`;

  if (!validationId) {
    const createRes = await client.query(
      `
      mutation CreateValidation($validation: ValidationCreateInput!) {
        validationCreate(validation: $validation) {
          validation {
            id
          }
          userErrors {
            field
            message
          }
        }
      }
      `,
      {
        validation: {
          functionId: validationFunctionId,
          title,
          enable: true,
          blockOnFailure: false
        }
      }
    );
    const errs = createRes.validationCreate?.userErrors || [];
    if (errs.length > 0) {
      throw new Error(`Error creando Validation: ${JSON.stringify(errs)}`);
    }
    validationId = createRes.validationCreate.validation.id;
  } else {
    const updateRes = await client.query(
      `
      mutation UpdateValidation($id: ID!, $validation: ValidationUpdateInput!) {
        validationUpdate(id: $id, validation: $validation) {
          validation {
            id
          }
          userErrors {
            field
            message
          }
        }
      }
      `,
      {
        id: validationId,
        validation: {
          title,
          enable: true,
          blockOnFailure: false
        }
      }
    );
    const errs = updateRes.validationUpdate?.userErrors || [];
    if (errs.length > 0) {
      throw new Error(`Error actualizando Validation: ${JSON.stringify(errs)}`);
    }
  }

  const mf = compiledBundle.metafields;
  const mfInputs = ['cfg', 'm1', 'm2'].map((k) => ({
    ownerId: validationId,
    namespace: METAFIELD_NAMESPACE,
    key: mf[k].key,
    type: mf[k].type,
    value: mf[k].value
  }));

  const mfRes = await client.query(METAFIELDS_SET_MUTATION, { metafields: mfInputs });
  const mfErrs = mfRes.metafieldsSet?.userErrors || [];
  if (mfErrs.length > 0) {
    throw new Error(`Error guardando metafields de Validation: ${JSON.stringify(mfErrs)}`);
  }

  return { validationId };
}

/**
 * Full end-to-end Shopify sync triggered manually by the merchant ("Actualizar tarifas en Shopify").
 */
export async function syncCompiledBundleToShopify({
  shopDomain,
  accessToken,
  compiledBundle,
  existingCustomizationId = null,
  existingValidationId = null
}) {
  const startedAt = Date.now();
  const client = createShopifyGraphQLClient(shopDomain, accessToken);

  const shopMeta = await fetchShopMetadata(client);
  const currencyCode = shopMeta?.currencyCode || 'CLP';

  // 1. Sync regional shipping zones & native weight-conditional rates (batches <= 5)
  const zoneResult = await syncDeliveryProfileZones(client, compiledBundle, currencyCode);

  // 2. Discover app's deployed Shopify Function IDs
  const { deliveryFunctionId, validationFunctionId } = await discoverAppFunctions(client);
  if (!deliveryFunctionId) {
    throw new Error(
      'No se encontró la Delivery Customization Function desplegada en esta tienda. Ejecuta `shopify app deploy` primero.'
    );
  }

  // 3. Activate/update Delivery Customization + 4 compact metafields
  const { customizationId } = await syncDeliveryCustomization(
    client,
    compiledBundle,
    deliveryFunctionId,
    existingCustomizationId
  );

  // 4. Activate/update Checkout Validation + 3 compact metafields
  const { validationId } = await syncCheckoutValidation(
    client,
    compiledBundle,
    validationFunctionId,
    existingValidationId
  );

  return {
    shopName: shopMeta?.name || shopDomain,
    currencyCode,
    deliveryProfileId: zoneResult.deliveryProfileId,
    locationGroupId: zoneResult.locationGroupId,
    customizationId,
    validationId,
    zonesSynced: zoneResult.zonesSynced,
    ratesSynced: zoneResult.ratesSynced,
    metafieldBytes: compiledBundle.stats.metafieldBytes,
    durationMs: Date.now() - startedAt
  };
}
