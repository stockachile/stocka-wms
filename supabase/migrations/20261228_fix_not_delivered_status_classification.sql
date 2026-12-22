-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: CORREGIR CLASIFICACIÓN DE "Envío no pudo ser entregado" Y ESTADOS
-- NEGATIVOS DE ENTREGA (EVITAR FALSO ENTREGADO EN WMS Y SHOPIFY)
-- Fecha: 2026-12-21 (Secuencia 20261228)
-- =========================================================================================
-- Causa raíz:
--   El estado de Envíame "Envío no pudo ser entregado" (code: NOT_DELIVERED) contiene la
--   subcadena "entregad", pero no coincidía con el patrón de exclusión "no entregad"
--   (por tener "pudo ser" en medio). Esto provocaba que:
--     1. classify_shipment_transport_status() retornara norm = 'ENTREGADO' en vez de 'ALERTA',
--        disparando auto-dispatch-delivered-to-entregado y cerrando pedidos no entregados.
--     2. get_global_status() asignara global_status = 'DESPACHADO' en vez de 'ALERTA'.
--     3. enqueue_shopify_shipment_status_trigger_func() encolara 'set_delivered' en Shopify
--        tanto para "Envío no pudo ser entregado" como para "Devolucion entregada".
--     4. shipment_status_priority() priorizara erróneamente estados negativos si global_status
--        venía desfasado.
--
-- Solución:
--   - Incorporar detección explícita por código estructurado de Envíame (NOT_DELIVERED,
--     RETURN_DELIVERED, ALLEGEDLY_LOST_SHIPMENT, DELIVERED_PUDO, etc.) y por texto
--     negativo en español/inglés ANTES de cualquier coincidencia con 'entregad'/'delivered'.
--   - Actualizar get_global_status(), classify_shipment_transport_status(),
--     enqueue_shopify_shipment_status_trigger_func(), enqueue_shopify_fulfillment_trigger_func()
--     y shipment_status_priority().
--   - Corregir global_status = 'ALERTA' en envios_unificados para registros con estado de
--     fallo/devolución/extravío/retención/daño.
-- =========================================================================================

BEGIN;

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

  -- Guardrail prioritario global: estados negativos de entrega, devoluciones, extravíos,
  -- retenciones, daños o expiraciones SIEMPRE son ALERTA (nunca DESPACHADO / ENTREGADO)
  IF s ~ '(devoluci[oó]n|devuelto|returned|return_delivered|entregado al remitente|entregado en origen|devuelto a origen|retorno a origen)'
     OR s ~ '(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|failed_delivery|delivery_failed|attempted_delivery)'
     OR s ~ '(requiere soluci[oó]n|pendiente - requiere|retenid|excepci[oó]n|siniestr|extraviad|allegedly_lost|da[nñ]ad|averiad|expirad|no hay quien reciba|sin moradores|domicilio cerrado|fallid|failed|incidencia)'
     OR (s LIKE '%rechazad%' AND s NOT LIKE '%rechazado por courier%')
  THEN
    RETURN 'ALERTA';
  END IF;

  -- Regla prioritaria global: "Retirado por courier" implica movimiento físico activo (EN TRÁNSITO / DESPACHADO)
  IF s LIKE '%retirado por courier%' AND s NOT LIKE '%no retirado%' THEN
    RETURN 'DESPACHADO';
  END IF;

  IF source_table = 'woodelivery_envios' THEN
    IF s IN ('unassigned', 'assigning', 'assigned', 'pendiente de retiro', 'sin movimiento', 'no retirado', 'a retirar') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s ~ '(cancel|anula|alerta)' THEN
      RETURN 'ALERTA';
    ELSIF s ~ '(processed|loaded|transit|arrived|completed|entregad|delivered|en tránsito|en transito|en ruta|reparto|planta|retirado|cargado|camino)' THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'lightdata_envios' THEN
    IF s IN ('no retirado', 'a retirar') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s = 'cancelado' OR s LIKE '%cancel%' THEN
      RETURN 'ALERTA';
    ELSIF s IN ('entregado', 'nadie') OR s LIKE '%entregad%' OR s LIKE '%camino%' THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'optiroute_orders' THEN
    IF s IN ('reviewing', 'scheduled', 'skipped') THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('cancelled', 'canceled', 'deleted') OR s LIKE '%cancel%' THEN
      RETURN 'ALERTA';
    ELSIF s IN ('onroute', 'ongoing', 'arrived', 'delivered', 'en ruta') THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'enviame_shipments' THEN
    IF s LIKE '%cancel%' THEN
      RETURN 'ALERTA';
    ELSIF s IN ('creado', 'eliminado', 'listo para despacho - impreso', 'listo para despacho') OR s LIKE '%impres%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('en reparto', 'en tránsito', 'entregado', 'entregado con exito', 'entregado con éxito', 'retirado por courier', 'disponible para retiro')
       OR s LIKE '%planta%' OR s LIKE '%transito%' OR s LIKE '%tránsito%' OR s LIKE '%reparto%' OR s LIKE '%entregad%' OR s LIKE '%ruta%' OR s LIKE '%camino%'
       OR s LIKE '%disponible para retiro%' OR s LIKE '%cambio de direcci%' OR s LIKE '%cambió de direcci%' THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'bluex_envios' THEN
    IF s IN ('cancelado', 'anulado') OR s LIKE '%cancel%' OR s LIKE '%fail%' THEN
      RETURN 'ALERTA';
    ELSIF s IN ('pickup', 'in_preparation', 'creado', 'emitido', 'ingresado', 'recepcionado', 'procesando')
       OR s LIKE '%pickup%' OR s LIKE '%preparation%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('in_transit', 'out_for_delivery', 'delivered', 'entregado', 'en reparto', 'en ruta', 'en camino', 'en tránsito', 'retirado por courier')
       OR s LIKE '%transit%' OR s LIKE '%deliver%' OR s LIKE '%ruta%' OR s LIKE '%reparto%' OR s LIKE '%entregad%' THEN
      RETURN 'DESPACHADO';
    END IF;
  ELSIF source_table = 'starken_envios' THEN
    IF s IN ('excepciones', 'excepcion', 'cancelado', 'anulado')
       OR s LIKE '%excepcion%' OR s LIKE '%cancel%' OR s LIKE '%fail%' THEN
      RETURN 'ALERTA';
    ELSIF s IN ('origen', 'en origen', 'creado', 'emitido', 'ingresado', 'recepcionado', 'recepcion')
       OR s LIKE '%origen%' THEN
      RETURN 'SIN MOVIMIENTO';
    ELSIF s IN ('transito', 'destino', 'reparto', 'entregados', 'entregado', 'redestino', 'redestinado', 'en transito', 'en destino', 'en reparto', 'retirado por courier')
       OR s LIKE '%transit%' OR s LIKE '%deliver%' OR s LIKE '%reparto%' OR s LIKE '%entregad%' OR s LIKE '%destino%' THEN
      RETURN 'DESPACHADO';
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
  v_enviame_code TEXT := '';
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

  -- 1. Enriquecer estado real en LightData (ALPHA) o extraer código estructurado en Envíame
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
    v_enviame_code := UPPER(TRIM(COALESCE(p_raw_data->'status'->>'code', '')));
  END IF;

  v_low := LOWER(TRIM(v_status_text));

  IF v_low = '' AND v_enviame_code = '' THEN
    RETURN jsonb_build_object('norm', 'SIN MOVIMIENTO', 'clean_status', 'Sin movimiento');
  END IF;

  -- 1B. Guardrail duro por código oficial de Envíame (evita cualquier falso positivo por texto)
  IF v_src = 'enviame_shipments' AND v_enviame_code <> '' THEN
    IF v_enviame_code IN ('RETURN_DELIVERED', 'RETURNED', 'RETURN_IN_TRANSIT', 'RETURN_TO_ORIGIN') THEN
      RETURN jsonb_build_object('norm', 'DEVOLUCIÓN', 'clean_status', COALESCE(NULLIF(v_status_text, ''), v_enviame_code));
    END IF;
    IF v_enviame_code IN ('NOT_DELIVERED', 'ALLEGEDLY_LOST_SHIPMENT', 'LOST', 'LOST_SHIPMENT', 'DAMAGED', 'DAMAGED_SHIPMENT', 'EXPIRED', 'ON_HOLD', 'HOLD', 'EXCEPTION', 'CANCELLED', 'CANCELED', 'FAILED_DELIVERY') THEN
      RETURN jsonb_build_object('norm', 'ALERTA', 'clean_status', COALESCE(NULLIF(v_status_text, ''), v_enviame_code));
    END IF;
    IF v_enviame_code = 'DELIVERED_PUDO' THEN
      RETURN jsonb_build_object('norm', 'EN TRÁNSITO', 'clean_status', COALESCE(NULLIF(v_status_text, ''), 'Disponible para retiro'));
    END IF;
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
  IF v_low ~ '(devoluci[oó]n|devuelto|returned|return_delivered|entregado al remitente|entregado en origen|devuelto a origen|retorno a origen)' THEN
    RETURN jsonb_build_object('norm', 'DEVOLUCIÓN', 'clean_status', v_status_text);
  END IF;

  -- 4. Alertas, excepciones, siniestros, entregas fallidas o cancelaciones de guía
  IF v_low ~ '(requiere soluci[oó]n|pendiente - requiere|retenid|excepci[oó]n|siniestr|extraviad|allegedly_lost|da[nñ]ad|averiad|expirad|no hay quien reciba|sin moradores|domicilio cerrado|no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|failed_delivery|delivery_failed|attempted_delivery|fallid|failed|cancel|anula|eliminad|deleted)'
     OR (v_low LIKE '%rechazad%' AND v_low NOT LIKE '%rechazado por courier%')
  THEN
    RETURN jsonb_build_object('norm', 'ALERTA', 'clean_status', v_status_text);
  END IF;

  -- 5. ENTREGADO exitoso al destinatario final
  IF v_low ~ '(entregad|delivered|completed|entrega exitosa|recibido conforme)'
     AND v_low !~ '(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|delivered_pudo|return_delivered|fallid|rechazad|remitente|devuel|devoluc|origen|disponible para retiro|listo para retiro|pendiente|da[nñ]ad|extraviad|retenid|expirad|no hay quien reciba)'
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

-- 3. Actualizar public.shipment_status_priority para blindar estados negativos de entrega
CREATE OR REPLACE FUNCTION public.shipment_status_priority(
  p_source_table TEXT,
  p_status TEXT,
  p_global_status TEXT DEFAULT NULL,
  p_raw_data JSONB DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
AS $fn$
DECLARE
  v_raw TEXT := TRIM(COALESCE(p_status, ''));
  v_st  TEXT;
  v_gs  TEXT := UPPER(TRIM(COALESCE(p_global_status, '')));
  v_env_code TEXT := '';
BEGIN
  -- LightData a veces almacena una coordenada en status y el estado real en raw_data[23]
  IF LOWER(TRIM(COALESCE(p_source_table, ''))) = 'lightdata_envios'
     AND v_raw ~ '^-?[0-9]+\.[0-9]+$'
     AND p_raw_data IS NOT NULL
     AND jsonb_typeof(p_raw_data) = 'array'
     AND p_raw_data->>23 IS NOT NULL THEN
    v_raw := TRIM(p_raw_data->>23);
  END IF;

  IF LOWER(TRIM(COALESCE(p_source_table, ''))) = 'enviame_shipments'
     AND p_raw_data IS NOT NULL
     AND jsonb_typeof(p_raw_data) = 'object' THEN
    v_env_code := UPPER(TRIM(COALESCE(p_raw_data->'status'->>'code', '')));
  END IF;

  v_st := LOWER(v_raw);

  -- 0: Cancelado / Anulado (prioridad mínima salvo que sea el único envío)
  IF v_st IN ('cancelado', 'cancelled', 'anulado', 'cancelado en woodelivery')
     OR v_st LIKE 'cancelado%' THEN
    RETURN 0;
  END IF;

  -- 300: Devolución / Incidencia / Entrega fallida / No retirado (SIEMPRE antes de 500)
  IF v_env_code IN ('NOT_DELIVERED', 'RETURN_DELIVERED', 'RETURNED', 'ALLEGEDLY_LOST_SHIPMENT', 'LOST', 'DAMAGED', 'EXPIRED', 'ON_HOLD', 'EXCEPTION')
     OR v_st ~ '(devoluci[oó]n|devuelto|returned|return_delivered|no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|extraviad|da[nñ]ad|expirad|no hay quien reciba|requiere soluci[oó]n|pendiente - requiere|retenid|incidencia|siniestr|fallid|failed)'
     OR v_st IN ('no retirado', 'skipped', 'nadie')
     OR (v_st LIKE '%rechazado%' AND v_st NOT LIKE '%rechazado por courier%')
     OR v_gs IN ('DEVOLUCIÓN', 'ALERTA') THEN
    RETURN 300;
  END IF;

  -- 500: Entregado exitoso al destinatario (máxima prioridad)
  IF v_st IN ('entregado', 'entregados', 'delivered', 'entregado con exito', 'entregado con éxito', 'entregado al cliente')
     OR v_st LIKE '%entregado con exito%'
     OR v_st LIKE '%entregado con éxito%'
     OR v_st LIKE '%entregado al cliente%'
     OR (v_gs = 'ENTREGADO' AND v_env_code <> 'DELIVERED_PUDO') THEN
    RETURN 500;
  END IF;

  -- 400: En tránsito / En reparto / En planta / Despachado / Disponible para retiro
  IF v_env_code = 'DELIVERED_PUDO'
     OR v_st LIKE '%tránsito%'
     OR v_st LIKE '%transito%'
     OR v_st LIKE '%reparto%'
     OR v_st LIKE '%camino%'
     OR v_st LIKE '%planta%'
     OR v_st LIKE '%disponible para retiro%'
     OR (v_st LIKE '%retirado por courier%' AND v_st NOT LIKE '%no retirado%')
     OR v_st = 'destino'
     OR v_st LIKE '%despachado%'
     OR v_st LIKE '%ruta%'
     OR v_gs IN ('EN TRÁNSITO', 'DESPACHADO') THEN
    RETURN 400;
  END IF;

  -- 200: Listo para despacho / A retirar
  IF v_st IN ('listo para despacho', 'listo para despacho - impreso', 'a retirar')
     OR v_st LIKE '%listo para%' THEN
    RETURN 200;
  END IF;

  -- 100: Creado / Pendiente / Preparación / Reviewing
  RETURN 100;
END;
$fn$;

-- 4. Actualizar trigger de sincronización de eventos de transporte hacia Shopify
--    (Evita encolar set_delivered para "Envío no pudo ser entregado" o "Devolucion entregada")
CREATE OR REPLACE FUNCTION public.enqueue_shopify_shipment_status_trigger_func()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
    v_new_json JSONB;
    v_raw_status TEXT;
    v_old_status TEXT;
    v_env_code TEXT := '';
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

    v_new_json := to_jsonb(NEW);
    v_env_code := UPPER(TRIM(COALESCE(
        v_new_json->'raw_payload'->'status'->>'code',
        v_new_json->'raw_data'->'status'->>'code',
        ''
    )));

    -- Guardrail duro: devoluciones, intentos fallidos, extravíos o retenciones NUNCA disparan set_delivered ni set_in_transit
    IF v_env_code IN ('NOT_DELIVERED', 'RETURN_DELIVERED', 'RETURNED', 'RETURN_IN_TRANSIT', 'ALLEGEDLY_LOST_SHIPMENT', 'LOST', 'DAMAGED', 'EXPIRED', 'ON_HOLD', 'EXCEPTION', 'CANCELLED')
       OR v_raw_status ~ '(devoluci[oó]n|devuel|returned|return_delivered|remitente|no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|imposible entregar|entrega fallid|intento fallid|intento de entrega|not_delivered|not delivered|undelivered|failed_delivery|delivery_failed|attempted_delivery|fallid|failed|retenid|extraviad|siniestr|da[nñ]ad|averiad|expirad|no hay quien reciba|sin moradores|domicilio cerrado|cancel|anula|eliminad)'
       OR (v_raw_status LIKE '%rechazad%' AND v_raw_status NOT LIKE '%rechazado por courier%') THEN
        RETURN NEW;
    END IF;

    -- Clasificar estado de transporte en Entregado o En Tránsito
    IF v_env_code <> 'DELIVERED_PUDO'
       AND v_raw_status ~ '(entregad|delivered|entrega exitosa|recibido conforme)'
       AND v_raw_status !~ '(disponible para retiro|listo para retiro|origen|pendiente)' THEN
        v_target_action := 'set_delivered';
    ELSIF v_env_code = 'DELIVERED_PUDO'
       OR (v_raw_status ~ '(tránsito|transito|reparto|camino|ruta|planta|admitid|transit|delivery|onroute|ongoing|arrived|recepcionado|clasificado|redestin|disponible para retiro|retirado por courier)'
           AND v_raw_status !~ '(cread|listo para despacho|impres|eliminad|cancelad|rechazado por courier|skipped|reviewing|scheduled|a retirar|no retirado)') THEN
        v_target_action := 'set_in_transit';
    ELSE
        RETURN NEW;
    END IF;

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

-- 5. Blindar estado_ruta_optiroute en enqueue_shopify_fulfillment_trigger_func()
--    (Excluye estados negativos de entrega de v_is_delivered)
CREATE OR REPLACE FUNCTION public.enqueue_shopify_fulfillment_trigger_func()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
    v_integration RECORD;
    v_shopify_order_id TEXT;
    v_action TEXT;
    v_existing_queue_id UUID;
    v_has_tracking BOOLEAN;
    v_is_dispatched BOOLEAN;
    v_was_dispatched BOOLEAN;
    v_is_delivered BOOLEAN;
    v_was_delivered BOOLEAN;
    v_is_in_transit BOOLEAN;
    v_was_in_transit BOOLEAN;
    v_tracking_changed BOOLEAN;
    v_tracking_url_upgraded BOOLEAN;
    v_is_preparing BOOLEAN;
    v_is_picked BOOLEAN;
    v_was_picked BOOLEAN;
    v_is_pickup BOOLEAN;
    v_new_opti_low TEXT;
    v_old_opti_low TEXT;
BEGIN
    IF NEW.external_platform IS NULL OR UPPER(NEW.external_platform) != 'SHOPIFY' THEN
        RETURN NEW;
    END IF;

    IF COALESCE(NEW.closed_by_automation, '') LIKE 'backfill:%'
       AND COALESCE(NEW.created_at, NOW()) < NOW() - INTERVAL '7 days' THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        IF (OLD.estado_wms IS NOT DISTINCT FROM NEW.estado_wms)
           AND (OLD.status IS NOT DISTINCT FROM NEW.status)
           AND (OLD.lightdata_status IS NOT DISTINCT FROM NEW.lightdata_status)
           AND (OLD.woodelivery_status IS NOT DISTINCT FROM NEW.woodelivery_status)
           AND (OLD.estado_ruta_optiroute IS NOT DISTINCT FROM NEW.estado_ruta_optiroute)
           AND (OLD.tracking_number IS NOT DISTINCT FROM NEW.tracking_number)
           AND (OLD.tracking_url IS NOT DISTINCT FROM NEW.tracking_url)
           AND (OLD.courier IS NOT DISTINCT FROM NEW.courier) THEN
            RETURN NEW;
        END IF;
    END IF;

    SELECT id, merchant_id, sync_tracking_enabled, sync_intermediate_statuses, granted_scopes
    INTO v_integration
    FROM public.merchant_integrations
    WHERE platform = 'Shopify'
      AND is_active = true
      AND UPPER(TRIM(comercio)) = UPPER(TRIM(NEW.comercio))
    LIMIT 1;

    IF v_integration.id IS NULL OR COALESCE(v_integration.sync_tracking_enabled, false) = false THEN
        RETURN NEW;
    END IF;

    BEGIN
        v_shopify_order_id := NEW.raw_shopify_data->>'id';
    EXCEPTION WHEN OTHERS THEN
        v_shopify_order_id := NULL;
    END;

    IF v_shopify_order_id IS NULL OR v_shopify_order_id = '' THEN
        RETURN NEW;
    END IF;

    v_is_pickup := (UPPER(TRIM(COALESCE(NEW.categoria_entrega, ''))) = 'RETIRO')
                   OR (UPPER(TRIM(COALESCE(NEW.agenda, ''))) = 'RETIRO')
                   OR (UPPER(TRIM(COALESCE(NEW.operador, ''))) LIKE 'SUCURSAL%')
                   OR (LOWER(COALESCE(NEW.shipping_method, '')) LIKE '%retiro%');

    v_new_opti_low := LOWER(TRIM(COALESCE(NEW.estado_ruta_optiroute, '')));
    v_old_opti_low := CASE WHEN TG_OP = 'UPDATE' THEN LOWER(TRIM(COALESCE(OLD.estado_ruta_optiroute, ''))) ELSE '' END;

    -- Autoridad ALPHA: lightdata_status NO dispara set_delivered (solo estado_wms = Entregado o woodelivery_status Entregado/Completed)
    v_is_delivered := (LOWER(TRIM(COALESCE(NEW.status, ''))) IN ('entregado', 'delivered'))
                      OR (LOWER(TRIM(COALESCE(NEW.estado_wms, ''))) = 'entregado')
                      OR (LOWER(TRIM(COALESCE(NEW.woodelivery_status, ''))) IN ('entregado', 'completed', 'delivered'))
                      OR (v_new_opti_low ~ '(entregad|delivered)'
                          AND v_new_opti_low !~ '(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|not_delivered|not delivered|undelivered|fallid|devoluc|devuel|rechazad)');
    v_was_delivered := CASE WHEN TG_OP = 'UPDATE' THEN
        (LOWER(TRIM(COALESCE(OLD.status, ''))) IN ('entregado', 'delivered'))
        OR (LOWER(TRIM(COALESCE(OLD.estado_wms, ''))) = 'entregado')
        OR (LOWER(TRIM(COALESCE(OLD.woodelivery_status, ''))) IN ('entregado', 'completed', 'delivered'))
        OR (v_old_opti_low ~ '(entregad|delivered)'
            AND v_old_opti_low !~ '(no pudo ser entregad|no se pudo entregar|no fue entregad|no entregad|sin entregar|not_delivered|not delivered|undelivered|fallid|devoluc|devuel|rechazad)')
    ELSE false END;

    v_is_in_transit := (LOWER(TRIM(COALESCE(NEW.status, ''))) IN ('en tránsito', 'en transito', 'in_transit', 'en reparto'))
                       OR (LOWER(COALESCE(NEW.woodelivery_status, '')) ~ '(tr[aá]nsito|reparto|ruta|camino|planta|cargado|destino|transit|arrived|loaded|processed)')
                       OR (LOWER(COALESCE(NEW.lightdata_status, '')) ~ '(camino|planta|recepcionado|clasificado|reparto|tránsito|transito|ruta)')
                       OR (v_new_opti_low ~ '(route|ruta|camino|onroute|ongoing|arrived)');
    v_was_in_transit := CASE WHEN TG_OP = 'UPDATE' THEN
        (LOWER(TRIM(COALESCE(OLD.status, ''))) IN ('en tránsito', 'en transito', 'in_transit', 'en reparto'))
        OR (LOWER(COALESCE(OLD.woodelivery_status, '')) ~ '(tr[aá]nsito|reparto|ruta|camino|planta|cargado|destino|transit|arrived|loaded|processed)')
        OR (LOWER(COALESCE(OLD.lightdata_status, '')) ~ '(camino|planta|recepcionado|clasificado|reparto|tránsito|transito|ruta)')
        OR (v_old_opti_low ~ '(route|ruta|camino|onroute|ongoing|arrived)')
    ELSE false END;

    v_is_dispatched := (LOWER(COALESCE(NEW.estado_wms, '')) IN ('despachado', 'entregado'))
                       OR (LOWER(COALESCE(NEW.status, '')) IN ('despachado', 'retirado', 'entregado'));
    v_was_dispatched := CASE WHEN TG_OP = 'UPDATE' THEN
        (LOWER(COALESCE(OLD.estado_wms, '')) IN ('despachado', 'entregado'))
        OR (LOWER(COALESCE(OLD.status, '')) IN ('despachado', 'retirado', 'entregado'))
    ELSE false END;

    v_has_tracking := (
        NEW.tracking_number IS NOT NULL
        AND TRIM(NEW.tracking_number) != ''
        AND UPPER(TRIM(NEW.tracking_number)) NOT IN ('N/A', 'S/N', 'NO INFORMADO', 'NOINFORMADO', 'NULL', '-')
        AND TRIM(NEW.tracking_number) != TRIM(COALESCE(NEW.external_order_number, ''))
        AND TRIM(NEW.tracking_number) !~ '^46[0-9]{6,}$'
    );
    v_tracking_changed := CASE WHEN TG_OP = 'UPDATE' THEN
        v_has_tracking AND (COALESCE(TRIM(OLD.tracking_number), '') IS DISTINCT FROM COALESCE(TRIM(NEW.tracking_number), ''))
    ELSE v_has_tracking END;

    v_tracking_url_upgraded := CASE WHEN TG_OP = 'UPDATE' THEN
        v_has_tracking
        AND COALESCE(NEW.tracking_url, '') ILIKE '%app.woodelivery.com/t?q=%'
        AND COALESCE(TRIM(OLD.tracking_url), '') IS DISTINCT FROM COALESCE(TRIM(NEW.tracking_url), '')
    ELSE false END;

    v_is_preparing := (LOWER(TRIM(COALESCE(NEW.estado_wms, ''))) = 'en preparación');
    v_is_picked := (LOWER(TRIM(COALESCE(NEW.estado_wms, ''))) IN ('pickeado', 'listo para retiro'))
                   OR (LOWER(TRIM(COALESCE(NEW.status, ''))) = 'listo para retiro');
    v_was_picked := CASE WHEN TG_OP = 'UPDATE' THEN
        (LOWER(TRIM(COALESCE(OLD.estado_wms, ''))) IN ('pickeado', 'listo para retiro'))
        OR (LOWER(TRIM(COALESCE(OLD.status, ''))) = 'listo para retiro')
    ELSE false END;

    IF v_is_delivered AND NOT v_is_pickup AND (NEW.shopify_fulfillment_id IS NULL OR TRIM(NEW.shopify_fulfillment_id) = '') THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.shopify_fulfillment_queue
            WHERE order_id = NEW.id AND action_type = 'create_fulfillment' AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        ) THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador, 'create_fulfillment', 'pending'
            );
        END IF;
    END IF;

    IF v_tracking_url_upgraded AND NOT v_is_pickup AND NEW.shopify_fulfillment_id IS NOT NULL AND TRIM(NEW.shopify_fulfillment_id) != '' THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.shopify_fulfillment_queue
            WHERE order_id = NEW.id
              AND action_type = 'update_tracking'
              AND status IN ('pending', 'processing', 'completed')
              AND TRIM(COALESCE(tracking_url, '')) = TRIM(COALESCE(NEW.tracking_url, ''))
        ) THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador,
                shopify_fulfillment_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador,
                NEW.shopify_fulfillment_id, 'update_tracking', 'pending'
            );
        END IF;
    END IF;

    -- CASO 0: Pedido con transporte ENTREGADO -> "Entregado" (set_delivered) en Shopify
    IF v_is_delivered AND NOT v_was_delivered AND NOT v_is_pickup THEN
        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id
          AND action_type = 'set_delivered'
          AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        LIMIT 1;

        IF v_existing_queue_id IS NULL THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador,
                shopify_fulfillment_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador,
                NEW.shopify_fulfillment_id, 'set_delivered', 'pending'
            );
        END IF;
        RETURN NEW;
    END IF;

    -- CASO 0.5: Pedido con transporte EN TRÁNSITO -> "En tránsito" (set_in_transit) en Shopify
    IF v_is_in_transit AND NOT v_was_in_transit AND NOT v_is_pickup AND NOT v_is_delivered THEN
        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id
          AND action_type = 'set_in_transit'
          AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        LIMIT 1;

        IF v_existing_queue_id IS NULL THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador,
                shopify_fulfillment_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador,
                NEW.shopify_fulfillment_id, 'set_in_transit', 'pending'
            );
        END IF;
        RETURN NEW;
    END IF;

    -- CASO A: Pedido Despachado / Retirado (o actualización de tracking)
    IF (v_is_dispatched AND (NOT v_was_dispatched OR (v_tracking_changed AND NOT v_is_delivered AND COALESCE(NEW.shopify_order_status, '') != 'delivered')))
       OR (v_is_picked AND NOT v_is_pickup AND v_tracking_changed AND NEW.shopify_fulfillment_id IS NOT NULL) THEN
        IF NEW.shopify_fulfillment_id IS NOT NULL AND TRIM(NEW.shopify_fulfillment_id) != '' THEN
            v_action := 'update_tracking';
        ELSE
            v_action := 'create_fulfillment';
        END IF;

        IF v_action = 'update_tracking' THEN
            IF NOT v_has_tracking THEN RETURN NEW; END IF;
            IF EXISTS (
                SELECT 1 FROM public.shopify_fulfillment_queue
                WHERE order_id = NEW.id
                  AND action_type IN ('create_fulfillment', 'update_tracking')
                  AND status = 'completed'
                  AND TRIM(COALESCE(tracking_number, '')) = TRIM(COALESCE(NEW.tracking_number, ''))
                  AND TRIM(COALESCE(tracking_url, '')) = TRIM(COALESCE(NEW.tracking_url, ''))
            ) THEN
                RETURN NEW;
            END IF;
        END IF;

        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id AND action_type = v_action AND status IN ('pending', 'needs_reauth')
        LIMIT 1;

        IF v_existing_queue_id IS NOT NULL THEN
            UPDATE public.shopify_fulfillment_queue
            SET tracking_number = NEW.tracking_number,
                tracking_url = NEW.tracking_url,
                courier = NEW.courier,
                operador = NEW.operador,
                shopify_fulfillment_id = NEW.shopify_fulfillment_id,
                status = 'pending',
                updated_at = NOW()
            WHERE id = v_existing_queue_id;
        ELSE
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador,
                shopify_fulfillment_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador,
                NEW.shopify_fulfillment_id, v_action, 'pending'
            );
        END IF;

        RETURN NEW;
    END IF;

    -- CASO B1: Distribución Pickeado -> create_fulfillment
    IF v_is_picked AND (NOT v_is_pickup) AND (NOT v_was_picked)
       AND (NEW.shopify_fulfillment_id IS NULL OR TRIM(NEW.shopify_fulfillment_id) = '') THEN
        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id AND action_type = 'create_fulfillment' AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        LIMIT 1;
        IF v_existing_queue_id IS NULL THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id,
                tracking_number, tracking_url, courier, operador, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id,
                NEW.tracking_number, NEW.tracking_url, NEW.courier, NEW.operador, 'create_fulfillment', 'pending'
            );
        END IF;
        RETURN NEW;
    END IF;

    -- CASO B2: Retiro en "Listo para retiro" -> set_ready_for_pickup
    IF v_is_picked AND v_is_pickup AND (NOT v_was_picked) AND (NEW.shopify_fulfillment_id IS NULL) THEN
        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id AND action_type = 'set_ready_for_pickup' AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        LIMIT 1;
        IF v_existing_queue_id IS NULL THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id, 'set_ready_for_pickup', 'pending'
            );
        END IF;
        RETURN NEW;
    END IF;

    -- CASO C: En Preparación -> set_in_progress
    IF v_is_preparing
       AND (COALESCE(v_integration.sync_intermediate_statuses, true) = true)
       AND (NEW.shopify_fulfillment_id IS NULL)
       AND (TG_OP = 'INSERT' OR LOWER(COALESCE(OLD.estado_wms, '')) NOT IN ('en preparación', 'pickeado', 'listo para retiro', 'despachado', 'entregado')) THEN
        SELECT id INTO v_existing_queue_id
        FROM public.shopify_fulfillment_queue
        WHERE order_id = NEW.id AND action_type = 'set_in_progress' AND status IN ('pending', 'processing', 'completed', 'needs_reauth')
        LIMIT 1;
        IF v_existing_queue_id IS NULL THEN
            INSERT INTO public.shopify_fulfillment_queue (
                order_id, merchant_id, comercio, shopify_order_id, action_type, status
            ) VALUES (
                NEW.id, v_integration.merchant_id, NEW.comercio, v_shopify_order_id, 'set_in_progress', 'pending'
            );
        END IF;
        RETURN NEW;
    END IF;

    RETURN NEW;
EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'Aviso en enqueue_shopify_fulfillment_trigger_func: %', SQLERRM;
    RETURN NEW;
END;
$function$;

-- 6. Recalcular global_status en envios_unificados para registros con estados negativos/alerta/devolución
--    que habían quedado como DESPACHADO o SIN MOVIMIENTO (sin disparar mutaciones masivas sobre pedidos históricos)
DO $$
BEGIN
  PERFORM set_config('app.recomputing_vigencia', 'true', true);
  UPDATE public.envios_unificados
  SET global_status = 'ALERTA'
  WHERE global_status IS DISTINCT FROM 'ALERTA'
    AND public.get_global_status(source_table, status) = 'ALERTA';
END $$;

COMMIT;
