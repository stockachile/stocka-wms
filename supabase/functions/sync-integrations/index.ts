import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    const cronSecretEnv = (Deno.env.get('SYNC_CRON_SECRET') ?? '').trim()
    const cronSecretHeader = (req.headers.get('x-cron-secret') ?? '').trim()
    const isCronAuthorized = Boolean(cronSecretEnv && cronSecretHeader && cronSecretHeader === cronSecretEnv)

    // Obtener la plataforma y comercio opcional según el método HTTP
    let platform = 'MercadoLibre'
    let requestedComercio = ''
    let workflowInputs: Record<string, string> | undefined = undefined
    if (req.method === 'GET') {
      const url = new URL(req.url)
      platform = url.searchParams.get('platform') || 'MercadoLibre'
      requestedComercio = (url.searchParams.get('comercio') || '').trim()
    } else {
      const body = await req.json().catch(() => ({}))
      platform = body.platform || 'MercadoLibre'
      requestedComercio = String(body.comercio || '').trim()
      if (body.inputs && typeof body.inputs === 'object') {
        workflowInputs = body.inputs
      }
    }

    let isAuthorized = isCronAuthorized

    if (!isAuthorized) {
      const authHeader = req.headers.get('Authorization')
      if (!authHeader) {
        return new Response(JSON.stringify({ error: 'No authorization header' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const token = authHeader.replace('Bearer ', '')
      const supabaseClient = createClient(supabaseUrl, supabaseServiceKey)

      const { data: { user }, error: authErr } = await supabaseClient.auth.getUser(token)
      if (authErr || !user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      // Verificar el rol y comercios asignados del usuario
      const { data: profile, error: profErr } = await supabaseClient
        .from('profiles')
        .select('role, comercio')
        .eq('id', user.id)
        .maybeSingle()

      if (profErr || !profile) {
        return new Response(JSON.stringify({ error: 'Profile not found' }), {
          status: 403,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const rawProfileComercio = String(profile.comercio || '').trim()
      const isAdmin = profile.role === 'admin' || profile.role === 'all' || rawProfileComercio.toLowerCase() === 'all'
      isAuthorized = isAdmin

      if (!isAuthorized && profile.role === 'client') {
        const assignedComercios = rawProfileComercio
          .split(',')
          .map((c: string) => c.trim())
          .filter((c: string) => c && c.toLowerCase() !== 'no asignado')

        // Validar por comercio asignado (soporta conglomerados y conexiones creadas por otro usuario/admin)
        let targetComercios = assignedComercios
        if (requestedComercio) {
          const matched = assignedComercios.find((c: string) => c.toLowerCase() === requestedComercio.toLowerCase())
          targetComercios = matched ? [matched] : []
        }

        if (targetComercios.length > 0) {
          const { data: intByCom, error: intComErr } = await supabaseClient
            .from('merchant_integrations')
            .select('id')
            .eq('platform', platform)
            .in('comercio', targetComercios)
            .eq('is_active', true)
            .limit(1)
          if (!intComErr && intByCom && intByCom.length > 0) {
            isAuthorized = true
          }
        }

        if (!isAuthorized && !requestedComercio) {
          const { data: integration, error: intErr } = await supabaseClient
            .from('merchant_integrations')
            .select('id')
            .eq('platform', platform)
            .eq('merchant_id', user.id)
            .eq('is_active', true)
            .limit(1)
            .maybeSingle()

          if (!intErr && integration) {
            isAuthorized = true
          }
        }
      }
    }

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: 'Forbidden: Unauthorized for platform sync' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Mapear plataformas a sus respectivos workflows en GitHub Actions
    const workflowMap: Record<string, { file: string; inputs?: Record<string, string> }> = {
      'MercadoLibre': { file: 'sync_meli.yml' },
      'WooCommerce': { file: 'sync_woocommerce.yml' },
      'Falabella': { file: 'sync_falabella.yml' },
      'Paris': { file: 'sync_paris.yml' },
      'LightData': { file: 'sync_lightdata.yml' },
      'WooDelivery': { file: 'sync_woodelivery.yml' },
      'Wodely': { file: 'sync_woodelivery.yml' },
      'BlueExpress': { file: 'sync_bluex.yml' },
      'Starken': { file: 'sync_starken.yml' },
      'StarkenPro': { file: 'sync_starken.yml' },
      'Optiroute': { file: 'optiroute_sync.yml' },
      'Walmart': { file: 'sync_walmart.yml' },
      'Shopify': { file: 'sync_shopify.yml' },
      'Tiendanube': { file: 'sync_tiendanube.yml' },
      'Ripley': { file: 'sync_ripley.yml' },
      'Jumpseller': { file: 'sync_jumpseller.yml' },
      'Enviame': { file: 'sync_enviame.yml' },
      'Envíame': { file: 'sync_enviame.yml' },
      'Picker': { file: 'sync_to_picker.yml' },
      'HealthCheck': { file: 'healthcheck_integrations.yml' },
      'Marketplaces': { file: 'sync_marketplaces.yml', inputs: { scope: 'marketplaces' } },
      'EcommerceBackup': { file: 'sync_marketplaces.yml', inputs: { scope: 'ecommerce' } },
      'AllChannels': { file: 'sync_marketplaces.yml', inputs: { scope: 'all' } }
    }

    const wfConfig = workflowMap[platform]
    const workflowFile = wfConfig?.file
    if (!workflowFile) {
      return new Response(JSON.stringify({ error: `Manual sync not supported for platform: ${platform}` }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const finalInputs = workflowInputs || wfConfig.inputs

    const githubPat = Deno.env.get('GITHUB_PAT')
    if (!githubPat) {
      return new Response(JSON.stringify({ error: 'Configuration error: GITHUB_PAT not set in Supabase Edge Functions' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Si es GET, consultar historial de ejecuciones del workflow
    if (req.method === 'GET') {
      const githubRes = await fetch(`https://api.github.com/repos/stockachile/stocka-wms/actions/workflows/${workflowFile}/runs?per_page=5`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${githubPat}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Supabase-Edge-Function'
        }
      })

      if (!githubRes.ok) {
        const errText = await githubRes.text()
        return new Response(JSON.stringify({ error: `GitHub API error: ${githubRes.status} - ${errText}` }), {
          status: 502,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        })
      }

      const runsData = await githubRes.json()
      return new Response(JSON.stringify(runsData), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Despachar ejecución del workflow en GitHub Actions
    console.log(`Triggering GitHub Action workflow: ${workflowFile} for platform ${platform} (cron=${isCronAuthorized})...`)
    const dispatchPayload: Record<string, unknown> = { ref: 'main' }
    if (finalInputs && Object.keys(finalInputs).length > 0) {
      dispatchPayload.inputs = finalInputs
    }

    const githubRes = await fetch(`https://api.github.com/repos/stockachile/stocka-wms/actions/workflows/${workflowFile}/dispatches`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${githubPat}`,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Supabase-Edge-Function'
      },
      body: JSON.stringify(dispatchPayload)
    })

    if (!githubRes.ok) {
      const errText = await githubRes.text()
      return new Response(JSON.stringify({ error: `GitHub API error: ${githubRes.status} - ${errText}` }), {
        status: 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    return new Response(JSON.stringify({ message: `Sincronización de ${platform} iniciada correctamente.` }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })

  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    })
  }
})
