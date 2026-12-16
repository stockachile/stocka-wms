-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: PREVENCIÓN DE DOBLE DESCUENTO DE STOCK (stock_descontado = TRUE)
-- Fecha: 2026-12-16 (Secuencia 20261224)
-- =========================================================================================
-- Problema resuelto:
--   Cuando un pedido ya tenía stock físico descontado (stock_descontado = TRUE, ej. por haber
--   pasado por 'Despachado' y luego devuelto a 'En preparación', 'Pickeado' o 'En procesamiento'):
--   1. recalculate_committed_stock() lo volvía a sumar en inventory.reserved_quantity y/o
--      inventory.committed_quantity, produciendo doble descuento en el stock disponible
--      (quantity - reserved_quantity).
--   2. handle_order_status_change() al avanzar a salida física (CASO 1 idempotencia) o al
--      cancelar/archivar (CASO 4) restaba de reserved_quantity/committed_quantity aunque el
--      pedido tuviera stock_descontado = TRUE y ya no participara de esas reservas.
--   3. handle_new_order_item / handle_update_order_item / handle_delete_order_item tocaban
--      reserved_quantity/committed_quantity incluso si el pedido tenía stock_descontado = TRUE.
--   4. reverse_kardex_movement() al restablecer stock_descontado = FALSE en un pedido activo
--      no limpiaba dispatched_at ni reincorporaba el pedido a committed/reserved_quantity.
--
-- Invariante garantizado:
--   Un pedido participa en reserved_quantity ('En preparación'/'Pickeado') o committed_quantity
--   (activos elegibles en estante) SI Y SOLO SI COALESCE(stock_descontado, FALSE) = FALSE.
-- =========================================================================================

BEGIN;

-- =========================================================================================
-- 1. TRIGGERS DE order_items: IGNORAR PEDIDOS CON stock_descontado = TRUE
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.handle_new_order_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order public.orders;
  v_wms_status TEXT;
  v_is_virtual BOOLEAN;
  v_should_process BOOLEAN;
  v_is_eligible BOOLEAN;
  v_items_json JSONB := '[]'::jsonb;
  v_total_units INT := 0;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  v_wms_status := COALESCE(v_order.estado_wms, 'En procesamiento');

  IF v_wms_status = 'Entregado' THEN
    SELECT
      COALESCE(jsonb_agg(
        jsonb_build_object(
          'product_id', oi.product_id,
          'sku', COALESCE(p.sku, v_order.sku),
          'name', COALESCE(p.name, v_order.item, 'Producto'),
          'barcode', COALESCE(NULLIF(p.barcode, ''), NULLIF(p.barcode_wms, ''), p.sku),
          'quantity', oi.quantity,
          'warehouse_id', oi.warehouse_id
        )
      ), '[]'::jsonb),
      COALESCE(SUM(oi.quantity), COALESCE(v_order.cantidad, 1))
    INTO v_items_json, v_total_units
    FROM public.order_items oi
    LEFT JOIN public.products p ON p.id = oi.product_id
    WHERE oi.order_id = NEW.order_id;

    PERFORM set_config('app.refresh_closed_snapshot', 'true', true);

    UPDATE public.orders
    SET closed_snapshot = CASE
      WHEN closed_snapshot IS NOT NULL THEN
        closed_snapshot || jsonb_build_object('items_snapshot', v_items_json, 'total_units', v_total_units)
      ELSE
        public.build_order_closed_snapshot(v_order)
    END
    WHERE id = NEW.order_id;

    RETURN NEW;
  END IF;

  v_should_process := public.should_process_order_stock(NEW.order_id);
  IF NOT v_should_process THEN RETURN NEW; END IF;

  SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = NEW.product_id;
  IF v_is_virtual THEN RETURN NEW; END IF;

  IF v_wms_status IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
     OR COALESCE(v_order.stock_descontado, FALSE) = TRUE THEN
    RETURN NEW;
  END IF;

  IF NEW.warehouse_id IS NOT NULL AND NEW.product_id IS NOT NULL THEN
    IF v_wms_status IN ('En preparación', 'Pickeado') THEN
      INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
      VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
      ON CONFLICT (product_id, warehouse_id) DO NOTHING;

      UPDATE public.inventory
      SET reserved_quantity = reserved_quantity + NEW.quantity
      WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
    ELSE
      v_is_eligible := public.is_order_stock_eligible(v_order);
      IF v_is_eligible THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET committed_quantity = committed_quantity + NEW.quantity
        WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;


CREATE OR REPLACE FUNCTION public.handle_update_order_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order public.orders;
  v_old_process BOOLEAN;
  v_new_process BOOLEAN;
  v_old_is_virtual BOOLEAN;
  v_new_is_virtual BOOLEAN;
  v_qty_diff INTEGER;
  v_wms_status TEXT;
  v_is_eligible BOOLEAN;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  v_old_process := public.should_process_order_stock(OLD.order_id);
  v_new_process := public.should_process_order_stock(NEW.order_id);
  IF NOT v_old_process AND NOT v_new_process THEN RETURN NEW; END IF;

  SELECT COALESCE(is_virtual, false) INTO v_old_is_virtual FROM public.products WHERE id = OLD.product_id;
  SELECT COALESCE(is_virtual, false) INTO v_new_is_virtual FROM public.products WHERE id = NEW.product_id;

  v_wms_status := COALESCE(v_order.estado_wms, 'En procesamiento');
  IF v_wms_status IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
     OR COALESCE(v_order.stock_descontado, FALSE) = TRUE THEN
    RETURN NEW;
  END IF;

  v_is_eligible := public.is_order_stock_eligible(v_order);

  IF v_wms_status IN ('En preparación', 'Pickeado') THEN
    IF OLD.product_id IS DISTINCT FROM NEW.product_id OR OLD.warehouse_id IS DISTINCT FROM NEW.warehouse_id THEN
      IF v_old_process AND OLD.warehouse_id IS NOT NULL AND NOT v_old_is_virtual THEN
        UPDATE public.inventory
        SET reserved_quantity = GREATEST(0, reserved_quantity - OLD.quantity)
        WHERE product_id = OLD.product_id AND warehouse_id = OLD.warehouse_id;
      END IF;
      IF v_new_process AND NEW.warehouse_id IS NOT NULL AND NEW.product_id IS NOT NULL AND NOT v_new_is_virtual THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET reserved_quantity = reserved_quantity + NEW.quantity
        WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
      END IF;
    ELSE
      v_qty_diff := NEW.quantity - OLD.quantity;
      IF v_qty_diff != 0 AND NEW.warehouse_id IS NOT NULL AND NOT v_new_is_virtual THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET reserved_quantity = GREATEST(0, reserved_quantity + v_qty_diff)
        WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
      END IF;
    END IF;
  ELSE
    IF OLD.product_id IS DISTINCT FROM NEW.product_id OR OLD.warehouse_id IS DISTINCT FROM NEW.warehouse_id THEN
      IF v_old_process AND OLD.warehouse_id IS NOT NULL AND NOT v_old_is_virtual AND v_is_eligible THEN
        UPDATE public.inventory
        SET committed_quantity = GREATEST(0, committed_quantity - OLD.quantity)
        WHERE product_id = OLD.product_id AND warehouse_id = OLD.warehouse_id;
      END IF;
      IF v_new_process AND NEW.warehouse_id IS NOT NULL AND NEW.product_id IS NOT NULL AND NOT v_new_is_virtual AND v_is_eligible THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET committed_quantity = committed_quantity + NEW.quantity
        WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
      END IF;
    ELSE
      v_qty_diff := NEW.quantity - OLD.quantity;
      IF v_qty_diff != 0 AND NEW.warehouse_id IS NOT NULL AND NOT v_new_is_virtual AND v_is_eligible THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (NEW.product_id, NEW.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET committed_quantity = GREATEST(0, committed_quantity + v_qty_diff)
        WHERE product_id = NEW.product_id AND warehouse_id = NEW.warehouse_id;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;


CREATE OR REPLACE FUNCTION public.handle_delete_order_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order public.orders;
  v_wms_status TEXT;
  v_is_virtual BOOLEAN;
  v_should_process BOOLEAN;
  v_was_eligible BOOLEAN;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = OLD.order_id;
  IF NOT FOUND THEN RETURN OLD; END IF;

  v_should_process := public.should_process_order_stock(OLD.order_id);
  IF NOT v_should_process THEN RETURN OLD; END IF;

  SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = OLD.product_id;
  IF v_is_virtual THEN RETURN OLD; END IF;

  v_wms_status := COALESCE(v_order.estado_wms, 'En procesamiento');
  IF v_wms_status IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
     OR COALESCE(v_order.stock_descontado, FALSE) = TRUE THEN
    RETURN OLD;
  END IF;

  IF v_wms_status IN ('En preparación', 'Pickeado') THEN
    IF OLD.warehouse_id IS NOT NULL THEN
      UPDATE public.inventory
      SET reserved_quantity = GREATEST(0, reserved_quantity - OLD.quantity)
      WHERE product_id = OLD.product_id AND warehouse_id = OLD.warehouse_id;
    END IF;
  ELSE
    v_was_eligible := public.is_order_stock_eligible(v_order);
    IF v_was_eligible AND OLD.warehouse_id IS NOT NULL THEN
      UPDATE public.inventory
      SET committed_quantity = GREATEST(0, committed_quantity - OLD.quantity)
      WHERE product_id = OLD.product_id AND warehouse_id = OLD.warehouse_id;
    END IF;
  END IF;

  RETURN OLD;
END;
$function$;


-- =========================================================================================
-- 2. TRIGGER DE orders: handle_order_status_change() CONSISTENTE CON stock_descontado
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.handle_order_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_central_wh UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09';
  item RECORD;
  v_eff_wh_id UUID;
  v_old_wms TEXT;
  v_new_wms TEXT;
  v_is_virtual BOOLEAN;
  v_order_num TEXT;
  v_was_eligible BOOLEAN;
  v_is_eligible BOOLEAN;
  v_was_deducted BOOLEAN;
  v_is_deducted BOOLEAN;
BEGIN
  v_old_wms := COALESCE(OLD.estado_wms, 'En procesamiento');
  v_new_wms := COALESCE(NEW.estado_wms, 'En procesamiento');
  v_order_num := COALESCE(NEW.external_order_number, NEW.id::text);
  v_was_deducted := COALESCE(OLD.stock_descontado, FALSE);
  v_is_deducted := COALESCE(NEW.stock_descontado, FALSE);

  -- Marcas temporales operativas
  IF v_new_wms = 'Listo para retiro' THEN
    NEW.ready_for_pickup_at := COALESCE(NEW.ready_for_pickup_at, NOW());
    NEW.dispatched_at := COALESCE(NEW.dispatched_at, NEW.ready_for_pickup_at, NOW());
  ELSIF v_new_wms IN ('Despachado', 'Entregado') AND NEW.dispatched_at IS NULL THEN
    NEW.dispatched_at := COALESCE(NEW.stock_descontado_at, NOW());
  END IF;

  IF v_new_wms = 'Entregado' THEN
    NEW.delivered_at := COALESCE(NEW.delivered_at, NOW());
    NEW.closed_at := COALESCE(NEW.closed_at, NOW());
  END IF;

  IF NOT public.should_process_order_stock(NEW.id) THEN
    RETURN NEW;
  END IF;

  v_was_eligible := public.is_order_stock_eligible(OLD);
  v_is_eligible := public.is_order_stock_eligible(NEW);

  -- =========================================================================
  -- CASO 1: El pedido entra al grupo de salida física ('Listo para retiro', 'Despachado', 'Entregado')
  -- =========================================================================
  IF v_new_wms IN ('Listo para retiro', 'Despachado', 'Entregado')
     AND v_old_wms NOT IN ('Listo para retiro', 'Despachado', 'Entregado') THEN

    IF v_was_deducted
       OR (COALESCE(NEW.closed_by_automation, '') LIKE 'backfill:%' AND COALESCE(OLD.created_at, NOW()) < NOW() - INTERVAL '14 days')
       OR EXISTS (
            SELECT 1 FROM public.movements
            WHERE order_id = NEW.id AND type = 'out' AND reversed_at IS NULL AND warehouse_id <> v_central_wh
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
      UPDATE public.movements m
      SET order_id = NEW.id
      FROM public.order_items oi
      WHERE m.order_id IS NULL
        AND m.type = 'out'
        AND m.reversed_at IS NULL
        AND oi.order_id = NEW.id
        AND oi.product_id = m.product_id
        AND (m.reference_doc = 'Pedido ' || v_order_num
             OR m.reference_doc = 'Pedido #' || v_order_num
             OR m.reference_doc = 'Pedido ' || NEW.id::text);

      -- Solo liberar reserva/compromiso si el pedido NO estaba ya marcado como stock_descontado = TRUE
      -- (si ya tenía stock_descontado = TRUE, ya no participaba de reserved_quantity ni committed_quantity)
      IF NOT v_was_deducted THEN
        FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
          SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
          IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
            IF v_old_wms IN ('En preparación', 'Pickeado') THEN
              UPDATE public.inventory
              SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
              WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
            ELSIF v_old_wms = 'En procesamiento' AND v_was_eligible THEN
              UPDATE public.inventory
              SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
              WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
            END IF;
          END IF;
        END LOOP;
      END IF;

      NEW.stock_descontado := true;
      NEW.stock_descontado_at := COALESCE(NEW.stock_descontado_at, NOW());
      RETURN NEW;
    END IF;

    FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
      SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
      IF NOT v_is_virtual THEN
        -- Resolver siempre bodega física real si el ítem seguía en Bodega Central o NULL
        IF item.warehouse_id IS NULL OR item.warehouse_id = v_central_wh THEN
          v_eff_wh_id := public.resolve_physical_warehouse_for_order_item(NEW, item.product_id);

          IF item.warehouse_id = v_central_wh THEN
            IF v_old_wms IN ('En preparación', 'Pickeado') THEN
              UPDATE public.inventory
              SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
              WHERE product_id = item.product_id AND warehouse_id = v_central_wh;
            ELSIF v_old_wms = 'En procesamiento' AND v_was_eligible THEN
              UPDATE public.inventory
              SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
              WHERE product_id = item.product_id AND warehouse_id = v_central_wh;
            END IF;
          END IF;

          UPDATE public.order_items
          SET warehouse_id = v_eff_wh_id
          WHERE id = item.id;
        ELSE
          v_eff_wh_id := item.warehouse_id;
        END IF;

        IF NEW.sucursal_pickeo IS NULL OR TRIM(NEW.sucursal_pickeo) = '' OR NEW.sucursal_pickeo = 'Sucursal Virtual (Hub)' THEN
          NEW.sucursal_pickeo := CASE
            WHEN v_eff_wh_id = '414605cb-f926-43d2-8bd2-d9509f7b458a' THEN 'Sucursal La Reina'
            WHEN v_eff_wh_id = '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a' THEN 'Sucursal Recoleta'
            ELSE 'Sucursal Ñuñoa'
          END;
        END IF;

        IF NOT EXISTS (
          SELECT 1 FROM public.movements
          WHERE order_id = NEW.id
            AND product_id = item.product_id
            AND type = 'out'
            AND reversed_at IS NULL
        ) THEN
          -- Aplicar rebaja atómica SIN truncado silencioso: si pasa bajo 0, registra deficit_quantity (0 (-N))
          PERFORM public.apply_inventory_stock_delta(item.product_id, v_eff_wh_id, -item.quantity);

          -- Liberar reserva o compromiso correspondiente
          IF v_old_wms IN ('En preparación', 'Pickeado') AND item.warehouse_id = v_eff_wh_id THEN
            UPDATE public.inventory
            SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
            WHERE product_id = item.product_id AND warehouse_id = v_eff_wh_id;
          ELSIF v_old_wms NOT IN ('Cancelado', 'Archivado') AND item.warehouse_id = v_eff_wh_id AND v_was_eligible THEN
            UPDATE public.inventory
            SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
            WHERE product_id = item.product_id AND warehouse_id = v_eff_wh_id;
          END IF;

          INSERT INTO public.movements (product_id, warehouse_id, type, quantity, date, reference_doc, order_id)
          VALUES (item.product_id, v_eff_wh_id, 'out', item.quantity, NOW(), 'Pedido ' || v_order_num, NEW.id);
        END IF;

      END IF;
    END LOOP;

    NEW.stock_descontado := true;
    NEW.stock_descontado_at := COALESCE(NEW.stock_descontado_at, NOW());

  -- =========================================================================
  -- CASO 2: El pedido pasa a "En preparación" o "Pickeado" (solo si aún no descontó stock)
  -- =========================================================================
  ELSIF v_new_wms IN ('En preparación', 'Pickeado')
        AND v_old_wms NOT IN ('En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Entregado')
        AND NOT v_was_deducted
        AND NOT v_is_deducted THEN

    FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
      SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
      IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (item.product_id, item.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        IF v_old_wms = 'En procesamiento' AND v_was_eligible THEN
          UPDATE public.inventory
          SET committed_quantity = GREATEST(0, committed_quantity - item.quantity),
              reserved_quantity = reserved_quantity + item.quantity
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        ELSE
          UPDATE public.inventory
          SET reserved_quantity = reserved_quantity + item.quantity
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        END IF;
      END IF;
    END LOOP;

  -- =========================================================================
  -- CASO 3: El pedido se DEVUELVE de mesa ("En preparación"/"Pickeado") a "En procesamiento"
  -- =========================================================================
  ELSIF v_new_wms = 'En procesamiento'
        AND v_old_wms IN ('En preparación', 'Pickeado')
        AND v_old_wms NOT IN ('Listo para retiro', 'Despachado', 'Entregado')
        AND NOT v_was_deducted
        AND NOT v_is_deducted THEN

    FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
      SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
      IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
        INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
        VALUES (item.product_id, item.warehouse_id, 0, 0, 0, 0)
        ON CONFLICT (product_id, warehouse_id) DO NOTHING;

        UPDATE public.inventory
        SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
        WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;

        IF v_is_eligible THEN
          UPDATE public.inventory
          SET committed_quantity = committed_quantity + item.quantity
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        END IF;
      END IF;
    END LOOP;

  -- =========================================================================
  -- CASO 4: El pedido se CANCELA o ARCHIVA en WMS antes de salir físicamente
  -- =========================================================================
  ELSIF v_new_wms IN ('Cancelado', 'Archivado')
        AND v_old_wms NOT IN ('Cancelado', 'Archivado', 'Listo para retiro', 'Despachado', 'Entregado')
        AND NOT v_was_deducted THEN

    FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
      SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
      IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
        IF v_old_wms IN ('En preparación', 'Pickeado') THEN
          UPDATE public.inventory
          SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        ELSIF v_was_eligible THEN
          UPDATE public.inventory
          SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        END IF;
      END IF;
    END LOOP;

  -- =========================================================================
  -- CASO 5: Transición de Elegibilidad de Stock en Estante ('En procesamiento')
  -- =========================================================================
  ELSIF v_new_wms = 'En procesamiento'
        AND v_old_wms IN ('En procesamiento', 'Cancelado', 'Archivado', 'Incidencia')
        AND NOT v_was_deducted
        AND NOT v_is_deducted THEN
    IF NOT v_was_eligible AND v_is_eligible THEN
      FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
        SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
        IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
          INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
          VALUES (item.product_id, item.warehouse_id, 0, 0, 0, 0)
          ON CONFLICT (product_id, warehouse_id) DO NOTHING;

          UPDATE public.inventory
          SET committed_quantity = committed_quantity + item.quantity
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        END IF;
      END LOOP;
    ELSIF v_was_eligible AND NOT v_is_eligible THEN
      FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
        SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
        IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
          UPDATE public.inventory
          SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
          WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
        END IF;
      END LOOP;
    END IF;

  -- =========================================================================
  -- CASO 6: Cambio directo de stock_descontado en un pedido activo (ej. reverso Kardex)
  -- =========================================================================
  ELSIF v_new_wms NOT IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
        AND v_was_deducted IS DISTINCT FROM v_is_deducted THEN

    IF v_was_deducted AND NOT v_is_deducted THEN
      -- Se reversó la salida física: reincorporar el pedido a reserved_quantity o committed_quantity
      FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
        SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
        IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
          INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
          VALUES (item.product_id, item.warehouse_id, 0, 0, 0, 0)
          ON CONFLICT (product_id, warehouse_id) DO NOTHING;

          IF v_new_wms IN ('En preparación', 'Pickeado') THEN
            UPDATE public.inventory
            SET reserved_quantity = reserved_quantity + item.quantity
            WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
          ELSIF v_is_eligible THEN
            UPDATE public.inventory
            SET committed_quantity = committed_quantity + item.quantity
            WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
          END IF;
        END IF;
      END LOOP;

    ELSIF NOT v_was_deducted AND v_is_deducted THEN
      -- Se marcó stock_descontado = TRUE sin salir de estado activo: liberar su reserva/compromiso previo
      FOR item IN SELECT * FROM public.order_items WHERE order_id = NEW.id LOOP
        SELECT COALESCE(is_virtual, false) INTO v_is_virtual FROM public.products WHERE id = item.product_id;
        IF NOT v_is_virtual AND item.warehouse_id IS NOT NULL THEN
          IF v_old_wms IN ('En preparación', 'Pickeado') THEN
            UPDATE public.inventory
            SET reserved_quantity = GREATEST(0, reserved_quantity - item.quantity)
            WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
          ELSIF v_old_wms NOT IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado') AND v_was_eligible THEN
            UPDATE public.inventory
            SET committed_quantity = GREATEST(0, committed_quantity - item.quantity)
            WHERE product_id = item.product_id AND warehouse_id = item.warehouse_id;
          END IF;
        END IF;
      END LOOP;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;


-- =========================================================================================
-- 3. recalculate_committed_stock(): EXCLUIR SIEMPRE stock_descontado = TRUE (CERO DOBLE DESCUENTO)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.recalculate_committed_stock()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  r RECORD;
BEGIN
  UPDATE public.inventory
  SET committed_quantity = 0,
      reserved_quantity = 0
  WHERE id IS NOT NULL;

  FOR r IN
    SELECT oi.product_id, oi.warehouse_id, SUM(oi.quantity) AS total_committed
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    JOIN public.products p ON p.id = oi.product_id
    WHERE COALESCE(p.is_virtual, FALSE) = FALSE
      AND COALESCE(o.stock_descontado, FALSE) = FALSE
      AND COALESCE(o.estado_wms, 'En procesamiento') NOT IN ('En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
      AND public.should_process_order_stock(o.id)
      AND public.is_order_stock_eligible(o)
    GROUP BY oi.product_id, oi.warehouse_id
  LOOP
    IF r.warehouse_id IS NOT NULL AND r.product_id IS NOT NULL THEN
      INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
      VALUES (r.product_id, r.warehouse_id, 0, 0, 0, 0)
      ON CONFLICT (product_id, warehouse_id) DO NOTHING;

      UPDATE public.inventory
      SET committed_quantity = r.total_committed
      WHERE product_id = r.product_id AND warehouse_id = r.warehouse_id;
    END IF;
  END LOOP;

  FOR r IN
    SELECT oi.product_id, oi.warehouse_id, SUM(oi.quantity) AS total_reserved
    FROM public.order_items oi
    JOIN public.orders o ON o.id = oi.order_id
    JOIN public.products p ON p.id = oi.product_id
    WHERE COALESCE(p.is_virtual, FALSE) = FALSE
      AND COALESCE(o.stock_descontado, FALSE) = FALSE
      AND o.estado_wms IN ('En preparación', 'Pickeado')
      AND public.should_process_order_stock(o.id)
    GROUP BY oi.product_id, oi.warehouse_id
  LOOP
    IF r.warehouse_id IS NOT NULL AND r.product_id IS NOT NULL THEN
      INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
      VALUES (r.product_id, r.warehouse_id, 0, 0, 0, 0)
      ON CONFLICT (product_id, warehouse_id) DO NOTHING;

      UPDATE public.inventory
      SET reserved_quantity = r.total_reserved
      WHERE product_id = r.product_id AND warehouse_id = r.warehouse_id;
    END IF;
  END LOOP;
END;
$function$;


-- =========================================================================================
-- 4. reverse_kardex_movement(): LIMPIAR dispatched_at AL REVERSAR SALIDAS EN PEDIDOS ACTIVOS
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.reverse_kardex_movement(
  p_movement_id UUID,
  p_reason TEXT,
  p_sync_order_flag BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mov public.movements;
  v_clean_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_user_email TEXT;
  v_actor_name TEXT;
  v_counter_type TEXT;
  v_delta INTEGER;
  v_prev_net INTEGER;
  v_new_net INTEGER;
  v_delta_res JSONB;
  v_rev_mov_id UUID;
  v_sku TEXT;
  v_prod_name TEXT;
  v_comercio TEXT;
  v_wh_name TEXT;
  v_ref_doc TEXT;
  v_order public.orders;
  v_remaining_active_outs INTEGER := 0;
  v_order_flag_reset BOOLEAN := FALSE;
  v_order_num TEXT;
  v_order_estado_wms TEXT;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Solo un Administrador puede reversar movimientos del Kardex.';
  END IF;

  IF LENGTH(v_clean_reason) < 5 THEN
    RAISE EXCEPTION 'MOTIVO_REQUERIDO: Debes ingresar un motivo de auditoría válido (mínimo 5 caracteres) para reversar este movimiento.';
  END IF;

  SELECT * INTO v_mov FROM public.movements WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MOVIMIENTO_NO_ENCONTRADO: El movimiento de Kardex solicitado no existe.';
  END IF;

  IF v_mov.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_YA_REVERSADO: Este movimiento ya fue reversado el % por %.',
      TO_CHAR(v_mov.reversed_at AT TIME ZONE 'America/Santiago', 'DD-MM-YYYY HH24:MI'),
      COALESCE(v_mov.reversed_by_name, 'Admin');
  END IF;
  IF v_mov.reversed_from_movement_id IS NOT NULL THEN
    RAISE EXCEPTION 'CONTRAMOVIMIENTO_BLOQUEADO: Esta fila ya corresponde a un contramovimiento de reverso y no puede volver a reversarse en cadena.';
  END IF;
  IF v_mov.transfer_id IS NOT NULL OR COALESCE(v_mov.reference_doc, '') ~* '\[#TRF-[A-Z0-9-]+\]' THEN
    RAISE EXCEPTION 'TRANSFER_MOVEMENT_BLOCKED: Este movimiento pertenece a una Transferencia entre Bodegas. Para mantener cuadradas bodega origen y destino, reviértela desde el módulo de Transferencias.';
  END IF;
  IF v_mov.type NOT IN ('in', 'out') OR COALESCE(v_mov.quantity, 0) <= 0 THEN
    RAISE EXCEPTION 'MOVIMIENTO_INVALIDO: Tipo o cantidad de movimiento no válida para reverso.';
  END IF;
  IF v_mov.product_id IS NULL OR v_mov.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_INCOMPLETO: Este movimiento no tiene producto o bodega asignada y no puede reversarse automáticamente.';
  END IF;

  SELECT email, COALESCE(NULLIF(TRIM(raw_user_meta_data->>'full_name'), ''), NULLIF(TRIM(raw_user_meta_data->>'name'), ''), email, 'Admin')
  INTO v_user_email, v_actor_name
  FROM auth.users WHERE id = auth.uid();
  v_user_email := COALESCE(v_user_email, 'Admin');
  v_actor_name := COALESCE(v_actor_name, v_user_email, 'Admin');

  SELECT COALESCE(sku, 'SIN-SKU'), COALESCE(name, 'Producto'), COALESCE(comercio, '')
  INTO v_sku, v_prod_name, v_comercio
  FROM public.products WHERE id = v_mov.product_id;

  SELECT COALESCE(name, 'Bodega Principal') INTO v_wh_name
  FROM public.warehouses WHERE id = v_mov.warehouse_id;

  v_counter_type := CASE WHEN v_mov.type = 'out' THEN 'in' ELSE 'out' END;
  v_delta := CASE WHEN v_mov.type = 'out' THEN v_mov.quantity ELSE -v_mov.quantity END;

  -- Validar stock neto suficiente solo al reversar un ingreso ('in' -> delta negativo)
  SELECT COALESCE(quantity, 0) - COALESCE(deficit_quantity, 0)
  INTO v_prev_net
  FROM public.inventory
  WHERE product_id = v_mov.product_id AND warehouse_id = v_mov.warehouse_id
  FOR UPDATE;

  v_prev_net := COALESCE(v_prev_net, 0);
  IF v_delta < 0 AND (v_prev_net + v_delta) < 0 THEN
    RAISE EXCEPTION 'INSUFFICIENT_STOCK_FOR_REVERSAL: No se puede reversar este ingreso de % un. del SKU % porque % solo tiene % un. netas disponibles (el stock no puede quedar negativo).',
      v_mov.quantity, v_sku, v_wh_name, v_prev_net;
  END IF;

  v_delta_res := public.apply_inventory_stock_delta(v_mov.product_id, v_mov.warehouse_id, v_delta);
  v_prev_net := (v_delta_res->>'prev_net')::integer;
  v_new_net := (v_delta_res->>'new_net')::integer;

  v_ref_doc := 'Reverso Kardex [' || COALESCE(NULLIF(TRIM(v_mov.reference_doc), ''), 'Mov ' || LEFT(v_mov.id::text, 8)) || '] · ' || LEFT(v_clean_reason, 140);

  INSERT INTO public.movements (
    product_id, warehouse_id, type, quantity, date, order_id, reference_doc, created_by_name, reversed_from_movement_id
  ) VALUES (
    v_mov.product_id, v_mov.warehouse_id, v_counter_type, v_mov.quantity, NOW(), v_mov.order_id, v_ref_doc, v_actor_name, v_mov.id
  ) RETURNING id INTO v_rev_mov_id;

  UPDATE public.movements
  SET reversed_at = NOW(), reversed_by = auth.uid(), reversed_by_name = v_actor_name,
      reversal_reason = v_clean_reason, reversal_movement_id = v_rev_mov_id
  WHERE id = v_mov.id;

  IF v_mov.order_id IS NOT NULL THEN
    SELECT * INTO v_order FROM public.orders WHERE id = v_mov.order_id FOR UPDATE;
    IF FOUND THEN
      v_order_num := COALESCE(NULLIF(TRIM(v_order.external_order_number), ''), v_order.id::text);
      v_order_estado_wms := v_order.estado_wms;

      IF v_mov.type = 'out' AND p_sync_order_flag AND COALESCE(v_order.estado_wms, '') <> 'Entregado' THEN
        SELECT COUNT(*)::integer INTO v_remaining_active_outs
        FROM public.movements
        WHERE order_id = v_order.id AND type = 'out' AND reversed_at IS NULL;

        IF v_remaining_active_outs = 0 AND COALESCE(v_order.stock_descontado, FALSE) = TRUE THEN
          UPDATE public.orders
          SET stock_descontado = FALSE,
              stock_descontado_at = NULL,
              dispatched_at = CASE
                WHEN COALESCE(estado_wms, 'En procesamiento') IN ('En procesamiento', 'En preparación', 'Pickeado')
                THEN NULL
                ELSE dispatched_at
              END
          WHERE id = v_order.id;
          v_order_flag_reset := TRUE;
        END IF;
      END IF;

      INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
      VALUES (
        v_order.id, auth.uid(), v_user_email, 'Reverso de Movimiento Kardex (Admin)',
        jsonb_build_object(
          'movement_id', v_mov.id, 'reversal_movement_id', v_rev_mov_id, 'sku', v_sku,
          'warehouse_name', v_wh_name, 'original_type', v_mov.type, 'reversal_type', v_counter_type,
          'quantity', v_mov.quantity, 'previous_stock', v_prev_net, 'new_stock', v_new_net,
          'order_stock_descontado_reset', v_order_flag_reset, 'reason', v_clean_reason,
          'changes', jsonb_build_array(
            'Reverso manual en Kardex de ' ||
            CASE WHEN v_mov.type = 'out' THEN 'Salida (-' ELSE 'Ingreso (+' END || v_mov.quantity || ') SKU ' || v_sku ||
            ' en ' || v_wh_name || ' (' || v_prev_net || ' -> ' || v_new_net || '). Motivo: ' || v_clean_reason ||
            CASE WHEN v_order_flag_reset THEN ' [Indicador stock_descontado restablecido a false]' ELSE '' END
          )
        )
      );
    END IF;
  END IF;

  INSERT INTO public.kardex_audit_logs (
    action, user_id, user_email, user_name, movement_id, reversal_movement_id, order_id,
    product_id, warehouse_id, original_type, reversal_type, quantity, reason, metadata
  ) VALUES (
    'reverse_movement', auth.uid(), v_user_email, v_actor_name, v_mov.id, v_rev_mov_id, v_mov.order_id,
    v_mov.product_id, v_mov.warehouse_id, v_mov.type, v_counter_type, v_mov.quantity, v_clean_reason,
    jsonb_build_object(
      'sku', v_sku, 'product_name', v_prod_name, 'comercio', v_comercio, 'warehouse_name', v_wh_name,
      'previous_stock', v_prev_net, 'new_stock', v_new_net, 'original_reference_doc', v_mov.reference_doc,
      'original_date', v_mov.date, 'order_number', v_order_num, 'order_estado_wms', v_order_estado_wms,
      'order_stock_descontado_reset', v_order_flag_reset
    )
  );

  RETURN jsonb_build_object(
    'ok', true, 'movement_id', v_mov.id, 'reversal_movement_id', v_rev_mov_id,
    'product_id', v_mov.product_id, 'sku', v_sku, 'warehouse_id', v_mov.warehouse_id,
    'warehouse_name', v_wh_name, 'original_type', v_mov.type, 'reversal_type', v_counter_type,
    'quantity', v_mov.quantity, 'previous_stock', v_prev_net, 'new_stock', v_new_net,
    'order_id', v_mov.order_id, 'order_stock_descontado_reset', v_order_flag_reset
  );
END;
$$;


-- =========================================================================================
-- 5. SANEAMIENTO INMEDIATO: RECALCULAR reserved_quantity Y committed_quantity EN PRODUCCIÓN
-- =========================================================================================
SELECT public.recalculate_committed_stock();

COMMIT;
