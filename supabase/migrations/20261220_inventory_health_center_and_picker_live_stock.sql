-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: CENTRO DE SALUD DE INVENTARIO + STOCK EN VIVO PICKER +
--                         REPORTES DE DESCUADRE EN TERRENO (SOLO ADMIN)
-- Fecha: 2026-12-13 (Secuencia 20261220)
-- =========================================================================================
-- Alcance:
--   1. Tabla `public.inventory_discrepancy_reports` para registrar reportes de descuadre físico
--      levantados desde el Sistema Picker SIN bloquear el pedido ni alertar al Seller.
--      Incluye snapshot inmutable del stock WMS al instante del reporte, deduplicación por
--      (product_id, warehouse_id) abierto, historial de confirmaciones y flujo de resolución.
--   2. Índice compuesto `idx_order_items_product_warehouse` para consultas sub-5ms de desglose
--      en vivo (cuidando Disk IO).
--   3. RPC `public.get_picker_live_stock_breakdown` (batch por pedido abierto): devuelve por SKU
--      disponible, en estante esperado (min/max), en mesa (preparados vs en preparación [este
--      pedido vs otros]), comprometidos sin preparar, reserva de traslado, otras bodegas,
--      ubicaciones secundarias y reportes abiertos previos.
--   4. RPC `public.report_picker_stock_discrepancy`: captura snapshot autoritativo en servidor,
--      calcula severidad automática, deduplica reportes abiertos del mismo SKU/bodega y envía
--      Web Push SOLO a Admins cuando la severidad es 'critico' (riesgo inminente de quiebre).
--   5. RPC `public.get_inventory_discrepancy_reports`: alimenta el Centro de Salud Admin con
--      comparación Snapshot vs Stock Actual, movimientos desde el reporte y auto-diagnóstico
--      cruzado (desacople Kardex, stock/déficit en otras bodegas, traslados en curso, pedidos
--      descalzados e ingresos pendientes).
--   6. RPC `public.resolve_inventory_discrepancy_report`: flujo de revisión, envío a conteo,
--      resolución auditada o descarte tipificado.
--   7. Extensión de `public.get_inventory_health_summary` para incluir contadores de descuadres
--      reportados en terreno en el resumen global y badge del sidebar.
-- =========================================================================================

BEGIN;

-- =========================================================================================
-- 1. ÍNDICES DE SOPORTE PARA DESGLOSE EN VIVO (BAJO IMPACTO DISK IO)
-- =========================================================================================
CREATE INDEX IF NOT EXISTS idx_order_items_product_warehouse
  ON public.order_items (product_id, warehouse_id)
  WHERE product_id IS NOT NULL AND warehouse_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_movements_prod_wh_date
  ON public.movements (product_id, warehouse_id, date DESC)
  WHERE product_id IS NOT NULL AND warehouse_id IS NOT NULL;

-- =========================================================================================
-- 2. TABLA DEDICADA: public.inventory_discrepancy_reports
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.inventory_discrepancy_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  warehouse_id UUID NOT NULL REFERENCES public.warehouses(id) ON DELETE CASCADE,
  warehouse_name TEXT,
  comercio TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT,
  location_label TEXT,
  source_order_id UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  source_order_number TEXT,
  source_field_alert_id UUID REFERENCES public.order_field_alerts(id) ON DELETE SET NULL,

  status TEXT NOT NULL DEFAULT 'abierta'
    CHECK (status IN ('abierta', 'en_revision', 'en_conteo', 'resuelta', 'descartada')),
  severity TEXT NOT NULL DEFAULT 'medio'
    CHECK (severity IN ('critico', 'alto', 'medio', 'bajo')),
  discrepancy_type TEXT NOT NULL DEFAULT 'menor_al_sistema'
    CHECK (discrepancy_type IN (
      'vacio_cero',
      'menor_al_sistema',
      'mayor_al_sistema',
      'ubicacion_mezclada',
      'danado_merma',
      'otro'
    )),

  observed_mode TEXT NOT NULL DEFAULT 'exact'
    CHECK (observed_mode IN ('exact', 'estimate')),
  observed_qty INTEGER CHECK (observed_qty IS NULL OR observed_qty >= 0),
  observed_estimate TEXT,
  estimated_delta INTEGER,

  -- Snapshot inmutable del stock WMS al instante exacto del reporte
  snap_physical INTEGER NOT NULL DEFAULT 0,
  snap_deficit INTEGER NOT NULL DEFAULT 0,
  snap_available INTEGER NOT NULL DEFAULT 0,
  snap_shelf_expected_min INTEGER NOT NULL DEFAULT 0,
  snap_shelf_expected_max INTEGER NOT NULL DEFAULT 0,
  snap_reserved_total INTEGER NOT NULL DEFAULT 0,
  snap_in_prep_qty INTEGER NOT NULL DEFAULT 0,
  snap_picked_qty INTEGER NOT NULL DEFAULT 0,
  snap_committed_qty INTEGER NOT NULL DEFAULT 0,
  snap_transfer_reserved_qty INTEGER NOT NULL DEFAULT 0,
  snap_other_warehouses JSONB NOT NULL DEFAULT '[]'::jsonb,
  snap_extra_locations JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Trazabilidad de operarios y deduplicación
  reported_by TEXT NOT NULL DEFAULT 'Operario Picker',
  picker_notes TEXT,
  report_count INTEGER NOT NULL DEFAULT 1,
  confirmations JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_reported_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

  -- Gestión y cierre Admin
  resolution_type TEXT,
  resolution_note TEXT,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  linked_count_request_id UUID,
  linked_movement_id UUID,
  admin_notes JSONB NOT NULL DEFAULT '[]'::jsonb,

  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

COMMENT ON TABLE public.inventory_discrepancy_reports IS
  'Reportes internos de descuadre físico de inventario levantados desde el Sistema Picker. Exclusivos para Admins en el Centro de Salud de Inventario (no bloquean pedidos ni notifican a Sellers).';

-- Garantiza 1 solo caso abierto activo por (product_id, warehouse_id) para deduplicación limpia
CREATE UNIQUE INDEX IF NOT EXISTS uq_inv_discrepancy_open_prod_wh
  ON public.inventory_discrepancy_reports (product_id, warehouse_id)
  WHERE status IN ('abierta', 'en_revision', 'en_conteo');

CREATE INDEX IF NOT EXISTS idx_inv_discrepancy_status_sev
  ON public.inventory_discrepancy_reports (status, severity, last_reported_at DESC);

CREATE INDEX IF NOT EXISTS idx_inv_discrepancy_comercio_status
  ON public.inventory_discrepancy_reports (LOWER(comercio), status, last_reported_at DESC);

CREATE OR REPLACE FUNCTION public.handle_inv_discrepancy_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := timezone('utc'::text, now());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_inv_discrepancy_updated_at ON public.inventory_discrepancy_reports;
CREATE TRIGGER trg_inv_discrepancy_updated_at
  BEFORE UPDATE ON public.inventory_discrepancy_reports
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_inv_discrepancy_updated_at();

ALTER TABLE public.inventory_discrepancy_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins gestionan reportes de descuadre de inventario" ON public.inventory_discrepancy_reports;
CREATE POLICY "Admins gestionan reportes de descuadre de inventario"
  ON public.inventory_discrepancy_reports
  FOR ALL
  TO authenticated
  USING (
    (SELECT public.is_admin())
    OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
  )
  WITH CHECK (
    (SELECT public.is_admin())
    OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
  );

GRANT ALL ON public.inventory_discrepancy_reports TO postgres, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.inventory_discrepancy_reports TO authenticated;

-- Publicar en Supabase Realtime para actualización instantánea en Centro de Salud Admin
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'inventory_discrepancy_reports'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.inventory_discrepancy_reports;
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'No se pudo agregar inventory_discrepancy_reports a supabase_realtime: %', SQLERRM;
END $$;


-- =========================================================================================
-- 3. HELPER INTERNO: PALABRA CLAVE DE BODEGA PARA CRUZE CON product_locations
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.resolve_warehouse_keyword(p_wh_name TEXT, p_sucursal TEXT DEFAULT NULL)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_txt TEXT := LOWER(TRIM(COALESCE(NULLIF(TRIM(p_wh_name), ''), p_sucursal, '')));
BEGIN
  IF v_txt LIKE '%ñuñoa%' OR v_txt LIKE '%nunoa%' THEN
    RETURN 'ñuñoa';
  ELSIF v_txt LIKE '%reina%' THEN
    RETURN 'reina';
  ELSIF v_txt LIKE '%recoleta%' THEN
    RETURN 'recoleta';
  END IF;
  RETURN NULLIF(v_txt, '');
END;
$$;


-- =========================================================================================
-- 4. RPC 1: get_picker_live_stock_breakdown (Consulta batch por pedido abierto desde Picker)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.get_picker_live_stock_breakdown(
  p_external_order_numbers TEXT[] DEFAULT NULL,
  p_comercio TEXT DEFAULT NULL,
  p_sucursal TEXT DEFAULT NULL,
  p_skus TEXT[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_central_wh UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
  v_clean_nums TEXT[];
  v_order public.orders%ROWTYPE;
  v_order_found BOOLEAN := FALSE;
  v_comercio TEXT;
  v_cfg RECORD;
  v_wh_id UUID;
  v_wh_name TEXT;
  v_wh_kw TEXT;
  v_raw_sku TEXT;
  v_tokens TEXT[];
  v_prod_found BOOLEAN := FALSE;
  v_prod_id UUID;
  v_prod_sku TEXT;
  v_prod_name TEXT;
  v_prod_is_virtual BOOLEAN := FALSE;
  v_prod_stock_critico INTEGER := 0;
  v_items_map JSONB := '{}'::jsonb;
  v_inv_reserved INTEGER := 0;
  v_inv_committed INTEGER := 0;
  v_picked_qty INTEGER;
  v_in_prep_this INTEGER;
  v_in_prep_other INTEGER;
  v_in_prep_total INTEGER;
  v_committed_live INTEGER;
  v_en_mesa_total INTEGER;
  v_phys INTEGER;
  v_deficit INTEGER;
  v_net_phys INTEGER;
  v_trf_res INTEGER;
  v_in_transit INTEGER;
  v_available INTEGER;
  v_shelf_min INTEGER;
  v_shelf_max INTEGER;
  v_other_wh JSONB;
  v_locs JSONB;
  v_open_rep JSONB;
  v_order_family_ids UUID[] := ARRAY[]::UUID[];
BEGIN
  -- 1. Resolver pedido activo si viene número de orden
  IF p_external_order_numbers IS NOT NULL AND array_length(p_external_order_numbers, 1) IS NOT NULL THEN
    SELECT ARRAY(
      SELECT DISTINCT UPPER(TRIM(ltrim(val, '#')))
      FROM unnest(p_external_order_numbers) AS val
      WHERE TRIM(COALESCE(val, '')) <> ''
    ) INTO v_clean_nums;

    IF v_clean_nums IS NOT NULL AND array_length(v_clean_nums, 1) IS NOT NULL THEN
      SELECT o.*
      INTO v_order
      FROM public.orders o
      WHERE (
        UPPER(TRIM(COALESCE(o.external_order_number, ''))) = ANY(v_clean_nums)
        OR UPPER(TRIM(ltrim(COALESCE(o.external_order_number, ''), '#'))) = ANY(v_clean_nums)
        OR o.external_order_number = ANY(p_external_order_numbers)
      )
        AND COALESCE(o.estado_wms, '') NOT IN ('Cancelado', 'Archivado')
      ORDER BY
        CASE WHEN COALESCE(o.estado_wms, '') IN ('En preparación', 'Pickeado') THEN 0 ELSE 1 END,
        CASE
          WHEN NULLIF(TRIM(COALESCE(p_comercio, '')), '') IS NOT NULL
            AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(p_comercio))
          THEN 0
          ELSE 1
        END,
        o.created_at DESC
      LIMIT 1;

      IF FOUND THEN
        v_order_found := TRUE;
        SELECT ARRAY(
          SELECT id FROM public.orders
          WHERE id = v_order.id
             OR consolidated_into_order_id = v_order.id
             OR (v_order.consolidated_into_order_id IS NOT NULL AND id = v_order.consolidated_into_order_id)
        ) INTO v_order_family_ids;
      END IF;
    END IF;
  END IF;

  -- 2. Resolver comercio y verificar si tiene control de inventario activo
  v_comercio := COALESCE(
    NULLIF(TRIM(COALESCE(v_order.comercio, '')), ''),
    NULLIF(TRIM(COALESCE(p_comercio, '')), '')
  );

  IF v_comercio IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'inventory_tracked', false,
      'reason', 'Comercio no identificado',
      'items', '{}'::jsonb
    );
  END IF;

  SELECT comercio, COALESCE(inventario_seguimiento, FALSE) AS tracked, default_warehouse_id
  INTO v_cfg
  FROM public.comercios_adicional_config
  WHERE LOWER(TRIM(comercio)) = LOWER(TRIM(v_comercio))
  LIMIT 1;

  IF FOUND THEN
    v_comercio := v_cfg.comercio;
  END IF;

  IF NOT FOUND OR NOT v_cfg.tracked THEN
    RETURN jsonb_build_object(
      'ok', true,
      'inventory_tracked', false,
      'comercio', v_comercio,
      'reason', 'Comercio sin seguimiento de inventario en WMS',
      'items', '{}'::jsonb
    );
  END IF;

  -- 3. Resolver bodega física objetivo (prioriza sucursal de Picker -> sucursal pedido -> ítem pedido -> default comercio)
  v_wh_id := COALESCE(
    public.resolve_warehouse_id_from_sucursal(p_sucursal),
    public.resolve_warehouse_id_from_sucursal(CASE WHEN v_order_found THEN v_order.sucursal_pickeo ELSE NULL END)
  );

  IF v_wh_id IS NULL AND v_order_found THEN
    SELECT oi.warehouse_id
    INTO v_wh_id
    FROM public.order_items oi
    WHERE oi.order_id = ANY(v_order_family_ids)
      AND oi.warehouse_id IS NOT NULL
      AND oi.warehouse_id <> v_central_wh
    LIMIT 1;
  END IF;

  IF v_wh_id IS NULL AND v_cfg.default_warehouse_id IS NOT NULL AND v_cfg.default_warehouse_id <> v_central_wh THEN
    v_wh_id := v_cfg.default_warehouse_id;
  END IF;

  IF v_wh_id IS NULL THEN
    v_wh_id := '973da888-8a63-4790-a08f-919e1af41a93'::uuid; -- Matriz Ñuñoa fallback
  END IF;

  SELECT COALESCE(name, 'Bodega') INTO v_wh_name FROM public.warehouses WHERE id = v_wh_id;
  v_wh_kw := public.resolve_warehouse_keyword(v_wh_name, p_sucursal);

  -- 4. Resolver lista de SKUs a consultar (o tomar todos los del pedido)
  IF p_skus IS NULL OR array_length(p_skus, 1) IS NULL THEN
    IF v_order_found THEN
      SELECT ARRAY(
        SELECT DISTINCT p.sku
        FROM public.order_items oi
        JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = ANY(v_order_family_ids)
          AND COALESCE(p.is_virtual, FALSE) = FALSE
          AND NULLIF(TRIM(COALESCE(p.sku, '')), '') IS NOT NULL
      ) INTO p_skus;
    END IF;
  END IF;

  IF p_skus IS NULL OR array_length(p_skus, 1) IS NULL THEN
    RETURN jsonb_build_object(
      'ok', true,
      'inventory_tracked', true,
      'comercio', v_comercio,
      'warehouse_id', v_wh_id,
      'warehouse_name', v_wh_name,
      'order_id', CASE WHEN v_order_found THEN v_order.id ELSE NULL END,
      'generated_at', NOW(),
      'items', '{}'::jsonb
    );
  END IF;

  -- 5. Iterar cada SKU solicitado (típico: 1 a 10 SKUs por pedido)
  FOREACH v_raw_sku IN ARRAY p_skus LOOP
    IF TRIM(COALESCE(v_raw_sku, '')) = '' THEN
      CONTINUE;
    END IF;

    -- Extraer tokens separados por "|" (ej. "COLTITABOR | 780123456")
    SELECT ARRAY(
      SELECT DISTINCT UPPER(TRIM(tok))
      FROM unnest(string_to_array(v_raw_sku, '|')) AS tok
      WHERE TRIM(COALESCE(tok, '')) <> ''
    ) INTO v_tokens;

    v_prod_found := FALSE;
    v_prod_id := NULL;
    v_prod_sku := NULL;
    v_prod_name := NULL;
    v_prod_is_virtual := FALSE;
    v_prod_stock_critico := 0;

    -- 5a. Priorizar match exacto dentro de los order_items del pedido actual
    IF v_order_found THEN
      SELECT p.id, p.sku, p.name, COALESCE(p.is_virtual, FALSE), COALESCE(p.stock_critico, 0)
      INTO v_prod_id, v_prod_sku, v_prod_name, v_prod_is_virtual, v_prod_stock_critico
      FROM public.order_items oi
      JOIN public.products p ON p.id = oi.product_id
      WHERE oi.order_id = ANY(v_order_family_ids)
        AND (
          UPPER(TRIM(COALESCE(p.sku, ''))) = ANY(v_tokens)
          OR UPPER(TRIM(COALESCE(p.barcode_wms, ''))) = ANY(v_tokens)
          OR UPPER(TRIM(COALESCE(p.barcode, ''))) = ANY(v_tokens)
        )
      ORDER BY
        CASE WHEN UPPER(TRIM(COALESCE(p.sku, ''))) = ANY(v_tokens) THEN 0 ELSE 1 END
      LIMIT 1;
      IF FOUND THEN
        v_prod_found := TRUE;
      END IF;
    END IF;

    -- 5b. Fallback: buscar en catálogo del comercio
    IF NOT v_prod_found THEN
      SELECT p.id, p.sku, p.name, COALESCE(p.is_virtual, FALSE), COALESCE(p.stock_critico, 0)
      INTO v_prod_id, v_prod_sku, v_prod_name, v_prod_is_virtual, v_prod_stock_critico
      FROM public.products p
      WHERE LOWER(TRIM(COALESCE(p.comercio, ''))) = LOWER(TRIM(v_comercio))
        AND COALESCE(p.status, 'active') <> 'archived'
        AND (
          UPPER(TRIM(COALESCE(p.sku, ''))) = ANY(v_tokens)
          OR UPPER(TRIM(COALESCE(p.barcode_wms, ''))) = ANY(v_tokens)
          OR UPPER(TRIM(COALESCE(p.barcode, ''))) = ANY(v_tokens)
        )
      ORDER BY
        CASE
          WHEN UPPER(TRIM(COALESCE(p.sku, ''))) = ANY(v_tokens) THEN 0
          WHEN UPPER(TRIM(COALESCE(p.barcode_wms, ''))) = ANY(v_tokens) THEN 1
          ELSE 2
        END
      LIMIT 1;
      IF FOUND THEN
        v_prod_found := TRUE;
      END IF;
    END IF;

    IF NOT v_prod_found OR v_prod_id IS NULL THEN
      v_items_map := v_items_map || jsonb_build_object(
        v_raw_sku,
        jsonb_build_object('found', false, 'raw_sku', v_raw_sku)
      );
      CONTINUE;
    END IF;

    IF v_prod_is_virtual THEN
      v_items_map := v_items_map || jsonb_build_object(
        v_raw_sku,
        jsonb_build_object(
          'found', true,
          'is_virtual', true,
          'product_id', v_prod_id,
          'sku', v_prod_sku,
          'name', v_prod_name
        )
      );
      CONTINUE;
    END IF;

    -- 5c. Leer fila de inventario en la bodega activa
    v_phys := 0;
    v_deficit := 0;
    v_inv_reserved := 0;
    v_inv_committed := 0;
    v_trf_res := 0;
    v_in_transit := 0;

    SELECT
      COALESCE(i.quantity, 0),
      COALESCE(i.deficit_quantity, 0),
      COALESCE(i.reserved_quantity, 0),
      COALESCE(i.committed_quantity, 0),
      COALESCE(i.transfer_reserved_quantity, 0),
      COALESCE(i.in_transit_quantity, 0)
    INTO v_phys, v_deficit, v_inv_reserved, v_inv_committed, v_trf_res, v_in_transit
    FROM public.inventory i
    WHERE i.product_id = v_prod_id
      AND i.warehouse_id = v_wh_id
    LIMIT 1;

    v_phys := COALESCE(v_phys, 0);
    v_deficit := COALESCE(v_deficit, 0);
    v_inv_reserved := COALESCE(v_inv_reserved, 0);
    v_inv_committed := COALESCE(v_inv_committed, 0);
    v_trf_res := COALESCE(v_trf_res, 0);
    v_in_transit := COALESCE(v_in_transit, 0);
    v_net_phys := v_phys - v_deficit;

    -- 5d. Desglose vivo exacto desde order_items + orders activos en esa bodega
    SELECT
      COALESCE(SUM(CASE
        WHEN o.estado_wms = 'Pickeado' AND public.should_process_order_stock(o.id)
        THEN oi.quantity ELSE 0 END), 0)::INTEGER,
      COALESCE(SUM(CASE
        WHEN o.estado_wms = 'En preparación' AND v_order_found AND o.id = ANY(v_order_family_ids) AND public.should_process_order_stock(o.id)
        THEN oi.quantity ELSE 0 END), 0)::INTEGER,
      COALESCE(SUM(CASE
        WHEN o.estado_wms = 'En preparación' AND (NOT v_order_found OR NOT (o.id = ANY(v_order_family_ids))) AND public.should_process_order_stock(o.id)
        THEN oi.quantity ELSE 0 END), 0)::INTEGER,
      COALESCE(SUM(CASE
        WHEN COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
          AND public.should_process_order_stock(o.id)
          AND public.is_order_stock_eligible(o)
        THEN oi.quantity ELSE 0 END), 0)::INTEGER
    INTO v_picked_qty, v_in_prep_this, v_in_prep_other, v_committed_live
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    WHERE oi.product_id = v_prod_id
      AND oi.warehouse_id = v_wh_id
      AND COALESCE(o.stock_descontado, FALSE) = FALSE
      AND COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado');

    v_in_prep_total := v_in_prep_this + v_in_prep_other;
    v_en_mesa_total := v_picked_qty + v_in_prep_total;
    v_available := v_net_phys - v_en_mesa_total - v_committed_live - v_trf_res;

    -- En estante esperado:
    --   min = si todas las unidades 'En preparación' ya fueron retiradas del estante hacia mesa
    --   max = si las unidades 'En preparación' (incluyendo este pedido) aún están en el estante
    v_shelf_min := GREATEST(0, v_phys - v_en_mesa_total - v_trf_res);
    v_shelf_max := GREATEST(0, v_phys - v_picked_qty - v_trf_res);

    -- 5e. Stock en otras bodegas físicas (útil cuando el estante está bajo o vacío)
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object(
        'warehouse_id', w.id,
        'warehouse_name', w.name,
        'physical', COALESCE(i.quantity, 0),
        'deficit', COALESCE(i.deficit_quantity, 0),
        'available', (COALESCE(i.quantity, 0) - COALESCE(i.deficit_quantity, 0))
                     - COALESCE(i.reserved_quantity, 0)
                     - COALESCE(i.committed_quantity, 0)
                     - COALESCE(i.transfer_reserved_quantity, 0)
      )
      ORDER BY COALESCE(i.quantity, 0) DESC, w.name
    ), '[]'::jsonb)
    INTO v_other_wh
    FROM public.inventory i
    JOIN public.warehouses w ON w.id = i.warehouse_id
    WHERE i.product_id = v_prod_id
      AND i.warehouse_id <> v_wh_id
      AND i.warehouse_id <> v_central_wh
      AND (COALESCE(i.quantity, 0) > 0 OR COALESCE(i.deficit_quantity, 0) > 0);

    -- 5f. Ubicaciones físicas registradas en esta bodega (detectar multi-ubicación)
    SELECT COALESCE(jsonb_agg(
      jsonb_build_object(
        'id', pl.id,
        'zona', pl.zona,
        'espacio', pl.espacio,
        'posicion', COALESCE(pl.posicion, ''),
        'label', CONCAT_WS(' > ', NULLIF(TRIM(pl.zona), ''), NULLIF(TRIM(pl.espacio), ''), NULLIF(TRIM(COALESCE(pl.posicion, '')), '')),
        'is_zero_stock', COALESCE(pl.is_zero_stock, FALSE)
      )
      ORDER BY COALESCE(pl.is_zero_stock, FALSE) ASC, pl.updated_at DESC
    ), '[]'::jsonb)
    INTO v_locs
    FROM public.product_locations pl
    WHERE (
      pl.product_id = v_prod_id
      OR (
        UPPER(TRIM(COALESCE(pl.sku, ''))) = UPPER(TRIM(v_prod_sku))
        AND LOWER(TRIM(COALESCE(pl.comercio, ''))) = LOWER(TRIM(v_comercio))
      )
    )
      AND (
        pl.warehouse_id = v_wh_id
        OR (v_wh_kw IS NOT NULL AND LOWER(COALESCE(pl.bodega_nombre, '')) LIKE '%' || v_wh_kw || '%')
      );

    -- 5g. Verificar si ya existe un reporte de descuadre abierto para este SKU en esta bodega
    SELECT jsonb_build_object(
      'id', r.id,
      'status', r.status,
      'severity', r.severity,
      'discrepancy_type', r.discrepancy_type,
      'observed_mode', r.observed_mode,
      'observed_qty', r.observed_qty,
      'observed_estimate', r.observed_estimate,
      'reported_by', r.reported_by,
      'report_count', r.report_count,
      'last_reported_at', r.last_reported_at,
      'picker_notes', r.picker_notes
    )
    INTO v_open_rep
    FROM public.inventory_discrepancy_reports r
    WHERE r.product_id = v_prod_id
      AND r.warehouse_id = v_wh_id
      AND r.status IN ('abierta', 'en_revision', 'en_conteo')
    ORDER BY r.last_reported_at DESC
    LIMIT 1;

    v_items_map := v_items_map || jsonb_build_object(
      v_raw_sku,
      jsonb_build_object(
        'found', true,
        'is_virtual', false,
        'product_id', v_prod_id,
        'sku', v_prod_sku,
        'name', v_prod_name,
        'stock_critico', v_prod_stock_critico,
        'warehouse_id', v_wh_id,
        'warehouse_name', v_wh_name,
        'physical', v_phys,
        'deficit', v_deficit,
        'net_physical', v_net_phys,
        'available', v_available,
        'shelf_expected_min', v_shelf_min,
        'shelf_expected_max', v_shelf_max,
        'en_mesa_total', v_en_mesa_total,
        'picked_qty', v_picked_qty,
        'in_prep_total', v_in_prep_total,
        'in_prep_this_order', v_in_prep_this,
        'in_prep_other_orders', v_in_prep_other,
        'committed_qty', v_committed_live,
        'transfer_reserved_qty', v_trf_res,
        'in_transit_qty', v_in_transit,
        'inv_reserved_counter', v_inv_reserved,
        'inv_committed_counter', v_inv_committed,
        'other_warehouses', COALESCE(v_other_wh, '[]'::jsonb),
        'locations', COALESCE(v_locs, '[]'::jsonb),
        'open_report', v_open_rep
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'inventory_tracked', true,
    'comercio', v_comercio,
    'warehouse_id', v_wh_id,
    'warehouse_name', v_wh_name,
    'order_id', CASE WHEN v_order_found THEN v_order.id ELSE NULL END,
    'generated_at', NOW(),
    'items', v_items_map
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_picker_live_stock_breakdown(TEXT[], TEXT, TEXT, TEXT[])
  TO anon, authenticated, service_role;


-- =========================================================================================
-- 5. RPC 2: report_picker_stock_discrepancy (Reporte interno a Centro de Salud Admin)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.report_picker_stock_discrepancy(
  p_external_order_numbers TEXT[] DEFAULT NULL,
  p_comercio TEXT DEFAULT NULL,
  p_sucursal TEXT DEFAULT NULL,
  p_sku TEXT DEFAULT NULL,
  p_discrepancy_type TEXT DEFAULT 'menor_al_sistema',
  p_observed_mode TEXT DEFAULT 'exact',
  p_observed_qty INTEGER DEFAULT NULL,
  p_observed_estimate TEXT DEFAULT NULL,
  p_picker_operator TEXT DEFAULT NULL,
  p_picker_notes TEXT DEFAULT NULL,
  p_location_label TEXT DEFAULT NULL,
  p_source_field_alert_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_breakdown JSONB;
  v_item JSONB;
  v_prod_id UUID;
  v_wh_id UUID;
  v_wh_name TEXT;
  v_comercio TEXT;
  v_sku_clean TEXT;
  v_prod_name TEXT;
  v_order_id UUID;
  v_order_num TEXT;
  v_eff_type TEXT;
  v_eff_mode TEXT;
  v_eff_obs_qty INTEGER;
  v_eff_est TEXT;
  v_eff_operator TEXT;
  v_eff_notes TEXT;
  v_eff_loc TEXT;

  v_snap_phys INTEGER;
  v_snap_def INTEGER;
  v_snap_avail INTEGER;
  v_snap_shelf_min INTEGER;
  v_snap_shelf_max INTEGER;
  v_snap_res INTEGER;
  v_snap_in_prep INTEGER;
  v_snap_picked INTEGER;
  v_snap_comm INTEGER;
  v_snap_trf INTEGER;
  v_snap_other_wh JSONB;
  v_snap_locs JSONB;

  v_est_delta INTEGER := NULL;
  v_severity TEXT := 'medio';
  v_sev_rank INTEGER := 2;
  v_prev_sev_rank INTEGER := 0;
  v_existing public.inventory_discrepancy_reports%ROWTYPE;
  v_report_id UUID;
  v_confirm_entry JSONB;
  v_dedup BOOLEAN := FALSE;
  v_should_push BOOLEAN := FALSE;
  v_final_count INTEGER := 1;
  v_final_sev TEXT;
  v_push_body TEXT;
BEGIN
  IF NULLIF(TRIM(COALESCE(p_sku, '')), '') IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SKU requerido');
  END IF;

  -- Obtener snapshot autoritativo en vivo al instante del reporte
  v_breakdown := public.get_picker_live_stock_breakdown(
    p_external_order_numbers,
    p_comercio,
    p_sucursal,
    ARRAY[p_sku]
  );

  IF COALESCE((v_breakdown->>'inventory_tracked')::boolean, FALSE) = FALSE THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', COALESCE(v_breakdown->>'reason', 'Comercio sin control de inventario WMS')
    );
  END IF;

  v_item := (v_breakdown->'items')->p_sku;
  IF v_item IS NULL OR COALESCE((v_item->>'found')::boolean, FALSE) = FALSE THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SKU no encontrado en el catálogo WMS del comercio');
  END IF;
  IF COALESCE((v_item->>'is_virtual')::boolean, FALSE) = TRUE THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Producto virtual/online sin stock físico');
  END IF;

  v_prod_id := (v_item->>'product_id')::UUID;
  v_wh_id := (v_item->>'warehouse_id')::UUID;
  v_wh_name := COALESCE(v_item->>'warehouse_name', v_breakdown->>'warehouse_name', 'Bodega');
  v_comercio := COALESCE(v_breakdown->>'comercio', p_comercio, 'Comercio');
  v_sku_clean := COALESCE(v_item->>'sku', SPLIT_PART(p_sku, '|', 1));
  v_prod_name := COALESCE(v_item->>'name', 'Producto');
  v_order_id := NULLIF(COALESCE(v_breakdown->>'order_id', ''), '')::UUID;

  IF p_external_order_numbers IS NOT NULL AND array_length(p_external_order_numbers, 1) > 0 THEN
    v_order_num := TRIM(p_external_order_numbers[1]);
  END IF;

  -- Normalizar inputs
  v_eff_type := LOWER(TRIM(COALESCE(p_discrepancy_type, 'menor_al_sistema')));
  IF v_eff_type NOT IN ('vacio_cero', 'menor_al_sistema', 'mayor_al_sistema', 'ubicacion_mezclada', 'danado_merma', 'otro') THEN
    v_eff_type := 'menor_al_sistema';
  END IF;

  v_eff_mode := LOWER(TRIM(COALESCE(p_observed_mode, 'exact')));
  IF v_eff_mode NOT IN ('exact', 'estimate') THEN
    v_eff_mode := 'exact';
  END IF;

  IF v_eff_type = 'vacio_cero' THEN
    v_eff_mode := 'exact';
    v_eff_obs_qty := 0;
  ELSIF v_eff_mode = 'exact' AND p_observed_qty IS NOT NULL THEN
    v_eff_obs_qty := GREATEST(0, p_observed_qty);
  ELSE
    v_eff_obs_qty := NULL;
    v_eff_mode := 'estimate';
  END IF;

  v_eff_est := NULLIF(TRIM(COALESCE(p_observed_estimate, '')), '');
  v_eff_operator := COALESCE(NULLIF(TRIM(COALESCE(p_picker_operator, '')), ''), 'Operario Picker');
  v_eff_notes := NULLIF(TRIM(COALESCE(p_picker_notes, '')), '');
  v_eff_loc := NULLIF(TRIM(COALESCE(p_location_label, '')), '');

  v_snap_phys := COALESCE((v_item->>'physical')::INTEGER, 0);
  v_snap_def := COALESCE((v_item->>'deficit')::INTEGER, 0);
  v_snap_avail := COALESCE((v_item->>'available')::INTEGER, 0);
  v_snap_shelf_min := COALESCE((v_item->>'shelf_expected_min')::INTEGER, 0);
  v_snap_shelf_max := COALESCE((v_item->>'shelf_expected_max')::INTEGER, 0);
  v_snap_res := COALESCE((v_item->>'en_mesa_total')::INTEGER, 0);
  v_snap_in_prep := COALESCE((v_item->>'in_prep_total')::INTEGER, 0);
  v_snap_picked := COALESCE((v_item->>'picked_qty')::INTEGER, 0);
  v_snap_comm := COALESCE((v_item->>'committed_qty')::INTEGER, 0);
  v_snap_trf := COALESCE((v_item->>'transfer_reserved_qty')::INTEGER, 0);
  v_snap_other_wh := COALESCE(v_item->'other_warehouses', '[]'::jsonb);
  v_snap_locs := COALESCE(v_item->'locations', '[]'::jsonb);

  IF v_eff_obs_qty IS NOT NULL THEN
    v_est_delta := v_eff_obs_qty - v_snap_shelf_min;
  END IF;

  -- Cálculo automático de severidad (priorizando riesgo real de quiebre en pedidos vivos)
  IF (v_eff_type = 'vacio_cero' AND (v_snap_avail > 0 OR (v_snap_comm + v_snap_in_prep) > 0))
     OR (v_eff_obs_qty IS NOT NULL AND v_eff_obs_qty < (v_snap_comm + v_snap_in_prep) AND (v_snap_comm + v_snap_in_prep) > 0)
     OR (v_eff_obs_qty IS NOT NULL AND (v_snap_shelf_min - v_eff_obs_qty) >= 10)
  THEN
    v_severity := 'critico';
    v_sev_rank := 4;
  ELSIF (v_eff_obs_qty IS NOT NULL AND ABS(v_eff_obs_qty - v_snap_shelf_min) >= 5)
     OR (v_eff_type IN ('menor_al_sistema', 'danado_merma', 'vacio_cero') AND COALESCE(v_eff_est, '') IN ('menos_de_5', 'mucho_menos'))
  THEN
    v_severity := 'alto';
    v_sev_rank := 3;
  ELSIF v_eff_obs_qty IS NOT NULL AND ABS(v_eff_obs_qty - v_snap_shelf_min) <= 2 AND v_eff_obs_qty >= (v_snap_comm + v_snap_in_prep + 5) THEN
    v_severity := 'bajo';
    v_sev_rank := 1;
  ELSE
    v_severity := 'medio';
    v_sev_rank := 2;
  END IF;

  v_confirm_entry := jsonb_build_object(
    'id', gen_random_uuid()::text,
    'operator', v_eff_operator,
    'order_number', v_order_num,
    'discrepancy_type', v_eff_type,
    'observed_mode', v_eff_mode,
    'observed_qty', v_eff_obs_qty,
    'observed_estimate', v_eff_est,
    'note', v_eff_notes,
    'location_label', v_eff_loc,
    'reported_at', v_now,
    'snap_physical', v_snap_phys,
    'snap_available', v_snap_avail,
    'snap_shelf_expected_min', v_snap_shelf_min
  );

  -- Deduplicar contra reporte abierto existente para el mismo (product_id, warehouse_id)
  SELECT *
  INTO v_existing
  FROM public.inventory_discrepancy_reports
  WHERE product_id = v_prod_id
    AND warehouse_id = v_wh_id
    AND status IN ('abierta', 'en_revision', 'en_conteo')
  FOR UPDATE
  LIMIT 1;

  IF FOUND THEN
    v_dedup := TRUE;
    v_report_id := v_existing.id;
    v_prev_sev_rank := CASE v_existing.severity
      WHEN 'critico' THEN 4 WHEN 'alto' THEN 3 WHEN 'medio' THEN 2 ELSE 1 END;
    v_final_sev := CASE WHEN v_sev_rank > v_prev_sev_rank THEN v_severity ELSE v_existing.severity END;
    v_final_count := COALESCE(v_existing.report_count, 1) + 1;

    -- Escalar Web Push solo si acaba de subir a crítico desde un nivel menor
    IF v_final_sev = 'critico' AND v_prev_sev_rank < 4 THEN
      v_should_push := TRUE;
    END IF;

    UPDATE public.inventory_discrepancy_reports
    SET
      severity = v_final_sev,
      discrepancy_type = CASE WHEN v_sev_rank >= v_prev_sev_rank THEN v_eff_type ELSE discrepancy_type END,
      observed_mode = CASE WHEN v_eff_obs_qty IS NOT NULL THEN 'exact' ELSE observed_mode END,
      observed_qty = COALESCE(v_eff_obs_qty, observed_qty),
      observed_estimate = COALESCE(v_eff_est, observed_estimate),
      estimated_delta = COALESCE(v_est_delta, estimated_delta),
      picker_notes = COALESCE(v_eff_notes, picker_notes),
      location_label = COALESCE(v_eff_loc, location_label),
      source_field_alert_id = COALESCE(source_field_alert_id, p_source_field_alert_id),
      report_count = v_final_count,
      confirmations = COALESCE(confirmations, '[]'::jsonb) || jsonb_build_array(v_confirm_entry),
      last_reported_at = v_now
    WHERE id = v_report_id;
  ELSE
    v_final_sev := v_severity;
    v_final_count := 1;
    v_should_push := (v_final_sev = 'critico');

    INSERT INTO public.inventory_discrepancy_reports (
      product_id, warehouse_id, warehouse_name, comercio, sku, product_name, location_label,
      source_order_id, source_order_number, source_field_alert_id,
      status, severity, discrepancy_type,
      observed_mode, observed_qty, observed_estimate, estimated_delta,
      snap_physical, snap_deficit, snap_available, snap_shelf_expected_min, snap_shelf_expected_max,
      snap_reserved_total, snap_in_prep_qty, snap_picked_qty, snap_committed_qty, snap_transfer_reserved_qty,
      snap_other_warehouses, snap_extra_locations,
      reported_by, picker_notes, report_count, confirmations, last_reported_at, created_at, updated_at
    ) VALUES (
      v_prod_id, v_wh_id, v_wh_name, v_comercio, v_sku_clean, v_prod_name, v_eff_loc,
      v_order_id, v_order_num, p_source_field_alert_id,
      'abierta', v_severity, v_eff_type,
      v_eff_mode, v_eff_obs_qty, v_eff_est, v_est_delta,
      v_snap_phys, v_snap_def, v_snap_avail, v_snap_shelf_min, v_snap_shelf_max,
      v_snap_res, v_snap_in_prep, v_snap_picked, v_snap_comm, v_snap_trf,
      v_snap_other_wh, v_snap_locs,
      v_eff_operator, v_eff_notes, 1, jsonb_build_array(v_confirm_entry), v_now, v_now, v_now
    )
    RETURNING id INTO v_report_id;
  END IF;

  -- Web Push SOLO a Admins cuando existe riesgo crítico de quiebre (NUNCA a Sellers)
  IF v_should_push THEN
    v_push_body := LEFT(
      v_comercio || ' · ' || v_wh_name || ' · SKU ' || v_sku_clean ||
      ' — WMS esperaba ' || v_snap_shelf_min || ' en estante (' || v_snap_avail || ' disp.), ' ||
      v_eff_operator || ' reporta ' ||
      CASE
        WHEN v_eff_obs_qty IS NOT NULL THEN v_eff_obs_qty::text || ' u.'
        ELSE COALESCE(v_eff_est, v_eff_type)
      END,
      240
    );

    BEGIN
      PERFORM public.dispatch_web_push_async(jsonb_build_object(
        'role', 'admin',
        'category', 'stock',
        'title', '🩺 Descuadre Crítico en Bodega · ' || v_sku_clean,
        'body', v_push_body,
        'url', '/admin/salud-inventario',
        'tag', 'inv-discrepancy-' || v_report_id::text,
        'requireInteraction', true,
        'renotify', true
      ));
    EXCEPTION WHEN OTHERS THEN
      -- Nunca bloquear el reporte por un fallo de notificación push
      NULL;
    END;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'report_id', v_report_id,
    'deduplicated', v_dedup,
    'report_count', v_final_count,
    'severity', v_final_sev,
    'sku', v_sku_clean,
    'warehouse_name', v_wh_name,
    'snap_available', v_snap_avail,
    'snap_shelf_expected_min', v_snap_shelf_min,
    'snap_physical', v_snap_phys
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.report_picker_stock_discrepancy(
  TEXT[], TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, TEXT, TEXT, UUID
) TO anon, authenticated, service_role;


-- =========================================================================================
-- 6. RPC 3: get_inventory_discrepancy_reports (Centro de Salud Admin + Auto-Diagnóstico)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.get_inventory_discrepancy_reports(
  p_comercio TEXT DEFAULT NULL,
  p_status_scope TEXT DEFAULT 'open', -- 'open' | 'resolved' | 'all'
  p_warehouse_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_central_wh UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
  v_clean_comercio TEXT := NULLIF(TRIM(COALESCE(p_comercio, '')), '');
  v_scope TEXT := LOWER(TRIM(COALESCE(p_status_scope, 'open')));
  v_rows JSONB := '[]'::jsonb;
  v_counts JSONB := '{}'::jsonb;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Se requieren privilegios de administrador.';
  END IF;

  -- Contadores globales del filtro de comercio/bodega
  SELECT jsonb_build_object(
    'open_total', COUNT(*) FILTER (WHERE status IN ('abierta', 'en_revision', 'en_conteo')),
    'abierta', COUNT(*) FILTER (WHERE status = 'abierta'),
    'en_revision', COUNT(*) FILTER (WHERE status = 'en_revision'),
    'en_conteo', COUNT(*) FILTER (WHERE status = 'en_conteo'),
    'critico_open', COUNT(*) FILTER (WHERE status IN ('abierta', 'en_revision', 'en_conteo') AND severity = 'critico'),
    'alto_open', COUNT(*) FILTER (WHERE status IN ('abierta', 'en_revision', 'en_conteo') AND severity = 'alto'),
    'resuelta_30d', COUNT(*) FILTER (WHERE status = 'resuelta' AND resolved_at >= NOW() - INTERVAL '30 days'),
    'descartada_30d', COUNT(*) FILTER (WHERE status = 'descartada' AND resolved_at >= NOW() - INTERVAL '30 days')
  )
  INTO v_counts
  FROM public.inventory_discrepancy_reports r
  WHERE (v_clean_comercio IS NULL OR LOWER(TRIM(r.comercio)) = LOWER(TRIM(v_clean_comercio)))
    AND (p_warehouse_id IS NULL OR r.warehouse_id = p_warehouse_id);

  WITH scoped AS (
    SELECT r.*
    FROM public.inventory_discrepancy_reports r
    WHERE (v_clean_comercio IS NULL OR LOWER(TRIM(r.comercio)) = LOWER(TRIM(v_clean_comercio)))
      AND (p_warehouse_id IS NULL OR r.warehouse_id = p_warehouse_id)
      AND (
        (v_scope = 'open' AND r.status IN ('abierta', 'en_revision', 'en_conteo'))
        OR (v_scope = 'resolved' AND r.status IN ('resuelta', 'descartada'))
        OR (v_scope = 'all')
      )
    ORDER BY
      CASE r.status WHEN 'abierta' THEN 0 WHEN 'en_revision' THEN 1 WHEN 'en_conteo' THEN 2 ELSE 3 END,
      CASE r.severity WHEN 'critico' THEN 0 WHEN 'alto' THEN 1 WHEN 'medio' THEN 2 ELSE 3 END,
      r.last_reported_at DESC
    LIMIT 250
  ),
  scoped_pairs AS (
    SELECT DISTINCT product_id, warehouse_id FROM scoped
  ),
  scoped_prods AS (
    SELECT DISTINCT product_id, sku, comercio FROM scoped
  ),
  live_inv AS (
    SELECT
      i.product_id,
      i.warehouse_id,
      COALESCE(i.quantity, 0) AS cur_physical,
      COALESCE(i.deficit_quantity, 0) AS cur_deficit,
      COALESCE(i.quantity, 0) - COALESCE(i.deficit_quantity, 0) AS cur_net,
      COALESCE(i.reserved_quantity, 0) AS cur_reserved,
      COALESCE(i.committed_quantity, 0) AS cur_committed,
      COALESCE(i.transfer_reserved_quantity, 0) AS cur_transfer_reserved,
      (COALESCE(i.quantity, 0) - COALESCE(i.deficit_quantity, 0))
        - COALESCE(i.reserved_quantity, 0)
        - COALESCE(i.committed_quantity, 0)
        - COALESCE(i.transfer_reserved_quantity, 0) AS cur_available
    FROM public.inventory i
    JOIN scoped_pairs sp ON sp.product_id = i.product_id AND sp.warehouse_id = i.warehouse_id
  ),
  kardex_wh AS (
    SELECT
      m.product_id,
      m.warehouse_id,
      SUM(CASE WHEN m.type = 'in' THEN m.quantity ELSE -m.quantity END)::INTEGER AS kardex_net,
      MAX(m.date) AS last_mov_date,
      (ARRAY_AGG(m.reference_doc ORDER BY m.date DESC))[1] AS last_mov_ref
    FROM public.movements m
    JOIN scoped_pairs sp ON sp.product_id = m.product_id AND sp.warehouse_id = m.warehouse_id
    GROUP BY m.product_id, m.warehouse_id
  ),
  moves_since AS (
    SELECT
      s.id AS report_id,
      COUNT(m.id)::INTEGER AS moves_since_count,
      COALESCE(SUM(CASE WHEN m.type = 'in' THEN m.quantity ELSE -m.quantity END), 0)::INTEGER AS moves_since_net
    FROM scoped s
    LEFT JOIN public.movements m
      ON m.product_id = s.product_id
     AND m.warehouse_id = s.warehouse_id
     AND m.date >= s.created_at
    GROUP BY s.id
  ),
  other_wh AS (
    SELECT
      s.id AS report_id,
      COALESCE(jsonb_agg(
        jsonb_build_object(
          'warehouse_id', w.id,
          'warehouse_name', w.name,
          'physical', COALESCE(i.quantity, 0),
          'deficit', COALESCE(i.deficit_quantity, 0),
          'available', (COALESCE(i.quantity, 0) - COALESCE(i.deficit_quantity, 0))
                       - COALESCE(i.reserved_quantity, 0)
                       - COALESCE(i.committed_quantity, 0)
                       - COALESCE(i.transfer_reserved_quantity, 0)
        )
        ORDER BY COALESCE(i.quantity, 0) DESC, w.name
      ) FILTER (WHERE w.id IS NOT NULL), '[]'::jsonb) AS other_warehouses_live,
      COALESCE(BOOL_OR(COALESCE(i.deficit_quantity, 0) > 0), FALSE) AS has_other_wh_deficit,
      COALESCE(SUM(COALESCE(i.quantity, 0)), 0)::INTEGER AS other_wh_total_physical
    FROM scoped s
    LEFT JOIN public.inventory i
      ON i.product_id = s.product_id
     AND i.warehouse_id <> s.warehouse_id
     AND i.warehouse_id <> v_central_wh
     AND (COALESCE(i.quantity, 0) > 0 OR COALESCE(i.deficit_quantity, 0) > 0)
    LEFT JOIN public.warehouses w ON w.id = i.warehouse_id
    GROUP BY s.id
  ),
  pending_trf AS (
    SELECT
      s.id AS report_id,
      COALESCE(jsonb_agg(
        jsonb_build_object(
          'folio', st.folio,
          'status', st.status,
          'direction', CASE WHEN st.source_warehouse_id = s.warehouse_id THEN 'salida' ELSE 'entrada' END,
          'other_wh', CASE WHEN st.source_warehouse_id = s.warehouse_id THEN st.dest_warehouse_name ELSE st.source_warehouse_name END,
          'qty', GREATEST(sti.quantity_requested, sti.quantity_sent)
        )
      ) FILTER (WHERE st.id IS NOT NULL), '[]'::jsonb) AS pending_transfers
    FROM scoped s
    LEFT JOIN public.stock_transfer_items sti ON sti.product_id = s.product_id
    LEFT JOIN public.stock_transfers st
      ON st.id = sti.transfer_id
     AND st.status IN ('Solicitada', 'En Tránsito')
     AND (st.source_warehouse_id = s.warehouse_id OR st.dest_warehouse_id = s.warehouse_id)
    GROUP BY s.id
  ),
  wh_mismatches AS (
    SELECT
      s.id AS report_id,
      COUNT(DISTINCT o.id)::INTEGER AS open_wh_mismatch_count
    FROM scoped s
    LEFT JOIN public.order_items oi
      ON oi.product_id = s.product_id
     AND COALESCE(oi.warehouse_override, FALSE) = FALSE
    LEFT JOIN public.orders o
      ON o.id = oi.order_id
     AND o.estado_wms IN ('En procesamiento', 'En preparación', 'Pickeado')
     AND COALESCE(o.stock_descontado, FALSE) = FALSE
     AND public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo) IS NOT NULL
     AND oi.warehouse_id IS DISTINCT FROM public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo)
     AND (oi.warehouse_id = s.warehouse_id OR public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo) = s.warehouse_id)
    GROUP BY s.id
  ),
  pending_inbounds AS (
    SELECT
      sp.product_id,
      COALESCE(SUM(
        CASE
          WHEN NULLIF(TRIM(COALESCE(elem->>'qty', elem->>'quantity', '')), '') ~ '^\d+$'
          THEN NULLIF(TRIM(COALESCE(elem->>'qty', elem->>'quantity', '')), '')::INTEGER
          ELSE 0
        END
      ), 0)::INTEGER AS pending_inbound_qty
    FROM scoped_prods sp
    LEFT JOIN public.stock_declarations sd
      ON LOWER(TRIM(COALESCE(sd.comercio, ''))) = LOWER(TRIM(sp.comercio))
     AND sd.status IN ('Creada', 'Bodega Asignada', 'En Recepción - Pendiente Conteo', 'En proceso de conteo/clasificación')
     AND sd.products_list IS NOT NULL
     AND jsonb_typeof(to_jsonb(sd.products_list)) = 'array'
    LEFT JOIN LATERAL jsonb_array_elements(to_jsonb(sd.products_list)) AS elem
      ON UPPER(TRIM(COALESCE(elem->>'sku', ''))) = UPPER(TRIM(sp.sku))
    GROUP BY sp.product_id
  ),
  enriched AS (
    SELECT
      s.*,
      COALESCE(w.name, s.warehouse_name, 'Bodega') AS eff_warehouse_name,
      COALESCE(li.cur_physical, 0) AS cur_physical,
      COALESCE(li.cur_deficit, 0) AS cur_deficit,
      COALESCE(li.cur_net, 0) AS cur_net,
      COALESCE(li.cur_reserved, 0) AS cur_reserved,
      COALESCE(li.cur_committed, 0) AS cur_committed,
      COALESCE(li.cur_transfer_reserved, 0) AS cur_transfer_reserved,
      COALESCE(li.cur_available, 0) AS cur_available,
      COALESCE(kx.kardex_net, 0) AS kardex_net,
      COALESCE(li.cur_net, 0) - COALESCE(kx.kardex_net, 0) AS kardex_diff,
      kx.last_mov_date,
      kx.last_mov_ref,
      COALESCE(ms.moves_since_count, 0) AS moves_since_count,
      COALESCE(ms.moves_since_net, 0) AS moves_since_net,
      COALESCE(ow.other_warehouses_live, '[]'::jsonb) AS other_warehouses_live,
      COALESCE(ow.has_other_wh_deficit, FALSE) AS has_other_wh_deficit,
      COALESCE(ow.other_wh_total_physical, 0) AS other_wh_total_physical,
      COALESCE(pt.pending_transfers, '[]'::jsonb) AS pending_transfers,
      COALESCE(wm.open_wh_mismatch_count, 0) AS open_wh_mismatch_count,
      COALESCE(pi.pending_inbound_qty, 0) AS pending_inbound_qty
    FROM scoped s
    LEFT JOIN public.warehouses w ON w.id = s.warehouse_id
    LEFT JOIN live_inv li ON li.product_id = s.product_id AND li.warehouse_id = s.warehouse_id
    LEFT JOIN kardex_wh kx ON kx.product_id = s.product_id AND kx.warehouse_id = s.warehouse_id
    LEFT JOIN moves_since ms ON ms.report_id = s.id
    LEFT JOIN other_wh ow ON ow.report_id = s.id
    LEFT JOIN pending_trf pt ON pt.report_id = s.id
    LEFT JOIN wh_mismatches wm ON wm.report_id = s.id
    LEFT JOIN pending_inbounds pi ON pi.product_id = s.product_id
  )
  SELECT COALESCE(jsonb_agg(
    to_jsonb(e) || jsonb_build_object(
      'diagnosis_hints',
      (
        SELECT COALESCE(jsonb_agg(hint), '[]'::jsonb)
        FROM (
          SELECT jsonb_build_object(
            'code', 'kardex_desync',
            'tone', 'danger',
            'label', 'Desacople Kardex: Kardex=' || e.kardex_net || ' vs Inv=' || e.cur_net
          ) AS hint
          WHERE e.kardex_diff <> 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'warehouse_deficit',
            'tone', 'danger',
            'label', 'Déficit 0 (-' || e.cur_deficit || ') activo en esta bodega'
          )
          WHERE e.cur_deficit > 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'other_wh_stock',
            'tone', 'info',
            'label', 'Stock en otras bodegas (' || e.other_wh_total_physical || ' u.) — revisar traslado'
          )
          WHERE e.other_wh_total_physical > 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'other_wh_deficit',
            'tone', 'warning',
            'label', 'Déficit en otra bodega (posible descuento/traslado cruzado)'
          )
          WHERE e.has_other_wh_deficit

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'pending_transfers',
            'tone', 'info',
            'label', jsonb_array_length(e.pending_transfers)::text || ' traslado(s) en curso'
          )
          WHERE jsonb_array_length(e.pending_transfers) > 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'open_wh_mismatch',
            'tone', 'warning',
            'label', e.open_wh_mismatch_count::text || ' pedido(s) Sucursal ≠ Bodega'
          )
          WHERE e.open_wh_mismatch_count > 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'pending_inbound',
            'tone', 'info',
            'label', 'Ingreso pendiente por recepcionar (' || e.pending_inbound_qty || ' u.)'
          )
          WHERE e.pending_inbound_qty > 0

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'multi_location',
            'tone', 'neutral',
            'label', jsonb_array_length(e.snap_extra_locations)::text || ' ubicaciones registradas en bodega'
          )
          WHERE jsonb_typeof(e.snap_extra_locations) = 'array' AND jsonb_array_length(e.snap_extra_locations) > 1

          UNION ALL
          SELECT jsonb_build_object(
            'code', 'linked_field_alert',
            'tone', 'danger',
            'label', 'Vinculado a Alerta Agotado en pedido'
          )
          WHERE e.source_field_alert_id IS NOT NULL
        ) hints
      )
    )
    ORDER BY
      CASE e.status WHEN 'abierta' THEN 0 WHEN 'en_revision' THEN 1 WHEN 'en_conteo' THEN 2 ELSE 3 END,
      CASE e.severity WHEN 'critico' THEN 0 WHEN 'alto' THEN 1 WHEN 'medio' THEN 2 ELSE 3 END,
      e.last_reported_at DESC
  ), '[]'::jsonb)
  INTO v_rows
  FROM enriched e;

  RETURN jsonb_build_object(
    'ok', true,
    'generated_at', NOW(),
    'counts', v_counts,
    'reports', v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_inventory_discrepancy_reports(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_inventory_discrepancy_reports(TEXT, TEXT, UUID) TO authenticated, service_role;


-- =========================================================================================
-- 7. RPC 4: resolve_inventory_discrepancy_report (Gestión y cierre desde Centro de Salud)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.resolve_inventory_discrepancy_report(
  p_report_id UUID,
  p_new_status TEXT,
  p_resolution_type TEXT DEFAULT NULL,
  p_note TEXT DEFAULT NULL,
  p_linked_count_request_id UUID DEFAULT NULL,
  p_linked_movement_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status TEXT := LOWER(TRIM(COALESCE(p_new_status, '')));
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_actor TEXT := 'Admin';
  v_report public.inventory_discrepancy_reports%ROWTYPE;
  v_note_entry JSONB;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Solo administradores pueden gestionar reportes de descuadre.';
  END IF;

  IF p_report_id IS NULL THEN
    RAISE EXCEPTION 'report_id requerido';
  END IF;

  IF v_status NOT IN ('abierta', 'en_revision', 'en_conteo', 'resuelta', 'descartada') THEN
    RAISE EXCEPTION 'Estado inválido: %', v_status;
  END IF;

  SELECT * INTO v_report FROM public.inventory_discrepancy_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Reporte no encontrado';
  END IF;

  SELECT COALESCE(
    NULLIF(TRIM(raw_user_meta_data->>'full_name'), ''),
    NULLIF(TRIM(raw_user_meta_data->>'name'), ''),
    email,
    'Admin'
  )
  INTO v_actor
  FROM auth.users
  WHERE id = auth.uid();

  v_actor := COALESCE(v_actor, 'Admin');

  v_note_entry := jsonb_build_object(
    'id', gen_random_uuid()::text,
    'actor', v_actor,
    'from_status', v_report.status,
    'to_status', v_status,
    'resolution_type', NULLIF(TRIM(COALESCE(p_resolution_type, '')), ''),
    'note', NULLIF(TRIM(COALESCE(p_note, '')), ''),
    'at', v_now
  );

  UPDATE public.inventory_discrepancy_reports
  SET
    status = v_status,
    resolution_type = CASE
      WHEN v_status IN ('resuelta', 'descartada') THEN COALESCE(NULLIF(TRIM(COALESCE(p_resolution_type, '')), ''), resolution_type)
      WHEN v_status = 'abierta' THEN NULL
      ELSE resolution_type
    END,
    resolution_note = CASE
      WHEN v_status IN ('resuelta', 'descartada') THEN COALESCE(NULLIF(TRIM(COALESCE(p_note, '')), ''), resolution_note)
      WHEN v_status = 'abierta' THEN NULL
      ELSE resolution_note
    END,
    resolved_by = CASE
      WHEN v_status IN ('resuelta', 'descartada') THEN v_actor
      WHEN v_status = 'abierta' THEN NULL
      ELSE resolved_by
    END,
    resolved_at = CASE
      WHEN v_status IN ('resuelta', 'descartada') THEN v_now
      WHEN v_status = 'abierta' THEN NULL
      ELSE resolved_at
    END,
    linked_count_request_id = COALESCE(p_linked_count_request_id, linked_count_request_id),
    linked_movement_id = COALESCE(p_linked_movement_id, linked_movement_id),
    admin_notes = COALESCE(admin_notes, '[]'::jsonb) || jsonb_build_array(v_note_entry),
    updated_at = v_now
  WHERE id = p_report_id
  RETURNING * INTO v_report;

  RETURN jsonb_build_object('ok', true, 'report', to_jsonb(v_report));
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_inventory_discrepancy_report(UUID, TEXT, TEXT, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_inventory_discrepancy_report(UUID, TEXT, TEXT, TEXT, UUID, UUID) TO authenticated, service_role;


-- =========================================================================================
-- 8. EXTENDER get_inventory_health_summary CON CONTADORES DE DESCUADRES DE TERRENO
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.get_inventory_health_summary(
  p_comercio TEXT DEFAULT NULL,
  p_include_central BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_central_wh UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
  v_clean_comercio TEXT := NULLIF(TRIM(COALESCE(p_comercio, '')), '');
  v_deficit_items JSONB := '[]'::jsonb;
  v_desync_items JSONB := '[]'::jsonb;
  v_orphan_reservations JSONB := '[]'::jsonb;
  v_open_wh_mismatches JSONB := '[]'::jsonb;
  v_global_drift_skus INT := 0;
  v_total_deficit_units INT := 0;
  v_open_discrepancies INT := 0;
  v_critical_discrepancies INT := 0;
  v_in_count_discrepancies INT := 0;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Se requieren privilegios de administrador para consultar Salud de Inventario.';
  END IF;

  WITH tracked_comercios AS (
    SELECT comercio
    FROM public.comercios_adicional_config
    WHERE inventario_seguimiento = TRUE
      AND COALESCE(activo, TRUE) = TRUE
      AND (v_clean_comercio IS NULL OR UPPER(TRIM(comercio)) = UPPER(TRIM(v_clean_comercio)))
  ),
  scoped_products AS (
    SELECT p.id, p.sku, p.name, p.comercio
    FROM public.products p
    JOIN tracked_comercios tc ON tc.comercio = p.comercio
    WHERE COALESCE(p.is_virtual, FALSE) = FALSE
      AND COALESCE(p.status, 'active') <> 'archived'
  ),
  kx_by_wh AS (
    SELECT
      m.product_id,
      m.warehouse_id,
      SUM(CASE WHEN m.type = 'in' THEN m.quantity ELSE -m.quantity END)::INTEGER AS kardex_net,
      MAX(m.date) AS last_mov_date,
      (ARRAY_AGG(m.reference_doc ORDER BY m.date DESC))[1] AS last_mov_ref
    FROM public.movements m
    JOIN scoped_products sp ON sp.id = m.product_id
    WHERE m.warehouse_id IS NOT NULL
    GROUP BY m.product_id, m.warehouse_id
  ),
  inv_by_wh AS (
    SELECT
      i.product_id,
      i.warehouse_id,
      COALESCE(i.quantity, 0) AS inv_qty,
      COALESCE(i.deficit_quantity, 0) AS deficit_qty,
      COALESCE(i.quantity, 0) - COALESCE(i.deficit_quantity, 0) AS net_qty,
      COALESCE(i.reserved_quantity, 0) AS reserved_qty,
      COALESCE(i.committed_quantity, 0) AS committed_qty
    FROM public.inventory i
    JOIN scoped_products sp ON sp.id = i.product_id
  ),
  global_inv AS (
    SELECT product_id, SUM(net_qty)::INTEGER AS global_inv_net
    FROM inv_by_wh
    WHERE p_include_central OR warehouse_id <> v_central_wh
    GROUP BY product_id
  ),
  global_kx AS (
    SELECT product_id, SUM(kardex_net)::INTEGER AS global_kardex_net
    FROM kx_by_wh
    WHERE p_include_central OR warehouse_id <> v_central_wh
    GROUP BY product_id
  ),
  global_by_prod AS (
    SELECT
      sp.id AS product_id,
      COALESCE(gi.global_inv_net, 0)::INTEGER AS global_inv_net,
      COALESCE(gk.global_kardex_net, 0)::INTEGER AS global_kardex_net
    FROM scoped_products sp
    LEFT JOIN global_inv gi ON gi.product_id = sp.id
    LEFT JOIN global_kx gk ON gk.product_id = sp.id
  ),
  pair_keys AS (
    SELECT product_id, warehouse_id FROM inv_by_wh
    UNION
    SELECT product_id, warehouse_id FROM kx_by_wh
  ),
  combined AS (
    SELECT
      sp.id AS product_id,
      sp.sku,
      sp.name,
      sp.comercio,
      pk.warehouse_id,
      COALESCE(w.name, 'Bodega') AS warehouse_name,
      COALESCE(i.inv_qty, 0) AS inv_qty,
      COALESCE(i.deficit_qty, 0) AS deficit_qty,
      COALESCE(i.net_qty, 0) AS net_qty,
      COALESCE(k.kardex_net, 0) AS kardex_net,
      COALESCE(i.net_qty, 0) - COALESCE(k.kardex_net, 0) AS diff_wh,
      COALESCE(i.reserved_qty, 0) AS reserved_qty,
      COALESCE(i.committed_qty, 0) AS committed_qty,
      g.global_inv_net,
      g.global_kardex_net,
      g.global_inv_net - g.global_kardex_net AS global_diff,
      k.last_mov_date,
      k.last_mov_ref
    FROM pair_keys pk
    JOIN scoped_products sp ON sp.id = pk.product_id
    JOIN global_by_prod g ON g.product_id = pk.product_id
    LEFT JOIN inv_by_wh i ON i.product_id = pk.product_id AND i.warehouse_id = pk.warehouse_id
    LEFT JOIN kx_by_wh k ON k.product_id = pk.product_id AND k.warehouse_id = pk.warehouse_id
    LEFT JOIN public.warehouses w ON w.id = pk.warehouse_id
    WHERE p_include_central OR pk.warehouse_id <> v_central_wh
  )
  SELECT
    COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY c.deficit_qty DESC, c.comercio, c.sku)
      FROM combined c
      WHERE c.deficit_qty > 0
    ), '[]'::jsonb),
    COALESCE((
      SELECT SUM(c.deficit_qty)::INT
      FROM combined c
      WHERE c.deficit_qty > 0
    ), 0),
    COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY ABS(c.diff_wh) DESC, c.comercio, c.sku)
      FROM (
        SELECT * FROM combined
        WHERE diff_wh <> 0
        ORDER BY ABS(diff_wh) DESC, comercio, sku
        LIMIT 300
      ) c
    ), '[]'::jsonb),
    COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY (c.reserved_qty - c.inv_qty) DESC, c.comercio, c.sku)
      FROM combined c
      WHERE c.reserved_qty > c.inv_qty
    ), '[]'::jsonb),
    COALESCE((
      SELECT COUNT(DISTINCT c.product_id)::INT
      FROM combined c
      WHERE c.global_diff <> 0
    ), 0)
  INTO v_deficit_items, v_total_deficit_units, v_desync_items, v_orphan_reservations, v_global_drift_skus;

  -- Pedidos abiertos con descalce sucursal_pickeo vs order_items.warehouse_id
  SELECT COALESCE(jsonb_agg(sub ORDER BY sub.created_at DESC), '[]'::jsonb)
  INTO v_open_wh_mismatches
  FROM (
    SELECT
      o.id AS order_id,
      COALESCE(o.external_order_number, o.id::text) AS order_number,
      o.comercio,
      o.estado_wms,
      o.sucursal_pickeo,
      public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo) AS expected_warehouse_id,
      ew.name AS expected_warehouse_name,
      oi.warehouse_id AS current_warehouse_id,
      cw.name AS current_warehouse_name,
      p.sku,
      oi.quantity,
      o.created_at
    FROM public.orders o
    JOIN public.comercios_adicional_config cfg
      ON cfg.comercio = o.comercio AND cfg.inventario_seguimiento = TRUE AND COALESCE(cfg.activo, TRUE) = TRUE
    JOIN public.order_items oi ON oi.order_id = o.id
    JOIN public.products p ON p.id = oi.product_id
    LEFT JOIN public.warehouses ew ON ew.id = public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo)
    LEFT JOIN public.warehouses cw ON cw.id = oi.warehouse_id
    WHERE o.estado_wms IN ('En procesamiento', 'En preparación', 'Pickeado')
      AND COALESCE(o.stock_descontado, FALSE) = FALSE
      AND COALESCE(p.is_virtual, FALSE) = FALSE
      AND COALESCE(oi.warehouse_override, FALSE) = FALSE
      AND (v_clean_comercio IS NULL OR UPPER(TRIM(o.comercio)) = UPPER(TRIM(v_clean_comercio)))
      AND public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo) IS NOT NULL
      AND oi.warehouse_id IS DISTINCT FROM public.resolve_warehouse_id_from_sucursal(o.sucursal_pickeo)
    LIMIT 200
  ) sub;

  -- Contadores de reportes de descuadre en terreno (Picker -> Centro de Salud)
  SELECT
    COUNT(*) FILTER (WHERE status IN ('abierta', 'en_revision', 'en_conteo'))::INT,
    COUNT(*) FILTER (WHERE status IN ('abierta', 'en_revision', 'en_conteo') AND severity = 'critico')::INT,
    COUNT(*) FILTER (WHERE status = 'en_conteo')::INT
  INTO v_open_discrepancies, v_critical_discrepancies, v_in_count_discrepancies
  FROM public.inventory_discrepancy_reports
  WHERE (v_clean_comercio IS NULL OR UPPER(TRIM(comercio)) = UPPER(TRIM(v_clean_comercio)));

  RETURN jsonb_build_object(
    'generated_at', NOW(),
    'comercio', v_clean_comercio,
    'include_central', p_include_central,
    'summary', jsonb_build_object(
      'deficit_rows', jsonb_array_length(v_deficit_items),
      'total_deficit_units', v_total_deficit_units,
      'kardex_desync_rows', jsonb_array_length(v_desync_items),
      'orphan_reservations', jsonb_array_length(v_orphan_reservations),
      'open_wh_mismatches', jsonb_array_length(v_open_wh_mismatches),
      'global_drift_skus', v_global_drift_skus,
      'open_discrepancies', COALESCE(v_open_discrepancies, 0),
      'critical_discrepancies', COALESCE(v_critical_discrepancies, 0),
      'in_count_discrepancies', COALESCE(v_in_count_discrepancies, 0)
    ),
    'deficit_items', v_deficit_items,
    'desync_items', v_desync_items,
    'orphan_reservations', v_orphan_reservations,
    'open_wh_mismatches', v_open_wh_mismatches
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_inventory_health_summary(TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_inventory_health_summary(TEXT, BOOLEAN) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
