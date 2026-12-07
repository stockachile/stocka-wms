import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";
import {
  evaluateAddressDeterministic,
  normalizeCommune,
  normalizeText,
  type AddressEvalInput,
  type AddressIssue,
  type AddressSuggestion,
  type AddressValidationStatus,
} from "../_shared/address_validator.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-internal-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ADDRESS_AI_SYSTEM_PROMPT = `Eres un experto en normalización y validación de direcciones postales de Chile para el WMS de STOCKA (empresa chilena de Fulfillment y última milla).

Tu tarea es analizar los 3 campos de despacho de un pedido:
- shipping_address (Dirección principal: debe contener Calle/Avenida/Pasaje/Camino + Numeración)
- shipping_complement (Complemento: Depto, Oficina, Casa, Torre, Block, Piso, Condominio, referencias)
- shipping_city (Comuna oficial de Chile)

REGLAS ESTRICTAS (CRÍTICO):
1. NUNCA INVENTES una numeración ni el nombre de una calle que no exista en los textos recibidos.
2. Si el cliente escribió la calle y el número en shipping_complement y dejó shipping_address vacío, solo con "Depto/Casa/Oficina", o solo con un número: REORDENA correctamente los campos y marca can_autofix = true.
3. Si la calle está en shipping_address sin número, pero el número de calle aparece en shipping_complement (ej: address="Av. Providencia", complement="1650 Depto 402"), únelos en suggested_address="Av. Providencia 1650" y deja suggested_complement="Depto 402", con can_autofix = true.
4. Si la comuna viene pegada al final de shipping_address o escrita con faltas ortográficas/abreviaciones (ej: "Nunoa" -> "Ñuñoa", "Provi" -> "Providencia", "Stgo" -> "Santiago", "Penalolen" -> "Peñalolén", "Maipu" -> "Maipú", "Vina del Mar" -> "Viña del Mar"), corrígela en suggested_city con tilde oficial chilena.
5. Si en shipping_address falta la numeración y NO existe número de calle en ningún campo (salvo direcciones rurales válidas con Parcela/Lote/Km/Sitio), marca status="invalid", can_autofix=false, e incluye issue code "MISSING_NUMBER".
6. Si shipping_address solo tiene números, teléfono, RUT o texto sin sentido y no hay calle en shipping_complement, marca status="invalid", can_autofix=false.
7. Limpia duplicaciones innecesarias (ej: si la comuna o "Chile" se repite 2 veces en la calle) solo cuando aporte claridad real.
8. Si la dirección original ya es clara, completa y correcta, devuelve status="valid", issues=[], can_autofix=false y suggested_* igual a los valores limpios o vacíos si no requiere cambio.

Responde EXCLUSIVAMENTE un objeto JSON válido (sin markdown ni texto extra) con esta estructura exacta:
{
  "status": "valid" | "warning" | "invalid",
  "issues": [
    { "code": "MISSING_NUMBER | ONLY_NUMBERS | ADDRESS_IN_COMPLEMENT | NUMBER_IN_COMPLEMENT | COMPLEMENT_ONLY_IN_ADDRESS | MISSING_CITY | UNKNOWN_COMMUNE | AMBIGUOUS_ADDRESS | RURAL_NO_NUMBER", "severity": "error" | "warning", "message": "Explicación breve en español" }
  ],
  "suggested_address": "Calle y número corregidos (o el valor actual si no se puede reparar)",
  "suggested_complement": "Complemento limpio (o vacío)",
  "suggested_city": "Comuna chilena normalizada (o el valor actual)",
  "can_autofix": true | false,
  "confidence": "high" | "medium" | "low",
  "reason": "Resumen breve de 1 línea explicando el diagnóstico o la reparación sugerida"
}`;

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function mergeIssues(base: AddressIssue[], extra: AddressIssue[]): AddressIssue[] {
  const map = new Map<string, AddressIssue>();
  for (const item of [...base, ...extra]) {
    if (!item || !item.code) continue;
    const key = String(item.code).toUpperCase();
    const existing = map.get(key);
    if (!existing || (existing.severity !== "error" && item.severity === "error")) {
      map.set(key, {
        code: key,
        severity: item.severity === "error" ? "error" : item.severity === "info" ? "info" : "warning",
        message: String(item.message || key),
      });
    }
  }
  return Array.from(map.values());
}

async function runAIAddressAnalysis(
  input: AddressEvalInput,
  deterministicIssues: AddressIssue[]
): Promise<{
  provider: string;
  status: AddressValidationStatus;
  issues: AddressIssue[];
  suggestion: AddressSuggestion | null;
} | null> {
  const geminiKey = (Deno.env.get("GEMINI_API_KEY") || "").trim();
  const openaiKey = (Deno.env.get("OPENAI_API_KEY") || "").trim();
  if (!geminiKey && !openaiKey) return null;

  const userPrompt = `Analiza esta dirección de despacho en Chile:
- shipping_address: "${String(input.shipping_address || "").trim()}"
- shipping_complement: "${String(input.shipping_complement || "").trim()}"
- shipping_city: "${String(input.shipping_city || "").trim()}"
- shipping_method: "${String(input.shipping_method || "").trim()}"
- Problemas detectados por reglas locales: ${JSON.stringify(deterministicIssues.map((i) => `${i.code}: ${i.message}`))}

Devuelve únicamente el JSON solicitado.`;

  let rawText = "";
  let provider = "";

  if (geminiKey) {
    try {
      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`;
      const res = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: ADDRESS_AI_SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      });
      if (res.ok) {
        const data = await res.json();
        rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        provider = "gemini-2.5-flash";
      } else {
        console.warn("[validate-address] Gemini HTTP error:", res.status, await res.text());
      }
    } catch (e) {
      console.warn("[validate-address] Gemini fetch error:", e);
    }
  }

  if (!rawText && openaiKey) {
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: ADDRESS_AI_SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        rawText = data?.choices?.[0]?.message?.content || "";
        provider = "gpt-4o-mini";
      } else {
        console.warn("[validate-address] OpenAI HTTP error:", res.status, await res.text());
      }
    } catch (e) {
      console.warn("[validate-address] OpenAI fetch error:", e);
    }
  }

  if (!rawText) return null;

  try {
    const cleaned = rawText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleaned);
    const origAddr = String(input.shipping_address || "").trim();
    const origComp = String(input.shipping_complement || "").trim();
    const origCity = String(input.shipping_city || "").trim();

    const sugAddr = String(parsed.suggested_address ?? origAddr).trim();
    const sugComp = String(parsed.suggested_complement ?? origComp).trim();
    const sugCity = String(parsed.suggested_city ?? origCity).trim();

    const hasDiff =
      normalizeText(sugAddr) !== normalizeText(origAddr) ||
      normalizeText(sugComp) !== normalizeText(origComp) ||
      normalizeText(sugCity) !== normalizeText(origCity);

    // Protección anti-alucinación: verificar que la IA no haya inventado dígitos que no existían en ningún campo original
    const origDigits = `${origAddr} ${origComp} ${origCity}`.match(/\d+/g) || [];
    const sugDigits = `${sugAddr} ${sugComp}`.match(/\d+/g) || [];
    const inventedNumber = sugDigits.some((d) => !origDigits.includes(d));

    const aiStatus: AddressValidationStatus =
      parsed.status === "valid" || parsed.status === "warning" || parsed.status === "invalid"
        ? parsed.status
        : "warning";

    const aiIssues: AddressIssue[] = Array.isArray(parsed.issues)
      ? parsed.issues
          .filter((i: any) => i && i.code && i.message)
          .map((i: any) => ({
            code: String(i.code).toUpperCase(),
            severity: i.severity === "error" ? "error" : "warning",
            message: String(i.message),
          }))
      : [];

    const suggestion: AddressSuggestion | null =
      hasDiff && !inventedNumber && sugAddr
        ? {
            shipping_address: sugAddr,
            shipping_complement: sugComp,
            shipping_city: sugCity,
            confidence:
              parsed.confidence === "high" || parsed.confidence === "medium" || parsed.confidence === "low"
                ? parsed.confidence
                : "medium",
            source: provider,
            reason: String(parsed.reason || "Normalización sugerida por IA."),
            can_autofix: Boolean(parsed.can_autofix) && !inventedNumber,
          }
        : null;

    return {
      provider,
      status: aiStatus,
      issues: aiIssues,
      suggestion,
    };
  } catch (parseErr) {
    console.warn("[validate-address] Error parseando JSON de IA:", parseErr);
    return null;
  }
}

interface GeocodeOutcome {
  found: boolean;
  precise: boolean;
  location_type: string | null;
  lat: number | null;
  lng: number | null;
  formatted_address: string | null;
  detected_commune: string | null;
  commune_mismatch: boolean;
  issues: AddressIssue[];
}

async function runGoogleGeocode(
  address: string,
  city: string
): Promise<GeocodeOutcome | null> {
  const googleKey = (Deno.env.get("GOOGLE_MAPS_API_KEY") || "").trim();
  if (!googleKey) return null;

  const cleanAddr = address.trim();
  const cleanCity = city.trim();
  if (!cleanAddr || cleanAddr.length < 4) return null;

  const query = [cleanAddr, cleanCity, "Chile"].filter(Boolean).join(", ");
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
    query
  )}&components=country:CL&language=es&key=${encodeURIComponent(googleKey)}`;

  try {
    const res = await fetch(url);
    if (!res.ok) {
      console.warn("[validate-address] Google Geocode HTTP error:", res.status);
      return null;
    }
    const data = await res.json();

    if (data.status === "ZERO_RESULTS" || !Array.isArray(data.results) || data.results.length === 0) {
      return {
        found: false,
        precise: false,
        location_type: "ZERO_RESULTS",
        lat: null,
        lng: null,
        formatted_address: null,
        detected_commune: null,
        commune_mismatch: false,
        issues: [
          {
            code: "NOT_FOUND_ON_MAP",
            severity: "warning",
            message: `Google Maps no pudo localizar "${cleanAddr}${cleanCity ? `, ${cleanCity}` : ""}" en Chile.`,
          },
        ],
      };
    }

    if (data.status !== "OK") {
      console.warn("[validate-address] Google Geocode status:", data.status, data.error_message || "");
      return null;
    }

    const best = data.results[0];
    const locType: string = best?.geometry?.location_type || "APPROXIMATE";
    const lat: number | null = typeof best?.geometry?.location?.lat === "number" ? best.geometry.location.lat : null;
    const lng: number | null = typeof best?.geometry?.location?.lng === "number" ? best.geometry.location.lng : null;
    const formattedAddress: string | null = best?.formatted_address || null;
    const partialMatch = Boolean(best?.partial_match);

    const components: Array<{ long_name: string; types: string[] }> = Array.isArray(best?.address_components)
      ? best.address_components
      : [];

    const hasStreetNumber = components.some((c) => c.types.includes("street_number"));
    const hasRoute = components.some((c) => c.types.includes("route"));
    const communeComp =
      components.find((c) => c.types.includes("administrative_area_level_3")) ||
      components.find((c) => c.types.includes("locality")) ||
      components.find((c) => c.types.includes("sublocality_level_1"));

    const detectedCommune = communeComp?.long_name || null;
    const precise =
      (locType === "ROOFTOP" || locType === "RANGE_INTERPOLATED") && hasStreetNumber && hasRoute;

    const issues: AddressIssue[] = [];
    let communeMismatch = false;

    if (!precise) {
      if (!hasRoute) {
        issues.push({
          code: "NOT_FOUND_ON_MAP",
          severity: "warning",
          message: "Google Maps solo ubicó la comuna/sector, pero no reconoció la calle ni la numeración.",
        });
      } else if (!hasStreetNumber || locType === "GEOMETRIC_CENTER" || locType === "APPROXIMATE") {
        issues.push({
          code: "APPROXIMATE_MAP_MATCH",
          severity: "warning",
          message: "Google Maps ubicó la calle de forma aproximada, sin confirmar la numeración exacta.",
        });
      }
    } else if (partialMatch) {
      issues.push({
        code: "PARTIAL_MAP_MATCH",
        severity: "info",
        message: "Coincidencia parcial en Google Maps (posible diferencia menor de ortografía).",
      });
    }

    if (detectedCommune && cleanCity) {
      const normDetected = normalizeCommune(detectedCommune);
      const normInput = normalizeCommune(cleanCity);
      if (normDetected && normInput && normDetected !== normInput) {
        communeMismatch = true;
        issues.push({
          code: "COMMUNE_MISMATCH",
          severity: "warning",
          message: `La dirección parece ubicarse en "${detectedCommune}" según Google Maps, pero el pedido indica "${cleanCity}".`,
        });
      }
    }

    return {
      found: true,
      precise,
      location_type: locType,
      lat,
      lng,
      formatted_address: formattedAddress,
      detected_commune: detectedCommune,
      commune_mismatch: communeMismatch,
      issues,
    };
  } catch (err) {
    console.warn("[validate-address] Google Geocode exception:", err);
    return null;
  }
}

async function validateSingleOrder(
  supabaseClient: any,
  item: AddressEvalInput & { orderId?: string },
  opts: { forceRefresh: boolean; useAI: boolean; useGeocode: boolean; persist: boolean }
) {
  const det = evaluateAddressDeterministic(item);
  const hasAIKey = Boolean((Deno.env.get("GEMINI_API_KEY") || Deno.env.get("OPENAI_API_KEY") || "").trim());
  const hasGoogleKey = Boolean((Deno.env.get("GOOGLE_MAPS_API_KEY") || "").trim());

  if (det.status === "skipped") {
    const skippedResult = {
      orderId: item.orderId || null,
      status: "skipped" as AddressValidationStatus,
      issues: [] as AddressIssue[],
      suggestion: null,
      source: "rules",
      lat: null,
      lng: null,
      formatted_address: null,
      location_type: null,
      cached: false,
      aiConfigured: hasAIKey,
      googleMapsConfigured: hasGoogleKey,
      signature: det.signature,
    };
    if (item.orderId && opts.persist) {
      await persistOrderValidation(supabaseClient, item.orderId, skippedResult);
    }
    return skippedResult;
  }

  const addressHash = await sha256Hex(det.signature);

  // 1. Buscar en caché si no se forzó refresco
  if (!opts.forceRefresh) {
    try {
      const { data: cachedRow, error: cacheErr } = await supabaseClient
        .from("address_validation_cache")
        .select("*")
        .eq("address_hash", addressHash)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();

      if (!cacheErr && cachedRow) {
        // Incrementar hit_count sin bloquear
        supabaseClient
          .from("address_validation_cache")
          .update({ hit_count: (cachedRow.hit_count || 1) + 1, updated_at: new Date().toISOString() })
          .eq("address_hash", addressHash)
          .then(() => {})
          .catch(() => {});

        const cachedResult = {
          orderId: item.orderId || null,
          status: cachedRow.status as AddressValidationStatus,
          issues: Array.isArray(cachedRow.issues) ? cachedRow.issues : [],
          suggestion: cachedRow.suggestion || null,
          source: cachedRow.source || "cache",
          lat: cachedRow.lat ?? null,
          lng: cachedRow.lng ?? null,
          formatted_address: cachedRow.formatted_address ?? null,
          location_type: cachedRow.location_type ?? null,
          cached: true,
          aiConfigured: hasAIKey,
          googleMapsConfigured: hasGoogleKey,
          signature: det.signature,
        };
        if (item.orderId && opts.persist) {
          await persistOrderValidation(supabaseClient, item.orderId, cachedResult);
        }
        return cachedResult;
      }
    } catch (_e) {
      // Tabla de caché aún no migrada: continuar sin interrupción
    }
  }

  let finalIssues: AddressIssue[] = [...det.issues];
  let finalSuggestion: AddressSuggestion | null = det.suggestion ? { ...det.suggestion } : null;
  let finalStatus: AddressValidationStatus = det.status;
  const sources: string[] = ["rules"];

  // 2. Capa 2: IA (Gemini / OpenAI) cuando hay problemas, ambigüedad o se pidió explicitamente
  const shouldCallAI = opts.useAI && hasAIKey && (det.needsAI || opts.forceRefresh);
  if (shouldCallAI) {
    const aiRes = await runAIAddressAnalysis(item, det.issues);
    if (aiRes) {
      sources.push(aiRes.provider);
      finalIssues = mergeIssues(finalIssues, aiRes.issues);
      if (aiRes.suggestion) {
        // Priorizar sugerencia de IA si existe (mejor manejo semántico)
        finalSuggestion = aiRes.suggestion;
      }
      if (aiRes.status === "invalid") {
        finalStatus = "invalid";
      } else if (aiRes.status === "warning" && finalStatus === "valid") {
        finalStatus = "warning";
      }
    }
  }

  // 3. Capa 3: Google Maps Geocoding API (sobre dirección limpia/sugerida o la original)
  let lat: number | null = null;
  let lng: number | null = null;
  let formattedAddress: string | null = null;
  let locationType: string | null = null;

  const canRunGeocode = opts.useGeocode && hasGoogleKey && (det.needsGeocode || Boolean(finalSuggestion));
  if (canRunGeocode) {
    const candidateAddr = finalSuggestion?.shipping_address || String(item.shipping_address || "").trim();
    const candidateCity = finalSuggestion?.shipping_city || String(item.shipping_city || "").trim();
    const geoRes = await runGoogleGeocode(candidateAddr, candidateCity);

    if (geoRes) {
      sources.push("google_geocoding");
      lat = geoRes.lat;
      lng = geoRes.lng;
      formattedAddress = geoRes.formatted_address;
      locationType = geoRes.location_type;

      if (geoRes.issues.length > 0) {
        finalIssues = mergeIssues(finalIssues, geoRes.issues);
      }

      if (geoRes.commune_mismatch && geoRes.detected_commune) {
        finalSuggestion = {
          shipping_address: finalSuggestion?.shipping_address || String(item.shipping_address || "").trim(),
          shipping_complement: finalSuggestion?.shipping_complement ?? String(item.shipping_complement || "").trim(),
          shipping_city: geoRes.detected_commune,
          confidence: geoRes.precise ? "high" : "medium",
          source: sources.join("+"),
          reason: `Google Maps ubica esta dirección en la comuna "${geoRes.detected_commune}".`,
          can_autofix: geoRes.precise && !finalIssues.some((i) => i.severity === "error"),
          lat,
          lng,
          formatted_address: formattedAddress,
          location_type: locationType,
        };
      } else if (finalSuggestion) {
        finalSuggestion.lat = lat;
        finalSuggestion.lng = lng;
        finalSuggestion.formatted_address = formattedAddress;
        finalSuggestion.location_type = locationType;
      }

      // Recalcular estado considerando validación geográfica
      const hasBlockingError = finalIssues.some((i) => i.severity === "error");
      const hasWarning = finalIssues.some((i) => i.severity === "warning");

      if (hasBlockingError) {
        finalStatus = "invalid";
      } else if (hasWarning) {
        finalStatus = "warning";
      } else if (geoRes.precise) {
        finalStatus = "valid";
      }
    }
  } else {
    const hasBlockingError = finalIssues.some((i) => i.severity === "error");
    const hasWarning = finalIssues.some((i) => i.severity === "warning");
    finalStatus = hasBlockingError ? "invalid" : hasWarning ? "warning" : "valid";
  }

  const finalSource = sources.join("+");

  // Guardar en caché solo si se consultó IA o Google Maps (las reglas locales no necesitan ocupar caché)
  if (sources.length > 1) {
    try {
      await supabaseClient.from("address_validation_cache").upsert(
        {
          address_hash: addressHash,
          raw_address: String(item.shipping_address || "").trim(),
          raw_complement: String(item.shipping_complement || "").trim(),
          raw_city: String(item.shipping_city || "").trim(),
          status: finalStatus,
          issues: finalIssues,
          suggestion: finalSuggestion,
          source: finalSource,
          lat,
          lng,
          formatted_address: formattedAddress,
          location_type: locationType,
          updated_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        },
        { onConflict: "address_hash" }
      );
    } catch (_e) {
      // Ignorar si caché aún no migrada
    }
  }

  const result = {
    orderId: item.orderId || null,
    status: finalStatus,
    issues: finalIssues,
    suggestion: finalSuggestion,
    source: finalSource,
    lat,
    lng,
    formatted_address: formattedAddress,
    location_type: locationType,
    cached: false,
    aiConfigured: hasAIKey,
    googleMapsConfigured: hasGoogleKey,
    signature: det.signature,
    persisted: false,
  };

  if (item.orderId && opts.persist) {
    result.persisted = await persistOrderValidation(supabaseClient, item.orderId, result);
  }

  return result;
}

async function persistOrderValidation(supabaseClient: any, orderId: string, result: any): Promise<boolean> {
  try {
    const { error } = await supabaseClient
      .from("orders")
      .update({
        address_validation_status: result.status,
        address_validation_issues: result.issues || [],
        address_validation_suggestion: result.suggestion || null,
        address_validation_source: result.source || "rules",
        address_validated_at: new Date().toISOString(),
        address_lat: result.lat ?? null,
        address_lng: result.lng ?? null,
      })
      .eq("id", orderId);

    if (error) {
      console.warn(`[validate-address] No se pudo persistir en orders (${orderId}):`, error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.warn(`[validate-address] Excepción persistiendo en orders (${orderId}):`, e);
    return false;
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const internalKey = (Deno.env.get("ADDRESS_VALIDATOR_INTERNAL_KEY") || "").trim();

    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(
        JSON.stringify({ success: false, error: "Configuración incompleta de Supabase en Edge Function." }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

    // Verificar autenticación (usuario autenticado, service_role o clave interna)
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    const reqInternalKey = (req.headers.get("x-internal-key") || "").trim();

    const isServiceAuthorized =
      (token && token === supabaseServiceKey) || (internalKey && reqInternalKey === internalKey);

    if (!isServiceAuthorized) {
      if (!token) {
        return new Response(JSON.stringify({ success: false, error: "No authorization header" }), {
          status: 401,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      // 1. Validar como sesión de usuario autenticado
      const { data: authData, error: authErr } = await supabaseClient.auth.getUser(token);
      if (authErr || !authData?.user) {
        // 2. Fallback seguro: verificar si el token corresponde a una service_role key válida del proyecto
        //    (p. ej. JWT legacy de service_role vs formato sb_secret_)
        let isValidAdminServiceToken = false;
        try {
          const adminCheck = await fetch(`${supabaseUrl}/auth/v1/admin/users?page=1&per_page=1`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              apikey: token,
            },
          });
          isValidAdminServiceToken = adminCheck.ok;
        } catch (_e) {
          isValidAdminServiceToken = false;
        }

        if (!isValidAdminServiceToken) {
          return new Response(
            JSON.stringify({
              success: false,
              error: authErr?.message === "JWT expired" ? "Sesión expirada" : "Unauthorized",
            }),
            { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }
    }

    const body = await req.json();
    const opts = {
      forceRefresh: Boolean(body.forceRefresh),
      useAI: body.useAI !== false,
      useGeocode: body.useGeocode !== false,
      persist: body.persist !== false,
    };

    // Modo lote (hasta 25 pedidos)
    if (Array.isArray(body.orders)) {
      const batch = body.orders.slice(0, 25);
      const results: any[] = [];
      const concurrency = 4;

      for (let i = 0; i < batch.length; i += concurrency) {
        const chunk = batch.slice(i, i + concurrency);
        const chunkResults = await Promise.all(
          chunk.map((item: any) =>
            validateSingleOrder(
              supabaseClient,
              {
                orderId: item.orderId || item.id,
                shipping_address: item.shipping_address,
                shipping_complement: item.shipping_complement,
                shipping_city: item.shipping_city,
                categoria_entrega: item.categoria_entrega,
                operador: item.operador,
                shipping_method: item.shipping_method,
                courier: item.courier,
              },
              opts
            )
          )
        );
        results.push(...chunkResults);
      }

      return new Response(
        JSON.stringify({
          success: true,
          count: results.length,
          results,
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Modo individual
    const result = await validateSingleOrder(
      supabaseClient,
      {
        orderId: body.orderId || body.id,
        shipping_address: body.shipping_address,
        shipping_complement: body.shipping_complement,
        shipping_city: body.shipping_city,
        categoria_entrega: body.categoria_entrega,
        operador: body.operador,
        shipping_method: body.shipping_method,
        courier: body.courier,
      },
      opts
    );

    return new Response(
      JSON.stringify({
        success: true,
        result,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error: any) {
    console.error("[validate-address] Error:", error);
    return new Response(
      JSON.stringify({
        success: false,
        error: error?.message || "Error interno validando dirección",
      }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
