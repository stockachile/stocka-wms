-- ============================================================================
-- WMS STOCKA — Admin Dashboard 2.0: Comparativa por Mes Calendario
-- Archivo: supabase_schema_admin_dashboard_v2_monthly.sql
-- ============================================================================
-- Ejecutar en Supabase SQL Editor.
-- Agrega la función RPC server-side get_admin_dashboard_v2_monthly_comparison
-- para comparar pedidos procesados, unidades, couriers, plataformas, comercios
-- y sucursales por mes calendario (hasta 24 meses) sin límite de filas.
-- ============================================================================

-- Índice recomendado para acelerar ambos RPCs del Dashboard Admin sobre orders
CREATE INDEX IF NOT EXISTS idx_orders_created_at_desc ON public.orders (created_at DESC);

CREATE OR REPLACE FUNCTION public.get_admin_dashboard_v2_monthly_comparison(
  p_months INTEGER DEFAULT 12,
  p_comercio TEXT DEFAULT NULL,
  p_branch TEXT DEFAULT 'ALL'
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_months INTEGER := GREATEST(2, LEAST(COALESCE(p_months, 12), 24));
  v_comercio TEXT := NULLIF(TRIM(COALESCE(p_comercio, '')), '');
  v_branch TEXT := UPPER(TRIM(COALESCE(p_branch, 'ALL')));
  v_now_cl TIMESTAMP := timezone('America/Santiago', now());
  v_today_cl DATE := v_now_cl::DATE;
  v_curr_month_start DATE := date_trunc('month', v_today_cl)::DATE;
  v_start_month DATE := (v_curr_month_start - make_interval(months => v_months - 1))::DATE;
  v_fetch_start_ts TIMESTAMPTZ := (v_start_month::TIMESTAMP AT TIME ZONE 'America/Santiago');
  v_days_elapsed_curr INTEGER := GREATEST(1, EXTRACT(DAY FROM v_today_cl)::INT);
  v_days_in_curr_month INTEGER := EXTRACT(DAY FROM (v_curr_month_start + INTERVAL '1 month' - INTERVAL '1 day'))::INT;
  v_result JSONB;
BEGIN
  -- Seguridad: solo administradores
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Acceso denegado: solo administradores.';
  END IF;

  WITH month_grid AS (
    SELECT
      gs::DATE AS month_start,
      to_char(gs::DATE, 'YYYY-MM') AS ym,
      EXTRACT(DAY FROM (gs::DATE + INTERVAL '1 month' - INTERVAL '1 day'))::INT AS days_in_month,
      (gs::DATE = v_curr_month_start) AS is_current_month
    FROM generate_series(v_start_month, v_curr_month_start, INTERVAL '1 month') AS gs
  ),
  base_orders AS (
    SELECT
      to_char(date_trunc('month', timezone('America/Santiago', o.created_at))::DATE, 'YYYY-MM') AS ym,
      LOWER(TRIM(COALESCE(o.status, ''))) AS st,
      LOWER(TRIM(COALESCE(o.estado_wms, ''))) AS wms_st,
      COALESCE(NULLIF(TRIM(o.comercio), ''), 'Sin Comercio') AS comercio,
      GREATEST(1, COALESCE(o.cantidad, 1)) AS qty,
      LOWER(
        COALESCE(o.courier, '') || ' ' ||
        COALESCE(o.operador, '') || ' ' ||
        COALESCE(o.shipping_method, '') || ' ' ||
        COALESCE(o.categoria_entrega, '') || ' ' ||
        COALESCE(o.external_platform, '') || ' ' ||
        COALESCE(o.origen, '')
      ) AS c_text,
      LOWER(
        COALESCE(o.external_platform, '') || ' ' ||
        COALESCE(o.origen, '') || ' ' ||
        COALESCE(o.external_order_number, '')
      ) AS plat_text,
      CASE
        WHEN LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%ñuñoa%' OR LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%nunoa%' THEN 'NUNOA'
        WHEN LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%reina%' THEN 'LA_REINA'
        WHEN LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%recoleta%' THEN 'RECOLETA'
        WHEN LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%central%' OR LOWER(COALESCE(o.sucursal_pickeo, '')) LIKE '%hub%' THEN 'CENTRAL'
        ELSE 'OTHER'
      END AS branch_key
    FROM public.orders o
    WHERE o.created_at >= v_fetch_start_ts
      AND (v_comercio IS NULL OR LOWER(TRIM(o.comercio)) = LOWER(v_comercio))
  ),
  classified AS (
    SELECT
      b.ym,
      b.comercio,
      UPPER(TRIM(b.comercio)) AS norm_comercio,
      b.qty,
      b.branch_key,
      CASE
        WHEN b.st IN ('cancelado', 'anulado') OR b.wms_st IN ('cancelado', 'anulado') THEN 'cancelled'
        WHEN b.st IN ('entregado', 'retirado') OR b.wms_st = 'entregado' THEN 'delivered'
        WHEN b.st IN ('despachado', 'en tránsito', 'en transito') OR b.wms_st = 'despachado' THEN 'dispatched'
        WHEN b.st IN ('preparado', 'listo para retiro') OR b.wms_st IN ('pickeado', 'listo para retiro') THEN 'ready'
        WHEN b.st IN ('en preparación', 'en preparacion') OR b.wms_st IN ('en preparación', 'en preparacion') THEN 'in_prep'
        ELSE 'to_process'
      END AS stage,
      CASE
        WHEN b.c_text ~ '(optiroute|stocka\s*x|flota|reparto|sameday|same day|nextday|next day)' THEN 'optiroute'
        WHEN b.c_text ~ '(alpha)' THEN 'alpha'
        WHEN b.c_text ~ '(blue|bx|enviame|envíame)' THEN 'bluex'
        WHEN b.c_text ~ '(mercado|meli|flex|urbano)' THEN 'meli'
        WHEN b.c_text ~ '(starken|chilexpress|correos)' THEN 'starken'
        WHEN b.c_text ~ '(retiro|sucursal|pickup|pick up|tienda)' THEN 'retiro'
        ELSE 'other'
      END AS courier_key,
      CASE
        WHEN b.plat_text ~ '(shopify)' THEN 'Shopify'
        WHEN b.plat_text ~ '(mercado|meli)' THEN 'Mercado Libre'
        WHEN b.plat_text ~ '(woocommerce|woo)' THEN 'WooCommerce'
        WHEN b.plat_text ~ '(falabella)' THEN 'Falabella'
        WHEN b.plat_text ~ '(paris)' THEN 'Paris'
        WHEN b.plat_text ~ '(jumpseller)' THEN 'Jumpseller'
        WHEN b.plat_text ~ '(walmart)' THEN 'Walmart'
        WHEN b.plat_text ~ '(ripley)' THEN 'Ripley'
        WHEN b.plat_text ~ '(tiendanube)' THEN 'Tiendanube'
        WHEN b.plat_text ~ '(manual|inversa|li-|pos-|vta-|punto de venta)' THEN 'Manual / POS'
        ELSE 'Otros'
      END AS channel_name
    FROM base_orders b
    WHERE (v_branch = 'ALL' OR b.branch_key = v_branch)
  ),
  valid_orders AS (
    SELECT * FROM classified WHERE stage <> 'cancelled'
  ),
  monthly_totals AS (
    SELECT
      g.ym,
      g.days_in_month,
      g.is_current_month,
      CASE WHEN g.is_current_month THEN v_days_elapsed_curr ELSE g.days_in_month END AS elapsed_days,
      COALESCE(v.total_orders, 0) AS orders,
      COALESCE(v.total_units, 0) AS units,
      COALESCE(v.delivered_orders, 0) AS delivered,
      COALESCE(v.dispatched_orders, 0) AS dispatched,
      COALESCE(v.active_orders, 0) AS active_orders,
      COALESCE(v.active_merchants, 0) AS active_merchants,
      COALESCE(cx.cancelled_orders, 0) AS cancelled
    FROM month_grid g
    LEFT JOIN (
      SELECT
        ym,
        COUNT(*) AS total_orders,
        COALESCE(SUM(qty), 0) AS total_units,
        COUNT(*) FILTER (WHERE stage = 'delivered') AS delivered_orders,
        COUNT(*) FILTER (WHERE stage = 'dispatched') AS dispatched_orders,
        COUNT(*) FILTER (WHERE stage IN ('to_process', 'in_prep', 'ready')) AS active_orders,
        COUNT(DISTINCT norm_comercio) AS active_merchants
      FROM valid_orders
      GROUP BY ym
    ) v ON v.ym = g.ym
    LEFT JOIN (
      SELECT ym, COUNT(*) AS cancelled_orders
      FROM classified
      WHERE stage = 'cancelled'
      GROUP BY ym
    ) cx ON cx.ym = g.ym
    ORDER BY g.month_start ASC
  ),
  courier_monthly AS (
    SELECT
      ym,
      courier_key AS key,
      COUNT(*) AS orders,
      COUNT(*) FILTER (WHERE stage = 'delivered') AS delivered
    FROM valid_orders
    GROUP BY ym, courier_key
  ),
  channel_monthly AS (
    SELECT
      ym,
      channel_name AS channel,
      COUNT(*) AS orders
    FROM valid_orders
    GROUP BY ym, channel_name
  ),
  branch_monthly AS (
    SELECT
      ym,
      branch_key AS branch,
      COUNT(*) AS orders
    FROM valid_orders
    GROUP BY ym, branch_key
  ),
  top_merchants AS (
    SELECT
      norm_comercio,
      MIN(comercio) AS comercio,
      COUNT(*) AS total_orders,
      COALESCE(SUM(qty), 0) AS total_units
    FROM valid_orders
    GROUP BY norm_comercio
    ORDER BY total_orders DESC
    LIMIT 40
  ),
  merchant_monthly AS (
    SELECT
      vo.ym,
      tm.comercio,
      COUNT(*) AS orders,
      COALESCE(SUM(vo.qty), 0) AS units
    FROM valid_orders vo
    INNER JOIN top_merchants tm ON tm.norm_comercio = vo.norm_comercio
    GROUP BY vo.ym, tm.comercio
  )
  SELECT jsonb_build_object(
    'months_requested', v_months,
    'today_cl', v_today_cl,
    'current_ym', to_char(v_curr_month_start, 'YYYY-MM'),
    'days_elapsed_current', v_days_elapsed_curr,
    'days_in_current_month', v_days_in_curr_month,
    'months', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'ym', ym,
        'days_in_month', days_in_month,
        'elapsed_days', elapsed_days,
        'is_current', is_current_month,
        'orders', orders,
        'units', units,
        'delivered', delivered,
        'dispatched', dispatched,
        'active_orders', active_orders,
        'active_merchants', active_merchants,
        'cancelled', cancelled
      ) ORDER BY ym ASC)
      FROM monthly_totals
    ), '[]'::jsonb),
    'by_courier_month', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'ym', ym,
        'key', key,
        'orders', orders,
        'delivered', delivered
      ))
      FROM courier_monthly
    ), '[]'::jsonb),
    'by_channel_month', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'ym', ym,
        'channel', channel,
        'orders', orders
      ))
      FROM channel_monthly
    ), '[]'::jsonb),
    'by_branch_month', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'ym', ym,
        'branch', branch,
        'orders', orders
      ))
      FROM branch_monthly
    ), '[]'::jsonb),
    'top_merchants', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'comercio', comercio,
        'total_orders', total_orders,
        'total_units', total_units
      ) ORDER BY total_orders DESC)
      FROM top_merchants
    ), '[]'::jsonb),
    'by_merchant_month', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'ym', ym,
        'comercio', comercio,
        'orders', orders,
        'units', units
      ))
      FROM merchant_monthly
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_admin_dashboard_v2_monthly_comparison(INTEGER, TEXT, TEXT) TO authenticated;
