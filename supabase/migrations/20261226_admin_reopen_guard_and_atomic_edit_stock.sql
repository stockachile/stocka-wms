-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: PROTECCIÓN DE REAPERTURA ADMINISTRATIVA (admin_reopened_at)
-- Y RPC ATÓMICO PARA AJUSTE DE STOCK EN EDICIÓN DE PEDIDOS YA DESCONTADOS
-- Fecha: 2026-12-17 (Secuencia 20261226)
-- =========================================================================================
-- Problemas resueltos:
--   1. Al reabrir administrativamente un pedido cerrado en 'Entregado' (ej. un pedido RETIRO
--      reabierto a 'En procesamiento' para añadir ítems), las sincronizaciones automáticas
--      de Picker / store_pickups / transportes / POS volvían a cerrarlo a 'Entregado' con
--      eventos antiguos anteriores a la reapertura, provocando que la edición quedara
--      parcialmente congelada por enforce_delivered_immutability_and_auto_close().
--   2. order_editor.js realizaba read-modify-write no atómico sobre inventory.quantity al
--      ajustar stock físico en pedidos con stock_descontado = TRUE.
--
-- Solución:
--   - Columna public.orders.admin_reopened_at TIMESTAMPTZ sellada en reopen_delivered_order()
--     y limpiada al volver a cerrar el pedido en 'Entregado' (seal_order_closed_snapshot).
--   - Las automatizaciones de cierre (enforce_delivered_immutability_and_auto_close,
--     reconcile_wms_transport_automations, js/admin.js, sync_to_picker.js) ignoran eventos
--     de entrega/retiro anteriores a admin_reopened_at.
--   - RPC public.admin_apply_order_edit_stock_delta() exclusivo para admins que delega en
--     public.apply_inventory_stock_delta() con bloqueo FOR UPDATE y soporte de déficit 0 (-N).
-- =========================================================================================

BEGIN;

-- 1. Columna de marca de reapertura administrativa en public.orders
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS admin_reopened_at TIMESTAMPTZ;

COMMENT ON COLUMN public.orders.admin_reopened_at IS
  'Fecha/hora en que un administrador reabrió manualmente un pedido cerrado en Entregado. Evita que automatizaciones con eventos anteriores a esta marca lo vuelvan a cerrar mientras se edita. Se limpia automáticamente al volver a Entregado.';

-- 2. Actualizar reopen_delivered_order() para registrar admin_reopened_at = NOW()
CREATE OR REPLACE FUNCTION public.reopen_delivered_order(
  p_order_id UUID,
  p_target_wms_status TEXT DEFAULT 'Despachado',
  p_reason TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order public.orders;
  v_user_email TEXT;
  v_target_status TEXT;
  v_eff_target_wms TEXT := TRIM(COALESCE(p_target_wms_status, 'Despachado'));
  v_reopened_at TIMESTAMPTZ := NOW();
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Permiso denegado: Solo un Administrador puede reabrir un pedido en estado Entregado.';
  END IF;

  IF LENGTH(TRIM(COALESCE(p_reason, ''))) < 5 THEN
    RAISE EXCEPTION 'Debe ingresar un motivo de auditoría válido (mínimo 5 caracteres) para reabrir un pedido cerrado.';
  END IF;

  IF v_eff_target_wms NOT IN ('Listo para retiro', 'Despachado', 'Incidencia', 'Pickeado', 'En procesamiento') THEN
    RAISE EXCEPTION 'Estado destino inválido para reapertura: %', v_eff_target_wms;
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pedido no encontrado.';
  END IF;

  IF v_order.estado_wms <> 'Entregado' THEN
    RETURN jsonb_build_object('ok', true, 'message', 'El pedido ya no se encontraba en estado Entregado.');
  END IF;

  IF UPPER(TRIM(COALESCE(v_order.categoria_entrega, ''))) = 'RETIRO' THEN
    IF v_eff_target_wms IN ('Despachado', 'Pickeado') THEN
      v_eff_target_wms := 'Listo para retiro';
    END IF;
  ELSIF v_eff_target_wms = 'Listo para retiro' THEN
    RAISE EXCEPTION 'El estado "Listo para retiro" es exclusivo para pedidos con categoría RETIRO.';
  END IF;

  SELECT email INTO v_user_email FROM auth.users WHERE id = auth.uid();

  v_target_status := CASE
    WHEN v_eff_target_wms = 'Listo para retiro' THEN 'listo para retiro'
    WHEN v_eff_target_wms = 'Despachado' THEN 'despachado'
    WHEN v_eff_target_wms = 'Incidencia' THEN 'incidencia'
    WHEN v_eff_target_wms = 'Pickeado' THEN 'preparado'
    ELSE 'para procesar'
  END;

  PERFORM set_config('app.allow_admin_reopen', 'true', true);

  UPDATE public.orders
  SET
    estado_wms = v_eff_target_wms,
    status = v_target_status,
    closed_at = NULL,
    closed_by_automation = NULL,
    admin_reopened_at = v_reopened_at
  WHERE id = p_order_id;

  IF v_eff_target_wms = 'Listo para retiro' THEN
    UPDATE public.store_pickups
    SET estado_pedido = 'LISTO PARA RETIRO',
        updated_at = v_reopened_at
    WHERE pedido = ANY(ARRAY_REMOVE(ARRAY[
      NULLIF(TRIM(COALESCE(v_order.external_order_number, '')), ''),
      NULLIF(REGEXP_REPLACE(TRIM(COALESCE(v_order.external_order_number, '')), '^#+', ''), ''),
      CASE WHEN TRIM(COALESCE(v_order.external_order_number, '')) <> '' THEN '#' || REGEXP_REPLACE(TRIM(COALESCE(v_order.external_order_number, '')), '^#+', '') ELSE NULL END,
      v_order.id::text
    ], NULL))
    AND (v_order.comercio IS NULL OR comercio IS NULL OR LOWER(TRIM(comercio)) = LOWER(TRIM(v_order.comercio)));
  END IF;

  INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
  VALUES (
    p_order_id,
    auth.uid(),
    COALESCE(v_user_email, 'Admin'),
    'Reapertura Administrativa de Pedido Entregado',
    jsonb_build_object(
      'previous_wms_status', 'Entregado',
      'new_wms_status', v_eff_target_wms,
      'reopened_at', v_reopened_at,
      'reason', TRIM(p_reason),
      'changes', jsonb_build_array(
        'Pedido reabierto manualmente de "Entregado" a "' || v_eff_target_wms || '". Motivo: ' || TRIM(p_reason)
      )
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'new_wms_status', v_eff_target_wms,
    'new_status', v_target_status,
    'reopened_at', v_reopened_at
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.reopen_delivered_order(UUID, TEXT, TEXT) TO authenticated, service_role;

-- 3. Limpiar admin_reopened_at cuando el pedido vuelva a cerrarse en 'Entregado'
CREATE OR REPLACE FUNCTION public.seal_order_closed_snapshot_trigger_func()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.estado_wms = 'Entregado' THEN
    NEW.transport_status_normalized := 'ENTREGADO';
    NEW.delivered_at := COALESCE(NEW.delivered_at, NOW());
    NEW.closed_at := COALESCE(NEW.closed_at, NOW());
    NEW.dispatched_at := COALESCE(NEW.dispatched_at, NEW.stock_descontado_at, NEW.delivered_at);
    NEW.admin_reopened_at := NULL;
    IF NEW.status NOT IN ('entregado', 'retirado', 'despachado') THEN
      NEW.status := CASE WHEN UPPER(TRIM(COALESCE(NEW.categoria_entrega, ''))) = 'RETIRO' THEN 'retirado' ELSE 'entregado' END;
    END IF;

    IF TG_OP = 'INSERT'
       OR OLD.estado_wms IS DISTINCT FROM 'Entregado'
       OR NEW.closed_snapshot IS NULL
       OR (NEW.picker_history_snapshot IS DISTINCT FROM OLD.picker_history_snapshot)
    THEN
      NEW.closed_snapshot := public.build_order_closed_snapshot(NEW);
      NEW.tracking_history := COALESCE(NEW.closed_snapshot->'tracking_history', NEW.tracking_history);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Evitar auto-recierre inmediato por POS/Marketplace/Shopify cuando el pedido tiene admin_reopened_at activo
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

  -- B. Auto-transiciones por POS, Marketplace o Shopify Fulfillment (respetando reapertura administrativa activa)
  IF COALESCE(NEW.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado')
     AND NEW.admin_reopened_at IS NULL THEN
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

-- 5. Respetar admin_reopened_at en reconcile_wms_transport_automations()
CREATE OR REPLACE FUNCTION public.reconcile_wms_transport_automations(p_limit integer DEFAULT 400)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_rec RECORD;
  v_to_entregado INT := 0;
  v_to_despachado INT := 0;
BEGIN
  PERFORM set_config('app.physical_carrier_transition', 'true', true);

  -- 1. Retiros marcados ENTREGADO / RETIRADO en store_pickups (solo si el retiro es posterior a admin_reopened_at)
  IF public.is_automation_rule_enabled('auto-pickup-retirado-to-entregado') THEN
    FOR v_rec IN
      SELECT DISTINCT ON (o.id) o.id, o.external_order_number, o.comercio, o.estado_wms, sp.sucursal, sp.pin_retiro, sp.updated_at
      FROM public.orders o
      JOIN public.store_pickups sp
        ON sp.pedido IN (o.external_order_number, REGEXP_REPLACE(COALESCE(o.external_order_number, ''), '^#+', ''), '#' || REGEXP_REPLACE(COALESCE(o.external_order_number, ''), '^#+', ''))
      WHERE UPPER(TRIM(COALESCE(sp.estado_pedido, ''))) IN ('ENTREGADO', 'RETIRADO')
        AND COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado')
        AND (o.admin_reopened_at IS NULL OR COALESCE(sp.updated_at, sp.created_at) > o.admin_reopened_at)
        AND (sp.comercio IS NULL OR LOWER(TRIM(sp.comercio)) = LOWER(TRIM(COALESCE(o.comercio, ''))))
      LIMIT p_limit
    LOOP
      UPDATE public.orders
      SET estado_wms = 'Entregado',
          status = 'retirado',
          delivered_at = COALESCE(delivered_at, v_rec.updated_at, NOW()),
          closed_at = NOW(),
          closed_by_automation = 'auto-pickup-retirado-to-entregado'
      WHERE id = v_rec.id;
      v_to_entregado := v_to_entregado + 1;
    END LOOP;
  END IF;

  -- 2. Envíos en envios_unificados (con prioridad woodelivery_envios sobre lightdata_envios)
  FOR v_rec IN
    SELECT DISTINCT ON (m.id)
      m.id,
      m.external_order_number,
      m.comercio,
      m.estado_wms,
      m.categoria_entrega,
      m.admin_reopened_at,
      m.source_table,
      m.courier,
      m.tracking,
      m.tracking_url,
      m.updated_at,
      (public.classify_shipment_transport_status(m.source_table, m.status, m.raw_data))->>'norm' AS norm_st,
      (public.classify_shipment_transport_status(m.source_table, m.status, m.raw_data))->>'clean_status' AS clean_st
    FROM (
      SELECT o.id, o.external_order_number, o.comercio, o.estado_wms, o.categoria_entrega, o.admin_reopened_at,
             eu.source_table, eu.courier, eu.tracking, eu.tracking_url, eu.updated_at, eu.status, eu.raw_data
      FROM public.orders o
      JOIN public.envios_unificados eu ON eu.tracking = o.tracking_number
      WHERE COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado')
        AND o.tracking_number IS NOT NULL AND o.tracking_number <> '' AND UPPER(o.tracking_number) NOT IN ('N/A', 'NO INFORMADO', '-')
      UNION ALL
      SELECT o.id, o.external_order_number, o.comercio, o.estado_wms, o.categoria_entrega, o.admin_reopened_at,
             eu.source_table, eu.courier, eu.tracking, eu.tracking_url, eu.updated_at, eu.status, eu.raw_data
      FROM public.orders o
      JOIN public.envios_unificados eu ON eu.source_table IN ('woodelivery_envios', 'lightdata_envios') AND eu.source_id = o.tracking_number
      WHERE COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado')
        AND o.tracking_number IS NOT NULL AND o.tracking_number <> '' AND UPPER(o.tracking_number) NOT IN ('N/A', 'NO INFORMADO', '-')
      UNION ALL
      SELECT o.id, o.external_order_number, o.comercio, o.estado_wms, o.categoria_entrega, o.admin_reopened_at,
             eu.source_table, eu.courier, eu.tracking, eu.tracking_url, eu.updated_at, eu.status, eu.raw_data
      FROM public.orders o
      JOIN public.envios_unificados eu ON eu.pedido_referencia = o.external_order_number
      WHERE COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('Entregado', 'Cancelado', 'Archivado')
        AND o.external_order_number IS NOT NULL
        AND (eu.empresa_comercio_proveedor IS NULL OR UPPER(TRIM(eu.empresa_comercio_proveedor)) IN ('', 'NO ASIGNADO', 'STOCKA') OR LOWER(TRIM(eu.empresa_comercio_proveedor)) = LOWER(TRIM(COALESCE(o.comercio, ''))))
    ) m
    WHERE NOT (m.source_table = 'enviame_shipments' AND UPPER(COALESCE(m.courier, '')) ~ '(RECIBELO|RECÍBELO|WELIVERY|WOODELIVERY|WODELY)')
    ORDER BY m.id,
      CASE WHEN m.source_table = 'woodelivery_envios' THEN 10 ELSE 0 END DESC,
      CASE WHEN (public.classify_shipment_transport_status(m.source_table, m.status, m.raw_data))->>'norm' = 'ENTREGADO' THEN 3
           WHEN (public.classify_shipment_transport_status(m.source_table, m.status, m.raw_data))->>'norm' = 'EN TRÁNSITO' THEN 2
           ELSE 1 END DESC,
      m.updated_at DESC NULLS LAST
    LIMIT p_limit
  LOOP
    -- Autoridad ALPHA: lightdata_envios nunca cierra a Entregado
    IF v_rec.norm_st = 'ENTREGADO'
       AND v_rec.source_table <> 'lightdata_envios'
       AND (v_rec.admin_reopened_at IS NULL OR COALESCE(v_rec.updated_at, NOW() - INTERVAL '1 year') > v_rec.admin_reopened_at)
       AND public.is_automation_rule_enabled('auto-dispatch-delivered-to-entregado') THEN
      UPDATE public.orders
      SET estado_wms = 'Entregado',
          status = 'entregado',
          tracking_url = CASE WHEN v_rec.source_table = 'woodelivery_envios' AND v_rec.tracking_url ILIKE '%app.woodelivery.com/t?q=%' THEN v_rec.tracking_url ELSE tracking_url END,
          delivered_at = COALESCE(delivered_at, v_rec.updated_at, NOW()),
          closed_at = NOW(),
          closed_by_automation = 'auto-dispatch-delivered-to-entregado'
      WHERE id = v_rec.id;
      v_to_entregado := v_to_entregado + 1;

    ELSIF (v_rec.norm_st = 'EN TRÁNSITO' OR (v_rec.source_table = 'lightdata_envios' AND v_rec.norm_st = 'ENTREGADO'))
          AND UPPER(TRIM(COALESCE(v_rec.categoria_entrega, ''))) <> 'RETIRO'
          AND v_rec.admin_reopened_at IS NULL
          AND COALESCE(v_rec.estado_wms, 'En procesamiento') IN ('En procesamiento', 'En preparación', 'Pickeado')
          AND public.is_automation_rule_enabled('auto-transport-in-transit-to-despachado') THEN
      UPDATE public.orders
      SET estado_wms = 'Despachado',
          status = 'despachado',
          transport_status_normalized = 'EN TRÁNSITO',
          tracking_url = CASE WHEN v_rec.source_table = 'woodelivery_envios' AND v_rec.tracking_url ILIKE '%app.woodelivery.com/t?q=%' THEN v_rec.tracking_url ELSE tracking_url END,
          dispatched_at = COALESCE(dispatched_at, v_rec.updated_at, NOW()),
          closed_by_automation = 'auto-transport-in-transit-to-despachado'
      WHERE id = v_rec.id;
      v_to_despachado := v_to_despachado + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'moved_to_entregado', v_to_entregado,
    'moved_to_despachado', v_to_despachado
  );
END;
$function$;

-- 6. RPC atómico para ajuste de stock físico durante edición administrativa de pedidos ya descontados
CREATE OR REPLACE FUNCTION public.admin_apply_order_edit_stock_delta(
  p_product_id UUID,
  p_warehouse_id UUID,
  p_delta INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Solo un Administrador puede ejecutar ajustes directos de stock desde la edición de pedidos.';
  END IF;

  RETURN public.apply_inventory_stock_delta(p_product_id, p_warehouse_id, p_delta);
END;
$$;

GRANT EXECUTE ON FUNCTION public.admin_apply_order_edit_stock_delta(UUID, UUID, INTEGER) TO authenticated, service_role;

COMMIT;
