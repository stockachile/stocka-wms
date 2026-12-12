/**
 * ============================================================================
 * WMS STOCKA — Motor de Exportación PDF Modular para KPIs Picking & Packing
 * Archivo: js/picker_kpis_pdf.js
 * ============================================================================
 * Permite descargar reportes ejecutivos PDF en alta resolución:
 *  - Por sección individual (1 clic desde cualquier tarjeta/gráfica)
 *  - Por pestaña completa (1 clic desde la barra de pestañas)
 *  - Por combinación personalizada de secciones (Constructor Modal)
 *  - Por expediente individual de usuario (con calendario mensual y pausas)
 *  - Por traza segundo a segundo de un pedido específico
 */

const PK_PDF_GROUPS = [
  {
    tabId: 'overview',
    tabLabel: 'Resumen Ejecutivo',
    icon: 'ri-dashboard-3-line',
    sections: [
      { id: 'ov_kpis', label: 'Tarjetas KPI + Alertas e Insights', desc: 'Los 6 indicadores principales con variación y hallazgos clave' },
      { id: 'ov_daily', label: 'Gráfico Evolución Diaria', desc: 'Pedidos completados y unidades preparadas día por día' },
      { id: 'ov_branches', label: 'Top Operarios, Sucursales y Agendas', desc: 'Podio de usuarios, tabla comparativa por bodega y mix de salida' }
    ]
  },
  {
    tabId: 'operators',
    tabLabel: 'Rendimiento por Usuario',
    icon: 'ri-team-line',
    sections: [
      { id: 'op_charts', label: 'Gráficos Productividad y Horas', desc: 'Pedidos vs Ped/h activa y distribución de horas activas vs muertas' },
      { id: 'op_calendar_monthly', label: 'Calendario Mensual por Usuario', desc: 'Grilla mensual con pedidos por día y alertas de días hábiles sin actividad' },
      { id: 'op_calendar_matrix', label: 'Matriz Calendario Equipo × Día', desc: 'Todos los usuarios lado a lado por cada día del período' },
      { id: 'op_scorecard', label: 'Scorecard Completo de Operarios', desc: 'Tabla comparativa con ritmo, horarios, aprovechamiento y calidad' }
    ]
  },
  {
    tabId: 'schedules',
    tabLabel: 'Horarios y Tiempos Muertos',
    icon: 'ri-time-line',
    sections: [
      { id: 'sc_gantt', label: 'Línea de Tiempo Gantt Diaria', desc: 'Bloques activos y brechas de tiempo muerto del día seleccionado' },
      { id: 'sc_heatmap', label: 'Mapa de Calor + Curva Horaria', desc: 'Intensidad Día × Hora y comparación de volumen vs dotación' },
      { id: 'sc_idle_table', label: 'Registro Detallado de Tiempos Muertos', desc: 'Listado auditable de pausas detectadas con hora inicio–fin y folios' }
    ]
  },
  {
    tabId: 'quality',
    tabLabel: 'Picking, Packing y Calidad',
    icon: 'ri-shield-check-line',
    sections: [
      { id: 'qu_complexity', label: 'Complejidad y Modalidades', desc: 'Mono-unidad vs Multi-SKU, solicitudes especiales, retiros y reposiciones' },
      { id: 'qu_commerces', label: 'Esfuerzo Operativo por Comercio', desc: 'Pedidos, unidades/ped, SKUs/ped, lead time en cola y fricción' },
      { id: 'qu_exceptions', label: 'Auditoría de Excepciones y Retrabajo', desc: 'Asistidos, anulaciones, observaciones, derivados y multi-picker' }
    ]
  },
  {
    tabId: 'live_queue',
    tabLabel: 'Cola en Vivo y Auditoría',
    icon: 'ri-pulse-line',
    sections: [
      { id: 'lq_queue', label: 'Cola Activa, Sucursales y Aging SLA', desc: 'Fotografía actual de bodegas y pedidos críticos pendientes' },
      { id: 'ev_audit', label: 'Auditoría Granular de Escaneos', desc: 'Últimos escaneos filtrados (hasta 120 registros recientes)' }
    ]
  }
];

const PK_PDF_ALL_SECTION_IDS = PK_PDF_GROUPS.flatMap(g => g.sections.map(s => s.id));

const pkPdfModalState = {
  mode: 'sections', // 'sections' | 'user'
  selectedSections: new Set(['ov_kpis', 'ov_daily', 'ov_branches']),
  orientation: 'landscape', // 'landscape' | 'portrait'
  ganttDay: '',
  calendarUser: 'AUTO',
  calendarMonth: '',
  targetUser: '', // opNorm | 'ALL_INDIVIDUAL'
  userIncludeCalendar: true,
  userIncludeDaily: true,
  userIncludeGaps: true
};

function pkPdfBridge() {
  return window.__pkModuleBridge || null;
}

function pkPdfSanitizeFile(str) {
  return String(str || 'reporte')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 65) || 'reporte';
}

function pkPdfNowChileLabel() {
  return new Date().toLocaleString('es-CL', {
    timeZone: 'America/Santiago',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// ============================================================================
// RENDERIZADOR OFFSCREEN DE GRÁFICOS CHART.JS PARA PDF (PAPEL BLANCO, 2x DPI)
// ============================================================================

function pkPdfRenderChartPng(chartConfig, width = 960, height = 330) {
  if (typeof Chart === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width * 2;
  canvas.height = height * 2;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // Fondo blanco sólido para evitar artefactos en JPEG/PNG
  const whiteBgPlugin = {
    id: 'pkPdfWhiteBg',
    beforeDraw(chart) {
      const c = chart.ctx;
      c.save();
      c.fillStyle = '#ffffff';
      c.fillRect(0, 0, chart.width, chart.height);
      c.restore();
    }
  };

  const clonedOptions = {
    ...(chartConfig.options || {}),
    responsive: false,
    maintainAspectRatio: false,
    animation: false,
    devicePixelRatio: 2
  };

  let chartInst = null;
  try {
    chartInst = new Chart(ctx, {
      type: chartConfig.type,
      data: chartConfig.data,
      options: clonedOptions,
      plugins: [whiteBgPlugin]
    });
    chartInst.update('none');
    return canvas.toDataURL('image/png', 1.0);
  } catch (err) {
    console.warn('[PickerKPIs PDF] Error renderizando gráfico offscreen:', err);
    return null;
  } finally {
    if (chartInst) chartInst.destroy();
  }
}

function pkPdfBuildDailyChartImg(a, b, isLandscape) {
  const labels = (a.dailySeries || []).map(d => b.pkFmtShortDate(d.ymd));
  return pkPdfRenderChartPng({
    type: 'bar',
    data: {
      labels,
      datasets: [
        {
          label: 'Pedidos completados',
          data: (a.dailySeries || []).map(d => d.orders),
          backgroundColor: 'rgba(37, 99, 235, 0.85)',
          borderRadius: 5,
          yAxisID: 'y'
        },
        {
          type: 'line',
          label: 'Unidades preparadas',
          data: (a.dailySeries || []).map(d => d.units),
          borderColor: '#7c3aed',
          backgroundColor: 'rgba(124, 58, 237, 0.12)',
          tension: 0.3,
          fill: true,
          pointRadius: 3,
          borderWidth: 2,
          yAxisID: 'y1'
        }
      ]
    },
    options: {
      plugins: {
        legend: { labels: { color: '#334155', font: { size: 11, weight: '600' } } }
      },
      scales: {
        x: { ticks: { color: '#475569', font: { size: 10 } }, grid: { display: false } },
        y: { position: 'left', beginAtZero: true, ticks: { color: '#475569' }, grid: { color: '#e2e8f0' }, title: { display: true, text: 'Pedidos', color: '#334155', font: { size: 11, weight: '700' } } },
        y1: { position: 'right', beginAtZero: true, ticks: { color: '#7c3aed' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Unidades', color: '#7c3aed', font: { size: 11, weight: '700' } } }
      }
    }
  }, isLandscape ? 1020 : 710, isLandscape ? 320 : 280);
}

function pkPdfBuildAgendasChartImg(a, b) {
  const topAg = (a.agendasList || []).slice(0, 8);
  const colors = ['#2563eb', '#7c3aed', '#10b981', '#f59e0b', '#0891b2', '#ec4899', '#ef4444', '#64748b'];
  return pkPdfRenderChartPng({
    type: 'doughnut',
    data: {
      labels: topAg.map(x => `${x.agenda} (${b.pkFmtInt(x.orders)})`),
      datasets: [{ data: topAg.map(x => x.orders), backgroundColor: colors, borderWidth: 1, borderColor: '#ffffff' }]
    },
    options: {
      cutout: '58%',
      plugins: {
        legend: { position: 'right', labels: { color: '#334155', boxWidth: 11, font: { size: 10 } } }
      }
    }
  }, 470, 220);
}

function pkPdfBuildOpProductivityImg(a) {
  const ops = [...(a.operatorsList || [])].sort((x, y) => y.completedOrders - x.completedOrders).slice(0, 12);
  const labels = ops.map(o => o.displayName.length > 16 ? o.displayName.slice(0, 15) + '…' : o.displayName);
  return pkPdfRenderChartPng({
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Pedidos completados', data: ops.map(o => o.completedOrders), backgroundColor: 'rgba(37,99,235,0.85)', borderRadius: 4, yAxisID: 'y' },
        { type: 'line', label: 'Ped/h Activa', data: ops.map(o => Number(o.ordersPerActiveHour.toFixed(1))), borderColor: '#059669', backgroundColor: '#059669', tension: 0.25, pointRadius: 4, borderWidth: 2, yAxisID: 'y1' }
      ]
    },
    options: {
      plugins: { legend: { labels: { color: '#334155', font: { size: 10 } } } },
      scales: {
        x: { ticks: { color: '#475569', font: { size: 9 } }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: '#475569' }, grid: { color: '#e2e8f0' }, title: { display: true, text: 'Pedidos', color: '#334155', font: { size: 10 } } },
        y1: { position: 'right', beginAtZero: true, ticks: { color: '#059669' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Ped/h Activa', color: '#059669', font: { size: 10 } } }
      }
    }
  }, 500, 250);
}

function pkPdfBuildOpTimeImg(a, idleMin) {
  const ops = [...(a.operatorsList || [])].sort((x, y) => y.completedOrders - x.completedOrders).slice(0, 12);
  const labels = ops.map(o => o.displayName.length > 16 ? o.displayName.slice(0, 15) + '…' : o.displayName);
  return pkPdfRenderChartPng({
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Horas activas', data: ops.map(o => Number((o.totalActiveSec / 3600).toFixed(2))), backgroundColor: 'rgba(16,185,129,0.85)', borderRadius: 4 },
        { label: `Tiempo muerto (≥${idleMin}m)`, data: ops.map(o => Number((o.totalIdleSec / 3600).toFixed(2))), backgroundColor: 'rgba(245,158,11,0.85)', borderRadius: 4 }
      ]
    },
    options: {
      plugins: { legend: { labels: { color: '#334155', font: { size: 10 } } } },
      scales: {
        x: { stacked: true, ticks: { color: '#475569', font: { size: 9 } }, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, ticks: { color: '#475569' }, grid: { color: '#e2e8f0' }, title: { display: true, text: 'Horas', color: '#334155', font: { size: 10 } } }
      }
    }
  }, 500, 250);
}

function pkPdfBuildHourlyCurveImg(a) {
  const activeHours = (a.hourlyCurve || []).filter(h => h.orders > 0 || h.scans > 0 || (h.hour >= 9 && h.hour <= 20));
  return pkPdfRenderChartPng({
    type: 'bar',
    data: {
      labels: activeHours.map(h => h.label),
      datasets: [
        { label: 'Pedidos completados', data: activeHours.map(h => h.orders), backgroundColor: 'rgba(37,99,235,0.84)', borderRadius: 4, yAxisID: 'y' },
        { type: 'line', label: 'Pickers activos (prom.)', data: activeHours.map(h => Number(h.avgPickers.toFixed(1))), borderColor: '#d97706', backgroundColor: '#d97706', tension: 0.3, pointRadius: 3, borderWidth: 2, yAxisID: 'y1' }
      ]
    },
    options: {
      plugins: { legend: { labels: { color: '#334155', font: { size: 10 } } } },
      scales: {
        x: { ticks: { color: '#475569', font: { size: 9 } }, grid: { display: false } },
        y: { beginAtZero: true, ticks: { color: '#475569' }, grid: { color: '#e2e8f0' }, title: { display: true, text: 'Pedidos', color: '#334155', font: { size: 10 } } },
        y1: { position: 'right', beginAtZero: true, ticks: { color: '#d97706' }, grid: { drawOnChartArea: false }, title: { display: true, text: 'Pickers prom.', color: '#d97706', font: { size: 10 } } }
      }
    }
  }, 980, 210);
}

// ============================================================================
// PLANTILLA DE PÁGINA CORPORATIVA A4 STOCKA (INLINE STYLES, 100% LIGHT-SAFE)
// ============================================================================

function pkPdfWrapPage({ title, subtitle, metaLines = [], bodyHtml, pageNum, totalPages, isLandscape, sectionTag = '' }) {
  const pageWidthPx = isLandscape ? 1122 : 794;
  const pageMinHeightPx = isLandscape ? 793 : 1122;
  const nowStr = pkPdfNowChileLabel();

  return `
    <div class="pk-pdf-page" style="position:relative;width:${pageWidthPx}px;min-height:${pageMinHeightPx}px;background:#ffffff;color:#0f172a;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:20px 26px 18px;box-sizing:border-box;display:flex;flex-direction:column;justify-content:space-between;">
      <div style="width:100%;box-sizing:border-box;">
        <!-- Cabecera Corporativa STOCKA -->
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:2.5px solid #2563eb;padding-bottom:9px;margin-bottom:13px;gap:12px;">
          <div style="display:flex;align-items:center;gap:12px;min-width:0;">
            <img src="assets/logo.png" onerror="this.style.display='none'" alt="STOCKA" style="height:34px;object-fit:contain;flex-shrink:0;">
            <div style="min-width:0;">
              <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                <h2 style="margin:0;font-size:12.5pt;font-weight:800;color:#0f172a;letter-spacing:-0.01em;">${title}</h2>
                ${sectionTag ? `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:6.8pt;font-weight:700;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;">${sectionTag}</span>` : ''}
              </div>
              <div style="font-size:7.6pt;color:#64748b;margin-top:2px;">${subtitle}</div>
            </div>
          </div>
          <div style="text-align:right;font-size:7.2pt;color:#475569;line-height:1.38;flex-shrink:0;">
            ${metaLines.map(l => `<div>${l}</div>`).join('')}
            <div style="color:#94a3b8;">Emitido: ${nowStr}</div>
          </div>
        </div>

        <!-- Contenido de la página -->
        <div style="width:100%;box-sizing:border-box;">
          ${bodyHtml}
        </div>
      </div>

      <!-- Pie de página -->
      <div style="border-top:1px solid #e2e8f0;padding-top:6px;margin-top:12px;font-size:6.8pt;color:#94a3b8;display:flex;justify-content:space-between;align-items:center;">
        <span>WMS STOCKA · Centro de KPIs Picking &amp; Packing · Reporte generado digitalmente</span>
        <span style="font-weight:700;color:#475569;">Página ${pageNum} de ${totalPages}</span>
      </div>
    </div>
  `;
}

function pkPdfTableHtml({ headers, rowsHtml, emptyMsg = 'Sin registros para mostrar', fontSize = '7.1pt' }) {
  return `
    <table style="width:100%;border-collapse:collapse;border:1px solid #cbd5e1;font-size:${fontSize};background:#ffffff;">
      <thead>
        <tr>
          ${headers.map(h => `
            <th style="padding:6px 6px;text-align:${h.align || 'left'};font-size:6.7pt;font-weight:700;text-transform:uppercase;letter-spacing:0.03em;color:#334155;background:#f1f5f9;border-bottom:1.5px solid #cbd5e1;white-space:nowrap;">${h.label}</th>
          `).join('')}
        </tr>
      </thead>
      <tbody>
        ${rowsHtml.length > 0 ? rowsHtml.join('') : `<tr><td colspan="${headers.length}" style="padding:14px;text-align:center;color:#64748b;">${emptyMsg}</td></tr>`}
      </tbody>
    </table>
  `;
}

function pkPdfChunkArray(arr, size) {
  if (!arr || arr.length === 0) return [[]];
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function pkPdfSectionHeading(title, sub = '') {
  return `
    <div style="margin-bottom:8px;">
      <div style="font-size:9.8pt;font-weight:800;color:#0f172a;display:flex;align-items:center;gap:6px;">
        <span style="display:inline-block;width:4px;height:13px;border-radius:2px;background:#2563eb;"></span>
        <span>${title}</span>
      </div>
      ${sub ? `<div style="font-size:7.3pt;color:#64748b;margin-top:2px;margin-left:10px;">${sub}</div>` : ''}
    </div>
  `;
}

function pkPdfPill(text, tone = 'neutral') {
  const map = {
    primary: 'background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;',
    success: 'background:#dcfce7;color:#15803d;border:1px solid #86efac;',
    warning: 'background:#fef3c7;color:#b45309;border:1px solid #fcd34d;',
    danger: 'background:#fee2e2;color:#b91c1c;border:1px solid #fca5a5;',
    accent: 'background:#f3e8ff;color:#6d28d9;border:1px solid #d8b4fe;',
    neutral: 'background:#f1f5f9;color:#475569;border:1px solid #cbd5e1;'
  };
  return `<span style="display:inline-block;padding:1.5px 6px;border-radius:999px;font-size:6.5pt;font-weight:700;white-space:nowrap;${map[tone] || map.neutral}">${text}</span>`;
}

// ============================================================================
// GENERADORES DE PÁGINAS POR SECCIÓN (14 SECCIONES MODULARES)
// ============================================================================

function pkPdfBuildCalendarHtml({ b, a, state, selectedUser, calMonth, compact = false }) {
  const todayYmd = b.pkChileYmdNow(0);
  const { opByNorm } = b.pkBuildAllCalendarUsers(a);
  const { firstYmd, lastYmd, daysInMonth, year, month } = b.pkGetMonthBoundsYmd(calMonth);
  const monthLabel = `${b.PK_MONTH_NAMES[month - 1] || ''} ${year}`;

  const dayDataMap = new Map();
  if (selectedUser === 'ALL_TEAM') {
    (a.dailySeries || []).forEach(d => {
      if (d.orders > 0 || d.scans > 0) {
        dayDataMap.set(d.ymd, { orders: d.orders, units: d.units, scans: d.scans, pickersCount: d.pickersCount });
      }
    });
  } else {
    const opObj = opByNorm.get(selectedUser);
    (opObj?.dailyBreakdown || []).forEach(d => {
      dayDataMap.set(d.ymd, {
        orders: d.completedOrders, units: d.units, scans: d.scans,
        firstHhmm: d.firstHhmm, lastHhmm: d.lastHhmm, effPct: d.efficiencyPct
      });
    });
  }

  let activeDays = 0;
  let totalOrders = 0;
  let totalUnits = 0;
  const inactiveWeekdays = [];
  let maxDayOrders = 1;
  let bestDay = null;

  for (let day = 1; day <= daysInMonth; day++) {
    const ymd = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (ymd < state.dateFrom || ymd > state.dateTo || ymd > todayYmd) continue;
    const isWeekday = b.pkGetDowFromYmd(ymd) < 5;
    const info = dayDataMap.get(ymd);
    if (info && (info.orders > 0 || info.scans > 0)) {
      activeDays++;
      totalOrders += info.orders;
      totalUnits += info.units;
      if (info.orders > maxDayOrders) maxDayOrders = info.orders;
      if (!bestDay || info.orders > bestDay.orders) bestDay = { ymd, orders: info.orders, units: info.units };
    } else if (isWeekday) {
      inactiveWeekdays.push(ymd);
    }
  }

  const firstDow = b.pkGetDowFromYmd(firstYmd);
  const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
  const cellMinH = compact ? 52 : 64;
  const cells = [];

  for (let i = 0; i < totalCells; i++) {
    const dayNum = i - firstDow + 1;
    if (dayNum < 1 || dayNum > daysInMonth) {
      cells.push(`<div style="min-height:${cellMinH}px;background:#f8fafc;border-radius:5px;opacity:0.35;"></div>`);
      continue;
    }
    const ymd = `${year}-${String(month).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
    const isWe = (i % 7) >= 5;
    const inRange = ymd >= state.dateFrom && ymd <= state.dateTo && ymd <= todayYmd;
    const info = dayDataMap.get(ymd);

    if (!inRange) {
      cells.push(`
        <div style="min-height:${cellMinH}px;border:1px dashed #cbd5e1;border-radius:5px;padding:4px 5px;background:#f8fafc;opacity:0.55;display:flex;flex-direction:column;justify-content:space-between;">
          <div style="font-size:6.8pt;font-weight:700;color:#64748b;">${dayNum}</div>
          <div style="font-size:6pt;color:#94a3b8;text-align:center;">${ymd > todayYmd ? '' : 'Fuera rango'}</div>
        </div>
      `);
    } else if (info && (info.orders > 0 || info.scans > 0)) {
      const ratio = info.orders / Math.max(1, maxDayOrders);
      const bg = ratio >= 0.75 ? '#dbeafe' : (ratio >= 0.4 ? '#bbf7d0' : '#dcfce7');
      const border = ratio >= 0.75 ? '#3b82f6' : '#10b981';
      const sub = selectedUser === 'ALL_TEAM'
        ? `${b.pkFmtInt(info.units)} u. · ${info.pickersCount} op.`
        : `${b.pkFmtInt(info.units)} u. · ${info.firstHhmm || ''}`;
      cells.push(`
        <div style="min-height:${cellMinH}px;border:1px solid ${border};border-radius:5px;padding:4px 5px;background:${bg};display:flex;flex-direction:column;justify-content:space-between;">
          <div style="font-size:6.8pt;font-weight:700;color:#334155;">${dayNum}</div>
          <div style="font-size:${compact ? '9.5pt' : '11pt'};font-weight:800;color:#0f172a;line-height:1.05;">${b.pkFmtInt(info.orders)} <span style="font-size:6pt;font-weight:600;color:#475569;">ped.</span></div>
          <div style="font-size:6pt;color:#334155;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${b.pkEscape(sub)}</div>
        </div>
      `);
    } else if (!isWe) {
      cells.push(`
        <div style="min-height:${cellMinH}px;border:1px dashed #ef4444;border-radius:5px;padding:4px 5px;background:#fef2f2;display:flex;flex-direction:column;justify-content:space-between;">
          <div style="font-size:6.8pt;font-weight:700;color:#991b1b;">${dayNum}</div>
          <div style="font-size:6.3pt;font-weight:800;color:#dc2626;background:#fee2e2;padding:1px 4px;border-radius:3px;width:fit-content;">Sin actividad</div>
          <div style="font-size:6pt;color:#b91c1c;">0 pedidos</div>
        </div>
      `);
    } else {
      cells.push(`
        <div style="min-height:${cellMinH}px;border:1px solid #e2e8f0;border-radius:5px;padding:4px 5px;background:#f8fafc;display:flex;flex-direction:column;justify-content:space-between;">
          <div style="font-size:6.8pt;font-weight:700;color:#94a3b8;">${dayNum}</div>
          <div style="font-size:6.5pt;color:#94a3b8;text-align:center;">—</div>
          <div style="font-size:5.8pt;color:#94a3b8;text-align:center;">Fin sem.</div>
        </div>
      `);
    }
  }

  const inactivePreview = inactiveWeekdays.length > 0
    ? inactiveWeekdays.slice(0, 8).map(b.pkFmtShortDate).join(', ') + (inactiveWeekdays.length > 8 ? ` (+${inactiveWeekdays.length - 8})` : '')
    : 'Sin ausencias en días hábiles cargados';

  return `
    <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:9px;">
      <div style="padding:7px 9px;background:#f0fdf4;border:1px solid #86efac;border-radius:6px;">
        <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#15803d;">Días con Actividad</div>
        <div style="font-size:11pt;font-weight:800;color:#0f172a;">${activeDays} días</div>
      </div>
      <div style="padding:7px 9px;background:${inactiveWeekdays.length > 0 ? '#fef2f2' : '#f0fdf4'};border:1px solid ${inactiveWeekdays.length > 0 ? '#fca5a5' : '#86efac'};border-radius:6px;">
        <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:${inactiveWeekdays.length > 0 ? '#b91c1c' : '#15803d'};">Días Hábiles Sin Actividad (L-V)</div>
        <div style="font-size:11pt;font-weight:800;color:${inactiveWeekdays.length > 0 ? '#dc2626' : '#059669'};">${inactiveWeekdays.length}</div>
        <div style="font-size:6.1pt;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${b.pkEscape(inactivePreview)}</div>
      </div>
      <div style="padding:7px 9px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;">
        <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#475569;">Pedidos en ${b.pkEscape(monthLabel)}</div>
        <div style="font-size:11pt;font-weight:800;color:#0f172a;">${b.pkFmtInt(totalOrders)}</div>
        <div style="font-size:6.1pt;color:#64748b;">${activeDays > 0 ? `${b.pkFmtDec(totalOrders / activeDays, 1)} ped/día · ${b.pkFmtInt(totalUnits)} u.` : 'Sin producción'}</div>
      </div>
      <div style="padding:7px 9px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;">
        <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#1d4ed8;">Mejor Jornada</div>
        <div style="font-size:11pt;font-weight:800;color:#0f172a;">${bestDay ? b.pkFmtInt(bestDay.orders) + ' ped.' : '—'}</div>
        <div style="font-size:6.1pt;color:#475569;">${bestDay ? b.pkEscape(b.pkFmtFullDate(bestDay.ymd)) : 'Sin registros'}</div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;">
      ${b.PK_DAY_NAMES.map((dn, idx) => `<div style="text-align:center;font-size:6.8pt;font-weight:700;text-transform:uppercase;padding:4px 2px;background:#f1f5f9;color:${idx >= 5 ? '#94a3b8' : '#334155'};border-radius:4px;">${dn}</div>`).join('')}
      ${cells.join('')}
    </div>
  `;
}

function pkPdfBuildGanttHtml({ b, a, state, targetDay }) {
  const rows = targetDay ? (a.dailyGanttMap.get(targetDay) || []) : [];
  if (rows.length === 0) {
    return `<div style="padding:20px;text-align:center;color:#64748b;border:1px solid #e2e8f0;border-radius:8px;">Sin registros de actividad para el día ${b.pkEscape(targetDay || 'seleccionado')}.</div>`;
  }

  let axisStartHr = 9;
  let axisEndHr = 19;
  for (const r of rows) {
    axisStartHr = Math.min(axisStartHr, Math.floor(r.startMin / 60));
    axisEndHr = Math.max(axisEndHr, Math.min(24, Math.ceil(r.endMin / 60) + 1));
  }
  const axisStartMin = axisStartHr * 60;
  const axisEndMin = Math.max(axisStartMin + 60, axisEndHr * 60);
  const spanMin = axisEndMin - axisStartMin;
  const step = (axisEndHr - axisStartHr) > 14 ? 2 : 1;
  const ticks = [];
  for (let h = axisStartHr; h <= axisEndHr; h += step) {
    ticks.push({ label: `${String(h === 24 ? 0 : h).padStart(2, '0')}:00`, pct: ((h * 60 - axisStartMin) / spanMin) * 100 });
  }

  const segColor = (catKey) => {
    if (catKey === 'lunch') return 'background:rgba(99,102,241,0.28);border:1px dashed #6366f1;';
    if (catKey === 'long') return 'background:rgba(239,68,68,0.3);border:1px dashed #dc2626;';
    if (catKey === 'shift_split') return 'background:rgba(148,163,184,0.16);border:1px dotted #94a3b8;';
    return 'background:rgba(245,158,11,0.34);border:1px dashed #d97706;';
  };

  return `
    <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:6.8pt;color:#475569;margin-bottom:8px;">
      <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#10b981;margin-right:4px;vertical-align:-1px;"></span>Bloque activo</span>
      <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:rgba(245,158,11,0.45);border:1px dashed #d97706;margin-right:4px;vertical-align:-1px;"></span>Pausa (&ge;${state.idleThresholdMin}m)</span>
      <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:rgba(99,102,241,0.35);border:1px dashed #6366f1;margin-right:4px;vertical-align:-1px;"></span>Posible colación</span>
      <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:rgba(239,68,68,0.38);border:1px dashed #dc2626;margin-right:4px;vertical-align:-1px;"></span>Inactividad prolongada (45m–4h)</span>
      <span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:rgba(148,163,184,0.25);border:1px dotted #94a3b8;margin-right:4px;vertical-align:-1px;"></span>Cambio de turno (&gt;4h)</span>
    </div>

    <div style="border:1px solid #cbd5e1;border-radius:8px;padding:8px 10px;background:#ffffff;">
      <div style="display:grid;grid-template-columns:155px 1fr 185px;gap:8px;align-items:center;border-bottom:1px solid #cbd5e1;padding-bottom:4px;margin-bottom:6px;font-size:6.6pt;font-weight:700;color:#64748b;">
        <div>OPERARIO</div>
        <div style="position:relative;height:14px;">
          ${ticks.map(t => `<span style="position:absolute;left:${t.pct.toFixed(1)}%;transform:translateX(-50%);white-space:nowrap;">${t.label}</span>`).join('')}
        </div>
        <div style="text-align:right;">RESUMEN JORNADA</div>
      </div>

      ${rows.map(r => {
        const effColor = r.efficiencyPct >= 75 ? '#059669' : (r.efficiencyPct >= 55 ? '#d97706' : '#dc2626');
        const segs = [
          ...r.blocks.map(bl => {
            const left = Math.max(0, ((bl.startMin - axisStartMin) / spanMin) * 100);
            const width = Math.max(0.7, (Math.max(bl.endMin - bl.startMin, 1.5) / spanMin) * 100);
            return `<div style="position:absolute;top:4px;bottom:4px;left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%;background:#10b981;border-radius:3px;"></div>`;
          }),
          ...r.idleGaps.map(g => {
            const left = Math.max(0, ((g.startMin - axisStartMin) / spanMin) * 100);
            const width = Math.max(0.6, ((g.endMin - g.startMin) / spanMin) * 100);
            return `<div style="position:absolute;top:4px;bottom:4px;left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%;border-radius:3px;${segColor(g.category.key)}"></div>`;
          })
        ].join('');

        return `
          <div style="display:grid;grid-template-columns:155px 1fr 185px;gap:8px;align-items:center;padding:5px 4px;border-bottom:1px solid #f1f5f9;">
            <div style="min-width:0;">
              <div style="font-size:7.4pt;font-weight:700;color:#0f172a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${b.pkEscape(r.pickerName)}</div>
              <div style="font-size:6.4pt;color:#64748b;font-family:monospace;">${r.firstHhmm} – ${r.lastHhmm}</div>
            </div>
            <div style="position:relative;height:24px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:5px;">
              ${ticks.map(t => `<span style="position:absolute;top:0;bottom:0;left:${t.pct.toFixed(1)}%;width:1px;background:#e2e8f0;"></span>`).join('')}
              ${segs}
            </div>
            <div style="text-align:right;font-size:6.7pt;line-height:1.3;">
              <div><strong>${b.pkFmtInt(r.completedOrders)} ped.</strong> · ${b.pkFmtInt(r.units)} u. · <strong style="color:${effColor};">${b.pkFmtDec(r.efficiencyPct, 0)}%</strong></div>
              <div style="color:#64748b;">Act: ${b.pkFmtDurationMin(r.activeSec / 60)} · Mto: ${b.pkFmtDurationMin(r.idleSec / 60)} (${r.idleGapsCount})</div>
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function pkPdfBuildSectionPages(sectionIds, options = {}) {
  const b = pkPdfBridge();
  const { state, analytics: a } = b;
  const { kpis } = a;
  const isLandscape = options.orientation !== 'portrait';
  const rowsPerPage = isLandscape ? 16 : 24;
  const pages = []; // Array of { sectionTag, bodyHtml }

  const has = (id) => sectionIds.includes(id);

  // 1. Resumen: KPIs + Insights
  if (has('ov_kpis')) {
    const cards = [
      { label: 'Pedidos Completados', val: b.pkFmtInt(kpis.completedOrders), sub: `${b.pkFmtDec(kpis.ordersPerActiveDay, 1)} ped/día activo (${kpis.activeDaysCount} días · ${kpis.activeOperatorsCount} op.)`, accent: '#2563eb' },
      { label: 'Unidades y Líneas', val: b.pkFmtInt(kpis.totalUnits), sub: `${b.pkFmtDec(kpis.avgUnitsPerOrder, 2)} unid/ped · ${b.pkFmtInt(kpis.totalLines)} SKUs · ${b.pkFmtInt(kpis.totalScans)} escaneos`, accent: '#7c3aed' },
      { label: 'Ritmo Efectivo (Hora Activa)', val: `${b.pkFmtDec(kpis.ordersPerActiveHour, 1)} ped/h`, sub: `${b.pkFmtDec(kpis.unitsPerActiveHour, 1)} unid/h · Mediana entre escaneos: ${kpis.medianActiveGapSec !== null ? b.pkFmtDurationSec(kpis.medianActiveGapSec) : '—'}`, accent: '#059669' },
      { label: 'Aprovechamiento Jornada', val: `${b.pkFmtDec(kpis.teamEfficiencyPct, 1)}%`, sub: `Activo: ${b.pkFmtHours(kpis.teamActiveSec)} · Muerto (≥${state.idleThresholdMin}m): ${b.pkFmtHours(kpis.teamIdleSec)} (${kpis.idleGapsTotalCount} pausas)`, accent: '#d97706' },
      { label: 'Lead Time Cola & Ciclo', val: kpis.medianQueueLeadTimeMin !== null ? b.pkFmtDurationMin(kpis.medianQueueLeadTimeMin) : '—', sub: `Ciclo multi-ítem mediano: ${kpis.medianMultiItemCycleSec !== null ? b.pkFmtDurationSec(kpis.medianMultiItemCycleSec) : '—'}`, accent: '#0891b2' },
      { label: 'Calidad First-Pass', val: `${b.pkFmtDec(kpis.firstPassYieldPct, 1)}%`, sub: `${kpis.assistedCount} asistidos · ${kpis.anulacionCount} anul. · ${kpis.obsCount} obs · ${kpis.derivadoCount} deriv.`, accent: kpis.firstPassYieldPct >= 97 ? '#059669' : '#dc2626' }
    ];

    const body = `
      ${pkPdfSectionHeading('Resumen Ejecutivo de Indicadores Clave', `Período analizado: ${b.pkFmtFullDate(state.dateFrom)} al ${b.pkFmtFullDate(state.dateTo)}`)}
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:14px;">
        ${cards.map(c => `
          <div style="padding:10px 12px;background:#f8fafc;border:1px solid #cbd5e1;border-top:3px solid ${c.accent};border-radius:7px;">
            <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#64748b;">${c.label}</div>
            <div style="font-size:15pt;font-weight:800;color:#0f172a;margin:3px 0;">${c.val}</div>
            <div style="font-size:7pt;color:#475569;line-height:1.35;">${c.sub}</div>
          </div>
        `).join('')}
      </div>

      ${(a.insights || []).length > 0 ? `
        ${pkPdfSectionHeading('Hallazgos y Alertas Operativas Automáticas')}
        <div style="display:grid;grid-template-columns:repeat(2,1fr);gap:8px;">
          ${a.insights.map(ins => `
            <div style="padding:8px 10px;background:#ffffff;border:1px solid #cbd5e1;border-left:4px solid ${ins.color};border-radius:6px;font-size:7.6pt;color:#334155;line-height:1.4;">
              ${ins.html}
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;
    pages.push({ sectionTag: 'Resumen Ejecutivo', bodyHtml: body });
  }

  // 2. Resumen: Evolución Diaria (Gráfico + tabla compacta)
  if (has('ov_daily')) {
    const chartImg = pkPdfBuildDailyChartImg(a, b, isLandscape);
    const body = `
      ${pkPdfSectionHeading('Evolución Diaria: Pedidos Completados y Unidades Preparadas', `Incluye los ${a.dailySeries.length} días calendario del rango (${kpis.activeDaysCount} días con operación)`)}
      ${chartImg ? `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:8px;background:#ffffff;margin-bottom:10px;text-align:center;"><img src="${chartImg}" style="width:100%;max-height:330px;object-fit:contain;"></div>` : ''}
      ${pkPdfTableHtml({
        headers: [
          { label: 'Fecha' }, { label: 'Pedidos', align: 'right' }, { label: 'Unidades', align: 'right' },
          { label: 'Escaneos', align: 'right' }, { label: 'Pickers', align: 'right' },
          { label: 'H. Activas', align: 'right' }, { label: 'H. Muertas', align: 'right' }, { label: 'Ped/h Act.', align: 'right' }
        ],
        rowsHtml: (a.dailySeries || []).slice(-14).map((d, idx) => `
          <tr style="background:${d.orders === 0 ? '#fef2f2' : (idx % 2 === 0 ? '#ffffff' : '#f8fafc')};">
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(b.pkFmtFullDate(d.ymd))}</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:${d.orders === 0 ? '#dc2626' : '#0f172a'};">${b.pkFmtInt(d.orders)}</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(d.units)}</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(d.scans)}</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${d.pickersCount}</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(d.activeHours, 1)} h</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(d.idleHours, 1)} h</td>
            <td style="padding:4px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${d.ordersPerHr > 0 ? b.pkFmtDec(d.ordersPerHr, 1) : '—'}</td>
          </tr>
        `),
        fontSize: '6.8pt'
      })}
    `;
    pages.push({ sectionTag: 'Evolución Diaria', bodyHtml: body });
  }

  // 3. Resumen: Top Operarios, Sucursales y Agendas
  if (has('ov_branches')) {
    const agImg = pkPdfBuildAgendasChartImg(a, b);
    const top5 = [...(a.operatorsList || [])].sort((x, y) => y.completedOrders - x.completedOrders).slice(0, 6);
    const body = `
      <div style="display:grid;grid-template-columns:1.15fr 1fr;gap:12px;margin-bottom:12px;">
        <div>
          ${pkPdfSectionHeading('Carga Operativa por Sucursal')}
          ${pkPdfTableHtml({
            headers: [
              { label: 'Sucursal' }, { label: 'Pedidos', align: 'right' }, { label: '%', align: 'right' },
              { label: 'Unid.', align: 'right' }, { label: 'Lead Med.', align: 'right' }, { label: 'Incid.', align: 'right' }
            ],
            rowsHtml: (a.sucursalesList || []).map((s, idx) => `
              <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#f8fafc'};">
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(s.sucursal)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtInt(s.orders)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(s.sharePct, 1)}%</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(s.units)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${s.medianLeadMin !== null ? b.pkFmtDurationMin(s.medianLeadMin) : '—'}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${s.issues}</td>
              </tr>
            `)
          })}
        </div>
        <div>
          ${pkPdfSectionHeading('Mix por Agenda / Canal de Salida')}
          ${agImg ? `<div style="border:1px solid #e2e8f0;border-radius:7px;padding:6px;background:#ffffff;text-align:center;"><img src="${agImg}" style="width:100%;max-height:215px;object-fit:contain;"></div>` : ''}
        </div>
      </div>

      ${pkPdfSectionHeading('Top Operarios del Período')}
      ${pkPdfTableHtml({
        headers: [
          { label: '#' }, { label: 'Operario' }, { label: 'Sucursal' }, { label: 'Pedidos', align: 'right' },
          { label: 'Unidades', align: 'right' }, { label: 'Ped/h Act.', align: 'right' },
          { label: 'T. Activo', align: 'right' }, { label: '% Activo', align: 'right' }
        ],
        rowsHtml: top5.map((op, i) => `
          <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:800;color:#2563eb;">#${i + 1}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(op.displayName)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(op.mainSucursal.replace(/^Sucursal\s+/i, ''))}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtInt(op.completedOrders)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(op.units)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#059669;">${b.pkFmtDec(op.ordersPerActiveHour, 1)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtHours(op.totalActiveSec)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtDec(op.efficiencyPct, 0)}%</td>
          </tr>
        `)
      })}
    `;
    pages.push({ sectionTag: 'Sucursales y Top Operarios', bodyHtml: body });
  }

  // 4. Usuarios: Gráficos Productividad + Horas
  if (has('op_charts')) {
    const img1 = pkPdfBuildOpProductivityImg(a);
    const img2 = pkPdfBuildOpTimeImg(a, state.idleThresholdMin);
    const body = `
      ${pkPdfSectionHeading('Comparativa Visual de Productividad y Uso del Tiempo por Usuario')}
      <div style="display:grid;grid-template-columns:${isLandscape ? '1fr 1fr' : '1fr'};gap:12px;">
        <div style="border:1px solid #e2e8f0;border-radius:8px;padding:10px;background:#ffffff;">
          <div style="font-size:8.4pt;font-weight:700;color:#0f172a;margin-bottom:6px;">Pedidos Completados vs Ritmo Real (Ped/h Activa)</div>
          ${img1 ? `<img src="${img1}" style="width:100%;object-fit:contain;">` : ''}
        </div>
        <div style="border:1px solid #e2e8f0;border-radius:8px;padding:10px;background:#ffffff;">
          <div style="font-size:8.4pt;font-weight:700;color:#0f172a;margin-bottom:6px;">Horas Activas vs Tiempo Muerto (&ge; ${state.idleThresholdMin} min)</div>
          ${img2 ? `<img src="${img2}" style="width:100%;object-fit:contain;">` : ''}
        </div>
      </div>
    `;
    pages.push({ sectionTag: 'Gráficos de Usuarios', bodyHtml: body });
  }

  // 5. Usuarios: Calendario Mensual
  if (has('op_calendar_monthly')) {
    const { list: allUsers, opByNorm } = b.pkBuildAllCalendarUsers(a);
    let uKey = options.calendarUser || state.calendarUser || 'AUTO';
    if (state.operator !== 'ALL') uKey = state.operator;
    else if (uKey === 'AUTO' || (uKey !== 'ALL_TEAM' && !opByNorm.has(uKey))) {
      uKey = allUsers.length > 0 ? allUsers[0].norm : 'ALL_TEAM';
    }
    const uLabel = uKey === 'ALL_TEAM' ? 'Todo el equipo (Consolidado)' : (opByNorm.get(uKey)?.displayName || uKey);
    const calMonth = options.calendarMonth || state.calendarMonth || (state.dateTo || b.pkChileYmdNow(0)).slice(0, 7);
    const body = `
      ${pkPdfSectionHeading(`Calendario Mensual de Pedidos — ${b.pkEscape(uLabel)}`, `Mes: ${calMonth} · Días hábiles sin actividad resaltados en rojo`)}
      ${pkPdfBuildCalendarHtml({ b, a, state, selectedUser: uKey, calMonth, compact: false })}
    `;
    pages.push({ sectionTag: 'Calendario Mensual', bodyHtml: body });
  }

  // 6. Usuarios: Matriz Calendario Equipo × Día
  if (has('op_calendar_matrix')) {
    const todayYmd = b.pkChileYmdNow(0);
    const rangeDays = b.pkEnumerateYmdRange(state.dateFrom, state.dateTo > todayYmd ? todayYmd : state.dateTo);
    const { list: allUsers } = b.pkBuildAllCalendarUsers(a);
    // Dividir columnas en bloques de máx 16 días por página para que nunca se comprima ilegible
    const maxCols = isLandscape ? 16 : 10;
    const dayChunks = pkPdfChunkArray(rangeDays, maxCols);

    let globalMax = 1;
    const lookup = new Map();
    for (const op of allUsers) {
      const m = new Map();
      (op.dailyBreakdown || []).forEach(d => {
        m.set(d.ymd, d.completedOrders);
        if (d.completedOrders > globalMax) globalMax = d.completedOrders;
      });
      lookup.set(op.norm, m);
    }

    dayChunks.forEach((daysSlice, idx) => {
      const headers = [
        { label: 'Operario' },
        ...daysSlice.map(ymd => ({ label: `${b.PK_DAY_NAMES[b.pkGetDowFromYmd(ymd)]} ${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`, align: 'center' })),
        { label: 'Act.', align: 'center' },
        { label: 'Sin Act (L-V)', align: 'center' },
        { label: 'Total', align: 'right' }
      ];
      const rowsHtml = allUsers.map(op => {
        const m = lookup.get(op.norm) || new Map();
        let act = 0;
        let sinAct = 0;
        let subTot = 0;
        const cells = daysSlice.map(ymd => {
          const cnt = m.get(ymd) || 0;
          const isWe = b.pkGetDowFromYmd(ymd) >= 5;
          if (cnt > 0) {
            act++;
            subTot += cnt;
            const r = cnt / globalMax;
            const bg = r >= 0.7 ? '#2563eb' : (r >= 0.35 ? '#10b981' : '#dcfce7');
            const fg = r >= 0.35 ? '#ffffff' : '#065f46';
            return `<td style="padding:4px 2px;text-align:center;font-weight:700;background:${bg};color:${fg};border:1px solid #ffffff;">${cnt}</td>`;
          }
          if (!isWe) {
            sinAct++;
            return `<td style="padding:4px 2px;text-align:center;font-weight:700;background:#fee2e2;color:#dc2626;border:1px solid #ffffff;">0</td>`;
          }
          return `<td style="padding:4px 2px;text-align:center;background:#f8fafc;color:#94a3b8;border:1px solid #ffffff;">·</td>`;
        }).join('');
        return `
          <tr>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;white-space:nowrap;">${b.pkEscape(op.displayName)}</td>
            ${cells}
            <td style="padding:5px 4px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:700;color:#059669;">${act}</td>
            <td style="padding:5px 4px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:700;color:${sinAct > 0 ? '#dc2626' : '#64748b'};">${sinAct}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:800;">${b.pkFmtInt(subTot)}</td>
          </tr>
        `;
      });

      const body = `
        ${pkPdfSectionHeading(
          `Matriz Calendario Equipo × Día ${dayChunks.length > 1 ? `(Parte ${idx + 1}/${dayChunks.length})` : ''}`,
          `Tramo: ${b.pkFmtShortDate(daysSlice[0])} – ${b.pkFmtShortDate(daysSlice[daysSlice.length - 1])} · Celdas rojas = 0 pedidos en día hábil (L–V)`
        )}
        ${pkPdfTableHtml({ headers, rowsHtml, fontSize: '6.8pt' })}
      `;
      pages.push({ sectionTag: 'Matriz Equipo × Día', bodyHtml: body });
    });
  }

  // 7. Usuarios: Scorecard Completo
  if (has('op_scorecard')) {
    const sortedOps = [...(a.operatorsList || [])].sort((x, y) => y.completedOrders - x.completedOrders);
    const chunks = pkPdfChunkArray(sortedOps, rowsPerPage);
    chunks.forEach((chunk, idx) => {
      const body = `
        ${pkPdfSectionHeading(`Scorecard Comparativo de Operarios ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `Ritmo efectivo calculado sobre horas activas descontando pausas ≥ ${state.idleThresholdMin} min`)}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Operario' }, { label: 'Rol' }, { label: 'Días', align: 'right' }, { label: 'Pedidos', align: 'right' },
            { label: 'Unid.', align: 'right' }, { label: 'Ped/h Act.', align: 'right' }, { label: 'Unid/h', align: 'right' },
            { label: 'Ciclo Med.', align: 'right' }, { label: 'Horario Prom.' },
            { label: 'Activo', align: 'right' }, { label: 'Muerto', align: 'right' }, { label: '% Act.', align: 'right' }, { label: 'Calidad', align: 'right' }
          ],
          rowsHtml: chunk.map((op, i) => `
            <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(op.displayName)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(op.role === 'admin' ? 'Admin' : 'Picker', op.role === 'admin' ? 'accent' : 'neutral')}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${op.daysActive}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtInt(op.completedOrders)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(op.units)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#059669;">${b.pkFmtDec(op.ordersPerActiveHour, 1)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(op.unitsPerActiveHour, 1)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${op.medianMultiItemCycleSec !== null ? b.pkFmtDurationSec(op.medianMultiItemCycleSec) : '—'}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;white-space:nowrap;">${b.pkFmtMinuteOfDay(op.avgStartMin)}–${b.pkFmtMinuteOfDay(op.avgEndMin)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtHours(op.totalActiveSec)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtHours(op.totalIdleSec)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:${op.efficiencyPct >= 75 ? '#059669' : (op.efficiencyPct >= 55 ? '#d97706' : '#dc2626')};">${b.pkFmtDec(op.efficiencyPct, 0)}%</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(op.firstPassPct, 1)}%</td>
            </tr>
          `),
          fontSize: '6.8pt'
        })}
      `;
      pages.push({ sectionTag: 'Scorecard Operarios', bodyHtml: body });
    });
  }

  // 8. Horarios: Gantt Diario
  if (has('sc_gantt')) {
    const day = options.ganttDay || state.selectedGanttDay;
    const body = `
      ${pkPdfSectionHeading(`Línea de Tiempo Operativa (Gantt) — ${b.pkEscape(b.pkFmtFullDate(day))}`, `Bloques de actividad continua y tiempos muertos (umbral ≥ ${state.idleThresholdMin} min)`)}
      ${pkPdfBuildGanttHtml({ b, a, state, targetDay: day })}
    `;
    pages.push({ sectionTag: 'Gantt Diario', bodyHtml: body });
  }

  // 9. Horarios: Mapa de Calor + Curva Horaria
  if (has('sc_heatmap')) {
    let hmMax = 1;
    let minHr = 23;
    let maxHr = 0;
    for (let d = 0; d < 7; d++) {
      for (let h = 0; h < 24; h++) {
        const v = a.heatmap[d][h].orders;
        if (v > 0) {
          if (v > hmMax) hmMax = v;
          if (h < minHr) minHr = h;
          if (h > maxHr) maxHr = h;
        }
      }
    }
    if (minHr > maxHr) { minHr = 8; maxHr = 20; }
    const sHr = Math.min(8, minHr);
    const eHr = Math.max(19, maxHr);
    const hrs = [];
    for (let h = sHr; h <= eHr; h++) hrs.push(h);

    const hmColor = (v) => {
      if (!v) return 'background:#f8fafc;color:#cbd5e1;';
      const r = v / hmMax;
      if (r < 0.2) return 'background:#dbeafe;color:#1e40af;';
      if (r < 0.45) return 'background:#93c5fd;color:#1e3a8a;';
      if (r < 0.72) return 'background:#3b82f6;color:#ffffff;';
      return 'background:#1d4ed8;color:#ffffff;';
    };

    const curveImg = pkPdfBuildHourlyCurveImg(a);
    const body = `
      ${pkPdfSectionHeading('Mapa de Calor de Pedidos Completados (Día × Hora Chile)')}
      <table style="width:100%;border-collapse:separate;border-spacing:2px;font-size:6.6pt;margin-bottom:12px;">
        <thead>
          <tr>
            <th style="width:36px;"></th>
            ${hrs.map(h => `<th style="text-align:center;color:#64748b;font-weight:700;padding:2px;">${String(h).padStart(2, '0')}h</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${b.PK_DAY_NAMES.map((dn, dIdx) => `
            <tr>
              <td style="font-weight:700;color:#334155;text-align:right;padding-right:5px;">${dn}</td>
              ${hrs.map(h => {
                const v = a.heatmap[dIdx][h].orders;
                return `<td style="height:22px;border-radius:4px;text-align:center;font-weight:700;${hmColor(v)}">${v > 0 ? v : ''}</td>`;
              }).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>

      ${pkPdfSectionHeading('Curva Horaria: Volumen Acumulado vs Pickers Conectados')}
      ${curveImg ? `<div style="border:1px solid #e2e8f0;border-radius:8px;padding:6px;background:#ffffff;text-align:center;"><img src="${curveImg}" style="width:100%;max-height:215px;object-fit:contain;"></div>` : ''}
    `;
    pages.push({ sectionTag: 'Horarios y Mapa de Calor', bodyHtml: body });
  }

  // 10. Horarios: Registro de Tiempos Muertos
  if (has('sc_idle_table')) {
    const gaps = (a.allIdleGaps || []).slice(0, 120);
    const chunks = pkPdfChunkArray(gaps, rowsPerPage);
    chunks.forEach((chunk, idx) => {
      const body = `
        ${pkPdfSectionHeading(`Registro Detallado de Tiempos Muertos ≥ ${state.idleThresholdMin} min ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `Total detectado en período: ${b.pkFmtInt(a.allIdleGaps.length)} pausas (${b.pkFmtHours(kpis.teamIdleSec)})`)}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Fecha' }, { label: 'Operario' }, { label: 'Sucursal' },
            { label: 'Inicio → Fin' }, { label: 'Duración', align: 'right' },
            { label: 'Clasificación' }, { label: 'Pedido Antes' }, { label: 'Pedido Después' }
          ],
          rowsHtml: chunk.map((g, i) => `
            <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(b.pkFmtFullDate(g.ymd))}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(g.pickerName)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(g.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${g.startHhmm} → ${g.endHhmm}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtDurationMin(g.durationMin)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(b.pkEscape(g.category.label), g.category.key === 'long' ? 'danger' : (g.category.key === 'lunch' ? 'accent' : 'warning'))}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(g.prevOrder)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(g.nextOrder)}</td>
            </tr>
          `),
          emptyMsg: 'No se detectaron tiempos muertos con el umbral actual.'
        })}
      `;
      pages.push({ sectionTag: 'Tiempos Muertos', bodyHtml: body });
    });
  }

  // 11. Calidad: Complejidad y Modalidades
  if (has('qu_complexity')) {
    const body = `
      ${pkPdfSectionHeading('Complejidad de Pedidos en Picking')}
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:16px;">
        ${(a.complexityList || []).map(c => `
          <div style="padding:10px 12px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:7px;">
            <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#64748b;">${b.pkEscape(c.label)}</div>
            <div style="font-size:14pt;font-weight:800;color:#0f172a;margin:3px 0;">${b.pkFmtInt(c.orders)} <span style="font-size:8pt;color:#64748b;">(${b.pkFmtDec(c.sharePct, 1)}%)</span></div>
            <div style="font-size:7pt;color:#475569;">${b.pkFmtInt(c.units)} unid. · Prom ${b.pkFmtDec(c.avgUnits, 1)} u/ped</div>
            <div style="font-size:7pt;color:#334155;margin-top:2px;">Ciclo med.: <strong>${c.medianCycleSec !== null ? b.pkFmtDurationSec(c.medianCycleSec) : 'Escaneo único'}</strong></div>
          </div>
        `).join('')}
      </div>

      ${pkPdfSectionHeading('Modalidades de Preparación y Operación Auxiliar')}
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;">
        <div style="padding:10px 12px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:7px;">
          <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#1d4ed8;">Escáner vs Asistido</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;margin:3px 0;">${b.pkFmtInt(Math.max(0, kpis.completedOrders - kpis.assistedCount))} / ${kpis.assistedCount}</div>
          <div style="font-size:7pt;color:#475569;">Modo Lote: ${kpis.modoLoteCount} · Mobile: ${kpis.mobileCount}</div>
        </div>
        <div style="padding:10px 12px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:7px;">
          <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#475569;">Solicitudes Especiales</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;margin:3px 0;">${b.pkFmtInt(kpis.solicitudEspCount)}</div>
          <div style="font-size:7pt;color:#475569;">Campañas, regalos y consolidados</div>
        </div>
        <div style="padding:10px 12px;background:#f0fdf4;border:1px solid #86efac;border-radius:7px;">
          <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#15803d;">Retiros en Sucursal</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;margin:3px 0;">${b.pkFmtInt(kpis.pickupsDelivered)} entreg.</div>
          <div style="font-size:7pt;color:#475569;">${b.pkFmtInt(kpis.pickupsPending)} esperando retiro</div>
        </div>
        <div style="padding:10px 12px;background:#faf5ff;border:1px solid #d8b4fe;border-radius:7px;">
          <div style="font-size:6.8pt;font-weight:700;text-transform:uppercase;color:#6d28d9;">Reposiciones Stock</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;margin:3px 0;">${b.pkFmtInt(kpis.stockRequestsCompleted)} / ${kpis.stockRequestsTotal}</div>
          <div style="font-size:7pt;color:#475569;">Transferencias internas preparadas</div>
        </div>
      </div>
    `;
    pages.push({ sectionTag: 'Complejidad y Modalidades', bodyHtml: body });
  }

  // 12. Calidad: Esfuerzo Operativo por Comercio
  if (has('qu_commerces')) {
    const coms = [...(a.commercesList || [])].sort((x, y) => y.orders - x.orders);
    const chunks = pkPdfChunkArray(coms, rowsPerPage);
    chunks.forEach((chunk, idx) => {
      const body = `
        ${pkPdfSectionHeading(`Esfuerzo Operativo y Complejidad por Comercio ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `${coms.length} comercios activos en el período`)}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Comercio' }, { label: 'Sucursal' }, { label: 'Pedidos', align: 'right' }, { label: '% Vol.', align: 'right' },
            { label: 'Unidades', align: 'right' }, { label: 'Unid/Ped', align: 'right' }, { label: 'SKUs/Ped', align: 'right' },
            { label: 'Lead Cola', align: 'right' }, { label: 'Ciclo Med.', align: 'right' }, { label: 'Fricción', align: 'right' }
          ],
          rowsHtml: chunk.map((c, i) => `
            <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(c.comercio)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(c.mainSucursal.replace(/^Sucursal\s+/i, ''))}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtInt(c.orders)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(c.sharePct, 1)}%</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(c.units)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtDec(c.avgUnits, 2)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDec(c.avgLines, 2)}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${c.medianLeadMin !== null ? b.pkFmtDurationMin(c.medianLeadMin) : '—'}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${c.medianCycleSec !== null ? b.pkFmtDurationSec(c.medianCycleSec) : '—'}</td>
              <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${c.issues > 0 ? pkPdfPill(`${c.issues} (${b.pkFmtDec(c.issueRatePct, 1)}%)`, c.issueRatePct >= 5 ? 'danger' : 'warning') : pkPdfPill('0%', 'success')}</td>
            </tr>
          `)
        })}
      `;
      pages.push({ sectionTag: 'Comercios', bodyHtml: body });
    });
  }

  // 13. Calidad: Excepciones y Retrabajo
  if (has('qu_exceptions')) {
    const ex = (a.exceptionsList || []).slice(0, 100);
    const chunks = pkPdfChunkArray(ex, rowsPerPage);
    chunks.forEach((chunk, idx) => {
      const body = `
        ${pkPdfSectionHeading(`Auditoría de Excepciones y Retrabajo ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `${a.exceptionsList.length} pedidos con asistido, anulación, observación, derivación o multi-picker`)}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Fecha' }, { label: 'Folio' }, { label: 'Comercio' },
            { label: 'Tipo' }, { label: 'Operario(s)' }, { label: 'Detalle / Motivo' }
          ],
          rowsHtml: chunk.map((e, i) => {
            const tags = [];
            if (e.hasAssisted) tags.push('Asistido');
            if (e.hasAnulacion) tags.push('Anulación');
            if (e.hasObs) tags.push('Obs');
            if (e.hasDerivado) tags.push('Derivado');
            if (e.isMultiPicker) tags.push('Multi-Picker');
            return `
              <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;white-space:nowrap;">${b.pkFmtShortDate(e.ymd)} ${e.hhmm}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-weight:700;">${b.pkEscape(e.pedido)}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(e.comercio)}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(tags.join(' · '), e.hasObs || e.hasAnulacion ? 'danger' : 'warning')}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(e.pickers.join(', '))}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;color:#475569;font-size:6.6pt;">${b.pkEscape(e.notes)}</td>
              </tr>
            `;
          }),
          emptyMsg: 'Sin excepciones registradas en el período.'
        })}
      `;
      pages.push({ sectionTag: 'Excepciones y Calidad', bodyHtml: body });
    });
  }

  // 14. Cola en Vivo
  if (has('lq_queue')) {
    const q = a.liveQueue;
    const critOrders = (q.allOrders || []).filter(o => !o.isCompleted && !o.isVirtual).slice(0, 80);
    const chunks = pkPdfChunkArray(critOrders, isLandscape ? 12 : 18);

    chunks.forEach((chunk, idx) => {
      const headerCards = idx === 0 ? `
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:10px;">
          <div style="padding:8px 10px;background:#f0fdf4;border:1px solid #86efac;border-radius:6px;">
            <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#15803d;">Cola &lt; 2 horas</div>
            <div style="font-size:12pt;font-weight:800;color:#0f172a;">${b.pkFmtInt(q.aging.lt2h)}</div>
          </div>
          <div style="padding:8px 10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;">
            <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#1d4ed8;">2 a 6 horas</div>
            <div style="font-size:12pt;font-weight:800;color:#0f172a;">${b.pkFmtInt(q.aging.h2to6)}</div>
          </div>
          <div style="padding:8px 10px;background:#fffbeb;border:1px solid #fcd34d;border-radius:6px;">
            <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#b45309;">6 a 24 horas</div>
            <div style="font-size:12pt;font-weight:800;color:#0f172a;">${b.pkFmtInt(q.aging.h6to24)}</div>
          </div>
          <div style="padding:8px 10px;background:#fef2f2;border:1px solid #fca5a5;border-radius:6px;">
            <div style="font-size:6.4pt;font-weight:700;text-transform:uppercase;color:#b91c1c;">&gt; 24 horas (Alerta SLA)</div>
            <div style="font-size:12pt;font-weight:800;color:#dc2626;">${b.pkFmtInt(q.aging.gt24h)}</div>
          </div>
        </div>
      ` : '';

      const body = `
        ${pkPdfSectionHeading(`Cola Activa en Bodegas Físicas ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `${b.pkFmtInt(q.totalPhysicalPending)} pendientes físicos · ${q.totalPriorityPending} urgentes · ${q.totalPartialStuck} parciales · ${q.totalObsPending} con obs`)}
        ${headerCards}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Folio' }, { label: 'Estado' }, { label: 'Sucursal' }, { label: 'Comercio' },
            { label: 'Agenda' }, { label: 'Unid/SKUs', align: 'right' }, { label: 'Antigüedad', align: 'right' }, { label: 'Observación' }
          ],
          rowsHtml: chunk.map((o, i) => `
            <tr style="background:${o.is_priority ? '#fef2f2' : (i % 2 === 0 ? '#ffffff' : '#f8fafc')};">
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-weight:700;">${b.pkEscape(o.order_number)} ${o.is_priority ? pkPdfPill('URGENTE', 'danger') : ''}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(b.pkEscape(o.sheet_status), o.isObs ? 'danger' : (o.isPartial ? 'warning' : 'primary'))}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(o.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(o.comercio)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(o.agenda)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(o.units)} / ${o.lines}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-family:monospace;font-weight:700;color:${o.ageHours >= 24 ? '#dc2626' : '#334155'};">${b.pkFmtDurationMin(o.ageHours * 60)}</td>
              <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;color:#475569;font-size:6.5pt;">${b.pkEscape((o.observation || o.priority_reason || '—').slice(0, 75))}</td>
            </tr>
          `),
          emptyMsg: 'Sin pedidos pendientes en bodegas físicas.'
        })}
      `;
      pages.push({ sectionTag: 'Cola en Vivo', bodyHtml: body });
    });
  }

  // 15. Auditoría de Escaneos (últimos 120 filtrados)
  if (has('ev_audit')) {
    const recentEvs = [...(a.filteredEvents || [])].reverse().slice(0, 120);
    const chunks = pkPdfChunkArray(recentEvs, rowsPerPage);
    chunks.forEach((chunk, idx) => {
      const body = `
        ${pkPdfSectionHeading(`Auditoría de Escaneos Recientes ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`, `Mostrando los últimos ${recentEvs.length} de ${b.pkFmtInt(a.filteredEvents.length)} eventos del período`)}
        ${pkPdfTableHtml({
          headers: [
            { label: 'Fecha y Hora' }, { label: 'Operario' }, { label: 'Folio' },
            { label: 'Comercio' }, { label: 'Estado' }, { label: 'Sucursal' }, { label: 'Detalle / Comentario' }
          ],
          rowsHtml: chunk.map((e, i) => `
            <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;font-family:monospace;white-space:nowrap;">${b.pkFmtShortDate(e.ymd)} ${e.hhmmss}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(e.pickerName)}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(e.pedido)}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(e.comercio)}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(b.pkEscape(e.estado), e.isCompleted ? 'success' : (e.isObs || e.isAnulacion ? 'danger' : 'primary'))}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;">${b.pkEscape(e.sucursal.replace(/^Sucursal\s+/i, ''))}</td>
              <td style="padding:4px 5px;border-bottom:1px solid #e2e8f0;font-size:6.4pt;color:#475569;">${b.pkEscape((e.comentarios || e.items_summary || '').slice(0, 75))}</td>
            </tr>
          `),
          fontSize: '6.7pt'
        })}
      `;
      pages.push({ sectionTag: 'Auditoría de Escaneos', bodyHtml: body });
    });
  }

  return pages;
}

// ============================================================================
// GENERADOR DE EXPEDIENTE INDIVIDUAL PDF POR USUARIO
// ============================================================================

function pkPdfBuildOperatorDossierPages(opNorms, options = {}) {
  const b = pkPdfBridge();
  const { state, analytics: a } = b;
  const { opByNorm } = b.pkBuildAllCalendarUsers(a);
  const isLandscape = options.orientation !== 'portrait';
  const calMonth = options.calendarMonth || state.calendarMonth || (state.dateTo || b.pkChileYmdNow(0)).slice(0, 7);
  const includeCalendar = options.includeCalendar !== false;
  const includeDaily = options.includeDaily !== false;
  const includeGaps = options.includeGaps !== false;
  const teamRate = a.kpis.ordersPerActiveHour || 1;
  const pages = [];

  for (const opNorm of opNorms) {
    const op = opByNorm.get(opNorm);
    if (!op) continue;
    const hasStats = op.completedOrders > 0 || op.scans > 0;
    const rateVsTeam = hasStats ? (((op.ordersPerActiveHour || 0) - teamRate) / teamRate) * 100 : 0;

    // Página 1 del Expediente: Ficha + KPIs + Calendario Mensual + Top Comercios/Agendas
    const page1Body = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#f8fafc;border:1px solid #cbd5e1;border-left:5px solid #2563eb;border-radius:8px;margin-bottom:11px;">
        <div>
          <div style="font-size:12pt;font-weight:800;color:#0f172a;">${b.pkEscape(op.displayName)} ${pkPdfPill(op.role === 'admin' ? 'Admin' : 'Picker', op.role === 'admin' ? 'accent' : 'primary')}</div>
          <div style="font-size:7.6pt;color:#475569;margin-top:2px;">Sucursal principal: <strong>${b.pkEscape(op.mainSucursal || '—')}</strong> · Días activos en rango: <strong>${op.daysActive || 0}</strong></div>
        </div>
        <div style="text-align:right;font-size:7.6pt;color:#475569;">
          <div>Horario promedio: <strong style="font-family:monospace;color:#0f172a;">${b.pkFmtMinuteOfDay(op.avgStartMin)} – ${b.pkFmtMinuteOfDay(op.avgEndMin)}</strong></div>
          <div>Retiros entregados: <strong>${op.pickupsDelivered || 0}</strong> · Reposiciones: <strong>${op.stockRequestsDone || 0}</strong></div>
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:11px;">
        <div style="padding:8px 10px;background:#ffffff;border:1px solid #cbd5e1;border-top:3px solid #2563eb;border-radius:6px;">
          <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Pedidos / Unidades</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;">${b.pkFmtInt(op.completedOrders)} <span style="font-size:8pt;color:#64748b;">/ ${b.pkFmtInt(op.units)} u.</span></div>
          <div style="font-size:6.6pt;color:#475569;">${b.pkFmtDec(op.sharePct || 0, 1)}% del equipo · ${b.pkFmtDec(op.avgUnitsPerOrder || 0, 1)} u/ped</div>
        </div>
        <div style="padding:8px 10px;background:#ffffff;border:1px solid #cbd5e1;border-top:3px solid #10b981;border-radius:6px;">
          <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Ritmo Efectivo</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;">${b.pkFmtDec(op.ordersPerActiveHour || 0, 1)} <span style="font-size:8pt;color:#64748b;">ped/h</span></div>
          <div style="font-size:6.6pt;font-weight:700;color:${rateVsTeam >= 0 ? '#059669' : '#dc2626'};">${hasStats ? `${rateVsTeam >= 0 ? '+' : ''}${b.pkFmtDec(rateVsTeam, 1)}% vs equipo (${b.pkFmtDec(teamRate, 1)})` : 'Sin actividad'}</div>
        </div>
        <div style="padding:8px 10px;background:#ffffff;border:1px solid #cbd5e1;border-top:3px solid #f59e0b;border-radius:6px;">
          <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Aprovechamiento</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;">${hasStats ? b.pkFmtDec(op.efficiencyPct || 0, 0) + '%' : '—'}</div>
          <div style="font-size:6.6pt;color:#475569;">Act: ${b.pkFmtHours(op.totalActiveSec || 0)} · Mto: ${b.pkFmtHours(op.totalIdleSec || 0)}</div>
        </div>
        <div style="padding:8px 10px;background:#ffffff;border:1px solid #cbd5e1;border-top:3px solid #7c3aed;border-radius:6px;">
          <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Calidad First-Pass</div>
          <div style="font-size:13pt;font-weight:800;color:#0f172a;">${hasStats ? b.pkFmtDec(op.firstPassPct || 100, 1) + '%' : '—'}</div>
          <div style="font-size:6.6pt;color:#475569;">Ciclo med.: ${op.medianMultiItemCycleSec ? b.pkFmtDurationSec(op.medianMultiItemCycleSec) : '—'} · ${op.idleGapsCount || 0} pausas</div>
        </div>
      </div>

      ${includeCalendar ? `
        ${pkPdfSectionHeading(`Calendario Mensual de Pedidos y Ausencias — ${calMonth}`)}
        ${pkPdfBuildCalendarHtml({ b, a, state, selectedUser: op.norm, calMonth, compact: true })}
      ` : ''}

      ${(op.topCommerces && op.topCommerces.length > 0) ? `
        <div style="margin-top:10px;display:flex;gap:14px;flex-wrap:wrap;font-size:7.1pt;color:#334155;">
          <div><strong>Comercios frecuentes:</strong> ${op.topCommerces.map(([c, n]) => `${b.pkEscape(c)} (${n})`).join(' · ')}</div>
          ${(op.topAgendas && op.topAgendas.length > 0) ? `<div><strong>Agendas:</strong> ${op.topAgendas.map(([ag, n]) => `${b.pkEscape(ag)} (${n})`).join(' · ')}</div>` : ''}
        </div>
      ` : ''}
    `;
    pages.push({ sectionTag: `Usuario: ${op.displayName}`, bodyHtml: page1Body });

    // Página 2+: Desglose Diario + Pausas del usuario
    const dailyRows = op.dailyBreakdown || [];
    const gapRows = (op.idleGaps || []).slice(0, 35);

    if (includeDaily && dailyRows.length > 0) {
      const dChunks = pkPdfChunkArray(dailyRows, isLandscape ? 16 : 22);
      dChunks.forEach((chunk, idx) => {
        const body = `
          ${pkPdfSectionHeading(`Desglose Diario de Jornadas — ${b.pkEscape(op.displayName)} ${dChunks.length > 1 ? `(${idx + 1}/${dChunks.length})` : ''}`)}
          ${pkPdfTableHtml({
            headers: [
              { label: 'Fecha' }, { label: 'Inicio – Fin' }, { label: 'Pedidos', align: 'right' }, { label: 'Unidades', align: 'right' },
              { label: 'Ped/h Act.', align: 'right' }, { label: 'T. Activo', align: 'right' }, { label: 'T. Muerto', align: 'right' },
              { label: 'Pausas', align: 'right' }, { label: '% Activo', align: 'right' }
            ],
            rowsHtml: chunk.map((d, i) => `
              <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(b.pkFmtFullDate(d.ymd))}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${d.firstHhmm} – ${d.lastHhmm}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtInt(d.completedOrders)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtInt(d.units)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#059669;">${d.ordersPerActiveHour !== null ? b.pkFmtDec(d.ordersPerActiveHour, 1) : '—'}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDurationMin(d.activeSec / 60)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${b.pkFmtDurationMin(d.idleSec / 60)}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;">${d.idleGapsCount}</td>
                <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtDec(d.efficiencyPct, 0)}%</td>
              </tr>
            `)
          })}
        `;
        pages.push({ sectionTag: `Jornadas: ${op.displayName}`, bodyHtml: body });
      });
    }

    if (includeGaps && gapRows.length > 0) {
      const gChunks = pkPdfChunkArray(gapRows, isLandscape ? 16 : 22);
      gChunks.forEach((chunk, idx) => {
        const body = `
          ${pkPdfSectionHeading(`Tiempos Muertos Detectados (≥ ${state.idleThresholdMin} min) — ${b.pkEscape(op.displayName)} ${gChunks.length > 1 ? `(${idx + 1}/${gChunks.length})` : ''}`)}
          ${pkPdfTableHtml({
            headers: [
              { label: 'Fecha' }, { label: 'Inicio → Fin' }, { label: 'Duración', align: 'right' },
              { label: 'Clasificación' }, { label: 'Pedido Anterior' }, { label: 'Pedido Siguiente' }
            ],
            rowsHtml: chunk.map((g, i) => `
              <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(b.pkFmtFullDate(g.ymd))}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${g.startHhmm} → ${g.endHhmm}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;">${b.pkFmtDurationMin(g.durationMin)}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(b.pkEscape(g.category.label), g.category.key === 'long' ? 'danger' : (g.category.key === 'lunch' ? 'accent' : 'warning'))}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(g.prevOrder)}</td>
                <td style="padding:4.5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;">${b.pkEscape(g.nextOrder)}</td>
              </tr>
            `)
          })}
        `;
        pages.push({ sectionTag: `Pausas: ${op.displayName}`, bodyHtml: body });
      });
    }
  }

  return pages;
}

// ============================================================================
// MOTOR DE COMPILACIÓN A PDF MULTI-PÁGINA (html2pdf + jsPDF, A4 ALTA RESOLUCIÓN)
// ============================================================================

async function pkPdfCompileAndSave({ title, subtitle, metaLines, pages, filename, orientation = 'landscape' }) {
  if (typeof html2pdf === 'undefined') {
    if (typeof Swal !== 'undefined') {
      Swal.fire('Librería no disponible', 'html2pdf aún está cargando. Intenta nuevamente en unos segundos.', 'warning');
    }
    return false;
  }
  if (!pages || pages.length === 0) {
    if (typeof Swal !== 'undefined') {
      Swal.fire('Sin contenido', 'Selecciona al menos una sección o usuario con datos para generar el PDF.', 'info');
    }
    return false;
  }

  const isLandscape = orientation === 'landscape';
  const pageWidthMm = isLandscape ? 297 : 210;
  const pageHeightMm = isLandscape ? 210 : 297;
  const totalPages = pages.length;

  const renderRoot = document.createElement('div');
  renderRoot.id = 'pk-pdf-temp-root';
  renderRoot.style.cssText = 'position:fixed;top:-99999px;left:-99999px;z-index:-9999;background:#ffffff;color:#0f172a;';

  renderRoot.innerHTML = pages.map((p, idx) => pkPdfWrapPage({
    title,
    subtitle,
    metaLines,
    bodyHtml: p.bodyHtml,
    sectionTag: p.sectionTag || '',
    pageNum: idx + 1,
    totalPages,
    isLandscape
  })).join('');
  document.body.appendChild(renderRoot);

  if (typeof Swal !== 'undefined') {
    Swal.fire({
      title: 'Generando Reporte PDF…',
      html: `<div style="font-size:0.88rem;color:#475569;">Renderizando páginas en alta resolución (<strong id="pk-pdf-progress">1 de ${totalPages}</strong>)</div>`,
      allowOutsideClick: false,
      didOpen: () => Swal.showLoading()
    });
  }

  try {
    // Esperar carga de imágenes embebidas (logo + gráficos PNG)
    const imgs = Array.from(renderRoot.querySelectorAll('img'));
    if (imgs.length > 0) {
      await new Promise(resolve => {
        let doneCount = 0;
        let resolved = false;
        const finish = () => { if (!resolved) { resolved = true; resolve(); } };
        const timer = setTimeout(finish, 1800);
        imgs.forEach(img => {
          if (img.complete) {
            doneCount++;
            if (doneCount >= imgs.length) { clearTimeout(timer); finish(); }
          } else {
            img.onload = img.onerror = () => {
              doneCount++;
              if (doneCount >= imgs.length) { clearTimeout(timer); finish(); }
            };
          }
        });
      });
    }

    const pageEls = Array.from(renderRoot.querySelectorAll('.pk-pdf-page'));
    const baseOpt = {
      margin: 0,
      image: { type: 'jpeg', quality: 0.96 },
      html2canvas: {
        scale: 2,
        useCORS: true,
        allowTaint: true,
        scrollY: 0,
        scrollX: 0,
        logging: false,
        backgroundColor: '#ffffff',
        ignoreElements: (el) => {
          if (!el || !el.tagName) return false;
          if (el.parentElement === document.body && !el.classList.contains('html2pdf__overlay') && el.id !== 'pk-pdf-temp-root') return true;
          return false;
        }
      },
      jsPDF: { unit: 'mm', format: 'a4', orientation }
    };

    const tinyCanvas = document.createElement('canvas');
    tinyCanvas.width = 4;
    tinyCanvas.height = 4;
    const pdf = await html2pdf().set(baseOpt).from(tinyCanvas, 'canvas').toPdf().get('pdf');
    pdf.addPage('a4', orientation);
    pdf.deletePage(1);

    for (let i = 0; i < pageEls.length; i++) {
      const progEl = document.getElementById('pk-pdf-progress');
      if (progEl) progEl.textContent = `${i + 1} de ${pageEls.length}`;

      const canvas = await html2pdf().set(baseOpt).from(pageEls[i]).toCanvas().get('canvas');
      const imgData = canvas.toDataURL('image/jpeg', 0.96);
      if (i > 0) pdf.addPage('a4', orientation);

      // Ajustar proporcionalmente si una página excede levemente el alto A4 para evitar recortes
      const canvasRatio = canvas.height / Math.max(1, canvas.width);
      let drawW = pageWidthMm;
      let drawH = pageWidthMm * canvasRatio;
      let offsetX = 0;
      if (drawH > pageHeightMm) {
        drawH = pageHeightMm;
        drawW = pageHeightMm / canvasRatio;
        offsetX = (pageWidthMm - drawW) / 2;
      }
      pdf.addImage(imgData, 'JPEG', offsetX, 0, drawW, drawH);
    }

    const safeFile = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
    pdf.save(safeFile);
    if (typeof Swal !== 'undefined') Swal.close();
    return true;
  } catch (err) {
    console.error('[PickerKPIs PDF] Error generando PDF:', err);
    if (typeof Swal !== 'undefined') {
      Swal.fire('Error al generar PDF', err?.message || 'Error inesperado', 'error');
    }
    return false;
  } finally {
    renderRoot.remove();
  }
}

function pkPdfBuildMetaLines(b) {
  const s = b.state;
  const lines = [
    `<strong>Período:</strong> ${b.pkFmtShortDate(s.dateFrom)} – ${b.pkFmtShortDate(s.dateTo)}`,
    `<strong>Sucursal:</strong> ${s.sucursal === 'ALL' ? 'Todas' : b.pkEscape(s.sucursal)} · <strong>Umbral Mto:</strong> ≥${s.idleThresholdMin}m`
  ];
  const extras = [];
  if (s.comercio !== 'ALL') extras.push(`Comercio: ${b.pkEscape(s.comercio)}`);
  if (s.agenda !== 'ALL') extras.push(`Agenda: ${b.pkEscape(s.agenda)}`);
  if (s.operator !== 'ALL') extras.push(`Operario filtrado`);
  if (!s.includeAdmins) extras.push('Solo Pickers');
  if (extras.length > 0) lines.push(extras.join(' · '));
  return lines;
}

// ============================================================================
// ACCESOS DIRECTOS 1-CLIC (SECCIÓN, PESTAÑA, USUARIO, TRAZA DE PEDIDO)
// ============================================================================

window.pkExportPdfSection = async function(sectionId, customOpts = {}) {
  const b = pkPdfBridge();
  if (!b || !b.analytics) return;
  const secMeta = PK_PDF_GROUPS.flatMap(g => g.sections).find(s => s.id === sectionId);
  const label = secMeta ? secMeta.label : sectionId;
  const orientation = customOpts.orientation || 'landscape';
  const pages = pkPdfBuildSectionPages([sectionId], { orientation, ...customOpts });
  const file = `Stocka_KPIs_Picker_${pkPdfSanitizeFile(label)}_${b.state.dateFrom}_a_${b.state.dateTo}.pdf`;
  return pkPdfCompileAndSave({
    title: `KPIs Picking & Packing — ${label}`,
    subtitle: 'STOCKA WMS · Reporte por Sección de Operaciones de Bodega',
    metaLines: pkPdfBuildMetaLines(b),
    pages,
    filename: file,
    orientation
  });
};

window.pkExportPdfCurrentTab = async function() {
  const b = pkPdfBridge();
  if (!b || !b.analytics) return;
  const tab = b.state.activeTab;
  let sectionIds = [];
  let tabName = 'Reporte';
  if (tab === 'events') {
    sectionIds = ['ev_audit'];
    tabName = 'Auditoria_Escaneos';
  } else {
    const grp = PK_PDF_GROUPS.find(g => g.tabId === tab);
    if (grp) {
      sectionIds = grp.sections.map(s => s.id).filter(id => !(tab === 'live_queue' && id === 'ev_audit'));
      tabName = grp.tabLabel;
    }
  }
  const pages = pkPdfBuildSectionPages(sectionIds, { orientation: 'landscape' });
  const file = `Stocka_KPIs_Picker_${pkPdfSanitizeFile(tabName)}_${b.state.dateFrom}_a_${b.state.dateTo}.pdf`;
  return pkPdfCompileAndSave({
    title: `KPIs Picking & Packing — ${tabName}`,
    subtitle: 'STOCKA WMS · Reporte Completo de Pestaña',
    metaLines: pkPdfBuildMetaLines(b),
    pages,
    filename: file,
    orientation: 'landscape'
  });
};

window.pkExportPdfOperator = async function(opNorm, opts = {}) {
  const b = pkPdfBridge();
  if (!b || !b.analytics) return;
  const { list, opByNorm } = b.pkBuildAllCalendarUsers(b.analytics);
  const norms = opNorm === 'ALL_INDIVIDUAL' ? list.map(u => u.norm) : [opNorm];
  const singleOp = opNorm !== 'ALL_INDIVIDUAL' ? opByNorm.get(opNorm) : null;
  const orientation = opts.orientation || 'landscape';

  const pages = pkPdfBuildOperatorDossierPages(norms, {
    orientation,
    calendarMonth: opts.calendarMonth || b.state.calendarMonth,
    includeCalendar: opts.includeCalendar !== false,
    includeDaily: opts.includeDaily !== false,
    includeGaps: opts.includeGaps !== false
  });

  const titleName = singleOp ? singleOp.displayName : `Expedientes Individuales (${norms.length} usuarios)`;
  const file = `Stocka_KPIs_Picker_Usuario_${pkPdfSanitizeFile(singleOp ? singleOp.displayName : 'Todos')}_${b.state.dateFrom}_a_${b.state.dateTo}.pdf`;
  return pkPdfCompileAndSave({
    title: `Expediente Picker — ${titleName}`,
    subtitle: 'STOCKA WMS · Rendimiento Individual, Calendario de Actividad y Tiempos Muertos',
    metaLines: pkPdfBuildMetaLines(b),
    pages,
    filename: file,
    orientation
  });
};

window.pkExportPdfOrderTimeline = async function(rawPedido) {
  const b = pkPdfBridge();
  if (!b) return;
  const cleanPedido = String(rawPedido || '').trim();
  if (!cleanPedido) return;

  try {
    const client = b.pkGetPickerClient();
    const norm = b.pkNormOrder(cleanPedido);
    const variants = Array.from(new Set([cleanPedido, norm, '#' + norm]));
    const { data, error } = await client
      .from('history_logs')
      .select('id, created_at, sucursal, pedido, estado, items_summary, comentarios, agenda, courier, picker')
      .in('pedido', variants)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw error;

    const rows = data || [];
    const meta = b.analytics?.ordersMap?.get(norm)?.meta || b.state.rawOrdersMetaMap.get(norm) || null;
    const queuedStr = meta?.queued_at ? `${b.pkGetChileParts(meta.queued_at)?.ymd} ${b.pkGetChileParts(meta.queued_at)?.hhmmss}` : '—';

    let prevMs = null;
    const chunks = pkPdfChunkArray(rows, 24);
    const pages = chunks.map((chunk, idx) => {
      const topMeta = idx === 0 ? `
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-bottom:12px;">
          <div style="padding:8px 10px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;">
            <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Comercio / Sucursal</div>
            <div style="font-size:9.5pt;font-weight:800;color:#0f172a;">${b.pkEscape(meta?.comercio || 'Sin comercio')}</div>
            <div style="font-size:7pt;color:#475569;">${b.pkEscape(meta?.sucursal || rows[0]?.sucursal || '—')}</div>
          </div>
          <div style="padding:8px 10px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:6px;">
            <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#64748b;">Ingreso a Picker</div>
            <div style="font-size:9.5pt;font-weight:800;font-family:monospace;color:#0f172a;">${b.pkEscape(queuedStr)}</div>
            <div style="font-size:7pt;color:#475569;">${meta ? `${meta.total_units} unid. · ${meta.total_lines} SKUs` : `${rows.length} eventos`}</div>
          </div>
          <div style="padding:8px 10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;">
            <div style="font-size:6.5pt;font-weight:700;text-transform:uppercase;color:#1d4ed8;">Agenda / Courier</div>
            <div style="font-size:9.5pt;font-weight:800;color:#0f172a;">${b.pkEscape(rows[0]?.agenda || '—')}</div>
            <div style="font-size:7pt;color:#475569;">${b.pkEscape(rows[0]?.courier || '—')}</div>
          </div>
        </div>
      ` : '';

      const rowsHtml = chunk.map((r, i) => {
        const ch = b.pkGetChileParts(r.created_at);
        const delta = (prevMs !== null && ch) ? b.pkFmtDurationSec((ch.ms - prevMs) / 1000) : 'Inicio';
        if (ch) prevMs = ch.ms;
        const stUp = String(r.estado || '').toUpperCase();
        const tone = b.PK_COMPLETED_STATUSES.has(stUp) ? 'success' : (stUp.includes('OBS') ? 'danger' : 'primary');
        return `
          <tr style="background:${i % 2 === 0 ? '#ffffff' : '#f8fafc'};">
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-family:monospace;white-space:nowrap;">${ch ? `${b.pkFmtShortDate(ch.ymd)} ${ch.hhmmss}` : '—'}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;text-align:right;font-family:monospace;color:#64748b;">${delta}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;">${pkPdfPill(b.pkEscape(r.estado), tone)}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-weight:700;">${b.pkEscape(r.picker || '-')}</td>
            <td style="padding:5px 6px;border-bottom:1px solid #e2e8f0;font-size:6.6pt;color:#334155;">
              ${r.items_summary ? `<div>${b.pkEscape(r.items_summary)}</div>` : ''}
              ${r.comentarios ? `<div style="color:#64748b;">${b.pkEscape(r.comentarios)}</div>` : ''}
            </td>
          </tr>
        `;
      });

      return {
        sectionTag: `Pedido ${cleanPedido}`,
        bodyHtml: `
          ${topMeta}
          ${pkPdfSectionHeading(`Historial Cronológico de Escaneos ${chunks.length > 1 ? `(${idx + 1}/${chunks.length})` : ''}`)}
          ${pkPdfTableHtml({
            headers: [
              { label: 'Hora (CL)' }, { label: 'Δ Paso', align: 'right' }, { label: 'Estado' },
              { label: 'Operario' }, { label: 'Ítems / Comentario' }
            ],
            rowsHtml,
            emptyMsg: 'Sin eventos registrados en history_logs.'
          })}
        `
      };
    });

    return pkPdfCompileAndSave({
      title: `Traza de Pedido en Picker — ${cleanPedido}`,
      subtitle: 'STOCKA WMS · Auditoría Segundo a Segundo de Preparación',
      metaLines: [`<strong>Folio:</strong> ${b.pkEscape(cleanPedido)}`, `<strong>Eventos:</strong> ${rows.length}`],
      pages,
      filename: `Stocka_Traza_Picker_${pkPdfSanitizeFile(cleanPedido)}.pdf`,
      orientation: 'portrait'
    });
  } catch (err) {
    console.error('[PickerKPIs PDF] Error en traza de pedido:', err);
    if (typeof Swal !== 'undefined') Swal.fire('Error', err?.message || 'No se pudo generar el PDF de traza.', 'error');
  }
};

// ============================================================================
// MODAL CONSTRUCTOR INTERACTIVO DE PDF (SECCIONES / PESTAÑAS / USUARIOS)
// ============================================================================

window.pkClosePdfModal = function() {
  const el = document.getElementById('pk-pdf-builder-backdrop');
  if (el) el.remove();
};

function pkRenderPdfModalHtml() {
  const b = pkPdfBridge();
  const { state, analytics: a } = b;
  const { list: allUsers } = b.pkBuildAllCalendarUsers(a);
  const availDays = a.availableDays || [];

  if (!pkPdfModalState.ganttDay || !availDays.includes(pkPdfModalState.ganttDay)) {
    pkPdfModalState.ganttDay = state.selectedGanttDay || availDays[availDays.length - 1] || '';
  }
  if (!pkPdfModalState.calendarMonth) {
    pkPdfModalState.calendarMonth = state.calendarMonth || (state.dateTo || b.pkChileYmdNow(0)).slice(0, 7);
  }
  if (!pkPdfModalState.targetUser && allUsers.length > 0) {
    pkPdfModalState.targetUser = allUsers[0].norm;
  }

  const selCount = pkPdfModalState.selectedSections.size;

  const sectionsModeHtml = `
    <div class="pk-pdf-presets-row">
      <span style="font-size:0.73rem;font-weight:700;color:var(--color-text-muted);text-transform:uppercase;">Atajos rápidos:</span>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('current_tab')"><i class="ri-window-line"></i> Pestaña actual</button>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('executive')"><i class="ri-file-chart-line"></i> Informe Ejecutivo</button>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('users_calendar')"><i class="ri-calendar-check-line"></i> Usuarios + Calendario</button>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('schedules')"><i class="ri-time-line"></i> Horarios y Tiempos Muertos</button>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('all')"><i class="ri-checkbox-multiple-line"></i> Todo (${PK_PDF_ALL_SECTION_IDS.length})</button>
      <button type="button" class="pk-btn pk-btn-sm" onclick="window.pkPdfApplyPreset('none')">Limpiar</button>
    </div>

    <div class="pk-pdf-groups-grid">
      ${PK_PDF_GROUPS.map(g => {
        const allChecked = g.sections.every(s => pkPdfModalState.selectedSections.has(s.id));
        return `
          <div class="pk-pdf-group-box">
            <div class="pk-pdf-group-head">
              <strong><i class="${g.icon}"></i> ${b.pkEscape(g.tabLabel)}</strong>
              <button type="button" class="pk-pdf-link-btn" onclick="window.pkPdfToggleGroup('${g.tabId}')">
                ${allChecked ? 'Desmarcar' : 'Marcar pestaña'}
              </button>
            </div>
            <div class="pk-pdf-check-list">
              ${g.sections.map(s => `
                <label class="pk-pdf-check-item">
                  <input type="checkbox" ${pkPdfModalState.selectedSections.has(s.id) ? 'checked' : ''} onchange="window.pkPdfToggleSection('${s.id}', this.checked)">
                  <div>
                    <div class="pk-pdf-check-title">${b.pkEscape(s.label)}</div>
                    <div class="pk-pdf-check-desc">${b.pkEscape(s.desc)}</div>
                  </div>
                </label>
              `).join('')}
            </div>
          </div>
        `;
      }).join('')}
    </div>

    ${(pkPdfModalState.selectedSections.has('sc_gantt') || pkPdfModalState.selectedSections.has('op_calendar_monthly')) ? `
      <div class="pk-pdf-suboptions">
        ${pkPdfModalState.selectedSections.has('op_calendar_monthly') ? `
          <div class="pk-filter-field">
            <label><i class="ri-calendar-2-line"></i> Usuario para Calendario Mensual</label>
            <select class="pk-select" onchange="window.pkPdfSetModalOpt('calendarUser', this.value)">
              <option value="ALL_TEAM" ${pkPdfModalState.calendarUser === 'ALL_TEAM' ? 'selected' : ''}>Todo el equipo (Consolidado)</option>
              ${allUsers.map(u => `<option value="${b.pkEscape(u.norm)}" ${pkPdfModalState.calendarUser === u.norm ? 'selected' : ''}>${b.pkEscape(u.displayName)} (${b.pkFmtInt(u.completedOrders)} ped.)</option>`).join('')}
            </select>
          </div>
        ` : ''}
        ${pkPdfModalState.selectedSections.has('sc_gantt') ? `
          <div class="pk-filter-field">
            <label><i class="ri-bar-chart-horizontal-fill"></i> Día para Gantt Operativo</label>
            <select class="pk-select" onchange="window.pkPdfSetModalOpt('ganttDay', this.value)">
              ${[...availDays].reverse().map(d => `<option value="${d}" ${pkPdfModalState.ganttDay === d ? 'selected' : ''}>${b.pkEscape(b.pkFmtFullDate(d))}</option>`).join('')}
            </select>
          </div>
        ` : ''}
      </div>
    ` : ''}
  `;

  const userModeHtml = `
    <div class="pk-pdf-user-config">
      <div class="pk-filters-grid">
        <div class="pk-filter-field">
          <label><i class="ri-user-3-line"></i> Usuario(s) a exportar</label>
          <select class="pk-select" onchange="window.pkPdfSetModalOpt('targetUser', this.value)">
            <option value="ALL_INDIVIDUAL" ${pkPdfModalState.targetUser === 'ALL_INDIVIDUAL' ? 'selected' : ''}>Todos los usuarios — 1 expediente por persona (${allUsers.length})</option>
            ${allUsers.map(u => `<option value="${b.pkEscape(u.norm)}" ${pkPdfModalState.targetUser === u.norm ? 'selected' : ''}>${b.pkEscape(u.displayName)} (${u.role === 'admin' ? 'Admin' : 'Picker'} · ${b.pkFmtInt(u.completedOrders)} ped.)</option>`).join('')}
          </select>
        </div>

        <div class="pk-filter-field">
          <label><i class="ri-calendar-line"></i> Mes del Calendario Individual</label>
          <input type="month" class="pk-input" value="${b.pkEscape(pkPdfModalState.calendarMonth)}" onchange="window.pkPdfSetModalOpt('calendarMonth', this.value)">
        </div>
      </div>

      <div class="pk-pdf-check-list" style="margin-top:0.5rem;">
        <label class="pk-pdf-check-item">
          <input type="checkbox" ${pkPdfModalState.userIncludeCalendar ? 'checked' : ''} onchange="window.pkPdfSetModalOpt('userIncludeCalendar', this.checked)">
          <div>
            <div class="pk-pdf-check-title">Incluir Calendario Mensual de Pedidos y Días Sin Actividad</div>
            <div class="pk-pdf-check-desc">Grilla mensual propia del usuario con días hábiles sin actividad resaltados en rojo</div>
          </div>
        </label>
        <label class="pk-pdf-check-item">
          <input type="checkbox" ${pkPdfModalState.userIncludeDaily ? 'checked' : ''} onchange="window.pkPdfSetModalOpt('userIncludeDaily', this.checked)">
          <div>
            <div class="pk-pdf-check-title">Incluir Desglose Diario de Jornadas</div>
            <div class="pk-pdf-check-desc">Tabla día por día con hora inicio/fin, pedidos, unidades, ritmo ped/h y aprovechamiento</div>
          </div>
        </label>
        <label class="pk-pdf-check-item">
          <input type="checkbox" ${pkPdfModalState.userIncludeGaps ? 'checked' : ''} onchange="window.pkPdfSetModalOpt('userIncludeGaps', this.checked)">
          <div>
            <div class="pk-pdf-check-title">Incluir Registro de Tiempos Muertos del Usuario</div>
            <div class="pk-pdf-check-desc">Todas las pausas ≥ ${state.idleThresholdMin} min detectadas con hora exacta y folios</div>
          </div>
        </label>
      </div>
    </div>
  `;

  return `
    <div class="pk-modal-dialog" style="max-width: 920px;">
      <div class="pk-modal-header">
        <div>
          <h3 style="margin:0;font-size:1.06rem;display:flex;align-items:center;gap:0.45rem;">
            <i class="ri-file-pdf-2-line" style="color:#dc2626;font-size:1.25rem;"></i>
            Centro de Exportación PDF — KPIs Picking &amp; Packing
          </h3>
          <div style="font-size:0.75rem;color:var(--color-text-muted);margin-top:0.15rem;">
            Período activo: <strong>${b.pkFmtShortDate(state.dateFrom)} – ${b.pkFmtShortDate(state.dateTo)}</strong> · Siempre se genera en formato corporativo claro A4 apto para impresión
          </div>
        </div>
        <button type="button" class="pk-modal-close" onclick="window.pkClosePdfModal()" aria-label="Cerrar"><i class="ri-close-line"></i></button>
      </div>

      <div class="pk-modal-body">
        <div class="pk-pdf-mode-bar">
          <div class="pk-preset-group">
            <button type="button" class="pk-preset-btn ${pkPdfModalState.mode === 'sections' ? 'active' : ''}" onclick="window.pkPdfSetMode('sections')">
              <i class="ri-layout-masonry-line"></i> Por Secciones / Pestañas
            </button>
            <button type="button" class="pk-preset-btn ${pkPdfModalState.mode === 'user' ? 'active' : ''}" onclick="window.pkPdfSetMode('user')">
              <i class="ri-user-star-line"></i> Expediente por Usuario
            </button>
          </div>

          <div style="display:flex;align-items:center;gap:0.45rem;">
            <span style="font-size:0.74rem;font-weight:600;color:var(--color-text-muted);">Orientación:</span>
            <select class="pk-select" onchange="window.pkPdfSetModalOpt('orientation', this.value)" style="padding:0.32rem 0.55rem;">
              <option value="landscape" ${pkPdfModalState.orientation === 'landscape' ? 'selected' : ''}>Horizontal A4 (Recomendado)</option>
              <option value="portrait" ${pkPdfModalState.orientation === 'portrait' ? 'selected' : ''}>Vertical A4</option>
            </select>
          </div>
        </div>

        ${pkPdfModalState.mode === 'sections' ? sectionsModeHtml : userModeHtml}
      </div>

      <div class="pk-pdf-modal-footer">
        <span style="font-size:0.77rem;color:var(--color-text-muted);">
          ${pkPdfModalState.mode === 'sections'
            ? `<strong>${selCount}</strong> ${selCount === 1 ? 'sección seleccionada' : 'secciones seleccionadas'}`
            : (pkPdfModalState.targetUser === 'ALL_INDIVIDUAL' ? `Se generarán <strong>${allUsers.length} expedientes</strong> en un solo PDF` : 'Reporte individual con KPIs, calendario y jornadas')}
        </span>
        <div style="display:flex;gap:0.5rem;">
          <button type="button" class="pk-btn" onclick="window.pkClosePdfModal()">Cancelar</button>
          <button type="button" class="pk-btn pk-btn-danger" onclick="window.pkPdfGenerateFromModal()" ${pkPdfModalState.mode === 'sections' && selCount === 0 ? 'disabled' : ''}>
            <i class="ri-file-pdf-2-line"></i> Descargar PDF
          </button>
        </div>
      </div>
    </div>
  `;
}

function pkPdfRefreshModalDom() {
  const bd = document.getElementById('pk-pdf-builder-backdrop');
  if (!bd) return;
  bd.innerHTML = pkRenderPdfModalHtml();
}

window.pkOpenPdfModal = function(initialPreset = 'current_tab') {
  const b = pkPdfBridge();
  if (!b || !b.analytics) return;
  window.pkClosePdfModal();

  pkPdfModalState.ganttDay = b.state.selectedGanttDay || '';
  pkPdfModalState.calendarMonth = b.state.calendarMonth || (b.state.dateTo || b.pkChileYmdNow(0)).slice(0, 7);
  pkPdfModalState.calendarUser = b.state.calendarUser || 'AUTO';

  if (initialPreset === 'user') {
    pkPdfModalState.mode = 'user';
  } else {
    pkPdfModalState.mode = 'sections';
    window.pkPdfApplyPreset(initialPreset, false);
  }

  const bd = document.createElement('div');
  bd.id = 'pk-pdf-builder-backdrop';
  bd.className = 'pk-modal-backdrop';
  bd.onclick = (e) => { if (e.target === bd) window.pkClosePdfModal(); };
  bd.innerHTML = pkRenderPdfModalHtml();
  document.body.appendChild(bd);
};

window.pkPdfSetMode = function(mode) {
  pkPdfModalState.mode = mode;
  pkPdfRefreshModalDom();
};

window.pkPdfSetModalOpt = function(key, val) {
  pkPdfModalState[key] = val;
  if (key === 'targetUser' || key === 'orientation') pkPdfRefreshModalDom();
};

window.pkPdfToggleSection = function(sectionId, checked) {
  if (checked) pkPdfModalState.selectedSections.add(sectionId);
  else pkPdfModalState.selectedSections.delete(sectionId);
  pkPdfRefreshModalDom();
};

window.pkPdfToggleGroup = function(tabId) {
  const grp = PK_PDF_GROUPS.find(g => g.tabId === tabId);
  if (!grp) return;
  const allOn = grp.sections.every(s => pkPdfModalState.selectedSections.has(s.id));
  grp.sections.forEach(s => {
    if (allOn) pkPdfModalState.selectedSections.delete(s.id);
    else pkPdfModalState.selectedSections.add(s.id);
  });
  pkPdfRefreshModalDom();
};

window.pkPdfApplyPreset = function(preset, rerender = true) {
  const b = pkPdfBridge();
  const s = new Set();
  if (preset === 'current_tab' && b) {
    const tab = b.state.activeTab;
    if (tab === 'events') s.add('ev_audit');
    else {
      const grp = PK_PDF_GROUPS.find(g => g.tabId === tab);
      if (grp) grp.sections.forEach(sec => {
        if (!(tab === 'live_queue' && sec.id === 'ev_audit')) s.add(sec.id);
      });
    }
  } else if (preset === 'executive') {
    ['ov_kpis', 'ov_daily', 'ov_branches', 'op_scorecard', 'op_calendar_matrix', 'sc_gantt', 'qu_commerces'].forEach(id => s.add(id));
  } else if (preset === 'users_calendar') {
    ['op_charts', 'op_calendar_monthly', 'op_calendar_matrix', 'op_scorecard'].forEach(id => s.add(id));
  } else if (preset === 'schedules') {
    ['sc_gantt', 'sc_heatmap', 'sc_idle_table'].forEach(id => s.add(id));
  } else if (preset === 'all') {
    PK_PDF_ALL_SECTION_IDS.forEach(id => s.add(id));
  }
  pkPdfModalState.selectedSections = s;
  if (rerender) pkPdfRefreshModalDom();
};

window.pkPdfGenerateFromModal = async function() {
  const b = pkPdfBridge();
  if (!b || !b.analytics) return;
  const orientation = pkPdfModalState.orientation;

  if (pkPdfModalState.mode === 'user') {
    const target = pkPdfModalState.targetUser;
    const opts = {
      orientation,
      calendarMonth: pkPdfModalState.calendarMonth,
      includeCalendar: pkPdfModalState.userIncludeCalendar,
      includeDaily: pkPdfModalState.userIncludeDaily,
      includeGaps: pkPdfModalState.userIncludeGaps
    };
    window.pkClosePdfModal();
    await window.pkExportPdfOperator(target, opts);
    return;
  }

  const orderedIds = PK_PDF_ALL_SECTION_IDS.filter(id => pkPdfModalState.selectedSections.has(id));
  if (orderedIds.length === 0) return;

  const opts = {
    orientation,
    ganttDay: pkPdfModalState.ganttDay,
    calendarUser: pkPdfModalState.calendarUser,
    calendarMonth: pkPdfModalState.calendarMonth
  };
  window.pkClosePdfModal();

  const pages = pkPdfBuildSectionPages(orderedIds, opts);
  const tag = orderedIds.length === PK_PDF_ALL_SECTION_IDS.length
    ? 'Informe_Completo'
    : (orderedIds.length === 1 ? orderedIds[0] : `Personalizado_${orderedIds.length}_secciones`);

  await pkPdfCompileAndSave({
    title: 'Informe Operativo — KPIs Picking & Packing',
    subtitle: `STOCKA WMS · Reporte Personalizado (${orderedIds.length} secciones)`,
    metaLines: pkPdfBuildMetaLines(b),
    pages,
    filename: `Stocka_KPIs_Picker_${tag}_${b.state.dateFrom}_a_${b.state.dateTo}.pdf`,
    orientation
  });
};
