-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: ALERTAS EN TERRENO DESDE PICKER (SIN STOCK VERIFICADO / INCIDENCIA SKU)
-- Fecha: 2026-12-09
--
-- Alcance:
--   1. Tabla `public.order_field_alerts` con trazabilidad completa por SKU afectado e historial
--      de respuestas/acciones entre Operario Picker, Seller y Admin.
--   2. Columnas resumen `picker_alert_*` en `public.orders` + índice parcial para lectura O(1)
--      en Torre de Control, Portal Seller, Página de Pedido y Realtime.
--   3. Desbloqueo seguro de edición de pedidos e ítems por Sellers cuando un pedido en
--      "En preparación" tiene una alerta en terreno activa (`picker_alert_active = TRUE`),
--      preservando reserva de stock (`reserved_quantity`) y etiqueta/tracking.
--   4. Protección de columnas `picker_alert_*` en `protect_orders_sensitive_columns_on_client_update`
--      con bypass transaccional controlado exclusivamente por los RPCs SECURITY DEFINER.
--   5. RPCs `report_picker_field_alert`, `respond_order_field_alert` y `get_order_field_alert_for_picker`
--      con notificaciones Web Push automáticas vía `dispatch_web_push_async`.
-- =========================================================================================

-- =========================================================================================
-- 1. TABLA DEDICADA: public.order_field_alerts
-- =========================================================================================
CREATE TABLE IF NOT EXISTS public.order_field_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  external_order_number TEXT,
  comercio TEXT,
  sucursal TEXT,
  status TEXT NOT NULL DEFAULT 'abierta'
    CHECK (status IN ('abierta', 'respondida', 'resuelta')),
  alert_type TEXT NOT NULL DEFAULT 'sin_stock_terreno'
    CHECK (alert_type IN (
      'sin_stock_terreno',
      'stock_parcial',
      'producto_danado',
      'sku_incorrecto',
      'ubicacion_vacia',
      'otro'
    )),
  reason_label TEXT NOT NULL DEFAULT 'Sin stock verificado en terreno',
  affected_skus JSONB NOT NULL DEFAULT '[]'::jsonb,
  picker_operator TEXT,
  picker_notes TEXT,
  responses JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_response_by TEXT,
  last_response_role TEXT,
  last_response_at TIMESTAMPTZ,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  resolution_summary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

CREATE INDEX IF NOT EXISTS idx_order_field_alerts_order_id
  ON public.order_field_alerts (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_field_alerts_active_comercio
  ON public.order_field_alerts (LOWER(comercio), status, created_at DESC)
  WHERE status IN ('abierta', 'respondida');

CREATE INDEX IF NOT EXISTS idx_order_field_alerts_ext_num
  ON public.order_field_alerts (external_order_number)
  WHERE status IN ('abierta', 'respondida');

CREATE OR REPLACE FUNCTION public.handle_order_field_alerts_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := timezone('utc'::text, now());
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_field_alerts_updated_at ON public.order_field_alerts;
CREATE TRIGGER trg_order_field_alerts_updated_at
  BEFORE UPDATE ON public.order_field_alerts
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_order_field_alerts_updated_at();

ALTER TABLE public.order_field_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins gestionan alertas de terreno" ON public.order_field_alerts;
CREATE POLICY "Admins gestionan alertas de terreno"
  ON public.order_field_alerts
  FOR ALL
  TO authenticated
  USING ((SELECT public.is_admin()) OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor'))
  WITH CHECK ((SELECT public.is_admin()) OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor'));

DROP POLICY IF EXISTS "Sellers ven alertas de terreno de sus comercios" ON public.order_field_alerts;
CREATE POLICY "Sellers ven alertas de terreno de sus comercios"
  ON public.order_field_alerts
  FOR SELECT
  TO authenticated
  USING (
    (SELECT public.is_admin())
    OR 'all' = ANY ((SELECT public.get_my_comercio_tokens())::text[])
    OR LOWER(COALESCE(order_field_alerts.comercio, '')) = ANY ((SELECT public.get_my_comercio_tokens())::text[])
  );

GRANT ALL ON public.order_field_alerts TO postgres, service_role;
GRANT SELECT ON public.order_field_alerts TO authenticated;

-- Publicar en Supabase Realtime para refresco en vivo en Admin y Portal Seller
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'order_field_alerts'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.order_field_alerts;
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'No se pudo agregar order_field_alerts a supabase_realtime: %', SQLERRM;
END $$;

-- =========================================================================================
-- 2. COLUMNAS RESUMEN EN public.orders PARA LECTURA O(1) Y REALTIME
-- =========================================================================================
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS picker_alert_active BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS picker_alert_status TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_type TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_summary TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_skus JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS picker_alert_notes TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_by TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS picker_alert_response TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_response_by TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_response_role TEXT,
  ADD COLUMN IF NOT EXISTS picker_alert_response_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS picker_alert_id UUID;

CREATE INDEX IF NOT EXISTS idx_orders_picker_alert_active
  ON public.orders (estado_wms, picker_alert_at DESC)
  WHERE picker_alert_active = TRUE;

COMMENT ON COLUMN public.orders.picker_alert_active IS
  'TRUE cuando el pedido tiene una alerta en terreno activa reportada desde Picker (ej. sin stock verificado físicamente en bodega).';
COMMENT ON COLUMN public.orders.picker_alert_status IS
  'Estado de la alerta en terreno: abierta, respondida o resuelta.';
COMMENT ON COLUMN public.orders.picker_alert_skus IS
  'JSONB con el detalle de SKUs afectados reportados en terreno (sku, name, ordered_qty, found_qty, missing_qty, issue_type, issue_label, note).';

-- =========================================================================================
-- 3. ACTUALIZAR TRIGGER DE PROTECCIÓN DE COLUMNAS SENSIBLES EN public.orders
--    (Preserva TODAS las columnas existentes + blinda picker_alert_* contra edición cruda)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.protect_orders_sensitive_columns_on_client_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_role text;
BEGIN
  -- Bypass controlado exclusivamente para transacciones internas de RPCs SECURITY DEFINER
  IF COALESCE(current_setting('app.bypass_field_alert_protect', true), '') = 'true' THEN
    RETURN NEW;
  END IF;

  IF COALESCE(auth.role(), '') = 'authenticated' AND auth.uid() IS NOT NULL THEN
    SELECT role INTO v_role FROM public.profiles WHERE id = auth.uid();

    IF COALESCE(v_role, '') NOT IN ('admin', 'operario', 'picker', 'supervisor') AND NOT public.is_admin() THEN
      NEW.merchant_id := OLD.merchant_id;
      NEW.comercio := OLD.comercio;
      NEW.created_at := OLD.created_at;
      NEW.external_order_number := OLD.external_order_number;
      NEW.external_platform := OLD.external_platform;
      NEW.origen := OLD.origen;

      NEW.payment_status := OLD.payment_status;
      NEW.estado_wms := OLD.estado_wms;
      NEW.status := OLD.status;
      NEW.shipping_method := OLD.shipping_method;
      NEW.stock_descontado := OLD.stock_descontado;
      NEW.stock_descontado_at := OLD.stock_descontado_at;
      NEW.sucursal_pickeo := OLD.sucursal_pickeo;
      NEW.agenda := OLD.agenda;
      NEW.operador := OLD.operador;
      NEW.courier := OLD.courier;
      NEW.categoria_entrega := OLD.categoria_entrega;
      NEW.fecha_procesamiento := OLD.fecha_procesamiento;
      NEW.periodo_facturacion := OLD.periodo_facturacion;

      NEW.tracking_number := OLD.tracking_number;
      NEW.tracking_url := OLD.tracking_url;
      NEW.label_url := OLD.label_url;
      NEW.label_base64 := OLD.label_base64;
      NEW.enviame_delivery_id := OLD.enviame_delivery_id;
      NEW.enviame_status := OLD.enviame_status;
      NEW.optiroute_id := OLD.optiroute_id;
      NEW.optiroute_status := OLD.optiroute_status;
      NEW.raw_optiroute_data := OLD.raw_optiroute_data;
      NEW.estado_ruta_optiroute := OLD.estado_ruta_optiroute;
      NEW.lightdata_status := OLD.lightdata_status;
      NEW.raw_lightdata_data := OLD.raw_lightdata_data;
      NEW.woodelivery_status := OLD.woodelivery_status;
      NEW.raw_woodelivery_data := OLD.raw_woodelivery_data;
      NEW.bluex_status := OLD.bluex_status;
      NEW.raw_bluex_data := OLD.raw_bluex_data;
      NEW.starken_status := OLD.starken_status;
      NEW.raw_starken_data := OLD.raw_starken_data;

      NEW.picker_status := OLD.picker_status;
      NEW.picker_operator := OLD.picker_operator;
      NEW.picker_scanned_label := OLD.picker_scanned_label;
      NEW.picker_last_synced_at := OLD.picker_last_synced_at;
      NEW.picker_location_info := OLD.picker_location_info;
      NEW.picker_history_snapshot := OLD.picker_history_snapshot;

      -- Blindar columnas de alerta en terreno (mutables solo vía RPC respond_order_field_alert)
      NEW.picker_alert_active := OLD.picker_alert_active;
      NEW.picker_alert_status := OLD.picker_alert_status;
      NEW.picker_alert_type := OLD.picker_alert_type;
      NEW.picker_alert_summary := OLD.picker_alert_summary;
      NEW.picker_alert_skus := OLD.picker_alert_skus;
      NEW.picker_alert_notes := OLD.picker_alert_notes;
      NEW.picker_alert_by := OLD.picker_alert_by;
      NEW.picker_alert_at := OLD.picker_alert_at;
      NEW.picker_alert_response := OLD.picker_alert_response;
      NEW.picker_alert_response_by := OLD.picker_alert_response_by;
      NEW.picker_alert_response_role := OLD.picker_alert_response_role;
      NEW.picker_alert_response_at := OLD.picker_alert_response_at;
      NEW.picker_alert_id := OLD.picker_alert_id;

      NEW.shopify_fulfillment_id := OLD.shopify_fulfillment_id;
      NEW.shopify_fulfillment_status := OLD.shopify_fulfillment_status;
      NEW.shopify_sync_last_error := OLD.shopify_sync_last_error;
      NEW.shopify_order_status := OLD.shopify_order_status;
      NEW.shopify_fulfillment_order_id := OLD.shopify_fulfillment_order_id;
      NEW.shopify_status_updated_at := OLD.shopify_status_updated_at;
      NEW.parent_order_id := OLD.parent_order_id;
      NEW.is_split := OLD.is_split;
      NEW.split_sequence := OLD.split_sequence;
      NEW.split_reason := OLD.split_reason;
      NEW.has_picking_request := OLD.has_picking_request;
      NEW.picking_request_status := OLD.picking_request_status;
      NEW.admin_notes := OLD.admin_notes;
      NEW.transport_status_normalized := OLD.transport_status_normalized;
      NEW.dispatched_at := OLD.dispatched_at;
      NEW.delivered_at := OLD.delivered_at;
      NEW.closed_at := OLD.closed_at;
      NEW.closed_by_automation := OLD.closed_by_automation;
      NEW.tracking_history := OLD.tracking_history;
      NEW.closed_snapshot := OLD.closed_snapshot;
      NEW.consolidated_into_order_id := OLD.consolidated_into_order_id;
      NEW.is_consolidated := OLD.is_consolidated;
      NEW.hold_reason := OLD.hold_reason;
      NEW.ready_for_pickup_at := OLD.ready_for_pickup_at;

      NEW.raw_shopify_data := public.merge_client_allowed_order_raw_data(OLD.raw_shopify_data, NEW.raw_shopify_data);
      NEW.raw_woocommerce_data := public.merge_client_allowed_order_raw_data(OLD.raw_woocommerce_data, NEW.raw_woocommerce_data);
      NEW.raw_falabella_data := public.merge_client_allowed_order_raw_data(OLD.raw_falabella_data, NEW.raw_falabella_data);
      NEW.raw_paris_data := public.merge_client_allowed_order_raw_data(OLD.raw_paris_data, NEW.raw_paris_data);
      NEW.raw_ripley_data := public.merge_client_allowed_order_raw_data(OLD.raw_ripley_data, NEW.raw_ripley_data);
      NEW.raw_jumpseller_data := public.merge_client_allowed_order_raw_data(OLD.raw_jumpseller_data, NEW.raw_jumpseller_data);
      NEW.raw_tiendanube_data := public.merge_client_allowed_order_raw_data(OLD.raw_tiendanube_data, NEW.raw_tiendanube_data);
      NEW.raw_meli_data := public.merge_client_allowed_order_raw_data(OLD.raw_meli_data, NEW.raw_meli_data);
      NEW.raw_walmart_data := public.merge_client_allowed_order_raw_data(OLD.raw_walmart_data, NEW.raw_walmart_data);
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- =========================================================================================
-- 4. ACTUALIZAR POLÍTICAS RLS EN orders Y order_items:
--    Habilitar edición directa por Seller cuando el pedido tiene una Alerta en Terreno activa
--    (manteniendo InitPlan optimization y bloqueo total a observers y cross-commerce)
-- =========================================================================================
DROP POLICY IF EXISTS "Clientes pueden editar sus pedidos en procesamiento" ON public.orders;
CREATE POLICY "Clientes pueden editar sus pedidos en procesamiento" ON public.orders
  FOR UPDATE
  TO authenticated
  USING (
    (
      LOWER(TRIM(COALESCE(estado_wms, 'en procesamiento'))) = 'en procesamiento'
      OR (
        COALESCE(picker_alert_active, FALSE) = TRUE
        AND LOWER(TRIM(COALESCE(estado_wms, ''))) IN ('en preparación', 'en preparacion', 'incidencia')
      )
    )
    AND LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND (
      public.check_user_commerce(comercio)
      OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
    )
  )
  WITH CHECK (
    (
      LOWER(TRIM(COALESCE(estado_wms, 'en procesamiento'))) = 'en procesamiento'
      OR (
        COALESCE(picker_alert_active, FALSE) = TRUE
        AND LOWER(TRIM(COALESCE(estado_wms, ''))) IN ('en preparación', 'en preparacion', 'incidencia')
      )
    )
    AND LOWER(TRIM(COALESCE((SELECT public.get_my_role()), ''))) <> 'observer'
    AND (
      public.check_user_commerce(comercio)
      OR (SELECT public.get_my_role()) IN ('admin', 'operario', 'supervisor')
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
        AND (
          LOWER(TRIM(COALESCE(orders.estado_wms, 'en procesamiento'))) = 'en procesamiento'
          OR (
            COALESCE(orders.picker_alert_active, FALSE) = TRUE
            AND LOWER(TRIM(COALESCE(orders.estado_wms, ''))) IN ('en preparación', 'en preparacion', 'incidencia')
          )
        )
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
        AND (
          LOWER(TRIM(COALESCE(orders.estado_wms, 'en procesamiento'))) = 'en procesamiento'
          OR (
            COALESCE(orders.picker_alert_active, FALSE) = TRUE
            AND LOWER(TRIM(COALESCE(orders.estado_wms, ''))) IN ('en preparación', 'en preparacion', 'incidencia')
          )
        )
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

-- =========================================================================================
-- 5. RPC 1: report_picker_field_alert (Llamado en tiempo real desde Picker Desktop/Mobile)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.report_picker_field_alert(
  p_external_order_numbers TEXT[],
  p_comercio TEXT DEFAULT NULL,
  p_sucursal TEXT DEFAULT NULL,
  p_alert_type TEXT DEFAULT 'sin_stock_terreno',
  p_reason_label TEXT DEFAULT 'Sin stock verificado en terreno',
  p_affected_skus JSONB DEFAULT '[]'::jsonb,
  p_picker_operator TEXT DEFAULT NULL,
  p_picker_notes TEXT DEFAULT NULL,
  p_mark_zero_stock_skus TEXT[] DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_nums TEXT[];
  v_order public.orders%ROWTYPE;
  v_sibling_ids UUID[];
  v_target_order_ids UUID[];
  v_eff_alert_type TEXT;
  v_eff_reason TEXT;
  v_eff_skus JSONB;
  v_eff_operator TEXT;
  v_eff_notes TEXT;
  v_sku_summary TEXT;
  v_summary TEXT;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_existing_alert public.order_field_alerts%ROWTYPE;
  v_alert_id UUID;
  v_new_log_entry JSONB;
  v_push_body TEXT;
  v_zero_sku TEXT;
BEGIN
  IF p_external_order_numbers IS NULL OR array_length(p_external_order_numbers, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Número de pedido requerido');
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT UPPER(TRIM(ltrim(val, '#')))
    FROM unnest(p_external_order_numbers) AS val
    WHERE TRIM(COALESCE(val, '')) <> ''
  ) INTO v_clean_nums;

  IF v_clean_nums IS NULL OR array_length(v_clean_nums, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Número de pedido inválido');
  END IF;

  -- Resolver el pedido más probable en WMS (priorizando En preparación + comercio compatible + más reciente)
  SELECT o.*
  INTO v_order
  FROM public.orders o
  WHERE (
    UPPER(TRIM(COALESCE(o.external_order_number, ''))) = ANY(v_clean_nums)
    OR UPPER(TRIM(ltrim(COALESCE(o.external_order_number, ''), '#'))) = ANY(v_clean_nums)
    OR o.external_order_number = ANY(p_external_order_numbers)
  )
    AND COALESCE(o.estado_wms, '') NOT IN ('Cancelado', 'Archivado', 'Entregado')
  ORDER BY
    CASE WHEN COALESCE(o.estado_wms, '') = 'En preparación' THEN 0 ELSE 1 END,
    CASE
      WHEN NULLIF(TRIM(COALESCE(p_comercio, '')), '') IS NOT NULL
        AND LOWER(TRIM(COALESCE(o.comercio, ''))) = LOWER(TRIM(p_comercio))
      THEN 0
      ELSE 1
    END,
    o.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido no encontrado en WMS');
  END IF;

  -- Normalizar tipo y etiquetas
  v_eff_alert_type := LOWER(TRIM(COALESCE(p_alert_type, 'sin_stock_terreno')));
  IF v_eff_alert_type NOT IN ('sin_stock_terreno', 'stock_parcial', 'producto_danado', 'sku_incorrecto', 'ubicacion_vacia', 'otro') THEN
    v_eff_alert_type := 'sin_stock_terreno';
  END IF;

  v_eff_reason := COALESCE(NULLIF(TRIM(COALESCE(p_reason_label, '')), ''), CASE v_eff_alert_type
    WHEN 'sin_stock_terreno' THEN 'Sin stock verificado en terreno'
    WHEN 'stock_parcial' THEN 'Stock parcial verificado en terreno'
    WHEN 'producto_danado' THEN 'Producto dañado / defectuoso'
    WHEN 'sku_incorrecto' THEN 'SKU / Variante no coincide'
    WHEN 'ubicacion_vacia' THEN 'No encontrado en ubicación física'
    ELSE 'Problema verificado en terreno'
  END);

  v_eff_skus := CASE
    WHEN p_affected_skus IS NOT NULL AND jsonb_typeof(p_affected_skus) = 'array' THEN p_affected_skus
    ELSE '[]'::jsonb
  END;

  v_eff_operator := COALESCE(NULLIF(TRIM(COALESCE(p_picker_operator, '')), ''), 'Operario Picker');
  v_eff_notes := NULLIF(TRIM(COALESCE(p_picker_notes, '')), '');

  -- Construir resumen legible con los SKUs afectados
  SELECT string_agg(
    COALESCE(NULLIF(TRIM(elem->>'sku'), ''), 'SKU') ||
    CASE
      WHEN (elem ? 'found_qty') AND (elem ? 'ordered_qty') THEN
        ' (' || COALESCE(elem->>'found_qty', '0') || '/' || COALESCE(elem->>'ordered_qty', '1') || ')'
      ELSE ''
    END,
    ', '
  )
  INTO v_sku_summary
  FROM jsonb_array_elements(v_eff_skus) AS elem;

  v_summary := v_eff_reason || CASE WHEN COALESCE(v_sku_summary, '') <> '' THEN ': ' || v_sku_summary ELSE '' END;

  v_new_log_entry := jsonb_build_object(
    'id', gen_random_uuid()::text,
    'actor_role', 'picker',
    'actor_name', v_eff_operator,
    'actor_email', NULL,
    'action_type', 'reported',
    'action_label', v_eff_reason,
    'message', COALESCE(v_eff_notes, v_summary),
    'affected_skus', v_eff_skus,
    'created_at', v_now
  );

  -- Buscar si ya existe una alerta activa (abierta o respondida) para este pedido
  SELECT *
  INTO v_existing_alert
  FROM public.order_field_alerts
  WHERE order_id = v_order.id
    AND status IN ('abierta', 'respondida')
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    v_alert_id := v_existing_alert.id;
    UPDATE public.order_field_alerts
    SET
      status = 'abierta',
      alert_type = v_eff_alert_type,
      reason_label = v_eff_reason,
      affected_skus = v_eff_skus,
      picker_operator = v_eff_operator,
      picker_notes = COALESCE(v_eff_notes, picker_notes),
      sucursal = COALESCE(NULLIF(TRIM(COALESCE(p_sucursal, '')), ''), sucursal, v_order.sucursal_pickeo),
      responses = COALESCE(responses, '[]'::jsonb) || jsonb_build_array(v_new_log_entry),
      updated_at = v_now
    WHERE id = v_alert_id;
  ELSE
    INSERT INTO public.order_field_alerts (
      order_id,
      external_order_number,
      comercio,
      sucursal,
      status,
      alert_type,
      reason_label,
      affected_skus,
      picker_operator,
      picker_notes,
      responses,
      created_at,
      updated_at
    ) VALUES (
      v_order.id,
      COALESCE(v_order.external_order_number, v_order.id::text),
      v_order.comercio,
      COALESCE(NULLIF(TRIM(COALESCE(p_sucursal, '')), ''), v_order.sucursal_pickeo),
      'abierta',
      v_eff_alert_type,
      v_eff_reason,
      v_eff_skus,
      v_eff_operator,
      v_eff_notes,
      jsonb_build_array(v_new_log_entry),
      v_now,
      v_now
    )
    RETURNING id INTO v_alert_id;
  END IF;

  -- Incluir posibles hermanos consolidados si es pedido principal
  SELECT ARRAY(
    SELECT id FROM public.orders WHERE consolidated_into_order_id = v_order.id
  ) INTO v_sibling_ids;

  v_target_order_ids := ARRAY[v_order.id] || COALESCE(v_sibling_ids, ARRAY[]::uuid[]);

  PERFORM set_config('app.bypass_field_alert_protect', 'true', true);

  -- Actualizar columnas resumen en public.orders SIN alterar estado_wms (mantiene En preparación)
  UPDATE public.orders
  SET
    picker_alert_active = TRUE,
    picker_alert_status = 'abierta',
    picker_alert_type = v_eff_alert_type,
    picker_alert_summary = LEFT(v_summary, 400),
    picker_alert_skus = v_eff_skus,
    picker_alert_notes = v_eff_notes,
    picker_alert_by = v_eff_operator,
    picker_alert_at = v_now,
    picker_alert_id = v_alert_id,
    picker_status = 'Alerta Stock (Terreno)',
    picker_operator = COALESCE(NULLIF(v_eff_operator, ''), picker_operator),
    picker_last_synced_at = v_now
  WHERE id = ANY(v_target_order_ids);

  -- Opcional: Marcar ubicaciones físicas de SKUs indicados en 0 stock en esa bodega
  IF p_mark_zero_stock_skus IS NOT NULL AND array_length(p_mark_zero_stock_skus, 1) > 0 THEN
    FOREACH v_zero_sku IN ARRAY p_mark_zero_stock_skus LOOP
      IF TRIM(COALESCE(v_zero_sku, '')) <> '' THEN
        UPDATE public.product_locations
        SET is_zero_stock = TRUE,
            stock = 0,
            updated_at = v_now
        WHERE UPPER(TRIM(COALESCE(sku, ''))) = UPPER(TRIM(v_zero_sku))
          AND (
            NULLIF(TRIM(COALESCE(v_order.comercio, '')), '') IS NULL
            OR LOWER(TRIM(COALESCE(comercio, ''))) = LOWER(TRIM(v_order.comercio))
          )
          AND (
            NULLIF(TRIM(COALESCE(p_sucursal, v_order.sucursal_pickeo, '')), '') IS NULL
            OR LOWER(COALESCE(bodega_nombre, '')) LIKE '%' || LOWER(
              CASE
                WHEN LOWER(COALESCE(p_sucursal, v_order.sucursal_pickeo, '')) LIKE '%ñuñoa%' OR LOWER(COALESCE(p_sucursal, v_order.sucursal_pickeo, '')) LIKE '%nunoa%' THEN 'ñuñoa'
                WHEN LOWER(COALESCE(p_sucursal, v_order.sucursal_pickeo, '')) LIKE '%reina%' THEN 'reina'
                WHEN LOWER(COALESCE(p_sucursal, v_order.sucursal_pickeo, '')) LIKE '%recoleta%' THEN 'recoleta'
                ELSE TRIM(COALESCE(p_sucursal, v_order.sucursal_pickeo, ''))
              END
            ) || '%'
          );
      END IF;
    END LOOP;
  END IF;

  -- Auditoría del pedido
  INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
  VALUES (
    v_order.id,
    NULL,
    v_eff_operator,
    'Alerta en Terreno desde Picker (' || v_eff_reason || ')',
    jsonb_build_object(
      'alert_id', v_alert_id,
      'alert_type', v_eff_alert_type,
      'reason_label', v_eff_reason,
      'affected_skus', v_eff_skus,
      'picker_operator', v_eff_operator,
      'picker_notes', v_eff_notes,
      'sucursal', COALESCE(NULLIF(TRIM(COALESCE(p_sucursal, '')), ''), v_order.sucursal_pickeo)
    )
  );

  -- Web Push automático a Admins y Sellers del comercio (no bloquea transacción si falla)
  v_push_body := LEFT(
    COALESCE(v_order.comercio, 'Comercio') || ' · ' || v_summary ||
    CASE WHEN v_eff_notes IS NOT NULL THEN ' — "' || v_eff_notes || '"' ELSE '' END,
    240
  );

  -- 1. Push a Administradores
  PERFORM public.dispatch_web_push_async(jsonb_build_object(
    'role', 'admin',
    'category', 'stock',
    'title', '🚨 Alerta en Terreno · #' || COALESCE(v_order.external_order_number, LEFT(v_order.id::text, 8)),
    'body', v_push_body,
    'url', '/admin/pedidos/' || v_order.id::text,
    'tag', 'field-alert-' || v_order.id::text,
    'requireInteraction', true,
    'renotify', true
  ));

  -- 2. Push a Sellers del comercio afectado
  IF NULLIF(TRIM(COALESCE(v_order.comercio, '')), '') IS NOT NULL
     AND LOWER(TRIM(v_order.comercio)) <> 'no asignado' THEN
    PERFORM public.dispatch_web_push_async(jsonb_build_object(
      'comercio', v_order.comercio,
      'category', 'stock',
      'title', '🚨 Problema en Bodega · Pedido #' || COALESCE(v_order.external_order_number, LEFT(v_order.id::text, 8)),
      'body', LEFT(v_summary || '. Ingresa al WMS para responder o modificar el pedido.', 240),
      'url', '/panel/pedidos/' || v_order.id::text,
      'tag', 'field-alert-' || v_order.id::text,
      'requireInteraction', true,
      'renotify', true
    ));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'alert_id', v_alert_id,
    'order_id', v_order.id,
    'external_order_number', v_order.external_order_number,
    'comercio', v_order.comercio,
    'status', 'abierta',
    'summary', v_summary
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.report_picker_field_alert(
  TEXT[], TEXT, TEXT, TEXT, TEXT, JSONB, TEXT, TEXT, TEXT[]
) TO anon, authenticated, service_role;

-- =========================================================================================
-- 6. RPC 2: respond_order_field_alert (Respuesta, modificación o resolución por Admin/Seller)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.respond_order_field_alert(
  p_order_id UUID,
  p_action_type TEXT DEFAULT 'instruction',
  p_action_label TEXT DEFAULT 'Respuesta registrada',
  p_message TEXT DEFAULT '',
  p_resolve BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_profile RECORD;
  v_is_admin BOOLEAN := FALSE;
  v_actor_role TEXT := 'seller';
  v_actor_name TEXT := 'Usuario';
  v_actor_email TEXT := NULL;
  v_order public.orders%ROWTYPE;
  v_alert public.order_field_alerts%ROWTYPE;
  v_alert_id UUID;
  v_new_status TEXT;
  v_new_active BOOLEAN;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_clean_msg TEXT := TRIM(COALESCE(p_message, ''));
  v_clean_label TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_action_label, '')), ''), 'Respuesta registrada');
  v_clean_type TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_action_type, '')), ''), 'instruction');
  v_entry JSONB;
  v_sibling_ids UUID[];
  v_target_order_ids UUID[];
  v_response_preview TEXT;
BEGIN
  IF p_order_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'order_id requerido');
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Pedido no encontrado');
  END IF;

  -- Validar permisos del invocador
  IF COALESCE(current_setting('request.jwt.claim.role', true), '') = 'service_role'
     OR current_user IN ('postgres', 'service_role') THEN
    v_is_admin := TRUE;
    v_actor_role := 'admin';
    v_actor_name := 'Sistema WMS';
  ELSE
    IF v_uid IS NULL THEN
      RAISE EXCEPTION 'No autenticado';
    END IF;

    SELECT role, full_name, company_name, email, comercio
    INTO v_profile
    FROM public.profiles
    WHERE id = v_uid;

    IF LOWER(TRIM(COALESCE(v_profile.role, ''))) = 'observer' THEN
      RAISE EXCEPTION 'Acceso denegado: el perfil Observador es solo lectura.';
    END IF;

    v_is_admin := public.is_admin() OR LOWER(TRIM(COALESCE(v_profile.role, ''))) IN ('admin', 'operario', 'supervisor');
    IF NOT v_is_admin AND NOT public.check_user_commerce(v_order.comercio) THEN
      RAISE EXCEPTION 'Acceso denegado: este pedido no pertenece a tu comercio.';
    END IF;

    v_actor_role := CASE WHEN v_is_admin THEN 'admin' ELSE 'seller' END;
    v_actor_email := v_profile.email;
    v_actor_name := COALESCE(
      NULLIF(TRIM(COALESCE(v_profile.full_name, '')), ''),
      NULLIF(TRIM(COALESCE(v_profile.company_name, '')), ''),
      NULLIF(TRIM(COALESCE(v_profile.email, '')), ''),
      CASE WHEN v_is_admin THEN 'Admin Stocka' ELSE COALESCE(v_order.comercio, 'Seller') END
    );
  END IF;

  -- Buscar última alerta del pedido
  SELECT *
  INTO v_alert
  FROM public.order_field_alerts
  WHERE order_id = v_order.id
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    -- Crear registro sintético si el pedido tenía solo el flag en orders
    INSERT INTO public.order_field_alerts (
      order_id, external_order_number, comercio, sucursal, status,
      alert_type, reason_label, affected_skus, picker_operator, picker_notes, responses
    ) VALUES (
      v_order.id,
      COALESCE(v_order.external_order_number, v_order.id::text),
      v_order.comercio,
      v_order.sucursal_pickeo,
      COALESCE(v_order.picker_alert_status, 'abierta'),
      COALESCE(v_order.picker_alert_type, 'sin_stock_terreno'),
      COALESCE(v_order.picker_alert_summary, 'Alerta en terreno'),
      COALESCE(v_order.picker_alert_skus, '[]'::jsonb),
      v_order.picker_alert_by,
      v_order.picker_alert_notes,
      '[]'::jsonb
    )
    RETURNING * INTO v_alert;
  END IF;

  v_alert_id := v_alert.id;

  IF v_clean_type = 'reopen' THEN
    v_new_status := 'abierta';
    v_new_active := TRUE;
  ELSIF p_resolve IS TRUE THEN
    v_new_status := 'resuelta';
    v_new_active := FALSE;
  ELSE
    v_new_status := 'respondida';
    v_new_active := TRUE;
  END IF;

  v_entry := jsonb_build_object(
    'id', gen_random_uuid()::text,
    'actor_role', v_actor_role,
    'actor_name', v_actor_name,
    'actor_email', v_actor_email,
    'action_type', v_clean_type,
    'action_label', v_clean_label,
    'message', v_clean_msg,
    'created_at', v_now
  );

  v_response_preview := CASE
    WHEN v_clean_msg <> '' THEN v_clean_label || ': ' || v_clean_msg
    ELSE v_clean_label
  END;

  UPDATE public.order_field_alerts
  SET
    status = v_new_status,
    responses = COALESCE(responses, '[]'::jsonb) || jsonb_build_array(v_entry),
    last_response_by = v_actor_name,
    last_response_role = v_actor_role,
    last_response_at = v_now,
    resolved_by = CASE WHEN p_resolve IS TRUE THEN v_actor_name WHEN v_clean_type = 'reopen' THEN NULL ELSE resolved_by END,
    resolved_at = CASE WHEN p_resolve IS TRUE THEN v_now WHEN v_clean_type = 'reopen' THEN NULL ELSE resolved_at END,
    resolution_summary = CASE WHEN p_resolve IS TRUE THEN LEFT(v_response_preview, 400) WHEN v_clean_type = 'reopen' THEN NULL ELSE resolution_summary END,
    updated_at = v_now
  WHERE id = v_alert_id
  RETURNING * INTO v_alert;

  SELECT ARRAY(
    SELECT id FROM public.orders WHERE consolidated_into_order_id = v_order.id
  ) INTO v_sibling_ids;
  v_target_order_ids := ARRAY[v_order.id] || COALESCE(v_sibling_ids, ARRAY[]::uuid[]);

  PERFORM set_config('app.bypass_field_alert_protect', 'true', true);

  UPDATE public.orders
  SET
    picker_alert_active = v_new_active,
    picker_alert_status = v_new_status,
    picker_alert_id = v_alert_id,
    picker_alert_response = LEFT(v_response_preview, 500),
    picker_alert_response_by = v_actor_name,
    picker_alert_response_role = v_actor_role,
    picker_alert_response_at = v_now,
    picker_status = CASE
      WHEN p_resolve IS TRUE THEN 'EN PREPARACIÓN'
      WHEN v_clean_type = 'reopen' THEN 'Alerta Stock (Terreno)'
      ELSE 'Alerta Respondida (WMS)'
    END
  WHERE id = ANY(v_target_order_ids);

  -- Auditoría
  INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
  VALUES (
    v_order.id,
    v_uid,
    COALESCE(v_actor_email, v_actor_name),
    CASE
      WHEN p_resolve IS TRUE THEN 'Alerta en Terreno Resuelta'
      WHEN v_clean_type = 'items_modified' THEN 'Alerta en Terreno — Pedido Modificado (' || v_actor_role || ')'
      WHEN v_clean_type = 'reopen' THEN 'Alerta en Terreno Reabierta'
      ELSE 'Respuesta a Alerta en Terreno (' || v_actor_role || ')'
    END,
    jsonb_build_object(
      'alert_id', v_alert_id,
      'action_type', v_clean_type,
      'action_label', v_clean_label,
      'message', v_clean_msg,
      'resolved', p_resolve,
      'actor_role', v_actor_role,
      'actor_name', v_actor_name
    )
  );

  -- Push a la contraparte
  IF v_actor_role = 'seller' THEN
    PERFORM public.dispatch_web_push_async(jsonb_build_object(
      'role', 'admin',
      'exclude_user_id', v_uid,
      'category', 'stock',
      'title', '💬 Seller respondió Alerta · #' || COALESCE(v_order.external_order_number, LEFT(v_order.id::text, 8)),
      'body', LEFT(COALESCE(v_order.comercio, 'Seller') || ' · ' || v_response_preview, 240),
      'url', '/admin/pedidos/' || v_order.id::text,
      'tag', 'field-alert-resp-' || v_order.id::text,
      'requireInteraction', true,
      'renotify', true
    ));
  ELSIF NULLIF(TRIM(COALESCE(v_order.comercio, '')), '') IS NOT NULL
        AND LOWER(TRIM(v_order.comercio)) <> 'no asignado' THEN
    PERFORM public.dispatch_web_push_async(jsonb_build_object(
      'comercio', v_order.comercio,
      'exclude_user_id', v_uid,
      'category', 'stock',
      'title', CASE WHEN p_resolve IS TRUE THEN '✅ Alerta Resuelta · #' ELSE '💬 Respuesta Stocka · #' END || COALESCE(v_order.external_order_number, LEFT(v_order.id::text, 8)),
      'body', LEFT(v_response_preview, 240),
      'url', '/panel/pedidos/' || v_order.id::text,
      'tag', 'field-alert-resp-' || v_order.id::text,
      'renotify', true
    ));
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'alert', to_jsonb(v_alert),
    'picker_alert_active', v_new_active,
    'picker_alert_status', v_new_status,
    'picker_alert_response', LEFT(v_response_preview, 500),
    'picker_alert_response_by', v_actor_name,
    'picker_alert_response_role', v_actor_role,
    'picker_alert_response_at', v_now
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.respond_order_field_alert(
  UUID, TEXT, TEXT, TEXT, BOOLEAN
) TO authenticated, service_role;

-- =========================================================================================
-- 7. RPC 3: get_order_field_alert_for_picker (Lectura segura desde Picker Desktop/Mobile)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.get_order_field_alert_for_picker(
  p_external_order_numbers TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_nums TEXT[];
  v_alert public.order_field_alerts%ROWTYPE;
BEGIN
  IF p_external_order_numbers IS NULL OR array_length(p_external_order_numbers, 1) IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT UPPER(TRIM(ltrim(val, '#')))
    FROM unnest(p_external_order_numbers) AS val
    WHERE TRIM(COALESCE(val, '')) <> ''
  ) INTO v_clean_nums;

  SELECT a.*
  INTO v_alert
  FROM public.order_field_alerts a
  WHERE UPPER(TRIM(ltrim(COALESCE(a.external_order_number, ''), '#'))) = ANY(v_clean_nums)
     OR a.external_order_number = ANY(p_external_order_numbers)
  ORDER BY
    CASE WHEN a.status IN ('abierta', 'respondida') THEN 0 ELSE 1 END,
    a.updated_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN to_jsonb(v_alert);
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_order_field_alert_for_picker(TEXT[]) TO anon, authenticated, service_role;

-- =========================================================================================
-- 8. RPC 4: resolve_picker_field_alert_from_picker (Operario confirma recepción de respuesta y reanuda)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.resolve_picker_field_alert_from_picker(
  p_external_order_numbers TEXT[],
  p_picker_operator TEXT DEFAULT NULL,
  p_note TEXT DEFAULT 'Operario confirmó instrucción desde Picker y reanudó preparación'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_nums TEXT[];
  v_order public.orders%ROWTYPE;
  v_alert public.order_field_alerts%ROWTYPE;
  v_now TIMESTAMPTZ := timezone('utc'::text, now());
  v_op TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_picker_operator, '')), ''), 'Operario Picker');
  v_note TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_note, '')), ''), 'Operario confirmó instrucción y reanudó preparación');
  v_entry JSONB;
  v_sibling_ids UUID[];
  v_target_order_ids UUID[];
BEGIN
  IF p_external_order_numbers IS NULL OR array_length(p_external_order_numbers, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Número de pedido requerido');
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT UPPER(TRIM(ltrim(val, '#')))
    FROM unnest(p_external_order_numbers) AS val
    WHERE TRIM(COALESCE(val, '')) <> ''
  ) INTO v_clean_nums;

  SELECT o.*
  INTO v_order
  FROM public.orders o
  WHERE (
    UPPER(TRIM(ltrim(COALESCE(o.external_order_number, ''), '#'))) = ANY(v_clean_nums)
    OR o.external_order_number = ANY(p_external_order_numbers)
  )
    AND o.picker_alert_active = TRUE
  ORDER BY o.picker_alert_at DESC NULLS LAST, o.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', true, 'skipped', true);
  END IF;

  v_entry := jsonb_build_object(
    'id', gen_random_uuid()::text,
    'actor_role', 'picker',
    'actor_name', v_op,
    'actor_email', NULL,
    'action_type', 'resolved',
    'action_label', 'Reanudado en Picker',
    'message', v_note,
    'created_at', v_now
  );

  SELECT * INTO v_alert
  FROM public.order_field_alerts
  WHERE order_id = v_order.id
    AND status IN ('abierta', 'respondida')
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    UPDATE public.order_field_alerts
    SET
      status = 'resuelta',
      responses = COALESCE(responses, '[]'::jsonb) || jsonb_build_array(v_entry),
      resolved_by = v_op,
      resolved_at = v_now,
      resolution_summary = LEFT(v_note, 400),
      updated_at = v_now
    WHERE id = v_alert.id;
  END IF;

  SELECT ARRAY(
    SELECT id FROM public.orders WHERE consolidated_into_order_id = v_order.id
  ) INTO v_sibling_ids;
  v_target_order_ids := ARRAY[v_order.id] || COALESCE(v_sibling_ids, ARRAY[]::uuid[]);

  PERFORM set_config('app.bypass_field_alert_protect', 'true', true);

  UPDATE public.orders
  SET
    picker_alert_active = FALSE,
    picker_alert_status = 'resuelta',
    picker_status = CASE WHEN estado_wms = 'En preparación' THEN 'EN PREPARACIÓN' ELSE picker_status END,
    picker_last_synced_at = v_now
  WHERE id = ANY(v_target_order_ids);

  INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
  VALUES (
    v_order.id,
    NULL,
    v_op,
    'Alerta en Terreno Resuelta desde Picker',
    jsonb_build_object('alert_id', v_alert.id, 'operator', v_op, 'note', v_note)
  );

  RETURN jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'resuelta');
END;
$$;

GRANT EXECUTE ON FUNCTION public.resolve_picker_field_alert_from_picker(TEXT[], TEXT, TEXT) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';
