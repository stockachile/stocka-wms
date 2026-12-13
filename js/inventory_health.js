import supabase from './supabase.js';

// ============================================================================
// WMS STOCKA — CENTRO DE SALUD DE INVENTARIO & DOBLE CHECK KARDEX (v2.0)
//
// Integra en una sola consola administrativa (vista completa + modal rápido):
//  1. Descuadres en Terreno reportados en vivo desde el Sistema Picker (solo Admin)
//     con snapshot inmutable, auto-diagnóstico cruzado y acciones en 1 clic.
//  2. Déficits internos por bodega 0 (-N).
//  3. Desacople Kardex ↔ Inventario (por bodega y doble check global).
//  4. Reservas en mesa > Físico (reservas huérfanas).
//  5. Pedidos abiertos con descalce Sucursal de Pickeo ≠ Bodega de ítems.
// ============================================================================

const DISCREPANCY_TYPE_META = {
  vacio_cero: { label: 'Vacío (0 físico)', icon: 'ri-inbox-unarchive-line', color: '#dc2626', bg: 'rgba(220,38,38,0.12)', border: 'rgba(220,38,38,0.35)' },
  menor_al_sistema: { label: 'Menor al sistema', icon: 'ri-arrow-down-circle-line', color: '#ea580c', bg: 'rgba(234,88,12,0.12)', border: 'rgba(234,88,12,0.35)' },
  mayor_al_sistema: { label: 'Sobrante en terreno', icon: 'ri-arrow-up-circle-line', color: '#2563eb', bg: 'rgba(37,99,235,0.12)', border: 'rgba(37,99,235,0.35)' },
  ubicacion_mezclada: { label: 'Ubicación mezclada / errónea', icon: 'ri-map-pin-line', color: '#7c3aed', bg: 'rgba(124,58,237,0.12)', border: 'rgba(124,58,237,0.35)' },
  danado_merma: { label: 'Dañado / merma', icon: 'ri-error-warning-line', color: '#be123c', bg: 'rgba(190,18,60,0.12)', border: 'rgba(190,18,60,0.35)' },
  otro: { label: 'Otro descuadre', icon: 'ri-alert-line', color: '#64748b', bg: 'rgba(100,116,139,0.12)', border: 'rgba(100,116,139,0.35)' }
};

const ESTIMATE_LABELS = {
  menos_de_5: 'Quedan menos de 5 u.',
  mucho_menos: 'Mucho menos de lo informado',
  pocas_unidades: 'Pocas unidades visibles',
  mucho_mas: 'Bastante más de lo informado',
  no_contado: 'No alcanzado a contar exacto'
};

const SEVERITY_META = {
  critico: { label: 'CRÍTICO', color: '#ffffff', bg: '#dc2626', border: '#b91c1c' },
  alto: { label: 'ALTO', color: '#9a3412', bg: 'rgba(249,115,22,0.18)', border: 'rgba(234,88,12,0.45)' },
  medio: { label: 'MEDIO', color: '#92400e', bg: 'rgba(245,158,11,0.16)', border: 'rgba(217,119,6,0.4)' },
  bajo: { label: 'BAJO', color: '#475569', bg: 'rgba(100,116,139,0.14)', border: 'rgba(100,116,139,0.32)' }
};

const STATUS_META = {
  abierta: { label: 'Abierta', color: '#dc2626', bg: 'rgba(239,68,68,0.12)', border: 'rgba(239,68,68,0.35)' },
  en_revision: { label: 'En Revisión', color: '#2563eb', bg: 'rgba(37,99,235,0.12)', border: 'rgba(37,99,235,0.35)' },
  en_conteo: { label: 'En Conteo Cíclico', color: '#7c3aed', bg: 'rgba(124,58,237,0.12)', border: 'rgba(124,58,237,0.35)' },
  resuelta: { label: 'Resuelta', color: '#059669', bg: 'rgba(16,185,129,0.12)', border: 'rgba(16,185,129,0.35)' },
  descartada: { label: 'Descartada', color: '#64748b', bg: 'rgba(100,116,139,0.12)', border: 'rgba(100,116,139,0.35)' }
};

const RESOLUTION_OPTIONS = [
  { value: 'ajuste_kardex', label: 'Ajuste de stock aplicado en Kardex' },
  { value: 'traslado_bodega', label: 'Traslado entre bodegas regularizado' },
  { value: 'conteo_ciclico', label: 'Cuadrado tras Conteo Cíclico' },
  { value: 'ubicacion_corregida', label: 'Ubicación física / consolidación corregida' },
  { value: 'reconciliacion_kardex', label: 'Reconciliación Kardex ↔ Inventario aplicada' },
  { value: 'otro', label: 'Otra regularización' }
];

const DISCARD_OPTIONS = [
  { value: 'falso_positivo_otra_ubicacion', label: 'Stock estaba en otra ubicación de la bodega' },
  { value: 'falso_positivo_en_mesa', label: 'Unidades ya estaban en mesa de armado / preparación' },
  { value: 'falso_positivo_reposicion', label: 'Ya se regularizó con ingreso / traslado posterior' },
  { value: 'falso_positivo_lectura', label: 'Error de lectura / conteo del operario' },
  { value: 'otro', label: 'Otro motivo de descarte' }
];

let _invHealthRealtimeChannel = null;
let _activeFullPageReloadFn = null;
let _activeModalReloadFn = null;

function escHtml(v) {
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(v);
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDateShort(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleString('es-CL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (_) {
    return '-';
  }
}

function fmtRelativeEs(iso) {
  if (!iso) return '-';
  const ms = Date.now() - new Date(iso).getTime();
  if (isNaN(ms) || ms < 0) return 'ahora';
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'hace instantes';
  if (mins < 60) return `hace ${mins} min`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `hace ${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `hace ${days}d`;
}

function injectInventoryHealthStyles() {
  if (document.getElementById('wms-inv-health-styles')) return;
  const style = document.createElement('style');
  style.id = 'wms-inv-health-styles';
  style.textContent = `
    .ih-shell {
      display: flex;
      flex-direction: column;
      gap: 1rem;
      color: var(--color-text-main);
    }
    .ih-header-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.85rem;
      padding: 1rem 1.25rem;
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-radius: 12px;
      box-shadow: var(--shadow-sm);
    }
    .ih-filter-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.6rem;
      padding: 0.75rem 1rem;
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-radius: 10px;
    }
    .ih-filter-group {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    .ih-select, .ih-input {
      height: 34px;
      padding: 0 0.65rem;
      border: 1px solid var(--color-border);
      border-radius: 7px;
      background: var(--color-bg);
      color: var(--color-text-main);
      font-size: 0.8rem;
      font-weight: 500;
    }
    .ih-kpi-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 0.65rem;
    }
    @media (max-width: 1120px) {
      .ih-kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }
    @media (max-width: 680px) {
      .ih-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .ih-kpi-tab {
      padding: 0.72rem 0.85rem;
      border-radius: 10px;
      border: 1px solid var(--color-border);
      background: var(--color-surface);
      cursor: pointer;
      text-align: left;
      transition: all 0.15s ease;
      display: flex;
      flex-direction: column;
      gap: 0.25rem;
      position: relative;
    }
    .ih-kpi-tab:hover {
      border-color: var(--color-primary);
      transform: translateY(-1px);
    }
    .ih-kpi-tab.is-active {
      border: 2px solid var(--color-primary);
      background: rgba(79, 70, 229, 0.07);
      box-shadow: 0 4px 12px rgba(79, 70, 229, 0.1);
    }
    .ih-kpi-label {
      font-size: 0.69rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      font-weight: 800;
      color: var(--color-text-muted);
      display: flex;
      align-items: center;
      gap: 0.3rem;
    }
    .ih-kpi-val {
      font-size: 1.32rem;
      font-weight: 800;
      line-height: 1.15;
      display: flex;
      align-items: baseline;
      gap: 0.35rem;
      flex-wrap: wrap;
    }
    .ih-kpi-sub {
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--color-text-muted);
    }
    .ih-disc-list {
      display: flex;
      flex-direction: column;
      gap: 0.7rem;
    }
    .ih-disc-card {
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-left: 4px solid #64748b;
      border-radius: 10px;
      padding: 0.85rem 1rem;
      display: flex;
      flex-direction: column;
      gap: 0.65rem;
      transition: box-shadow 0.15s ease;
    }
    .ih-disc-card:hover {
      box-shadow: var(--shadow-md);
    }
    .ih-disc-card.sev-critico { border-left-color: #dc2626; }
    .ih-disc-card.sev-alto { border-left-color: #ea580c; }
    .ih-disc-card.sev-medio { border-left-color: #d97706; }
    .ih-disc-card.sev-bajo { border-left-color: #64748b; }
    .ih-disc-card.is-closed { opacity: 0.82; border-left-color: #10b981; }

    .ih-disc-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 0.75rem;
      flex-wrap: wrap;
    }
    .ih-disc-metrics-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0.55rem;
    }
    @media (max-width: 900px) {
      .ih-disc-metrics-grid { grid-template-columns: 1fr; }
    }
    .ih-metric-box {
      background: var(--color-bg);
      border: 1px solid var(--color-border);
      border-radius: 8px;
      padding: 0.52rem 0.68rem;
      font-size: 0.77rem;
      line-height: 1.4;
    }
    .ih-metric-box-title {
      font-size: 0.67rem;
      font-weight: 800;
      text-transform: uppercase;
      color: var(--color-text-muted);
      margin-bottom: 0.25rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.35rem;
    }
    .ih-hints-row {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.38rem;
    }
    .ih-hint-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.16rem 0.52rem;
      border-radius: 999px;
      font-size: 0.71rem;
      font-weight: 700;
      border: 1px solid transparent;
    }
    .ih-hint-chip.tone-danger { background: rgba(220,38,38,0.11); color: #dc2626; border-color: rgba(220,38,38,0.3); }
    .ih-hint-chip.tone-warning { background: rgba(217,119,6,0.12); color: #b45309; border-color: rgba(217,119,6,0.35); }
    .ih-hint-chip.tone-info { background: rgba(2,132,199,0.11); color: #0284c7; border-color: rgba(2,132,199,0.3); }
    .ih-hint-chip.tone-neutral { background: rgba(100,116,139,0.11); color: var(--color-text-muted); border-color: var(--color-border); }

    .ih-actions-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.45rem;
      padding-top: 0.5rem;
      border-top: 1px dashed var(--color-border);
    }
    .ih-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.28rem;
      padding: 0.3rem 0.62rem;
      border-radius: 6px;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
      border: 1px solid var(--color-border);
      background: var(--color-bg);
      color: var(--color-text-main);
      transition: all 0.14s ease;
      white-space: nowrap;
    }
    .ih-btn:hover { filter: brightness(0.96); border-color: var(--color-primary); }
    .ih-btn--primary { background: rgba(79,70,229,0.1); border-color: #6366f1; color: #4f46e5; }
    .ih-btn--purple { background: rgba(124,58,237,0.1); border-color: #8b5cf6; color: #7c3aed; }
    .ih-btn--amber { background: rgba(245,158,11,0.12); border-color: #d97706; color: #b45309; }
    .ih-btn--sky { background: rgba(14,165,233,0.12); border-color: #0284c7; color: #0284c7; }
    .ih-btn--emerald { background: rgba(16,185,129,0.12); border-color: #059669; color: #059669; }
    .ih-btn--solid { background: #4f46e5; border-color: #4f46e5; color: #ffffff; }
    .ih-btn--solid:hover { background: #4338ca; color: #ffffff; }

    .ih-pill {
      display: inline-flex;
      align-items: center;
      gap: 0.22rem;
      padding: 0.12rem 0.5rem;
      border-radius: 999px;
      font-size: 0.69rem;
      font-weight: 800;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .ih-sub-pill-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.65rem;
    }
    .ih-seg-btn {
      padding: 0.3rem 0.68rem;
      border-radius: 7px;
      font-size: 0.76rem;
      font-weight: 700;
      border: 1px solid var(--color-border);
      background: var(--color-bg);
      color: var(--color-text-main);
      cursor: pointer;
    }
    .ih-seg-btn.is-active {
      background: var(--color-primary);
      border-color: var(--color-primary);
      color: #ffffff;
    }
    .ih-table-wrap {
      overflow: auto;
      border: 1px solid var(--color-border);
      border-radius: 10px;
      background: var(--color-surface);
    }
    .ih-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.8rem;
    }
    .ih-table thead {
      position: sticky;
      top: 0;
      background: var(--color-bg-alt);
      z-index: 1;
    }
    .ih-table th {
      padding: 0.58rem 0.65rem;
      text-align: left;
      color: var(--color-text-muted);
      border-bottom: 1px solid var(--color-border);
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .ih-table td {
      padding: 0.52rem 0.65rem;
      border-bottom: 1px solid var(--color-border);
    }
  `;
  document.head.appendChild(style);
}

export function formatAdminStockWithDeficit(quantity, deficit, options = {}) {
  const qty = Number(quantity) || 0;
  const def = Math.max(0, Number(deficit) || 0);
  const compact = options.compact === true;
  if (def <= 0) {
    return String(qty);
  }
  const badgeStyle = compact
    ? 'display:inline-flex;align-items:center;gap:2px;margin-left:3px;padding:0 5px;border-radius:999px;background:rgba(239,68,68,0.14);color:#dc2626;border:1px solid rgba(239,68,68,0.35);font-size:0.7rem;font-weight:800;line-height:1.35;'
    : 'display:inline-flex;align-items:center;gap:2px;margin-left:4px;padding:1px 6px;border-radius:999px;background:rgba(239,68,68,0.14);color:#dc2626;border:1px solid rgba(239,68,68,0.4);font-size:0.74rem;font-weight:800;line-height:1.35;cursor:help;';
  const title = `Déficit interno (-${def}): salida física sin stock en esta bodega. Revisar traslado faltante o bodega de descuento.`;
  return `${qty}<span class="badge-inv-deficit" style="${badgeStyle}" title="${escHtml(title)}">(-${def})</span>`;
}

function calcSummaryIssuesTotal(s) {
  if (!s) return 0;
  return (
    (Number(s.open_discrepancies) || 0) +
    (Number(s.deficit_rows) || 0) +
    (Number(s.kardex_desync_rows) || 0) +
    (Number(s.orphan_reservations) || 0) +
    (Number(s.open_wh_mismatches) || 0)
  );
}

export async function refreshAdminInventoryHealthBadge(commerce = null) {
  const btn = document.getElementById('btn-admin-inventory-health-check');
  const badge = document.getElementById('badge-admin-inv-health-count');
  if (!btn || !badge) return;

  try {
    const { data, error } = await supabase.rpc('get_inventory_health_summary', {
      p_comercio: commerce || null,
      p_include_central: false
    });
    if (error || !data?.summary) return;

    const s = data.summary;
    const totalIssues = calcSummaryIssuesTotal(s);

    if (totalIssues > 0) {
      badge.textContent = totalIssues > 99 ? '99+' : String(totalIssues);
      badge.style.display = 'inline-flex';
      btn.style.borderColor = '#dc2626';
      btn.style.color = '#dc2626';
      btn.style.background = 'rgba(239, 68, 68, 0.08)';
      btn.title = `Salud de Inventario: ${s.open_discrepancies || 0} descuadres terreno, ${s.deficit_rows || 0} déficits 0(-N), ${s.kardex_desync_rows || 0} desacoples Kardex, ${s.orphan_reservations || 0} reservas sin stock, ${s.open_wh_mismatches || 0} pedidos descalzados`;
    } else {
      badge.style.display = 'none';
      btn.style.borderColor = '#10b981';
      btn.style.color = '#059669';
      btn.style.background = 'rgba(16, 185, 129, 0.07)';
      btn.title = 'Inventario 100% cuadrado con Kardex, sin déficits ni descuadres en terreno';
    }
  } catch (err) {
    console.warn('[InventoryHealth] Error actualizando badge de comercio:', err?.message || err);
  }
}

export async function refreshGlobalInventoryHealthSidebarBadge() {
  const sidebarBadge = document.getElementById('badge-inventory-health-admin');
  if (!sidebarBadge) return;

  try {
    const { data, error } = await supabase.rpc('get_inventory_health_summary', {
      p_comercio: null,
      p_include_central: false
    });
    if (error || !data?.summary) return;

    const s = data.summary;
    const totalIssues = calcSummaryIssuesTotal(s);
    const openDisc = Number(s.open_discrepancies) || 0;
    const critDisc = Number(s.critical_discrepancies) || 0;

    if (totalIssues > 0) {
      sidebarBadge.textContent = totalIssues > 99 ? '99+' : String(totalIssues);
      sidebarBadge.style.display = 'inline-flex';
      sidebarBadge.style.backgroundColor = (critDisc > 0 || openDisc > 0 || (s.deficit_rows || 0) > 0) ? '#dc2626' : '#d97706';
      sidebarBadge.title = `${openDisc} descuadres terreno (${critDisc} críticos) · ${s.deficit_rows || 0} déficits · ${s.kardex_desync_rows || 0} desacoples Kardex`;
    } else {
      sidebarBadge.style.display = 'none';
    }

    if (typeof window.updateSidebarFlyoutGroupBadges === 'function') {
      try { window.updateSidebarFlyoutGroupBadges(); } catch (_) {}
    }
  } catch (err) {
    console.warn('[InventoryHealth] Error actualizando badge global sidebar:', err?.message || err);
  }
}

export function initInventoryHealthRealtime() {
  if (_invHealthRealtimeChannel) return;
  if (!supabase || typeof supabase.channel !== 'function') return;

  try {
    _invHealthRealtimeChannel = supabase
      .channel('admin_inventory_discrepancy_reports_live')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'inventory_discrepancy_reports' },
        (payload) => {
          refreshGlobalInventoryHealthSidebarBadge();
          if (window.activeAdminInventoryCommerce) {
            refreshAdminInventoryHealthBadge(window.activeAdminInventoryCommerce);
          }

          if (payload?.eventType === 'INSERT' && payload?.new) {
            const row = payload.new;
            const isCrit = row.severity === 'critico';
            if (typeof window.showToast === 'function') {
              window.showToast(
                `${isCrit ? '🩺 CRÍTICO' : '⚑ Descuadre'}: ${row.sku} (${row.comercio} · ${row.warehouse_name || 'Bodega'}) reportado por ${row.reported_by || 'Picker'}`,
                isCrit ? 'error' : 'warning'
              );
            }
          }

          if (typeof _activeFullPageReloadFn === 'function' && document.getElementById('inv-health-full-root')) {
            _activeFullPageReloadFn();
          }
          if (typeof _activeModalReloadFn === 'function' && document.getElementById('inv-health-modal-root')) {
            _activeModalReloadFn();
          }
        }
      )
      .subscribe();
  } catch (err) {
    console.warn('[InventoryHealth] No se pudo suscribir a Realtime:', err?.message || err);
  }
}

async function fetchFilterCatalogs() {
  let comercios = [];
  let warehouses = Array.isArray(window.allWarehousesList) ? [...window.allWarehousesList] : [];

  try {
    const [comRes, whRes] = await Promise.all([
      supabase
        .from('comercios_adicional_config')
        .select('comercio')
        .eq('inventario_seguimiento', true)
        .neq('activo', false)
        .order('comercio'),
      warehouses.length > 0
        ? Promise.resolve({ data: warehouses })
        : supabase.from('warehouses').select('id, name').order('name')
    ]);
    if (Array.isArray(comRes?.data)) {
      comercios = comRes.data.map(r => r.comercio).filter(Boolean);
    }
    if (Array.isArray(whRes?.data)) {
      warehouses = whRes.data.filter(w => w && w.id && w.id !== 'ae3ee613-0c36-4ee7-8d7d-2a3ec49dfe09');
    }
  } catch (e) {
    console.warn('[InventoryHealth] Error cargando catálogos de filtro:', e);
  }
  return { comercios, warehouses };
}

function buildObservedSummaryHtml(rep) {
  const typeMeta = DISCREPANCY_TYPE_META[rep.discrepancy_type] || DISCREPANCY_TYPE_META.otro;
  let observedText = '';
  if (rep.observed_mode === 'exact' && rep.observed_qty !== null && rep.observed_qty !== undefined) {
    observedText = `<strong style="font-size:0.96rem;color:${typeMeta.color};">${rep.observed_qty} u.</strong> <span style="opacity:0.75;">(conteo terreno)</span>`;
  } else {
    const estLabel = ESTIMATE_LABELS[rep.observed_estimate] || rep.observed_estimate || 'Estimación rápida';
    observedText = `<strong style="color:${typeMeta.color};">${escHtml(estLabel)}</strong>`;
  }

  let deltaPill = '';
  if (rep.estimated_delta !== null && rep.estimated_delta !== undefined) {
    const d = Number(rep.estimated_delta);
    const dColor = d < 0 ? '#dc2626' : (d > 0 ? '#2563eb' : '#059669');
    deltaPill = `<span style="margin-left:6px;padding:1px 6px;border-radius:99px;font-size:0.7rem;font-weight:800;background:${d < 0 ? 'rgba(220,38,38,0.12)' : 'rgba(37,99,235,0.12)'};color:${dColor};">${d > 0 ? '+' : ''}${d} vs estante</span>`;
  }

  return `${observedText}${deltaPill}`;
}

function openConfirmationsHistoryModal(rep) {
  if (typeof Swal === 'undefined') return;
  const confs = Array.isArray(rep.confirmations) ? [...rep.confirmations].reverse() : [];
  const adminNotes = Array.isArray(rep.admin_notes) ? [...rep.admin_notes].reverse() : [];

  const confHtml = confs.length > 0
    ? confs.map(c => {
        const tm = DISCREPANCY_TYPE_META[c.discrepancy_type] || DISCREPANCY_TYPE_META.otro;
        const obs = c.observed_mode === 'exact' && c.observed_qty !== null && c.observed_qty !== undefined
          ? `Contó <strong>${c.observed_qty} u.</strong>`
          : `Estimó: <strong>${escHtml(ESTIMATE_LABELS[c.observed_estimate] || c.observed_estimate || tm.label)}</strong>`;
        return `
          <div style="padding:0.55rem 0.7rem;border-radius:8px;border:1px solid var(--color-border);border-left:3.5px solid ${tm.color};background:var(--color-bg);margin-bottom:0.45rem;font-size:0.8rem;">
            <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.2rem;">
              <strong><i class="ri-user-line"></i> ${escHtml(c.operator || 'Operario')}</strong>
              <span style="font-size:0.72rem;color:var(--color-text-muted);">${fmtDateShort(c.reported_at)}${c.order_number ? ` · Pedido #${escHtml(c.order_number)}` : ''}</span>
            </div>
            <div>${tm.label} — ${obs} <span style="color:var(--color-text-muted);font-size:0.74rem;">(WMS en ese instante: ${c.snap_available ?? '-'} disp. / ${c.snap_shelf_expected_min ?? '-'} est.)</span></div>
            ${c.note ? `<div style="margin-top:0.25rem;color:var(--color-text-muted);font-style:italic;">"${escHtml(c.note)}"</div>` : ''}
          </div>
        `;
      }).join('')
    : '<p style="color:var(--color-text-muted);font-size:0.82rem;">Sin confirmaciones adicionales.</p>';

  const adminHtml = adminNotes.length > 0
    ? `<div style="margin-top:0.8rem;font-weight:800;font-size:0.78rem;text-transform:uppercase;color:var(--color-text-muted);margin-bottom:0.4rem;">Bitácora de gestión Admin</div>` +
      adminNotes.map(n => `
        <div style="padding:0.5rem 0.65rem;border-radius:8px;border:1px solid var(--color-border);border-left:3.5px solid #4f46e5;background:var(--color-surface);margin-bottom:0.4rem;font-size:0.78rem;">
          <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap;">
            <strong>${escHtml(n.actor || 'Admin')}</strong>
            <span style="font-size:0.72rem;color:var(--color-text-muted);">${fmtDateShort(n.at)}</span>
          </div>
          <div>${escHtml(n.from_status || '')} → <strong>${escHtml(n.to_status || '')}</strong>${n.resolution_type ? ` (${escHtml(n.resolution_type)})` : ''}</div>
          ${n.note ? `<div style="margin-top:0.2rem;color:var(--color-text-muted);">${escHtml(n.note)}</div>` : ''}
        </div>
      `).join('')
    : '';

  Swal.fire({
    title: `Historial · ${escHtml(rep.sku)} (${escHtml(rep.eff_warehouse_name || rep.warehouse_name || 'Bodega')})`,
    width: '640px',
    html: `
      <div style="text-align:left;max-height:430px;overflow-y:auto;">
        <div style="font-weight:800;font-size:0.78rem;text-transform:uppercase;color:var(--color-text-muted);margin-bottom:0.4rem;">
          Reportes desde Terreno (${confs.length})
        </div>
        ${confHtml}
        ${adminHtml}
      </div>
    `,
    confirmButtonText: 'Cerrar',
    confirmButtonColor: '#4f46e5'
  });
}

async function openManageDiscrepancyModal(rep, onSaved) {
  if (typeof Swal === 'undefined') return;
  const isClosed = rep.status === 'resuelta' || rep.status === 'descartada';

  const { isConfirmed, value } = await Swal.fire({
    title: `<div style="font-size:1.05rem;display:flex;align-items:center;gap:0.45rem;"><i class="ri-stethoscope-line" style="color:#4f46e5;"></i> Gestionar Descuadre · ${escHtml(rep.sku)}</div>`,
    width: '560px',
    html: `
      <div style="text-align:left;font-size:0.84rem;display:flex;flex-direction:column;gap:0.75rem;">
        <div style="padding:0.6rem 0.75rem;border-radius:8px;background:var(--color-bg);border:1px solid var(--color-border);line-height:1.45;">
          <div><strong>${escHtml(rep.comercio)}</strong> · ${escHtml(rep.eff_warehouse_name || rep.warehouse_name || 'Bodega')}</div>
          <div style="font-size:0.78rem;color:var(--color-text-muted);">${escHtml(rep.product_name || '')}${rep.location_label ? ` · 📍 ${escHtml(rep.location_label)}` : ''}</div>
          <div style="margin-top:0.35rem;font-size:0.79rem;">
            Snapshot reporte: <strong>${rep.snap_shelf_expected_min}</strong> estante / <strong>${rep.snap_available}</strong> disp. ·
            Actual: <strong>${rep.cur_physical}</strong> fís. / <strong>${rep.cur_available}</strong> disp.
          </div>
        </div>

        <div>
          <label style="display:block;font-weight:700;margin-bottom:0.3rem;">Nuevo estado del caso:</label>
          <select id="ih-manage-status" class="swal2-input" style="margin:0;width:100%;height:38px;font-size:0.85rem;">
            ${!isClosed ? `
              <option value="en_revision" ${rep.status === 'en_revision' ? 'selected' : ''}>🔵 Marcar En Revisión</option>
              <option value="en_conteo" ${rep.status === 'en_conteo' ? 'selected' : ''}>🟣 Marcar En Conteo Cíclico</option>
              <option value="resuelta" selected>✅ Resolver (cuadrado / regularizado)</option>
              <option value="descartada">⚪ Descartar (falso positivo / sin descuadre real)</option>
            ` : `
              <option value="abierta" selected>🔴 Reabrir caso (volver a Abierta)</option>
              <option value="resuelta">✅ Mantener como Resuelta</option>
              <option value="descartada">⚪ Mantener como Descartada</option>
            `}
          </select>
        </div>

        <div id="ih-manage-reason-wrap">
          <label style="display:block;font-weight:700;margin-bottom:0.3rem;" id="ih-manage-reason-label">Motivo / Tipificación:</label>
          <select id="ih-manage-reason" class="swal2-input" style="margin:0;width:100%;height:38px;font-size:0.85rem;"></select>
        </div>

        <div>
          <label style="display:block;font-weight:700;margin-bottom:0.3rem;">Observación de auditoría:</label>
          <textarea id="ih-manage-note" class="swal2-textarea" style="margin:0;width:100%;box-sizing:border-box;min-height:76px;font-size:0.84rem;" placeholder="Ej: Se verificó en estante, había 2 cajas en altillo / Se ajustó stock en Kardex...">${escHtml(rep.resolution_note || '')}</textarea>
        </div>
      </div>
    `,
    showCancelButton: true,
    confirmButtonText: 'Guardar gestión',
    cancelButtonText: 'Cancelar',
    confirmButtonColor: '#4f46e5',
    didOpen: () => {
      const statusSel = document.getElementById('ih-manage-status');
      const reasonWrap = document.getElementById('ih-manage-reason-wrap');
      const reasonLabel = document.getElementById('ih-manage-reason-label');
      const reasonSel = document.getElementById('ih-manage-reason');

      const syncReasons = () => {
        const st = statusSel.value;
        if (st === 'resuelta') {
          reasonWrap.style.display = 'block';
          reasonLabel.textContent = 'Tipo de regularización aplicada:';
          reasonSel.innerHTML = RESOLUTION_OPTIONS.map(o => `<option value="${o.value}" ${rep.resolution_type === o.value ? 'selected' : ''}>${escHtml(o.label)}</option>`).join('');
        } else if (st === 'descartada') {
          reasonWrap.style.display = 'block';
          reasonLabel.textContent = 'Motivo del descarte (para medir precisión):';
          reasonSel.innerHTML = DISCARD_OPTIONS.map(o => `<option value="${o.value}" ${rep.resolution_type === o.value ? 'selected' : ''}>${escHtml(o.label)}</option>`).join('');
        } else {
          reasonWrap.style.display = 'none';
          reasonSel.innerHTML = '';
        }
      };

      statusSel.addEventListener('change', syncReasons);
      syncReasons();
    },
    preConfirm: () => {
      const newStatus = document.getElementById('ih-manage-status')?.value || 'resuelta';
      const resType = document.getElementById('ih-manage-reason')?.value || null;
      const note = (document.getElementById('ih-manage-note')?.value || '').trim();
      if ((newStatus === 'resuelta' || newStatus === 'descartada') && note.length < 3) {
        Swal.showValidationMessage('Ingresa una breve nota de auditoría (mínimo 3 caracteres) para cerrar el caso.');
        return false;
      }
      return { newStatus, resType, note };
    }
  });

  if (!isConfirmed || !value) return;

  const { error } = await supabase.rpc('resolve_inventory_discrepancy_report', {
    p_report_id: rep.id,
    p_new_status: value.newStatus,
    p_resolution_type: value.resType,
    p_note: value.note || null,
    p_linked_count_request_id: null,
    p_linked_movement_id: null
  });

  if (error) {
    await Swal.fire({ icon: 'error', title: 'Error al guardar', text: error.message });
    return;
  }

  if (typeof window.showToast === 'function') {
    window.showToast(`Descuadre ${rep.sku} actualizado a "${STATUS_META[value.newStatus]?.label || value.newStatus}"`, 'success');
  }
  refreshGlobalInventoryHealthSidebarBadge();
  if (typeof onSaved === 'function') await onSaved();
}

function createInventoryHealthController(rootElementId, opts = {}) {
  injectInventoryHealthStyles();

  const isModal = opts.mode === 'modal';
  const state = {
    mode: isModal ? 'modal' : 'page',
    selectedCommerce: opts.initialCommerce || '',
    selectedWarehouseId: opts.initialWarehouseId || '',
    includeCentral: false,
    activeTab: opts.initialTab || 'discrepancies',
    userPickedTab: Boolean(opts.initialTab),
    discStatusScope: 'open', // 'open' | 'resolved' | 'all'
    discSeverityFilter: 'all', // 'all' | 'critico' | 'alto' | 'medio_bajo'
    search: '',
    loading: true,
    error: null,
    healthData: null,
    discData: null,
    discMigrationMissing: false,
    comerciosCatalog: [],
    warehousesCatalog: [],
    lastUpdatedAt: null
  };

  async function loadAllData() {
    state.loading = true;
    render();

    const targetCommerce = state.selectedCommerce || null;
    const targetWhId = state.selectedWarehouseId || null;

    try {
      if (state.comerciosCatalog.length === 0 || state.warehousesCatalog.length === 0) {
        const cats = await fetchFilterCatalogs();
        state.comerciosCatalog = cats.comercios;
        state.warehousesCatalog = cats.warehouses;
      }

      const [healthRes, discRes] = await Promise.all([
        supabase.rpc('get_inventory_health_summary', {
          p_comercio: targetCommerce,
          p_include_central: state.includeCentral
        }),
        supabase.rpc('get_inventory_discrepancy_reports', {
          p_comercio: targetCommerce,
          p_status_scope: state.discStatusScope,
          p_warehouse_id: targetWhId
        })
      ]);

      state.loading = false;
      state.lastUpdatedAt = new Date().toISOString();

      if (healthRes.error) {
        state.error = healthRes.error.message || 'Error consultando salud de inventario';
        state.healthData = null;
      } else {
        state.error = null;
        state.healthData = healthRes.data;
      }

      if (discRes.error) {
        const msg = String(discRes.error.message || '');
        if (msg.includes('get_inventory_discrepancy_reports') || msg.includes('inventory_discrepancy_reports') || discRes.error.code === '42883' || discRes.error.code === 'PGRST202') {
          state.discMigrationMissing = true;
          state.discData = { counts: {}, reports: [] };
        } else {
          state.discMigrationMissing = false;
          state.discData = { counts: {}, reports: [], error: msg };
        }
      } else {
        state.discMigrationMissing = false;
        state.discData = discRes.data || { counts: {}, reports: [] };
      }

      // Selección inteligente inicial de pestaña con novedades
      if (!state.userPickedTab && state.healthData?.summary) {
        const s = state.healthData.summary;
        const openDisc = Number(state.discData?.counts?.open_total ?? s.open_discrepancies ?? 0);
        if (openDisc > 0) state.activeTab = 'discrepancies';
        else if ((s.deficit_rows || 0) > 0) state.activeTab = 'deficit';
        else if ((s.kardex_desync_rows || 0) > 0) state.activeTab = 'desync';
        else if ((s.orphan_reservations || 0) > 0) state.activeTab = 'orphan';
        else if ((s.open_wh_mismatches || 0) > 0) state.activeTab = 'mismatches';
        else state.activeTab = 'discrepancies';
      }

      refreshGlobalInventoryHealthSidebarBadge();
      if (state.selectedCommerce) {
        refreshAdminInventoryHealthBadge(state.selectedCommerce);
      }
    } catch (err) {
      state.loading = false;
      state.error = err?.message || 'Error inesperado cargando Centro de Salud';
    }

    render();
  }

  async function handleReconcile(productId, warehouseId, sku, whName, mode) {
    const modeLabel = mode === 'sync_inventory_to_kardex'
      ? 'Cuadrar Inventario al saldo exacto del Kardex'
      : 'Ajustar Kardex al Stock Físico actual (generar movimiento contable)';

    const { value: reason, isConfirmed } = await Swal.fire({
      title: `Cuadratura · ${escHtml(sku)}`,
      html: `
        <div style="text-align:left;font-size:0.86rem;line-height:1.45;">
          <p style="margin:0 0 0.5rem 0;"><strong>Acción:</strong> ${escHtml(modeLabel)}</p>
          <p style="margin:0 0 0.75rem 0;"><strong>Bodega:</strong> ${escHtml(whName)}</p>
          <label style="display:block;font-weight:700;margin-bottom:0.3rem;">Motivo de auditoría (obligatorio):</label>
          <input id="swal-reconcile-reason" class="swal2-input" style="margin:0;width:100%;box-sizing:border-box;font-size:0.86rem;" placeholder="Ej: Conteo físico verificado / Ajuste post-descalce de bodega" value="Cuadratura auditada Kardex vs Inventario">
        </div>
      `,
      showCancelButton: true,
      confirmButtonText: 'Confirmar cuadratura',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5',
      preConfirm: () => {
        const val = (document.getElementById('swal-reconcile-reason')?.value || '').trim();
        if (val.length < 4) {
          Swal.showValidationMessage('Ingresa un motivo de al menos 4 caracteres.');
          return false;
        }
        return val;
      }
    });

    if (!isConfirmed || !reason) return;

    const { data, error } = await supabase.rpc('reconcile_inventory_kardex_pair', {
      p_product_id: productId,
      p_warehouse_id: warehouseId,
      p_mode: mode,
      p_reason: reason
    });

    if (error) {
      await Swal.fire({ icon: 'error', title: 'Error al cuadrar', text: error.message });
    } else {
      await Swal.fire({
        icon: 'success',
        title: 'Cuadratura aplicada',
        text: `${sku} en ${whName}: saldo neto ${data.prev_net} → ${data.new_net} (Físico: ${data.new_qty}${data.new_deficit > 0 ? ` (-${data.new_deficit})` : ''}).`,
        timer: 2200,
        showConfirmButton: false
      });
      if (state.selectedCommerce && typeof window.refreshAdminInventoryAfterChange === 'function') {
        window.refreshAdminInventoryAfterChange(state.selectedCommerce, [productId]).catch(() => {});
      }
    }

    if (isModal) {
      return openAdminInventoryHealthModal(state.selectedCommerce || null, { initialTab: state.activeTab });
    }
    return loadAllData();
  }

  async function handleAlignOrder(orderId, orderNum, direction, targetWhName) {
    const confirmText = direction === 'items_to_sucursal'
      ? `¿Mover la bodega de los ítems del pedido ${orderNum} hacia ${targetWhName} (alineado con sucursal de pickeo)?`
      : `¿Cambiar la sucursal de pickeo del pedido ${orderNum} para que coincida con la bodega del ítem (${targetWhName})?`;

    const res = await Swal.fire({
      title: `Alinear Pedido ${escHtml(orderNum)}`,
      text: confirmText,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Sí, alinear',
      cancelButtonText: 'Cancelar',
      confirmButtonColor: '#4f46e5'
    });
    if (!res.isConfirmed) return;

    let err = null;
    if (direction === 'items_to_sucursal') {
      const rpcRes = await supabase.rpc('change_orders_stock_warehouse', {
        p_order_ids: [orderId],
        p_target_warehouse_id: null,
        p_sync_sucursal: false
      });
      err = rpcRes.error;
    } else {
      const sucName = targetWhName.toLowerCase().includes('la reina')
        ? 'Sucursal La Reina'
        : (targetWhName.toLowerCase().includes('recoleta') ? 'Sucursal Recoleta' : 'Sucursal Ñuñoa');
      const updRes = await supabase
        .from('orders')
        .update({ sucursal_pickeo: sucName })
        .eq('id', orderId);
      err = updRes.error;
    }

    if (err) {
      await Swal.fire({ icon: 'error', title: 'Error al alinear', text: err.message });
    } else {
      await Swal.fire({ icon: 'success', title: 'Pedido alineado', timer: 1500, showConfirmButton: false });
    }

    if (isModal) {
      return openAdminInventoryHealthModal(state.selectedCommerce || null, { initialTab: state.activeTab });
    }
    return loadAllData();
  }

  function renderDiscrepanciesTabHtml() {
    if (state.discMigrationMissing) {
      return `
        <div style="padding:1.6rem;border-radius:10px;border:1px dashed #f59e0b;background:rgba(245,158,11,0.08);text-align:left;line-height:1.5;">
          <div style="font-weight:800;color:#b45309;font-size:0.95rem;margin-bottom:0.35rem;">
            <i class="ri-database-2-line"></i> Falta aplicar la migración SQL del Centro de Salud en Supabase
          </div>
          <div style="font-size:0.82rem;color:var(--color-text-main);">
            Ejecuta el script <code>supabase/migrations/20261220_inventory_health_center_and_picker_live_stock.sql</code> en el SQL Editor de tu Supabase WMS para habilitar los reportes de descuadre en vivo desde el Sistema Picker.
          </div>
        </div>
      `;
    }

    const counts = state.discData?.counts || {};
    const rawReports = Array.isArray(state.discData?.reports) ? state.discData.reports : [];
    const q = (state.search || '').trim().toLowerCase();

    const filtered = rawReports.filter(rep => {
      if (state.discSeverityFilter === 'critico' && rep.severity !== 'critico') return false;
      if (state.discSeverityFilter === 'alto' && rep.severity !== 'alto') return false;
      if (state.discSeverityFilter === 'medio_bajo' && !['medio', 'bajo'].includes(rep.severity)) return false;
      if (q) {
        const blob = `${rep.sku || ''} ${rep.product_name || ''} ${rep.comercio || ''} ${rep.eff_warehouse_name || rep.warehouse_name || ''} ${rep.reported_by || ''} ${rep.source_order_number || ''} ${rep.location_label || ''} ${rep.picker_notes || ''}`.toLowerCase();
        if (!blob.includes(q)) return false;
      }
      return true;
    });

    const subBar = `
      <div class="ih-sub-pill-bar">
        <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;">
          <button type="button" class="ih-seg-btn btn-ih-disc-scope ${state.discStatusScope === 'open' ? 'is-active' : ''}" data-scope="open">
            Pendientes (${counts.open_total ?? 0})
          </button>
          <button type="button" class="ih-seg-btn btn-ih-disc-scope ${state.discStatusScope === 'resolved' ? 'is-active' : ''}" data-scope="resolved">
            Resueltos / Descartados (${(counts.resuelta_30d || 0) + (counts.descartada_30d || 0)} en 30d)
          </button>
          <button type="button" class="ih-seg-btn btn-ih-disc-scope ${state.discStatusScope === 'all' ? 'is-active' : ''}" data-scope="all">
            Todos
          </button>
        </div>
        <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;">
          <span style="font-size:0.75rem;color:var(--color-text-muted);font-weight:600;">Prioridad:</span>
          <select id="ih-disc-sev-select" class="ih-select" style="height:30px;font-size:0.76rem;">
            <option value="all" ${state.discSeverityFilter === 'all' ? 'selected' : ''}>Todas</option>
            <option value="critico" ${state.discSeverityFilter === 'critico' ? 'selected' : ''}>Solo Crítico (${counts.critico_open ?? 0})</option>
            <option value="alto" ${state.discSeverityFilter === 'alto' ? 'selected' : ''}>Solo Alto (${counts.alto_open ?? 0})</option>
            <option value="medio_bajo" ${state.discSeverityFilter === 'medio_bajo' ? 'selected' : ''}>Medio / Bajo</option>
          </select>
        </div>
      </div>
    `;

    if (filtered.length === 0) {
      return `
        ${subBar}
        <div style="padding:2.2rem 1.2rem;text-align:center;color:#059669;font-weight:600;background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;">
          <i class="ri-shield-check-line" style="font-size:1.9rem;display:block;margin-bottom:0.35rem;"></i>
          ${state.discStatusScope === 'open'
            ? 'Sin reportes de descuadre físico pendientes desde bodega en este filtro.'
            : 'No hay reportes coincidentes con los filtros aplicados.'}
        </div>
      `;
    }

    const cardsHtml = filtered.map(rep => {
      const sev = SEVERITY_META[rep.severity] || SEVERITY_META.medio;
      const st = STATUS_META[rep.status] || STATUS_META.abierta;
      const tm = DISCREPANCY_TYPE_META[rep.discrepancy_type] || DISCREPANCY_TYPE_META.otro;
      const whName = rep.eff_warehouse_name || rep.warehouse_name || 'Bodega';
      const isClosed = rep.status === 'resuelta' || rep.status === 'descartada';
      const hints = Array.isArray(rep.diagnosis_hints) ? rep.diagnosis_hints : [];
      const otherWhs = Array.isArray(rep.other_warehouses_live) ? rep.other_warehouses_live : [];
      const bestSrcWh = otherWhs.reduce((best, cur) => ((Number(cur.available) || 0) > (Number(best?.available) || -1) ? cur : best), null);
      const shelfRange = rep.snap_shelf_expected_min === rep.snap_shelf_expected_max
        ? `${rep.snap_shelf_expected_min} u.`
        : `${rep.snap_shelf_expected_min}–${rep.snap_shelf_expected_max} u.`;
      const movesSinceText = (rep.moves_since_count || 0) > 0
        ? `<span style="font-weight:700;color:${rep.moves_since_net < 0 ? '#dc2626' : '#059669'};">${rep.moves_since_net > 0 ? '+' : ''}${rep.moves_since_net} u.</span> en ${rep.moves_since_count} mov(s) desde reporte`
        : '<span style="color:var(--color-text-muted);">Sin movimientos desde el reporte</span>';

      return `
        <div class="ih-disc-card sev-${escHtml(rep.severity)} ${isClosed ? 'is-closed' : ''}">
          <div class="ih-disc-top">
            <div style="display:flex;flex-direction:column;gap:0.25rem;min-width:240px;flex:1;">
              <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;">
                <span class="ih-pill" style="background:${sev.bg};color:${sev.color};border-color:${sev.border};">${sev.label}</span>
                <span class="ih-pill" style="background:${st.bg};color:${st.color};border-color:${st.border};">${st.label}</span>
                <span class="ih-pill" style="background:${tm.bg};color:${tm.color};border-color:${tm.border};"><i class="${tm.icon}"></i> ${tm.label}</span>
                ${(rep.report_count || 1) > 1 ? `
                  <button type="button" class="ih-pill btn-ih-disc-history" data-rid="${rep.id}" style="background:rgba(79,70,229,0.12);color:#4f46e5;border-color:rgba(79,70,229,0.35);cursor:pointer;" title="Ver línea de tiempo de confirmaciones">
                    <i class="ri-group-line"></i> ×${rep.report_count} reportes
                  </button>
                ` : ''}
              </div>
              <div style="display:flex;align-items:baseline;gap:0.5rem;flex-wrap:wrap;margin-top:0.1rem;">
                <span style="font-family:monospace;font-weight:900;font-size:0.95rem;color:var(--color-text-main);">${escHtml(rep.sku)}</span>
                <span style="font-weight:700;font-size:0.86rem;color:var(--color-text-main);">${escHtml(rep.product_name || 'Producto')}</span>
              </div>
              <div style="font-size:0.75rem;color:var(--color-text-muted);display:flex;align-items:center;gap:0.55rem;flex-wrap:wrap;">
                <span><i class="ri-store-2-line"></i> <strong>${escHtml(rep.comercio)}</strong></span>
                <span><i class="ri-building-2-line"></i> <strong>${escHtml(whName)}</strong></span>
                ${rep.location_label ? `<span><i class="ri-map-pin-2-line" style="color:#0284c7;"></i> <strong>${escHtml(rep.location_label)}</strong></span>` : ''}
                ${rep.source_order_number ? `<span><i class="ri-file-list-3-line"></i> Pedido <strong>#${escHtml(String(rep.source_order_number).replace(/^#/, ''))}</strong></span>` : ''}
              </div>
            </div>

            <div style="text-align:right;font-size:0.74rem;color:var(--color-text-muted);flex-shrink:0;">
              <div><strong>${escHtml(rep.reported_by || 'Operario')}</strong></div>
              <div>${fmtRelativeEs(rep.last_reported_at)} · ${fmtDateShort(rep.last_reported_at)}</div>
            </div>
          </div>

          <div class="ih-disc-metrics-grid">
            <div class="ih-metric-box">
              <div class="ih-metric-box-title">
                <span><i class="ri-eye-line" style="color:${tm.color};"></i> Reportado en Terreno</span>
              </div>
              <div>${buildObservedSummaryHtml(rep)}</div>
              ${rep.picker_notes ? `<div style="margin-top:0.25rem;color:var(--color-text-muted);font-style:italic;">"${escHtml(rep.picker_notes)}"</div>` : ''}
            </div>

            <div class="ih-metric-box">
              <div class="ih-metric-box-title">
                <span><i class="ri-camera-line" style="color:#4f46e5;"></i> Snapshot WMS al reportar</span>
                <span style="font-weight:600;text-transform:none;">${fmtDateShort(rep.created_at)}</span>
              </div>
              <div>
                Estante esp.: <strong>${shelfRange}</strong> · Disp: <strong style="color:#059669;">${rep.snap_available}</strong> · Fís: <strong>${rep.snap_physical}</strong>${rep.snap_deficit > 0 ? ` <span style="color:#dc2626;font-weight:800;">(-${rep.snap_deficit})</span>` : ''}
              </div>
              <div style="font-size:0.73rem;color:var(--color-text-muted);margin-top:0.15rem;">
                Mesa: <strong>${rep.snap_reserved_total}</strong> (${rep.snap_picked_qty} prep · ${rep.snap_in_prep_qty} en prep) · Comp: <strong>${rep.snap_committed_qty}</strong>${rep.snap_transfer_reserved_qty > 0 ? ` · Trasl: <strong>${rep.snap_transfer_reserved_qty}</strong>` : ''}
              </div>
            </div>

            <div class="ih-metric-box">
              <div class="ih-metric-box-title">
                <span><i class="ri-pulse-line" style="color:#0284c7;"></i> Estado WMS Actual</span>
                <span>Kardex: <strong style="color:${rep.kardex_diff !== 0 ? '#dc2626' : '#059669'};">${rep.kardex_net}</strong></span>
              </div>
              <div>
                Físico hoy: <strong>${formatAdminStockWithDeficit(rep.cur_physical, rep.cur_deficit, { compact: true })}</strong> ·
                Disp hoy: <strong style="color:${rep.cur_available < 0 ? '#dc2626' : '#059669'};">${rep.cur_available}</strong> ·
                Mesa: <strong>${rep.cur_reserved}</strong> · Comp: <strong>${rep.cur_committed}</strong>
              </div>
              <div style="font-size:0.73rem;margin-top:0.15rem;">${movesSinceText}</div>
            </div>
          </div>

          ${hints.length > 0 ? `
            <div class="ih-hints-row">
              <span style="font-size:0.7rem;font-weight:800;text-transform:uppercase;color:var(--color-text-muted);">Diagnóstico:</span>
              ${hints.map(h => `<span class="ih-hint-chip tone-${escHtml(h.tone || 'neutral')}">${escHtml(h.label)}</span>`).join('')}
            </div>
          ` : ''}

          ${isClosed && (rep.resolution_note || rep.resolved_by) ? `
            <div style="padding:0.45rem 0.65rem;border-radius:7px;background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.28);font-size:0.76rem;">
              <strong>${rep.status === 'resuelta' ? '✅ Resuelta' : '⚪ Descartada'} por ${escHtml(rep.resolved_by || 'Admin')}</strong> (${fmtDateShort(rep.resolved_at)})${rep.resolution_type ? ` · ${escHtml(rep.resolution_type)}` : ''}:
              ${escHtml(rep.resolution_note || '-')}
            </div>
          ` : ''}

          <div class="ih-actions-bar">
            <div style="display:flex;align-items:center;gap:0.35rem;flex-wrap:wrap;">
              <button type="button" class="ih-btn btn-ih-movs" data-pid="${rep.product_id}" data-sku="${escHtml(rep.sku)}" data-name="${escHtml(rep.product_name || '')}">
                <i class="ri-history-line"></i> Movs / Kardex
              </button>
              <button type="button" class="ih-btn btn-ih-committed" data-pid="${rep.product_id}" data-wh="${rep.warehouse_id}" data-sku="${escHtml(rep.sku)}" data-name="${escHtml(rep.product_name || '')}" data-whname="${escHtml(whName)}">
                <i class="ri-archive-drawer-line"></i> Mesa / Comp.
              </button>
              <button type="button" class="ih-btn ih-btn--purple btn-ih-disc-count" data-rid="${rep.id}">
                <i class="ri-qr-scan-2-line"></i> Conteo Cíclico
              </button>
              <button type="button" class="ih-btn ih-btn--amber btn-ih-disc-adjust" data-rid="${rep.id}">
                <i class="ri-equalizer-line"></i> Ajustar Stock
              </button>
              ${bestSrcWh && Number(bestSrcWh.available) > 0 ? `
                <button type="button" class="ih-btn ih-btn--sky btn-ih-disc-transfer" data-rid="${rep.id}" data-src-wh="${bestSrcWh.warehouse_id}">
                  <i class="ri-arrow-left-right-line"></i> Trasladar desde ${escHtml(bestSrcWh.warehouse_name)} (${bestSrcWh.available})
                </button>
              ` : `
                <button type="button" class="ih-btn btn-ih-disc-transfer" data-rid="${rep.id}" data-src-wh="">
                  <i class="ri-arrow-left-right-line"></i> Trasladar
                </button>
              `}
              <button type="button" class="ih-btn btn-ih-disc-history" data-rid="${rep.id}" title="Ver historial de confirmaciones y gestión">
                <i class="ri-file-history-line"></i> Bitácora
              </button>
            </div>
            <div>
              <button type="button" class="ih-btn ih-btn--solid btn-ih-disc-manage" data-rid="${rep.id}">
                <i class="ri-check-double-line"></i> ${isClosed ? 'Ver / Reabrir' : 'Gestionar / Cerrar'}
              </button>
            </div>
          </div>
        </div>
      `;
    }).join('');

    return `${subBar}<div class="ih-disc-list">${cardsHtml}</div>`;
  }

  function renderTableHtml() {
    if (state.loading) {
      return `
        <div style="padding:2.8rem;text-align:center;color:var(--color-text-muted);background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;">
          <i class="ri-loader-4-line ri-spin" style="font-size:1.9rem;color:var(--color-primary);"></i>
          <div style="margin-top:0.55rem;font-weight:600;">Analizando reportes de terreno, Kardex, déficits internos y pedidos activos...</div>
        </div>
      `;
    }
    if (state.error) {
      return `<div style="padding:1.4rem;color:#dc2626;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.3);border-radius:10px;">Error: ${escHtml(state.error)}</div>`;
    }

    if (state.activeTab === 'discrepancies') {
      return renderDiscrepanciesTabHtml();
    }

    const d = state.healthData || {};
    const q = (state.search || '').trim().toLowerCase();
    const whFilter = state.selectedWarehouseId || '';
    const matchStr = (obj) => {
      if (whFilter && obj.warehouse_id && String(obj.warehouse_id) !== String(whFilter)) return false;
      if (whFilter && obj.expected_warehouse_id && String(obj.expected_warehouse_id) !== String(whFilter) && String(obj.current_warehouse_id || '') !== String(whFilter)) return false;
      return !q || JSON.stringify(obj).toLowerCase().includes(q);
    };
    const maxH = isModal ? '410px' : '580px';

    if (state.activeTab === 'deficit') {
      const items = (d.deficit_items || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;"><i class="ri-checkbox-circle-line" style="font-size:1.7rem;display:block;margin-bottom:0.3rem;"></i>Sin bodegas con déficit negativo 0 (-N) en este filtro.</div>`;
      }
      return `
        <div class="ih-table-wrap" style="max-height:${maxH};">
          <table class="ih-table">
            <thead>
              <tr>
                <th>Comercio / SKU</th>
                <th>Bodega</th>
                <th style="text-align:center;">Stock Bodega</th>
                <th style="text-align:center;">Kardex Bod.</th>
                <th style="text-align:center;">Global (Inv / Kx)</th>
                <th>Último Movimiento</th>
                <th style="text-align:right;">Acciones</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr>
                  <td>
                    <div style="font-weight:700;color:var(--color-text-main);">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 44))}</div>
                  </td>
                  <td style="font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty)}</td>
                  <td style="text-align:center;font-weight:700;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-text-main)'};">${it.kardex_net}</td>
                  <td style="text-align:center;">
                    <span style="font-weight:700;">${it.global_inv_net}</span> / <span style="font-weight:700;">${it.global_kardex_net}</span>
                    ${it.global_diff === 0 ? '<span style="color:#059669;margin-left:3px;" title="Global cuadrado">✓</span>' : `<span style="color:#dc2626;margin-left:3px;">(${it.global_diff > 0 ? '+' : ''}${it.global_diff})</span>`}
                  </td>
                  <td style="font-size:0.73rem;color:var(--color-text-muted);max-width:220px;">
                    <div>${fmtDateShort(it.last_mov_date)}</div>
                    <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escHtml(it.last_mov_ref || '')}">${escHtml(it.last_mov_ref || '-')}</div>
                  </td>
                  <td style="text-align:right;white-space:nowrap;">
                    <button type="button" class="ih-btn btn-ih-movs" data-pid="${it.product_id}" data-sku="${escHtml(it.sku)}" data-name="${escHtml(it.name || '')}">Movs</button>
                    <button type="button" class="ih-btn ih-btn--emerald btn-ih-reconcile" data-mode="adjust_kardex_to_inventory" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" title="Poner bodega en 0 y registrar ajuste en Kardex">Saldar a 0</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    if (state.activeTab === 'desync') {
      const items = (d.desync_items || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;"><i class="ri-checkbox-circle-line" style="font-size:1.7rem;display:block;margin-bottom:0.3rem;"></i>100% cuadrado: Inventario coincide exactamente con el Kardex en todas las bodegas consultadas.</div>`;
      }
      return `
        <div class="ih-table-wrap" style="max-height:${maxH};">
          <table class="ih-table">
            <thead>
              <tr>
                <th>Comercio / SKU</th>
                <th>Bodega</th>
                <th style="text-align:center;">Inv. Neto</th>
                <th style="text-align:center;">Kardex Bod.</th>
                <th style="text-align:center;">Dif. Bod.</th>
                <th style="text-align:center;" title="Doble check global: suma de todas las bodegas físicas">Global (Inv / Kx)</th>
                <th style="text-align:right;">Cuadrar</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr>
                  <td>
                    <div style="font-weight:700;color:var(--color-text-main);">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 40))}</div>
                  </td>
                  <td style="font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty, { compact: true })}</td>
                  <td style="text-align:center;font-weight:700;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-primary)'};">${it.kardex_net}</td>
                  <td style="text-align:center;font-weight:800;color:${it.diff_wh > 0 ? '#d97706' : '#dc2626'};">${it.diff_wh > 0 ? '+' : ''}${it.diff_wh}</td>
                  <td style="text-align:center;">
                    <span>${it.global_inv_net} / ${it.global_kardex_net}</span>
                    ${it.global_diff === 0
                      ? '<span style="display:inline-block;margin-left:4px;padding:1px 5px;border-radius:99px;background:rgba(16,185,129,0.12);color:#059669;font-size:0.68rem;font-weight:700;">OK</span>'
                      : `<span style="display:inline-block;margin-left:4px;padding:1px 5px;border-radius:99px;background:rgba(239,68,68,0.12);color:#dc2626;font-size:0.68rem;font-weight:700;">${it.global_diff > 0 ? '+' : ''}${it.global_diff}</span>`}
                  </td>
                  <td style="text-align:right;white-space:nowrap;">
                    <button type="button" class="ih-btn btn-ih-movs" data-pid="${it.product_id}" data-sku="${escHtml(it.sku)}" data-name="${escHtml(it.name || '')}">Movs</button>
                    <button type="button" class="ih-btn ih-btn--primary btn-ih-reconcile" data-mode="sync_inventory_to_kardex" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" title="Adoptar el saldo del Kardex en la tabla inventory">Usar Kardex</button>
                    <button type="button" class="ih-btn ih-btn--emerald btn-ih-reconcile" data-mode="adjust_kardex_to_inventory" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-whname="${escHtml(it.warehouse_name)}" title="Mantener el físico actual y crear ajuste contable en Kardex">Mantener Físico</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    if (state.activeTab === 'orphan') {
      const items = (d.orphan_reservations || []).filter(matchStr);
      if (items.length === 0) {
        return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;"><i class="ri-checkbox-circle-line" style="font-size:1.7rem;display:block;margin-bottom:0.3rem;"></i>Sin reservas huérfanas (todas las unidades en mesa tienen respaldo físico).</div>`;
      }
      return `
        <div style="display:flex;justify-content:flex-end;margin-bottom:0.55rem;">
          <button type="button" id="btn-ih-recalc-committed" class="ih-btn ih-btn--primary">
            <i class="ri-refresh-line"></i> Recalcular Reservas y Comprometido
          </button>
        </div>
        <div class="ih-table-wrap" style="max-height:${maxH};">
          <table class="ih-table">
            <thead>
              <tr>
                <th>Comercio / SKU</th>
                <th>Bodega</th>
                <th style="text-align:center;">Físico</th>
                <th style="text-align:center;">En Mesa (Res.)</th>
                <th style="text-align:center;">Kardex Bod.</th>
                <th style="text-align:center;">Global Inv.</th>
                <th style="text-align:right;">Detalle</th>
              </tr>
            </thead>
            <tbody>
              ${items.map(it => `
                <tr>
                  <td>
                    <div style="font-weight:700;">${escHtml(it.sku)}</div>
                    <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${escHtml((it.name || '').slice(0, 42))}</div>
                  </td>
                  <td style="font-weight:600;">${escHtml(it.warehouse_name)}</td>
                  <td style="text-align:center;font-weight:700;">${formatAdminStockWithDeficit(it.inv_qty, it.deficit_qty, { compact: true })}</td>
                  <td style="text-align:center;font-weight:800;color:#d97706;">${it.reserved_qty}</td>
                  <td style="text-align:center;color:${it.kardex_net < 0 ? '#dc2626' : 'var(--color-text-main)'};font-weight:700;">${it.kardex_net}</td>
                  <td style="text-align:center;font-weight:700;">${it.global_inv_net}</td>
                  <td style="text-align:right;white-space:nowrap;">
                    <button type="button" class="ih-btn btn-ih-committed" data-pid="${it.product_id}" data-wh="${it.warehouse_id}" data-sku="${escHtml(it.sku)}" data-name="${escHtml(it.name || '')}" data-whname="${escHtml(it.warehouse_name)}">Ver Mesa</button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    // Tab: open_wh_mismatches
    const items = (d.open_wh_mismatches || []).filter(matchStr);
    if (items.length === 0) {
      return `<div style="padding:2rem;text-align:center;color:#059669;font-weight:600;background:var(--color-surface);border:1px solid var(--color-border);border-radius:10px;"><i class="ri-checkbox-circle-line" style="font-size:1.7rem;display:block;margin-bottom:0.3rem;"></i>Todos los pedidos abiertos tienen sucursal de pickeo alineada con la bodega de sus ítems.</div>`;
    }
    return `
      <div class="ih-table-wrap" style="max-height:${maxH};">
        <table class="ih-table">
          <thead>
            <tr>
              <th>Pedido / Comercio</th>
              <th>Estado WMS</th>
              <th>SKU (xQty)</th>
              <th>Sucursal Pickeo</th>
              <th>Bodega Ítem Actual</th>
              <th style="text-align:right;">Alinear</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(it => `
              <tr>
                <td>
                  <div style="font-weight:700;">${escHtml(it.order_number)}</div>
                  <div style="font-size:0.72rem;color:var(--color-text-muted);">${escHtml(it.comercio)} · ${fmtDateShort(it.created_at)}</div>
                </td>
                <td><span style="padding:2px 6px;border-radius:99px;background:rgba(79,70,229,0.1);color:var(--color-primary);font-weight:700;font-size:0.72rem;">${escHtml(it.estado_wms)}</span></td>
                <td style="font-weight:600;">${escHtml(it.sku)} ×${it.quantity}</td>
                <td style="color:#059669;font-weight:600;">${escHtml(it.sucursal_pickeo)}</td>
                <td style="color:#dc2626;font-weight:600;">${escHtml(it.current_warehouse_name || 'Sin bodega')}</td>
                <td style="text-align:right;white-space:nowrap;">
                  <button type="button" class="ih-btn ih-btn--primary btn-ih-align" data-dir="items_to_sucursal" data-oid="${it.order_id}" data-onum="${escHtml(it.order_number)}" data-whname="${escHtml(it.expected_warehouse_name || it.sucursal_pickeo)}">Ítems → ${escHtml(it.expected_warehouse_name || 'Sucursal')}</button>
                  <button type="button" class="ih-btn btn-ih-align" data-dir="sucursal_to_items" data-oid="${it.order_id}" data-onum="${escHtml(it.order_number)}" data-whname="${escHtml(it.current_warehouse_name || '')}">Sucursal → ${escHtml(it.current_warehouse_name || 'Bodega')}</button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  function render() {
    const container = document.getElementById(rootElementId);
    if (!container) return;

    const s = state.healthData?.summary || {};
    const discCounts = state.discData?.counts || {};
    const openDiscCount = discCounts.open_total ?? s.open_discrepancies ?? 0;
    const critDiscCount = discCounts.critico_open ?? s.critical_discrepancies ?? 0;

    const headerBannerHtml = !isModal ? `
      <div class="ih-header-banner">
        <div style="display:flex;align-items:center;gap:0.75rem;">
          <div style="width:42px;height:42px;border-radius:11px;background:rgba(220,38,38,0.12);color:#dc2626;display:flex;align-items:center;justify-content:center;font-size:1.35rem;flex-shrink:0;">
            <i class="ri-heart-pulse-line"></i>
          </div>
          <div>
            <h2 style="margin:0;font-size:1.15rem;font-weight:800;color:var(--color-text-main);">Centro de Salud de Inventario &amp; Terreno</h2>
            <p style="margin:0.15rem 0 0 0;font-size:0.8rem;color:var(--color-text-muted);">
              Auditoría unificada: descuadres físicos reportados en vivo desde Picker, déficits 0 (-N), doble check Kardex ↔ Inventario y alineación de bodegas.
            </p>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
          ${state.lastUpdatedAt ? `<span style="font-size:0.74rem;color:var(--color-text-muted);"><i class="ri-time-line"></i> Actualizado ${fmtDateShort(state.lastUpdatedAt)}</span>` : ''}
          <button type="button" id="btn-ih-reload" class="ih-btn ih-btn--primary" style="height:34px;padding:0 0.85rem;">
            <i class="ri-refresh-line ${state.loading ? 'ri-spin' : ''}"></i> Actualizar
          </button>
        </div>
      </div>
    ` : '';

    container.innerHTML = `
      <div class="ih-shell" style="${isModal ? 'text-align:left;' : ''}">
        ${headerBannerHtml}

        <div class="ih-filter-bar">
          <div class="ih-filter-group">
            <select id="sel-ih-commerce" class="ih-select" title="Filtrar por comercio">
              <option value="">Todos los Comercios Activos</option>
              ${state.comerciosCatalog.map(c => `<option value="${escHtml(c)}" ${state.selectedCommerce === c ? 'selected' : ''}>${escHtml(c)}</option>`).join('')}
              ${state.selectedCommerce && !state.comerciosCatalog.includes(state.selectedCommerce)
                ? `<option value="${escHtml(state.selectedCommerce)}" selected>${escHtml(state.selectedCommerce)}</option>` : ''}
            </select>

            <select id="sel-ih-warehouse" class="ih-select" title="Filtrar por bodega física">
              <option value="">Todas las Bodegas</option>
              ${state.warehousesCatalog.map(w => `<option value="${escHtml(w.id)}" ${String(state.selectedWarehouseId) === String(w.id) ? 'selected' : ''}>${escHtml(w.name)}</option>`).join('')}
            </select>

            <label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:0.77rem;color:var(--color-text-muted);cursor:pointer;">
              <input type="checkbox" id="chk-ih-include-central" ${state.includeCentral ? 'checked' : ''}> Incluir Bodega Central
            </label>
          </div>

          <div class="ih-filter-group">
            <input type="text" id="inp-ih-search" class="ih-input" value="${escHtml(state.search)}" placeholder="Buscar SKU, comercio, operario o pedido..." style="width:240px;">
            ${isModal ? `
              <button type="button" id="btn-ih-reload" class="ih-btn" style="height:34px;" title="Recargar">
                <i class="ri-refresh-line ${state.loading ? 'ri-spin' : ''}"></i>
              </button>
              <button type="button" id="btn-ih-open-full-center" class="ih-btn ih-btn--primary" style="height:34px;" title="Abrir vista completa del Centro de Salud">
                <i class="ri-external-link-line"></i> Vista completa
              </button>
            ` : ''}
          </div>
        </div>

        <div class="ih-kpi-grid">
          <button type="button" class="ih-kpi-tab btn-ih-tab ${state.activeTab === 'discrepancies' ? 'is-active' : ''}" data-tab="discrepancies">
            <div class="ih-kpi-label"><i class="ri-flag-2-fill" style="color:#dc2626;"></i> Descuadres Terreno</div>
            <div class="ih-kpi-val" style="color:${openDiscCount > 0 ? '#dc2626' : '#059669'};">
              ${openDiscCount}
              ${critDiscCount > 0
                ? `<span style="font-size:0.7rem;padding:1px 6px;border-radius:99px;background:#dc2626;color:#fff;font-weight:800;">${critDiscCount} crít.</span>`
                : `<span class="ih-kpi-sub">Picker</span>`}
            </div>
          </button>

          <button type="button" class="ih-kpi-tab btn-ih-tab ${state.activeTab === 'deficit' ? 'is-active' : ''}" data-tab="deficit">
            <div class="ih-kpi-label"><i class="ri-alert-line" style="color:#dc2626;"></i> Déficits 0 (-N)</div>
            <div class="ih-kpi-val" style="color:${(s.deficit_rows || 0) > 0 ? '#dc2626' : '#059669'};">
              ${s.deficit_rows ?? '-'}
              <span class="ih-kpi-sub">(${s.total_deficit_units || 0} uds)</span>
            </div>
          </button>

          <button type="button" class="ih-kpi-tab btn-ih-tab ${state.activeTab === 'desync' ? 'is-active' : ''}" data-tab="desync">
            <div class="ih-kpi-label"><i class="ri-scales-3-line" style="color:#d97706;"></i> Kardex ↔ Inv.</div>
            <div class="ih-kpi-val" style="color:${(s.kardex_desync_rows || 0) > 0 ? '#d97706' : '#059669'};">
              ${s.kardex_desync_rows ?? '-'}
              <span class="ih-kpi-sub">(${s.global_drift_skus || 0} global)</span>
            </div>
          </button>

          <button type="button" class="ih-kpi-tab btn-ih-tab ${state.activeTab === 'orphan' ? 'is-active' : ''}" data-tab="orphan">
            <div class="ih-kpi-label"><i class="ri-archive-drawer-line" style="color:#ea580c;"></i> Reservas &gt; Físico</div>
            <div class="ih-kpi-val" style="color:${(s.orphan_reservations || 0) > 0 ? '#dc2626' : '#059669'};">
              ${s.orphan_reservations ?? '-'}
              <span class="ih-kpi-sub">en mesa</span>
            </div>
          </button>

          <button type="button" class="ih-kpi-tab btn-ih-tab ${state.activeTab === 'mismatches' ? 'is-active' : ''}" data-tab="mismatches">
            <div class="ih-kpi-label"><i class="ri-git-branch-line" style="color:#4f46e5;"></i> Sucursal ≠ Bod.</div>
            <div class="ih-kpi-val" style="color:${(s.open_wh_mismatches || 0) > 0 ? '#dc2626' : '#059669'};">
              ${s.open_wh_mismatches ?? '-'}
              <span class="ih-kpi-sub">pedidos</span>
            </div>
          </button>
        </div>

        ${renderTableHtml()}
      </div>
    `;

    bindEvents(container);
  }

  function findDiscrepancyById(rid) {
    const arr = Array.isArray(state.discData?.reports) ? state.discData.reports : [];
    return arr.find(r => String(r.id) === String(rid)) || null;
  }

  function bindEvents(container) {
    const selCom = container.querySelector('#sel-ih-commerce');
    if (selCom) {
      selCom.onchange = () => {
        state.selectedCommerce = selCom.value;
        loadAllData();
      };
    }

    const selWh = container.querySelector('#sel-ih-warehouse');
    if (selWh) {
      selWh.onchange = () => {
        state.selectedWarehouseId = selWh.value;
        loadAllData();
      };
    }

    const chkCentral = container.querySelector('#chk-ih-include-central');
    if (chkCentral) {
      chkCentral.onchange = () => {
        state.includeCentral = chkCentral.checked;
        loadAllData();
      };
    }

    const inpSearch = container.querySelector('#inp-ih-search');
    if (inpSearch) {
      inpSearch.oninput = () => {
        state.search = inpSearch.value;
        const pos = inpSearch.selectionStart;
        render();
        const next = document.getElementById(rootElementId)?.querySelector('#inp-ih-search');
        if (next) {
          next.focus();
          try { next.setSelectionRange(pos, pos); } catch (_) {}
        }
      };
    }

    const btnReload = container.querySelector('#btn-ih-reload');
    if (btnReload) btnReload.onclick = () => loadAllData();

    const btnFullCenter = container.querySelector('#btn-ih-open-full-center');
    if (btnFullCenter) {
      btnFullCenter.onclick = () => {
        if (typeof Swal !== 'undefined') Swal.close();
        if (typeof window.openInventoryHealthCenter === 'function') {
          window.openInventoryHealthCenter({
            initialCommerce: state.selectedCommerce || '',
            initialTab: state.activeTab
          });
        }
      };
    }

    container.querySelectorAll('.btn-ih-tab').forEach(b => {
      b.onclick = () => {
        state.userPickedTab = true;
        state.activeTab = b.dataset.tab;
        render();
      };
    });

    container.querySelectorAll('.btn-ih-disc-scope').forEach(b => {
      b.onclick = () => {
        state.discStatusScope = b.dataset.scope;
        loadAllData();
      };
    });

    const sevSel = container.querySelector('#ih-disc-sev-select');
    if (sevSel) {
      sevSel.onchange = () => {
        state.discSeverityFilter = sevSel.value;
        render();
      };
    }

    container.querySelectorAll('.btn-ih-movs').forEach(b => {
      b.onclick = () => {
        if (typeof window.openAdminProductMovementsModal === 'function') {
          window.openAdminProductMovementsModal(b.dataset.pid, b.dataset.sku, b.dataset.name);
        }
      };
    });

    container.querySelectorAll('.btn-ih-committed').forEach(b => {
      b.onclick = () => {
        if (typeof window.openCommittedDetailModal === 'function') {
          window.openCommittedDetailModal(b.dataset.pid, b.dataset.wh || null, b.dataset.sku, b.dataset.name, b.dataset.whname || 'Bodega', 'all');
        }
      };
    });

    container.querySelectorAll('.btn-ih-disc-history').forEach(b => {
      b.onclick = () => {
        const rep = findDiscrepancyById(b.dataset.rid);
        if (rep) openConfirmationsHistoryModal(rep);
      };
    });

    container.querySelectorAll('.btn-ih-disc-manage').forEach(b => {
      b.onclick = () => {
        const rep = findDiscrepancyById(b.dataset.rid);
        if (rep) openManageDiscrepancyModal(rep, () => loadAllData());
      };
    });

    container.querySelectorAll('.btn-ih-disc-count').forEach(b => {
      b.onclick = async () => {
        const rep = findDiscrepancyById(b.dataset.rid);
        if (!rep) return;
        if (typeof window.openAdminCreateInventoryRequestModal !== 'function') {
          alert('El módulo de Conteo Cíclico no está disponible en esta vista.');
          return;
        }
        if (isModal && typeof Swal !== 'undefined') Swal.close();
        window.openAdminCreateInventoryRequestModal(
          async () => {
            if (rep.status === 'abierta' || rep.status === 'en_revision') {
              await supabase.rpc('resolve_inventory_discrepancy_report', {
                p_report_id: rep.id,
                p_new_status: 'en_conteo',
                p_resolution_type: 'conteo_ciclico',
                p_note: 'Enviado a Conteo Cíclico desde Centro de Salud de Inventario'
              }).catch(() => {});
            }
            loadAllData();
          },
          rep.comercio,
          [{ id: rep.product_id, sku: rep.sku, name: rep.product_name || rep.sku }],
          true
        );
      };
    });

    container.querySelectorAll('.btn-ih-disc-adjust').forEach(b => {
      b.onclick = () => {
        const rep = findDiscrepancyById(b.dataset.rid);
        if (!rep) return;
        if (typeof window.openDirectBulkStockAdjustModal !== 'function') {
          alert('El modal de Ajuste de Stock no está disponible.');
          return;
        }
        if (isModal && typeof Swal !== 'undefined') Swal.close();
        window.openDirectBulkStockAdjustModal(
          rep.comercio,
          [{ id: rep.product_id, sku: rep.sku, name: rep.product_name || rep.sku }],
          () => {
            loadAllData();
            if (typeof window.refreshAdminInventoryAfterChange === 'function' && window.activeAdminInventoryCommerce === rep.comercio) {
              window.refreshAdminInventoryAfterChange(rep.comercio, [rep.product_id]).catch(() => {});
            }
          }
        );
      };
    });

    container.querySelectorAll('.btn-ih-disc-transfer').forEach(b => {
      b.onclick = () => {
        const rep = findDiscrepancyById(b.dataset.rid);
        if (!rep) return;
        if (typeof window.openBulkStockTransferModal !== 'function') {
          alert('El modal de Traslados no está disponible.');
          return;
        }
        if (isModal && typeof Swal !== 'undefined') Swal.close();
        window.openBulkStockTransferModal(
          rep.comercio,
          [{ id: rep.product_id, sku: rep.sku, name: rep.product_name || rep.sku }],
          () => loadAllData(),
          b.dataset.srcWh || null,
          rep.warehouse_id || null
        );
      };
    });

    container.querySelectorAll('.btn-ih-reconcile').forEach(b => {
      b.onclick = () => handleReconcile(b.dataset.pid, b.dataset.wh, b.dataset.sku, b.dataset.whname, b.dataset.mode);
    });

    container.querySelectorAll('.btn-ih-align').forEach(b => {
      b.onclick = () => handleAlignOrder(b.dataset.oid, b.dataset.onum, b.dataset.dir, b.dataset.whname);
    });

    const btnRecalc = container.querySelector('#btn-ih-recalc-committed');
    if (btnRecalc) {
      btnRecalc.onclick = async () => {
        btnRecalc.disabled = true;
        btnRecalc.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Recalculando...';
        await supabase.rpc('recalculate_committed_stock');
        await loadAllData();
      };
    }
  }

  return { loadAllData, render, state };
}

export async function renderInventoryHealthAdmin(options = {}) {
  const appContent = document.getElementById('app-content');
  if (!appContent) return;

  initInventoryHealthRealtime();

  appContent.innerHTML = `<div id="inv-health-full-root" style="padding:0.25rem 0 2rem 0;"></div>`;

  const ctrl = createInventoryHealthController('inv-health-full-root', {
    mode: 'page',
    initialCommerce: options.initialCommerce || '',
    initialWarehouseId: options.initialWarehouseId || '',
    initialTab: options.initialTab || ''
  });

  _activeFullPageReloadFn = () => ctrl.loadAllData();
  await ctrl.loadAllData();
}

export async function openAdminInventoryHealthModal(initialCommerce = null, options = {}) {
  if (typeof Swal === 'undefined') {
    alert('No se pudo abrir el monitor de salud (Swal no disponible).');
    return;
  }

  initInventoryHealthRealtime();

  let ctrl = null;
  Swal.fire({
    title: '<div style="display:flex;align-items:center;gap:0.5rem;font-size:1.08rem;"><i class="ri-heart-pulse-line" style="color:#dc2626;"></i> Centro de Salud de Inventario &amp; Terreno</div>',
    html: '<div id="inv-health-modal-root"></div>',
    width: '1200px',
    showConfirmButton: false,
    showCloseButton: true,
    didOpen: () => {
      ctrl = createInventoryHealthController('inv-health-modal-root', {
        mode: 'modal',
        initialCommerce: initialCommerce || window.activeAdminInventoryCommerce || '',
        initialTab: options.initialTab || ''
      });
      _activeModalReloadFn = () => ctrl.loadAllData();
      ctrl.loadAllData();
    },
    willClose: () => {
      _activeModalReloadFn = null;
    }
  });
}

window.formatAdminStockWithDeficit = formatAdminStockWithDeficit;
window.openAdminInventoryHealthModal = openAdminInventoryHealthModal;
window.refreshAdminInventoryHealthBadge = refreshAdminInventoryHealthBadge;
window.refreshGlobalInventoryHealthSidebarBadge = refreshGlobalInventoryHealthSidebarBadge;
window.renderInventoryHealthAdmin = renderInventoryHealthAdmin;
window.initInventoryHealthRealtime = initInventoryHealthRealtime;
