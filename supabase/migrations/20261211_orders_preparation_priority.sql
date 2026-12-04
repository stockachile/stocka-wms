-- =========================================================================================
-- WMS STOCKA - MIGRACIÓN: PRIORIDAD DE PREPARACIÓN EN TORRE DE CONTROL -> SISTEMA PICKER
-- Permite marcar pedidos desde Torre de Control con prioridad de preparación para que
-- aparezcan en una lista destacada de atención inmediata en el Sistema Picker (Desktop y Mobile).
-- Fecha: 2026-12-04
-- =========================================================================================

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS preparation_priority BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS preparation_priority_reason TEXT,
  ADD COLUMN IF NOT EXISTS preparation_priority_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS preparation_priority_by TEXT;

COMMENT ON COLUMN public.orders.preparation_priority IS
  'Indica si el pedido tiene prioridad de preparación asignada desde Torre de Control para destacarlo en la lista urgente del Sistema Picker.';

COMMENT ON COLUMN public.orders.preparation_priority_reason IS
  'Motivo o instrucción operativa opcional registrada al activar la prioridad de preparación.';

COMMENT ON COLUMN public.orders.preparation_priority_at IS
  'Fecha y hora en que se activó la prioridad de preparación en Torre de Control.';

COMMENT ON COLUMN public.orders.preparation_priority_by IS
  'Correo o identificador del administrador que asignó la prioridad de preparación.';

CREATE INDEX IF NOT EXISTS idx_orders_preparation_priority
  ON public.orders (estado_wms, preparation_priority_at ASC NULLS LAST)
  WHERE preparation_priority = TRUE;

NOTIFY pgrst, 'reload schema';
