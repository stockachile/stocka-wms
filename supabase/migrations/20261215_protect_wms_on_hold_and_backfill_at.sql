-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: BLINDAJE DE COLUMNAS wms_on_hold* EN UPDATE CLIENTE + BACKFILL wms_on_hold_at
-- Complementa 20261120_orders_wms_on_hold.sql preservando el blindaje actual de
-- protect_orders_sensitive_columns_on_client_update() (incluyendo picker_alert_*) y
-- recargando el esquema de PostgREST.
-- Fecha: 2026-12-10
-- =========================================================================================

-- 1. Backfill de wms_on_hold_at desde JSONB raw_*_data cuando exista set_at válido
UPDATE public.orders
SET wms_on_hold_at = COALESCE(
  wms_on_hold_at,
  NULLIF(raw_shopify_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_woocommerce_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_meli_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_falabella_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_jumpseller_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_tiendanube_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_paris_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_ripley_data->'wms_on_hold'->>'set_at', '')::timestamptz,
  NULLIF(raw_walmart_data->'wms_on_hold'->>'set_at', '')::timestamptz
)
WHERE wms_on_hold = TRUE
  AND wms_on_hold_at IS NULL
  AND COALESCE(
    NULLIF(raw_shopify_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_woocommerce_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_meli_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_falabella_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_jumpseller_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_tiendanube_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_paris_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_ripley_data->'wms_on_hold'->>'set_at', ''),
    NULLIF(raw_walmart_data->'wms_on_hold'->>'set_at', '')
  ) IS NOT NULL;

-- 2. Actualizar protect_orders_sensitive_columns_on_client_update() preservando todas las
--    protecciones vigentes + blindando wms_on_hold* contra edición por clientes/sellers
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

      -- Blindar columnas de bloqueo operativo EN ESPERA (solo Admin/Operación)
      NEW.wms_on_hold := OLD.wms_on_hold;
      NEW.wms_on_hold_reason := OLD.wms_on_hold_reason;
      NEW.wms_on_hold_at := OLD.wms_on_hold_at;
      NEW.wms_on_hold_by := OLD.wms_on_hold_by;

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

-- 3. Recargar caché de esquema en PostgREST para exponer de inmediato las nuevas columnas
NOTIFY pgrst, 'reload schema';
