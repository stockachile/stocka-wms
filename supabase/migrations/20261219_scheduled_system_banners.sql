-- =========================================================================================
-- WMS STOCKA - Programación Automática de Barra Superior + Destinatarios Específicos
--              en Noticias y Banners (Comercios y Usuarios marcados)
-- Fecha: 2026-12-12 (migración 20261219)
--
-- Objetivo:
--   1. Permitir programar activación (scheduled_at) y desactivación opcional (expires_at)
--      en public.system_banners mediante pg_cron cada 1 minuto en SQL puro (0 HTTP / 0 IO ocioso).
--   2. Agregar soporte nativo de destinatarios específicos (target_comercios TEXT[] y
--      target_user_ids UUID[]) en public.dashboard_news y public.system_banners para marcar
--      exactamente qué comercios y/o usuarios ven la noticia, el banner y reciben Inbox/Push/Correo.
--   3. Reforzar RLS de public.dashboard_news usando public.matches_comm_audience(...).
-- =========================================================================================

-- 1. Columnas de programación, metadata y segmentación en system_banners
ALTER TABLE public.system_banners
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS schedule_status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS logo_url TEXT,
  ADD COLUMN IF NOT EXISTS link_news_id UUID REFERENCES public.dashboard_news(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS link_label VARCHAR(120),
  ADD COLUMN IF NOT EXISTS target_comercios TEXT[],
  ADD COLUMN IF NOT EXISTS target_user_ids UUID[];

-- 2. Columnas de segmentación específica en dashboard_news
ALTER TABLE public.dashboard_news
  ADD COLUMN IF NOT EXISTS target_comercios TEXT[],
  ADD COLUMN IF NOT EXISTS target_user_ids UUID[];

-- 3. Helper RLS optimizado para validar audiencia (rol general o comercios/usuarios marcados)
CREATE OR REPLACE FUNCTION public.matches_comm_audience(
  p_target_role TEXT,
  p_target_comercios TEXT[],
  p_target_user_ids UUID[]
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $fn$
  SELECT
    CASE
      WHEN COALESCE(array_length(p_target_comercios, 1), 0) > 0
        OR COALESCE(array_length(p_target_user_ids, 1), 0) > 0
      THEN (
        (
          COALESCE(array_length(p_target_user_ids, 1), 0) > 0
          AND (SELECT auth.uid()) = ANY(p_target_user_ids)
        )
        OR (
          COALESCE(array_length(p_target_comercios, 1), 0) > 0
          AND EXISTS (
            SELECT 1
            FROM unnest(p_target_comercios) AS tc
            WHERE TRIM(LOWER(tc)) = ANY((SELECT public.get_my_comercio_tokens())::text[])
          )
        )
      )
      ELSE (
        COALESCE(p_target_role, 'all') = 'all'
        OR COALESCE(p_target_role, 'all') = (SELECT public.get_my_role())
      )
    END;
$fn$;

-- 4. Actualizar RLS de lectura en dashboard_news para respetar destinatarios marcados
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
      AND public.matches_comm_audience(target_role::text, target_comercios, target_user_ids)
    )
  );

-- 5. Índices parciales para verificación instantánea de banners sin impacto en Disk IO
CREATE INDEX IF NOT EXISTS idx_system_banners_scheduled_due
  ON public.system_banners (scheduled_at)
  WHERE schedule_status = 'scheduled' AND is_active = false AND scheduled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_system_banners_expires_due
  ON public.system_banners (expires_at)
  WHERE is_active = true AND expires_at IS NOT NULL;

-- 6. Función SQL ejecutada por pg_cron para activar/expirar banners programados
CREATE OR REPLACE FUNCTION public.process_scheduled_system_banners()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_banner_to_activate UUID;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
  -- 6A. Desactivar banners activos cuyo expires_at ya venció
  IF EXISTS (
    SELECT 1
    FROM public.system_banners
    WHERE is_active = true
      AND expires_at IS NOT NULL
      AND expires_at <= v_now
  ) THEN
    UPDATE public.system_banners
    SET is_active = false,
        schedule_status = 'expired'
    WHERE is_active = true
      AND expires_at IS NOT NULL
      AND expires_at <= v_now;
  END IF;

  -- 6B. Revisar si existe algún banner programado cuya hora de activación ya llegó
  SELECT id INTO v_banner_to_activate
  FROM public.system_banners
  WHERE schedule_status = 'scheduled'
    AND is_active = false
    AND scheduled_at IS NOT NULL
    AND scheduled_at <= v_now
    AND (expires_at IS NULL OR expires_at > v_now)
  ORDER BY scheduled_at DESC
  LIMIT 1;

  IF v_banner_to_activate IS NOT NULL THEN
    -- Desactivar otros banners activos (excepto si en el futuro se permite coexistencia; hoy es 1 activo a la vez)
    UPDATE public.system_banners
    SET is_active = false
    WHERE is_active = true
      AND id <> v_banner_to_activate;

    -- Marcar otros banners programados más antiguos ya vencidos como reemplazados
    UPDATE public.system_banners
    SET schedule_status = 'superseded'
    WHERE schedule_status = 'scheduled'
      AND id <> v_banner_to_activate
      AND scheduled_at <= v_now;

    -- Activar el banner programado
    UPDATE public.system_banners
    SET is_active = true,
        schedule_status = 'active',
        created_at = v_now
    WHERE id = v_banner_to_activate;
  END IF;

  -- 6C. Limpiar banners programados que ya expiraron antes de activarse
  IF EXISTS (
    SELECT 1
    FROM public.system_banners
    WHERE schedule_status = 'scheduled'
      AND expires_at IS NOT NULL
      AND expires_at <= v_now
  ) THEN
    UPDATE public.system_banners
    SET schedule_status = 'expired',
        is_active = false
    WHERE schedule_status = 'scheduled'
      AND expires_at IS NOT NULL
      AND expires_at <= v_now;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.process_scheduled_system_banners() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_scheduled_system_banners() TO service_role, postgres;

-- 7. Programar pg_cron cada 1 minuto
DO $cron$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'process-scheduled-banners-1m') THEN
    PERFORM cron.unschedule('process-scheduled-banners-1m');
  END IF;

  PERFORM cron.schedule(
    'process-scheduled-banners-1m',
    '* * * * *',
    $$SELECT public.process_scheduled_system_banners()$$
  );
END $cron$;

COMMENT ON COLUMN public.system_banners.scheduled_at IS 'Fecha/hora UTC programada para activar automáticamente el banner.';
COMMENT ON COLUMN public.system_banners.expires_at IS 'Fecha/hora UTC opcional para desactivar automáticamente el banner.';
COMMENT ON COLUMN public.system_banners.schedule_status IS 'Estado de programación: scheduled | active | expired | superseded | NULL.';
COMMENT ON COLUMN public.system_banners.target_comercios IS 'Lista opcional de comercios específicos destinatarios del banner.';
COMMENT ON COLUMN public.system_banners.target_user_ids IS 'Lista opcional de UUIDs de usuarios específicos destinatarios del banner.';
COMMENT ON COLUMN public.dashboard_news.target_comercios IS 'Lista opcional de comercios específicos destinatarios de la noticia y sus notificaciones.';
COMMENT ON COLUMN public.dashboard_news.target_user_ids IS 'Lista opcional de UUIDs de usuarios específicos destinatarios de la noticia y sus notificaciones.';
