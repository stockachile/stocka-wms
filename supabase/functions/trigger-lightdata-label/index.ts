import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.38.4"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  // Manejo de peticiones preflight (CORS)
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    const authHeader = req.headers.get('Authorization')

    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'No authorization header' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const token = authHeader.replace(/^Bearer\s+/i, '').trim()
    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey)

    // Validar sesión del usuario
    const { data: { user }, error: authErr } = await supabaseClient.auth.getUser(token)
    if (authErr || !user) {
      console.error('Error validando token en trigger-lightdata-label:', authErr?.message)
      return new Response(JSON.stringify({ 
        error: authErr?.message === 'JWT expired' ? 'Sesión expirada' : 'Unauthorized',
        details: authErr?.message 
      }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Validar perfil y rol de administrador del usuario
    const { data: profile, error: profErr } = await supabaseClient
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .maybeSingle()

    if (profErr || !profile || (profile.role !== 'admin' && profile.role !== 'all')) {
      return new Response(JSON.stringify({ error: 'Forbidden: Se requieren permisos de Administrador' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    const githubPat = Deno.env.get('GITHUB_PAT')
    if (!githubPat) {
      return new Response(JSON.stringify({ error: 'Configuration error: GITHUB_PAT not set in Supabase Edge Functions' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    // Si es una petición GET, obtener las ejecuciones de forma segura
    if (req.method === 'GET') {
      const workflowFile = 'create_lightdata_labels.yml'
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

    // Parsear cuerpo de la petición (POST)
    const { orderId, mode, limit, orderIds, labelOnly } = await req.json()

    const workflowFile = 'create_lightdata_labels.yml'
    
    console.log(`Triggering GitHub Action workflow: ${workflowFile} for mode ${mode || 'individual'} (labelOnly=${Boolean(labelOnly)})...`)
    
    // Ejecutar trigger en GitHub Actions con reintentos ante errores 5xx transitorios de GitHub
    const dispatchPayload = JSON.stringify({
      ref: 'main',
      inputs: {
        mode: mode || 'individual',
        orderId: orderId || '',
        limit: String(limit || '10'),
        orderIds: orderIds || '',
        labelOnly: labelOnly ? 'true' : 'false'
      }
    })

    let githubRes: Response | null = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      githubRes = await fetch(`https://api.github.com/repos/stockachile/stocka-wms/actions/workflows/${workflowFile}/dispatches`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${githubPat}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Supabase-Edge-Function'
        },
        body: dispatchPayload
      })
      if (githubRes.ok || githubRes.status < 500 || attempt === 3) break
      console.warn(`GitHub workflow_dispatch devolvió ${githubRes.status} (intento ${attempt}/3). Reintentando...`)
      await new Promise((r) => setTimeout(r, attempt * 1200))
    }

    if (!githubRes || !githubRes.ok) {
      const errText = githubRes ? await githubRes.text() : 'Sin respuesta'
      const errStatus = githubRes ? githubRes.status : 500
      return new Response(JSON.stringify({ error: `GitHub API error: ${errStatus} - ${errText}` }), {
        status: 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      })
    }

    return new Response(JSON.stringify({ message: `Generación de etiqueta iniciada en GitHub Actions.` }), {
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
