-- ============================================================================
-- WMS STOCKA — Admin Dashboard 2.0 (Torre Ejecutiva por Pestañas)
-- Archivo: supabase_schema_admin_dashboard_v2.sql
-- ============================================================================
-- Ejecutar en Supabase SQL Editor.
-- Provee agregación server-side rápida y sin truncamiento (sin límite de 1.000
-- filas de PostgREST) para órdenes, SLA, tendencias diarias/horarias, couriers,
-- canales y detector de churn por comercio, además de helper de acceso
-- financiero restringido por correo autorizado.
-- ============================================================================

-- 1. Helper de autorización financiera estricta (solo correos autorizados)
CREATE OR REPLACE FUNCTION public.is_admin_finance_authorized()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid() AND p.role = 'admin'
    )
    AND LOWER(TRIM(COALESCE(auth.jwt() ->> 'email', ''))) IN (
      'stockachile@gmail.com',
      'kyria.op@stocka.cl'
    );
$$;

GRANT EXECUTE ON FUNCTION public.is_admin_finance_authorized() TO authenticated;

-- 2. RPC principal de métricas agregadas de órdenes (sin límite de 1.000 filas)
CREATE OR REPLACE FUNCTION public.get_admin_dashboard_v2_orders_summary(
  p_days INTEGER DEFAULT 30,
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
  v_days INTEGER := GREATEST(1, LEAST(COALESCE(p_days, 30), 120));
  v_comercio TEXT := NULLIF(TRIM(COALESCE(p_comercio, '')), '');
  v_branch TEXT := UPPER(TRIM(COALESCE(p_branch, 'ALL')));
  v_now_cl TIMESTAMP := timezone('America/Santiago', now());
  v_today_cl DATE := v_now_cl::DATE;
  v_curr_start_date DATE := CASE WHEN v_days = 1 THEN v_today_cl ELSE (v_today_cl - (v_days - 1)) END;
  v_prev_start_date DATE := v_curr_start_date - v_days;
  v_fetch_start_ts TIMESTAMPTZ := (v_prev_start_date::TIMESTAMP AT TIME ZONE 'America/Santiago');
  v_result JSONB;
BEGIN
  -- Seguridad: solo administradores
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Acceso denegado: solo administradores.';
  END IF;

  WITH base_orders AS (
    SELECT
      o.id,
      o.created_at,
      timezone('America/Santiago', o.created_at) AS cl_ts,
      (timezone('America/Santiago', o.created_at))::DATE AS cl_date,
      EXTRACT(HOUR FROM timezone('America/Santiago', o.created_at))::INT AS cl_hour,
      LOWER(TRIM(COALESCE(o.status, ''))) AS st,
      LOWER(TRIM(COALESCE(o.estado_wms, ''))) AS wms_st,
      COALESCE(NULLIF(TRIM(o.comercio), ''), 'Sin Comercio') AS comercio,
      GREATEST(1, COALESCE(o.cantidad, 1)) AS qty,
      COALESCE(o.external_order_number, '') AS ext_no,
      LOWER(
        COALESCE(o.courier, '') || ' ' ||
        COALESCE(o.operador, '') || ' ' ||
        COALESCE(o.shipping_method, '') || ' ' ||
        COALESCE(o.categoria_entrega, '') || ' ' ||
        COALESCE(o.external_platform, '') || ' ' ||
        COALESCE(o.origen, '')
      ) AS c_text,
      LOWER(COALESCE(o.external_platform, '') || ' ' || COALESCE(o.origen, '') || ' ' || COALESCE(o.external_order_number, '')) AS plat_text,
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
  filtered AS (
    SELECT
      b.*,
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
      END AS channel_name,
      (b.c_text ~ '(sameday|same day|flex|optiroute|stocka\s*x|alpha)') AS is_sameday_type
    FROM base_orders b
    WHERE (v_branch = 'ALL' OR b.branch_key = v_branch)
  ),
  valid_curr AS (
    SELECT * FROM filtered
    WHERE stage <> 'cancelled' AND cl_date >= v_curr_start_date AND cl_date <= v_today_cl
  ),
  valid_prev AS (
    SELECT * FROM filtered
    WHERE stage <> 'cancelled' AND cl_date >= v_prev_start_date AND cl_date < v_curr_start_date
  ),
  daily_grid AS (
    SELECT generate_series(v_curr_start_date, v_today_cl, INTERVAL '1 day')::DATE AS d
  ),
  daily_agg AS (
    SELECT
      g.d,
      COALESCE(c.cnt, 0) AS curr_cnt,
      COALESCE(c.done_cnt, 0) AS curr_done,
      COALESCE(p.cnt, 0) AS prev_cnt
    FROM daily_grid g
    LEFT JOIN (
      SELECT
        cl_date,
        COUNT(*) AS cnt,
        COUNT(*) FILTER (WHERE stage IN ('ready', 'dispatched', 'delivered')) AS done_cnt
      FROM valid_curr
      GROUP BY cl_date
    ) c ON c.cl_date = g.d
    LEFT JOIN (
      SELECT
        (cl_date + v_days) AS mapped_date,
        COUNT(*) AS cnt
      FROM valid_prev
      GROUP BY (cl_date + v_days)
    ) p ON p.mapped_date = g.d
    ORDER BY g.d ASC
  ),
  hourly_today AS (
    SELECT
      hr.h AS hour_num,
      COALESCE(COUNT(vc.id), 0) AS incoming
    FROM generate_series(0, 23) AS hr(h)
    LEFT JOIN valid_curr vc ON vc.cl_date = v_today_cl AND vc.cl_hour = hr.h
    GROUP BY hr.h
    ORDER BY hr.h ASC
  ),
  merchant_agg AS (
    SELECT
      COALESCE(c.display_name, p.display_name) AS comercio,
      COALESCE(c.curr_orders, 0) AS current_orders,
      COALESCE(p.prev_orders, 0) AS prev_orders,
      COALESCE(c.active_orders, 0) AS active_orders,
      COALESCE(c.units, 0) AS units
    FROM (
      SELECT
        UPPER(TRIM(comercio)) AS norm_key,
        MIN(comercio) AS display_name,
        COUNT(*) AS curr_orders,
        COUNT(*) FILTER (WHERE stage IN ('to_process', 'in_prep', 'ready')) AS active_orders,
        SUM(qty) AS units
      FROM valid_curr
      GROUP BY UPPER(TRIM(comercio))
    ) c
    FULL OUTER JOIN (
      SELECT
        UPPER(TRIM(comercio)) AS norm_key,
        MIN(comercio) AS display_name,
        COUNT(*) AS prev_orders
      FROM valid_prev
      GROUP BY UPPER(TRIM(comercio))
    ) p ON c.norm_key = p.norm_key
    ORDER BY COALESCE(c.curr_orders, 0) DESC, COALESCE(p.prev_orders, 0) DESC
    LIMIT 80
  ),
  courier_agg AS (
    SELECT
      courier_key,
      COUNT(*) AS total,
      COUNT(*) FILTER (WHERE stage = 'delivered') AS delivered,
      COUNT(*) FILTER (WHERE stage = 'dispatched') AS in_transit,
      COUNT(*) FILTER (WHERE stage IN ('to_process', 'in_prep', 'ready')) AS active
    FROM valid_curr
    GROUP BY courier_key
  ),
  channel_agg AS (
    SELECT
      channel_name,
      COUNT(*) AS total
    FROM valid_curr
    GROUP BY channel_name
    ORDER BY total DESC
  ),
  branch_agg AS (
    SELECT
      branch_key,
      COUNT(*) AS period_orders,
      COUNT(*) FILTER (WHERE stage IN ('to_process', 'in_prep', 'ready')) AS active_orders
    FROM valid_curr
    GROUP BY branch_key
  )
  SELECT jsonb_build_object(
    'days', v_days,
    'today_cl', v_today_cl,
    'current_total', (SELECT COUNT(*) FROM valid_curr),
    'prev_total', (SELECT COUNT(*) FROM valid_prev),
    'current_units', (SELECT COALESCE(SUM(qty), 0) FROM valid_curr),
    'cancelled_total', (SELECT COUNT(*) FROM filtered WHERE stage = 'cancelled' AND cl_date >= v_curr_start_date),
    'pipeline', jsonb_build_object(
      'to_process', (SELECT COUNT(*) FROM valid_curr WHERE stage = 'to_process'),
      'in_prep', (SELECT COUNT(*) FROM valid_curr WHERE stage = 'in_prep'),
      'ready', (SELECT COUNT(*) FROM valid_curr WHERE stage = 'ready'),
      'dispatched', (SELECT COUNT(*) FROM valid_curr WHERE stage = 'dispatched'),
      'delivered', (SELECT COUNT(*) FROM valid_curr WHERE stage = 'delivered'),
      'overdue_24h', (SELECT COUNT(*) FROM valid_curr WHERE stage IN ('to_process', 'in_prep') AND created_at < (now() - INTERVAL '24 hours')),
      'no_stock', (SELECT COUNT(*) FROM valid_curr WHERE st = 'sin stock' OR wms_st = 'sin stock'),
      'manual_pending', (SELECT COUNT(*) FROM valid_curr WHERE wms_st = 'en procesamiento' AND (plat_text ~ '(manual|inversa|li-)'))
    ),
    'sla', jsonb_build_object(
      'today_total', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl),
      'today_done', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl AND stage IN ('ready', 'dispatched', 'delivered')),
      'sameday_cutoff_total', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl AND is_sameday_type AND cl_hour < 13),
      'sameday_cutoff_done', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl AND is_sameday_type AND cl_hour < 13 AND stage IN ('ready', 'dispatched', 'delivered')),
      'courier_cutoff_total', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl AND (cl_hour < 16 OR (cl_hour = 16 AND EXTRACT(MINUTE FROM cl_ts) < 30))),
      'courier_cutoff_done', (SELECT COUNT(*) FROM valid_curr WHERE cl_date = v_today_cl AND (cl_hour < 16 OR (cl_hour = 16 AND EXTRACT(MINUTE FROM cl_ts) < 30)) AND stage IN ('ready', 'dispatched', 'delivered')),
      'period_eligible', (SELECT COUNT(*) FROM valid_curr WHERE created_at < (now() - INTERVAL '24 hours')),
      'period_on_time', (SELECT COUNT(*) FROM valid_curr WHERE created_at < (now() - INTERVAL '24 hours') AND stage IN ('ready', 'dispatched', 'delivered'))
    ),
    'daily_series', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'day', to_char(d, 'YYYY-MM-DD'),
        'curr', curr_cnt,
        'prev', prev_cnt,
        'done', curr_done
      ) ORDER BY d ASC)
      FROM daily_agg
    ), '[]'::jsonb),
    'hourly_today', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'hour', hour_num,
        'incoming', incoming
      ) ORDER BY hour_num ASC)
      FROM hourly_today
    ), '[]'::jsonb),
    'by_merchant', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'comercio', comercio,
        'current_orders', current_orders,
        'prev_orders', prev_orders,
        'active_orders', active_orders,
        'units', units
      ))
      FROM merchant_agg
    ), '[]'::jsonb),
    'by_courier', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'key', courier_key,
        'total', total,
        'delivered', delivered,
        'in_transit', in_transit,
        'active', active
      ))
      FROM courier_agg
    ), '[]'::jsonb),
    'by_channel', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'channel', channel_name,
        'total', total
      ))
      FROM channel_agg
    ), '[]'::jsonb),
    'by_branch', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'branch', branch_key,
        'period_orders', period_orders,
        'active_orders', active_orders
      ))
      FROM branch_agg
    ), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_admin_dashboard_v2_orders_summary(INTEGER, TEXT, TEXT) TO authenticated;
