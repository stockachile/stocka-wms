-- =========================================================================================
-- WMS STOCKA - POLLER INTELIGENTE DE ENVÍAME CADA 1 MINUTO (PEDIDOS EN PROCESAMIENTO)
-- Fecha: 2026-12-03 (migración 20261209)
--
-- Objetivo:
--   Reducir la latencia de aparición de trackings de Envíame en Torre de Control de
--   ~20-25 minutos a <= 60 segundos para TODAS las plataformas (Shopify, WooCommerce,
--   Jumpseller, Tiendanube, Manual, Logística Inversa).
--
-- Cómo funciona sin sobrecargar Disk IO:
--   1. Consulta SOLO los comercios con enviame_id que actualmente tienen pedidos en
--      estado_wms = 'En procesamiento' sin tracking_number válido (típicamente 5-15 tiendas).
--   2. Lee los últimos 20 envíos de Envíame por comercio y los compara en lote contra
--      enviame_shipments.
--   3. Si no hay envíos nuevos ni cambios, ejecuta 0 escrituras en Postgres (0 Disk IO,
--      0 eventos Realtime). Si aparece un envío nuevo, actualiza enviame_shipments,
--      envios_unificados y orders al instante.
-- =========================================================================================

CREATE OR REPLACE FUNCTION public.poll_enviame_processing_orders()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_secret TEXT;
BEGIN
  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'enviame_poller_secret'
  LIMIT 1;

  IF v_secret IS NULL OR TRIM(v_secret) = '' THEN
    RAISE WARNING 'poll_enviame_processing_orders: secreto enviame_poller_secret no encontrado en vault.secrets';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := 'https://ejtjfaucnxbikrwjwwdu.supabase.co/functions/v1/enviame-webhook',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-poller-secret', v_secret
    ),
    body := jsonb_build_object(
      'mode', 'poll_processing',
      'max_stores', 30,
      'limit_per_store', 80,
      'max_pages', 2
    ),
    timeout_milliseconds := 25000
  );
END;
$function$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'enviame-processing-poller-1m') THEN
    PERFORM cron.unschedule('enviame-processing-poller-1m');
  END IF;

  PERFORM cron.schedule(
    'enviame-processing-poller-1m',
    '* * * * *',
    'SELECT public.poll_enviame_processing_orders()'
  );
END $$;
