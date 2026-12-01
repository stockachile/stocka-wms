-- =========================================================================================
-- WMS STOCKA - Migración: Programación confiable vía Supabase pg_cron -> workflow_dispatch
-- para WooDelivery (ALPHA) y LightData, reemplazando el scheduler `schedule:` de GitHub Actions.
-- Reutiliza public.trigger_github_sync_workflow(p_platform) -> Edge Function sync-integrations.
-- Fecha: 2026-12-06
-- =========================================================================================

DO $cron$
BEGIN
  -- 1. WooDelivery (ALPHA): cada 1 hora en ventana operativa de entregas (09:00 a 23:00 Chile -> UTC 12..23 y 00..02)
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-woodelivery-hourly') THEN
    PERFORM cron.unschedule('sync-woodelivery-hourly');
  END IF;
  PERFORM cron.schedule(
    'sync-woodelivery-hourly',
    '15 0,1,2,12,13,14,15,16,17,18,19,20,21,22,23 * * *',
    $$SELECT public.trigger_github_sync_workflow('WooDelivery')$$
  );

  -- 2. LightData (ALPHA): cada 2 horas en ventana operativa (escalonado al minuto :05)
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-lightdata-2h') THEN
    PERFORM cron.unschedule('sync-lightdata-2h');
  END IF;
  PERFORM cron.schedule(
    'sync-lightdata-2h',
    '5 0,2,14,16,18,20,22 * * *',
    $$SELECT public.trigger_github_sync_workflow('LightData')$$
  );
END $cron$;
