-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN DEFINITIVA: DÉFICIT INTERNO 0 (-N), SINCRONIZACIÓN ATÓMICA DE
--              BODEGA DE PEDIDOS Y MONITOR DE SALUD / CUADRATURA KARDEX vs INVENTARIO
-- Fecha: 2026-12-10 (Secuencia 20261216)
-- =========================================================================================
-- Resuelve de raíz 4 causas estructurales de descuadre entre Inventario y Kardex:
--   1. Conservación exacta de stock sin truncado silencioso a 0:
--      - Agrega inventory.deficit_quantity (>= 0) y columna generada net_quantity
--        (quantity - deficit_quantity), manteniendo intacto CHECK (quantity >= 0) para
--        cero impacto en integraciones externas, APIs de clientes y portal seller.
--      - Cuando una salida física forzada (transporte/picker) ocurre sin stock en la bodega,
--        se registra 0 (-N) vía apply_inventory_stock_delta(), preservando el Stock Global
--        exacto y permitiendo que ingresos/reubicaciones posteriores absorban el déficit sin
--        crear unidades fantasma.
--   2. Orden correcto de sincronización sucursal_pickeo -> order_items.warehouse_id:
--      - Reemplaza el trigger AFTER UPDATE (on_order_sucursal_updated) por un trigger
--        BEFORE UPDATE (ab_04_sync_order_warehouse_from_sucursal) que corre ANTES de
--        on_order_before_dispatch y on_order_stock_change, solo en pedidos no descontados,
--        respetando order_items.warehouse_override = TRUE cuando existe elección explícita.
--      - Endurece assign_default_warehouse(), handle_new_order_item(),
--        handle_update_order_item() y recalculate_committed_stock() asegurando la fila de
--        inventory (ON CONFLICT DO NOTHING) antes de mover reservas/compromisos y alineando
--        pedidos RETIRO / POS a su bodega física desde la inserción.
--   3. Validación de disponible real (quantity - reserved_quantity) al preparar pedidos:
--      - Evita doble asignación de una misma unidad física en mesa.
--   4. Doble Check Global y Monitor de Salud + Cuadratura Auditada:
--      - RPC get_inventory_health_summary(p_comercio, p_include_central)
--      - RPC reconcile_inventory_kardex_pair(p_product_id, p_warehouse_id, p_mode, p_reason)
-- =========================================================================================

BEGIN;

-- =========================================================================================
-- 1. ESQUEMA: deficit_quantity + net_quantity en public.inventory, warehouse_override en order_items
-- =========================================================================================
ALTER TABLE public.inventory
  ADD COLUMN IF NOT EXISTS deficit_quantity INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.inventory'::regclass
      AND conname = 'inventory_deficit_quantity_check'
  ) THEN
    ALTER TABLE public.inventory
      ADD CONSTRAINT inventory_deficit_quantity_check CHECK (deficit_quantity >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.inventory'::regclass
      AND conname = 'inventory_no_simultaneous_qty_and_deficit'
  ) THEN
    ALTER TABLE public.inventory
      ADD CONSTRAINT inventory_no_simultaneous_qty_and_deficit CHECK (NOT (quantity > 0 AND deficit_quantity > 0));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'inventory'
      AND column_name = 'net_quantity'
  ) THEN
    ALTER TABLE public.inventory
      ADD COLUMN net_quantity INTEGER GENERATED ALWAYS AS (quantity - deficit_quantity) STORED;
  END IF;
END $$;

COMMENT ON COLUMN public.inventory.deficit_quantity IS
  'Unidades en déficit interno (mostradas como 0 (-N) en Admin) cuando una salida física forzada ocurrió sin stock en esta bodega. Se absorbe automáticamente antes de sumar stock positivo.';
COMMENT ON COLUMN public.inventory.net_quantity IS
  'Saldo contable neto con signo (quantity - deficit_quantity) para cuadratura exacta por bodega y Stock Global.';

CREATE INDEX IF NOT EXISTS idx_inventory_deficit_positive
  ON public.inventory (product_id, warehouse_id)
  WHERE deficit_quantity > 0;

ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS warehouse_override BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.order_items.warehouse_override IS
  'TRUE cuando el operador eligió explícitamente descontar stock desde una bodega distinta a la sucursal de preparación.';


-- =========================================================================================
-- 2. HELPERS CANÓNICOS: RESOLUCIÓN DE BODEGA POR SUCURSAL Y DELTA ATÓMICO CON DÉFICIT
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.resolve_warehouse_id_from_sucursal(p_sucursal TEXT)
RETURNS UUID
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_s TEXT := LOWER(TRIM(COALESCE(p_sucursal, '')));
BEGIN
  IF v_s = '' THEN
    RETURN NULL;
  END IF;

  IF v_s LIKE '%ñuñoa%' OR v_s LIKE '%nunoa%' THEN
    RETURN '973da888-8a63-4790-a08f-919e1af41a93'::uuid; -- Matriz Ñuñoa
  ELSIF v_s LIKE '%la reina%' OR v_s LIKE '%reina%' THEN
    RETURN '414605cb-f926-43d2-8bd2-d9509f7b458a'::uuid; -- CDD La Reina
  ELSIF v_s LIKE '%recoleta%' THEN
    RETURN '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a'::uuid; -- CDD Recoleta
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_inventory_stock_delta(
  p_product_id UUID,
  p_warehouse_id UUID,
  p_delta INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv_id UUID;
  v_prev_qty INTEGER := 0;
  v_prev_def INTEGER := 0;
  v_prev_net INTEGER := 0;
  v_new_net INTEGER := 0;
  v_new_qty INTEGER := 0;
  v_new_def INTEGER := 0;
BEGIN
  IF p_product_id IS NULL OR p_warehouse_id IS NULL THEN
    RETURN jsonb_build_object(
      'skipped', true,
      'prev_qty', 0, 'prev_deficit', 0, 'prev_net', 0,
      'new_qty', 0, 'new_deficit', 0, 'new_net', 0
    );
  END IF;

  INSERT INTO public.inventory (
    product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity
  ) VALUES (
    p_product_id, p_warehouse_id, 0, 0, 0, 0
  )
  ON CONFLICT (product_id, warehouse_id) DO NOTHING;

  SELECT id, COALESCE(quantity, 0), COALESCE(deficit_quantity, 0)
  INTO v_inv_id, v_prev_qty, v_prev_def
  FROM public.inventory
  WHERE product_id = p_product_id
    AND warehouse_id = p_warehouse_id
  FOR UPDATE;

  v_prev_net := v_prev_qty - v_prev_def;
  v_new_net := v_prev_net + COALESCE(p_delta, 0);
  v_new_qty := GREATEST(0, v_new_net);
  v_new_def := GREATEST(0, -v_new_net);

  UPDATE public.inventory
  SET quantity = v_new_qty,
      deficit_quantity = v_new_def,
      updated_at = NOW()
  WHERE id = v_inv_id;

  RETURN jsonb_build_object(
    'skipped', false,
    'inventory_id', v_inv_id,
    'prev_qty', v_prev_qty,
    'prev_deficit', v_prev_def,
    'prev_net', v_prev_net,
    'new_qty', v_new_qty,
    'new_deficit', v_new_def,
    'new_net', v_new_net
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_inventory_stock_delta(UUID, UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_inventory_stock_delta(UUID, UUID, INTEGER) TO service_role;


-- =========================================================================================
-- 3. SINCRONIZACIÓN TEMPRANA DE BODEGA EN PEDIDOS E ÍTEMS (BEFORE UPDATE + INSERT HARDENING)
-- =========================================================================================

-- 3.1 Eliminar trigger legado AFTER UPDATE que corría tarde y tocaba pedidos despachados
DROP TRIGGER IF EXISTS on_order_sucursal_updated ON public.orders;

-- 3.2 Nuevo trigger BEFORE UPDATE (prefijo ab_04_: corre ANTES de on_order_before_dispatch y on_order_stock_change)
CREATE OR REPLACE FUNCTION public.sync_order_warehouse_before_stock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_target_wh UUID;
BEGIN
  -- Solo sincronizar si cambió sucursal_pickeo y el pedido aún NO salió físicamente / NO descontó stock
  IF NEW.sucursal_pickeo IS DISTINCT FROM OLD.sucursal_pickeo
     AND COALESCE(OLD.stock_descontado, FALSE) = FALSE
     AND COALESCE(OLD.estado_wms, 'En procesamiento') NOT IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado')
  THEN
    v_target_wh := public.resolve_warehouse_id_from_sucursal(NEW.sucursal_pickeo);

    IF v_target_wh IS NOT NULL THEN
      UPDATE public.order_items
      SET warehouse_id = v_target_wh
      WHERE order_id = NEW.id
        AND COALESCE(warehouse_override, FALSE) = FALSE
        AND warehouse_id IS DISTINCT FROM v_target_wh;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ab_04_sync_order_warehouse_from_sucursal ON public.orders;
CREATE TRIGGER ab_04_sync_order_warehouse_from_sucursal
  BEFORE UPDATE OF sucursal_pickeo ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_order_warehouse_before_stock();


-- 3.3 Endurecer assign_default_warehouse() en public.order_items
--     - Si warehouse_id IS NULL: resuelve por sucursal_pickeo -> default_warehouse_id -> Bodega Central
--     - En INSERT sin warehouse_override: si la orden es RETIRO o SHOP POINT (POS) con sucursal/operador
--       físico explícito (ej: Retiro en Punto Ñuñoa), alinea automáticamente a esa bodega física para
--       que nunca nazca asignada a otra bodega por default_warehouse_id.
CREATE OR REPLACE FUNCTION public.assign_default_warehouse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_default_warehouse_id UUID := 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09'; -- Bodega Central
  v_sucursal TEXT;
  v_operador TEXT;
  v_cat TEXT;
  v_comercio TEXT;
  v_comercio_default_wh UUID;
  v_resolved_wh UUID;
  v_retiro_wh UUID;
BEGIN
  SELECT sucursal_pickeo, operador, categoria_entrega, comercio
  INTO v_sucursal, v_operador, v_cat, v_comercio
  FROM public.orders
  WHERE id = NEW.order_id;

  -- En INSERT sin override explícito: pedidos RETIRO / POS siempre nacen en su sucursal física
  IF TG_OP = 'INSERT'
     AND COALESCE(NEW.warehouse_override, FALSE) = FALSE
     AND UPPER(TRIM(COALESCE(v_cat, ''))) IN ('RETIRO', 'SHOP POINT (POS)', 'SHOP POINT', 'POS')
  THEN
    v_retiro_wh := COALESCE(
      public.resolve_warehouse_id_from_sucursal(v_sucursal),
      public.resolve_warehouse_id_from_sucursal(v_operador)
    );
    IF v_retiro_wh IS NOT NULL THEN
      NEW.warehouse_id := v_retiro_wh;
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.warehouse_id IS NULL THEN
    -- 1. Resolver por sucursal_pickeo del pedido
    v_resolved_wh := public.resolve_warehouse_id_from_sucursal(v_sucursal);

    -- 2. Resolver por default_warehouse_id del comercio
    IF v_resolved_wh IS NULL AND v_comercio IS NOT NULL THEN
      SELECT default_warehouse_id INTO v_comercio_default_wh
      FROM public.comercios_adicional_config
      WHERE comercio = v_comercio;

      IF v_comercio_default_wh IS NOT NULL THEN
        v_resolved_wh := v_comercio_default_wh;
      END IF;
    END IF;

    -- 3. Fallback a Bodega Central
    NEW.warehouse_id := COALESCE(v_resolved_wh, v_default_warehouse_id);
  END IF;

  RETURN NEW;
END;
$$;


-- 3.4 Endurecer handle_new_order_item() y handle_update_order_item() para garantizar existencia
--     de la fila en public.inventory antes de sumar reserved_quantity o committed_quantity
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

  IF v_wms_status IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado') THEN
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
  IF v_wms_status IN ('Listo para retiro', 'Despachado', 'Entregado', 'Cancelado', 'Archivado') THEN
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


-- =========================================================================================
-- 4. VALIDACIÓN DE STOCK DISPONIBLE REAL + DESCUENTO SIN TRUNCADO SILENCIOSO (0 (-N))
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.validate_order_stock_before_dispatch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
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
  v_order_num TEXT;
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

  v_is_physical_auto := (COALESCE(current_setting('app.physical_carrier_transition', true), 'false') = 'true')
                        OR (COALESCE(current_setting('app.picker_completed_transition', true), 'false') = 'true')
                        OR (NEW.closed_by_automation IS NOT NULL)
                        OR (NEW.estado_wms = 'Listo para retiro' AND COALESCE(OLD.estado_wms, '') IN ('En preparación', 'Pickeado'));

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
          v_wh_name := COALESCE(v_wh_name, 'Bodega Física');
          EXIT;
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
              'El pedido ' || v_order_num || ' (' || COALESCE(NEW.comercio, 'Sin comercio') || ') avanzó automáticamente a "' || NEW.estado_wms || '" tras confirmación física de picking/transporte/retiro, pero en sistema faltaban ' || v_missing_qty || ' un. del SKU ' || v_missing_sku || ' en ' || v_wh_name || '. Se mantuvo el estado real del pedido y el déficit quedó marcado como 0 (-' || v_missing_qty || ') para revisión de traslado o bodega de descuento.',
              'stock',
              'alto',
              'pendiente',
              'Revisar en Monitor de Salud de Inventario si el pedido salió desde otra bodega o falta registrar un traslado hacia ' || v_wh_name || '.'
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
              'El pedido ' || v_order_num || ' no se pudo pasar manualmente a "' || COALESCE(NEW.estado_wms, 'salida') || '" por falta de stock disponible del SKU ' || v_missing_sku || ' en la bodega ' || v_wh_name || ' (Faltan ' || v_missing_qty || ' un.).',
              'stock',
              'critico',
              'pendiente',
              ''
            );
          END IF;

          RAISE EXCEPTION 'Stock físico disponible insuficiente en % para SKU % (faltan % un., considerando unidades ya en mesa).', v_wh_name, v_missing_sku, v_missing_qty;
        END IF;
      END IF;
  END IF;

  RETURN NEW;
END;
$function$;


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
BEGIN
  v_old_wms := COALESCE(OLD.estado_wms, 'En procesamiento');
  v_new_wms := COALESCE(NEW.estado_wms, 'En procesamiento');
  v_order_num := COALESCE(NEW.external_order_number, NEW.id::text);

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

    IF COALESCE(OLD.stock_descontado, false) = true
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
  -- CASO 2: El pedido pasa a "En preparación" o "Pickeado" (solo si aún no salió físicamente)
  -- =========================================================================
  ELSIF v_new_wms IN ('En preparación', 'Pickeado')
        AND v_old_wms NOT IN ('En preparación', 'Pickeado', 'Listo para retiro', 'Despachado', 'Entregado')
        AND COALESCE(OLD.stock_descontado, false) = false THEN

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
        AND COALESCE(OLD.stock_descontado, false) = false THEN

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
        AND v_old_wms NOT IN ('Cancelado', 'Archivado', 'Listo para retiro', 'Despachado', 'Entregado') THEN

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
        AND COALESCE(OLD.stock_descontado, false) = false THEN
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
  END IF;

  RETURN NEW;
END;
$function$;


-- =========================================================================================
-- 5. ACTUALIZAR RPCs DE CAMBIO DE BODEGA, AJUSTE, REVERSO Y RECÁLCULO PARA USAR DÉFICIT NETO
-- =========================================================================================

-- 5.1 change_orders_stock_warehouse: conserva masa con apply_inventory_stock_delta (nunca crea +1 fantasma)
CREATE OR REPLACE FUNCTION public.change_orders_stock_warehouse(
  p_order_ids UUID[],
  p_target_warehouse_id UUID,
  p_sync_sucursal BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_order_id UUID;
  v_target_wh UUID;
  v_old_wh UUID;
  v_sucursal_pickeo TEXT;
  v_estado_wms TEXT;
  v_stock_descontado BOOLEAN;
  v_item RECORD;
  v_target_sucursal_name TEXT;
  v_updated_orders_count INT := 0;
  v_updated_items_count INT := 0;
  v_adjusted_physical_count INT := 0;
  v_kardex_updated_count INT := 0;
  v_is_override BOOLEAN := FALSE;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Se requieren privilegios de administrador para cambiar bodegas de stock.';
  END IF;

  IF p_target_warehouse_id IS NOT NULL THEN
    IF p_target_warehouse_id = '973da888-8a63-4790-a08f-919e1af41a93' THEN
      v_target_sucursal_name := 'Sucursal Ñuñoa';
    ELSIF p_target_warehouse_id = '414605cb-f926-43d2-8bd2-d9509f7b458a' THEN
      v_target_sucursal_name := 'Sucursal La Reina';
    ELSIF p_target_warehouse_id = '1e3395fc-bc24-48e5-8c3c-04e8a0f7c32a' THEN
      v_target_sucursal_name := 'Sucursal Recoleta';
    ELSIF p_target_warehouse_id = 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09' THEN
      v_target_sucursal_name := 'Sucursal Virtual (Hub)';
    END IF;
  END IF;

  FOREACH v_order_id IN ARRAY p_order_ids LOOP
    SELECT sucursal_pickeo, estado_wms, COALESCE(stock_descontado, false)
    INTO v_sucursal_pickeo, v_estado_wms, v_stock_descontado
    FROM public.orders
    WHERE id = v_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    IF p_target_warehouse_id IS NULL THEN
      v_target_wh := COALESCE(
        public.resolve_warehouse_id_from_sucursal(v_sucursal_pickeo),
        'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09'::uuid
      );
      v_is_override := FALSE;
    ELSE
      v_target_wh := p_target_warehouse_id;
      v_is_override := (NOT COALESCE(p_sync_sucursal, FALSE))
        AND (public.resolve_warehouse_id_from_sucursal(v_sucursal_pickeo) IS DISTINCT FROM v_target_wh);
    END IF;

    FOR v_item IN
      SELECT oi.id, oi.product_id, oi.warehouse_id, oi.quantity, COALESCE(p.is_virtual, false) AS is_virtual
      FROM public.order_items oi
      LEFT JOIN public.products p ON p.id = oi.product_id
      WHERE oi.order_id = v_order_id
    LOOP
      v_old_wh := v_item.warehouse_id;
      IF v_old_wh IS NOT DISTINCT FROM v_target_wh THEN
        CONTINUE;
      END IF;

      UPDATE public.order_items
      SET warehouse_id = v_target_wh,
          warehouse_override = v_is_override
      WHERE id = v_item.id;

      v_updated_items_count := v_updated_items_count + 1;

      IF v_item.is_virtual OR v_item.product_id IS NULL THEN
        CONTINUE;
      END IF;

      -- Si el pedido ya salió físicamente: aplicar deltas netos (absorbe déficit si existía y registra déficit si falta)
      IF v_estado_wms IN ('Listo para retiro', 'Despachado', 'Entregado') OR v_stock_descontado = true THEN
        IF v_old_wh IS NOT NULL THEN
          PERFORM public.apply_inventory_stock_delta(v_item.product_id, v_old_wh, v_item.quantity);
        END IF;

        PERFORM public.apply_inventory_stock_delta(v_item.product_id, v_target_wh, -v_item.quantity);
        v_adjusted_physical_count := v_adjusted_physical_count + 1;

        UPDATE public.movements
        SET warehouse_id = v_target_wh
        WHERE order_id = v_order_id
          AND product_id = v_item.product_id
          AND type = 'out'
          AND reversed_at IS NULL;

        IF FOUND THEN
          v_kardex_updated_count := v_kardex_updated_count + 1;
        END IF;
      END IF;
    END LOOP;

    IF p_sync_sucursal AND v_target_sucursal_name IS NOT NULL THEN
      UPDATE public.orders
      SET sucursal_pickeo = v_target_sucursal_name
      WHERE id = v_order_id AND (sucursal_pickeo IS DISTINCT FROM v_target_sucursal_name);
    END IF;

    v_updated_orders_count := v_updated_orders_count + 1;
  END LOOP;

  PERFORM public.recalculate_committed_stock();

  RETURN jsonb_build_object(
    'success', true,
    'orders_count', v_updated_orders_count,
    'items_count', v_updated_items_count,
    'physical_adjustments', v_adjusted_physical_count,
    'kardex_movements_updated', v_kardex_updated_count
  );
END;
$function$;


-- 5.2 recalculate_committed_stock: garantiza existencia de fila inventory antes de asignar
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


-- 5.3 adjust_inventory_stock_atomic: respeta y absorbe deficit_quantity automáticamente
CREATE OR REPLACE FUNCTION public.adjust_inventory_stock_atomic(
  p_warehouse_id UUID,
  p_mode TEXT,
  p_items JSONB,
  p_comment TEXT,
  p_movement_date TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode TEXT := LOWER(TRIM(COALESCE(p_mode, 'delta')));
  v_clean_comment TEXT := TRIM(COALESCE(p_comment, ''));
  v_caller_uid UUID := auth.uid();
  v_is_privileged BOOLEAN := FALSE;
  v_profile_comercio TEXT := '';
  v_wh_exists BOOLEAN := FALSE;
  v_mov_date TIMESTAMPTZ := NOW();
  v_item RECORD;
  v_prod RECORD;
  v_inv_id UUID;
  v_prev_qty INTEGER;
  v_prev_def INTEGER;
  v_prev_net INTEGER;
  v_delta INTEGER;
  v_new_net INTEGER;
  v_new_qty INTEGER;
  v_new_def INTEGER;
  v_mov_type TEXT;
  v_mov_id UUID;
  v_modified_ids UUID[] := ARRAY[]::UUID[];
  v_results JSONB := '[]'::JSONB;
BEGIN
  IF p_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'BODEGA_REQUERIDA: Debes seleccionar una bodega destino.';
  END IF;
  IF v_mode NOT IN ('delta', 'set') THEN
    RAISE EXCEPTION 'MODO_INVALIDO: Modo de ajuste no soportado (%). Usa "delta" o "set".', v_mode;
  END IF;
  IF LENGTH(v_clean_comment) = 0 THEN
    RAISE EXCEPTION 'COMENTARIO_REQUERIDO: Debes ingresar un comentario de referencia.';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'ITEMS_REQUERIDOS: Debes incluir al menos un producto para ajustar.';
  END IF;

  IF v_mode = 'delta' AND p_movement_date IS NOT NULL THEN
    IF p_movement_date > NOW() + INTERVAL '5 minutes' THEN
      RAISE EXCEPTION 'FECHA_FUTURA: La fecha del movimiento no puede ser futura.';
    END IF;
    v_mov_date := p_movement_date;
  ELSE
    v_mov_date := NOW();
  END IF;

  SELECT EXISTS(SELECT 1 FROM public.warehouses WHERE id = p_warehouse_id) INTO v_wh_exists;
  IF NOT v_wh_exists THEN
    RAISE EXCEPTION 'BODEGA_NO_ENCONTRADA: La bodega seleccionada no existe.';
  END IF;

  IF COALESCE(current_setting('request.jwt.claim.role', true), '') = 'service_role'
     OR current_user IN ('postgres', 'service_role') THEN
    v_is_privileged := TRUE;
  ELSE
    IF v_caller_uid IS NULL THEN
      RAISE EXCEPTION 'NO_AUTENTICADO: Debes iniciar sesión para ajustar el stock.';
    END IF;
    IF public.is_admin() THEN
      v_is_privileged := TRUE;
    END IF;
    SELECT COALESCE(comercio, '') INTO v_profile_comercio FROM public.profiles WHERE id = v_caller_uid;
    IF LOWER(TRIM(COALESCE(v_profile_comercio, ''))) = 'all' THEN
      v_is_privileged := TRUE;
    END IF;
  END IF;

  FOR v_item IN
    SELECT
      (elem->>'product_id')::UUID AS product_id,
      NULLIF(TRIM(COALESCE(elem->>'delta', '')), '')::INTEGER AS delta_val,
      NULLIF(TRIM(COALESCE(elem->>'target_quantity', '')), '')::INTEGER AS target_val
    FROM jsonb_array_elements(p_items) AS elem
    WHERE NULLIF(TRIM(COALESCE(elem->>'product_id', '')), '') IS NOT NULL
    ORDER BY (elem->>'product_id')::UUID
  LOOP
    SELECT id, COALESCE(sku, 'SIN-SKU') AS sku, COALESCE(name, 'Producto') AS name, COALESCE(comercio, '') AS comercio
    INTO v_prod
    FROM public.products
    WHERE id = v_item.product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCTO_NO_ENCONTRADO: El producto % no existe.', v_item.product_id;
    END IF;

    IF NOT v_is_privileged THEN
      IF NOT (
        LOWER(v_prod.comercio) = ANY (
          SELECT TRIM(LOWER(token))
          FROM unnest(string_to_array(COALESCE(v_profile_comercio, ''), ',')) AS token
        )
      ) THEN
        RAISE EXCEPTION 'ACCESO_DENEGADO: No tienes permisos para ajustar el stock del SKU %.', v_prod.sku;
      END IF;
    END IF;

    IF v_mode = 'delta' AND COALESCE(v_item.delta_val, 0) = 0 THEN CONTINUE; END IF;
    IF v_mode = 'set' AND v_item.target_val IS NULL THEN CONTINUE; END IF;

    INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity)
    VALUES (v_prod.id, p_warehouse_id, 0, 0)
    ON CONFLICT (product_id, warehouse_id) DO NOTHING;

    SELECT id, COALESCE(quantity, 0), COALESCE(deficit_quantity, 0)
    INTO v_inv_id, v_prev_qty, v_prev_def
    FROM public.inventory
    WHERE product_id = v_prod.id AND warehouse_id = p_warehouse_id
    FOR UPDATE;

    v_prev_net := v_prev_qty - v_prev_def;

    IF v_mode = 'delta' THEN
      v_delta := COALESCE(v_item.delta_val, 0);
      IF v_delta = 0 THEN CONTINUE; END IF;
      v_new_net := v_prev_net + v_delta;
      IF v_delta < 0 AND v_new_net < 0 THEN
        RAISE EXCEPTION 'STOCK_INSUFICIENTE: No se puede restar % un. al SKU % porque su saldo neto actual en bodega es % (un ajuste manual no puede dejar stock negativo).',
          ABS(v_delta), v_prod.sku, v_prev_net;
      END IF;
    ELSE
      v_new_net := v_item.target_val;
      IF v_new_net < 0 THEN
        RAISE EXCEPTION 'STOCK_NEGATIVO: El nuevo stock para el SKU % no puede ser negativo.', v_prod.sku;
      END IF;
      v_delta := v_new_net - v_prev_net;
      IF v_delta = 0 THEN CONTINUE; END IF;
    END IF;

    v_new_qty := GREATEST(0, v_new_net);
    v_new_def := GREATEST(0, -v_new_net);

    UPDATE public.inventory
    SET quantity = v_new_qty,
        deficit_quantity = v_new_def,
        updated_at = NOW()
    WHERE id = v_inv_id;

    v_mov_type := CASE WHEN v_delta > 0 THEN 'in' ELSE 'out' END;

    INSERT INTO public.movements (product_id, warehouse_id, type, quantity, date, reference_doc)
    VALUES (v_prod.id, p_warehouse_id, v_mov_type, ABS(v_delta), v_mov_date, 'Ajuste: ' || v_clean_comment)
    RETURNING id INTO v_mov_id;

    v_modified_ids := array_append(v_modified_ids, v_prod.id);
    v_results := v_results || jsonb_build_object(
      'product_id', v_prod.id,
      'sku', v_prod.sku,
      'previous_quantity', v_prev_net,
      'delta', v_delta,
      'new_quantity', v_new_qty,
      'new_deficit', v_new_def,
      'new_net', v_new_net,
      'type', v_mov_type,
      'date', v_mov_date,
      'movement_id', v_mov_id
    );
  END LOOP;

  RETURN jsonb_build_object(
    'success', TRUE,
    'mode', v_mode,
    'movement_date', v_mov_date,
    'updated_count', COALESCE(array_length(v_modified_ids, 1), 0),
    'modified_product_ids', to_jsonb(v_modified_ids),
    'results', v_results
  );
END;
$$;


-- 5.4 cancel_orders_with_stock_reversal y reverse_kardex_movement: absorben deficit_quantity al reversar 'out'
CREATE OR REPLACE FUNCTION public.cancel_orders_with_stock_reversal(
  p_order_ids UUID[],
  p_reverse_stock BOOLEAN DEFAULT FALSE,
  p_reason TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_id UUID;
  v_order public.orders;
  v_order_num TEXT;
  v_clean_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_user_email TEXT;
  v_actor_name TEXT;
  v_mov RECORD;
  v_rev_mov_id UUID;
  v_delta_res JSONB;
  v_prev_qty INTEGER;
  v_new_qty INTEGER;
  v_sku TEXT;
  v_wh_name TEXT;
  v_order_rev_units INTEGER;
  v_order_rev_movs INTEGER;
  v_order_changes JSONB;
  v_cancelled_count INTEGER := 0;
  v_reversed_orders_count INTEGER := 0;
  v_reversed_movs_total INTEGER := 0;
  v_reversed_units_total INTEGER := 0;
  v_details JSONB := '[]'::jsonb;
  v_had_active_out BOOLEAN;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Se requieren privilegios de administrador para cancelar y reversar stock.';
  END IF;

  IF p_order_ids IS NULL OR cardinality(p_order_ids) = 0 THEN
    RETURN jsonb_build_object(
      'ok', true, 'cancelled_orders_count', 0, 'reversed_orders_count', 0,
      'reversed_movements_count', 0, 'reversed_units_total', 0, 'details', '[]'::jsonb
    );
  END IF;

  IF p_reverse_stock AND LENGTH(v_clean_reason) < 4 THEN
    RAISE EXCEPTION 'MOTIVO_REQUERIDO: Debes ingresar un motivo válido (mínimo 4 caracteres) para reversar unidades a inventario.';
  END IF;

  SELECT email, COALESCE(NULLIF(TRIM(raw_user_meta_data->>'full_name'), ''), NULLIF(TRIM(raw_user_meta_data->>'name'), ''), email, 'Admin')
  INTO v_user_email, v_actor_name
  FROM auth.users WHERE id = auth.uid();

  v_user_email := COALESCE(v_user_email, 'Admin');
  v_actor_name := COALESCE(v_actor_name, v_user_email, 'Admin');

  FOREACH v_order_id IN ARRAY p_order_ids LOOP
    SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;

    v_order_num := COALESCE(NULLIF(TRIM(v_order.external_order_number), ''), v_order.id::text);

    IF COALESCE(v_order.estado_wms, '') = 'Entregado' THEN
      RAISE EXCEPTION 'PEDIDO_ENTREGADO_CONGELADO: El pedido % está finalizado en estado "Entregado". Reábrelo primero con Reapertura Administrativa para poder cancelarlo.', v_order_num;
    END IF;

    v_order_rev_units := 0;
    v_order_rev_movs := 0;
    v_order_changes := '[]'::jsonb;
    v_had_active_out := FALSE;

    UPDATE public.movements m
    SET order_id = v_order.id
    FROM public.order_items oi
    WHERE m.order_id IS NULL AND m.type = 'out' AND m.reversed_at IS NULL
      AND oi.order_id = v_order.id AND oi.product_id = m.product_id
      AND (m.reference_doc = 'Pedido ' || v_order_num OR m.reference_doc = 'Pedido #' || v_order_num OR m.reference_doc = 'Pedido ' || v_order.id::text);

    SELECT EXISTS (
      SELECT 1 FROM public.movements WHERE order_id = v_order.id AND type = 'out' AND reversed_at IS NULL
    ) INTO v_had_active_out;

    IF p_reverse_stock AND v_had_active_out THEN
      FOR v_mov IN
        SELECT * FROM public.movements
        WHERE order_id = v_order.id AND type = 'out' AND reversed_at IS NULL
        ORDER BY date ASC
        FOR UPDATE
      LOOP
        IF v_mov.product_id IS NULL OR v_mov.warehouse_id IS NULL THEN
          RAISE EXCEPTION 'MOVIMIENTO_INCOMPLETO: El movimiento % del pedido % no tiene producto o bodega asignada y no puede reversarse automáticamente.', v_mov.id, v_order_num;
        END IF;

        SELECT COALESCE(sku, 'SIN-SKU') INTO v_sku FROM public.products WHERE id = v_mov.product_id;
        SELECT COALESCE(name, 'Bodega Principal') INTO v_wh_name FROM public.warehouses WHERE id = v_mov.warehouse_id;

        v_delta_res := public.apply_inventory_stock_delta(v_mov.product_id, v_mov.warehouse_id, v_mov.quantity);
        v_prev_qty := (v_delta_res->>'prev_net')::integer;
        v_new_qty := (v_delta_res->>'new_net')::integer;

        INSERT INTO public.movements (
          product_id, warehouse_id, type, quantity, date, order_id, reference_doc, created_by_name, reversed_from_movement_id
        ) VALUES (
          v_mov.product_id, v_mov.warehouse_id, 'in', v_mov.quantity, NOW(), v_order.id,
          'Reverso por cancelación Pedido ' || v_order_num || ' · ' || LEFT(v_clean_reason, 140),
          v_actor_name, v_mov.id
        ) RETURNING id INTO v_rev_mov_id;

        UPDATE public.movements
        SET reversed_at = NOW(), reversed_by = auth.uid(), reversed_by_name = v_actor_name,
            reversal_reason = v_clean_reason, reversal_movement_id = v_rev_mov_id
        WHERE id = v_mov.id;

        INSERT INTO public.kardex_audit_logs (
          action, user_id, user_email, user_name, movement_id, reversal_movement_id, order_id,
          product_id, warehouse_id, original_type, reversal_type, quantity, reason, metadata
        ) VALUES (
          'reverse_order_on_cancel', auth.uid(), v_user_email, v_actor_name, v_mov.id, v_rev_mov_id, v_order.id,
          v_mov.product_id, v_mov.warehouse_id, 'out', 'in', v_mov.quantity, v_clean_reason,
          jsonb_build_object(
            'order_number', v_order_num, 'comercio', v_order.comercio, 'sku', v_sku,
            'warehouse_name', v_wh_name, 'previous_stock', v_prev_qty, 'new_stock', v_new_qty,
            'previous_estado_wms', v_order.estado_wms, 'original_reference_doc', v_mov.reference_doc
          )
        );

        v_order_rev_units := v_order_rev_units + v_mov.quantity;
        v_order_rev_movs := v_order_rev_movs + 1;
        v_order_changes := v_order_changes || jsonb_build_array(
          'Reverso de stock: +' || v_mov.quantity || ' un. de SKU ' || v_sku || ' en ' || v_wh_name || ' (' || v_prev_qty || ' -> ' || v_new_qty || ')'
        );
      END LOOP;
    END IF;

    IF v_order_rev_movs > 0 THEN
      UPDATE public.orders
      SET estado_wms = 'Cancelado', status = 'cancelado', stock_descontado = FALSE, stock_descontado_at = NULL
      WHERE id = v_order.id;

      v_reversed_orders_count := v_reversed_orders_count + 1;
      v_reversed_movs_total := v_reversed_movs_total + v_order_rev_movs;
      v_reversed_units_total := v_reversed_units_total + v_order_rev_units;

      INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
      VALUES (
        v_order.id, auth.uid(), v_user_email, 'Cancelación de Pedido con Reverso de Stock',
        jsonb_build_object(
          'previous_wms_status', v_order.estado_wms, 'new_wms_status', 'Cancelado',
          'reversed_stock', true, 'reversed_units', v_order_rev_units,
          'reversed_movements_count', v_order_rev_movs, 'reason', v_clean_reason,
          'changes', jsonb_build_array(
            'Pedido cancelado desde "' || COALESCE(v_order.estado_wms, 'En procesamiento') || '" con reverso de +' || v_order_rev_units || ' un. al inventario. Motivo: ' || v_clean_reason
          ) || v_order_changes
        )
      );
    ELSE
      UPDATE public.orders SET estado_wms = 'Cancelado', status = 'cancelado' WHERE id = v_order.id;
      IF v_had_active_out OR COALESCE(v_order.stock_descontado, FALSE) = TRUE THEN
        INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
        VALUES (
          v_order.id, auth.uid(), v_user_email, 'Cancelación de Pedido (Sin Reverso de Stock)',
          jsonb_build_object(
            'previous_wms_status', v_order.estado_wms, 'new_wms_status', 'Cancelado',
            'reversed_stock', false, 'reason', NULLIF(v_clean_reason, ''),
            'changes', jsonb_build_array(
              'Pedido cancelado desde "' || COALESCE(v_order.estado_wms, 'En procesamiento') || '" manteniendo el stock descontado (sin reverso automático).'
            )
          )
        );
      END IF;
    END IF;

    v_cancelled_count := v_cancelled_count + 1;
    v_details := v_details || jsonb_build_array(
      jsonb_build_object(
        'order_id', v_order.id, 'external_order_number', v_order_num,
        'reversed_units', v_order_rev_units, 'reversed_movements', v_order_rev_movs,
        'stock_descontado', CASE WHEN v_order_rev_movs > 0 THEN FALSE ELSE COALESCE(v_order.stock_descontado, FALSE) END
      )
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'cancelled_orders_count', v_cancelled_count,
    'reversed_orders_count', v_reversed_orders_count,
    'reversed_movements_count', v_reversed_movs_total,
    'reversed_units_total', v_reversed_units_total,
    'details', v_details
  );
END;
$$;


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
          UPDATE public.orders SET stock_descontado = FALSE, stock_descontado_at = NULL WHERE id = v_order.id;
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
-- 6. MONITOR DE SALUD DE INVENTARIO (DOBLE CHECK GLOBAL + DÉFICITS 0 (-N) + DESACOPLE BODEGA)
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
      'global_drift_skus', v_global_drift_skus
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


-- =========================================================================================
-- 7. RPC AUDITADO DE CUADRATURA 1 A 1 (INVENTARIO <-> KARDEX)
--    Modos:
--      - 'sync_inventory_to_kardex' : adopta el saldo neto del Kardex (puede marcar 0 (-N) si < 0)
--      - 'adjust_kardex_to_inventory': mantiene el físico actual de inventory (limpia déficit a 0)
--                                      e inserta un movimiento de ajuste contable en movements.
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.reconcile_inventory_kardex_pair(
  p_product_id UUID,
  p_warehouse_id UUID,
  p_mode TEXT,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode TEXT := LOWER(TRIM(COALESCE(p_mode, '')));
  v_clean_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_user_email TEXT;
  v_actor_name TEXT;
  v_sku TEXT;
  v_comercio TEXT;
  v_wh_name TEXT;
  v_inv_id UUID;
  v_prev_qty INTEGER := 0;
  v_prev_def INTEGER := 0;
  v_prev_net INTEGER := 0;
  v_kardex_net INTEGER := 0;
  v_new_qty INTEGER := 0;
  v_new_def INTEGER := 0;
  v_new_net INTEGER := 0;
  v_diff INTEGER := 0;
  v_mov_id UUID;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'Acceso denegado: Solo un Administrador puede ejecutar cuadraturas de inventario.';
  END IF;

  IF v_mode NOT IN ('sync_inventory_to_kardex', 'adjust_kardex_to_inventory') THEN
    RAISE EXCEPTION 'MODO_INVALIDO: Usa "sync_inventory_to_kardex" o "adjust_kardex_to_inventory".';
  END IF;

  IF LENGTH(v_clean_reason) < 4 THEN
    RAISE EXCEPTION 'MOTIVO_REQUERIDO: Debes ingresar un motivo de cuadratura (mínimo 4 caracteres).';
  END IF;

  SELECT email, COALESCE(NULLIF(TRIM(raw_user_meta_data->>'full_name'), ''), NULLIF(TRIM(raw_user_meta_data->>'name'), ''), email, 'Admin')
  INTO v_user_email, v_actor_name
  FROM auth.users WHERE id = auth.uid();
  v_user_email := COALESCE(v_user_email, 'Admin');
  v_actor_name := COALESCE(v_actor_name, v_user_email, 'Admin');

  SELECT COALESCE(sku, 'SIN-SKU'), COALESCE(comercio, '')
  INTO v_sku, v_comercio
  FROM public.products WHERE id = p_product_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCTO_NO_ENCONTRADO: Producto no encontrado.';
  END IF;

  SELECT COALESCE(name, 'Bodega') INTO v_wh_name FROM public.warehouses WHERE id = p_warehouse_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BODEGA_NO_ENCONTRADA: Bodega no encontrada.';
  END IF;

  INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity, committed_quantity, reserved_quantity)
  VALUES (p_product_id, p_warehouse_id, 0, 0, 0, 0)
  ON CONFLICT (product_id, warehouse_id) DO NOTHING;

  SELECT id, COALESCE(quantity, 0), COALESCE(deficit_quantity, 0)
  INTO v_inv_id, v_prev_qty, v_prev_def
  FROM public.inventory
  WHERE product_id = p_product_id AND warehouse_id = p_warehouse_id
  FOR UPDATE;

  v_prev_net := v_prev_qty - v_prev_def;

  SELECT COALESCE(SUM(CASE WHEN type = 'in' THEN quantity ELSE -quantity END), 0)::INTEGER
  INTO v_kardex_net
  FROM public.movements
  WHERE product_id = p_product_id AND warehouse_id = p_warehouse_id;

  IF v_mode = 'sync_inventory_to_kardex' THEN
    v_new_net := v_kardex_net;
    v_new_qty := GREATEST(0, v_new_net);
    v_new_def := GREATEST(0, -v_new_net);
    v_diff := v_new_net - v_prev_net;

    UPDATE public.inventory
    SET quantity = v_new_qty,
        deficit_quantity = v_new_def,
        updated_at = NOW()
    WHERE id = v_inv_id;

    INSERT INTO public.kardex_audit_logs (
      action, user_id, user_email, user_name, product_id, warehouse_id,
      original_type, reversal_type, quantity, reason, metadata
    ) VALUES (
      'reconcile_sync_inventory_to_kardex', auth.uid(), v_user_email, v_actor_name, p_product_id, p_warehouse_id,
      CASE WHEN v_diff >= 0 THEN 'in' ELSE 'out' END, 'sync', ABS(v_diff), v_clean_reason,
      jsonb_build_object(
        'sku', v_sku, 'comercio', v_comercio, 'warehouse_name', v_wh_name,
        'prev_qty', v_prev_qty, 'prev_deficit', v_prev_def, 'prev_net', v_prev_net,
        'kardex_net', v_kardex_net, 'new_qty', v_new_qty, 'new_deficit', v_new_def
      )
    );
  ELSE
    -- Mantener quantity físico actual (>= 0), limpiar déficit y ajustar Kardex con movimiento explícito
    v_new_qty := v_prev_qty;
    v_new_def := 0;
    v_new_net := v_new_qty;
    v_diff := v_new_net - v_kardex_net;

    UPDATE public.inventory
    SET quantity = v_new_qty,
        deficit_quantity = 0,
        updated_at = NOW()
    WHERE id = v_inv_id;

    IF v_diff <> 0 THEN
      INSERT INTO public.movements (
        product_id, warehouse_id, type, quantity, date, reference_doc, created_by_name
      ) VALUES (
        p_product_id, p_warehouse_id,
        CASE WHEN v_diff > 0 THEN 'in' ELSE 'out' END,
        ABS(v_diff), NOW(),
        'Ajuste: Cuadratura Kardex ↔ Físico · ' || LEFT(v_clean_reason, 160),
        v_actor_name
      ) RETURNING id INTO v_mov_id;
    END IF;

    INSERT INTO public.kardex_audit_logs (
      action, user_id, user_email, user_name, movement_id, product_id, warehouse_id,
      original_type, reversal_type, quantity, reason, metadata
    ) VALUES (
      'reconcile_adjust_kardex_to_inventory', auth.uid(), v_user_email, v_actor_name, v_mov_id, p_product_id, p_warehouse_id,
      CASE WHEN v_diff >= 0 THEN 'in' ELSE 'out' END, 'reconcile', ABS(v_diff), v_clean_reason,
      jsonb_build_object(
        'sku', v_sku, 'comercio', v_comercio, 'warehouse_name', v_wh_name,
        'prev_qty', v_prev_qty, 'prev_deficit', v_prev_def,
        'prev_kardex_net', v_kardex_net, 'new_qty', v_new_qty, 'movement_delta', v_diff
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'mode', v_mode,
    'sku', v_sku,
    'warehouse_name', v_wh_name,
    'prev_net', v_prev_net,
    'kardex_net', v_kardex_net,
    'new_qty', v_new_qty,
    'new_deficit', v_new_def,
    'new_net', v_new_net,
    'movement_id', v_mov_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_inventory_kardex_pair(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_inventory_kardex_pair(UUID, UUID, TEXT, TEXT) TO authenticated, service_role;


-- =========================================================================================
-- 8. ACTUALIZAR edit_manual_kardex_movement PARA RESPETAR deficit_quantity (net_quantity)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.edit_manual_kardex_movement(
  p_movement_id UUID,
  p_new_type TEXT,
  p_new_quantity INTEGER,
  p_new_date TIMESTAMPTZ,
  p_new_comment TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mov public.movements;
  v_mov_json JSONB;
  v_new_type TEXT := LOWER(TRIM(COALESCE(p_new_type, '')));
  v_clean_comment TEXT := TRIM(COALESCE(p_new_comment, ''));
  v_existing_ref TEXT;
  v_sku TEXT := 'SIN-SKU';
  v_inv_id UUID;
  v_prev_inv_net INTEGER;
  v_new_inv_net INTEGER;
  v_old_signed INTEGER;
  v_new_signed INTEGER;
  v_stock_diff INTEGER;
  v_final_ref TEXT;
BEGIN
  IF NOT public.is_admin()
     AND COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
     AND current_user NOT IN ('postgres', 'service_role') THEN
    RAISE EXCEPTION 'ACCESO_DENEGADO: Solo un Administrador puede editar movimientos manuales del Kardex.';
  END IF;

  IF p_movement_id IS NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_REQUERIDO: Debes especificar el movimiento a editar.';
  END IF;
  IF v_new_type NOT IN ('in', 'out') THEN
    RAISE EXCEPTION 'TIPO_INVALIDO: El tipo de movimiento debe ser "in" (Entrada) o "out" (Salida).';
  END IF;
  IF p_new_quantity IS NULL OR p_new_quantity <= 0 THEN
    RAISE EXCEPTION 'CANTIDAD_INVALIDA: La cantidad debe ser un número entero mayor a 0.';
  END IF;
  IF p_new_date IS NULL THEN
    RAISE EXCEPTION 'FECHA_REQUERIDA: Debes indicar una fecha y hora válida.';
  END IF;
  IF p_new_date > NOW() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'FECHA_FUTURA: La fecha del movimiento no puede ser futura.';
  END IF;

  v_clean_comment := TRIM(REGEXP_REPLACE(v_clean_comment, '^\s*Ajuste:\s*', '', 'i'));
  IF LENGTH(v_clean_comment) = 0 THEN
    RAISE EXCEPTION 'COMENTARIO_REQUERIDO: Debes ingresar un comentario de referencia.';
  END IF;

  SELECT * INTO v_mov FROM public.movements WHERE id = p_movement_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MOVIMIENTO_NO_ENCONTRADO: El movimiento solicitado no existe.';
  END IF;
  IF v_mov.product_id IS NULL OR v_mov.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_INCOMPLETO: Este movimiento no tiene producto o bodega asignada.';
  END IF;

  v_mov_json := to_jsonb(v_mov);
  v_existing_ref := TRIM(COALESCE(v_mov.reference_doc, ''));

  IF NULLIF(TRIM(COALESCE(v_mov_json->>'order_id', '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_DE_SISTEMA: Este movimiento está vinculado a un pedido y no puede editarse.';
  END IF;
  IF NULLIF(TRIM(COALESCE(v_mov_json->>'transfer_id', '')), '') IS NOT NULL
     OR v_existing_ref ~* '\[#TRF-[A-Z0-9-]+\]' THEN
    RAISE EXCEPTION 'MOVIMIENTO_DE_SISTEMA: Este movimiento pertenece a una transferencia entre bodegas y no puede editarse.';
  END IF;
  IF NULLIF(TRIM(COALESCE(v_mov_json->>'reversed_at', '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_REVERSADO: Este movimiento ya fue reversado y no puede editarse.';
  END IF;
  IF NULLIF(TRIM(COALESCE(v_mov_json->>'reversed_from_movement_id', '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'MOVIMIENTO_DE_SISTEMA: Los contramovimientos de reverso no pueden editarse.';
  END IF;
  IF v_existing_ref !~* '^Ajuste:'
     OR v_existing_ref ~* '\[#ING-[A-Z0-9-]+\]'
     OR v_existing_ref ~* 'Folio\s+'
     OR v_existing_ref ~* 'Reverso\s+Kardex' THEN
    RAISE EXCEPTION 'MOVIMIENTO_DE_SISTEMA: Solo se pueden editar ajustes manuales creados desde "Ajustar Stock" (referencia "Ajuste: ...").';
  END IF;

  SELECT COALESCE(sku, 'SIN-SKU') INTO v_sku FROM public.products WHERE id = v_mov.product_id;

  v_old_signed := CASE WHEN v_mov.type = 'in' THEN COALESCE(v_mov.quantity, 0) ELSE -COALESCE(v_mov.quantity, 0) END;
  v_new_signed := CASE WHEN v_new_type = 'in' THEN p_new_quantity ELSE -p_new_quantity END;
  v_stock_diff := v_new_signed - v_old_signed;

  IF v_stock_diff <> 0 THEN
    INSERT INTO public.inventory (product_id, warehouse_id, quantity, deficit_quantity)
    VALUES (v_mov.product_id, v_mov.warehouse_id, 0, 0)
    ON CONFLICT (product_id, warehouse_id) DO NOTHING;

    SELECT id, COALESCE(quantity, 0) - COALESCE(deficit_quantity, 0)
    INTO v_inv_id, v_prev_inv_net
    FROM public.inventory
    WHERE product_id = v_mov.product_id AND warehouse_id = v_mov.warehouse_id
    FOR UPDATE;

    v_new_inv_net := v_prev_inv_net + v_stock_diff;
    IF v_stock_diff < 0 AND v_new_inv_net < 0 THEN
      RAISE EXCEPTION 'STOCK_INSUFICIENTE: No se puede aplicar esta edición al SKU % porque el saldo neto actual en bodega es % y la diferencia (%) lo dejaría negativo (%).',
        v_sku, v_prev_inv_net, v_stock_diff, v_new_inv_net;
    END IF;

    UPDATE public.inventory
    SET quantity = GREATEST(0, v_new_inv_net),
        deficit_quantity = GREATEST(0, -v_new_inv_net),
        updated_at = NOW()
    WHERE id = v_inv_id;
  ELSE
    SELECT COALESCE(quantity, 0) - COALESCE(deficit_quantity, 0)
    INTO v_new_inv_net
    FROM public.inventory
    WHERE product_id = v_mov.product_id AND warehouse_id = v_mov.warehouse_id;
    v_prev_inv_net := COALESCE(v_new_inv_net, 0);
    v_new_inv_net := v_prev_inv_net;
  END IF;

  v_final_ref := 'Ajuste: ' || v_clean_comment;

  UPDATE public.movements
  SET type = v_new_type,
      quantity = p_new_quantity,
      date = p_new_date,
      reference_doc = v_final_ref
  WHERE id = v_mov.id;

  RETURN jsonb_build_object(
    'success', TRUE,
    'movement_id', v_mov.id,
    'product_id', v_mov.product_id,
    'warehouse_id', v_mov.warehouse_id,
    'sku', v_sku,
    'old_type', v_mov.type,
    'new_type', v_new_type,
    'old_quantity', v_mov.quantity,
    'new_quantity', p_new_quantity,
    'stock_diff', v_stock_diff,
    'previous_inventory_quantity', v_prev_inv_net,
    'new_inventory_quantity', v_new_inv_net,
    'date', p_new_date,
    'reference_doc', v_final_ref
  );
END;
$$;

COMMIT;
