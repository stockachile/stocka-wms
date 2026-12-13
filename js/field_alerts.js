/**
 * WMS STOCKA - Módulo Compartido de Alertas en Terreno (Picker <-> Admin & Seller)
 *
 * Funcionalidades:
 * 1. Lectura O(1) del estado de alerta en terreno desde `orders.picker_alert_*` + detalle completo
 *    desde `public.order_field_alerts`.
 * 2. Badges, banners inline y tarjetas enriquecidas para Torre de Control (Admin), Portal Cliente
 *    (Seller) y Página Dedicada del Pedido (`order_page.js`).
 * 3. Modal interactivo de gestión y respuesta (Admin y Seller) con historial tipo bitácora,
 *    accesos directos a Edición de Ítems (`openEditOrderItemsModal`), respuestas rápidas,
 *    resolución y sincronización inmediata hacia el Sistema Picker (`active_orders`).
 * 4. Sincronización directa hacia Picker cuando un Seller (o Admin) modifica los ítems de un
 *    pedido en preparación con alerta activa.
 * 5. Suscripción Realtime a `public.order_field_alerts` con aviso instantáneo (toast) y refresco
 *    en vivo de las vistas activas.
 */

import { supabase } from './supabase.js';

const PICKER_SUPABASE_URL = 'https://hpomymtecmxujbjxqawu.supabase.co';
const PICKER_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhwb215bXRlY214dWpianhxYXd1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk5OTE1NzAsImV4cCI6MjA5NTU2NzU3MH0.HD7Fbt7k95N9lB6NBGM87k3eFeZFDGLJK_Tp3EHT6JQ';

const FIELD_ALERT_TYPES = {
  sin_stock_terreno: {
    label: 'Sin stock verificado en terreno',
    shortLabel: 'Sin Stock Terreno',
    icon: 'ri-alarm-warning-fill',
    color: '#dc2626',
    bg: '#fef2f2',
    border: '#fca5a5'
  },
  stock_parcial: {
    label: 'Stock parcial verificado en terreno',
    shortLabel: 'Stock Parcial Terreno',
    icon: 'ri-pie-chart-2-fill',
    color: '#ea580c',
    bg: '#fff7ed',
    border: '#fdba74'
  },
  producto_danado: {
    label: 'Producto dañado / defectuoso',
    shortLabel: 'Producto Dañado',
    icon: 'ri-error-warning-fill',
    color: '#be123c',
    bg: '#fff1f2',
    border: '#fda4af'
  },
  sku_incorrecto: {
    label: 'SKU / Variante no coincide',
    shortLabel: 'SKU / Variante',
    icon: 'ri-barcode-line',
    color: '#d97706',
    bg: '#fffbeb',
    border: '#fcd34d'
  },
  ubicacion_vacia: {
    label: 'No encontrado en ubicación física',
    shortLabel: 'No Hallado en Bodega',
    icon: 'ri-map-pin-off-line',
    color: '#7c3aed',
    bg: '#f5f3ff',
    border: '#c4b5fd'
  },
  otro: {
    label: 'Otro problema en terreno',
    shortLabel: 'Alerta Terreno',
    icon: 'ri-alert-fill',
    color: '#b91c1c',
    bg: '#fef2f2',
    border: '#fca5a5'
  }
};

const QUICK_RESPONSE_PRESETS = [
  { key: 'sustituir_sku', label: 'Sustituir / cambiar SKU', hint: 'Ej: Reemplazar SKU faltante por alternativa o ya modifiqué los ítems del pedido.' },
  { key: 'despachar_parcial', label: 'Despachar parcial', hint: 'Ej: Retirar SKU sin stock y despachar el resto del pedido.' },
  { key: 'esperar_reposicion', label: 'Esperar reposición', hint: 'Ej: Mantener retenido hasta ingreso de stock el día XX.' },
  { key: 'stock_reubicado', label: 'Re-verificar en bodega', hint: 'Ej: El stock debería estar en otra ubicación o ingreso reciente.' },
  { key: 'solicitar_cancelacion', label: 'Solicitar cancelación', hint: 'Ej: Por favor cancelar pedido y notificar al cliente final.' },
  { key: 'otra_instruccion', label: 'Otra instrucción', hint: 'Escribe la instrucción detallada para bodega y administración...' }
];

function esc(str) {
  if (str === null || str === undefined) return '';
  if (typeof window.escapeHtml === 'function') return window.escapeHtml(String(str));
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getPickerClient() {
  if (typeof window.getPickerSupabaseClient === 'function') {
    return window.getPickerSupabaseClient();
  }
  if (!window.pickerSupabase && window.supabase && typeof window.supabase.createClient === 'function') {
    window.pickerSupabase = window.supabase.createClient(PICKER_SUPABASE_URL, PICKER_SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }
  return window.pickerSupabase || null;
}

function isCurrentUserAdminContext() {
  const roleLower = String(window.currentUserProfile?.role || window.userRole || '').toLowerCase().trim();
  if (roleLower === 'observer') return false;
  return Boolean(
    document.getElementById('admin-cmd-container') ||
    window.location.pathname.includes('admin') ||
    roleLower === 'admin'
  );
}

function isCurrentUserObserver() {
  const roleLower = String(window.currentUserProfile?.role || window.userRole || '').toLowerCase().trim();
  return roleLower === 'observer';
}

function formatDateTimeCL(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('es-CL', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (_) {
    return String(iso);
  }
}

function formatRelativeTimeEs(iso) {
  if (!iso) return '';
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

function normalizeOrderNumberVariants(orderNumber) {
  const raw = String(orderNumber || '').trim();
  if (!raw) return [];
  const clean = raw.replace(/^#/, '').trim();
  const variants = new Set([raw, clean, '#' + clean, clean.toUpperCase(), '#' + clean.toUpperCase()]);
  return Array.from(variants).filter(Boolean);
}

function areCommercesCompatibleLocal(comA, comB) {
  const a = String(comA || '').trim().toUpperCase();
  const b = String(comB || '').trim().toUpperCase();
  if (!a || !b) return true;
  if (a === b) return true;
  const strip = s => s.replace(/\b(LTDA\.?|SPA|S\.?P\.?A\.?|S\.?A\.?|E\.?I\.?R\.?L\.?)\b/gi, '').replace(/[^A-Z0-9]/g, '');
  const na = strip(a);
  const nb = strip(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const minLen = Math.min(na.length, nb.length);
  return minLen >= 4 && (na.startsWith(nb) || nb.startsWith(na));
}

function findOrderInMemory(orderId) {
  if (!orderId) return null;
  const idStr = String(orderId);
  const pools = [
    Array.isArray(window.loadedOrders) ? window.loadedOrders : [],
    Array.isArray(window.clientLoadedOrders) ? window.clientLoadedOrders : [],
    Array.isArray(window.allOrders) ? window.allOrders : []
  ];
  for (const pool of pools) {
    const found = pool.find(o => o && String(o.id) === idStr);
    if (found) return found;
  }
  return null;
}

function applyAlertSummaryToMemoryOrders(orderId, patch) {
  if (!orderId || !patch) return;
  const idStr = String(orderId);
  const pools = [
    Array.isArray(window.loadedOrders) ? window.loadedOrders : [],
    Array.isArray(window.clientLoadedOrders) ? window.clientLoadedOrders : [],
    Array.isArray(window.allOrders) ? window.allOrders : []
  ];
  pools.forEach(pool => {
    const found = pool.find(o => o && String(o.id) === idStr);
    if (found) {
      Object.assign(found, patch);
      delete found._wmsTags;
      delete found._clientTags;
      delete found._searchBlob;
    }
  });
  window._clientTagsVersion = (window._clientTagsVersion || 0) + 1;
}

function refreshAllOrderViews(orderId) {
  if (typeof window.updateOrderTagFilterOptions === 'function') {
    try { window.updateOrderTagFilterOptions(); } catch (_) {}
  }
  if (typeof window.applyWmsFiltersAndRender === 'function') {
    try { window.applyWmsFiltersAndRender(); } catch (_) {}
  }
  if (typeof window.applyClientWmsFiltersAndRender === 'function') {
    try { window.applyClientWmsFiltersAndRender(); } catch (_) {}
  }
  if (orderId && typeof window.renderSingleOrderPage === 'function' && window._activeSingleOrderPageId === orderId) {
    try { window.renderSingleOrderPage(orderId); } catch (_) {}
  }
}

function injectFieldAlertStyles() {
  if (document.getElementById('wms-field-alerts-styles')) return;
  const style = document.createElement('style');
  style.id = 'wms-field-alerts-styles';
  style.textContent = `
    @keyframes wmsFieldAlertPulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(220, 38, 38, 0.35); }
      50% { box-shadow: 0 0 0 5px rgba(220, 38, 38, 0); }
    }
    .wms-field-alert-badge-pulse {
      animation: wmsFieldAlertPulse 2.2s infinite;
    }
    .wms-field-alert-chip {
      border: 1.5px solid var(--color-border, #cbd5e1);
      background: var(--color-surface, #ffffff);
      color: var(--color-text-main, #1e293b);
      padding: 0.32rem 0.62rem;
      border-radius: 999px;
      font-size: 0.74rem;
      font-weight: 700;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .wms-field-alert-chip:hover {
      border-color: #6366f1;
      color: #4f46e5;
    }
    .wms-field-alert-chip.is-selected {
      background: #4f46e5;
      color: #ffffff;
      border-color: #4338ca;
    }
    .wms-field-alert-timeline {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      max-height: 220px;
      overflow-y: auto;
      padding: 0.55rem;
      background: var(--color-bg, #f8fafc);
      border: 1px solid var(--color-border, #e2e8f0);
      border-radius: 8px;
    }
    .wms-field-alert-msg {
      padding: 0.5rem 0.68rem;
      border-radius: 8px;
      font-size: 0.8rem;
      line-height: 1.4;
      border: 1px solid var(--color-border, #e2e8f0);
      background: var(--color-surface, #ffffff);
    }
    .wms-field-alert-msg--picker {
      border-left: 3.5px solid #dc2626;
      background: rgba(220, 38, 38, 0.04);
    }
    .wms-field-alert-msg--seller {
      border-left: 3.5px solid #2563eb;
      background: rgba(37, 99, 235, 0.05);
    }
    .wms-field-alert-msg--admin {
      border-left: 3.5px solid #059669;
      background: rgba(5, 150, 105, 0.05);
    }
  `;
  document.head.appendChild(style);
}

// =========================================================================
// 1. HELPERS DE LECTURA DE ESTADO DE ALERTA EN TERRENO
// =========================================================================
window.FIELD_ALERT_TYPES = FIELD_ALERT_TYPES;

window.getOrderFieldAlertInfo = function(order) {
  if (!order) {
    return { active: false, status: null, skus: [], isOpen: false, isResponded: false, isResolved: false };
  }
  const active = order.picker_alert_active === true;
  const status = order.picker_alert_status ? String(order.picker_alert_status).toLowerCase().trim() : (active ? 'abierta' : null);
  const type = String(order.picker_alert_type || 'sin_stock_terreno').toLowerCase().trim();
  const typeMeta = FIELD_ALERT_TYPES[type] || FIELD_ALERT_TYPES.sin_stock_terreno;
  const skus = Array.isArray(order.picker_alert_skus) ? order.picker_alert_skus : [];
  const isOpen = active && status !== 'respondida' && status !== 'resuelta';
  const isResponded = active && status === 'respondida';
  const isResolved = !active && status === 'resuelta';

  return {
    active,
    status,
    type,
    typeMeta,
    typeLabel: typeMeta.label,
    shortLabel: typeMeta.shortLabel,
    summary: String(order.picker_alert_summary || typeMeta.label).trim(),
    skus,
    notes: String(order.picker_alert_notes || '').trim(),
    reportedBy: String(order.picker_alert_by || '').trim() || 'Operario Picker',
    reportedAt: order.picker_alert_at || null,
    response: String(order.picker_alert_response || '').trim(),
    responseBy: String(order.picker_alert_response_by || '').trim(),
    responseRole: String(order.picker_alert_response_role || '').trim().toLowerCase(),
    responseAt: order.picker_alert_response_at || null,
    alertId: order.picker_alert_id || null,
    isOpen,
    isResponded,
    isResolved
  };
};

window.hasOrderFieldAlert = function(order) {
  if (!order) return false;
  return order.picker_alert_active === true && String(order.picker_alert_status || 'abierta').toLowerCase() !== 'resuelta';
};

window.isOrderEditableByClientForFieldAlert = function(order) {
  if (!order || !window.hasOrderFieldAlert(order)) return false;
  const ew = String(order.estado_wms || order.status || '').toLowerCase().trim();
  return ew === 'en preparación' || ew === 'en preparacion' || ew === 'incidencia';
};

window.getOrderFieldAlertTag = function(order) {
  const info = window.getOrderFieldAlertInfo(order);
  if (!info.active) return null;
  return info.isResponded ? 'ALERTA TERRENO (RESPONDIDA)' : 'ALERTA TERRENO (ABIERTA)';
};

window.getOrderFieldAlertSkuIssue = function(order, sku) {
  const info = window.getOrderFieldAlertInfo(order);
  if (!info.active || !Array.isArray(info.skus) || info.skus.length === 0 || !sku) return null;
  const target = String(sku).trim().toUpperCase();
  return info.skus.find(item => {
    const s = String(item?.sku || '').trim().toUpperCase();
    if (!s) return false;
    if (s === target) return true;
    const parts = s.split('|').map(x => x.trim());
    return parts.includes(target);
  }) || null;
};

// =========================================================================
// 2. RENDERIZADORES VISUALES (BADGE, INLINE BANNER Y TARJETA DETALLADA)
// =========================================================================
window.renderOrderFieldAlertBadgeHtml = function(order, opts = {}) {
  injectFieldAlertStyles();
  const info = window.getOrderFieldAlertInfo(order);
  if (!info.active) return '';

  const selectedTag = opts.selectedTag || '';
  const filterFnName = opts.filterFnName || 'filterByOrderTag';
  const tagKey = info.isResponded ? 'ALERTA TERRENO (RESPONDIDA)' : 'ALERTA TERRENO (ABIERTA)';
  const isTagActive = selectedTag === tagKey;
  const skuCount = info.skus.length;
  const skuLabel = skuCount > 0 ? ` · ${skuCount} SKU` : '';

  const bg = info.isResponded ? '#eff6ff' : '#fef2f2';
  const color = info.isResponded ? '#1d4ed8' : '#b91c1c';
  const border = info.isResponded ? '#93c5fd' : '#f87171';
  const icon = info.isResponded ? 'ri-chat-check-fill' : 'ri-alarm-warning-fill';
  const titleText = info.isResponded
    ? `ALERTA RESPONDIDA${skuLabel}`
    : `${info.shortLabel.toUpperCase()}${skuLabel}`;

  const tooltip = [
    info.summary,
    info.notes ? `Nota Picker: ${info.notes}` : '',
    info.response ? `Última respuesta (${info.responseBy || info.responseRole}): ${info.response}` : '',
    'Clic para gestionar, responder o modificar ítems.'
  ].filter(Boolean).join(' | ');

  return `
    <span class="badge wms-order-tag-badge ${info.isOpen ? 'wms-field-alert-badge-pulse' : ''} ${isTagActive ? 'wms-tag-active' : ''}"
          style="background-color: ${bg}; color: ${color}; border: 1.5px solid ${border}; font-size: 0.66rem; font-weight: 800; padding: 0.16rem 0.46rem; border-radius: 4px; display: inline-flex; align-items: center; gap: 0.24rem; width: fit-content; margin-top: 0.25rem; letter-spacing: 0.25px; cursor: pointer; ${isTagActive ? `outline: 2px solid ${color}; box-shadow: 0 0 6px rgba(220,38,38,0.35);` : ''}"
          onclick="event.stopPropagation(); window.openOrderFieldAlertModal('${order.id}');"
          title="${esc(tooltip)}">
      <i class="${icon}" style="color: ${color}; font-size: 0.78rem;"></i>
      <span>${esc(titleText)}</span>
      <span onclick="event.stopPropagation(); if(window['${filterFnName}']) window['${filterFnName}']('${tagKey}', event);"
            title="Filtrar por ${tagKey}"
            style="margin-left: 0.18rem; cursor: pointer; opacity: 0.78; font-size: 0.75rem; display: inline-flex; align-items: center; padding: 1px 2px; border-radius: 2px;">
        <i class="ri-filter-3-line"></i>
      </span>
    </span>
  `;
};

window.renderOrderFieldAlertInlineBannerHtml = function(order) {
  injectFieldAlertStyles();
  const info = window.getOrderFieldAlertInfo(order);
  if (!info.active) return '';

  const skuCount = info.skus.length;
  const firstSkus = info.skus.slice(0, 2).map(s => s.sku).filter(Boolean).join(', ');
  const isResp = info.isResponded;
  const bg = isResp ? '#eff6ff' : '#fef2f2';
  const color = isResp ? '#1d4ed8' : '#b91c1c';
  const border = isResp ? '#93c5fd' : '#f87171';
  const leftBorder = isResp ? '#2563eb' : '#dc2626';

  const label = isResp
    ? `ALERTA RESPONDIDA${skuCount ? ` · ${skuCount} SKU` : ''}`
    : `SIN STOCK TERRENO${skuCount ? ` · ${skuCount} SKU` : ''}`;

  const tooltip = `${info.summary}${firstSkus ? ` (${firstSkus})` : ''}${info.response ? ` | Resp: ${info.response}` : ''} — Clic para gestionar alerta`;

  return `
    <div class="wms-field-alert-inline-banner ${info.isOpen ? 'wms-field-alert-badge-pulse' : ''}"
         onclick="event.stopPropagation(); window.openOrderFieldAlertModal('${order.id}');"
         style="display: flex; align-items: center; justify-content: space-between; gap: 0.22rem; background: ${bg}; color: ${color}; border: 1.5px solid ${border}; border-left: 3.5px solid ${leftBorder}; border-radius: 4px; padding: 0.16rem 0.38rem; font-size: 0.64rem; font-weight: 800; cursor: pointer; line-height: 1.15; margin-top: 2px;"
         title="${esc(tooltip)}">
      <span style="display: inline-flex; align-items: center; gap: 0.2rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
        <i class="${isResp ? 'ri-chat-check-fill' : 'ri-alarm-warning-fill'}" style="color: ${leftBorder}; font-size: 0.76rem; flex-shrink: 0;"></i>
        ${esc(label)}
      </span>
      <i class="ri-arrow-right-up-line" style="font-size: 0.72rem; color: ${leftBorder}; flex-shrink: 0;"></i>
    </div>
  `;
};

window.renderOrderFieldAlertBannerHtml = function(order, opts = {}) {
  injectFieldAlertStyles();
  const info = window.getOrderFieldAlertInfo(order);
  if (!info.active) return '';

  const isAdmin = opts.isAdmin !== undefined ? Boolean(opts.isAdmin) : isCurrentUserAdminContext();
  const isObserver = isCurrentUserObserver();
  const isResp = info.isResponded;

  const gradBg = isResp
    ? 'linear-gradient(90deg, #eff6ff 0%, #f0fdf4 100%)'
    : 'linear-gradient(90deg, #fef2f2 0%, #fff7ed 100%)';
  const borderCol = isResp ? '#60a5fa' : '#ef4444';
  const leftBorderCol = isResp ? '#2563eb' : '#dc2626';
  const titleColor = isResp ? '#1e40af' : '#991b1b';
  const textColor = isResp ? '#1e3a8a' : '#7f1d1d';

  const skusRowsHtml = info.skus.length > 0
    ? `
      <div style="margin-top: 0.65rem; overflow-x: auto; background: rgba(255,255,255,0.88); border: 1px solid ${isResp ? '#bfdbfe' : '#fecaca'}; border-radius: 8px;">
        <table style="width: 100%; border-collapse: collapse; font-size: 0.78rem;">
          <thead>
            <tr style="border-bottom: 1px solid ${isResp ? '#dbeafe' : '#fee2e2'}; text-align: left; color: #64748b; font-size: 0.69rem; text-transform: uppercase;">
              <th style="padding: 0.38rem 0.55rem;">SKU Afectado</th>
              <th style="padding: 0.38rem 0.55rem;">Producto</th>
              <th style="padding: 0.38rem 0.55rem; text-align: center;">Pedido</th>
              <th style="padding: 0.38rem 0.55rem; text-align: center;">En Terreno</th>
              <th style="padding: 0.38rem 0.55rem;">Motivo / Detalle</th>
            </tr>
          </thead>
          <tbody>
            ${info.skus.map(s => {
              const ordered = Number(s.ordered_qty ?? s.quantity ?? 1);
              const found = Number(s.found_qty ?? 0);
              const skuTypeMeta = FIELD_ALERT_TYPES[s.issue_type] || info.typeMeta;
              const issueText = s.issue_label || skuTypeMeta.label;
              return `
                <tr style="border-bottom: 1px solid rgba(0,0,0,0.04);">
                  <td style="padding: 0.38rem 0.55rem; font-family: monospace; font-weight: 800; color: #b91c1c; white-space: nowrap;">${esc(s.sku || '-')}</td>
                  <td style="padding: 0.38rem 0.55rem; font-weight: 600; color: #1e293b;">${esc(s.name || '-')}</td>
                  <td style="padding: 0.38rem 0.55rem; text-align: center; font-weight: 700; color: #334155;">${ordered}</td>
                  <td style="padding: 0.38rem 0.55rem; text-align: center;">
                    <span style="display: inline-block; padding: 0.08rem 0.45rem; border-radius: 99px; font-weight: 800; background: ${found === 0 ? '#fee2e2' : '#ffedd5'}; color: ${found === 0 ? '#b91c1c' : '#c2410c'};">${found}</span>
                  </td>
                  <td style="padding: 0.38rem 0.55rem; color: #334155;">
                    <strong style="color: ${skuTypeMeta.color};">${esc(issueText)}</strong>
                    ${s.note ? `<div style="font-size: 0.74rem; color: #475569; margin-top: 1px;">${esc(s.note)}</div>` : ''}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    `
    : '';

  const responseBoxHtml = info.response
    ? `
      <div style="margin-top: 0.6rem; padding: 0.55rem 0.75rem; border-radius: 7px; background: rgba(255,255,255,0.92); border: 1px solid #93c5fd; border-left: 3.5px solid #2563eb; font-size: 0.8rem; color: #1e3a8a;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.2rem;">
          <strong><i class="ri-reply-fill" style="color: #2563eb;"></i> Última respuesta (${info.responseRole === 'admin' ? 'Admin' : 'Seller'} · ${esc(info.responseBy || '-')}):</strong>
          <span style="font-size: 0.72rem; color: #64748b;">${formatDateTimeCL(info.responseAt)}</span>
        </div>
        <div>${esc(info.response)}</div>
      </div>
    `
    : '';

  return `
    <div class="wms-field-alert-banner-card" style="margin-bottom: 1rem; background: ${gradBg}; border: 1.5px solid ${borderCol}; border-left: 5px solid ${leftBorderCol}; border-radius: 10px; padding: 0.9rem 1.05rem; box-shadow: 0 2px 10px rgba(220, 38, 38, 0.08);">
      <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 0.85rem; flex-wrap: wrap;">
        <div style="display: flex; align-items: flex-start; gap: 0.65rem; flex: 1; min-width: 250px;">
          <i class="${isResp ? 'ri-chat-check-fill' : 'ri-alarm-warning-fill'}" style="color: ${leftBorderCol}; font-size: 1.5rem; margin-top: 1px; flex-shrink: 0;"></i>
          <div style="flex: 1; min-width: 0;">
            <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
              <span style="font-weight: 900; color: ${titleColor}; font-size: 0.92rem; letter-spacing: 0.2px;">
                ${isResp ? '💬 ALERTA EN TERRENO RESPONDIDA — PENDIENTE REANUDAR EN PICKER' : `🚨 ALERTA EN TERRENO: ${esc(info.typeLabel.toUpperCase())}`}
              </span>
              <span style="font-size: 0.7rem; font-weight: 700; padding: 0.1rem 0.48rem; border-radius: 99px; background: rgba(255,255,255,0.85); color: ${titleColor}; border: 1px solid ${borderCol};">
                Reportado por ${esc(info.reportedBy)}${info.reportedAt ? ` · ${formatRelativeTimeEs(info.reportedAt)}` : ''}
              </span>
            </div>
            <div style="font-size: 0.82rem; color: ${textColor}; margin-top: 0.22rem; line-height: 1.4;">
              ${info.notes
                ? `<strong>Observación de bodega:</strong> ${esc(info.notes)}`
                : `El operario verificó un problema físico en bodega (${esc(info.summary)}). Puedes responder con instrucciones o modificar los ítems del pedido para destrabarlo.`}
            </div>
          </div>
        </div>
        ${!isObserver ? `
          <div style="display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap;">
            <button type="button" onclick="event.stopPropagation(); window.openOrderFieldAlertModal('${order.id}');"
                    style="background: ${leftBorderCol}; color: #ffffff; border: none; border-radius: 7px; padding: 0.44rem 0.82rem; font-size: 0.78rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem; box-shadow: 0 2px 6px rgba(0,0,0,0.12);">
              <i class="ri-chat-forward-line"></i> ${isAdmin ? 'Gestionar / Responder' : 'Responder Alerta'}
            </button>
            <button type="button" onclick="event.stopPropagation(); if(window.openEditOrderItemsModal) window.openEditOrderItemsModal('${order.id}');"
                    style="background: #ffffff; color: #4f46e5; border: 1.5px solid #818cf8; border-radius: 7px; padding: 0.42rem 0.78rem; font-size: 0.78rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-edit-line"></i> Modificar Ítems
            </button>
          </div>
        ` : ''}
      </div>
      ${skusRowsHtml}
      ${responseBoxHtml}
    </div>
  `;
};

// =========================================================================
// 3. SINCRONIZACIÓN EN VIVO HACIA PICKER (active_orders)
// =========================================================================
window.syncFieldAlertStateToPicker = async function(order, alertState, options = {}) {
  const pickerClient = getPickerClient();
  if (!pickerClient || !order) return false;

  const orderNo = String(order.external_order_number || order.id || '').trim();
  const variants = normalizeOrderNumberVariants(orderNo);
  if (variants.length === 0) return false;

  try {
    const { data: rows, error } = await pickerClient
      .from('active_orders')
      .select('id, comercio, sheet_status, observation, field_alert_data')
      .in('order_number', variants);

    if (error || !Array.isArray(rows) || rows.length === 0) {
      return false;
    }

    const matchingRows = rows.filter(r => areCommercesCompatibleLocal(order.comercio, r.comercio));
    const targetIds = (matchingRows.length > 0 ? matchingRows : rows).map(r => r.id).filter(Boolean);
    if (targetIds.length === 0) return false;

    const existingData = (matchingRows[0]?.field_alert_data && typeof matchingRows[0].field_alert_data === 'object')
      ? matchingRows[0].field_alert_data
      : {};
    const existingObs = String(matchingRows[0]?.observation || '');
    const cleanedObs = existingObs
      .replace(/(?:🚨|💬|✅)?\s*\[(?:ALERTA TERRENO|RESPUESTA WMS)[^\]]*\]\s*(?:\|\s*)?/gi, '')
      .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
      .trim();

    if (options.clearAlert) {
      const resolvedData = {
        ...existingData,
        status: 'resuelta',
        resolved_by: alertState?.actor_name || alertState?.resolved_by || 'WMS',
        resolved_at: alertState?.resolved_at || new Date().toISOString(),
        resolution_summary: alertState?.message || alertState?.resolution_summary || 'Alerta resuelta desde WMS'
      };
      const finalObs = options.resumeBanner
        ? (`✅ [RESPUESTA WMS: ${options.resumeBanner}]${cleanedObs ? ' | ' + cleanedObs : ''}`).slice(0, 1000)
        : cleanedObs;

      await pickerClient
        .from('active_orders')
        .update({
          has_field_alert: false,
          field_alert_status: 'resuelta',
          field_alert_data: resolvedData,
          sheet_status: 'EN PREPARACIÓN',
          observation: finalObs
        })
        .in('id', targetIds);
      return true;
    }

    const updatedData = {
      ...existingData,
      alert_id: alertState?.alert_id || existingData.alert_id || order.picker_alert_id || null,
      status: alertState?.status || 'respondida',
      reason_label: existingData.reason_label || order.picker_alert_summary || 'Alerta en terreno',
      affected_skus: existingData.affected_skus || order.picker_alert_skus || [],
      response_text: alertState?.response_text || order.picker_alert_response || '',
      response_by: alertState?.response_by || order.picker_alert_response_by || '',
      response_role: alertState?.response_role || order.picker_alert_response_role || '',
      response_at: alertState?.response_at || order.picker_alert_response_at || new Date().toISOString(),
      action_label: alertState?.action_label || 'Respuesta WMS',
      items_modified: Boolean(options.itemsModified || existingData.items_modified)
    };

    const roleTag = updatedData.response_role === 'admin' ? 'Admin' : 'Seller';
    const bannerPrefix = `💬 [RESPUESTA WMS (${roleTag}): ${String(updatedData.response_text || updatedData.action_label).slice(0, 180)}]`;
    const newObs = `${bannerPrefix}${cleanedObs ? ' | ' + cleanedObs : ''}`.slice(0, 1000);

    await pickerClient
      .from('active_orders')
      .update({
        has_field_alert: true,
        field_alert_status: updatedData.status,
        field_alert_data: updatedData,
        sheet_status: updatedData.status === 'abierta' ? 'Alerta Stock (Terreno)' : 'Alerta Respondida (WMS)',
        observation: newObs
      })
      .in('id', targetIds);

    return true;
  } catch (err) {
    console.warn('[field_alerts] Error sincronizando estado de alerta hacia Picker:', err);
    return false;
  }
};

/**
 * Sincroniza hacia Picker los ítems recién editados por un Seller (o Admin en contexto donde
 * admin.js no está cargado) y registra automáticamente la respuesta en `order_field_alerts`.
 */
window.syncEditedAlertOrderToPicker = async function(order, changesList = [], comment = '', isAdmin = false) {
  if (!order || !order.id) return false;

  const changesSummary = Array.isArray(changesList) && changesList.length > 0
    ? changesList.slice(0, 5).join(' · ')
    : 'Ítems del pedido actualizados';
  const msg = comment ? `${changesSummary}. Nota: ${comment}` : changesSummary;

  // 1. Registrar respuesta automática en WMS (order_field_alerts + orders + Web Push a contraparte)
  let rpcResData = null;
  if (window.hasOrderFieldAlert(order)) {
    try {
      const { data, error } = await supabase.rpc('respond_order_field_alert', {
        p_order_id: order.id,
        p_action_type: 'items_modified',
        p_action_label: isAdmin ? 'Ítems modificados por Admin' : 'Ítems modificados por Seller',
        p_message: msg,
        p_resolve: false
      });
      if (!error && data && data.ok) {
        rpcResData = data;
        applyAlertSummaryToMemoryOrders(order.id, {
          picker_alert_active: data.picker_alert_active,
          picker_alert_status: data.picker_alert_status,
          picker_alert_response: data.picker_alert_response,
          picker_alert_response_by: data.picker_alert_response_by,
          picker_alert_response_role: data.picker_alert_response_role,
          picker_alert_response_at: data.picker_alert_response_at,
          picker_status: 'Alerta Respondida (WMS)'
        });
      }
    } catch (rpcErr) {
      console.warn('[field_alerts] Aviso registrando edición en respond_order_field_alert:', rpcErr);
    }
  }

  // 2. Propagar los nuevos ítems al Sistema Picker
  if (String(order.estado_wms || '').trim() === 'En preparación') {
    if (typeof window.propagateOrderUpdateToPicker === 'function') {
      await window.propagateOrderUpdateToPicker(order, { itemsChanged: true });
      if (window.hasOrderFieldAlert(order)) {
        await window.syncFieldAlertStateToPicker(order, {
          status: 'respondida',
          response_text: rpcResData?.picker_alert_response || msg,
          response_by: rpcResData?.picker_alert_response_by || (isAdmin ? 'Admin' : 'Seller'),
          response_role: rpcResData?.picker_alert_response_role || (isAdmin ? 'admin' : 'seller'),
          response_at: rpcResData?.picker_alert_response_at || new Date().toISOString(),
          action_label: isAdmin ? 'Ítems modificados por Admin' : 'Ítems modificados por Seller'
        }, { clearAlert: false, itemsModified: true });
      }
      return true;
    }

    // Fallback directo para Portal Seller (donde admin.js no está cargado)
    const pickerClient = getPickerClient();
    if (!pickerClient) return false;

    const orderNo = String(order.external_order_number || order.id).trim();
    const variants = normalizeOrderNumberVariants(orderNo);
    try {
      const { data: existingRows } = await pickerClient
        .from('active_orders')
        .select('*')
        .in('order_number', variants);

      const matched = (existingRows || []).filter(r => areCommercesCompatibleLocal(order.comercio, r.comercio));
      const baseRow = matched[0] || (existingRows || [])[0] || null;
      if (!baseRow) return false;

      const idsToDelete = (matched.length > 0 ? matched : existingRows).map(r => r.id).filter(Boolean);
      const { data: freshItems } = await supabase
        .from('order_items')
        .select('quantity, product_id, warehouse_id, is_picking_request, products(id, sku, name, image_url, options, is_virtual, barcode, barcode_wms, send_barcode_wms_to_picker, picking_match_strict, alias, send_alias_to_picker, color, talla, variable_1, variable_2)')
        .eq('order_id', order.id);

      const physical = (freshItems || []).filter(oi => !oi.products?.is_virtual && !oi.is_picking_request);
      if (physical.length === 0) return false;

      const totu = physical.reduce((s, oi) => s + (parseInt(oi.quantity, 10) || 0), 0) || 1;
      const roleTag = isAdmin ? 'Admin' : 'Seller';
      const responseText = rpcResData?.picker_alert_response || msg;
      const alertData = {
        ...(baseRow.field_alert_data && typeof baseRow.field_alert_data === 'object' ? baseRow.field_alert_data : {}),
        alert_id: order.picker_alert_id || baseRow.field_alert_data?.alert_id || null,
        status: 'respondida',
        reason_label: order.picker_alert_summary || baseRow.field_alert_data?.reason_label || 'Alerta en terreno',
        affected_skus: order.picker_alert_skus || baseRow.field_alert_data?.affected_skus || [],
        response_text: responseText,
        response_by: rpcResData?.picker_alert_response_by || roleTag,
        response_role: rpcResData?.picker_alert_response_role || (isAdmin ? 'admin' : 'seller'),
        response_at: rpcResData?.picker_alert_response_at || new Date().toISOString(),
        action_label: `Ítems modificados por ${roleTag}`,
        items_modified: true
      };

      const cleanedObs = String(baseRow.observation || '')
        .replace(/(?:🚨|💬|✅|⚠️)?\s*\[(?:ALERTA TERRENO|RESPUESTA WMS|MODIFICADO)[^\]]*\]\s*(?:\|\s*)?/gi, '')
        .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
        .trim();
      const newObs = `💬 [RESPUESTA WMS (${roleTag} modificó ítems): ${String(msg).slice(0, 180)}]${cleanedObs ? ' | ' + cleanedObs : ''}`.slice(0, 1000);

      const newPayloads = physical.map(oi => {
        const prod = oi.products || {};
        const opt = prod.options || {};
        const codes = [];
        const seen = new Set();
        const addC = v => {
          const c = String(v || '').trim();
          if (c && !seen.has(c.toUpperCase())) {
            seen.add(c.toUpperCase());
            codes.push(c);
          }
        };
        addC(prod.sku);
        if (prod.barcode_wms && prod.send_barcode_wms_to_picker !== false) addC(prod.barcode_wms);
        addC(prod.barcode);
        const skuVal = codes.join(' | ') || 'SKU-TEMP';
        const prodName = (prod.send_alias_to_picker && prod.alias && prod.alias.trim())
          ? prod.alias.trim()
          : (prod.name || 'Producto WMS');

        return {
          sucursal: baseRow.sucursal || order.sucursal_pickeo || 'Sucursal Ñuñoa',
          order_number: baseRow.order_number || orderNo,
          agenda: baseRow.agenda || order.agenda || 'STK',
          quantity: parseInt(oi.quantity, 10) || 1,
          sku: skuVal,
          name: prodName,
          color: (prod.color || opt.color || null) ? String(prod.color || opt.color).trim() : null,
          color_bg: opt.color_bg || null,
          color_text: opt.color_text || null,
          talla: (opt.talla || opt.size || prod.talla || null) ? String(opt.talla || opt.size || prod.talla).trim() : null,
          manga: (prod.variable_1 || opt.var1 || opt.manga || null) ? String(prod.variable_1 || opt.var1 || opt.manga).trim() : null,
          cuello: (prod.variable_2 || opt.var2 || opt.cuello || null) ? String(prod.variable_2 || opt.var2 || opt.cuello).trim() : null,
          client_name: baseRow.client_name || order.customer_name || 'Sin nombre',
          tracking: baseRow.tracking || order.tracking_number || '',
          operator: baseRow.operator || order.operador || '',
          totu,
          sheet_status: 'Alerta Respondida (WMS)',
          observation: newObs,
          contact_data_q: baseRow.contact_data_q || order.customer_email || '',
          contact_data_r: baseRow.contact_data_r || order.customer_phone || '',
          contact_data_s: baseRow.contact_data_s || order.shipping_address || '',
          contact_data_t: baseRow.contact_data_t || order.shipping_city || '',
          contact_data_u: baseRow.contact_data_u || order.shipping_complement || '',
          extra_col_v: prod.image_url || '',
          comercio: baseRow.comercio || order.comercio || '',
          created_by: `Modificado por ${roleTag} (WMS)`,
          edited: true,
          picking_match_strict: Boolean(baseRow.picking_match_strict || prod.picking_match_strict),
          has_picking_requests: Boolean(baseRow.has_picking_requests),
          picking_requests_json: baseRow.picking_requests_json || null,
          picking_requests_confirmed: Boolean(baseRow.picking_requests_confirmed),
          picking_requests_operator: baseRow.picking_requests_operator || null,
          picking_requests_confirmed_at: baseRow.picking_requests_confirmed_at || null,
          platform: baseRow.platform || null,
          platform_logo: baseRow.platform_logo || null,
          shipping_method: baseRow.shipping_method || null,
          payment_status: baseRow.payment_status || null,
          coverage: baseRow.coverage || null,
          order_tags: baseRow.order_tags || null,
          order_sla: baseRow.order_sla || null,
          platform_created_at: baseRow.platform_created_at || order.created_at || null,
          is_priority: Boolean(baseRow.is_priority),
          priority_reason: baseRow.priority_reason || null,
          priority_at: baseRow.priority_at || null,
          priority_by: baseRow.priority_by || null,
          has_field_alert: true,
          field_alert_status: 'respondida',
          field_alert_type: order.picker_alert_type || baseRow.field_alert_type || 'sin_stock_terreno',
          field_alert_data: alertData
        };
      });

      if (idsToDelete.length > 0) {
        await pickerClient.from('active_orders').delete().in('id', idsToDelete);
      }
      const { error: insErr } = await pickerClient.from('active_orders').insert(newPayloads);
      if (insErr) {
        console.warn('[field_alerts] Error reinsertando pedido editado por Seller en Picker:', insErr.message);
        return false;
      }
      return true;
    } catch (e) {
      console.warn('[field_alerts] Excepción en syncEditedAlertOrderToPicker:', e);
      return false;
    }
  }

  return true;
};

// =========================================================================
// 4. MODAL INTERACTIVO DE GESTIÓN Y RESOLUCIÓN (ADMIN & SELLER)
// =========================================================================
window.openOrderFieldAlertModal = async function(orderId) {
  injectFieldAlertStyles();
  if (!orderId || !window.Swal) return;

  const isAdmin = isCurrentUserAdminContext();
  const isObserver = isCurrentUserObserver();

  Swal.fire({
    title: 'Cargando alerta en terreno...',
    allowOutsideClick: false,
    didOpen: () => Swal.showLoading()
  });

  try {
    let order = findOrderInMemory(orderId);
    const [orderRes, alertRes] = await Promise.all([
      supabase
        .from('orders')
        .select('id, external_order_number, comercio, sucursal_pickeo, estado_wms, status, picker_status, picker_operator, picker_alert_active, picker_alert_status, picker_alert_type, picker_alert_summary, picker_alert_skus, picker_alert_notes, picker_alert_by, picker_alert_at, picker_alert_response, picker_alert_response_by, picker_alert_response_role, picker_alert_response_at, picker_alert_id, order_items(id, quantity, product_id, warehouse_id, products(id, sku, name, image_url))')
        .eq('id', orderId)
        .maybeSingle(),
      supabase
        .from('order_field_alerts')
        .select('*')
        .eq('order_id', orderId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
    ]);

    if (orderRes.data) {
      order = { ...(order || {}), ...orderRes.data };
    }
    if (!order) {
      Swal.fire('No encontrado', 'No se encontró el pedido especificado.', 'warning');
      return;
    }

    const alertRow = alertRes.data || null;
    const info = window.getOrderFieldAlertInfo(order);
    const affectedSkus = (alertRow && Array.isArray(alertRow.affected_skus) && alertRow.affected_skus.length > 0)
      ? alertRow.affected_skus
      : info.skus;
    const responses = (alertRow && Array.isArray(alertRow.responses)) ? alertRow.responses : [];
    const currentStatus = String(alertRow?.status || info.status || 'abierta').toLowerCase();
    const isResolved = currentStatus === 'resuelta';
    const orderNum = order.external_order_number || String(order.id).slice(0, 8);

    const statusPillHtml = isResolved
      ? `<span style="background: #dcfce7; color: #166534; border: 1px solid #86efac; padding: 0.16rem 0.6rem; border-radius: 99px; font-size: 0.72rem; font-weight: 800;"><i class="ri-checkbox-circle-fill"></i> RESUELTA</span>`
      : (currentStatus === 'respondida'
          ? `<span style="background: #dbeafe; color: #1d4ed8; border: 1px solid #93c5fd; padding: 0.16rem 0.6rem; border-radius: 99px; font-size: 0.72rem; font-weight: 800;"><i class="ri-chat-check-fill"></i> RESPONDIDA (PENDIENTE REANUDAR)</span>`
          : `<span style="background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; padding: 0.16rem 0.6rem; border-radius: 99px; font-size: 0.72rem; font-weight: 800;"><i class="ri-alarm-warning-fill"></i> ABIERTA · REQUIERE ACCIÓN</span>`);

    const skusHtml = affectedSkus.length > 0
      ? `
        <div style="margin-bottom: 0.85rem; border: 1px solid #fecaca; border-radius: 8px; overflow: hidden; background: var(--color-surface, #ffffff);">
          <div style="background: #fef2f2; color: #991b1b; padding: 0.45rem 0.7rem; font-size: 0.75rem; font-weight: 800; display: flex; align-items: center; justify-content: space-between;">
            <span><i class="ri-box-3-line"></i> SKU(s) con problema verificado en terreno (${affectedSkus.length})</span>
            <span style="font-weight: 600; color: #b91c1c;">${esc(alertRow?.sucursal || order.sucursal_pickeo || 'Bodega')}</span>
          </div>
          <div style="overflow-x: auto;">
            <table style="width: 100%; border-collapse: collapse; font-size: 0.8rem;">
              <thead>
                <tr style="border-bottom: 1px solid #fee2e2; color: #64748b; font-size: 0.7rem; text-transform: uppercase; text-align: left;">
                  <th style="padding: 0.4rem 0.6rem;">SKU</th>
                  <th style="padding: 0.4rem 0.6rem;">Producto</th>
                  <th style="padding: 0.4rem 0.5rem; text-align: center;">Pedido</th>
                  <th style="padding: 0.4rem 0.5rem; text-align: center;">En Terreno</th>
                  <th style="padding: 0.4rem 0.6rem;">Motivo / Observación</th>
                </tr>
              </thead>
              <tbody>
                ${affectedSkus.map(s => {
                  const ordered = Number(s.ordered_qty ?? s.quantity ?? 1);
                  const found = Number(s.found_qty ?? 0);
                  const meta = FIELD_ALERT_TYPES[s.issue_type] || info.typeMeta;
                  return `
                    <tr style="border-bottom: 1px solid var(--color-border, #f1f5f9);">
                      <td style="padding: 0.45rem 0.6rem; font-family: monospace; font-weight: 800; color: #dc2626; white-space: nowrap;">${esc(s.sku || '-')}</td>
                      <td style="padding: 0.45rem 0.6rem; color: var(--color-text-main); font-weight: 600;">${esc(s.name || '-')}</td>
                      <td style="padding: 0.45rem 0.5rem; text-align: center; font-weight: 700;">${ordered}</td>
                      <td style="padding: 0.45rem 0.5rem; text-align: center;">
                        <span style="padding: 0.1rem 0.45rem; border-radius: 99px; font-weight: 800; background: ${found === 0 ? '#fee2e2' : '#ffedd5'}; color: ${found === 0 ? '#b91c1c' : '#c2410c'};">${found}</span>
                      </td>
                      <td style="padding: 0.45rem 0.6rem;">
                        <div style="font-weight: 700; color: ${meta.color}; font-size: 0.76rem;">${esc(s.issue_label || meta.label)}</div>
                        ${s.note ? `<div style="font-size: 0.74rem; color: var(--color-text-muted); margin-top: 2px;">${esc(s.note)}</div>` : ''}
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `
      : `
        <div style="margin-bottom: 0.85rem; padding: 0.65rem 0.8rem; border-radius: 8px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; font-size: 0.82rem;">
          <strong>${esc(info.summary)}</strong>
          ${info.notes ? `<div style="margin-top: 0.25rem; color: #7f1d1d;">${esc(info.notes)}</div>` : ''}
        </div>
      `;

    const timelineHtml = responses.length > 0
      ? `
        <div style="margin-bottom: 0.9rem;">
          <div style="font-size: 0.76rem; font-weight: 800; color: var(--color-text-muted); text-transform: uppercase; letter-spacing: 0.3px; margin-bottom: 0.35rem;">
            <i class="ri-history-line"></i> Bitácora de Reporte y Respuestas (${responses.length})
          </div>
          <div class="wms-field-alert-timeline">
            ${responses.map(r => {
              const role = String(r.actor_role || 'picker').toLowerCase();
              const cls = role === 'admin' ? 'wms-field-alert-msg--admin' : (role === 'seller' ? 'wms-field-alert-msg--seller' : 'wms-field-alert-msg--picker');
              const roleBadge = role === 'admin'
                ? `<span style="background: #dcfce7; color: #166534; padding: 1px 6px; border-radius: 4px; font-size: 0.66rem; font-weight: 800;">ADMIN</span>`
                : (role === 'seller'
                    ? `<span style="background: #dbeafe; color: #1d4ed8; padding: 1px 6px; border-radius: 4px; font-size: 0.66rem; font-weight: 800;">SELLER</span>`
                    : `<span style="background: #fee2e2; color: #b91c1c; padding: 1px 6px; border-radius: 4px; font-size: 0.66rem; font-weight: 800;">PICKER</span>`);
              return `
                <div class="wms-field-alert-msg ${cls}">
                  <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.2rem; flex-wrap: wrap;">
                    <div style="display: flex; align-items: center; gap: 0.35rem; font-weight: 700; font-size: 0.77rem;">
                      ${roleBadge}
                      <span>${esc(r.actor_name || 'Sistema')}</span>
                      <span style="color: var(--color-text-muted); font-weight: 600;">· ${esc(r.action_label || '')}</span>
                    </div>
                    <span style="font-size: 0.7rem; color: var(--color-text-muted);">${formatDateTimeCL(r.created_at)}</span>
                  </div>
                  ${r.message ? `<div style="color: var(--color-text-main); white-space: pre-wrap;">${esc(r.message)}</div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </div>
      `
      : '';

    const actionFormHtml = !isObserver
      ? `
        <div style="padding: 0.8rem 0.9rem; background: var(--color-surface, #ffffff); border: 1.5px solid var(--color-border, #e2e8f0); border-radius: 9px;">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.6rem;">
            <span style="font-size: 0.82rem; font-weight: 800; color: var(--color-text-main);">
              <i class="ri-tools-line" style="color: #4f46e5;"></i> Acciones y Respuesta
            </span>
            <button type="button" id="btn-field-alert-edit-items"
                    style="background: rgba(79, 70, 229, 0.1); color: #4f46e5; border: 1.5px solid #818cf8; border-radius: 7px; padding: 0.34rem 0.72rem; font-size: 0.76rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.3rem;">
              <i class="ri-edit-box-line"></i> Modificar Ítems del Pedido
            </button>
          </div>

          <div style="font-size: 0.74rem; font-weight: 700; color: var(--color-text-muted); margin-bottom: 0.35rem;">Selecciona una instrucción rápida (opcional):</div>
          <div id="field-alert-presets-wrap" style="display: flex; flex-wrap: wrap; gap: 0.35rem; margin-bottom: 0.6rem;">
            ${QUICK_RESPONSE_PRESETS.map((p, i) => `
              <button type="button" class="wms-field-alert-chip ${i === 0 ? 'is-selected' : ''}" data-preset-key="${p.key}" data-preset-label="${esc(p.label)}" data-preset-hint="${esc(p.hint)}">
                ${esc(p.label)}
              </button>
            `).join('')}
          </div>

          <textarea id="field-alert-response-textarea" rows="3"
                    placeholder="${esc(QUICK_RESPONSE_PRESETS[0].hint)}"
                    style="width: 100%; box-sizing: border-box; padding: 0.55rem 0.7rem; border-radius: 7px; border: 1.5px solid var(--color-border, #cbd5e1); background: var(--color-bg, #f8fafc); color: var(--color-text-main, #1e293b); font-size: 0.83rem; font-family: inherit; resize: vertical;"></textarea>

          <div style="display: flex; align-items: center; justify-content: flex-end; gap: 0.5rem; flex-wrap: wrap; margin-top: 0.7rem;">
            <button type="button" id="btn-field-alert-send-reply"
                    style="background: #2563eb; color: #ffffff; border: none; border-radius: 7px; padding: 0.48rem 0.95rem; font-size: 0.8rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem;">
              <i class="ri-send-plane-fill"></i> Enviar Respuesta a ${isAdmin ? 'Seller y Picker' : 'Admin y Picker'}
            </button>
            ${isAdmin && !isResolved ? `
              <button type="button" id="btn-field-alert-resolve"
                      style="background: #059669; color: #ffffff; border: none; border-radius: 7px; padding: 0.48rem 0.95rem; font-size: 0.8rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem;">
                <i class="ri-checkbox-circle-fill"></i> Resolver y Reanudar en Picker
              </button>
            ` : ''}
            ${isAdmin && isResolved ? `
              <button type="button" id="btn-field-alert-reopen"
                      style="background: #dc2626; color: #ffffff; border: none; border-radius: 7px; padding: 0.48rem 0.95rem; font-size: 0.8rem; font-weight: 800; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem;">
                <i class="ri-refresh-line"></i> Reabrir Alerta
              </button>
            ` : ''}
          </div>
        </div>
      `
      : '';

    await Swal.fire({
      title: `<div style="display:flex; align-items:center; justify-content:center; gap:0.5rem; font-size:1.1rem;"><i class="ri-alarm-warning-fill" style="color:#dc2626;"></i> Alerta en Terreno · Pedido #${esc(orderNum)}</div>`,
      width: '740px',
      showConfirmButton: false,
      showCloseButton: true,
      html: `
        <div style="text-align: left; font-size: 0.85rem; color: var(--color-text-main);">
          <div style="display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.75rem; padding-bottom: 0.6rem; border-bottom: 1px solid var(--color-border, #e2e8f0);">
            <div style="display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;">
              <strong style="font-size: 0.86rem;">${esc(order.comercio || '-')}</strong>
              <span style="font-size: 0.74rem; color: var(--color-text-muted);">· Estado WMS: <strong>${esc(order.estado_wms || 'En preparación')}</strong></span>
              <span style="font-size: 0.74rem; color: var(--color-text-muted);">· Reportó: <strong>${esc(alertRow?.picker_operator || info.reportedBy)}</strong> (${formatDateTimeCL(alertRow?.created_at || info.reportedAt)})</span>
            </div>
            ${statusPillHtml}
          </div>

          ${alertRow?.picker_notes || info.notes ? `
            <div style="margin-bottom: 0.75rem; padding: 0.55rem 0.75rem; background: #fffbeb; border: 1px solid #fcd34d; border-radius: 7px; font-size: 0.8rem; color: #78350f;">
              <strong><i class="ri-chat-quote-line"></i> Nota del operario Picker:</strong> ${esc(alertRow?.picker_notes || info.notes)}
            </div>
          ` : ''}

          ${skusHtml}
          ${timelineHtml}
          ${actionFormHtml}
        </div>
      `,
      didOpen: () => {
        let selectedPresetLabel = QUICK_RESPONSE_PRESETS[0].label;
        const textarea = document.getElementById('field-alert-response-textarea');
        const chips = document.querySelectorAll('#field-alert-presets-wrap .wms-field-alert-chip');

        chips.forEach(chip => {
          chip.addEventListener('click', () => {
            chips.forEach(c => c.classList.remove('is-selected'));
            chip.classList.add('is-selected');
            selectedPresetLabel = chip.getAttribute('data-preset-label') || 'Respuesta';
            const hint = chip.getAttribute('data-preset-hint') || '';
            if (textarea && hint) textarea.placeholder = hint;
          });
        });

        const editBtn = document.getElementById('btn-field-alert-edit-items');
        if (editBtn) {
          editBtn.addEventListener('click', () => {
            Swal.close();
            if (typeof window.openEditOrderItemsModal === 'function') {
              window.openEditOrderItemsModal(order.id);
            }
          });
        }

        const submitAction = async ({ actionType, actionLabel, resolve, requireMessage }) => {
          const msg = (textarea?.value || '').trim();
          if (requireMessage && !msg) {
            if (textarea) {
              textarea.style.borderColor = '#dc2626';
              textarea.focus();
            }
            Swal.showValidationMessage('Por favor escribe una respuesta o instrucción para el equipo.');
            return;
          }

          Swal.fire({
            title: resolve ? 'Resolviendo y reanudando en Picker...' : 'Enviando respuesta...',
            allowOutsideClick: false,
            didOpen: () => Swal.showLoading()
          });

          try {
            const { data, error } = await supabase.rpc('respond_order_field_alert', {
              p_order_id: order.id,
              p_action_type: actionType,
              p_action_label: actionLabel,
              p_message: msg,
              p_resolve: resolve
            });

            if (error) throw error;
            if (!data || !data.ok) throw new Error(data?.error || 'No se pudo guardar la respuesta.');

            const patch = {
              picker_alert_active: data.picker_alert_active,
              picker_alert_status: data.picker_alert_status,
              picker_alert_response: data.picker_alert_response,
              picker_alert_response_by: data.picker_alert_response_by,
              picker_alert_response_role: data.picker_alert_response_role,
              picker_alert_response_at: data.picker_alert_response_at,
              picker_status: resolve ? 'EN PREPARACIÓN' : (actionType === 'reopen' ? 'Alerta Stock (Terreno)' : 'Alerta Respondida (WMS)')
            };
            Object.assign(order, patch);
            applyAlertSummaryToMemoryOrders(order.id, patch);

            // Sincronizar en vivo hacia Picker active_orders
            if (resolve && typeof window.sendSingleOrderToPicker === 'function' && order.estado_wms === 'En preparación') {
              await window.syncFieldAlertStateToPicker(order, {
                resolved_by: data.picker_alert_response_by,
                resolved_at: data.picker_alert_response_at,
                resolution_summary: data.picker_alert_response
              }, { clearAlert: true, resumeBanner: msg ? msg.slice(0, 120) : 'Alerta resuelta, listo para pickear' });
            } else {
              await window.syncFieldAlertStateToPicker(order, {
                status: data.picker_alert_status,
                response_text: data.picker_alert_response,
                response_by: data.picker_alert_response_by,
                response_role: data.picker_alert_response_role,
                response_at: data.picker_alert_response_at,
                action_label: actionLabel
              }, {
                clearAlert: Boolean(resolve),
                resumeBanner: resolve ? (msg || 'Alerta resuelta, listo para pickear') : ''
              });
            }

            refreshAllOrderViews(order.id);

            Swal.fire({
              toast: true,
              position: 'top-end',
              icon: 'success',
              title: resolve
                ? `Alerta resuelta · Pedido #${orderNum} reanudado en Picker`
                : `Respuesta enviada · Pedido #${orderNum}`,
              showConfirmButton: false,
              timer: 3200,
              timerProgressBar: true
            });
          } catch (submitErr) {
            console.error('[field_alerts] Error enviando respuesta:', submitErr);
            Swal.fire('Error', submitErr.message || 'No se pudo procesar la acción.', 'error');
          }
        };

        const replyBtn = document.getElementById('btn-field-alert-send-reply');
        if (replyBtn) {
          replyBtn.addEventListener('click', () => submitAction({
            actionType: 'instruction',
            actionLabel: selectedPresetLabel || 'Respuesta registrada',
            resolve: false,
            requireMessage: true
          }));
        }

        const resolveBtn = document.getElementById('btn-field-alert-resolve');
        if (resolveBtn) {
          resolveBtn.addEventListener('click', () => submitAction({
            actionType: 'resolved',
            actionLabel: selectedPresetLabel || 'Alerta resuelta por Admin',
            resolve: true,
            requireMessage: false
          }));
        }

        const reopenBtn = document.getElementById('btn-field-alert-reopen');
        if (reopenBtn) {
          reopenBtn.addEventListener('click', () => submitAction({
            actionType: 'reopen',
            actionLabel: 'Alerta reabierta por Admin',
            resolve: false,
            requireMessage: false
          }));
        }
      }
    });
  } catch (err) {
    console.error('[openOrderFieldAlertModal] Error:', err);
    Swal.fire('Error', 'No se pudo cargar el detalle de la alerta: ' + (err.message || err), 'error');
  }
};

// =========================================================================
// 5. FILTROS RÁPIDOS DE TORRE DE CONTROL Y PORTAL SELLER
// =========================================================================
window.toggleWmsFieldAlertFilter = function(event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const select = document.getElementById('filter-order-tag');
  if (!select) return;
  const current = select.value || '';
  if (current === 'ALERTA TERRENO (ABIERTA)' || current === 'ALERTA TERRENO (RESPONDIDA)') {
    select.value = '';
  } else {
    const orders = window.loadedOrders || [];
    const hasOpen = orders.some(o => o && o.picker_alert_active === true && String(o.picker_alert_status || 'abierta') !== 'respondida');
    const targetTag = hasOpen ? 'ALERTA TERRENO (ABIERTA)' : 'ALERTA TERRENO (RESPONDIDA)';
    let exists = false;
    for (let i = 0; i < select.options.length; i++) {
      if (select.options[i].value === targetTag) { exists = true; break; }
    }
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = targetTag;
      opt.textContent = targetTag;
      select.appendChild(opt);
    }
    select.value = targetTag;
  }
  if (typeof window.setWmsTab === 'function' && window.wmsActiveTab !== 'Todos' && window.wmsActiveTab !== 'En preparación') {
    window.wmsActiveTab = 'En preparación';
  }
  if (typeof window.applyWmsFiltersAndRender === 'function') {
    window.applyWmsFiltersAndRender();
  }
};

window.toggleClientFieldAlertFilter = function(event) {
  if (event) {
    event.stopPropagation();
    event.preventDefault();
  }
  const select = document.getElementById('filter-client-order-tag');
  if (!select) return;
  const current = select.value || '';
  if (current === 'ALERTA TERRENO (ABIERTA)' || current === 'ALERTA TERRENO (RESPONDIDA)') {
    select.value = '';
  } else {
    const orders = window.clientLoadedOrders || [];
    const hasOpen = orders.some(o => o && o.picker_alert_active === true && String(o.picker_alert_status || 'abierta') !== 'respondida');
    const targetTag = hasOpen ? 'ALERTA TERRENO (ABIERTA)' : 'ALERTA TERRENO (RESPONDIDA)';
    let exists = false;
    for (let i = 0; i < select.options.length; i++) {
      if (select.options[i].value === targetTag) { exists = true; break; }
    }
    if (!exists) {
      const opt = document.createElement('option');
      opt.value = targetTag;
      opt.textContent = targetTag;
      select.appendChild(opt);
    }
    select.value = targetTag;
    if (window.clientWmsActiveTab && window.clientWmsActiveTab !== 'Todos' && window.clientWmsActiveTab !== 'En preparación') {
      window.clientWmsActiveTab = 'Todos';
    }
  }
  window.clientWmsCurrentPage = 1;
  if (typeof window.applyClientWmsFiltersAndRender === 'function') {
    window.applyClientWmsFiltersAndRender();
  }
};

// =========================================================================
// 6. SUSCRIPCIÓN REALTIME A order_field_alerts (ADMIN Y SELLER EN VIVO)
// =========================================================================
window.initWmsFieldAlertsRealtime = function() {
  if (window._wmsFieldAlertsRealtimeChannel) return;
  if (!supabase || typeof supabase.channel !== 'function') return;

  try {
    const channel = supabase
      .channel('wms_order_field_alerts_live')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'order_field_alerts' },
        (payload) => {
          const row = payload?.new;
          if (!row || !row.order_id) return;

          const isAdmin = isCurrentUserAdminContext();
          if (!isAdmin) {
            const rawCom = String(window.currentUserProfile?.comercio || window.currentCompany || '').toLowerCase();
            if (rawCom && rawCom !== 'all') {
              const allowed = rawCom.split(',').map(s => s.trim()).filter(Boolean);
              const rowCom = String(row.comercio || '').trim().toLowerCase();
              if (rowCom && !allowed.includes(rowCom)) return;
            }
          }

          const isActive = row.status === 'abierta' || row.status === 'respondida';
          const skuSummary = Array.isArray(row.affected_skus) && row.affected_skus.length > 0
            ? row.affected_skus.map(s => `${s.sku || 'SKU'} (${s.found_qty ?? 0}/${s.ordered_qty ?? 1})`).join(', ')
            : '';
          const summary = `${row.reason_label || 'Alerta en terreno'}${skuSummary ? ': ' + skuSummary : ''}`;
          const lastResp = Array.isArray(row.responses) && row.responses.length > 0
            ? row.responses[row.responses.length - 1]
            : null;

          applyAlertSummaryToMemoryOrders(row.order_id, {
            picker_alert_active: isActive,
            picker_alert_status: row.status,
            picker_alert_type: row.alert_type,
            picker_alert_summary: summary,
            picker_alert_skus: row.affected_skus || [],
            picker_alert_notes: row.picker_notes || null,
            picker_alert_by: row.picker_operator || null,
            picker_alert_at: row.created_at || new Date().toISOString(),
            picker_alert_id: row.id,
            picker_alert_response: lastResp && lastResp.actor_role !== 'picker'
              ? `${lastResp.action_label || 'Respuesta'}${lastResp.message ? ': ' + lastResp.message : ''}`
              : (row.resolution_summary || null),
            picker_alert_response_by: row.last_response_by || null,
            picker_alert_response_role: row.last_response_role || null,
            picker_alert_response_at: row.last_response_at || null,
            picker_status: row.status === 'resuelta'
              ? 'EN PREPARACIÓN'
              : (row.status === 'respondida' ? 'Alerta Respondida (WMS)' : 'Alerta Stock (Terreno)')
          });

          refreshAllOrderViews(row.order_id);

          // Aviso toast inmediato al usuario (sin molestar si él mismo acaba de responder)
          if (window.Swal && !Swal.isVisible()) {
            const ordNo = row.external_order_number || String(row.order_id).slice(0, 8);
            if (payload.eventType === 'INSERT' || (row.status === 'abierta' && lastResp?.actor_role === 'picker')) {
              Swal.fire({
                toast: true,
                position: 'top-end',
                icon: 'warning',
                title: `🚨 Alerta en Terreno · Pedido #${ordNo}`,
                text: `${row.comercio ? row.comercio + ' · ' : ''}${summary}`,
                showConfirmButton: true,
                confirmButtonText: 'Ver Alerta',
                confirmButtonColor: '#dc2626',
                timer: 9000,
                timerProgressBar: true
              }).then(res => {
                if (res.isConfirmed) {
                  window.openOrderFieldAlertModal(row.order_id);
                }
              });
            } else if (row.status === 'respondida' && ((isAdmin && row.last_response_role === 'seller') || (!isAdmin && row.last_response_role === 'admin'))) {
              Swal.fire({
                toast: true,
                position: 'top-end',
                icon: 'info',
                title: `💬 Respuesta en Alerta · Pedido #${ordNo}`,
                text: `${row.last_response_by || ''}: ${lastResp?.message || lastResp?.action_label || ''}`,
                showConfirmButton: true,
                confirmButtonText: 'Abrir',
                confirmButtonColor: '#2563eb',
                timer: 8000,
                timerProgressBar: true
              }).then(res => {
                if (res.isConfirmed) {
                  window.openOrderFieldAlertModal(row.order_id);
                }
              });
            }
          }
        }
      )
      .subscribe();

    window._wmsFieldAlertsRealtimeChannel = channel;
  } catch (err) {
    console.warn('[field_alerts] Error iniciando Realtime:', err);
  }
};

// Auto-iniciar suscripción Realtime al cargar el módulo (una vez haya sesión)
if (typeof document !== 'undefined') {
  const tryBoot = async () => {
    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session) {
        window.initWmsFieldAlertsRealtime();
      }
    } catch (_) {}
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(tryBoot, 1200));
  } else {
    setTimeout(tryBoot, 1200);
  }
}
