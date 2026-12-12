-- =========================================================================================
-- WMS STOCKA - Publicación y Envío Programado de Noticias y Notificaciones
-- Fecha: 2026-12-12 (migración 20261218)
--
-- Objetivo:
--   Permitir programar desde "Notificaciones y Comunicaciones > Redactor de Noticias 2.0"
--   una fecha/hora exacta de publicación en Noticias junto con el envío automático de:
--     1. Publicación en dashboard_news (visible en Mini Blog + popup de bienvenida)
--     2. Notificación en Inbox / campanita (dashboard_notifications) [opcional]
--     3. Aviso Push al dispositivo PWA (send-web-push) [opcional]
--     4. Correo masivo vía Brevo desde info@stocka.cl [opcional]
--
-- Diseño Disk-IO Friendly:
--   - Índice parcial sobre (scheduled_at) WHERE status = 'scheduled' AND scheduled_at IS NOT NULL.
--   - El cron de 1 minuto revisa IF NOT EXISTS primero: cuando no hay noticias vencidas,
--     ejecuta 0 llamadas HTTP y 0 escrituras.
--   - RLS optimizado con (SELECT public.get_my_role()) e initPlan, ocultando siempre
--     borradores y noticias programadas a usuarios no administradores.
-- =========================================================================================

-- 1. Columnas de estado y programación en dashboard_news
ALTER TABLE public.dashboard_news
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'published',
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS notify_email BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS notify_push BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS notify_inbox BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS email_config JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS dispatch_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS dispatch_log JSONB DEFAULT '{}'::jsonb;

-- 2. Asegurar columna status en dashboard_events y dashboard_notifications para consistencia
ALTER TABLE public.dashboard_events
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'published';

ALTER TABLE public.dashboard_notifications
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'published';

-- 3. Backfill de borradores existentes codificados en target_role = 'draft:...'
UPDATE public.dashboard_news
SET status = 'draft'
WHERE target_role LIKE 'draft:%' AND status <> 'draft';

UPDATE public.dashboard_news
SET status = 'scheduled'
WHERE target_role LIKE 'scheduled:%' AND status NOT IN ('scheduled', 'publishing');

UPDATE public.dashboard_events
SET status = 'draft'
WHERE target_role LIKE 'draft:%' AND status <> 'draft';

UPDATE public.dashboard_notifications
SET status = 'draft'
WHERE target_role LIKE 'draft:%' AND status <> 'draft';

-- 4. Índice parcial para polling sin impacto en Disk IO
CREATE INDEX IF NOT EXISTS idx_dashboard_news_scheduled_due
  ON public.dashboard_news (scheduled_at)
  WHERE status = 'scheduled' AND scheduled_at IS NOT NULL;

-- 5. Reforzar políticas RLS de lectura (compatibles con optimización initPlan)
DROP POLICY IF EXISTS "Todos pueden ver noticias según rol" ON public.dashboard_news;
CREATE POLICY "Todos pueden ver noticias según rol"
  ON public.dashboard_news
  FOR SELECT
  TO public
  USING (
    (SELECT public.get_my_role()) = 'admin'
    OR (
      COALESCE(status, 'published') = 'published'
      AND target_role::text NOT LIKE 'draft:%'
      AND target_role::text NOT LIKE 'scheduled:%'
      AND (scheduled_at IS NULL OR scheduled_at <= timezone('utc'::text, now()))
      AND (
        target_role::text = 'all'
        OR target_role::text = (SELECT public.get_my_role())
      )
    )
  );

DROP POLICY IF EXISTS "Todos pueden ver eventos según rol" ON public.dashboard_events;
CREATE POLICY "Todos pueden ver eventos según rol"
  ON public.dashboard_events
  FOR SELECT
  TO public
  USING (
    (SELECT public.get_my_role()) = 'admin'
    OR (
      COALESCE(status, 'published') = 'published'
      AND target_role::text NOT LIKE 'draft:%'
      AND target_role::text NOT LIKE 'scheduled:%'
      AND (
        target_role::text = 'all'
        OR target_role::text = (SELECT public.get_my_role())
      )
    )
  );

DROP POLICY IF EXISTS "Usuarios ven sus notificaciones o las generales" ON public.dashboard_notifications;
CREATE POLICY "Usuarios ven sus notificaciones o las generales"
  ON public.dashboard_notifications
  FOR SELECT
  TO public
  USING (
    (SELECT public.get_my_role()) = 'admin'
    OR (
      COALESCE(status, 'published') = 'published'
      AND target_role::text NOT LIKE 'draft:%'
      AND target_role::text NOT LIKE 'scheduled:%'
      AND created_at <= timezone('utc'::text, now())
      AND (
        user_id = (SELECT auth.uid())
        OR (
          user_id IS NULL
          AND (
            target_role::text = 'all'
            OR target_role::text = (SELECT public.get_my_role())
          )
        )
      )
    )
  );

-- 6. Función disparadora pg_cron -> Edge Function dispatch-scheduled-news
CREATE OR REPLACE FUNCTION public.trigger_scheduled_news_dispatch()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $function$
DECLARE
  v_secret TEXT;
  v_has_due BOOLEAN;
BEGIN
  -- Revisión ultra liviana sobre índice parcial: si no hay publicaciones vencidas, salir con 0 HTTP y 0 escrituras
  SELECT EXISTS (
    SELECT 1
    FROM public.dashboard_news
    WHERE status = 'scheduled'
      AND scheduled_at IS NOT NULL
      AND scheduled_at <= timezone('utc'::text, now())
  ) INTO v_has_due;

  IF NOT v_has_due THEN
    RETURN;
  END IF;

  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'sync_cron_secret'
  LIMIT 1;

  IF v_secret IS NULL OR TRIM(v_secret) = '' THEN
    RAISE WARNING 'trigger_scheduled_news_dispatch: secreto sync_cron_secret no encontrado en vault.secrets';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := 'https://ejtjfaucnxbikrwjwwdu.supabase.co/functions/v1/dispatch-scheduled-news',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', v_secret
    ),
    body := jsonb_build_object(
      'source', 'pg_cron'
    ),
    timeout_milliseconds := 25000
  );
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'trigger_scheduled_news_dispatch error: %', SQLERRM;
END;
$function$;

REVOKE ALL ON FUNCTION public.trigger_scheduled_news_dispatch() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_scheduled_news_dispatch() TO service_role, postgres;

-- 7. Programar pg_cron cada 1 minuto
DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'dispatch-scheduled-news-1m') THEN
    PERFORM cron.unschedule('dispatch-scheduled-news-1m');
  END IF;

  PERFORM cron.schedule(
    'dispatch-scheduled-news-1m',
    '* * * * *',
    $$SELECT public.trigger_scheduled_news_dispatch()$$
  );
END $cron$;

COMMENT ON COLUMN public.dashboard_news.status IS 'Estado editorial: published | draft | scheduled | publishing';
COMMENT ON COLUMN public.dashboard_news.scheduled_at IS 'Fecha/hora UTC programada para publicación automática y envío de notificaciones.';
COMMENT ON COLUMN public.dashboard_news.notify_email IS 'Indica si se debe enviar correo masivo vía Brevo (info@stocka.cl) al publicarse.';
COMMENT ON COLUMN public.dashboard_news.notify_push IS 'Indica si se debe enviar aviso Web Push (PWA) al publicarse.';
COMMENT ON COLUMN public.dashboard_news.notify_inbox IS 'Indica si se debe crear una notificación en Inbox (campanita) al publicarse.';
COMMENT ON COLUMN public.dashboard_news.email_config IS 'Configuración del correo programado: { subject, audience_preset, commerce, custom_recipients }.';
COMMENT ON COLUMN public.dashboard_news.dispatch_log IS 'Auditoría del envío automático ejecutado por dispatch-scheduled-news.';
