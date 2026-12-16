-- =============================================================================
-- WMS STOCKA MIGRATION: ESTADO DE CAJAS EN UBICACIONES (ABIERTA / CERRADA / INACTIVA)
-- Y GESTIÓN BIDIRECCIONAL EN TIEMPO REAL DESDE SISTEMA PICKER
-- =============================================================================

BEGIN;

-- 1. Columnas de estado de caja y trazabilidad en public.product_locations
ALTER TABLE public.product_locations
  ADD COLUMN IF NOT EXISTS box_status TEXT NOT NULL DEFAULT 'abierta',
  ADD COLUMN IF NOT EXISTS status_updated_by TEXT,
  ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;

-- Normalizar filas existentes antes de aplicar el CHECK constraint
UPDATE public.product_locations
SET box_status = CASE
  WHEN LOWER(COALESCE(box_status, '')) IN ('abierta', 'cerrada', 'inactiva') THEN LOWER(box_status)
  WHEN COALESCE(is_zero_stock, FALSE) = TRUE THEN 'inactiva'
  ELSE 'abierta'
END
WHERE box_status IS NULL
   OR LOWER(box_status) NOT IN ('abierta', 'cerrada', 'inactiva');

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_locations_box_status'
  ) THEN
    ALTER TABLE public.product_locations
      ADD CONSTRAINT chk_product_locations_box_status
      CHECK (box_status IN ('abierta', 'cerrada', 'inactiva'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_product_locations_sku_box_status
  ON public.product_locations (UPPER(TRIM(sku)), box_status);

-- 2. RPC SECURITY DEFINER para gestión controlada de ubicaciones desde Sistema Picker
--    Soporta: 'create', 'update', 'set_status', 'delete'
CREATE OR REPLACE FUNCTION public.picker_manage_product_location(
  p_action TEXT,
  p_id UUID DEFAULT NULL,
  p_sku TEXT DEFAULT NULL,
  p_comercio TEXT DEFAULT NULL,
  p_bodega_nombre TEXT DEFAULT NULL,
  p_zona TEXT DEFAULT NULL,
  p_espacio TEXT DEFAULT NULL,
  p_posicion TEXT DEFAULT NULL,
  p_box_status TEXT DEFAULT 'abierta',
  p_operator TEXT DEFAULT 'Operador Picker'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_action TEXT := LOWER(TRIM(COALESCE(p_action, '')));
  v_status TEXT := LOWER(TRIM(COALESCE(p_box_status, 'abierta')));
  v_sku TEXT := UPPER(TRIM(COALESCE(p_sku, '')));
  v_comercio TEXT := NULLIF(TRIM(COALESCE(p_comercio, '')), '');
  v_bodega_raw TEXT := NULLIF(TRIM(COALESCE(p_bodega_nombre, '')), '');
  v_zona TEXT := NULLIF(TRIM(COALESCE(p_zona, '')), '');
  v_espacio TEXT := NULLIF(TRIM(COALESCE(p_espacio, '')), '');
  v_posicion TEXT := COALESCE(TRIM(COALESCE(p_posicion, '')), '');
  v_operator TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_operator, '')), ''), 'Operador Picker');
  v_wh_id UUID := NULL;
  v_wh_name TEXT := NULL;
  v_prod_id UUID := NULL;
  v_row public.product_locations%ROWTYPE;
  v_target_id UUID;
BEGIN
  IF v_action NOT IN ('create', 'update', 'set_status', 'delete') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Acción no válida: ' || v_action);
  END IF;

  IF v_status NOT IN ('abierta', 'cerrada', 'inactiva') THEN
    v_status := 'abierta';
  END IF;

  -- Resolver bodega (warehouse_id + nombre canónico) si viene p_bodega_nombre
  IF v_bodega_raw IS NOT NULL THEN
    -- 1. Match exacto o case-insensitive en warehouses
    SELECT w.id, w.name INTO v_wh_id, v_wh_name
    FROM public.warehouses w
    WHERE LOWER(TRIM(w.name)) = LOWER(v_bodega_raw)
    LIMIT 1;

    -- 2. Match por palabra clave (Ñuñoa, La Reina, Recoleta)
    IF v_wh_id IS NULL THEN
      SELECT w.id, w.name INTO v_wh_id, v_wh_name
      FROM public.warehouses w
      WHERE (
        (LOWER(v_bodega_raw) LIKE '%ñuñoa%' OR LOWER(v_bodega_raw) LIKE '%nunoa%')
        AND (LOWER(w.name) LIKE '%ñuñoa%' OR LOWER(w.name) LIKE '%nunoa%')
      ) OR (
        LOWER(v_bodega_raw) LIKE '%reina%' AND LOWER(w.name) LIKE '%reina%'
      ) OR (
        LOWER(v_bodega_raw) LIKE '%recoleta%' AND LOWER(w.name) LIKE '%recoleta%'
      )
      ORDER BY w.name ASC
      LIMIT 1;
    END IF;

    IF v_wh_name IS NULL THEN
      v_wh_name := v_bodega_raw;
    END IF;
  END IF;

  -- ACCIÓN: DELETE
  IF v_action = 'delete' THEN
    IF p_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Se requiere el ID de la ubicación para eliminar');
    END IF;
    DELETE FROM public.product_locations WHERE id = p_id RETURNING * INTO v_row;
    RETURN jsonb_build_object(
      'ok', true,
      'deleted', FOUND,
      'id', p_id
    );
  END IF;

  -- ACCIÓN: SET_STATUS
  IF v_action = 'set_status' THEN
    IF p_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Se requiere el ID de la ubicación para cambiar el estado');
    END IF;

    UPDATE public.product_locations
    SET
      box_status = v_status,
      is_zero_stock = (v_status = 'inactiva'),
      status_updated_by = v_operator,
      status_updated_at = timezone('utc'::text, now()),
      updated_at = timezone('utc'::text, now())
    WHERE id = p_id
    RETURNING * INTO v_row;

    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Ubicación no encontrada en WMS', 'not_found', true);
    END IF;

    RETURN jsonb_build_object('ok', true, 'location', to_jsonb(v_row));
  END IF;

  -- ACCIÓN: UPDATE
  IF v_action = 'update' THEN
    IF p_id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Se requiere el ID de la ubicación para editar');
    END IF;
    IF v_zona IS NULL OR v_espacio IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Zona y Espacio son obligatorios');
    END IF;

    UPDATE public.product_locations
    SET
      warehouse_id = COALESCE(v_wh_id, warehouse_id),
      bodega_nombre = COALESCE(v_wh_name, bodega_nombre),
      zona = v_zona,
      espacio = v_espacio,
      posicion = v_posicion,
      box_status = v_status,
      is_zero_stock = (v_status = 'inactiva'),
      status_updated_by = v_operator,
      status_updated_at = timezone('utc'::text, now()),
      updated_at = timezone('utc'::text, now())
    WHERE id = p_id
    RETURNING * INTO v_row;

    IF NOT FOUND THEN
      -- Si por alguna razón no existía en WMS pero sí en Picker, hacer insert limpio si viene SKU
      IF v_sku <> '' AND v_wh_name IS NOT NULL THEN
        v_action := 'create';
      ELSE
        RETURN jsonb_build_object('ok', false, 'error', 'Ubicación no encontrada en WMS');
      END IF;
    ELSE
      RETURN jsonb_build_object('ok', true, 'location', to_jsonb(v_row));
    END IF;
  END IF;

  -- ACCIÓN: CREATE (o fallback de update cuando no existía en WMS)
  IF v_action = 'create' THEN
    IF v_sku = '' OR v_zona IS NULL OR v_espacio IS NULL OR v_wh_name IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'error', 'SKU, Bodega, Zona y Espacio son obligatorios');
    END IF;

    -- Buscar product_id y comercio canónico en catálogo de WMS
    SELECT p.id, COALESCE(v_comercio, p.comercio)
    INTO v_prod_id, v_comercio
    FROM public.products p
    WHERE UPPER(TRIM(COALESCE(p.sku, ''))) = v_sku
      AND (v_comercio IS NULL OR LOWER(TRIM(COALESCE(p.comercio, ''))) = LOWER(v_comercio))
      AND COALESCE(p.status, 'active') <> 'archived'
    ORDER BY
      CASE WHEN v_comercio IS NOT NULL AND LOWER(TRIM(COALESCE(p.comercio, ''))) = LOWER(v_comercio) THEN 0 ELSE 1 END,
      p.created_at DESC
    LIMIT 1;

    -- Fallback sin filtro de comercio si no hubo coincidencia exacta
    IF v_prod_id IS NULL AND v_comercio IS NOT NULL THEN
      SELECT p.id INTO v_prod_id
      FROM public.products p
      WHERE UPPER(TRIM(COALESCE(p.sku, ''))) = v_sku
        AND COALESCE(p.status, 'active') <> 'archived'
      ORDER BY p.created_at DESC
      LIMIT 1;
    END IF;

    v_target_id := COALESCE(p_id, gen_random_uuid());

    INSERT INTO public.product_locations (
      id,
      product_id,
      sku,
      comercio,
      warehouse_id,
      bodega_nombre,
      zona,
      espacio,
      posicion,
      stock,
      is_zero_stock,
      box_status,
      status_updated_by,
      status_updated_at,
      created_at,
      updated_at
    ) VALUES (
      v_target_id,
      v_prod_id,
      v_sku,
      COALESCE(v_comercio, ''),
      v_wh_id,
      v_wh_name,
      v_zona,
      v_espacio,
      v_posicion,
      1,
      (v_status = 'inactiva'),
      v_status,
      v_operator,
      timezone('utc'::text, now()),
      timezone('utc'::text, now()),
      timezone('utc'::text, now())
    )
    ON CONFLICT (id) DO UPDATE SET
      warehouse_id = EXCLUDED.warehouse_id,
      bodega_nombre = EXCLUDED.bodega_nombre,
      zona = EXCLUDED.zona,
      espacio = EXCLUDED.espacio,
      posicion = EXCLUDED.posicion,
      box_status = EXCLUDED.box_status,
      is_zero_stock = EXCLUDED.is_zero_stock,
      status_updated_by = EXCLUDED.status_updated_by,
      status_updated_at = EXCLUDED.status_updated_at,
      updated_at = timezone('utc'::text, now())
    RETURNING * INTO v_row;

    RETURN jsonb_build_object('ok', true, 'location', to_jsonb(v_row));
  END IF;

  RETURN jsonb_build_object('ok', false, 'error', 'Operación no procesada');
END;
$$;

GRANT EXECUTE ON FUNCTION public.picker_manage_product_location(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT)
  TO anon, authenticated, service_role;

-- 3. RPC SECURITY DEFINER para sugerencias de Zonas / Espacios / Posiciones y Bodegas en Picker
CREATE OR REPLACE FUNCTION public.picker_get_location_suggestions(
  p_bodega_nombre TEXT DEFAULT NULL,
  p_comercio TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_bodega_kw TEXT := NULL;
  v_zonas JSONB;
  v_espacios JSONB;
  v_posiciones JSONB;
  v_warehouses JSONB;
BEGIN
  IF NULLIF(TRIM(COALESCE(p_bodega_nombre, '')), '') IS NOT NULL THEN
    IF LOWER(p_bodega_nombre) LIKE '%ñuñoa%' OR LOWER(p_bodega_nombre) LIKE '%nunoa%' THEN
      v_bodega_kw := 'uñoa';
    ELSIF LOWER(p_bodega_nombre) LIKE '%reina%' THEN
      v_bodega_kw := 'reina';
    ELSIF LOWER(p_bodega_nombre) LIKE '%recoleta%' THEN
      v_bodega_kw := 'recoleta';
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(DISTINCT z ORDER BY z), '[]'::jsonb) INTO v_zonas
  FROM (
    SELECT TRIM(zona) AS z
    FROM public.product_locations
    WHERE NULLIF(TRIM(zona), '') IS NOT NULL
      AND (v_bodega_kw IS NULL OR LOWER(COALESCE(bodega_nombre, '')) LIKE '%' || v_bodega_kw || '%')
    LIMIT 400
  ) sub;

  SELECT COALESCE(jsonb_agg(DISTINCT e ORDER BY e), '[]'::jsonb) INTO v_espacios
  FROM (
    SELECT TRIM(espacio) AS e
    FROM public.product_locations
    WHERE NULLIF(TRIM(espacio), '') IS NOT NULL
      AND (v_bodega_kw IS NULL OR LOWER(COALESCE(bodega_nombre, '')) LIKE '%' || v_bodega_kw || '%')
    LIMIT 400
  ) sub;

  SELECT COALESCE(jsonb_agg(DISTINCT p ORDER BY p), '[]'::jsonb) INTO v_posiciones
  FROM (
    SELECT TRIM(posicion) AS p
    FROM public.product_locations
    WHERE NULLIF(TRIM(posicion), '') IS NOT NULL
      AND (v_bodega_kw IS NULL OR LOWER(COALESCE(bodega_nombre, '')) LIKE '%' || v_bodega_kw || '%')
      AND (NULLIF(TRIM(COALESCE(p_comercio, '')), '') IS NULL OR LOWER(TRIM(COALESCE(comercio, ''))) = LOWER(TRIM(p_comercio)))
    LIMIT 500
  ) sub;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'comuna', w.comuna) ORDER BY w.name), '[]'::jsonb)
  INTO v_warehouses
  FROM public.warehouses w
  WHERE w.id <> 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09'::uuid;

  RETURN jsonb_build_object(
    'ok', true,
    'zonas', v_zonas,
    'espacios', v_espacios,
    'posiciones', v_posiciones,
    'warehouses', v_warehouses
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.picker_get_location_suggestions(TEXT, TEXT)
  TO anon, authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
