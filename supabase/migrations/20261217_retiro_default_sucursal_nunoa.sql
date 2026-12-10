-- =========================================================================================
-- WMS STOCKA - ASIGNACIÓN AUTOMÁTICA DE sucursal_pickeo EN PEDIDOS DE RETIRO
-- Fecha: 2026-12-10 (Secuencia 20261217)
-- =========================================================================================
-- Propósito:
--   1. Garantizar que los pedidos clasificados como RETIRO (ej. LUTAI "Retiro en Punto Ñuñoa"
--      u otros comercios multi-bodega cuyo default_warehouse_id sea CDD La Reina) reciban
--      automáticamente sucursal_pickeo = 'Sucursal Ñuñoa' al ingresar (o al pasar a RETIRO)
--      si sucursal_pickeo viene vacío y el método de envío no especifica otra sucursal física
--      (La Reina / Recoleta).
--   2. Evitar que auto_pickup_service.js (Stox) descarte silenciosamente los retiros de
--      comercios con bodega por defecto distinta a Matriz Ñuñoa y omita el envío de la
--      etiqueta PDF al grupo de WhatsApp IMPRESIONES - general.
--   3. Regularizar el pedido activo #LUT36378 (disparando ab_04_sync_order_warehouse_from_sucursal
--      para mover su ítem a Matriz Ñuñoa antes de que Stox lo procese).
-- =========================================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.handle_order_delivery_category_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  v_has_keyword BOOLEAN := false;
  v_keyword RECORD;
  v_ship_low TEXT;
  v_op_low TEXT;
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
      IF NEW.sucursal_pickeo IS NULL OR TRIM(NEW.sucursal_pickeo) = '' THEN
        v_ship_low := LOWER(COALESCE(NEW.shipping_method, ''));
        v_op_low := LOWER(COALESCE(NEW.operador, ''));
        IF v_ship_low LIKE '%la reina%' THEN
          NEW.sucursal_pickeo := 'Sucursal La Reina';
        ELSIF v_ship_low LIKE '%recoleta%' THEN
          NEW.sucursal_pickeo := 'Sucursal Recoleta';
        ELSIF v_op_low LIKE '%ñuñoa%'
           OR v_op_low LIKE '%nunoa%'
           OR v_ship_low LIKE '%ñuñoa%'
           OR v_ship_low LIKE '%nunoa%'
           OR v_ship_low LIKE '%campo de deportes%'
           OR v_ship_low LIKE '%campos de deportes%' THEN
          NEW.sucursal_pickeo := 'Sucursal Ñuñoa';
        END IF;
      END IF;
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
      IF NEW.sucursal_pickeo IS NULL OR TRIM(NEW.sucursal_pickeo) = '' THEN
        v_ship_low := LOWER(COALESCE(NEW.shipping_method, ''));
        IF v_ship_low LIKE '%la reina%' THEN
          NEW.sucursal_pickeo := 'Sucursal La Reina';
        ELSIF v_ship_low LIKE '%recoleta%' THEN
          NEW.sucursal_pickeo := 'Sucursal Recoleta';
        ELSE
          NEW.sucursal_pickeo := 'Sucursal Ñuñoa';
        END IF;
      END IF;
    ELSIF NEW.categoria_entrega IN ('DISTRIBUCIÓN', 'LOGÍSTICA INVERSA', 'LOGISTICA INVERSA') AND OLD.categoria_entrega = 'RETIRO' THEN
      IF NEW.agenda = 'RETIRO' THEN NEW.agenda := NULL; END IF;
      IF NEW.operador = 'SUCURSAL ÑUÑOA' THEN NEW.operador := NULL; END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- Regularizar el pedido activo de retiro LUTAI pendiente de hoy (#LUT36378)
-- Al actualizar sucursal_pickeo, el trigger ab_04_sync_order_warehouse_from_sucursal
-- alinea automáticamente order_items.warehouse_id a Matriz Ñuñoa.
UPDATE public.orders
SET sucursal_pickeo = 'Sucursal Ñuñoa'
WHERE id = '60610aca-e6b0-43fe-9481-e37348161e6b'
  AND comercio = 'LUTAI'
  AND external_order_number = 'LUT36378'
  AND categoria_entrega = 'RETIRO'
  AND COALESCE(estado_wms, 'En procesamiento') = 'En procesamiento'
  AND (sucursal_pickeo IS NULL OR TRIM(sucursal_pickeo) = '');

COMMIT;
