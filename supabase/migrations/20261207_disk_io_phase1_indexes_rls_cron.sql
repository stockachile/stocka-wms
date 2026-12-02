-- =========================================================================================
-- WMS STOCKA - FASE 1: OPTIMIZACIÓN URGENTE DE DISK IO, ÍNDICES, RLS Y PG_CRON
-- Fecha: 2026-12-01 (migración 20261207)
--
-- Objetivo:
--   1. Eliminar Sequential Scans masivos en `orders` (ILIKE external_order_number/tracking),
--      `envios_unificados` (7.032 + 3.067 bloques/consulta), `enviame_shipments` (4.807 bloques)
--      y `dashboard_notifications` (92 Seq Scans / 0% uso de índice).
--   2. Eliminar los ~99.500 Seq Scans cada 3 min en `profiles` causados por políticas RLS
--      y por `check_user_commerce()` re-evaluándose fila por fila.
--   3. Purgar `cron.job_run_details` (35 MB / 3.862 bloques) y dejar limpieza diaria automática.
--   4. Ejecutar ANALYZE sobre las tablas críticas para refrescar el planner tras el reinicio.
--
-- Seguro para ejecutar directamente en Supabase SQL Editor (idempotente, sin pérdida de datos,
-- sin cambios en la lógica de permisos ni downtime prolongado).
-- =========================================================================================

SET search_path TO public, extensions;

-- =========================================================================================
-- 1. EXTENSIÓN PG_TRGM E ÍNDICES EN public.orders
-- =========================================================================================
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Acelera búsquedas `external_order_number ILIKE '%...%'` (top #6 de pg_stat_statements)
CREATE INDEX IF NOT EXISTS idx_orders_external_order_number_trgm
  ON public.orders USING gin (external_order_number gin_trgm_ops);

-- Acelera búsquedas `tracking_number ILIKE '%...%'`
CREATE INDEX IF NOT EXISTS idx_orders_tracking_number_trgm
  ON public.orders USING gin (tracking_number gin_trgm_ops);

-- Búsquedas exactas / IN sobre external_order_number (syncs y webhooks)
CREATE INDEX IF NOT EXISTS idx_orders_external_order_number
  ON public.orders (external_order_number)
  WHERE external_order_number IS NOT NULL;

-- Índices compuestos para listados y RLS por comercio / fecha / estado WMS
CREATE INDEX IF NOT EXISTS idx_orders_comercio_created_at_desc
  ON public.orders (comercio, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_lower_comercio_created_at_desc
  ON public.orders (LOWER(comercio), created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_created_at_desc
  ON public.orders (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_estado_wms_created_at_desc
  ON public.orders (estado_wms, created_at DESC);


-- =========================================================================================
-- 2. ÍNDICES EN public.envios_unificados (Top #1 y #4: ~81 MB en 2 consultas)
-- =========================================================================================

-- Covering index (Index-Only Scan) para KPIs y filtros de vigentes SIN leer TOAST (`raw_data`)
CREATE INDEX IF NOT EXISTS idx_envios_unificados_vigentes_kpis_covering
  ON public.envios_unificados (empresa_comercio_proveedor, courier, created_at DESC)
  INCLUDE (status, global_status, source_table)
  WHERE is_superseded = FALSE;

-- Lookup por referencias en batch (.or(pedido_referencia.in..., tracking.in..., source_id.in...))
CREATE INDEX IF NOT EXISTS idx_envios_unificados_pedido_referencia
  ON public.envios_unificados (pedido_referencia)
  WHERE pedido_referencia IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_envios_unificados_tracking
  ON public.envios_unificados (tracking)
  WHERE tracking IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_envios_unificados_source_id
  ON public.envios_unificados (source_id)
  WHERE source_id IS NOT NULL;

-- Consultas recientes por fuente (ej: source_table = 'lightdata_envios' ORDER BY created_at DESC)
CREATE INDEX IF NOT EXISTS idx_envios_unificados_source_table_created
  ON public.envios_unificados (source_table, created_at DESC);


-- =========================================================================================
-- 3. ÍNDICES EN public.dashboard_notifications (92 Seq Scans, 0% uso de índice)
-- =========================================================================================
CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_created_at_desc
  ON public.dashboard_notifications (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_user_created
  ON public.dashboard_notifications (user_id, created_at DESC)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_role_created
  ON public.dashboard_notifications (target_role, created_at DESC)
  WHERE user_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_dashboard_notifications_unread
  ON public.dashboard_notifications (user_id, target_role, created_at DESC)
  WHERE is_read = FALSE;


-- =========================================================================================
-- 4. ÍNDICES EN public.enviame_shipments (Top #2: 4.807 bloques) Y order_audit_logs (Top #9)
-- =========================================================================================
CREATE INDEX IF NOT EXISTS idx_enviame_shipments_order_id_created
  ON public.enviame_shipments (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_enviame_shipments_tracking_number
  ON public.enviame_shipments (tracking_number)
  WHERE tracking_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_enviame_shipments_created_at_desc
  ON public.enviame_shipments (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id
  ON public.order_items (order_id);

CREATE INDEX IF NOT EXISTS idx_order_items_product_id
  ON public.order_items (product_id);

DO $$
BEGIN
  IF to_regclass('public.order_audit_logs') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_order_audit_logs_order_id_created ON public.order_audit_logs (order_id, created_at DESC)';
  END IF;
END $$;


-- =========================================================================================
-- 5. OPTIMIZACIÓN DE FUNCIONES HELPER Y RLS PARA MATAR LOS ~99.500 SEQ SCANS DE `profiles`
-- =========================================================================================

-- 5.1 is_admin(): STABLE + (SELECT auth.uid()) -> InitPlan (1 sola evaluación por consulta)
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = (SELECT auth.uid())
      AND role = 'admin'
  );
$$;

-- 5.2 get_my_role(): STABLE + (SELECT auth.uid()) -> InitPlan (1 sola evaluación por consulta)
CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT role
  FROM public.profiles
  WHERE id = (SELECT auth.uid())
  LIMIT 1;
$$;

-- 5.3 get_my_comercio_tokens(): STABLE + (SELECT auth.uid()) -> InitPlan
CREATE OR REPLACE FUNCTION public.get_my_comercio_tokens()
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT TRIM(LOWER(token))
      FROM public.profiles p,
           unnest(string_to_array(COALESCE(p.comercio, ''), ',')) AS token
      WHERE p.id = (SELECT auth.uid())
        AND TRIM(token) <> ''
    ),
    ARRAY[]::text[]
  );
$$;

-- 5.4 check_user_commerce(p_comercio): SQL STABLE (SECURITY INVOKER sin SET config)
--     PostgreSQL INLINEA esta función en el WHERE externo, de modo que
--     `(SELECT public.get_my_comercio_tokens())` se evalúa UNA SOLA VEZ por consulta (InitPlan)
--     en lugar de escanear `profiles` una vez por cada fila de `orders`/`envios_unificados`.
CREATE OR REPLACE FUNCTION public.check_user_commerce(p_comercio TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
AS $$
  SELECT
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(TRIM(COALESCE(p_comercio, ''))) = ANY ((SELECT public.get_my_comercio_tokens())::text[]);
$$;

GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_role() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_comercio_tokens() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.check_user_commerce(TEXT) TO anon, authenticated, service_role;

-- 5.5 Optimizar políticas RLS de `dashboard_notifications` (preservando soporte opcional de columna `status`)
DO $$
DECLARE
  v_has_status BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'dashboard_notifications'
      AND column_name = 'status'
  ) INTO v_has_status;

  EXECUTE 'DROP POLICY IF EXISTS "Usuarios ven sus notificaciones o las generales" ON public.dashboard_notifications';

  IF v_has_status THEN
    EXECUTE $pol$
      CREATE POLICY "Usuarios ven sus notificaciones o las generales"
        ON public.dashboard_notifications
        FOR SELECT
        USING (
          (SELECT public.get_my_role()) = 'admin'
          OR (
            status = 'published'
            AND target_role NOT LIKE 'draft:%'
            AND created_at <= timezone('utc'::text, now())
            AND (
              user_id = (SELECT auth.uid())
              OR (
                user_id IS NULL
                AND (
                  target_role = 'all'
                  OR target_role = (SELECT public.get_my_role())
                )
              )
            )
          )
        )
    $pol$;
  ELSE
    EXECUTE $pol$
      CREATE POLICY "Usuarios ven sus notificaciones o las generales"
        ON public.dashboard_notifications
        FOR SELECT
        USING (
          (
            user_id = (SELECT auth.uid())
            OR (
              user_id IS NULL
              AND (
                target_role = 'all'
                OR target_role = (SELECT public.get_my_role())
              )
            )
            OR (SELECT public.get_my_role()) = 'admin'
          )
          AND created_at <= timezone('utc'::text, now())
        )
    $pol$;
  END IF;

  EXECUTE 'DROP POLICY IF EXISTS "Admins pueden gestionar notificaciones" ON public.dashboard_notifications';
  EXECUTE $pol$
    CREATE POLICY "Admins pueden gestionar notificaciones"
      ON public.dashboard_notifications
      FOR ALL
      USING ((SELECT public.get_my_role()) = 'admin')
  $pol$;

  EXECUTE 'DROP POLICY IF EXISTS "Usuarios pueden actualizar sus propias notificaciones" ON public.dashboard_notifications';
  EXECUTE $pol$
    CREATE POLICY "Usuarios pueden actualizar sus propias notificaciones"
      ON public.dashboard_notifications
      FOR UPDATE
      USING (user_id = (SELECT auth.uid()))
  $pol$;
END $$;

-- 5.6 Optimizar políticas RLS calientes en `orders` y `order_items`
DROP POLICY IF EXISTS "Clientes ven sus pedidos" ON public.orders;
CREATE POLICY "Clientes ven sus pedidos" ON public.orders
  FOR SELECT
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(orders.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes pueden editar sus pedidos en procesamiento" ON public.orders;
CREATE POLICY "Clientes pueden editar sus pedidos en procesamiento" ON public.orders
  FOR UPDATE
  TO authenticated
  USING (
    LOWER(TRIM(COALESCE(estado_wms, 'en procesamiento'))) = 'en procesamiento'
    AND LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND (
      public.check_user_commerce(comercio)
      OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
    )
  )
  WITH CHECK (
    LOWER(TRIM(COALESCE(estado_wms, 'en procesamiento'))) = 'en procesamiento'
    AND LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND (
      public.check_user_commerce(comercio)
      OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
    )
  );

DROP POLICY IF EXISTS "Clientes ven items de sus pedidos" ON public.order_items;
CREATE POLICY "Clientes ven items de sus pedidos" ON public.order_items
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.orders
      WHERE orders.id = order_items.order_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(orders.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "Clientes pueden modificar items de pedidos en procesamiento" ON public.order_items;
CREATE POLICY "Clientes pueden modificar items de pedidos en procesamiento" ON public.order_items
  FOR ALL
  TO authenticated
  USING (
    LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND EXISTS (
      SELECT 1
      FROM public.orders
      WHERE orders.id = order_items.order_id
        AND LOWER(TRIM(COALESCE(orders.estado_wms, 'en procesamiento'))) = 'en procesamiento'
        AND (
          public.check_user_commerce(orders.comercio)
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
        )
    )
  )
  WITH CHECK (
    LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND EXISTS (
      SELECT 1
      FROM public.orders
      WHERE orders.id = order_items.order_id
        AND LOWER(TRIM(COALESCE(orders.estado_wms, 'en procesamiento'))) = 'en procesamiento'
        AND (
          public.check_user_commerce(orders.comercio)
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
        )
        AND (
          order_items.product_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM public.products p
            WHERE p.id = order_items.product_id
              AND (
                (
                  public.check_user_commerce(p.comercio)
                  AND LOWER(TRIM(COALESCE(p.comercio, ''))) = LOWER(TRIM(COALESCE(orders.comercio, '')))
                )
                OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
              )
          )
        )
    )
  );

DROP POLICY IF EXISTS "Clientes pueden insertar items en sus pedidos" ON public.order_items;
CREATE POLICY "Clientes pueden insertar items en sus pedidos" ON public.order_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND EXISTS (
      SELECT 1
      FROM public.orders
      WHERE orders.id = order_items.order_id
        AND orders.merchant_id = (SELECT auth.uid())
        AND (
          order_items.product_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM public.products p
            WHERE p.id = order_items.product_id
              AND public.check_user_commerce(p.comercio)
              AND LOWER(TRIM(COALESCE(p.comercio, ''))) = LOWER(TRIM(COALESCE(orders.comercio, '')))
          )
        )
    )
  );

-- 5.7 Optimizar políticas RLS de `optiroute_route_records`, `product_locations` y `order_picking_requests`
DO $$
BEGIN
  IF to_regclass('public.optiroute_route_records') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Permitir lectura de rutas optiroute a usuarios autenticados" ON public.optiroute_route_records';
    EXECUTE $pol$
      CREATE POLICY "Permitir lectura de rutas optiroute a usuarios autenticados"
        ON public.optiroute_route_records
        FOR SELECT
        TO authenticated
        USING (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Permitir inserción y actualización de rutas optiroute a usuarios autenticados" ON public.optiroute_route_records';
    EXECUTE $pol$
      CREATE POLICY "Permitir inserción y actualización de rutas optiroute a usuarios autenticados"
        ON public.optiroute_route_records
        FOR ALL
        TO authenticated
        USING (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
        WITH CHECK (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;
  END IF;

  IF to_regclass('public.product_locations') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Autenticados pueden ver ubicaciones" ON public.product_locations';
    EXECUTE $pol$
      CREATE POLICY "Autenticados pueden ver ubicaciones"
        ON public.product_locations
        FOR SELECT
        TO authenticated
        USING (
          (SELECT public.is_admin())
          OR public.check_user_commerce(comercio)
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Autenticados pueden insertar ubicaciones" ON public.product_locations';
    EXECUTE $pol$
      CREATE POLICY "Autenticados pueden insertar ubicaciones"
        ON public.product_locations
        FOR INSERT
        TO authenticated
        WITH CHECK (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Autenticados pueden actualizar ubicaciones" ON public.product_locations';
    EXECUTE $pol$
      CREATE POLICY "Autenticados pueden actualizar ubicaciones"
        ON public.product_locations
        FOR UPDATE
        TO authenticated
        USING (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
        WITH CHECK (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Autenticados pueden eliminar ubicaciones" ON public.product_locations';
    EXECUTE $pol$
      CREATE POLICY "Autenticados pueden eliminar ubicaciones"
        ON public.product_locations
        FOR DELETE
        TO authenticated
        USING (
          (SELECT public.is_admin())
          OR (SELECT public.get_my_role()) IN ('operario', 'picker', 'supervisor')
        )
    $pol$;
  END IF;

  IF to_regclass('public.order_picking_requests') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS "Clientes consultan solicitudes de su comercio" ON public.order_picking_requests';
    EXECUTE $pol$
      CREATE POLICY "Clientes consultan solicitudes de su comercio"
        ON public.order_picking_requests
        FOR SELECT
        TO authenticated
        USING (
          (
            public.check_user_commerce(comercio)
            AND EXISTS (
              SELECT 1 FROM public.orders o
              WHERE o.id = order_picking_requests.order_id
                AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(COALESCE(order_picking_requests.comercio, '')))
            )
          )
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Clientes crean solicitudes para su comercio" ON public.order_picking_requests';
    EXECUTE $pol$
      CREATE POLICY "Clientes crean solicitudes para su comercio"
        ON public.order_picking_requests
        FOR INSERT
        TO authenticated
        WITH CHECK (
          (
            public.check_user_commerce(comercio)
            AND EXISTS (
              SELECT 1 FROM public.orders o
              WHERE o.id = order_picking_requests.order_id
                AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(COALESCE(order_picking_requests.comercio, '')))
            )
          )
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'picker', 'supervisor')
        )
    $pol$;

    EXECUTE 'DROP POLICY IF EXISTS "Clientes actualizan solicitudes pendientes de su comercio" ON public.order_picking_requests';
    EXECUTE $pol$
      CREATE POLICY "Clientes actualizan solicitudes pendientes de su comercio"
        ON public.order_picking_requests
        FOR UPDATE
        TO authenticated
        USING (
          (
            public.check_user_commerce(comercio)
            AND EXISTS (
              SELECT 1 FROM public.orders o
              WHERE o.id = order_picking_requests.order_id
                AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(COALESCE(order_picking_requests.comercio, '')))
            )
          )
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'picker', 'supervisor')
        )
        WITH CHECK (
          (
            public.check_user_commerce(comercio)
            AND EXISTS (
              SELECT 1 FROM public.orders o
              WHERE o.id = order_picking_requests.order_id
                AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(COALESCE(order_picking_requests.comercio, '')))
            )
          )
          OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'picker', 'supervisor')
        )
    $pol$;
  END IF;
END $$;


-- =========================================================================================
-- 6. PURGA DE cron.job_run_details (35 MB / 3.862 bloques) + LIMPIEZA DIARIA AUTOMÁTICA
-- =========================================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron') THEN
    DELETE FROM cron.job_run_details
    WHERE start_time < now() - interval '7 days';

    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-cron-job-run-details') THEN
      PERFORM cron.unschedule('cleanup-cron-job-run-details');
    END IF;

    PERFORM cron.schedule(
      'cleanup-cron-job-run-details',
      '30 4 * * *',
      $cron$DELETE FROM cron.job_run_details WHERE start_time < now() - interval '7 days'$cron$
    );
  END IF;
END $$;


-- =========================================================================================
-- 7. REFRESCAR ESTADÍSTICAS DEL PLANNER (ANALYZE)
-- =========================================================================================
ANALYZE public.profiles;
ANALYZE public.orders;
ANALYZE public.order_items;
ANALYZE public.envios_unificados;
ANALYZE public.enviame_shipments;
ANALYZE public.dashboard_notifications;

DO $$
BEGIN
  IF to_regclass('public.order_audit_logs') IS NOT NULL THEN
    EXECUTE 'ANALYZE public.order_audit_logs';
  END IF;
END $$;
