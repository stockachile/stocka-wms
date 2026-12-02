-- =========================================================================================
-- WMS STOCKA - FASE 1B: ELIMINACIÓN DE SEQ SCANS EN `profiles` EN 17 TABLAS CALIENTES (31 RLS)
-- Fecha: 2026-12-01 (migración 20261208)
--
-- Objetivo:
--   Reescribir las 31 políticas RLS exactas de las 17 tablas de mayor tráfico
--   (enviame_shipments, optiroute_orders, movements, inventory, products, billing_records,
--    incidencias, bluex_envios, lightdata_envios, starken_envios, merchant_integrations,
--    order_alerts, order_picking_requests, dashboard_news, dashboard_events,
--    sku_equivalences, synced_products) para:
--     1. Eliminar `JOIN profiles` / `EXISTS (... FROM profiles WHERE id = auth.uid())`
--        y `unnest(string_to_array(profiles.comercio, ','))` por fila.
--     2. Evaluar `is_admin()`, `is_admin_or_all()`, `get_my_role()`, `get_my_comercio_tokens()`
--        y `get_my_comercio_raw_tokens()` UNA SOLA VEZ por consulta (InitPlan).
--     3. En `enviame_shipments` y `optiroute_orders`, reemplazar `orders.id::text = ...`
--        por comparación UUID segura con CASE WHEN para habilitar el índice PK de `orders(id)`.
--
-- 100% idempotente y con paridad exacta de permisos respecto a las políticas actuales.
-- =========================================================================================

-- =========================================================================================
-- 1. FUNCIONES HELPER STABLE SECURITY DEFINER (InitPlan: 1 evaluación por consulta)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.is_admin_or_all()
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
      AND (role = 'admin' OR LOWER(TRIM(COALESCE(comercio, ''))) = 'all')
  );
$$;

-- Tokens de comercio preservando mayúsculas/minúsculas (paridad exacta con billing_records e incidencias)
CREATE OR REPLACE FUNCTION public.get_my_comercio_raw_tokens()
RETURNS TEXT[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    ARRAY(
      SELECT TRIM(BOTH FROM token)
      FROM public.profiles p,
           unnest(string_to_array(COALESCE(p.comercio, ''), ',')) AS token
      WHERE p.id = (SELECT auth.uid())
        AND TRIM(BOTH FROM token) <> ''
    ),
    ARRAY[]::text[]
  );
$$;

GRANT EXECUTE ON FUNCTION public.is_admin_or_all() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_my_comercio_raw_tokens() TO anon, authenticated, service_role;


-- =========================================================================================
-- 2. ÍNDICES DE SOPORTE PARA LOS JOINS/FILTROS DE ESTAS POLÍTICAS
-- =========================================================================================
CREATE INDEX IF NOT EXISTS idx_products_lower_comercio
  ON public.products (LOWER(comercio));

CREATE INDEX IF NOT EXISTS idx_inventory_product_id
  ON public.inventory (product_id);

CREATE INDEX IF NOT EXISTS idx_movements_product_id
  ON public.movements (product_id);

CREATE INDEX IF NOT EXISTS idx_orders_external_platform_created_at
  ON public.orders (external_platform, created_at DESC);

DO $$
BEGIN
  IF to_regclass('public.billing_mappings') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_billing_mappings_billing_name ON public.billing_mappings (billing_name)';
  END IF;
END $$;


-- =========================================================================================
-- 3. billing_records (3 políticas)
-- =========================================================================================
DROP POLICY IF EXISTS "Admins gestionan registros de facturacion" ON public.billing_records;
CREATE POLICY "Admins gestionan registros de facturacion"
  ON public.billing_records
  FOR ALL
  TO public
  USING ((SELECT public.is_admin()));

DROP POLICY IF EXISTS "Clientes ven facturacion de sus comercios autorizados" ON public.billing_records;
CREATE POLICY "Clientes ven facturacion de sus comercios autorizados"
  ON public.billing_records
  FOR SELECT
  TO public
  USING (
    (SELECT public.is_admin())
    OR 'all' = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR billing_records.comercio = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR EXISTS (
      SELECT 1
      FROM public.billing_mappings bg
      WHERE bg.billing_name = billing_records.comercio
        AND bg.comercio_nombre = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    )
  );

DROP POLICY IF EXISTS "Clientes pueden actualizar observaciones de sus comercios" ON public.billing_records;
CREATE POLICY "Clientes pueden actualizar observaciones de sus comercios"
  ON public.billing_records
  FOR UPDATE
  TO public
  USING (
    (SELECT public.is_admin())
    OR 'all' = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR billing_records.comercio = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR EXISTS (
      SELECT 1
      FROM public.billing_mappings bg
      WHERE bg.billing_name = billing_records.comercio
        AND bg.comercio_nombre = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    )
  )
  WITH CHECK (
    (SELECT public.is_admin())
    OR 'all' = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR billing_records.comercio = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR EXISTS (
      SELECT 1
      FROM public.billing_mappings bg
      WHERE bg.billing_name = billing_records.comercio
        AND bg.comercio_nombre = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    )
  );


-- =========================================================================================
-- 4. bluex_envios, lightdata_envios, starken_envios (3 políticas)
-- =========================================================================================
DROP POLICY IF EXISTS "Clientes ven sus propios envios en bluex" ON public.bluex_envios;
CREATE POLICY "Clientes ven sus propios envios en bluex"
  ON public.bluex_envios
  FOR SELECT
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(bluex_envios.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes ven sus propios envios en lightdata" ON public.lightdata_envios;
CREATE POLICY "Clientes ven sus propios envios en lightdata"
  ON public.lightdata_envios
  FOR SELECT
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(lightdata_envios.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes ven sus propios envios en starken" ON public.starken_envios;
CREATE POLICY "Clientes ven sus propios envios en starken"
  ON public.starken_envios
  FOR SELECT
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(starken_envios.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );


-- =========================================================================================
-- 5. dashboard_events y dashboard_news (4 políticas)
-- =========================================================================================
DROP POLICY IF EXISTS "Admins pueden gestionar eventos" ON public.dashboard_events;
CREATE POLICY "Admins pueden gestionar eventos"
  ON public.dashboard_events
  FOR ALL
  TO public
  USING ((SELECT public.get_my_role()) = 'admin');

DROP POLICY IF EXISTS "Todos pueden ver eventos según rol" ON public.dashboard_events;
CREATE POLICY "Todos pueden ver eventos según rol"
  ON public.dashboard_events
  FOR SELECT
  TO public
  USING (
    target_role::text = 'all'
    OR target_role::text = (SELECT public.get_my_role())
    OR (SELECT public.get_my_role()) = 'admin'
  );

DROP POLICY IF EXISTS "Admins pueden gestionar noticias" ON public.dashboard_news;
CREATE POLICY "Admins pueden gestionar noticias"
  ON public.dashboard_news
  FOR ALL
  TO public
  USING ((SELECT public.get_my_role()) = 'admin');

DROP POLICY IF EXISTS "Todos pueden ver noticias según rol" ON public.dashboard_news;
CREATE POLICY "Todos pueden ver noticias según rol"
  ON public.dashboard_news
  FOR SELECT
  TO public
  USING (
    target_role::text = 'all'
    OR target_role::text = (SELECT public.get_my_role())
    OR (SELECT public.get_my_role()) = 'admin'
  );


-- =========================================================================================
-- 6. enviame_shipments y optiroute_orders (2 políticas — alto impacto en Disk IO)
-- =========================================================================================
DROP POLICY IF EXISTS "Clientes ven sus propios envios" ON public.enviame_shipments;
CREATE POLICY "Clientes ven sus propios envios"
  ON public.enviame_shipments
  FOR SELECT
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.orders
      WHERE (
        orders.external_order_number = enviame_shipments.order_id
        OR orders.id = CASE
          WHEN enviame_shipments.order_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN enviame_shipments.order_id::uuid
          ELSE NULL
        END
      )
      AND (
        'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        OR LOWER(orders.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
      )
    )
  );

DROP POLICY IF EXISTS "Clientes ven sus propios pedidos de Optiroute por referencia" ON public.optiroute_orders;
CREATE POLICY "Clientes ven sus propios pedidos de Optiroute por referencia"
  ON public.optiroute_orders
  FOR SELECT
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.orders
      WHERE (
        orders.external_order_number = optiroute_orders.id
        OR orders.id = CASE
          WHEN optiroute_orders.id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN optiroute_orders.id::uuid
          ELSE NULL
        END
      )
      AND (
        'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        OR LOWER(orders.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
      )
    )
  );


-- =========================================================================================
-- 7. incidencias (3 políticas)
-- =========================================================================================
DROP POLICY IF EXISTS "Admins ven y gestionan todas las incidencias" ON public.incidencias;
CREATE POLICY "Admins ven y gestionan todas las incidencias"
  ON public.incidencias
  FOR ALL
  TO public
  USING ((SELECT public.is_admin()));

DROP POLICY IF EXISTS "Clientes ven incidencias de su comercio" ON public.incidencias;
CREATE POLICY "Clientes ven incidencias de su comercio"
  ON public.incidencias
  FOR SELECT
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR incidencias.comercio = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes actualizan incidencias de su comercio para responder" ON public.incidencias;
CREATE POLICY "Clientes actualizan incidencias de su comercio para responder"
  ON public.incidencias
  FOR UPDATE
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
    OR incidencias.comercio = ANY ((SELECT public.get_my_comercio_raw_tokens())::text[])
  )
  WITH CHECK (
    status::text = ANY (ARRAY['resuelta'::text, 'descartada'::text])
  );


-- =========================================================================================
-- 8. inventory (4 políticas) y movements (3 políticas) y products (3 políticas)
-- =========================================================================================
DROP POLICY IF EXISTS "inventory_select_policy" ON public.inventory;
CREATE POLICY "inventory_select_policy"
  ON public.inventory
  FOR SELECT
  TO public
  USING (
    (SELECT public.is_admin_or_all())
    OR EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = inventory.product_id
        AND LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    )
  );

DROP POLICY IF EXISTS "inventory_insert_policy" ON public.inventory;
CREATE POLICY "inventory_insert_policy"
  ON public.inventory
  FOR INSERT
  TO public
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = inventory.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "inventory_update_policy" ON public.inventory;
CREATE POLICY "inventory_update_policy"
  ON public.inventory
  FOR UPDATE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = inventory.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = inventory.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "inventory_delete_policy" ON public.inventory;
CREATE POLICY "inventory_delete_policy"
  ON public.inventory
  FOR DELETE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = inventory.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "movements_select_policy" ON public.movements;
CREATE POLICY "movements_select_policy"
  ON public.movements
  FOR SELECT
  TO public
  USING (
    (SELECT public.is_admin_or_all())
    OR EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = movements.product_id
        AND LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    )
  );

DROP POLICY IF EXISTS "movements_insert_policy" ON public.movements;
CREATE POLICY "movements_insert_policy"
  ON public.movements
  FOR INSERT
  TO public
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = movements.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "movements_update_policy" ON public.movements;
CREATE POLICY "movements_update_policy"
  ON public.movements
  FOR UPDATE
  TO public
  USING (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = movements.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.products
      WHERE products.id = movements.product_id
        AND (
          'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
          OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
        )
    )
  );

DROP POLICY IF EXISTS "Clientes ven sus propios productos" ON public.products;
CREATE POLICY "Clientes ven sus propios productos"
  ON public.products
  FOR SELECT
  TO public
  USING (
    (SELECT public.is_admin_or_all())
    OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes pueden insertar sus propios productos" ON public.products;
CREATE POLICY "Clientes pueden insertar sus propios productos"
  ON public.products
  FOR INSERT
  TO public
  WITH CHECK (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes pueden actualizar sus propios productos" ON public.products;
CREATE POLICY "Clientes pueden actualizar sus propios productos"
  ON public.products
  FOR UPDATE
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  )
  WITH CHECK (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );


-- =========================================================================================
-- 9. merchant_integrations, order_alerts, order_picking_requests, sku_equivalences, synced_products
-- =========================================================================================
DROP POLICY IF EXISTS "Clientes gestionan sus credenciales" ON public.merchant_integrations;
CREATE POLICY "Clientes gestionan sus credenciales"
  ON public.merchant_integrations
  FOR ALL
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(merchant_integrations.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes ven sus alertas" ON public.order_alerts;
CREATE POLICY "Clientes ven sus alertas"
  ON public.order_alerts
  FOR SELECT
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(order_alerts.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes pueden marcar alertas leidas" ON public.order_alerts;
CREATE POLICY "Clientes pueden marcar alertas leidas"
  ON public.order_alerts
  FOR UPDATE
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(order_alerts.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Admins y Operarios acceso total a solicitudes de picking" ON public.order_picking_requests;
CREATE POLICY "Admins y Operarios acceso total a solicitudes de picking"
  ON public.order_picking_requests
  FOR ALL
  TO public
  USING (
    (SELECT public.get_my_role()) = ANY (ARRAY['admin'::text, 'operario'::text, 'picker'::text, 'supervisor'::text])
    OR ((SELECT auth.jwt()) ->> 'role'::text) = 'service_role'::text
  );

DROP POLICY IF EXISTS "Clientes gestionan sus equivalencias" ON public.sku_equivalences;
CREATE POLICY "Clientes gestionan sus equivalencias"
  ON public.sku_equivalences
  FOR ALL
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(sku_equivalences.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

DROP POLICY IF EXISTS "Clientes gestionan sus synced_products" ON public.synced_products;
CREATE POLICY "Clientes gestionan sus synced_products"
  ON public.synced_products
  FOR ALL
  TO public
  USING (
    'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(synced_products.comercio) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );


-- =========================================================================================
-- 10. REFRESCAR ESTADÍSTICAS DEL PLANNER
-- =========================================================================================
ANALYZE public.products;
ANALYZE public.inventory;
ANALYZE public.movements;
ANALYZE public.billing_records;
ANALYZE public.optiroute_orders;
