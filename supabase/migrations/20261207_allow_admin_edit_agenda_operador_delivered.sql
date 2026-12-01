-- =========================================================================================
-- Permitir a administradores editar AGENDA y OPERADOR en pedidos en estado 'Entregado'
-- =========================================================================================
-- 1. En enforce_delivered_immutability_and_auto_close():
--    - Mantiene congelados todos los campos operativos/logísticos, stock y closed_snapshot.
--    - Cuando la actualización la realiza un usuario autenticado con rol admin (public.is_admin()),
--      permite modificar `agenda` y `operador` (tanto cambio de valor como limpieza a NULL).
--    - Sincronizaciones automáticas en segundo plano (service_role / triggers sin auth.uid())
--      siguen sin poder sobreescribir `agenda` ni `operador` en pedidos ya cerrados.
-- 2. En handle_order_delivery_category_rules():
--    - En UPDATE de pedidos que YA estaban en categoría 'LOGÍSTICA INVERSA', no borra
--      automáticamente `agenda = 'RETIRO'` ni `operador = 'SUCURSAL ÑUÑOA'` si el admin
--      los asigna explícitamente (solo limpia al cambiar DESDE otra categoría hacia LI).
-- =========================================================================================

CREATE OR REPLACE FUNCTION public.enforce_delivered_immutability_and_auto_close()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_mkt JSONB;
  v_allow_snap_refresh BOOLEAN := (COALESCE(current_setting('app.refresh_closed_snapshot', true), 'false') = 'true');
BEGIN
  -- A. Inmutabilidad estricta si el pedido ya estaba cerrado en 'Entregado'
  IF TG_OP = 'UPDATE'
     AND OLD.estado_wms = 'Entregado'
     AND COALESCE(current_setting('app.allow_admin_reopen', true), 'false') <> 'true'
  THEN
    NEW.estado_wms := 'Entregado';
    NEW.status := OLD.status;
    NEW.tracking_number := COALESCE(OLD.tracking_number, NEW.tracking_number);
    NEW.tracking_url := COALESCE(OLD.tracking_url, NEW.tracking_url);
    NEW.courier := COALESCE(OLD.courier, NEW.courier);
    IF NOT public.is_admin() THEN
      NEW.operador := COALESCE(OLD.operador, NEW.operador);
      NEW.agenda := COALESCE(OLD.agenda, NEW.agenda);
    END IF;
    NEW.categoria_entrega := COALESCE(OLD.categoria_entrega, NEW.categoria_entrega);
    NEW.sucursal_pickeo := COALESCE(OLD.sucursal_pickeo, NEW.sucursal_pickeo);
    NEW.cantidad := OLD.cantidad;
    NEW.sku := OLD.sku;
    NEW.item := OLD.item;
    NEW.stock_descontado := COALESCE(OLD.stock_descontado, FALSE) OR COALESCE(NEW.stock_descontado, FALSE);
    NEW.stock_descontado_at := COALESCE(
      OLD.stock_descontado_at,
      CASE WHEN COALESCE(NEW.stock_descontado, FALSE) THEN COALESCE(NEW.stock_descontado_at, NOW()) ELSE NULL END
    );
    NEW.dispatched_at := COALESCE(OLD.dispatched_at, NEW.dispatched_at);
    NEW.delivered_at := COALESCE(OLD.delivered_at, NEW.delivered_at);
    NEW.closed_at := COALESCE(OLD.closed_at, NEW.closed_at);
    NEW.closed_by_automation := COALESCE(OLD.closed_by_automation, NEW.closed_by_automation);
    NEW.transport_status_normalized := 'ENTREGADO';
    NEW.tracking_history := COALESCE(OLD.tracking_history, NEW.tracking_history);

    IF OLD.closed_snapshot IS NOT NULL
       AND NOT v_allow_snap_refresh
       AND (NEW.picker_history_snapshot IS NOT DISTINCT FROM OLD.picker_history_snapshot)
    THEN
      NEW.closed_snapshot := OLD.closed_snapshot;
    END IF;

    RETURN NEW;
  END IF;

  -- B. Auto-transiciones por POS, Marketplace o Shopify Fulfillment
  IF COALESCE(NEW.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado') THEN
    v_mkt := public.extract_marketplace_or_pos_delivery(NEW);

    IF COALESCE((v_mkt->>'is_pos')::boolean, FALSE) IS TRUE
       AND public.is_automation_rule_enabled('auto-pos-sale-to-entregado') THEN
      PERFORM set_config('app.physical_carrier_transition', 'true', true);
      NEW.estado_wms := 'Entregado';
      NEW.status := 'entregado';
      NEW.transport_status_normalized := 'ENTREGADO';
      NEW.closed_by_automation := 'auto-pos-sale-to-entregado';
      NEW.delivered_at := COALESCE(NEW.delivered_at, (v_mkt->>'delivered_at')::timestamptz, NOW());
      NEW.closed_at := COALESCE(NEW.closed_at, NOW());

    ELSIF COALESCE((v_mkt->>'is_delivered')::boolean, FALSE) IS TRUE
       AND public.is_automation_rule_enabled('auto-marketplace-delivered-to-entregado') THEN
      PERFORM set_config('app.physical_carrier_transition', 'true', true);
      NEW.estado_wms := 'Entregado';
      NEW.status := 'entregado';
      NEW.transport_status_normalized := 'ENTREGADO';
      NEW.closed_by_automation := 'auto-marketplace-delivered-to-entregado';
      NEW.tracking_number := COALESCE(NULLIF(TRIM(NEW.tracking_number), ''), NULLIF(TRIM(v_mkt->>'tracking'), ''));
      NEW.courier := COALESCE(NULLIF(TRIM(NEW.courier), ''), NULLIF(TRIM(v_mkt->>'courier'), ''));
      NEW.delivered_at := COALESCE(NEW.delivered_at, (v_mkt->>'delivered_at')::timestamptz, NOW());
      NEW.closed_at := COALESCE(NEW.closed_at, NOW());

    ELSIF TG_OP = 'UPDATE'
       AND COALESCE((v_mkt->>'is_in_transit')::boolean, FALSE) IS TRUE
       AND UPPER(TRIM(COALESCE(NEW.categoria_entrega, ''))) <> 'RETIRO'
       AND COALESCE(NEW.estado_wms, 'En procesamiento') IN ('En procesamiento', 'En preparación', 'Pickeado')
       AND public.is_automation_rule_enabled('auto-transport-in-transit-to-despachado') THEN
      PERFORM set_config('app.physical_carrier_transition', 'true', true);
      PERFORM set_config('app.marketplace_in_transit_triggered', 'true', true);
      NEW.estado_wms := 'Despachado';
      NEW.status := 'despachado';
      NEW.transport_status_normalized := 'EN TRÁNSITO';
      NEW.dispatched_at := COALESCE(NEW.dispatched_at, NOW());
      NEW.closed_by_automation := 'auto-transport-in-transit-to-despachado';
      NEW.tracking_number := COALESCE(NULLIF(TRIM(NEW.tracking_number), ''), NULLIF(TRIM(v_mkt->>'tracking'), ''));
      NEW.courier := COALESCE(NULLIF(TRIM(NEW.courier), ''), NULLIF(TRIM(v_mkt->>'courier'), ''));
      NEW.tracking_history := public.append_order_tracking_checkpoint(
        NEW.tracking_history,
        COALESCE(v_mkt->>'status_text', 'En tránsito'),
        'EN TRÁNSITO',
        COALESCE(v_mkt->>'source', 'marketplace'),
        NOW()
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.handle_order_delivery_category_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  v_has_keyword BOOLEAN := false;
  v_keyword RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.categoria_entrega IN ('SHOP POINT (POS)', 'SHOP POINT', 'POS')
       OR NEW.origen IN ('Punto de Venta', 'POS', 'Shop Point', 'SHOP POINT (POS)')
       OR NEW.external_platform IN ('Punto de Venta', 'POS', 'Shop Point', 'SHOP POINT (POS)')
       OR NEW.agenda = 'COMPRA EN BODEGA'
       OR (NEW.external_order_number IS NOT NULL AND (NEW.external_order_number LIKE 'POS-%' OR NEW.external_order_number LIKE 'VTA-%'))
       OR (NEW.raw_shopify_data IS NOT NULL AND COALESCE((NEW.raw_shopify_data->>'is_pos_sale')::boolean, FALSE) IS TRUE) THEN
      NEW.categoria_entrega := 'SHOP POINT (POS)';
      IF NEW.agenda IS NULL OR NEW.agenda = '' OR NEW.agenda = 'POS' THEN
        NEW.agenda := 'COMPRA EN BODEGA';
      END IF;
      IF NEW.operador IS NULL OR NEW.operador = '' THEN
        NEW.operador := 'SUCURSAL ÑUÑOA';
      END IF;

    ELSIF NEW.categoria_entrega IN ('LOGÍSTICA INVERSA', 'LOGISTICA INVERSA')
       OR NEW.origen = 'Logística Inversa'
       OR NEW.external_platform = 'Logística Inversa'
       OR (NEW.external_order_number IS NOT NULL AND NEW.external_order_number LIKE 'LI-%')
       OR (NEW.raw_shopify_data IS NOT NULL AND COALESCE((NEW.raw_shopify_data->>'is_reverse_logistics')::boolean, FALSE) IS TRUE) THEN
      NEW.categoria_entrega := 'LOGÍSTICA INVERSA';

    ELSIF NEW.categoria_entrega IS NULL OR NEW.categoria_entrega = 'DISTRIBUCIÓN' THEN
      IF NEW.shipping_method IS NOT NULL AND NEW.shipping_method <> '' THEN
        FOR v_keyword IN SELECT value FROM public.wms_config_options WHERE type = 'keyword_retiro' LOOP
          IF LOWER(NEW.shipping_method) LIKE '%' || LOWER(v_keyword.value) || '%' THEN
            v_has_keyword := true;
            EXIT;
          END IF;
        END LOOP;
      END IF;
      NEW.categoria_entrega := CASE WHEN v_has_keyword THEN 'RETIRO' ELSE 'DISTRIBUCIÓN' END;
    END IF;

    IF NEW.categoria_entrega = 'RETIRO' THEN
      IF NEW.agenda IS NULL OR NEW.agenda = '' THEN NEW.agenda := 'RETIRO'; END IF;
      IF NEW.operador IS NULL OR NEW.operador = '' OR NEW.operador = 'STARKEN' THEN NEW.operador := 'SUCURSAL ÑUÑOA'; END IF;
    END IF;

  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.categoria_entrega IN ('SHOP POINT (POS)', 'SHOP POINT', 'POS') THEN
      NEW.categoria_entrega := 'SHOP POINT (POS)';
      IF NEW.agenda IS NULL OR NEW.agenda = '' OR NEW.agenda = 'POS' THEN NEW.agenda := 'COMPRA EN BODEGA'; END IF;
      IF NEW.operador IS NULL OR NEW.operador = '' THEN NEW.operador := 'SUCURSAL ÑUÑOA'; END IF;

    ELSIF NEW.categoria_entrega IN ('LOGÍSTICA INVERSA', 'LOGISTICA INVERSA') THEN
      NEW.categoria_entrega := 'LOGÍSTICA INVERSA';
      IF COALESCE(OLD.categoria_entrega, '') NOT IN ('LOGÍSTICA INVERSA', 'LOGISTICA INVERSA') THEN
        IF NEW.agenda = 'RETIRO' THEN NEW.agenda := NULL; END IF;
        IF NEW.operador = 'SUCURSAL ÑUÑOA' THEN NEW.operador := NULL; END IF;
      END IF;

    ELSIF (NEW.shipping_method IS DISTINCT FROM OLD.shipping_method) AND (NEW.categoria_entrega = 'DISTRIBUCIÓN' OR NEW.categoria_entrega IS NULL) THEN
      IF NOT (NEW.origen IN ('Logística Inversa', 'Punto de Venta') OR NEW.external_platform IN ('Logística Inversa', 'Punto de Venta') OR NEW.agenda = 'COMPRA EN BODEGA' OR COALESCE(NEW.external_order_number, '') LIKE 'LI-%') THEN
        IF NEW.shipping_method IS NOT NULL AND NEW.shipping_method <> '' THEN
          FOR v_keyword IN SELECT value FROM public.wms_config_options WHERE type = 'keyword_retiro' LOOP
            IF LOWER(NEW.shipping_method) LIKE '%' || LOWER(v_keyword.value) || '%' THEN
              v_has_keyword := true;
              EXIT;
            END IF;
          END LOOP;
        END IF;
        IF v_has_keyword THEN NEW.categoria_entrega := 'RETIRO'; END IF;
      END IF;
    END IF;

    IF NEW.categoria_entrega = 'RETIRO' AND (OLD.categoria_entrega IS DISTINCT FROM 'RETIRO') THEN
      NEW.agenda := 'RETIRO';
      NEW.operador := 'SUCURSAL ÑUÑOA';
    ELSIF NEW.categoria_entrega IN ('DISTRIBUCIÓN', 'LOGÍSTICA INVERSA', 'LOGISTICA INVERSA') AND OLD.categoria_entrega = 'RETIRO' THEN
      IF NEW.agenda = 'RETIRO' THEN NEW.agenda := NULL; END IF;
      IF NEW.operador = 'SUCURSAL ÑUÑOA' THEN NEW.operador := NULL; END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;
