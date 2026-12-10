-- =========================================================================================
-- PICKER SYSTEM - MIGRACIÓN: ALERTAS EN TERRENO (SIN STOCK VERIFICADO / INCIDENCIA SKU)
-- Agrega columnas de alerta en terreno en active_orders y archived_orders,
-- y actualiza la función trigger archive_deleted_order() preservando todas las columnas.
-- Fecha: 2026-12-09
-- =========================================================================================

ALTER TABLE public.active_orders
  ADD COLUMN IF NOT EXISTS has_field_alert BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS field_alert_status TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS field_alert_type TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS field_alert_data JSONB DEFAULT NULL;

ALTER TABLE public.archived_orders
  ADD COLUMN IF NOT EXISTS has_field_alert BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS field_alert_status TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS field_alert_type TEXT DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS field_alert_data JSONB DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_active_orders_field_alert
  ON public.active_orders (sucursal, has_field_alert, field_alert_status)
  WHERE has_field_alert = TRUE;

CREATE OR REPLACE FUNCTION public.archive_deleted_order()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.archived_orders (
        id, created_at, sucursal, order_number, agenda, quantity, sku, name, color, color_bg, color_text, talla, manga, cuello,
        client_name, tracking, operator, totu, sheet_status, observation, fecha,
        contact_data_q, contact_data_r, contact_data_s, contact_data_t, contact_data_u, extra_col_v, comercio, created_by, edited, scanned_label,
        platform, platform_logo, shipping_method, payment_status, coverage, order_tags, order_sla,
        is_priority, priority_reason, priority_at, priority_by,
        has_field_alert, field_alert_status, field_alert_type, field_alert_data
    )
    VALUES (
        OLD.id, OLD.created_at, OLD.sucursal, OLD.order_number, OLD.agenda, OLD.quantity, OLD.sku, OLD.name, OLD.color, OLD.color_bg, OLD.color_text, OLD.talla, OLD.manga, OLD.cuello,
        OLD.client_name, OLD.tracking, OLD.operator, OLD.totu, OLD.sheet_status, OLD.observation, OLD.fecha,
        OLD.contact_data_q, OLD.contact_data_r, OLD.contact_data_s, OLD.contact_data_t, OLD.contact_data_u, OLD.extra_col_v, OLD.comercio, OLD.created_by, OLD.edited, OLD.scanned_label,
        OLD.platform, OLD.platform_logo, OLD.shipping_method, OLD.payment_status, OLD.coverage, OLD.order_tags, OLD.order_sla,
        COALESCE(OLD.is_priority, FALSE), OLD.priority_reason, OLD.priority_at, OLD.priority_by,
        COALESCE(OLD.has_field_alert, FALSE), OLD.field_alert_status, OLD.field_alert_type, OLD.field_alert_data
    );
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

NOTIFY pgrst, 'reload schema';
