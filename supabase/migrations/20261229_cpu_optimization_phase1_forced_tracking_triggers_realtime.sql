-- =========================================================================================
-- WMS STOCKA - FASE 1: OPTIMIZACIÓN DE CPU (99% -> <15%), TRIGGERS NO-OP Y REALTIME
-- Fecha: 2026-12-22 (migración 20261229)
--
-- Hallazgos verificados en producción (pg_stat_statements últimos 5 días):
--   1. `handle_unified_shipment_status_change()` escaneaba TODAS las 37,024 filas de `orders`
--      vía `idx_orders_created_at_desc` (162,189 buffers / 1.29 GB / 766 ms por envío) por culpa
--      de `ORDER BY o.created_at DESC LIMIT 1` al buscar `wms_forced_tracking` (solo 90 filas).
--   2. `UPDATE enviame_shipments SET updated_at = ...` (round-robin no-op del poller 5m)
--      disparaba `trg_sync_enviame` y `trg_sync_enviame_shipment_to_orders` -> 1,968 ms por fila
--      (12.26% de toda la CPU).
--   3. Los triggers `sync_woodelivery_to_unified`, `sync_enviame_to_unified`,
--      `check_multiple_shipments_movement_func` y `trg_refresh_envios_unificados_vigencia_func`
--      reescribían/recalculaban filas idénticas sin guard `IS DISTINCT FROM`, generando millones
--      de tuplas muertas, 304k Seq Scans en `incidencias` y 497k Seq Scans en `profiles`.
--   4. `public.woodelivery_envios` estaba en `supabase_realtime` con 0 suscriptores activos,
--      inflando `realtime.list_changes` al 16.88% de la CPU total.
--
-- 100% idempotente, sin pérdida de datos y sin cambios en reglas de negocio WMS.
-- =========================================================================================

SET search_path TO public, extensions;

-- =========================================================================================
-- 1. ÍNDICES DE ALTO IMPACTO (forced_tracking con created_at DESC, incidencias, profiles)
-- =========================================================================================

-- 1.1 Índice compuesto parcial para wms_forced_tracking incluyendo created_at DESC
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'orders'
      AND indexname = 'idx_orders_forced_tracking'
      AND indexdef ILIKE '%created_at DESC%'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_orders_forced_tracking_v2
      ON public.orders (
        UPPER(TRIM(BOTH FROM ((raw_shopify_data -> 'wms_forced_tracking') ->> 'tracking_number'))),
        created_at DESC
      )
      WHERE COALESCE(((raw_shopify_data -> 'wms_forced_tracking') ->> 'active')::boolean, FALSE) IS TRUE;
    DROP INDEX IF EXISTS public.idx_orders_forced_tracking;
    ALTER INDEX IF EXISTS public.idx_orders_forced_tracking_v2 RENAME TO idx_orders_forced_tracking;
  END IF;
END $$;

-- 1.2 Eliminar los ~304,641 Seq Scans en public.incidencias (check_multiple_shipments_movement_func)
CREATE INDEX IF NOT EXISTS idx_incidencias_pending_title
  ON public.incidencias (title)
  WHERE status = 'pendiente';

-- 1.3 Eliminar los ~497,000 Seq Scans en public.profiles (SELECT id FROM profiles WHERE role = 'admin' LIMIT 1)
CREATE INDEX IF NOT EXISTS idx_profiles_admin_role
  ON public.profiles (id)
  WHERE role = 'admin';

-- 1.4 Eliminar índice estrictamente duplicado y sin uso (4.2 MB, 0 scans) en public.envios_unificados
--     (cubierto por idx_envios_unificados_pedido_referencia)
DROP INDEX IF EXISTS public.idx_envios_unificados_ref;


-- =========================================================================================
-- 2. SACAR public.woodelivery_envios DE supabase_realtime (0 suscriptores frontend)
-- =========================================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'woodelivery_envios'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.woodelivery_envios;
  END IF;
END $$;


-- =========================================================================================
-- 3. OPTIMIZAR handle_unified_shipment_status_change()
--    - Early-return en UPDATE cuando no cambió ninguna columna de negocio relevante
--    - CTE MATERIALIZED en lookup de wms_forced_tracking para garantizar uso de
--      idx_orders_forced_tracking (90 filas -> <0.2 ms en vez de 766 ms escaneando 37k filas)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.handle_unified_shipment_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_courier_upper TEXT := UPPER(TRIM(COALESCE(NEW.courier, '')));
  v_class JSONB;
  v_norm TEXT;
  v_clean_status TEXT;
  v_eff_tracking TEXT;
  v_ship_comercio TEXT := UPPER(TRIM(COALESCE(NEW.empresa_comercio_proveedor, '')));
  v_ref_clean TEXT;
  v_sigla TEXT;
  v_order public.orders;
  v_forced_track TEXT;
  v_new_hist JSONB;
  v_target_wms TEXT := NULL;
  v_target_status TEXT := NULL;
  v_rule_id TEXT := NULL;
  v_admin_id UUID;
  v_inc_title TEXT;
  v_has_woodelivery BOOLEAN := FALSE;
  v_wd_url TEXT := NULL;
  v_incoming_rank INTEGER := 100;
  v_order_rank INTEGER := 100;
  v_is_different_tracking BOOLEAN := FALSE;
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NEW;
  END IF;

  -- Guard no-op: si es UPDATE y no cambió ningún campo relevante del envío, omitir reproceso
  IF TG_OP = 'UPDATE'
     AND OLD.source_table IS NOT DISTINCT FROM NEW.source_table
     AND OLD.source_id IS NOT DISTINCT FROM NEW.source_id
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.global_status IS NOT DISTINCT FROM NEW.global_status
     AND OLD.tracking IS NOT DISTINCT FROM NEW.tracking
     AND OLD.tracking_url IS NOT DISTINCT FROM NEW.tracking_url
     AND OLD.courier IS NOT DISTINCT FROM NEW.courier
     AND OLD.pedido_referencia IS NOT DISTINCT FROM NEW.pedido_referencia
     AND OLD.empresa_comercio_proveedor IS NOT DISTINCT FROM NEW.empresa_comercio_proveedor
     AND OLD.raw_data IS NOT DISTINCT FROM NEW.raw_data THEN
    RETURN NEW;
  END IF;

  IF NEW.source_table = 'enviame_shipments'
     AND v_courier_upper ~ '(RECIBELO|RECÍBELO|WELIVERY|WOODELIVERY|WODELY)' THEN
    RETURN NEW;
  END IF;

  -- Si este envío viene de LightData y ya existe seguimiento autoritativo en WooDelivery, ceder autoridad
  IF NEW.source_table = 'lightdata_envios' AND NEW.source_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.woodelivery_envios wd
      WHERE wd.external_key = NEW.source_id
        AND wd.source_kind = 'lightdata'
    ) INTO v_has_woodelivery;

    IF v_has_woodelivery THEN
      RETURN NEW;
    END IF;
  END IF;

  v_class := public.classify_shipment_transport_status(NEW.source_table, NEW.status, NEW.raw_data);
  v_norm := v_class->>'norm';
  v_clean_status := v_class->>'clean_status';

  -- REGLA DE AUTORIDAD ALPHA: LightData solo es confiable hasta el retiro en bodega.
  IF NEW.source_table = 'lightdata_envios' AND v_norm = 'ENTREGADO' THEN
    v_norm := 'EN TRÁNSITO';
    v_clean_status := 'Retirado por Alpha (esperando confirmación WooDelivery)';
  END IF;

  IF NEW.source_table IN ('lightdata_envios', 'woodelivery_envios') THEN
    v_eff_tracking := COALESCE(NULLIF(TRIM(NEW.source_id), ''), NULLIF(TRIM(NEW.tracking), ''));
  ELSE
    v_eff_tracking := NULLIF(TRIM(NEW.tracking), '');
  END IF;
  IF UPPER(COALESCE(v_eff_tracking, '')) IN ('N/A', 'NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', '-') THEN
    v_eff_tracking := NULL;
  END IF;

  IF NEW.source_table = 'woodelivery_envios'
     AND NEW.tracking_url IS NOT NULL
     AND NEW.tracking_url ILIKE '%app.woodelivery.com/t?q=%' THEN
    v_wd_url := TRIM(NEW.tracking_url);
  END IF;

  -- 1. Resolver pedido con máxima precisión
  IF NEW.pedido_referencia IS NOT NULL AND NEW.pedido_referencia ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT * INTO v_order FROM public.orders WHERE id = NEW.pedido_referencia::uuid LIMIT 1;
  END IF;

  -- Optimización crítica: CTE MATERIALIZED fuerza el uso del índice parcial idx_orders_forced_tracking
  -- (evita que ORDER BY created_at DESC LIMIT 1 engañe al planner hacia un scan completo de 37k filas)
  IF v_order.id IS NULL AND v_eff_tracking IS NOT NULL THEN
    WITH forced_candidates AS MATERIALIZED (
      SELECT o.*
      FROM public.orders o
      WHERE COALESCE((o.raw_shopify_data->'wms_forced_tracking'->>'active')::boolean, FALSE) IS TRUE
        AND UPPER(TRIM(BOTH FROM (o.raw_shopify_data->'wms_forced_tracking'->>'tracking_number'))) = UPPER(v_eff_tracking)
    )
    SELECT * INTO v_order
    FROM forced_candidates
    ORDER BY created_at DESC
    LIMIT 1;
  END IF;

  IF v_order.id IS NULL AND v_eff_tracking IS NOT NULL THEN
    SELECT * INTO v_order
    FROM public.orders o
    WHERE o.tracking_number = v_eff_tracking
      AND (v_ship_comercio IN ('', 'NO ASIGNADO', 'STOCKA') OR UPPER(TRIM(COALESCE(o.comercio, ''))) = v_ship_comercio)
    ORDER BY o.created_at DESC
    LIMIT 1;
  END IF;

  IF v_order.id IS NULL AND NEW.pedido_referencia IS NOT NULL AND TRIM(NEW.pedido_referencia) <> '' THEN
    v_ref_clean := REGEXP_REPLACE(TRIM(NEW.pedido_referencia), '^#+', '');
    IF v_ship_comercio NOT IN ('', 'NO ASIGNADO', 'STOCKA') THEN
      SELECT sigla INTO v_sigla FROM public.v_comercios_config WHERE UPPER(TRIM(nombre)) = v_ship_comercio LIMIT 1;
      IF v_sigla IS NOT NULL AND LENGTH(TRIM(v_sigla)) > 0 THEN
        v_ref_clean := REGEXP_REPLACE(v_ref_clean, '^' || TRIM(v_sigla) || '[#\-_]?', '', 'i');
      END IF;

      SELECT * INTO v_order
      FROM public.orders o
      WHERE UPPER(TRIM(COALESCE(o.comercio, ''))) = v_ship_comercio
        AND o.external_order_number IN (
          TRIM(NEW.pedido_referencia),
          v_ref_clean,
          '#' || v_ref_clean,
          COALESCE(v_sigla, '') || '#' || v_ref_clean,
          COALESCE(v_sigla, '') || v_ref_clean
        )
      ORDER BY o.created_at DESC
      LIMIT 1;
    ELSE
      IF LENGTH(v_ref_clean) >= 6 OR v_ref_clean ~ '^[A-Za-z]{2,}' THEN
        SELECT * INTO v_order
        FROM public.orders o
        WHERE o.external_order_number IN (TRIM(NEW.pedido_referencia), '#' || v_ref_clean, v_ref_clean)
        ORDER BY o.created_at DESC
        LIMIT 1;
      END IF;
    END IF;
  END IF;

  IF v_order.id IS NULL THEN
    RETURN NEW;
  END IF;

  IF COALESCE(v_order.estado_wms, '') IN ('Entregado', 'Cancelado', 'Archivado') THEN
    RETURN NEW;
  END IF;

  IF v_order.raw_shopify_data IS NOT NULL
     AND COALESCE((v_order.raw_shopify_data->'wms_forced_tracking'->>'active')::boolean, FALSE) IS TRUE THEN
    v_forced_track := NULLIF(TRIM(v_order.raw_shopify_data->'wms_forced_tracking'->>'tracking_number'), '');
    IF v_forced_track IS NOT NULL
       AND UPPER(v_forced_track) <> UPPER(COALESCE(v_eff_tracking, ''))
       AND UPPER(v_forced_track) <> UPPER(COALESCE(NEW.source_id, '')) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- BLINDAJE ANTI-PING-PONG: evitar que una etiqueta duplicada sin movimiento (o de menor progresión)
  -- degrade transport_status_normalized o contamine tracking_history de un pedido ya en tránsito/incidencia.
  v_incoming_rank := public.shipment_status_priority(NEW.source_table, v_clean_status, v_norm, NEW.raw_data);
  v_order_rank := GREATEST(
    CASE UPPER(TRIM(COALESCE(v_order.transport_status_normalized, '')))
      WHEN 'ENTREGADO'   THEN 500
      WHEN 'EN TRÁNSITO' THEN 400
      WHEN 'DEVOLUCIÓN'  THEN 300
      WHEN 'ALERTA'      THEN 300
      ELSE 100
    END,
    CASE WHEN COALESCE(v_order.estado_wms, '') = 'Despachado' THEN 400 ELSE 0 END
  );

  v_is_different_tracking := (
    NULLIF(TRIM(COALESCE(v_order.tracking_number, '')), '') IS NOT NULL
    AND v_eff_tracking IS NOT NULL
    AND UPPER(TRIM(v_order.tracking_number)) <> UPPER(TRIM(v_eff_tracking))
    AND UPPER(TRIM(v_order.tracking_number)) <> UPPER(TRIM(COALESCE(NEW.source_id, '')))
  );

  IF (v_norm = 'SIN MOVIMIENTO' AND v_order_rank >= 300)
     OR (v_is_different_tracking AND v_incoming_rank < v_order_rank) THEN
    RETURN NEW;
  END IF;

  v_new_hist := public.append_order_tracking_checkpoint(
    v_order.tracking_history,
    v_clean_status,
    v_norm,
    NEW.source_table,
    COALESCE(NEW.updated_at, NOW())
  );

  -- Evaluar reglas del Centro de Automatizaciones
  IF v_norm = 'ENTREGADO' THEN
    IF UPPER(TRIM(COALESCE(v_order.categoria_entrega, ''))) IN ('LOGÍSTICA INVERSA', 'LOGISTICA INVERSA') THEN
      IF public.is_automation_rule_enabled('auto-reverse-logistics-to-entregado') THEN
        v_target_wms := 'Entregado';
        v_target_status := 'entregado';
        v_rule_id := 'auto-reverse-logistics-to-entregado';
      END IF;
    ELSIF public.is_automation_rule_enabled('auto-dispatch-delivered-to-entregado') THEN
      v_target_wms := 'Entregado';
      v_target_status := 'entregado';
      v_rule_id := 'auto-dispatch-delivered-to-entregado';
    END IF;

  ELSIF v_norm = 'EN TRÁNSITO'
        AND UPPER(TRIM(COALESCE(v_order.categoria_entrega, ''))) <> 'RETIRO'
        AND COALESCE(v_order.estado_wms, 'En procesamiento') IN ('En procesamiento', 'En preparación', 'Pickeado') THEN
    IF public.is_automation_rule_enabled('auto-transport-in-transit-to-despachado') THEN
      v_target_wms := 'Despachado';
      v_target_status := 'despachado';
      v_rule_id := 'auto-transport-in-transit-to-despachado';
    END IF;

  ELSIF v_norm IN ('ALERTA', 'DEVOLUCIÓN')
        AND COALESCE(v_order.estado_wms, 'En procesamiento') <> 'Incidencia' THEN
    v_target_wms := 'Incidencia';
    v_target_status := 'incidencia';
  END IF;

  IF v_target_wms IS NOT NULL AND v_order.estado_wms IS DISTINCT FROM v_target_wms THEN
    IF v_target_wms IN ('Despachado', 'Entregado')
       AND COALESCE(v_order.estado_wms, 'En procesamiento') IN ('En procesamiento', 'En preparación')
       AND v_order.picker_operator IS NULL THEN
      SELECT id INTO v_admin_id FROM public.profiles WHERE role = 'admin' LIMIT 1;
      v_inc_title := 'Alerta Picking: Tránsito/Entrega sin cierre Picker - Pedido ' || COALESCE(v_order.external_order_number, v_order.id::text);
      IF v_admin_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.incidencias WHERE title = v_inc_title AND status = 'pendiente'
      ) THEN
        INSERT INTO public.incidencias (
          user_id, comercio, title, description, solution, type, severity, status
        ) VALUES (
          v_admin_id,
          'ADMIN_ONLY',
          v_inc_title,
          'El pedido ' || COALESCE(v_order.external_order_number, v_order.id::text) || ' (' || COALESCE(v_order.comercio, '-') || ') pasó automáticamente de "' || COALESCE(v_order.estado_wms, 'En procesamiento') || '" a "' || v_target_wms || '" porque el courier (' || COALESCE(NEW.courier, NEW.source_table) || ') reportó "' || v_clean_status || '", sin registro previo de cierre en App Picker.',
          'Verificar en historial de Picker y confirmar limpieza de orden activa.',
          'pedido',
          'medio',
          'pendiente'
        );
      END IF;
    END IF;

    PERFORM set_config('app.physical_carrier_transition', 'true', true);

    UPDATE public.orders
    SET
      estado_wms = v_target_wms,
      status = v_target_status,
      transport_status_normalized = v_norm,
      tracking_history = v_new_hist,
      woodelivery_status = CASE WHEN NEW.source_table = 'woodelivery_envios' THEN v_clean_status ELSE woodelivery_status END,
      raw_woodelivery_data = CASE WHEN NEW.source_table = 'woodelivery_envios' THEN NEW.raw_data ELSE raw_woodelivery_data END,
      tracking_url = CASE WHEN v_wd_url IS NOT NULL THEN v_wd_url ELSE tracking_url END,
      dispatched_at = CASE WHEN v_target_wms IN ('Despachado', 'Entregado') THEN COALESCE(dispatched_at, NEW.updated_at, NOW()) ELSE dispatched_at END,
      delivered_at = CASE WHEN v_target_wms = 'Entregado' THEN COALESCE(delivered_at, NEW.updated_at, NOW()) ELSE delivered_at END,
      closed_at = CASE WHEN v_target_wms = 'Entregado' THEN NOW() ELSE closed_at END,
      closed_by_automation = COALESCE(v_rule_id, closed_by_automation)
    WHERE id = v_order.id;

    IF v_rule_id IS NOT NULL THEN
      PERFORM public.log_automation_execution(
        v_rule_id,
        v_order.id,
        v_order.external_order_number,
        v_order.comercio,
        COALESCE(v_order.estado_wms, 'En procesamiento'),
        v_target_wms,
        NEW.source_table || ':' || COALESCE(NEW.courier, ''),
        'Estado courier: "' || v_clean_status || '" (' || v_norm || ') · Guía: ' || COALESCE(v_eff_tracking, 'S/N'),
        FALSE
      );
    END IF;

    INSERT INTO public.order_audit_logs (order_id, user_id, user_email, action, details)
    VALUES (
      v_order.id,
      NULL,
      'Centro de Automatizaciones WMS',
      'Cambio Automático por Estado de Transporte',
      jsonb_build_object(
        'rule_id', v_rule_id,
        'previous_wms_status', v_order.estado_wms,
        'new_wms_status', v_target_wms,
        'transport_status', v_clean_status,
        'normalized_status', v_norm,
        'courier', NEW.courier,
        'tracking', v_eff_tracking,
        'shipment_id', NEW.id,
        'changes', jsonb_build_array(
          'Estado WMS actualizado de "' || COALESCE(v_order.estado_wms, 'En procesamiento') || '" a "' || v_target_wms || '" por transporte (' || v_clean_status || ')'
        )
      )
    );
  ELSE
    IF (v_order.transport_status_normalized IS DISTINCT FROM v_norm)
       OR (v_order.tracking_history IS DISTINCT FROM v_new_hist)
       OR (NEW.source_table = 'woodelivery_envios' AND (
            COALESCE(v_order.woodelivery_status, '') IS DISTINCT FROM COALESCE(v_clean_status, '')
            OR (v_wd_url IS NOT NULL AND COALESCE(v_order.tracking_url, '') IS DISTINCT FROM v_wd_url)
          )) THEN
      UPDATE public.orders
      SET transport_status_normalized = v_norm,
          tracking_history = v_new_hist,
          woodelivery_status = CASE WHEN NEW.source_table = 'woodelivery_envios' THEN v_clean_status ELSE woodelivery_status END,
          raw_woodelivery_data = CASE WHEN NEW.source_table = 'woodelivery_envios' THEN NEW.raw_data ELSE raw_woodelivery_data END,
          tracking_url = CASE WHEN v_wd_url IS NOT NULL THEN v_wd_url ELSE tracking_url END
      WHERE id = v_order.id
        AND estado_wms <> 'Entregado';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;


-- =========================================================================================
-- 4. EVITAR CASCADAS NO-OP EN ENVIAME (updated_at round-robin) Y ENVIOS_UNIFICADOS
-- =========================================================================================

-- 4.1 sync_enviame_to_unified(): guard no-op en UPDATE + WHERE IS DISTINCT FROM en upsert
CREATE OR REPLACE FUNCTION public.sync_enviame_to_unified()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_global_status TEXT;
  v_id TEXT := 'enviame_shipments:' || NEW.id;

  v_enviame_id TEXT;
  v_comercio_name TEXT;
  v_sigla TEXT;
  v_clean_order_id TEXT;

  v_order_uuid UUID;
  v_pedido_ref TEXT;
  v_empresa_resuelta TEXT;
  v_clean_tracking TEXT;
  v_clean_tracking_url TEXT;
  v_courier_upper TEXT := UPPER(TRIM(COALESCE(NEW.courier, '')));
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.order_id IS NOT DISTINCT FROM NEW.order_id
     AND OLD.tracking_number IS NOT DISTINCT FROM NEW.tracking_number
     AND OLD.tracking_url IS NOT DISTINCT FROM NEW.tracking_url
     AND OLD.label_url IS NOT DISTINCT FROM NEW.label_url
     AND OLD.courier IS NOT DISTINCT FROM NEW.courier
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.raw_payload IS NOT DISTINCT FROM NEW.raw_payload
     AND OLD.seller_name IS NOT DISTINCT FROM NEW.seller_name
     AND OLD.service_type IS NOT DISTINCT FROM NEW.service_type
     AND OLD.recipient_name IS NOT DISTINCT FROM NEW.recipient_name
     AND OLD.recipient_phone IS NOT DISTINCT FROM NEW.recipient_phone
     AND OLD.recipient_email IS NOT DISTINCT FROM NEW.recipient_email
     AND OLD.recipient_address IS NOT DISTINCT FROM NEW.recipient_address
     AND OLD.address_complement IS NOT DISTINCT FROM NEW.address_complement
     AND OLD.commune IS NOT DISTINCT FROM NEW.commune
     AND OLD.enviame_created_at IS NOT DISTINCT FROM NEW.enviame_created_at
     AND OLD.enviame_updated_at IS NOT DISTINCT FROM NEW.enviame_updated_at THEN
    RETURN NEW;
  END IF;

  v_global_status := public.get_global_status('enviame_shipments', NEW.status);

  v_clean_tracking := NULLIF(TRIM(NEW.tracking_number), '');
  IF v_clean_tracking IS NOT NULL AND UPPER(v_clean_tracking) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-', 'SIN INFORMACION', 'SIN INFORMACIÓN') THEN
    v_clean_tracking := NULL;
  END IF;

  v_clean_tracking_url := public.normalize_chilexpress_tracking_url(NEW.tracking_url, v_clean_tracking);
  IF v_clean_tracking IS NULL OR v_clean_tracking_url IS NULL
     OR v_clean_tracking_url !~* '^https?://'
     OR v_clean_tracking_url ~* '(no\s*informado|no%20informado)' THEN
    v_clean_tracking_url := NULL;
  END IF;

  IF v_clean_tracking IS NOT NULL AND v_clean_tracking_url IS NULL THEN
    IF v_courier_upper LIKE '%STARKEN%' THEN
      v_clean_tracking_url := 'https://www.starken.cl/seguimiento?codigo=' || v_clean_tracking;
    ELSIF v_courier_upper LIKE '%BLUE%' OR v_courier_upper = 'BX' THEN
      v_clean_tracking_url := 'https://tracking-unificado.blue.cl/?n_seguimiento=' || v_clean_tracking;
    ELSIF v_courier_upper LIKE '%CHILEXPRESS%' OR v_courier_upper = 'CXP' THEN
      v_clean_tracking_url := 'https://centrodeayuda.chilexpress.cl/pre-seguimiento/' || v_clean_tracking;
    END IF;
  END IF;

  IF NEW.raw_payload IS NOT NULL THEN
    IF NEW.raw_payload->'company'->>'id' IS NOT NULL THEN
      v_enviame_id := NEW.raw_payload->'company'->>'id';
    ELSIF NEW.raw_payload->>'seller_id' IS NOT NULL THEN
      v_enviame_id := NEW.raw_payload->>'seller_id';
    END IF;
  END IF;

  IF v_enviame_id IS NULL AND NEW.seller_name IS NOT NULL THEN
    IF NEW.seller_name ~* '^ID\s*:?\s*[0-9]+$' THEN
      v_enviame_id := trim(regexp_replace(NEW.seller_name, '^ID\s*:?\s*', '', 'i'));
    END IF;
  END IF;

  IF v_enviame_id IS NOT NULL THEN
    SELECT comercio INTO v_comercio_name
    FROM public.comercios_adicional_config
    WHERE v_enviame_id = ANY(string_to_array(regexp_replace(enviame_id, '\s+', '', 'g'), ','))
    LIMIT 1;
  END IF;

  IF v_comercio_name IS NULL AND NEW.seller_name IS NOT NULL THEN
    SELECT comercio INTO v_comercio_name
    FROM public.comercios_adicional_config
    WHERE LOWER(trim(comercio)) = LOWER(trim(NEW.seller_name))
    LIMIT 1;
  END IF;

  IF v_comercio_name IS NOT NULL THEN
    SELECT sigla INTO v_sigla
    FROM public.v_comercios_config
    WHERE LOWER(trim(nombre)) = LOWER(trim(v_comercio_name))
    LIMIT 1;
  END IF;

  IF v_comercio_name IS NULL AND NEW.order_id IS NOT NULL THEN
    DECLARE
      v_ref_clean TEXT := UPPER(regexp_replace(trim(NEW.order_id), '^[^A-Z0-9]+', '', 'i'));
    BEGIN
      IF length(v_ref_clean) >= 3 THEN
        SELECT nombre, sigla INTO v_comercio_name, v_sigla
        FROM public.v_comercios_config
        WHERE UPPER(sigla) = substring(v_ref_clean from 1 for 3)
        LIMIT 1;
      END IF;
    END;
  END IF;

  IF NEW.order_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id, external_order_number INTO v_order_uuid, v_pedido_ref FROM public.orders WHERE id = NEW.order_id::uuid;
  END IF;

  IF v_order_uuid IS NULL THEN
    v_clean_order_id := public.clean_ref(NEW.order_id, v_sigla);

    IF v_comercio_name IS NOT NULL AND v_clean_order_id IS NOT NULL THEN
      SELECT o.id, o.external_order_number INTO v_order_uuid, v_pedido_ref
      FROM public.orders o
      LEFT JOIN public.profiles p ON p.id = o.merchant_id
      WHERE (LOWER(trim(o.comercio)) = LOWER(trim(v_comercio_name))
         OR LOWER(trim(v_comercio_name)) = ANY(string_to_array(regexp_replace(LOWER(p.comercio), '\s*,\s*', ',', 'g'), ',')))
        AND o.external_order_number = NEW.order_id
      LIMIT 1;

      IF v_order_uuid IS NULL THEN
        SELECT o.id, o.external_order_number INTO v_order_uuid, v_pedido_ref
        FROM public.orders o
        LEFT JOIN public.profiles p ON p.id = o.merchant_id
        WHERE (LOWER(trim(o.comercio)) = LOWER(trim(v_comercio_name))
           OR LOWER(trim(v_comercio_name)) = ANY(string_to_array(regexp_replace(LOWER(p.comercio), '\s*,\s*', ',', 'g'), ',')))
          AND o.external_order_number LIKE '%' || v_clean_order_id
          AND public.clean_ref(o.external_order_number, v_sigla) = v_clean_order_id
        LIMIT 1;
      END IF;
    END IF;

    IF v_order_uuid IS NULL THEN
      SELECT id, external_order_number INTO v_order_uuid, v_pedido_ref FROM public.orders WHERE external_order_number = NEW.order_id LIMIT 1;
    END IF;
  END IF;

  IF v_pedido_ref IS NULL THEN
    v_pedido_ref := NEW.order_id;
  END IF;

  v_empresa_resuelta := public.get_resolved_empresa(v_pedido_ref, NEW.seller_name);

  INSERT INTO public.envios_unificados (
    id, source_table, source_id, empresa_comercio_proveedor, tracking, tracking_url, courier, status, global_status, created_at, updated_at, servicio_tipo_envio, nombre_destinatario, telefono_destino, email_cliente_destino, direccion_destino, complemento_destino, comuna_destino, pedido_referencia, raw_data
  ) VALUES (
    v_id,
    'enviame_shipments',
    NEW.id,
    v_empresa_resuelta,
    COALESCE(v_clean_tracking, 'No informado'),
    v_clean_tracking_url,
    NEW.courier,
    NEW.status,
    v_global_status,
    COALESCE(NEW.enviame_created_at, NEW.created_at),
    COALESCE(NEW.updated_at, NEW.enviame_updated_at, NOW()),
    NEW.service_type,
    NEW.recipient_name,
    NEW.recipient_phone,
    NEW.recipient_email,
    NEW.recipient_address,
    NEW.address_complement,
    NEW.commune,
    v_pedido_ref,
    NEW.raw_payload
  )
  ON CONFLICT (id) DO UPDATE SET
    empresa_comercio_proveedor = EXCLUDED.empresa_comercio_proveedor,
    tracking = EXCLUDED.tracking,
    tracking_url = EXCLUDED.tracking_url,
    courier = EXCLUDED.courier,
    status = EXCLUDED.status,
    global_status = EXCLUDED.global_status,
    created_at = EXCLUDED.created_at,
    updated_at = EXCLUDED.updated_at,
    servicio_tipo_envio = EXCLUDED.servicio_tipo_envio,
    nombre_destinatario = EXCLUDED.nombre_destinatario,
    telefono_destino = EXCLUDED.telefono_destino,
    email_cliente_destino = EXCLUDED.email_cliente_destino,
    direccion_destino = EXCLUDED.direccion_destino,
    complemento_destino = EXCLUDED.complemento_destino,
    comuna_destino = EXCLUDED.comuna_destino,
    pedido_referencia = EXCLUDED.pedido_referencia,
    raw_data = EXCLUDED.raw_data
  WHERE
    envios_unificados.empresa_comercio_proveedor IS DISTINCT FROM EXCLUDED.empresa_comercio_proveedor
    OR envios_unificados.tracking IS DISTINCT FROM EXCLUDED.tracking
    OR envios_unificados.tracking_url IS DISTINCT FROM EXCLUDED.tracking_url
    OR envios_unificados.courier IS DISTINCT FROM EXCLUDED.courier
    OR envios_unificados.status IS DISTINCT FROM EXCLUDED.status
    OR envios_unificados.global_status IS DISTINCT FROM EXCLUDED.global_status
    OR envios_unificados.servicio_tipo_envio IS DISTINCT FROM EXCLUDED.servicio_tipo_envio
    OR envios_unificados.nombre_destinatario IS DISTINCT FROM EXCLUDED.nombre_destinatario
    OR envios_unificados.telefono_destino IS DISTINCT FROM EXCLUDED.telefono_destino
    OR envios_unificados.email_cliente_destino IS DISTINCT FROM EXCLUDED.email_cliente_destino
    OR envios_unificados.direccion_destino IS DISTINCT FROM EXCLUDED.direccion_destino
    OR envios_unificados.complemento_destino IS DISTINCT FROM EXCLUDED.complemento_destino
    OR envios_unificados.comuna_destino IS DISTINCT FROM EXCLUDED.comuna_destino
    OR envios_unificados.pedido_referencia IS DISTINCT FROM EXCLUDED.pedido_referencia
    OR envios_unificados.raw_data IS DISTINCT FROM EXCLUDED.raw_data;

  RETURN NEW;
END;
$function$;

-- 4.2 sync_enviame_shipment_to_orders_func(): guard no-op cuando no cambiaron columnas relevantes
CREATE OR REPLACE FUNCTION public.sync_enviame_shipment_to_orders_func()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_enviame_id TEXT;
  v_comercio_name TEXT;
  v_sigla TEXT;
  v_clean_ref TEXT;

  v_order_uuid UUID;
  v_current_wms_status TEXT;
  v_current_cat TEXT;
  v_current_tracking TEXT;
  v_current_url TEXT;
  v_current_label_url TEXT;
  v_current_courier TEXT;
  v_current_operador TEXT;
  v_current_raw_shopify JSONB;
  v_current_delivery_id TEXT;
  v_current_enviame_status TEXT;
  v_current_transport_norm TEXT;

  v_forced_active BOOLEAN := FALSE;
  v_forced_track TEXT;
  v_has_diff_forced BOOLEAN := FALSE;

  v_target_operador TEXT;
  v_courier_upper TEXT;
  v_clean_tracking TEXT;
  v_clean_tracking_url TEXT;
  v_clean_label_url TEXT;

  v_incoming_rank INTEGER := 100;
  v_current_rank INTEGER := 0;
  v_is_same_delivery BOOLEAN := FALSE;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.order_id IS NOT DISTINCT FROM NEW.order_id
     AND OLD.tracking_number IS NOT DISTINCT FROM NEW.tracking_number
     AND OLD.tracking_url IS NOT DISTINCT FROM NEW.tracking_url
     AND OLD.label_url IS NOT DISTINCT FROM NEW.label_url
     AND OLD.courier IS NOT DISTINCT FROM NEW.courier
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.raw_payload IS NOT DISTINCT FROM NEW.raw_payload
     AND OLD.seller_name IS NOT DISTINCT FROM NEW.seller_name THEN
    RETURN NEW;
  END IF;

  IF NEW.order_id IS NULL AND NEW.id IS NULL THEN
    RETURN NEW;
  END IF;

  v_courier_upper := UPPER(TRIM(COALESCE(NEW.courier, '')));
  IF v_courier_upper LIKE '%RECIBELO%' OR v_courier_upper LIKE '%RECÍBELO%'
     OR v_courier_upper LIKE '%WELIVERY%' OR v_courier_upper LIKE '%WOODELIVERY%'
     OR v_courier_upper LIKE '%WODELY%' THEN
    RETURN NEW;
  END IF;

  v_clean_tracking := NULLIF(TRIM(NEW.tracking_number), '');
  IF v_clean_tracking IS NOT NULL THEN
    IF UPPER(v_clean_tracking) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-', 'SIN INFORMACION', 'SIN INFORMACIÓN')
       OR v_clean_tracking ~ '^46[0-9]{6,}$' THEN
      v_clean_tracking := NULL;
    END IF;
  END IF;

  v_clean_label_url := NULLIF(TRIM(NEW.label_url), '');
  IF v_clean_label_url IS NOT NULL AND v_clean_label_url !~* '^https?://' THEN
    v_clean_label_url := NULL;
  END IF;

  v_clean_tracking_url := public.normalize_chilexpress_tracking_url(NEW.tracking_url, v_clean_tracking);
  IF v_clean_tracking_url IS NOT NULL THEN
    IF v_clean_tracking_url !~* '^https?://' OR v_clean_tracking_url ~* '(no\s*informado|no%20informado)' THEN
      v_clean_tracking_url := NULL;
    END IF;
  END IF;
  IF v_clean_tracking IS NULL THEN
    v_clean_tracking_url := NULL;
  ELSIF v_clean_tracking_url IS NULL THEN
    IF v_courier_upper LIKE '%STARKEN%' THEN
      v_clean_tracking_url := 'https://www.starken.cl/seguimiento?codigo=' || v_clean_tracking;
    ELSIF v_courier_upper LIKE '%BLUE%' OR v_courier_upper = 'BX' THEN
      v_clean_tracking_url := 'https://tracking-unificado.blue.cl/?n_seguimiento=' || v_clean_tracking;
    ELSIF v_courier_upper LIKE '%CHILEXPRESS%' OR v_courier_upper = 'CXP' THEN
      v_clean_tracking_url := 'https://centrodeayuda.chilexpress.cl/pre-seguimiento/' || v_clean_tracking;
    END IF;
  END IF;

  IF NEW.raw_payload IS NOT NULL THEN
    IF NEW.raw_payload->'company'->>'id' IS NOT NULL THEN
      v_enviame_id := TRIM(NEW.raw_payload->'company'->>'id');
    ELSIF NEW.raw_payload->>'seller_id' IS NOT NULL THEN
      v_enviame_id := TRIM(NEW.raw_payload->>'seller_id');
    ELSIF NEW.raw_payload->'links' IS NOT NULL THEN
      SELECT substring((elem->>'href') from '/companies/([0-9]+)/') INTO v_enviame_id
      FROM jsonb_array_elements(NEW.raw_payload->'links') AS elem
      WHERE elem->>'href' ~ '/companies/[0-9]+/'
      LIMIT 1;
    END IF;
  END IF;

  IF v_enviame_id IS NULL AND NEW.seller_name IS NOT NULL THEN
    IF NEW.seller_name ~* '^ID\s*:?\s*[0-9]+$' THEN
      v_enviame_id := trim(regexp_replace(NEW.seller_name, '^ID\s*:?\s*', '', 'i'));
    END IF;
  END IF;

  IF v_enviame_id IS NOT NULL THEN
    SELECT comercio INTO v_comercio_name
    FROM public.comercios_adicional_config
    WHERE v_enviame_id = ANY(string_to_array(regexp_replace(enviame_id, '\s+', '', 'g'), ','))
    LIMIT 1;
  END IF;

  IF v_comercio_name IS NULL THEN
    DECLARE
      v_candidate_seller TEXT := NULL;
    BEGIN
      IF NEW.raw_payload IS NOT NULL AND NEW.raw_payload->'company'->>'name' IS NOT NULL THEN
        v_candidate_seller := TRIM(NEW.raw_payload->'company'->>'name');
      ELSIF NEW.seller_name IS NOT NULL AND NOT (NEW.seller_name ~* '^ID\s*:?\s*[0-9]+$') THEN
        v_candidate_seller := TRIM(NEW.seller_name);
      END IF;

      IF v_candidate_seller IS NOT NULL THEN
        SELECT comercio INTO v_comercio_name
        FROM public.comercios_adicional_config
        WHERE LOWER(trim(comercio)) = LOWER(v_candidate_seller)
           OR LOWER(v_candidate_seller) LIKE ('%' || LOWER(trim(comercio)) || '%')
        LIMIT 1;
      END IF;
    END;
  END IF;

  IF v_comercio_name IS NOT NULL THEN
    SELECT sigla INTO v_sigla
    FROM public.v_comercios_config
    WHERE LOWER(trim(nombre)) = LOWER(trim(v_comercio_name))
    LIMIT 1;
  END IF;

  IF v_comercio_name IS NULL AND NEW.order_id IS NOT NULL THEN
    DECLARE
      v_prefix TEXT := UPPER(substring(regexp_replace(trim(NEW.order_id), '^[^A-Za-z0-9]+', '', 'i') from 1 for 3));
    BEGIN
      IF length(v_prefix) = 3 THEN
        SELECT nombre, sigla INTO v_comercio_name, v_sigla
        FROM public.v_comercios_config
        WHERE UPPER(sigla) = v_prefix
        LIMIT 1;
      END IF;
    END;
  END IF;

  IF NEW.order_id IS NOT NULL AND NEW.order_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id, estado_wms, categoria_entrega, tracking_number, tracking_url, label_url, courier, operador, raw_shopify_data, enviame_delivery_id, enviame_status, transport_status_normalized
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_tracking, v_current_url, v_current_label_url, v_current_courier, v_current_operador, v_current_raw_shopify, v_current_delivery_id, v_current_enviame_status, v_current_transport_norm
    FROM public.orders
    WHERE id = NEW.order_id::uuid
    LIMIT 1;
  END IF;

  IF v_order_uuid IS NULL AND v_comercio_name IS NOT NULL AND NEW.order_id IS NOT NULL THEN
    v_clean_ref := regexp_replace(TRIM(NEW.order_id), '^#+', '');
    IF v_sigla IS NOT NULL THEN
      v_clean_ref := regexp_replace(v_clean_ref, '^' || v_sigla || '[#\-_]?', '', 'i');
    END IF;
    v_clean_ref := regexp_replace(v_clean_ref, '^[A-Za-z]{2,5}', '');

    SELECT o.id, o.estado_wms, o.categoria_entrega, o.tracking_number, o.tracking_url, o.label_url, o.courier, o.operador, o.raw_shopify_data, o.enviame_delivery_id, o.enviame_status, o.transport_status_normalized
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_tracking, v_current_url, v_current_label_url, v_current_courier, v_current_operador, v_current_raw_shopify, v_current_delivery_id, v_current_enviame_status, v_current_transport_norm
    FROM public.orders o
    LEFT JOIN public.profiles p ON p.id = o.merchant_id
    WHERE (
          LOWER(trim(o.comercio)) = LOWER(trim(v_comercio_name))
       OR LOWER(trim(v_comercio_name)) = ANY(string_to_array(regexp_replace(LOWER(p.comercio), '\s*,\s*', ',', 'g'), ','))
    )
    AND (
          o.external_order_number = NEW.order_id
       OR o.external_order_number = v_clean_ref
       OR o.external_order_number = ('#' || v_clean_ref)
       OR (v_sigla IS NOT NULL AND o.external_order_number = (v_sigla || '#' || v_clean_ref))
       OR (v_sigla IS NOT NULL AND o.external_order_number = (v_sigla || v_clean_ref))
    )
    AND COALESCE(o.external_platform, '') NOT IN ('MercadoLibre', 'Falabella', 'Paris', 'Ripley', 'Walmart')
    ORDER BY o.created_at DESC
    LIMIT 1;
  END IF;

  IF v_order_uuid IS NULL AND v_comercio_name IS NOT NULL AND NEW.id IS NOT NULL THEN
    SELECT o.id, o.estado_wms, o.categoria_entrega, o.tracking_number, o.tracking_url, o.label_url, o.courier, o.operador, o.raw_shopify_data, o.enviame_delivery_id, o.enviame_status, o.transport_status_normalized
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_tracking, v_current_url, v_current_label_url, v_current_courier, v_current_operador, v_current_raw_shopify, v_current_delivery_id, v_current_enviame_status, v_current_transport_norm
    FROM public.orders o
    LEFT JOIN public.profiles p ON p.id = o.merchant_id
    WHERE (
          LOWER(trim(o.comercio)) = LOWER(trim(v_comercio_name))
       OR LOWER(trim(v_comercio_name)) = ANY(string_to_array(regexp_replace(LOWER(p.comercio), '\s*,\s*', ',', 'g'), ','))
    )
    AND o.enviame_delivery_id = NEW.id
    LIMIT 1;
  END IF;

  IF v_order_uuid IS NULL
     OR COALESCE(v_current_wms_status, '') IN ('Entregado', 'Listo para retiro')
     OR UPPER(TRIM(COALESCE(v_current_cat, ''))) = 'RETIRO' THEN
    RETURN NEW;
  END IF;

  v_incoming_rank := public.shipment_status_priority('enviame_shipments', NEW.status, NULL, NEW.raw_payload);
  v_current_rank := GREATEST(
    CASE
      WHEN NULLIF(TRIM(COALESCE(v_current_enviame_status, '')), '') IS NOT NULL
      THEN public.shipment_status_priority('enviame_shipments', v_current_enviame_status, NULL, NULL)
      ELSE 0
    END,
    CASE UPPER(TRIM(COALESCE(v_current_transport_norm, '')))
      WHEN 'ENTREGADO'   THEN 500
      WHEN 'EN TRÁNSITO' THEN 400
      WHEN 'DEVOLUCIÓN'  THEN 300
      WHEN 'ALERTA'      THEN 300
      ELSE 0
    END,
    CASE WHEN COALESCE(v_current_wms_status, '') = 'Despachado' THEN 400 ELSE 0 END
  );

  v_is_same_delivery := (
    (v_current_delivery_id IS NOT NULL AND NEW.id IS NOT NULL AND TRIM(v_current_delivery_id) = TRIM(NEW.id))
    OR (v_current_tracking IS NOT NULL AND v_clean_tracking IS NOT NULL AND UPPER(TRIM(v_current_tracking)) = UPPER(TRIM(v_clean_tracking)))
  );

  IF NOT v_is_same_delivery
     AND v_current_rank >= 300
     AND v_incoming_rank < v_current_rank THEN
    RETURN NEW;
  END IF;

  IF NOT v_is_same_delivery
     AND v_clean_tracking IS NULL
     AND NULLIF(TRIM(COALESCE(v_current_tracking, '')), '') IS NOT NULL
     AND UPPER(TRIM(v_current_tracking)) NOT IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-')
     AND v_incoming_rank <= GREATEST(v_current_rank, 200) THEN
    RETURN NEW;
  END IF;

  v_forced_active := COALESCE((v_current_raw_shopify->'wms_forced_tracking'->>'active')::boolean, FALSE);
  v_forced_track := NULLIF(TRIM(v_current_raw_shopify->'wms_forced_tracking'->>'tracking_number'), '');
  IF v_forced_active AND v_forced_track IS NOT NULL THEN
    IF v_clean_tracking IS NULL OR UPPER(v_forced_track) <> UPPER(v_clean_tracking) THEN
      v_has_diff_forced := TRUE;
    END IF;
  END IF;

  IF v_courier_upper LIKE '%STARKEN%' THEN
    v_target_operador := 'STARKEN';
  ELSIF v_courier_upper LIKE '%BLUE%' THEN
    v_target_operador := 'BLUEXPRESS';
  ELSIF v_courier_upper LIKE '%CHILEXPRESS%' THEN
    v_target_operador := 'CHILEXPRESS';
  ELSIF v_courier_upper LIKE '%ALPHA%' OR v_courier_upper LIKE '%LIGHTDATA%' THEN
    v_target_operador := 'ALPHA';
  ELSIF v_courier_upper LIKE '%FALABELLA%' THEN
    v_target_operador := 'FALABELLA';
  ELSIF v_courier_upper LIKE '%MERCADO%' THEN
    v_target_operador := 'MERCADOLIBRE';
  ELSIF v_courier_upper LIKE '%PARIS%' THEN
    v_target_operador := 'PARIS';
  ELSIF v_courier_upper LIKE '%RIPLEY%' THEN
    v_target_operador := 'RIPLEY';
  ELSIF v_courier_upper LIKE '%WALMART%' THEN
    v_target_operador := 'WALMART';
  ELSIF v_courier_upper <> '' THEN
    v_target_operador := v_courier_upper;
  ELSE
    v_target_operador := 'STOCKA';
  END IF;

  IF v_has_diff_forced THEN
    UPDATE public.orders
    SET
      label_url = CASE
        WHEN v_clean_label_url IS NOT NULL THEN v_clean_label_url
        WHEN v_current_label_url IS NOT NULL AND TRIM(v_current_label_url) !~* '^https?://' THEN NULL
        ELSE label_url
      END,
      enviame_delivery_id = CASE WHEN v_incoming_rank >= v_current_rank THEN COALESCE(NEW.id, enviame_delivery_id) ELSE enviame_delivery_id END,
      enviame_status = CASE WHEN v_incoming_rank >= v_current_rank THEN COALESCE(NEW.status, enviame_status) ELSE enviame_status END
    WHERE id = v_order_uuid
      AND estado_wms NOT IN ('Entregado', 'Listo para retiro');
  ELSE
    UPDATE public.orders
    SET
      tracking_number = COALESCE(
        v_clean_tracking,
        CASE
          WHEN UPPER(TRIM(COALESCE(v_current_tracking, ''))) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-', 'SIN INFORMACION', 'SIN INFORMACIÓN') THEN NULL
          ELSE tracking_number
        END
      ),
      tracking_url = CASE
        WHEN v_clean_tracking IS NOT NULL AND TRIM(COALESCE(v_current_tracking, '')) = TRIM(v_clean_tracking)
             AND v_current_url IS NOT NULL AND TRIM(v_current_url) ~* '^https?://'
             AND v_current_url !~* '(no\s*informado|no%20informado)'
             AND v_current_url !~* '(chilexpress\.cl/(seguimiento-envio|tracking-resultado|orden-transporte)|^https?://(www\.)?chilexpress\.cl/?$)'
        THEN v_current_url
        WHEN v_clean_tracking_url IS NOT NULL THEN v_clean_tracking_url
        WHEN v_current_url IS NOT NULL AND v_current_url ~* '(no\s*informado|no%20informado)' THEN NULL
        ELSE public.normalize_chilexpress_tracking_url(tracking_url, COALESCE(v_clean_tracking, tracking_number))
      END,
      label_url = CASE
        WHEN v_clean_label_url IS NOT NULL THEN v_clean_label_url
        WHEN v_current_label_url IS NOT NULL AND TRIM(v_current_label_url) !~* '^https?://' THEN NULL
        ELSE label_url
      END,
      courier = COALESCE(NULLIF(TRIM(NEW.courier), ''), courier),
      operador = COALESCE(v_target_operador, operador),
      enviame_delivery_id = COALESCE(NEW.id, enviame_delivery_id),
      enviame_status = COALESCE(NEW.status, enviame_status)
    WHERE id = v_order_uuid
      AND estado_wms NOT IN ('Entregado', 'Listo para retiro');
  END IF;

  RETURN NEW;
END;
$function$;

-- 4.3 Restringir triggers de public.enviame_shipments a columnas de negocio (excluir updated_at)
DROP TRIGGER IF EXISTS trg_sync_enviame ON public.enviame_shipments;
CREATE TRIGGER trg_sync_enviame
  AFTER INSERT OR UPDATE OF
    order_id, tracking_number, tracking_url, label_url, courier, status,
    raw_payload, seller_name, service_type, recipient_name, recipient_phone,
    recipient_email, recipient_address, address_complement, commune,
    enviame_created_at, enviame_updated_at
  ON public.enviame_shipments
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_enviame_to_unified();

DROP TRIGGER IF EXISTS trg_sync_enviame_shipment_to_orders ON public.enviame_shipments;
CREATE TRIGGER trg_sync_enviame_shipment_to_orders
  AFTER INSERT OR UPDATE OF
    order_id, tracking_number, tracking_url, label_url, courier, status,
    raw_payload, seller_name
  ON public.enviame_shipments
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_enviame_shipment_to_orders_func();


-- =========================================================================================
-- 5. OPTIMIZAR sync_woodelivery_to_unified(), check_multiple_shipments_movement_func()
--    Y trg_refresh_envios_unificados_vigencia_func() CON GUARDS NO-OP
-- =========================================================================================

-- 5.1 sync_woodelivery_to_unified(): guard no-op + WHERE IS DISTINCT FROM en upsert
CREATE OR REPLACE FUNCTION public.sync_woodelivery_to_unified()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id TEXT := 'woodelivery_envios:' || NEW.external_key;
  v_global_status TEXT;
  v_ref TEXT := NULL;
  v_comercio TEXT := NULL;
  v_status_text TEXT;
  v_enriched_raw JSONB;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.source_kind IS NOT DISTINCT FROM NEW.source_kind
     AND OLD.task_id IS NOT DISTINCT FROM NEW.task_id
     AND OLD.task_guid IS NOT DISTINCT FROM NEW.task_guid
     AND OLD.tracking_url IS NOT DISTINCT FROM NEW.tracking_url
     AND OLD.my_id IS NOT DISTINCT FROM NEW.my_id
     AND OLD.comercio IS NOT DISTINCT FROM NEW.comercio
     AND OLD.status_id IS NOT DISTINCT FROM NEW.status_id
     AND OLD.status_desc IS NOT DISTINCT FROM NEW.status_desc
     AND OLD.status_display IS NOT DISTINCT FROM NEW.status_display
     AND OLD.status_wms_normalized IS NOT DISTINCT FROM NEW.status_wms_normalized
     AND OLD.is_final IS NOT DISTINCT FROM NEW.is_final
     AND OLD.final_reason IS NOT DISTINCT FROM NEW.final_reason
     AND OLD.driver_name IS NOT DISTINCT FROM NEW.driver_name
     AND OLD.is_virtual_driver IS NOT DISTINCT FROM NEW.is_virtual_driver
     AND OLD.tag2_alpha_stage IS NOT DISTINCT FROM NEW.tag2_alpha_stage
     AND OLD.tag4_notes IS NOT DISTINCT FROM NEW.tag4_notes
     AND OLD.failed_reason_code IS NOT DISTINCT FROM NEW.failed_reason_code
     AND OLD.failed_reason_text IS NOT DISTINCT FROM NEW.failed_reason_text
     AND OLD.recipient_name IS NOT DISTINCT FROM NEW.recipient_name
     AND OLD.recipient_phone IS NOT DISTINCT FROM NEW.recipient_phone
     AND OLD.recipient_email IS NOT DISTINCT FROM NEW.recipient_email
     AND OLD.destination_address IS NOT DISTINCT FROM NEW.destination_address
     AND OLD.zone_name IS NOT DISTINCT FROM NEW.zone_name
     AND OLD.completed_recipient_name IS NOT DISTINCT FROM NEW.completed_recipient_name
     AND OLD.completed_notes IS NOT DISTINCT FROM NEW.completed_notes
     AND OLD.completed_coordinates IS NOT DISTINCT FROM NEW.completed_coordinates
     AND OLD.pod_images IS NOT DISTINCT FROM NEW.pod_images
     AND OLD.history_events IS NOT DISTINCT FROM NEW.history_events
     AND OLD.wd_created_at IS NOT DISTINCT FROM NEW.wd_created_at
     AND OLD.wd_modified_at IS NOT DISTINCT FROM NEW.wd_modified_at
     AND OLD.wd_completed_at IS NOT DISTINCT FROM NEW.wd_completed_at THEN
    RETURN NEW;
  END IF;

  -- Solo los envíos Alpha/LightData sincronizan con envios_unificados y orders.
  IF NEW.source_kind <> 'lightdata' THEN
    DELETE FROM public.envios_unificados WHERE id = v_id;
    RETURN NEW;
  END IF;

  v_status_text := COALESCE(NULLIF(TRIM(NEW.status_display), ''), NEW.status_desc);

  v_global_status := CASE NEW.status_wms_normalized
    WHEN 'ENTREGADO' THEN 'DESPACHADO'
    WHEN 'EN TRÁNSITO' THEN 'DESPACHADO'
    WHEN 'ALERTA' THEN 'ALERTA'
    WHEN 'DEVOLUCIÓN' THEN 'ALERTA'
    ELSE 'SIN MOVIMIENTO'
  END;

  SELECT o.external_order_number, o.comercio
  INTO v_ref, v_comercio
  FROM public.orders o
  WHERE o.tracking_number = NEW.external_key
  ORDER BY o.created_at DESC
  LIMIT 1;

  IF v_ref IS NULL OR v_comercio IS NULL THEN
    SELECT COALESCE(v_ref, ld.tracking), COALESCE(v_comercio, ld.comercio, ld.empresa_comercio)
    INTO v_ref, v_comercio
    FROM public.lightdata_envios ld
    WHERE ld.id = NEW.external_key
    LIMIT 1;
  END IF;

  v_ref := COALESCE(NULLIF(TRIM(v_ref), ''), NULLIF(TRIM(NEW.my_id), ''), NEW.external_key);
  v_comercio := COALESCE(
    NULLIF(TRIM(NEW.comercio), ''),
    NULLIF(TRIM(v_comercio), ''),
    public.get_resolved_empresa(v_ref, 'Stocka')
  );

  v_enriched_raw := jsonb_build_object(
    'task_id', NEW.task_id,
    'task_guid', NEW.task_guid,
    'external_key', NEW.external_key,
    'my_id', NEW.my_id,
    'tracking_url', NEW.tracking_url,
    'status_id', NEW.status_id,
    'status_desc', NEW.status_desc,
    'status_display', v_status_text,
    'status_wms_normalized', NEW.status_wms_normalized,
    'is_final', NEW.is_final,
    'final_reason', NEW.final_reason,
    'driver_name', NEW.driver_name,
    'is_virtual_driver', NEW.is_virtual_driver,
    'tag2_alpha_stage', NEW.tag2_alpha_stage,
    'tag4_notes', NEW.tag4_notes,
    'failed_reason_code', NEW.failed_reason_code,
    'failed_reason_text', NEW.failed_reason_text,
    'completed_recipient_name', NEW.completed_recipient_name,
    'completed_notes', NEW.completed_notes,
    'completed_coordinates', NEW.completed_coordinates,
    'pod_images', COALESCE(NEW.pod_images, '[]'::jsonb),
    'history_events', COALESCE(NEW.history_events, '[]'::jsonb),
    'wd_completed_at', NEW.wd_completed_at,
    'wd_modified_at', NEW.wd_modified_at
  );

  INSERT INTO public.envios_unificados (
    id, source_table, source_id, empresa_comercio_proveedor,
    tracking, tracking_url, courier, status, global_status,
    created_at, updated_at, servicio_tipo_envio,
    nombre_destinatario, telefono_destino, email_cliente_destino,
    direccion_destino, complemento_destino, comuna_destino,
    pedido_referencia, raw_data
  ) VALUES (
    v_id,
    'woodelivery_envios',
    NEW.external_key,
    v_comercio,
    NEW.external_key,
    NEW.tracking_url,
    'ALPHA',
    v_status_text,
    v_global_status,
    COALESCE(NEW.wd_created_at, NEW.created_at),
    COALESCE(NEW.wd_completed_at, NEW.wd_modified_at, NEW.updated_at),
    'SAME DAY/24 HRS',
    NEW.recipient_name,
    NEW.recipient_phone,
    NEW.recipient_email,
    NEW.destination_address,
    NEW.completed_notes,
    NEW.zone_name,
    v_ref,
    v_enriched_raw
  )
  ON CONFLICT (id) DO UPDATE SET
    empresa_comercio_proveedor = EXCLUDED.empresa_comercio_proveedor,
    tracking = EXCLUDED.tracking,
    tracking_url = EXCLUDED.tracking_url,
    courier = EXCLUDED.courier,
    status = EXCLUDED.status,
    global_status = EXCLUDED.global_status,
    created_at = EXCLUDED.created_at,
    updated_at = EXCLUDED.updated_at,
    servicio_tipo_envio = EXCLUDED.servicio_tipo_envio,
    nombre_destinatario = EXCLUDED.nombre_destinatario,
    telefono_destino = EXCLUDED.telefono_destino,
    email_cliente_destino = EXCLUDED.email_cliente_destino,
    direccion_destino = EXCLUDED.direccion_destino,
    complemento_destino = EXCLUDED.complemento_destino,
    comuna_destino = EXCLUDED.comuna_destino,
    pedido_referencia = EXCLUDED.pedido_referencia,
    raw_data = EXCLUDED.raw_data
  WHERE
    envios_unificados.empresa_comercio_proveedor IS DISTINCT FROM EXCLUDED.empresa_comercio_proveedor
    OR envios_unificados.tracking IS DISTINCT FROM EXCLUDED.tracking
    OR envios_unificados.tracking_url IS DISTINCT FROM EXCLUDED.tracking_url
    OR envios_unificados.courier IS DISTINCT FROM EXCLUDED.courier
    OR envios_unificados.status IS DISTINCT FROM EXCLUDED.status
    OR envios_unificados.global_status IS DISTINCT FROM EXCLUDED.global_status
    OR envios_unificados.servicio_tipo_envio IS DISTINCT FROM EXCLUDED.servicio_tipo_envio
    OR envios_unificados.nombre_destinatario IS DISTINCT FROM EXCLUDED.nombre_destinatario
    OR envios_unificados.telefono_destino IS DISTINCT FROM EXCLUDED.telefono_destino
    OR envios_unificados.email_cliente_destino IS DISTINCT FROM EXCLUDED.email_cliente_destino
    OR envios_unificados.direccion_destino IS DISTINCT FROM EXCLUDED.direccion_destino
    OR envios_unificados.complemento_destino IS DISTINCT FROM EXCLUDED.complemento_destino
    OR envios_unificados.comuna_destino IS DISTINCT FROM EXCLUDED.comuna_destino
    OR envios_unificados.pedido_referencia IS DISTINCT FROM EXCLUDED.pedido_referencia
    OR envios_unificados.raw_data IS DISTINCT FROM EXCLUDED.raw_data;

  RETURN NEW;
END;
$function$;

-- 5.2 check_multiple_shipments_movement_func(): guard no-op en UPDATE
CREATE OR REPLACE FUNCTION public.check_multiple_shipments_movement_func()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_count_moved INTEGER;
  v_admin_id UUID;
  v_incident_title TEXT;
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.global_status IS NOT DISTINCT FROM NEW.global_status
     AND OLD.pedido_referencia IS NOT DISTINCT FROM NEW.pedido_referencia
     AND OLD.tracking IS NOT DISTINCT FROM NEW.tracking THEN
    RETURN NEW;
  END IF;

  -- Solo comprobar si el envío tiene movimiento (DESPACHADO) y tiene referencias válidas
  IF NEW.global_status = 'DESPACHADO' AND NEW.pedido_referencia IS NOT NULL AND NEW.tracking IS NOT NULL AND NEW.tracking != '' THEN

    SELECT COUNT(DISTINCT tracking) INTO v_count_moved
    FROM public.envios_unificados
    WHERE pedido_referencia = NEW.pedido_referencia
      AND global_status = 'DESPACHADO'
      AND tracking IS NOT NULL
      AND tracking != ''
      AND tracking != NEW.tracking;

    IF v_count_moved > 0 THEN
      SELECT id INTO v_admin_id FROM public.profiles WHERE role = 'admin' LIMIT 1;

      IF v_admin_id IS NOT NULL THEN
        v_incident_title := 'Múltiples trackings con movimiento - Pedido ' || NEW.pedido_referencia;

        IF NOT EXISTS (
          SELECT 1 FROM public.incidencias
          WHERE title = v_incident_title AND status = 'pendiente'
        ) THEN
          INSERT INTO public.incidencias (
            user_id,
            comercio,
            title,
            description,
            solution,
            type,
            severity,
            status
          ) VALUES (
            v_admin_id,
            'ADMIN_ONLY',
            v_incident_title,
            'Se han detectado 2 o más números de seguimiento distintos con movimiento (global_status = DESPACHADO) asociados a la referencia ' || NEW.pedido_referencia || '. El sistema ha priorizado el último movimiento detectado, pero se requiere verificación del administrador para descartar duplicidades.',
            'Verificar en los portales de los transportistas cuál es el envío real y anular o dar seguimiento al correspondiente.',
            'pedido',
            'alto',
            'pendiente'
          );
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

-- 5.3 trg_refresh_envios_unificados_vigencia_func(): guard no-op en UPDATE
CREATE OR REPLACE FUNCTION public.trg_refresh_envios_unificados_vigencia_func()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public.refresh_envios_unificados_vigencia(OLD.empresa_comercio_proveedor, OLD.pedido_referencia);
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.status IS NOT DISTINCT FROM NEW.status
     AND OLD.global_status IS NOT DISTINCT FROM NEW.global_status
     AND OLD.pedido_referencia IS NOT DISTINCT FROM NEW.pedido_referencia
     AND OLD.empresa_comercio_proveedor IS NOT DISTINCT FROM NEW.empresa_comercio_proveedor
     AND OLD.courier IS NOT DISTINCT FROM NEW.courier
     AND OLD.tracking IS NOT DISTINCT FROM NEW.tracking THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' AND (
    OLD.pedido_referencia IS DISTINCT FROM NEW.pedido_referencia
    OR OLD.empresa_comercio_proveedor IS DISTINCT FROM NEW.empresa_comercio_proveedor
  ) THEN
    PERFORM public.refresh_envios_unificados_vigencia(OLD.empresa_comercio_proveedor, OLD.pedido_referencia);
  END IF;

  PERFORM public.refresh_envios_unificados_vigencia(NEW.empresa_comercio_proveedor, NEW.pedido_referencia);
  RETURN NULL;
END;
$function$;


-- =========================================================================================
-- 6. REFRESCAR ESTADÍSTICAS DEL PLANNER
-- =========================================================================================
ANALYZE public.orders;
ANALYZE public.incidencias;
ANALYZE public.profiles;
ANALYZE public.envios_unificados;
