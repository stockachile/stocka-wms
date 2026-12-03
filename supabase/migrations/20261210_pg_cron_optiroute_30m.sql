-- =========================================================================================
-- WMS STOCKA - Programación confiable de OptiRoute vía Supabase pg_cron -> workflow_dispatch
-- Fecha: 2026-12-03 (migración 20261210)
--
-- Reutiliza public.trigger_github_sync_workflow('Optiroute') -> Edge Function sync-integrations
-- para evitar que GitHub Actions descarte o retrase por 15-38h las ejecuciones de optiroute_sync.yml.
-- Corre cada 30 minutos en ventana operativa (08:00 a 23:30 Chile -> UTC 11..23 y 00..02).
-- =========================================================================================

DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'sync-optiroute-30m') THEN
    PERFORM cron.unschedule('sync-optiroute-30m');
  END IF;

  PERFORM cron.schedule(
    'sync-optiroute-30m',
    '10,40 0,1,2,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *',
    $$SELECT public.trigger_github_sync_workflow('Optiroute')$$
  );
END $cron$;
