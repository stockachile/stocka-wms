-- =========================================================================================
-- WMS STOCKA - PERMITIR DESPACHO DE PEDIDOS YA PICKEADOS CON DÉFICIT 0 (-N)
-- Fecha: 2026-12-16 (Secuencia 20261225)
-- =========================================================================================
-- Propósito:
--   1. Cuando un pedido YA está en estado 'Pickeado' (escaneado/armado físicamente en bodega)
--      y pasa a 'Despachado', 'Entregado' o 'Listo para retiro', nunca debe quedar bloqueado
--      por descalce contable (ej. ajustes de inventario físico hechos mientras el bulto estaba
--      armado en mesa o contención entre lotes).
--   2. En ese escenario, validate_order_stock_before_dispatch() permite avanzar el estado real,
--      delega la rebaja atómica a handle_order_status_change() (que registra 0 (-N) vía
--      apply_inventory_stock_delta y libera reserved_quantity) y crea una incidencia interna
--      ADMIN_ONLY listando TODOS los SKUs que entraron en déficit para revisión en el
--      Monitor de Salud de Inventario.
--   3. Mantiene el bloqueo estricto para pedidos aún NO pickeados ('En procesamiento' /
--      'En preparación' -> 'Despachado') respetando reservas en mesa (quantity - reserved_quantity).
-- =========================================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.validate_order_stock_before_dispatch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_central_wh UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
  item RECORD;
  v_eff_wh_id UUID;
  v_phys_qty INTEGER;
  v_res_qty INTEGER;
  v_available_qty INTEGER;
  v_insufficient BOOLEAN := FALSE;
  v_user_id UUID;
  v_missing_sku TEXT;
  v_missing_qty INTEGER;
  v_wh_name TEXT;
  v_first_missing_sku TEXT;
  v_first_missing_qty INTEGER;
  v_first_wh_name TEXT;
  v_missing_summary TEXT := '';
  v_order_num TEXT;
  v_is_pickeado_exit BOOLEAN := FALSE;
  v_is_physical_auto BOOLEAN := FALSE;
  v_old_in_prep BOOLEAN := FALSE;
  v_suc_low TEXT;
  v_has_explicit_sucursal BOOLEAN := FALSE;
  v_incident_title TEXT;
BEGIN
  v_order_num := COALESCE(NEW.external_order_number, NEW.id::text);

  -- 0. Idempotencia
  IF COALESCE(OLD.stock_descontado, FALSE) = TRUE
     OR COALESCE(OLD.estado_wms, '') IN ('Listo para retiro', 'Despachado', 'Entregado')
     OR (COALESCE(NEW.closed_by_automation, '') LIKE 'backfill:%' AND COALESCE(OLD.created_at, NOW()) < NOW() - INTERVAL '14 days')
     OR EXISTS (
          SELECT 1 FROM public.movements
          WHERE order_id = NEW.id
            AND type = 'out'
            AND reversed_at IS NULL
            AND warehouse_id <> v_central_wh
     )
     OR EXISTS (
          SELECT 1 FROM public.movements m
          JOIN public.order_items oi ON oi.order_id = NEW.id AND oi.product_id = m.product_id
          WHERE m.order_id IS NULL
            AND m.type = 'out'
            AND m.reversed_at IS NULL
            AND m.warehouse_id <> v_central_wh
            AND (m.reference_doc = 'Pedido ' || v_order_num
                 OR m.reference_doc = 'Pedido #' || v_order_num
                 OR m.reference_doc = 'Pedido ' || NEW.id::text)
     )
  THEN
    RETURN NEW;
  END IF;

  -- Un pedido que YA fue Pickeado (armado físicamente) siempre puede avanzar a salida física
  -- registrando déficit 0 (-N) + incidencia interna ADMIN_ONLY si faltase stock contable.
  v_is_pickeado_exit := (
    COALESCE(OLD.estado_wms, '') = 'Pickeado'
    AND NEW.estado_wms IN ('Listo para retiro', 'Despachado', 'Entregado')
  );

  v_is_physical_auto := (COALESCE(current_setting('app.physical_carrier_transition', true), 'false') = 'true')
                        OR (COALESCE(current_setting('app.picker_completed_transition', true), 'false') = 'true')
                        OR (NEW.closed_by_automation IS NOT NULL)
                        OR (NEW.estado_wms = 'Listo para retiro' AND COALESCE(OLD.estado_wms, '') IN ('En preparación', 'Pickeado'))
                        OR v_is_pickeado_exit;

  v_old_in_prep := COALESCE(OLD.estado_wms, '') IN ('En preparación', 'Pickeado');

  IF (NEW.status IN ('listo para retiro', 'despachado', 'entregado', 'retirado', 'en preparación') AND COALESCE(OLD.status, '') NOT IN ('listo para retiro', 'despachado', 'entregado', 'retirado', 'en preparación'))
     OR (NEW.estado_wms IN ('En preparación', 'Listo para retiro', 'Despachado', 'Entregado') AND COALESCE(OLD.estado_wms, '') NOT IN ('En preparación', 'Listo para retiro', 'Despachado', 'Entregado')) THEN

      IF NOT public.should_process_order_stock(NEW.id) THEN
        RETURN NEW;
      END IF;

      v_suc_low := LOWER(TRIM(COALESCE(NEW.sucursal_pickeo, '')));
      v_has_explicit_sucursal := (v_suc_low LIKE '%ñuñoa%' OR v_suc_low LIKE '%nunoa%' OR v_suc_low LIKE '%la reina%' OR v_suc_low LIKE '%recoleta%');

      FOR item IN
        SELECT oi.*, p.sku, p.name AS prod_name, p.is_virtual
        FROM public.order_items oi
        JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = NEW.id
      LOOP
        IF COALESCE(item.is_virtual, FALSE) THEN
          CONTINUE;
        END IF;

        IF NEW.estado_wms IN ('Listo para retiro', 'Despachado', 'Entregado')
           OR NEW.status IN ('listo para retiro', 'despachado', 'entregado', 'retirado')
        THEN
          IF item.warehouse_id IS NULL OR item.warehouse_id = v_central_wh THEN
            IF NOT v_is_physical_auto AND NOT v_has_explicit_sucursal THEN
              RAISE EXCEPTION 'El pedido % tiene productos asignados a Bodega Central (Hub Virtual) sin sucursal física definida. Selecciona la bodega física (Ñuñoa, La Reina o Recoleta) desde donde descontar el stock.', v_order_num;
            END IF;
            v_eff_wh_id := public.resolve_physical_warehouse_for_order_item(NEW, item.product_id);
          ELSE
            v_eff_wh_id := item.warehouse_id;
          END IF;
        ELSE
          -- 'En preparación'
          IF item.warehouse_id IS NULL OR item.warehouse_id = v_central_wh THEN
            CONTINUE;
          END IF;
          v_eff_wh_id := item.warehouse_id;
        END IF;

        SELECT name INTO v_wh_name FROM public.warehouses WHERE id = v_eff_wh_id;
        v_wh_name := COALESCE(v_wh_name, 'Bodega Física');

        SELECT COALESCE(quantity, 0), COALESCE(reserved_quantity, 0)
        INTO v_phys_qty, v_res_qty
        FROM public.inventory
        WHERE product_id = item.product_id AND warehouse_id = v_eff_wh_id;

        v_phys_qty := COALESCE(v_phys_qty, 0);
        v_res_qty := COALESCE(v_res_qty, 0);

        -- Si el pedido aún NO estaba en preparación/pickeado, descontar reservas de otros pedidos en mesa
        -- para evitar doble asignación de la misma unidad física.
        IF v_old_in_prep THEN
          v_available_qty := v_phys_qty;
        ELSE
          v_available_qty := GREATEST(0, v_phys_qty - v_res_qty);
        END IF;

        IF v_available_qty < item.quantity THEN
          v_insufficient := TRUE;
          v_missing_sku := item.sku;
          v_missing_qty := item.quantity - v_available_qty;

          IF v_first_missing_sku IS NULL THEN
            v_first_missing_sku := v_missing_sku;
            v_first_missing_qty := v_missing_qty;
            v_first_wh_name := v_wh_name;
          END IF;

          IF v_missing_summary <> '' THEN
            v_missing_summary := v_missing_summary || ', ';
          END IF;
          v_missing_summary := v_missing_summary || 'SKU ' || v_missing_sku || ' (-' || v_missing_qty || ' un. en ' || v_wh_name || ')';

          IF NOT v_is_physical_auto THEN
            EXIT;
          END IF;
        END IF;
      END LOOP;

      IF v_insufficient THEN
        SELECT id INTO v_user_id FROM public.profiles WHERE comercio ILIKE '%' || NEW.comercio || '%' LIMIT 1;

        IF v_is_physical_auto THEN
          v_incident_title := 'Cuadratura de stock post-salida - Pedido ' || v_order_num;
          IF NOT EXISTS (
            SELECT 1 FROM public.incidencias
            WHERE title = v_incident_title AND status = 'pendiente'
          ) THEN
            INSERT INTO public.incidencias (
              user_id, comercio, title, description, type, severity, status, solution
            ) VALUES (
              COALESCE(v_user_id, NEW.merchant_id),
              'ADMIN_ONLY',
              v_incident_title,
              'El pedido ' || v_order_num || ' (' || COALESCE(NEW.comercio, 'Sin comercio') || ') avanzó a "' || NEW.estado_wms || '" ' ||
              CASE WHEN v_is_pickeado_exit THEN 'desde estado Pickeado (pedido ya armado físicamente)' ELSE 'tras confirmación física de picking/transporte/retiro' END ||
              ', pero en sistema faltaba stock en: ' || v_missing_summary ||
              '. Se mantuvo el estado real del pedido y el déficit quedó marcado como 0 (-N) para revisión en Salud de Inventario.',
              'stock',
              'alto',
              'pendiente',
              'Revisar en Monitor de Salud de Inventario si hubo un ajuste de inventario físico previo, si el pedido salió desde otra bodega o si falta registrar un ingreso/traslado hacia ' || COALESCE(v_first_wh_name, 'la bodega') || '.'
            );
          END IF;
        ELSE
          NEW.status := CASE
            WHEN COALESCE(OLD.estado_wms, 'En procesamiento') = 'En preparación' THEN 'en preparación'
            WHEN COALESCE(OLD.estado_wms, 'En procesamiento') = 'Pickeado' THEN 'preparado'
            ELSE 'para procesar'
          END;
          NEW.estado_wms := COALESCE(OLD.estado_wms, 'En procesamiento');
          NEW.stock_descontado := COALESCE(OLD.stock_descontado, FALSE);
          NEW.stock_descontado_at := OLD.stock_descontado_at;
          NEW.ready_for_pickup_at := OLD.ready_for_pickup_at;
          NEW.delivered_at := OLD.delivered_at;
          NEW.closed_at := OLD.closed_at;

          IF NOT EXISTS (
            SELECT 1 FROM public.incidencias
            WHERE comercio = NEW.comercio
              AND status = 'pendiente'
              AND title = 'Falta de stock crítico - Pedido ' || v_order_num
          ) THEN
            INSERT INTO public.incidencias (
              user_id, comercio, title, description, type, severity, status, solution
            ) VALUES (
              COALESCE(v_user_id, NEW.merchant_id),
              NEW.comercio,
              'Falta de stock crítico - Pedido ' || v_order_num,
              'El pedido ' || v_order_num || ' no se pudo pasar manualmente a "' || COALESCE(NEW.estado_wms, 'salida') || '" por falta de stock disponible del SKU ' || v_first_missing_sku || ' en la bodega ' || COALESCE(v_first_wh_name, 'Bodega Física') || ' (Faltan ' || v_first_missing_qty || ' un.).',
              'stock',
              'critico',
              'pendiente',
              ''
            );
          END IF;

          RAISE EXCEPTION 'Stock físico disponible insuficiente en % para SKU % (faltan % un., considerando unidades ya en mesa).', COALESCE(v_first_wh_name, 'Bodega Física'), v_first_missing_sku, v_first_missing_qty;
        END IF;
      END IF;
  END IF;

  RETURN NEW;
END;
$function$;

COMMIT;
