-- =========================================================================================
-- WMS STOCKA - Migración: Deduplicación de envios_unificados (is_superseded),
-- Blindaje Anti-Downgrade en Triggers Envíame/Unificados y Reparación de Pedidos Cruzados
-- Fecha: 2026-12-05
-- =========================================================================================

-- =========================================================================================
-- 1. COLUMNA E ÍNDICES DE VIGENCIA EN public.envios_unificados
-- =========================================================================================
ALTER TABLE public.envios_unificados
  ADD COLUMN IF NOT EXISTS is_superseded BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_envios_unificados_vigentes_empresa_created
  ON public.envios_unificados (empresa_comercio_proveedor, created_at DESC)
  WHERE is_superseded = FALSE;

CREATE INDEX IF NOT EXISTS idx_envios_unificados_vigentes_created
  ON public.envios_unificados (created_at DESC)
  WHERE is_superseded = FALSE;


-- =========================================================================================
-- 2. FUNCIONES AUXILIARES PURAS DE PRIORIDAD, AUTORIDAD Y VISIBILIDAD
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.is_globally_hidden_shipment(
  p_courier TEXT,
  p_status TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT
    UPPER(TRIM(COALESCE(p_courier, ''))) IN ('RECIBELO', 'RECÍBELO', 'WELIVERY')
    OR (
      UPPER(TRIM(COALESCE(p_courier, ''))) = 'STOCKA X'
      AND UPPER(TRIM(COALESCE(p_status, ''))) = 'REVIEWING'
    );
$fn$;

CREATE OR REPLACE FUNCTION public.shipment_source_authority(
  p_source_table TEXT
)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $fn$
  SELECT CASE LOWER(TRIM(COALESCE(p_source_table, '')))
    WHEN 'woodelivery_envios' THEN 50
    WHEN 'enviame_shipments'  THEN 40
    WHEN 'starken_envios'     THEN 40
    WHEN 'bluex_envios'       THEN 40
    WHEN 'optiroute_orders'   THEN 40
    WHEN 'lightdata_envios'   THEN 20
    ELSE 10
  END;
$fn$;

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
BEGIN
  -- LightData a veces almacena una coordenada en status y el estado real en raw_data[23]
  IF LOWER(TRIM(COALESCE(p_source_table, ''))) = 'lightdata_envios'
     AND v_raw ~ '^-?[0-9]+\.[0-9]+$'
     AND p_raw_data IS NOT NULL
     AND jsonb_typeof(p_raw_data) = 'array'
     AND p_raw_data->>23 IS NOT NULL THEN
    v_raw := TRIM(p_raw_data->>23);
  END IF;

  v_st := LOWER(v_raw);

  -- 500: Entregado (máxima prioridad)
  IF v_st IN ('entregado', 'entregados', 'delivered', 'entregado con exito', 'entregado con éxito', 'entregado al cliente')
     OR v_st LIKE '%entregado con exito%'
     OR v_st LIKE '%entregado con éxito%'
     OR v_st LIKE '%entregado al cliente%'
     OR v_gs = 'ENTREGADO' THEN
    RETURN 500;
  END IF;

  -- 0: Cancelado / Anulado (prioridad mínima salvo que sea el único envío)
  IF v_st IN ('cancelado', 'cancelled', 'anulado', 'cancelado en woodelivery')
     OR v_st LIKE 'cancelado%' THEN
    RETURN 0;
  END IF;

  -- 300: Devolución / Incidencia / No retirado
  IF v_st LIKE '%devolucion%'
     OR v_st LIKE '%devolución%'
     OR v_st LIKE '%devuelto%'
     OR v_st IN ('no retirado', 'skipped', 'nadie')
     OR v_st LIKE '%rechazado%'
     OR v_st LIKE '%incidencia%'
     OR v_st LIKE '%siniestro%'
     OR v_st LIKE '%no pudo ser entregado%'
     OR v_st LIKE '%requiere solucion%'
     OR v_st LIKE '%requiere solución%'
     OR v_st LIKE '%pendiente - requiere%'
     OR v_gs IN ('DEVOLUCIÓN', 'ALERTA') THEN
    RETURN 300;
  END IF;

  -- 400: En tránsito / En reparto / En planta / Despachado
  IF v_st LIKE '%tránsito%'
     OR v_st LIKE '%transito%'
     OR v_st LIKE '%reparto%'
     OR v_st LIKE '%camino%'
     OR v_st LIKE '%planta%'
     OR v_st LIKE '%retirado por courier%'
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


-- =========================================================================================
-- 3. RECÁLCULO DE VIGENCIA POR PEDIDO (refresh_envios_unificados_vigencia)
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.refresh_envios_unificados_vigencia(
  p_empresa TEXT,
  p_pedido_ref TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE
  v_emp      TEXT := UPPER(TRIM(COALESCE(p_empresa, '')));
  v_raw      TEXT := TRIM(COALESCE(p_pedido_ref, ''));
  v_bare     TEXT;
  v_sigla    TEXT := NULL;
  v_no_sigla TEXT := NULL;
  v_refs     TEXT[];
  v_ord_wms  TEXT := NULL;
  v_ord_trk  TEXT := NULL;
  v_ord_cat  TEXT := NULL;
BEGIN
  IF v_raw = '' OR v_raw = '-' THEN
    RETURN;
  END IF;

  v_bare := LTRIM(v_raw, '#');
  v_refs := ARRAY[v_raw, v_bare, '#' || v_bare];

  IF v_emp NOT IN ('', 'NO ASIGNADO', 'STOCKA') THEN
    SELECT NULLIF(TRIM(sigla), '') INTO v_sigla
    FROM public.v_comercios_config
    WHERE UPPER(TRIM(nombre)) = v_emp
    LIMIT 1;

    IF v_sigla IS NOT NULL THEN
      v_refs := v_refs || ARRAY[v_sigla || v_bare, v_sigla || '#' || v_bare];
      IF UPPER(v_bare) LIKE UPPER(v_sigla) || '%' THEN
        v_no_sigla := LTRIM(SUBSTRING(v_bare FROM LENGTH(v_sigla) + 1), '#-_ ');
        IF v_no_sigla IS NOT NULL AND v_no_sigla <> '' THEN
          v_refs := v_refs || ARRAY[v_no_sigla, '#' || v_no_sigla, v_sigla || v_no_sigla, v_sigla || '#' || v_no_sigla];
        END IF;
      END IF;
    END IF;
  END IF;

  -- Deduplicar lista de referencias candidatas
  SELECT ARRAY(SELECT DISTINCT r FROM unnest(v_refs) AS r WHERE r IS NOT NULL AND r <> '') INTO v_refs;

  -- Buscar el pedido correspondiente en public.orders
  SELECT
    o.estado_wms,
    NULLIF(TRIM(o.tracking_number), ''),
    UPPER(TRIM(COALESCE(o.categoria_entrega, '')))
  INTO v_ord_wms, v_ord_trk, v_ord_cat
  FROM public.orders o
  WHERE o.external_order_number = ANY(v_refs)
    AND (
      v_emp IN ('', 'NO ASIGNADO', 'STOCKA')
      OR UPPER(TRIM(COALESCE(o.comercio, ''))) = v_emp
    )
  ORDER BY o.created_at DESC
  LIMIT 1;

  IF v_ord_trk IS NOT NULL
     AND UPPER(v_ord_trk) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-') THEN
    v_ord_trk := NULL;
  END IF;

  PERFORM set_config('app.recomputing_vigencia', 'true', true);
  BEGIN
    WITH candidates AS (
      SELECT
        e.id,
        public.is_globally_hidden_shipment(e.courier, e.status) AS is_hidden,
        public.shipment_status_priority(e.source_table, e.status, e.global_status, e.raw_data) AS prio,
        public.shipment_source_authority(e.source_table) AS auth,
        CASE
          WHEN v_ord_trk IS NOT NULL AND (
            UPPER(TRIM(COALESCE(e.tracking, ''))) = UPPER(v_ord_trk)
            OR UPPER(TRIM(COALESCE(e.source_id, ''))) = UPPER(v_ord_trk)
          ) THEN 1 ELSE 0
        END AS matches_order_trk,
        CASE
          WHEN NULLIF(TRIM(COALESCE(e.tracking, '')), '') IS NOT NULL
               AND UPPER(TRIM(e.tracking)) NOT IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-')
          THEN 1 ELSE 0
        END AS has_valid_trk,
        LOWER(TRIM(COALESCE(e.status, ''))) AS st_lower,
        e.updated_at,
        e.created_at
      FROM public.envios_unificados e
      WHERE e.pedido_referencia = ANY(v_refs)
        AND (
          v_emp = ''
          OR UPPER(TRIM(COALESCE(e.empresa_comercio_proveedor, ''))) = v_emp
        )
    ),
    ranked AS (
      SELECT
        c.id,
        c.is_hidden,
        c.prio,
        c.matches_order_trk,
        c.st_lower,
        CASE
          WHEN c.is_hidden THEN NULL
          ELSE ROW_NUMBER() OVER (
            PARTITION BY c.is_hidden
            ORDER BY
              c.prio DESC,
              c.auth DESC,
              c.matches_order_trk DESC,
              c.has_valid_trk DESC,
              c.updated_at DESC NULLS LAST,
              c.created_at DESC NULLS LAST,
              c.id DESC
          )
        END AS rn
      FROM candidates c
    ),
    desired AS (
      SELECT
        r.id,
        CASE
          WHEN r.is_hidden THEN FALSE
          WHEN r.rn > 1 THEN TRUE
          -- Caso especial: única fila visible quedó en borrador / sin despacho / no retirado,
          -- pero el pedido ya fue ENTREGADO por RETIRO o bajo otro tracking (consolidado/reemitido)
          WHEN r.rn = 1
               AND COALESCE(v_ord_wms, '') = 'Entregado'
               AND (r.prio <= 200 OR r.st_lower IN ('no retirado', 'skipped'))
               AND (
                 v_ord_cat = 'RETIRO'
                 OR (v_ord_trk IS NOT NULL AND r.matches_order_trk = 0)
               )
          THEN TRUE
          ELSE FALSE
        END AS want_superseded
      FROM ranked r
    )
    UPDATE public.envios_unificados e
    SET is_superseded = d.want_superseded
    FROM desired d
    WHERE e.id = d.id
      AND e.is_superseded IS DISTINCT FROM d.want_superseded;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('app.recomputing_vigencia', 'false', true);
    RAISE;
  END;
  PERFORM set_config('app.recomputing_vigencia', 'false', true);
END;
$fn$;


-- =========================================================================================
-- 4. GUARDIAS app.recomputing_vigencia + BLINDAJE ANTI-DOWNGRADE EN TRIGGERS EXISTENTES
-- =========================================================================================

-- 4A. check_multiple_shipments_movement_func: ignorar recálculo interno de is_superseded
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

  -- Solo comprobar si el envío tiene movimiento (DESPACHADO) y tiene referencias válidas
  IF NEW.global_status = 'DESPACHADO' AND NEW.pedido_referencia IS NOT NULL AND NEW.tracking IS NOT NULL AND NEW.tracking != '' THEN

    -- Contar cuántos OTROS números de tracking distintos tienen movimiento (DESPACHADO) para esta misma referencia
    SELECT COUNT(DISTINCT tracking) INTO v_count_moved
    FROM public.envios_unificados
    WHERE pedido_referencia = NEW.pedido_referencia
      AND global_status = 'DESPACHADO'
      AND tracking IS NOT NULL
      AND tracking != ''
      AND tracking != NEW.tracking;

    -- Si se detectan más envíos activos, generar la incidencia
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


-- 4B. sync_unified_status_to_orders_func: ignorar recálculo interno de is_superseded
CREATE OR REPLACE FUNCTION public.sync_unified_status_to_orders_func()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order_uuid UUID;
  v_current_wms_status TEXT;
  v_current_cat TEXT;
  v_current_track TEXT;
  v_current_url TEXT;
  v_current_raw_shopify JSONB;
  v_forced_active BOOLEAN := FALSE;
  v_forced_track TEXT;
  v_target_operador TEXT;
  v_courier_upper TEXT;
  v_effective_tracking TEXT;
  v_clean_url TEXT;
  v_is_wd_url_upgrade BOOLEAN := FALSE;
  v_is_legacy_cxp_url BOOLEAN := FALSE;
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NEW;
  END IF;

  IF NEW.pedido_referencia IS NULL AND NEW.source_table <> 'woodelivery_envios' THEN
    RETURN NEW;
  END IF;

  v_courier_upper := UPPER(TRIM(COALESCE(NEW.courier, '')));
  IF NEW.source_table = 'enviame_shipments'
     AND v_courier_upper ~ '(RECIBELO|RECÍBELO|WELIVERY|WOODELIVERY|WODELY)' THEN
    RETURN NEW;
  END IF;

  IF NEW.source_table IN ('lightdata_envios', 'woodelivery_envios') THEN
    v_effective_tracking := COALESCE(NULLIF(TRIM(NEW.source_id), ''), NULLIF(TRIM(NEW.tracking), ''));
  ELSE
    v_effective_tracking := NULLIF(TRIM(NEW.tracking), '');
  END IF;

  IF v_effective_tracking IS NOT NULL THEN
    IF UPPER(v_effective_tracking) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-', 'SIN INFORMACION', 'SIN INFORMACIÓN')
       OR (NEW.source_table = 'enviame_shipments' AND v_effective_tracking ~ '^46[0-9]{6,}$') THEN
      v_effective_tracking := NULL;
    END IF;
  END IF;

  v_clean_url := public.normalize_chilexpress_tracking_url(NEW.tracking_url, v_effective_tracking);
  IF v_effective_tracking IS NULL OR v_clean_url IS NULL
     OR v_clean_url !~* '^https?://'
     OR v_clean_url ~* '(no\s*informado|no%20informado)' THEN
    v_clean_url := NULL;
  END IF;

  IF v_effective_tracking IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.source_table = 'woodelivery_envios' THEN
    SELECT id, estado_wms, categoria_entrega, tracking_number, tracking_url, raw_shopify_data
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_track, v_current_url, v_current_raw_shopify
    FROM public.orders
    WHERE tracking_number = v_effective_tracking
    ORDER BY created_at DESC
    LIMIT 1;
  END IF;

  IF v_order_uuid IS NULL AND NEW.pedido_referencia IS NOT NULL AND NEW.pedido_referencia ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    SELECT id, estado_wms, categoria_entrega, tracking_number, tracking_url, raw_shopify_data
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_track, v_current_url, v_current_raw_shopify
    FROM public.orders WHERE id = NEW.pedido_referencia::uuid;
  ELSIF v_order_uuid IS NULL AND NEW.pedido_referencia IS NOT NULL THEN
    SELECT id, estado_wms, categoria_entrega, tracking_number, tracking_url, raw_shopify_data
    INTO v_order_uuid, v_current_wms_status, v_current_cat, v_current_track, v_current_url, v_current_raw_shopify
    FROM public.orders
    WHERE external_order_number = NEW.pedido_referencia
      AND (
        NEW.empresa_comercio_proveedor IS NULL
        OR UPPER(TRIM(NEW.empresa_comercio_proveedor)) IN ('', 'NO ASIGNADO', 'STOCKA')
        OR LOWER(TRIM(comercio)) = LOWER(TRIM(NEW.empresa_comercio_proveedor))
      )
    ORDER BY created_at DESC
    LIMIT 1;
  END IF;

  IF v_order_uuid IS NULL
     OR COALESCE(v_current_wms_status, '') IN ('Entregado', 'Listo para retiro')
     OR UPPER(TRIM(COALESCE(v_current_cat, ''))) = 'RETIRO' THEN
    RETURN NEW;
  END IF;

  v_forced_active := COALESCE((v_current_raw_shopify->'wms_forced_tracking'->>'active')::boolean, FALSE);
  v_forced_track := NULLIF(TRIM(v_current_raw_shopify->'wms_forced_tracking'->>'tracking_number'), '');
  IF v_forced_active AND v_forced_track IS NOT NULL AND UPPER(v_forced_track) <> UPPER(v_effective_tracking) THEN
    RETURN NEW;
  END IF;

  IF v_courier_upper LIKE '%STARKEN%' THEN v_target_operador := 'STARKEN';
  ELSIF v_courier_upper LIKE '%BLUE%' THEN v_target_operador := 'BLUEXPRESS';
  ELSIF v_courier_upper LIKE '%CHILEXPRESS%' THEN v_target_operador := 'CHILEXPRESS';
  ELSIF v_courier_upper LIKE '%ENVIAME%' THEN v_target_operador := 'ENVIAME';
  ELSIF v_courier_upper LIKE '%ALPHA%' OR v_courier_upper LIKE '%LIGHTDATA%' OR v_courier_upper LIKE '%CARRIER EXTERNO%' OR NEW.source_table = 'woodelivery_envios' THEN v_target_operador := 'ALPHA';
  ELSIF v_courier_upper LIKE '%FALABELLA%' THEN v_target_operador := 'FALABELLA';
  ELSIF v_courier_upper LIKE '%MERCADO%' THEN v_target_operador := 'MERCADOLIBRE';
  ELSE v_target_operador := v_courier_upper;
  END IF;

  v_is_wd_url_upgrade := (
    NEW.source_table = 'woodelivery_envios'
    AND v_clean_url IS NOT NULL
    AND v_clean_url ILIKE '%app.woodelivery.com/t?q=%'
    AND COALESCE(v_current_url, '') IS DISTINCT FROM v_clean_url
  );

  v_is_legacy_cxp_url := (
    v_current_url IS NOT NULL
    AND v_current_url ~* '(chilexpress\.cl/(seguimiento-envio|tracking-resultado|orden-transporte)|^https?://(www\.)?chilexpress\.cl/?$)'
  );

  IF NEW.source_table = 'lightdata_envios' AND COALESCE(v_current_url, '') ILIKE '%app.woodelivery.com/t?q=%' THEN
    v_clean_url := v_current_url;
  END IF;

  IF v_is_wd_url_upgrade
     OR v_is_legacy_cxp_url
     OR NEW.global_status = 'DESPACHADO'
     OR v_current_track IS NULL
     OR TRIM(v_current_track) = ''
     OR UPPER(TRIM(v_current_track)) IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-') THEN
    UPDATE public.orders
    SET
      tracking_number = v_effective_tracking,
      tracking_url = CASE
        WHEN v_is_wd_url_upgrade THEN v_clean_url
        WHEN v_is_legacy_cxp_url AND v_clean_url IS NOT NULL THEN v_clean_url
        WHEN TRIM(COALESCE(v_current_track, '')) = TRIM(v_effective_tracking)
             AND v_current_url IS NOT NULL AND TRIM(v_current_url) ~* '^https?://'
             AND v_current_url !~* '(no\s*informado|no%20informado)'
             AND NOT v_is_legacy_cxp_url
        THEN v_current_url
        ELSE COALESCE(v_clean_url, tracking_url)
      END,
      courier = COALESCE(NULLIF(TRIM(NEW.courier), ''), courier),
      operador = COALESCE(NULLIF(TRIM(v_target_operador), ''), operador)
    WHERE id = v_order_uuid
      AND estado_wms NOT IN ('Entregado', 'Listo para retiro')
      AND (
        v_is_wd_url_upgrade
        OR (v_is_legacy_cxp_url AND v_clean_url IS NOT NULL)
        OR COALESCE(tracking_number, '') IS DISTINCT FROM v_effective_tracking
        OR ((v_current_url IS NULL OR v_current_url ~* '(no\s*informado|no%20informado)') AND v_clean_url IS NOT NULL)
      );
  END IF;

  RETURN NEW;
END;
$function$;


-- 4C. sync_enviame_shipment_to_orders_func: BLINDAJE ANTI-DOWNGRADE
--     Impide que una etiqueta duplicada en estado inicial (Creado / Listo para despacho - Impreso)
--     sobrescriba tracking_number, enviame_delivery_id o enviame_status de un pedido ya en tránsito/despachado.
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

  -- BLINDAJE ANTI-DOWNGRADE: nunca permitir que una etiqueta duplicada en estado inferior
  -- (ej. Creado / Listo para despacho - Impreso) pise un pedido con otro envío más avanzado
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

  -- Tampoco dejar que un borrador sin tracking pise un tracking válido ya existente si su prioridad es menor o igual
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


-- 4D. handle_unified_shipment_status_change: guardia app.recomputing_vigencia + anti-ping-pong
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

  IF v_order.id IS NULL AND v_eff_tracking IS NOT NULL THEN
    SELECT * INTO v_order
    FROM public.orders o
    WHERE COALESCE((o.raw_shopify_data->'wms_forced_tracking'->>'active')::boolean, FALSE) IS TRUE
      AND UPPER(TRIM(o.raw_shopify_data->'wms_forced_tracking'->>'tracking_number')) = UPPER(v_eff_tracking)
    ORDER BY o.created_at DESC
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
-- 5. TRIGGERS AUTOMÁTICOS DE VIGENCIA EN envios_unificados Y orders
-- =========================================================================================
CREATE OR REPLACE FUNCTION public.trg_refresh_envios_unificados_vigencia_func()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    PERFORM public.refresh_envios_unificados_vigencia(OLD.empresa_comercio_proveedor, OLD.pedido_referencia);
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
$fn$;

DROP TRIGGER IF EXISTS trg_refresh_envios_unificados_vigencia ON public.envios_unificados;
CREATE TRIGGER trg_refresh_envios_unificados_vigencia
  AFTER INSERT OR DELETE OR UPDATE OF status, global_status, pedido_referencia, empresa_comercio_proveedor, courier, tracking
  ON public.envios_unificados
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_refresh_envios_unificados_vigencia_func();


CREATE OR REPLACE FUNCTION public.trg_orders_refresh_envios_vigencia_func()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
BEGIN
  IF current_setting('app.recomputing_vigencia', true) = 'true' THEN
    RETURN NULL;
  END IF;

  IF NEW.external_order_number IS NOT NULL AND TRIM(NEW.external_order_number) <> '' THEN
    PERFORM public.refresh_envios_unificados_vigencia(NEW.comercio, NEW.external_order_number);
  END IF;

  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_orders_refresh_envios_vigencia ON public.orders;
CREATE TRIGGER trg_orders_refresh_envios_vigencia
  AFTER UPDATE OF estado_wms, tracking_number, categoria_entrega
  ON public.orders
  FOR EACH ROW
  WHEN (
    NEW.estado_wms = 'Entregado'
    OR OLD.tracking_number IS DISTINCT FROM NEW.tracking_number
    OR OLD.categoria_entrega IS DISTINCT FROM NEW.categoria_entrega
  )
  EXECUTE FUNCTION public.trg_orders_refresh_envios_vigencia_func();


-- =========================================================================================
-- 6. REPARACIÓN PUNTUAL DE LOS 4 PEDIDOS CON TRACKING/ESTADO ENVIAME PISADO (incl. FUL15634)
-- =========================================================================================
DO $repair$
BEGIN
  PERFORM set_config('app.allow_admin_reopen', 'true', true);
  PERFORM set_config('app.refresh_closed_snapshot', 'true', true);

  UPDATE public.orders o
  SET
    tracking_number = COALESCE(NULLIF(TRIM(e.tracking_number), ''), o.tracking_number),
    tracking_url = CASE
      WHEN e.tracking_url IS NOT NULL AND e.tracking_url ~* '^https?://' AND e.tracking_url !~* '(no\s*informado|no%20informado)'
      THEN public.normalize_chilexpress_tracking_url(e.tracking_url, e.tracking_number)
      ELSE o.tracking_url
    END,
    label_url = CASE
      WHEN e.label_url IS NOT NULL AND e.label_url ~* '^https?://' THEN e.label_url
      ELSE o.label_url
    END,
    courier = COALESCE(NULLIF(TRIM(e.courier), ''), o.courier),
    enviame_delivery_id = e.id,
    enviame_status = e.status
  FROM public.enviame_shipments e
  WHERE (o.id = '26a61c58-11ac-47f1-87ae-a7619657ba6e'::uuid AND e.id = '463277243')  -- FUL15634
     OR (o.id = 'a75cc765-ddd4-4e8b-89ee-f210d36ab1b1'::uuid AND e.id = '463180492')  -- SIM3685
     OR (o.id = '3dd30730-3c80-4fb2-9064-5daa4faf74c7'::uuid AND e.id = '463281109')  -- MSE#JS-1208
     OR (o.id = 'ce035898-6859-4c62-8a1a-0a6554d1a52d'::uuid AND e.id = '462420986'); -- LAQ10973

  PERFORM set_config('app.allow_admin_reopen', 'false', true);
  PERFORM set_config('app.refresh_closed_snapshot', 'false', true);
END;
$repair$;


-- =========================================================================================
-- 7. BACKFILL RÁPIDO DE is_superseded SOBRE TODO public.envios_unificados
-- =========================================================================================
DO $backfill$
BEGIN
  PERFORM set_config('app.recomputing_vigencia', 'true', true);

  -- Paso 1: deduplicar por (empresa, pedido_referencia normalizada) en todo el histórico
  WITH ord_latest AS (
    SELECT DISTINCT ON (UPPER(TRIM(COALESCE(comercio, ''))), UPPER(LTRIM(TRIM(external_order_number), '#')))
      UPPER(TRIM(COALESCE(comercio, ''))) AS emp_key,
      UPPER(LTRIM(TRIM(external_order_number), '#')) AS ref_key,
      estado_wms,
      NULLIF(TRIM(tracking_number), '') AS ord_trk,
      UPPER(TRIM(COALESCE(categoria_entrega, ''))) AS ord_cat
    FROM public.orders
    WHERE external_order_number IS NOT NULL AND TRIM(external_order_number) <> ''
    ORDER BY
      UPPER(TRIM(COALESCE(comercio, ''))),
      UPPER(LTRIM(TRIM(external_order_number), '#')),
      created_at DESC
  ),
  base AS (
    SELECT
      e.id,
      public.is_globally_hidden_shipment(e.courier, e.status) AS is_hidden,
      CASE
        WHEN NULLIF(NULLIF(TRIM(COALESCE(e.pedido_referencia, '')), ''), '-') IS NULL THEN e.id
        ELSE UPPER(TRIM(COALESCE(e.empresa_comercio_proveedor, ''))) || '::' || UPPER(LTRIM(TRIM(e.pedido_referencia), '#'))
      END AS grp_key,
      public.shipment_status_priority(e.source_table, e.status, e.global_status, e.raw_data) AS prio,
      public.shipment_source_authority(e.source_table) AS auth,
      CASE
        WHEN ol.ord_trk IS NOT NULL
             AND UPPER(ol.ord_trk) NOT IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-')
             AND (UPPER(TRIM(COALESCE(e.tracking, ''))) = UPPER(ol.ord_trk) OR UPPER(TRIM(COALESCE(e.source_id, ''))) = UPPER(ol.ord_trk))
        THEN 1 ELSE 0
      END AS matches_order_trk,
      CASE
        WHEN NULLIF(TRIM(COALESCE(e.tracking, '')), '') IS NOT NULL
             AND UPPER(TRIM(e.tracking)) NOT IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-')
        THEN 1 ELSE 0
      END AS has_valid_trk,
      LOWER(TRIM(COALESCE(e.status, ''))) AS st_lower,
      ol.estado_wms AS ord_wms,
      ol.ord_trk,
      ol.ord_cat,
      e.updated_at,
      e.created_at
    FROM public.envios_unificados e
    LEFT JOIN ord_latest ol
      ON ol.emp_key = UPPER(TRIM(COALESCE(e.empresa_comercio_proveedor, '')))
     AND ol.ref_key = UPPER(LTRIM(TRIM(COALESCE(e.pedido_referencia, '')), '#'))
  ),
  ranked AS (
    SELECT
      b.id,
      b.is_hidden,
      b.prio,
      b.matches_order_trk,
      b.st_lower,
      b.ord_wms,
      b.ord_trk,
      b.ord_cat,
      CASE
        WHEN b.is_hidden THEN NULL
        ELSE ROW_NUMBER() OVER (
          PARTITION BY b.grp_key, b.is_hidden
          ORDER BY
            b.prio DESC,
            b.auth DESC,
            b.matches_order_trk DESC,
            b.has_valid_trk DESC,
            b.updated_at DESC NULLS LAST,
            b.created_at DESC NULLS LAST,
            b.id DESC
        )
      END AS rn
    FROM base b
  ),
  desired AS (
    SELECT
      r.id,
      CASE
        WHEN r.is_hidden THEN FALSE
        WHEN r.rn > 1 THEN TRUE
        WHEN r.rn = 1
             AND COALESCE(r.ord_wms, '') = 'Entregado'
             AND (r.prio <= 200 OR r.st_lower IN ('no retirado', 'skipped'))
             AND (
               r.ord_cat = 'RETIRO'
               OR (
                 r.ord_trk IS NOT NULL
                 AND UPPER(r.ord_trk) NOT IN ('NO INFORMADO', 'NOINFORMADO', 'NULL', 'UNDEFINED', 'N/A', '-')
                 AND r.matches_order_trk = 0
               )
             )
        THEN TRUE
        ELSE FALSE
      END AS want_superseded
    FROM ranked r
  )
  UPDATE public.envios_unificados e
  SET is_superseded = d.want_superseded
  FROM desired d
  WHERE e.id = d.id
    AND e.is_superseded IS DISTINCT FROM d.want_superseded;

  PERFORM set_config('app.recomputing_vigencia', 'false', true);
END;
$backfill$;
