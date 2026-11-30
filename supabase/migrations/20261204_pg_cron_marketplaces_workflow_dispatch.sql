-- =========================================================================================
-- WMS STOCKA - Migración: Programación confiable vía Supabase pg_cron -> workflow_dispatch
-- Reemplaza el scheduler `schedule:` de GitHub Actions (que descartaba ~90% de los crons)
-- disparando sync_marketplaces.yml y healthcheck_integrations.yml mediante Edge Function
-- sync-integrations con secreto guardado en Supabase Vault ('sync_cron_secret').
-- Fecha: 2026-11-30
-- =========================================================================================

CREATE OR REPLACE FUNCTION public.trigger_github_sync_workflow(p_platform TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_secret TEXT;
BEGIN
  IF p_platform IS NULL OR TRIM(p_platform) = '' THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sync_cron_secret'
  LIMIT 1;

  IF v_secret IS NULL OR TRIM(v_secret) = '' THEN
    RAISE WARNING 'trigger_github_sync_workflow: secreto sync_cron_secret no encontrado en vault.secrets';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := 'https://ejtjfaucnxbikrwjwwdu.supabase.co/functions/v1/sync-integrations',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', v_secret
    ),
    body := jsonb_build_object(
      'platform', TRIM(p_platform)
    ),
    timeout_milliseconds := 15000
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.trigger_github_sync_workflow(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_github_sync_workflow(TEXT) TO service_role, postgres;

DO $cron$
BEGIN
  -- 1. Marketplaces sin webhook (París, Falabella, Walmart, Ripley) cada 20 minutos exactos
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-marketplaces-20m') THEN
    PERFORM cron.unschedule('sync-marketplaces-20m');
  END IF;
  PERFORM cron.schedule(
    'sync-marketplaces-20m',
    '*/20 * * * *',
    $$SELECT public.trigger_github_sync_workflow('Marketplaces')$$
  );

  -- 2. Respaldo e-commerce (Jumpseller, Tiendanube, WooCommerce, MercadoLibre, Shopify) cada 30 min escalonado
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-ecommerce-backup-30m') THEN
    PERFORM cron.unschedule('sync-ecommerce-backup-30m');
  END IF;
  PERFORM cron.schedule(
    'sync-ecommerce-backup-30m',
    '10,40 * * * *',
    $$SELECT public.trigger_github_sync_workflow('EcommerceBackup')$$
  );

  -- 3. Guardián de salud de integraciones cada 6 horas exactas (01:00, 07:00, 13:00, 19:00 Chile)
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'healthcheck-integrations-6h') THEN
    PERFORM cron.unschedule('healthcheck-integrations-6h');
  END IF;
  PERFORM cron.schedule(
    'healthcheck-integrations-6h',
    '0 4,10,16,22 * * *',
    $$SELECT public.trigger_github_sync_workflow('HealthCheck')$$
  );
END $cron$;
