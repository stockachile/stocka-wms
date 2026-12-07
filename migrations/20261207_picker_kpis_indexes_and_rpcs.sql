-- =========================================================================================
-- PICKER SYSTEM - MIGRACIÓN: ÍNDICES DE RENDIMIENTO Y RPC DE SOLO LECTURA PARA KPIs PICKER
-- Optimiza las consultas analíticas del módulo Admin "KPIs Picking & Packing" del WMS Stocka
-- evitando sequential scans sobre history_logs (+105k filas) y archived_orders (+46k filas).
-- Fecha: 2026-12-07
-- =========================================================================================

-- 1. Índices B-Tree para rangos de fecha y desglose por operario/sucursal
CREATE INDEX IF NOT EXISTS idx_history_logs_created_at_desc
  ON public.history_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_history_logs_picker_created_at
  ON public.history_logs (picker, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_history_logs_sucursal_created_at
  ON public.history_logs (sucursal, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_archived_orders_archived_at_desc
  ON public.archived_orders (archived_at DESC);

CREATE INDEX IF NOT EXISTS idx_archived_orders_created_at_desc
  ON public.archived_orders (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_archived_orders_order_number
  ON public.archived_orders (order_number);

CREATE INDEX IF NOT EXISTS idx_sucursal_pickups_created_at_desc
  ON public.sucursal_pickups (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stock_requests_fecha_desc
  ON public.stock_requests (fecha DESC);

-- 2. RPC de solo lectura que agrega metadatos de pedidos (active_orders + archived_orders)
--    1 fila consolidada por order_number para cruzar comercio, unidades, líneas SKU, lead time en cola y prioridad.
CREATE OR REPLACE FUNCTION public.get_picker_kpi_orders_meta(
  p_start TIMESTAMPTZ,
  p_end TIMESTAMPTZ
)
RETURNS TABLE (
  order_number TEXT,
  comercio TEXT,
  sucursal TEXT,
  queued_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  total_units BIGINT,
  total_lines BIGINT,
  sheet_status TEXT,
  operator TEXT,
  deleted_by TEXT,
  is_priority BOOLEAN,
  has_picking_requests BOOLEAN,
  platform TEXT,
  shipping_method TEXT,
  order_sla TEXT
)
LANGUAGE sql
STABLE
AS $$
  WITH combined AS (
    SELECT
      ao.order_number::TEXT AS order_number,
      ao.comercio::TEXT AS comercio,
      ao.sucursal::TEXT AS sucursal,
      ao.created_at AS queued_at,
      NULL::TIMESTAMPTZ AS archived_at,
      GREATEST(COALESCE(ao.quantity, 1), 0)::BIGINT AS qty,
      ao.sheet_status::TEXT AS sheet_status,
      ao.operator::TEXT AS operator,
      NULL::TEXT AS deleted_by,
      COALESCE(ao.is_priority, FALSE) AS is_priority,
      COALESCE(ao.has_picking_requests, FALSE) AS has_picking_requests,
      ao.platform::TEXT AS platform,
      ao.shipping_method::TEXT AS shipping_method,
      ao.order_sla::TEXT AS order_sla
    FROM public.active_orders ao
    WHERE ao.order_number IS NOT NULL
      AND ao.created_at <= (p_end + INTERVAL '2 days')

    UNION ALL

    SELECT
      ar.order_number::TEXT AS order_number,
      ar.comercio::TEXT AS comercio,
      ar.sucursal::TEXT AS sucursal,
      ar.created_at AS queued_at,
      ar.archived_at AS archived_at,
      GREATEST(COALESCE(ar.quantity, 1), 0)::BIGINT AS qty,
      ar.sheet_status::TEXT AS sheet_status,
      ar.operator::TEXT AS operator,
      ar.deleted_by::TEXT AS deleted_by,
      COALESCE(ar.is_priority, FALSE) AS is_priority,
      FALSE AS has_picking_requests,
      ar.platform::TEXT AS platform,
      ar.shipping_method::TEXT AS shipping_method,
      ar.order_sla::TEXT AS order_sla
    FROM public.archived_orders ar
    WHERE ar.order_number IS NOT NULL
      AND (
        (ar.archived_at >= (p_start - INTERVAL '2 days') AND ar.archived_at <= (p_end + INTERVAL '7 days'))
        OR (ar.created_at >= (p_start - INTERVAL '7 days') AND ar.created_at <= (p_end + INTERVAL '2 days'))
      )
  )
  SELECT
    c.order_number,
    MAX(NULLIF(TRIM(c.comercio), '')) AS comercio,
    MAX(NULLIF(TRIM(c.sucursal), '')) AS sucursal,
    MIN(c.queued_at) AS queued_at,
    MAX(c.archived_at) AS archived_at,
    SUM(c.qty)::BIGINT AS total_units,
    COUNT(*)::BIGINT AS total_lines,
    MAX(NULLIF(TRIM(c.sheet_status), '')) AS sheet_status,
    MAX(NULLIF(TRIM(c.operator), '')) AS operator,
    MAX(NULLIF(TRIM(c.deleted_by), '')) AS deleted_by,
    BOOL_OR(c.is_priority) AS is_priority,
    BOOL_OR(c.has_picking_requests) AS has_picking_requests,
    MAX(NULLIF(TRIM(c.platform), '')) AS platform,
    MAX(NULLIF(TRIM(c.shipping_method), '')) AS shipping_method,
    MAX(NULLIF(TRIM(c.order_sla), '')) AS order_sla
  FROM combined c
  GROUP BY c.order_number
  ORDER BY c.order_number ASC;
$$;

GRANT EXECUTE ON FUNCTION public.get_picker_kpi_orders_meta(TIMESTAMPTZ, TIMESTAMPTZ) TO anon, authenticated;

NOTIFY pgrst, 'reload schema';
