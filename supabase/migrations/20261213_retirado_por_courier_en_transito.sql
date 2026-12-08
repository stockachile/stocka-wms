-- =========================================================================================
-- WMS STOCKA - Migración: Considerar "Retirado por courier" como EN TRÁNSITO (y no SIN MOVIMIENTO)
-- Fecha: 2026-12-08
-- =========================================================================================
-- Ajusta la clasificación global y normalizada de transporte para que el estado
-- "Retirado por courier" (excluyendo "No retirado") sea tratado como:
--   - global_status = 'DESPACHADO' en envios_unificados (get_global_status)
--   - norm = 'EN TRÁNSITO' en classify_shipment_transport_status (disparando automatizaciones
--     hacia estado_wms = 'Despachado' y transport_status_normalized = 'EN TRÁNSITO')
--   - action_type = 'set_in_transit' en enqueue_shopify_shipment_status_trigger_func
-- Además recalcula registros históricos vigentes en envios_unificados.
-- =========================================================================================

-- 1. Actualizar public.get_global_status
CREATE OR REPLACE FUNCTION public.get_global_status(source_table TEXT, status_str TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $function$
DECLARE
  s TEXT;
BEGIN
  IF status_str IS NULL THEN
    RETURN NULL;
  END IF;

  s := LOWER(TRIM(status_str));

  IF s LIKE '%rechazado por courier%' OR s = 'rechazado por courier' THEN
    RETURN 'SIN MOVIMIENTO';
  END IF;

  -- Regla prioritaria global: "Retirado por courier" implica movimiento físico activo (EN TRÁNSITO / DESPACHADO)
  IF s LIKE '%retirado por courier%' AND s NOT LIKE '%no retirado%' THEN
    RETURN 'DESPACHADO';
  END IF;

  IF source_table = 'woodelivery_envios' THEN
    IF s IN ('unassigned', 'assigning', 'assigned', 'pendiente de retiro', 'sin movimiento', 'no retirado', 'a retirar') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s ~ '(failed|fallid|intento fallido|cancel|devoluc|devuelt|returned|alerta|incidencia)' THEN
      RETURN 'ALERTA';
    ELSIF s ~ '(processed|loaded|transit|arrived|completed|entregad|delivered|en tránsito|en transito|en ruta|reparto|planta|retirado|cargado|camino)' THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'lightdata_envios' THEN
    IF s IN ('no retirado', 'a retirar') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('entregado', 'nadie') OR s LIKE '%camino%' THEN
      RETURN 'DESPACHADO';
    ELSIF s = 'cancelado' THEN
      RETURN 'ALERTA';
    END IF;
  ELSIF source_table = 'optiroute_orders' THEN
    IF s IN ('reviewing', 'scheduled', 'skipped') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('onroute', 'ongoing', 'arrived', 'delivered', 'en ruta') THEN
      RETURN 'DESPACHADO';
    ELSIF s IN ('cancelled', 'canceled', 'deleted') THEN
      RETURN 'ALERTA';
    END IF;
  ELSIF source_table = 'enviame_shipments' THEN
    IF s LIKE '%requiere solucion%' OR s LIKE '%requiere solución%' OR s LIKE '%pendiente - requiere%'
       OR s LIKE '%excepcion%' OR s LIKE '%excepción%' OR s LIKE '%siniestr%' OR s LIKE '%fallid%'
       OR s LIKE '%cancel%' OR (s LIKE '%rechazad%' AND s NOT LIKE '%rechazado por courier%') THEN
      RETURN 'ALERTA';
    ELSIF s IN ('creado', 'eliminado', 'listo para despacho - impreso', 'listo para despacho') OR s LIKE '%impres%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('devolucion', 'en reparto', 'en tránsito', 'entregado', 'no hay quien reciba', 'extraviado', 'expirado', 'entregado con exito', 'retirado por courier')
       OR s LIKE '%planta%' OR s LIKE '%transito%' OR s LIKE '%tránsito%' OR s LIKE '%reparto%' OR s LIKE '%entregad%' OR s LIKE '%ruta%' OR s LIKE '%camino%'
       OR (s LIKE '%retirado por courier%' AND s NOT LIKE '%no retirado%') THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'bluex_envios' THEN
    IF s IN ('in_transit', 'out_for_delivery', 'delivered', 'entregado', 'en reparto', 'en ruta', 'en camino', 'en tránsito', 'retirado por courier')
       OR s LIKE '%transit%' OR s LIKE '%deliver%' OR s LIKE '%ruta%' OR s LIKE '%reparto%'
       OR (s LIKE '%retirado por courier%' AND s NOT LIKE '%no retirado%') THEN
      RETURN 'DESPACHADO';
    ELSIF s IN ('pickup', 'in_preparation', 'creado', 'emitido', 'ingresado', 'recepcionado', 'procesando')
       OR s LIKE '%pickup%' OR s LIKE '%preparation%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('cancelado', 'anulado', 'fallido', 'devuelto', 'siniestro', 'incidencia', 'failed')
       OR s LIKE '%cancel%' OR s LIKE '%fail%' THEN
      RETURN 'ALERTA';
    END IF;
  ELSIF source_table = 'starken_envios' THEN
    IF s IN ('transito', 'destino', 'reparto', 'entregados', 'entregado', 'redestino', 'redestinado', 'en transito', 'en destino', 'en reparto', 'retirado por courier')
       OR s LIKE '%transit%' OR s LIKE '%deliver%' OR s LIKE '%reparto%' OR s LIKE '%entregad%' OR s LIKE '%destino%'
       OR (s LIKE '%retirado por courier%' AND s NOT LIKE '%no retirado%') THEN
      RETURN 'DESPACHADO';
    ELSIF s IN ('origen', 'en origen', 'creado', 'emitido', 'ingresado', 'recepcionado', 'recepcion')
       OR s LIKE '%origen%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('excepciones', 'excepcion', 'cancelado', 'anulado', 'fallido', 'devuelto', 'siniestro', 'incidencia', 'failed')
       OR s LIKE '%excepcion%' OR s LIKE '%cancel%' OR s LIKE '%fail%' THEN
      RETURN 'ALERTA';
    END IF;
  END IF;

  RETURN 'SIN MOVIMIENTO';
END;
$function$;

-- 2. Actualizar public.classify_shipment_transport_status
CREATE OR REPLACE FUNCTION public.classify_shipment_transport_status(
  p_source_table TEXT,
  p_status TEXT,
  p_raw_data JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $function$
DECLARE
  v_src TEXT := LOWER(TRIM(COALESCE(p_source_table, '')));
  v_status_text TEXT := TRIM(COALESCE(p_status, ''));
  v_raw23 TEXT;
  v_nested TEXT;
  v_low TEXT;
  v_norm TEXT := 'SIN MOVIMIENTO';
  v_wd_norm TEXT;
  v_wd_sid INT;
  v_wd_vdrv BOOLEAN := FALSE;
  v_wd_drv TEXT := '';
  v_wd_fr TEXT := '';
BEGIN
  -- 0. Clasificador de alta precisión para WooDelivery (ALPHA)
  IF v_src = 'woodelivery_envios' THEN
    IF p_raw_data IS NOT NULL AND jsonb_typeof(p_raw_data) = 'object' THEN
      v_wd_norm := UPPER(TRIM(COALESCE(p_raw_data->>'status_wms_normalized', '')));
      v_wd_vdrv := COALESCE((p_raw_data->>'is_virtual_driver')::boolean, FALSE);
      v_wd_drv := UPPER(TRIM(COALESCE(p_raw_data->>'driver_name', '')));
      v_wd_fr := TRIM(COALESCE(p_raw_data->>'failed_reason_text', ''));
      BEGIN
        v_wd_sid := NULLIF(TRIM(COALESCE(p_raw_data->>'status_id', '')), '')::int;
      EXCEPTION WHEN OTHERS THEN
        v_wd_sid := NULL;
      END;

      -- Guardrail duro: nunca cerrar como ENTREGADO si el chofer es una cola virtual de retorno o no retiro
      IF v_wd_sid = 52 OR v_wd_norm = 'DEVOLUCIÓN'
         OR (v_wd_vdrv AND v_wd_drv ~ '(RETORN|CENTRO DE|DEVOL)') THEN
        RETURN jsonb_build_object(
          'norm', 'DEVOLUCIÓN',
          'clean_status', COALESCE(NULLIF(v_status_text, ''), 'Devuelto a origen')
        );
      END IF;

      IF v_wd_sid = 51 OR v_wd_norm = 'ALERTA' THEN
        RETURN jsonb_build_object(
          'norm', 'ALERTA',
          'clean_status', COALESCE(
            NULLIF(v_status_text, ''),
            CASE WHEN v_wd_fr <> '' THEN 'Intento fallido: ' || v_wd_fr ELSE 'Intento fallido' END
          )
        );
      END IF;

      IF v_wd_sid = 90 THEN
        RETURN jsonb_build_object(
          'norm', 'ALERTA',
          'clean_status', COALESCE(NULLIF(v_status_text, ''), 'Cancelado en WooDelivery')
        );
      END IF;

      IF v_wd_sid = 50 AND NOT v_wd_vdrv THEN
        RETURN jsonb_build_object(
          'norm', 'ENTREGADO',
          'clean_status', COALESCE(NULLIF(v_status_text, ''), 'Entregado')
        );
      END IF;

      IF v_wd_norm IN ('SIN MOVIMIENTO', 'EN TRÁNSITO', 'ALERTA', 'DEVOLUCIÓN', 'ENTREGADO') THEN
        IF v_wd_norm = 'ENTREGADO' AND v_wd_vdrv THEN
          v_wd_norm := 'SIN MOVIMIENTO';
        END IF;
        RETURN jsonb_build_object(
          'norm', v_wd_norm,
          'clean_status', COALESCE(NULLIF(v_status_text, ''), v_wd_norm)
        );
      END IF;
    END IF;
  END IF;

  -- 1. Enriquecer estado real en LightData (ALPHA) cuando status trae coordenadas GPS (-33.xxx) o está vacío
  IF v_src = 'lightdata_envios' AND p_raw_data IS NOT NULL THEN
    IF jsonb_typeof(p_raw_data) = 'array' AND jsonb_array_length(p_raw_data) > 23 THEN
      v_raw23 := TRIM(COALESCE(p_raw_data->>23, ''));
    ELSIF jsonb_typeof(p_raw_data) = 'object' AND p_raw_data->'raw_data' IS NOT NULL AND jsonb_typeof(p_raw_data->'raw_data') = 'array' THEN
      v_raw23 := TRIM(COALESCE(p_raw_data->'raw_data'->>23, ''));
    END IF;

    IF (v_status_text = '' OR v_status_text ~ '^-?[0-9]+\.[0-9]+$') AND v_raw23 IS NOT NULL AND v_raw23 <> '' AND v_raw23 !~ '^-?[0-9]+\.[0-9]+$' THEN
      v_status_text := v_raw23;
    ELSIF v_raw23 IS NOT NULL AND v_raw23 <> '' AND v_raw23 !~ '^-?[0-9]+\.[0-9]+$' THEN
      IF LOWER(v_raw23) ~ '(entregad|delivered|camino|reparto|planta|ruta|tránsito|transito)' THEN
        v_status_text := v_raw23;
      END IF;
    END IF;
  ELSIF v_src = 'enviame_shipments' AND p_raw_data IS NOT NULL AND jsonb_typeof(p_raw_data) = 'object' THEN
    v_nested := TRIM(COALESCE(p_raw_data->'status'->>'name', p_raw_data->'status'->>'code', p_raw_data->>'tracking_status', ''));
    IF v_nested <> '' AND (v_status_text = '' OR LOWER(v_status_text) = 'despachado') THEN
      v_status_text := v_nested;
    END IF;
  END IF;

  v_low := LOWER(TRIM(v_status_text));

  IF v_low = '' THEN
    RETURN jsonb_build_object('norm', 'SIN MOVIMIENTO', 'clean_status', 'Sin movimiento');
  END IF;

  -- 2. Reglas de exclusión prioritaria: sin movimiento inicial
  IF v_low LIKE '%rechazado por courier%'
     OR (v_src = 'woodelivery_envios' AND v_low IN ('unassigned', 'assigning', 'assigned', 'pendiente de retiro', 'sin movimiento', 'no retirado', 'a retirar'))
     OR (v_src = 'optiroute_orders' AND v_low IN ('skipped', 'reviewing', 'scheduled', 'imported', 'temporary'))
     OR (v_src = 'lightdata_envios' AND v_low IN ('no retirado', 'a retirar'))
     OR (v_src = 'bluex_envios' AND v_low IN ('pickup', 'in_preparation', 'creado', 'emitido', 'ingresado', 'procesando'))
     OR (v_src = 'starken_envios' AND v_low IN ('origen', 'en origen', 'creado', 'emitido', 'ingresado'))
     OR (v_src = 'enviame_shipments' AND (v_low IN ('creado', 'listo para despacho', 'listo para despacho - impreso', 'eliminado') OR v_low LIKE '%impres%' OR v_low LIKE '%listo para despacho%'))
  THEN
    RETURN jsonb_build_object('norm', 'SIN MOVIMIENTO', 'clean_status', v_status_text);
  END IF;

  -- 3. Devoluciones o entregas al remitente/origen (¡NUNCA cerrar como Entregado exitoso al cliente!)
  IF v_low ~ '(devoluci[oó]n|devuelto|returned|entregado al remitente|entregado en origen|devuelto a origen|retorno a origen)' THEN
    RETURN jsonb_build_object('norm', 'DEVOLUCIÓN', 'clean_status', v_status_text);
  END IF;

  -- 4. Alertas, excepciones, siniestros, intentos fallidos o cancelaciones de guía
  IF v_low ~ '(requiere soluci[oó]n|pendiente - requiere|retenid|excepci[oó]n|siniestr|extraviad|fallid|no entregad|failed|cancel|anula|eliminad|deleted)'
     OR (v_low LIKE '%rechazad%' AND v_low NOT LIKE '%rechazado por courier%')
  THEN
    RETURN jsonb_build_object('norm', 'ALERTA', 'clean_status', v_status_text);
  END IF;

  -- 5. ENTREGADO exitoso al destinatario final
  IF v_low ~ '(entregad|delivered|completed|entrega exitosa|recibido conforme)'
     AND v_low !~ '(no entregad|fallid|rechazad|remitente|devuel|devoluc|origen|disponible para retiro|listo para retiro|pendiente)'
  THEN
    RETURN jsonb_build_object(
      'norm', 'ENTREGADO',
      'clean_status', CASE WHEN v_status_text ~ '^-?[0-9]+\.[0-9]+$' THEN 'Entregado' ELSE v_status_text END
    );
  END IF;

  -- 6. EN TRÁNSITO (movimiento físico confirmado por el operador logístico)
  IF v_low ~ '(tr[aá]nsito|in_transit|out_for_delivery|transit|loaded|processed|reparto|en ruta|onroute|ongoing|arrived|en camino|camino al destinatario|admitid|planta|clasificado|recepcionado en planta|en destino|redestin|disponible para retiro|cambio de direcci|cambi[oó] de direcci|nadie)'
     OR (v_low LIKE '%retirado por courier%' AND v_low NOT LIKE '%no retirado%')
     OR (v_src = 'lightdata_envios' AND v_low ~ '(camino|recepcionado|procesamiento)')
     OR (v_src = 'starken_envios' AND v_low IN ('transito', 'destino', 'reparto'))
  THEN
    RETURN jsonb_build_object(
      'norm', 'EN TRÁNSITO',
      'clean_status', CASE WHEN v_status_text ~ '^-?[0-9]+\.[0-9]+$' THEN 'En tránsito' ELSE v_status_text END
    );
  END IF;

  RETURN jsonb_build_object('norm', v_norm, 'clean_status', v_status_text);
END;
$function$;

-- 3. Actualizar trigger de sincronización de eventos de transporte hacia Shopify
CREATE OR REPLACE FUNCTION public.enqueue_shopify_shipment_status_trigger_func()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
    v_new_json JSONB;
    v_raw_status TEXT;
    v_old_status TEXT;
    v_target_action TEXT;
    v_tracking TEXT;
    v_order_uuid UUID;
    v_order RECORD;
    v_integration RECORD;
    v_shopify_order_id TEXT;
    v_existing_queue_id UUID;
BEGIN
    v_raw_status := LOWER(TRIM(COALESCE(NEW.status, '')));
    IF v_raw_status = '' THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        v_old_status := LOWER(TRIM(COALESCE(OLD.status, '')));
        IF v_old_status = v_raw_status THEN
            RETURN NEW;
        END IF;
    END IF;

    -- Clasificar estado de transporte en Entregado o En Tránsito
    IF v_raw_status ~ '(entregad|delivered)' AND v_raw_status !~ '(no entregad|fallid|rechazad)' THEN
        v_target_action := 'set_delivered';
    ELSIF v_raw_status ~ '(tránsito|transito|reparto|camino|ruta|planta|admitid|transit|delivery|onroute|ongoing|arrived|recepcionado|clasificado|redestin|disponible para retiro|retirado por courier)'
      AND v_raw_status !~ '(cread|listo para despacho|impres|eliminad|cancelad|rechazado por courier|skipped|reviewing|scheduled|a retirar|no retirado)' THEN
        v_target_action := 'set_in_transit';
    ELSE
        RETURN NEW;
    END IF;

    v_new_json := to_jsonb(NEW);
    v_tracking := TRIM(COALESCE(v_new_json->>'tracking_number', v_new_json->>'tracking', ''));

    -- Buscar el pedido de Shopify correspondiente
    IF (v_new_json->>'order_id') IS NOT NULL AND (v_new_json->>'order_id') != '' THEN
        BEGIN
            v_order_uuid := (v_new_json->>'order_id')::UUID;
            SELECT id, comercio, external_platform, raw_shopify_data, tracking_number, tracking_url, courier, operador, shopify_fulfillment_id, shopify_order_status, categoria_entrega, agenda
            INTO v_order
            FROM public.orders
            WHERE id = v_order_uuid
            LIMIT 1;
        EXCEPTION WHEN OTHERS THEN
            v_order := NULL;
        END;
    END IF;

    IF v_order.id IS NULL AND v_tracking != '' AND UPPER(v_tracking) NOT IN ('N/A', 'NO INFORMADO', '-') THEN
        SELECT id, comercio, external_platform, raw_shopify_data, tracking_number, tracking_url, courier, operador, shopify_fulfillment_id, shopify_order_status, categoria_entrega, agenda
        INTO v_order
        FROM public.orders
        WHERE tracking_number = v_tracking
          AND UPPER(COALESCE(external_platform, '')) = 'SHOPIFY'
        ORDER BY created_at DESC
        LIMIT 1;
    END IF;

    IF v_order.id IS NULL OR UPPER(COALESCE(v_order.external_platform, '')) != 'SHOPIFY' THEN
        RETURN NEW;
    END IF;

    -- Omitir pedidos de retiro en tienda
    IF UPPER(TRIM(COALESCE(v_order.categoria_entrega, ''))) = 'RETIRO' OR UPPER(TRIM(COALESCE(v_order.agenda, ''))) = 'RETIRO' THEN
        RETURN NEW;
    END IF;

    -- Si ya está en delivered en Shopify, no retroceder a in_transit
    IF v_order.shopify_order_status = 'delivered' THEN
        RETURN NEW;
    END IF;
    IF v_target_action = 'set_in_transit' AND v_order.shopify_order_status = 'in_transit' THEN
        RETURN NEW;
    END IF;

    -- Verificar integración activa con bidirección habilitada
    SELECT id, merchant_id, sync_tracking_enabled
    INTO v_integration
    FROM public.merchant_integrations
    WHERE platform = 'Shopify'
      AND is_active = true
      AND UPPER(TRIM(comercio)) = UPPER(TRIM(v_order.comercio))
    LIMIT 1;

    IF v_integration.id IS NULL OR COALESCE(v_integration.sync_tracking_enabled, false) = false THEN
        RETURN NEW;
    END IF;

    v_shopify_order_id := v_order.raw_shopify_data->>'id';
    IF v_shopify_order_id IS NULL OR v_shopify_order_id = '' THEN
        RETURN NEW;
    END IF;

    SELECT id INTO v_existing_queue_id
    FROM public.shopify_fulfillment_queue
    WHERE order_id = v_order.id
      AND action_type = v_target_action
      AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
    LIMIT 1;

    IF v_existing_queue_id IS NULL THEN
        INSERT INTO public.shopify_fulfillment_queue (
            order_id, merchant_id, comercio, shopify_order_id,
            tracking_number, tracking_url, courier, operador,
            shopify_fulfillment_id, action_type, status
        ) VALUES (
            v_order.id, v_integration.merchant_id, v_order.comercio, v_shopify_order_id,
            COALESCE(v_order.tracking_number, v_tracking),
            COALESCE(v_order.tracking_url, v_new_json->>'tracking_url'),
            COALESCE(v_order.courier, v_new_json->>'courier'),
            v_order.operador,
            v_order.shopify_fulfillment_id,
            v_target_action,
            'pending'
        );
    END IF;

    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'Aviso en enqueue_shopify_shipment_status_trigger_func: %', SQLERRM;
    RETURN NEW;
END;
$function$;

-- 4. Recalcular envíos existentes con "Retirado por courier" en envios_unificados
--    (Esto disparará automáticamente trg_on_unified_shipment_status_change para actualizar
--     orders.transport_status_normalized = 'EN TRÁNSITO' y pasar los elegibles a 'Despachado')
UPDATE public.envios_unificados
SET global_status = 'DESPACHADO'
WHERE LOWER(COALESCE(status, '')) LIKE '%retirado por courier%'
  AND LOWER(COALESCE(status, '')) NOT LIKE '%no retirado%'
  AND global_status IS DISTINCT FROM 'DESPACHADO';

-- 5. Recargar schema cache de PostgREST
NOTIFY pgrst, 'reload schema';
