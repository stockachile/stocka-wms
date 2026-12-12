import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface NewsRow {
  id: string;
  title: string;
  subtitle?: string | null;
  body: string;
  cover_image?: string | null;
  category?: string | null;
  is_pinned?: boolean | null;
  target_role?: string | null;
  target_comercios?: string[] | null;
  target_user_ids?: string[] | null;
  status?: string | null;
  scheduled_at?: string | null;
  notify_email?: boolean | null;
  notify_push?: boolean | null;
  notify_inbox?: boolean | null;
  email_config?: {
    subject?: string;
    audience_preset?: string;
    commerce?: string;
    custom_recipients?: Array<{ email: string; name?: string }>;
  } | null;
}

interface Recipient {
  email: string;
  name: string;
  role: string;
  type: "user" | "contact";
  comercio: string;
  user_id?: string | null;
}

function unwrapTargetRole(rawRole?: string | null): "all" | "client" | "admin" {
  let tr = String(rawRole || "all").trim();
  if (tr.startsWith("scheduled:")) tr = tr.slice("scheduled:".length).trim();
  if (tr.startsWith("draft:")) tr = tr.slice("draft:".length).trim();
  if (tr === "client" || tr === "admin" || tr === "all") return tr;
  return "all";
}

function stripHtml(html: string): string {
  return String(html || "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeHtml(str: string): string {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isMerchantConfigActive(cfg: any): boolean {
  if (!cfg) return true;
  if (cfg.activo === false) return false;
  if (cfg.onboarding_checklist && cfg.onboarding_checklist.comercio_activo === false) return false;
  return true;
}

function buildNewsEmailHtml(newsItem: NewsRow, publishedIso: string): string {
  const cat = newsItem.category || "Actualización";
  let badgeBg = "#2563eb";
  let badgeIcon = "🚀";
  if (cat.includes("Operacion") || cat.includes("Logística")) {
    badgeBg = "#10b981";
    badgeIcon = "📦";
  } else if (cat.includes("Alerta")) {
    badgeBg = "#f59e0b";
    badgeIcon = "⚠️";
  } else if (cat.includes("Comunicado")) {
    badgeBg = "#8b5cf6";
    badgeIcon = "📢";
  } else if (cat.includes("Guía") || cat.includes("Tutorial")) {
    badgeBg = "#06b6d4";
    badgeIcon = "💡";
  } else if (cat.includes("Comercial") || cat.includes("Novedad")) {
    badgeBg = "#f43f5e";
    badgeIcon = "🎉";
  }

  const plainText = stripHtml(newsItem.body || "");
  const wordCount = plainText.split(/\s+/).filter(Boolean).length;
  const readTime = Math.max(1, Math.ceil(wordCount / 180));

  const pubDate = new Date(publishedIso).toLocaleDateString("es-CL", {
    timeZone: "America/Santiago",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const year = new Date(publishedIso).toLocaleDateString("es-CL", {
    timeZone: "America/Santiago",
    year: "numeric",
  });

  const safeTitle = escapeHtml(newsItem.title || "Noticia STOCKA");
  const safeSubtitle = newsItem.subtitle ? escapeHtml(newsItem.subtitle) : "";
  const safeCover = newsItem.cover_image ? escapeHtml(newsItem.cover_image) : "";
  const safeCat = escapeHtml(cat);

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
</head>
<body style="margin:0; padding:0; background-color:#f1f5f9; font-family:'Segoe UI', Roboto, -apple-system, BlinkMacSystemFont, Arial, sans-serif; -webkit-font-smoothing:antialiased; color:#1e293b;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color:#f1f5f9; padding:24px 12px;">
    <tr>
      <td align="center">
        <table width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:620px; background-color:#ffffff; border-radius:12px; overflow:hidden; box-shadow:0 4px 16px rgba(0,0,0,0.06); border:1px solid #e2e8f0;">
          
          <!-- Header Banner -->
          <tr>
            <td style="background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding:20px 28px; text-align:left;">
              <table width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="vertical-align: middle;">
                    <img src="https://raw.githubusercontent.com/stockachile/stocka-wms/main/img/stocka.cap.png" alt="STOCKA WMS" style="height:36px; max-height:36px; width:auto; display:inline-block; vertical-align:middle; border:0;" />
                  </td>
                  <td style="text-align: right; vertical-align: middle;">
                    <span style="display:inline-block; font-size:11px; font-weight:700; color:#ffffff; background-color:${badgeBg}; padding:4px 10px; border-radius:9999px; text-transform:uppercase; letter-spacing:0.5px;">
                      ${badgeIcon} ${safeCat}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          ${safeCover ? `
          <!-- Hero Cover Image -->
          <tr>
            <td style="padding:0;">
              <img src="${safeCover}" alt="${safeTitle}" style="width:100%; max-height:280px; object-fit:cover; display:block; border-bottom:1px solid #e2e8f0;" />
            </td>
          </tr>
          ` : ""}

          <!-- Article Content -->
          <tr>
            <td style="padding:28px 32px 24px 32px;">
              
              ${newsItem.is_pinned ? `
              <div style="margin-bottom:12px;">
                <span style="background:#fef3c7; color:#b45309; border:1px solid #fde68a; font-size:11px; font-weight:700; padding:3px 8px; border-radius:4px; text-transform:uppercase;">
                  📌 Noticia Destacada
                </span>
              </div>
              ` : ""}

              <h1 style="margin:0 0 10px 0; font-size:22px; font-weight:800; color:#0f172a; line-height:1.35; letter-spacing:-0.3px;">
                ${safeTitle}
              </h1>

              ${safeSubtitle ? `
              <h2 style="margin:0 0 16px 0; font-size:15px; font-weight:600; color:#2563eb; line-height:1.45;">
                ${safeSubtitle}
              </h2>
              ` : ""}

              <div style="font-size:12px; color:#64748b; padding-bottom:16px; margin-bottom:20px; border-bottom:1px solid #e2e8f0;">
                <span>📅 ${pubDate}</span> &nbsp;•&nbsp; 
                <span>⏱️ ${readTime} min de lectura</span> &nbsp;•&nbsp; 
                <span>👤 Equipo STOCKA</span>
              </div>

              <!-- Body HTML Content -->
              <div style="font-size:14px; line-height:1.75; color:#334155;">
                ${newsItem.body || ""}
              </div>

              <!-- Call to action button -->
              <div style="margin-top:32px; padding-top:24px; border-top:1px solid #e2e8f0; text-align:center;">
                <a href="https://wms.stocka.cl/" target="_blank" style="display:inline-block; background-color:#2563eb; color:#ffffff; font-weight:700; font-size:14px; padding:12px 28px; border-radius:8px; text-decoration:none; box-shadow:0 4px 10px rgba(37,99,235,0.25);">
                  Acceder a STOCKA WMS &rarr;
                </a>
                <p style="margin:10px 0 0 0; font-size:11px; color:#94a3b8;">
                  Puedes revisar el historial completo de noticias en la sección de Comunicaciones del WMS.
                </p>
              </div>

            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color:#f8fafc; padding:20px 28px; border-top:1px solid #e2e8f0; text-align:center; font-size:11px; color:#94a3b8; line-height:1.6;">
              <p style="margin:0 0 4px 0; font-weight:600; color:#64748b;">
                STOCKA WMS - Plataforma de Gestión Logística & Fulfillment
              </p>
              <p style="margin:0 0 8px 0;">
                Enviado oficialmente desde <a href="mailto:info@stocka.cl" style="color:#2563eb; text-decoration:none;">info@stocka.cl</a>
              </p>
              <p style="margin:0;">
                © ${year} STOCKA SpA. Todos los derechos reservados.
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

async function resolveTargetedUserIds(
  supabaseAdmin: any,
  targetComercios: string[],
  targetUserIds: string[]
): Promise<string[]> {
  const idSet = new Set<string>(targetUserIds.map((u) => String(u).trim()).filter(Boolean));
  const comSet = new Set<string>(targetComercios.map((c) => String(c).trim().toLowerCase()).filter(Boolean));

  if (comSet.size > 0) {
    const { data: profiles } = await supabaseAdmin
      .from("profiles")
      .select("id, comercio, role");
    for (const p of profiles || []) {
      if (!p?.id || !p?.comercio) continue;
      if (p.role === "admin") continue;
      const tokens = String(p.comercio)
        .split(",")
        .map((t: string) => t.trim().toLowerCase())
        .filter(Boolean);
      if (tokens.some((t) => comSet.has(t))) {
        idSet.add(p.id);
      }
    }
  }

  return Array.from(idSet);
}

async function resolveEmailRecipients(
  supabaseAdmin: any,
  realRole: "all" | "client" | "admin",
  emailConfig: NewsRow["email_config"],
  targetComercios: string[] = [],
  targetUserIds: string[] = []
): Promise<Array<{ email: string; name: string }>> {
  const customList = emailConfig?.custom_recipients;
  if (Array.isArray(customList) && customList.length > 0) {
    const dedup = new Map<string, { email: string; name: string }>();
    for (const r of customList) {
      const em = String(r?.email || "").toLowerCase().trim();
      if (em && em.includes("@")) {
        dedup.set(em, { email: em, name: String(r?.name || "Usuario WMS").trim() || "Usuario WMS" });
      }
    }
    return Array.from(dedup.values());
  }

  // Resolver audiencia dinámicamente replicando fetchNewsRecipients() de admin.js
  const inactiveSet = new Set<string>();
  const { data: allConfigs } = await supabaseAdmin
    .from("comercios_adicional_config")
    .select("comercio, rep_legal_email, rep_legal_nombre, activo, onboarding_checklist");

  if (Array.isArray(allConfigs)) {
    for (const cfg of allConfigs) {
      if (cfg?.comercio && !isMerchantConfigActive(cfg)) {
        inactiveSet.add(String(cfg.comercio).trim().toUpperCase());
      }
    }
  }

  const recipientsMap = new Map<string, Recipient>();

  const { data: profiles } = await supabaseAdmin
    .from("profiles")
    .select("id, full_name, email, role, comercio, company_name")
    .order("full_name", { ascending: true });

  if (Array.isArray(profiles)) {
    for (const p of profiles) {
      if (!p?.email || !String(p.email).includes("@")) continue;
      let displayComercio = p.comercio || p.company_name || "-";
      if (p.role !== "admin" && p.comercio && p.comercio !== "all" && p.comercio !== "no asignado") {
        const rawComercios = String(p.comercio)
          .split(",")
          .map((c: string) => c.trim())
          .filter(Boolean);
        if (rawComercios.length > 0) {
          const activeUserComercios = rawComercios.filter((c: string) => !inactiveSet.has(c.toUpperCase()));
          if (activeUserComercios.length === 0) continue;
          displayComercio = activeUserComercios.join(", ");
        }
      }
      const emailKey = String(p.email).toLowerCase().trim();
      recipientsMap.set(emailKey, {
        email: emailKey,
        name: p.full_name || p.company_name || "Usuario WMS",
        role: p.role || "client",
        type: "user",
        comercio: displayComercio,
        user_id: p.id || null,
      });
    }
  }

  const commsAllowedEmails = new Set<string>();
  const commsOptedOutEmails = new Set<string>();

  const { data: contacts } = await supabaseAdmin
    .from("billing_contacts")
    .select("id, comercio, nombre, email, rol, activo, email_preferences")
    .order("comercio", { ascending: true });

  if (Array.isArray(contacts)) {
    for (const c of contacts) {
      if (c?.comercio && inactiveSet.has(String(c.comercio).trim().toUpperCase())) continue;
      if (!c?.email || !String(c.email).includes("@")) continue;
      const emailKey = String(c.email).toLowerCase().trim();
      const allowsComms = c.activo !== false && (!c.email_preferences || c.email_preferences.communications !== false);
      if (!allowsComms) {
        commsOptedOutEmails.add(emailKey);
        continue;
      }
      commsAllowedEmails.add(emailKey);
      if (recipientsMap.has(emailKey)) {
        const existing = recipientsMap.get(emailKey)!;
        if (c.comercio && existing.comercio === "-") existing.comercio = c.comercio;
        if (c.nombre && (!existing.name || existing.name === "Usuario WMS")) existing.name = c.nombre;
        if (c.rol) existing.role = c.rol;
      } else {
        recipientsMap.set(emailKey, {
          email: emailKey,
          name: c.nombre || "Contacto Comercial",
          role: c.rol || "contacto",
          type: "contact",
          comercio: c.comercio || "-",
        });
      }
    }
  }

  if (Array.isArray(allConfigs)) {
    for (const cfg of allConfigs) {
      if (!isMerchantConfigActive(cfg)) continue;
      if (cfg?.comercio && inactiveSet.has(String(cfg.comercio).trim().toUpperCase())) continue;
      if (!cfg?.rep_legal_email || !String(cfg.rep_legal_email).includes("@")) continue;
      const emailKey = String(cfg.rep_legal_email).toLowerCase().trim();
      if (recipientsMap.has(emailKey)) {
        const existing = recipientsMap.get(emailKey)!;
        if (cfg.comercio && existing.comercio === "-") existing.comercio = cfg.comercio;
        if (cfg.rep_legal_nombre && (!existing.name || existing.name === "Usuario WMS")) {
          existing.name = `${cfg.rep_legal_nombre} (Rep. Legal)`;
        }
      } else {
        recipientsMap.set(emailKey, {
          email: emailKey,
          name: cfg.rep_legal_nombre ? `${cfg.rep_legal_nombre} (Rep. Legal)` : `Rep. Legal (${cfg.comercio})`,
          role: "rep_legal",
          type: "contact",
          comercio: cfg.comercio || "-",
        });
      }
    }
  }

  for (const emailKey of commsOptedOutEmails) {
    if (!commsAllowedEmails.has(emailKey) && recipientsMap.has(emailKey)) {
      const existing = recipientsMap.get(emailKey);
      if (existing && existing.role !== "admin") {
        recipientsMap.delete(emailKey);
      }
    }
  }

  // Si la noticia tiene destinatarios específicos marcados (comercios y/o usuarios), restringir automáticamente a ellos
  const normTargetComs = targetComercios.map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  const normTargetUids = new Set(targetUserIds.map((u) => String(u).trim()).filter(Boolean));
  if (normTargetComs.length > 0 || normTargetUids.size > 0) {
    const targeted = Array.from(recipientsMap.values()).filter((r) => {
      if (r.user_id && normTargetUids.has(r.user_id)) return true;
      if (normTargetComs.length > 0 && r.comercio && r.comercio !== "-") {
        const tokens = r.comercio.toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
        if (tokens.some((t) => normTargetComs.includes(t))) return true;
      }
      return false;
    });
    return targeted.map((r) => ({ email: r.email, name: r.name }));
  }

  // Filtrar según preset configurado (o default acorde a target_role)
  const defaultPreset = realRole === "admin" ? "users_admins" : "all";
  const preset = String(emailConfig?.audience_preset || defaultPreset).trim();
  const selectedCommerce = String(emailConfig?.commerce || "").trim();

  const filtered = Array.from(recipientsMap.values()).filter((r) => {
    if (preset === "users_all" && r.type !== "user") return false;
    if (preset === "users_clients" && (r.type !== "user" || r.role !== "client")) return false;
    if (preset === "users_admins" && (r.type !== "user" || r.role !== "admin")) return false;
    if (preset === "contacts_all" && r.type !== "contact") return false;
    if (preset === "by_commerce") {
      if (!selectedCommerce) return false;
      const target = selectedCommerce.toUpperCase();
      const rCom = (r.comercio || "").toUpperCase().trim();
      const tokens = rCom.split(",").map((s) => s.trim());
      const matches = tokens.includes(target) || tokens.includes("ALL") || rCom === target || rCom.includes(target);
      if (!matches) return false;
    }
    return true;
  });

  return filtered.map((r) => ({ email: r.email, name: r.name }));
}

async function processSingleScheduledNews(
  supabaseAdmin: any,
  supabaseUrl: string,
  supabaseServiceKey: string,
  brevoApiKey: string,
  pushSecret: string,
  item: NewsRow,
  allowDraftForce: boolean
) {
  const allowedStatuses = allowDraftForce ? ["scheduled", "draft"] : ["scheduled"];

  // 1. Lock atómico: solo un worker puede reclamar este registro
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("dashboard_news")
    .update({ status: "publishing", dispatch_status: "processing" })
    .eq("id", item.id)
    .in("status", allowedStatuses)
    .select("*")
    .maybeSingle();

  if (claimErr) {
    return { id: item.id, skipped: true, reason: `claim_error: ${claimErr.message}` };
  }
  if (!claimed) {
    return { id: item.id, skipped: true, reason: "already_claimed_or_published" };
  }

  const news: NewsRow = claimed;
  const realRole = unwrapTargetRole(news.target_role);
  const targetComercios = Array.isArray(news.target_comercios) ? news.target_comercios.filter(Boolean) : [];
  const targetUserIds = Array.isArray(news.target_user_ids) ? news.target_user_ids.filter(Boolean) : [];
  const hasCustomTargets = targetComercios.length > 0 || targetUserIds.length > 0;
  const nowIso = new Date().toISOString();
  const plainExcerpt = stripHtml(news.subtitle || news.body || "").slice(0, 220);

  const hasInbox = Boolean(news.notify_inbox);
  const hasPush = Boolean(news.notify_push);
  const hasEmail = Boolean(news.notify_email);
  const hasAnyChannel = hasInbox || hasPush || hasEmail;

  const log: Record<string, any> = {
    published_at: nowIso,
    target_role: realRole,
    ...(hasCustomTargets ? { target_comercios: targetComercios, target_user_ids_count: targetUserIds.length } : {}),
    channels_requested: { inbox: hasInbox, push: hasPush, email: hasEmail },
  };

  let channelsOk = 0;
  let channelsFailed = 0;

  try {
    // Resolver IDs de usuario cuando hay destinatarios marcados específicamente
    const resolvedTargetUserIds = hasCustomTargets
      ? await resolveTargetedUserIds(supabaseAdmin, targetComercios, targetUserIds)
      : [];

    // 2. Publicar la noticia inmediatamente para que esté disponible al hacer clic en los avisos
    const { error: pubErr } = await supabaseAdmin
      .from("dashboard_news")
      .update({
        status: "published",
        target_role: realRole,
        created_at: nowIso,
        published_at: nowIso,
        dispatch_status: hasAnyChannel ? "processing" : "completed",
      })
      .eq("id", news.id);

    if (pubErr) {
      throw new Error(`Error publicando noticia en dashboard_news: ${pubErr.message}`);
    }

    // 3. Notificación en Inbox (campanita del WMS)
    if (hasInbox) {
      try {
        if (hasCustomTargets) {
          if (resolvedTargetUserIds.length === 0) {
            log.inbox = { ok: true, count: 0, note: "Sin usuarios coincidentes para destinatarios marcados" };
            channelsOk++;
          } else {
            const rows = resolvedTargetUserIds.map((uid) => ({
              title: `📰 ${news.title}`.slice(0, 255),
              message: plainExcerpt || "Nueva publicación disponible en la sección de Noticias.",
              target_role: "individual",
              user_id: uid,
              status: "published",
              created_at: nowIso,
            }));
            let insRes = await supabaseAdmin.from("dashboard_notifications").insert(rows);
            if (insRes.error && (insRes.error.code === "42703" || (insRes.error.message || "").includes("status"))) {
              const fbRows = rows.map(({ status: _omit, ...rest }) => rest);
              insRes = await supabaseAdmin.from("dashboard_notifications").insert(fbRows);
            }
            if (insRes.error) throw insRes.error;
            log.inbox = { ok: true, targeted_users: resolvedTargetUserIds.length };
            channelsOk++;
          }
        } else {
          const inboxPayload = {
            title: `📰 ${news.title}`.slice(0, 255),
            message: plainExcerpt || "Nueva publicación disponible en la sección de Noticias.",
            target_role: realRole,
            user_id: null,
            status: "published",
            created_at: nowIso,
          };
          let insRes = await supabaseAdmin
            .from("dashboard_notifications")
            .insert([inboxPayload])
            .select("id")
            .maybeSingle();

          if (insRes.error && (insRes.error.code === "42703" || (insRes.error.message || "").includes("status"))) {
            const { status: _omit, ...fallbackInbox } = inboxPayload;
            insRes = await supabaseAdmin
              .from("dashboard_notifications")
              .insert([fallbackInbox])
              .select("id")
              .maybeSingle();
          }
          if (insRes.error) throw insRes.error;
          log.inbox = { ok: true, notification_id: insRes.data?.id || null };
          channelsOk++;
        }
      } catch (inboxErr: any) {
        log.inbox = { ok: false, error: inboxErr?.message || String(inboxErr) };
        channelsFailed++;
      }
    }

    // 4. Aviso Push al dispositivo (PWA) vía Edge Function send-web-push
    if (hasPush) {
      try {
        if (hasCustomTargets && resolvedTargetUserIds.length === 0) {
          log.push = { ok: true, attempted: 0, sent: 0, failed: 0, note: "Sin usuarios coincidentes para destinatarios marcados" };
          channelsOk++;
        } else {
          const pushHeaders: Record<string, string> = {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${supabaseServiceKey}`,
          };
          if (pushSecret) pushHeaders["x-push-secret"] = pushSecret;

          const pushBodyPayload: Record<string, any> = {
            category: "announcements",
            title: `📢 ${news.title}`.slice(0, 140),
            body: plainExcerpt.slice(0, 180) || "Nueva publicación disponible en tu portal STOCKA WMS.",
            url: realRole === "admin" ? "/admin" : "/panel",
            tag: `news-${news.id}`,
          };
          if (hasCustomTargets) {
            pushBodyPayload.user_ids = resolvedTargetUserIds;
          } else {
            pushBodyPayload.role = realRole;
          }

          const pushRes = await fetch(`${supabaseUrl}/functions/v1/send-web-push`, {
            method: "POST",
            headers: pushHeaders,
            body: JSON.stringify(pushBodyPayload),
          });
          const pushJson = await pushRes.json().catch(() => ({}));
          if (!pushRes.ok) {
            throw new Error(pushJson?.error || `HTTP ${pushRes.status}`);
          }
          log.push = {
            ok: true,
            attempted: pushJson?.attempted ?? 0,
            sent: pushJson?.sent ?? 0,
            failed: pushJson?.failed ?? 0,
          };
          channelsOk++;
        }
      } catch (pushErr: any) {
        log.push = { ok: false, error: pushErr?.message || String(pushErr) };
        channelsFailed++;
      }
    }

    // 5. Envío masivo por correo vía Brevo (info@stocka.cl)
    if (hasEmail) {
      try {
        if (!brevoApiKey) {
          throw new Error("BREVO_API_KEY no configurada en Supabase Secrets");
        }
        const emailCfg = news.email_config || {};
        const subject =
          String(emailCfg.subject || "").trim() ||
          `[STOCKA WMS] ${news.category ? `${news.category}: ` : ""}${news.title}`;
        const recipients = await resolveEmailRecipients(
          supabaseAdmin,
          realRole,
          emailCfg,
          targetComercios,
          targetUserIds
        );

        if (recipients.length === 0) {
          log.email = {
            ok: true,
            total: 0,
            sent: 0,
            failed: 0,
            subject,
            audience: emailCfg.custom_recipients?.length ? "custom" : (emailCfg.audience_preset || "all"),
            note: "Sin destinatarios elegibles para el segmento seleccionado",
          };
          channelsOk++;
        } else {
          const htmlContent = buildNewsEmailHtml(news, nowIso);
          let sent = 0;
          let failed = 0;
          const sampleErrors: string[] = [];

          const batchSize = 8;
          for (let i = 0; i < recipients.length; i += batchSize) {
            const batch = recipients.slice(i, i + batchSize);
            await Promise.all(
              batch.map(async (r) => {
                try {
                  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
                    method: "POST",
                    headers: {
                      "api-key": brevoApiKey,
                      "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                      sender: { name: "STOCKA WMS", email: "info@stocka.cl" },
                      to: [{ email: r.email, name: r.name }],
                      subject,
                      htmlContent,
                    }),
                  });
                  if (res.ok) {
                    sent++;
                  } else {
                    failed++;
                    if (sampleErrors.length < 5) {
                      const errTxt = await res.text().catch(() => "");
                      sampleErrors.push(`${r.email}: HTTP ${res.status} ${errTxt.slice(0, 120)}`);
                    }
                  }
                } catch (e: any) {
                  failed++;
                  if (sampleErrors.length < 5) {
                    sampleErrors.push(`${r.email}: ${e?.message || String(e)}`);
                  }
                }
              })
            );
          }

          const emailOk = sent > 0 || failed === 0;
          log.email = {
            ok: failed === 0,
            total: recipients.length,
            sent,
            failed,
            subject,
            audience: emailCfg.custom_recipients?.length ? "custom" : (emailCfg.audience_preset || "all"),
            ...(sampleErrors.length > 0 ? { sample_errors: sampleErrors } : {}),
          };
          if (emailOk && failed === 0) channelsOk++;
          else if (sent > 0 && failed > 0) {
            channelsOk++;
            channelsFailed++;
          } else {
            channelsFailed++;
          }
        }
      } catch (emailErr: any) {
        log.email = { ok: false, error: emailErr?.message || String(emailErr) };
        channelsFailed++;
      }
    }

    const finalDispatchStatus = !hasAnyChannel
      ? "completed"
      : channelsFailed === 0
      ? "completed"
      : channelsOk > 0
      ? "partial"
      : "failed";

    await supabaseAdmin
      .from("dashboard_news")
      .update({
        dispatch_status: finalDispatchStatus,
        dispatch_log: log,
      })
      .eq("id", news.id);

    return {
      id: news.id,
      title: news.title,
      published: true,
      dispatch_status: finalDispatchStatus,
      log,
    };
  } catch (fatalErr: any) {
    console.error(`[dispatch-scheduled-news] Fatal error on ${news.id}:`, fatalErr);
    log.fatal_error = fatalErr?.message || String(fatalErr);
    // Revertir o cerrar estado para nunca dejar un registro atrapado en 'publishing'
    await supabaseAdmin
      .from("dashboard_news")
      .update({
        status: "scheduled",
        dispatch_status: "failed",
        dispatch_log: log,
      })
      .eq("id", news.id)
      .eq("status", "publishing");

    return {
      id: news.id,
      title: news.title,
      published: false,
      error: log.fatal_error,
    };
  }
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = (Deno.env.get("SUPABASE_URL") ?? "").trim();
    const supabaseServiceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "").trim();
    const cronSecretEnv = (Deno.env.get("SYNC_CRON_SECRET") ?? "").trim();
    const brevoApiKey = (Deno.env.get("BREVO_API_KEY") ?? "").trim();
    const pushSecret = (Deno.env.get("WEB_PUSH_INTERNAL_SECRET") ?? "").trim();

    if (!supabaseUrl || !supabaseServiceKey) {
      return new Response(JSON.stringify({ error: "Supabase env no configurado" }), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false },
    });

    // 1. Verificar autorización (pg_cron / service_role / Admin JWT)
    const cronHeader = (req.headers.get("x-cron-secret") ?? "").trim();
    const authHeader = (req.headers.get("Authorization") ?? "").trim();
    const bearerToken = authHeader.replace(/^Bearer\s+/i, "").trim();

    let callerKind: "cron" | "admin" | null = null;
    if (cronSecretEnv && cronHeader && cronHeader === cronSecretEnv) {
      callerKind = "cron";
    } else if (bearerToken && bearerToken === supabaseServiceKey) {
      callerKind = "cron";
    } else if (bearerToken) {
      const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(bearerToken);
      if (!userErr && userData?.user) {
        const { data: prof } = await supabaseAdmin
          .from("profiles")
          .select("role")
          .eq("id", userData.user.id)
          .maybeSingle();
        if (prof?.role === "admin") {
          callerKind = "admin";
        }
      }
    }

    if (!callerKind) {
      return new Response(JSON.stringify({ error: "No autorizado" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json().catch(() => ({}));
    const specificNewsId = typeof body?.news_id === "string" ? body.news_id.trim() : "";
    const forcePublish = Boolean(body?.force) && callerKind === "admin";

    // 2. Obtener noticias a procesar
    let items: NewsRow[] = [];
    if (specificNewsId) {
      const { data: row, error: fetchErr } = await supabaseAdmin
        .from("dashboard_news")
        .select("*")
        .eq("id", specificNewsId)
        .maybeSingle();

      if (fetchErr) throw fetchErr;
      if (!row) {
        return new Response(JSON.stringify({ error: "Noticia no encontrada" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      items = [row as NewsRow];
    } else {
      const nowIso = new Date().toISOString();
      const { data: dueRows, error: dueErr } = await supabaseAdmin
        .from("dashboard_news")
        .select("*")
        .eq("status", "scheduled")
        .not("scheduled_at", "is", null)
        .lte("scheduled_at", nowIso)
        .order("scheduled_at", { ascending: true })
        .limit(10);

      if (dueErr) throw dueErr;
      items = (dueRows || []) as NewsRow[];
    }

    if (items.length === 0) {
      return new Response(
        JSON.stringify({ ok: true, processed: 0, results: [] }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const results = [];
    for (const item of items) {
      const r = await processSingleScheduledNews(
        supabaseAdmin,
        supabaseUrl,
        supabaseServiceKey,
        brevoApiKey,
        pushSecret,
        item,
        forcePublish
      );
      results.push(r);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        processed: results.length,
        results,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (err: any) {
    console.error("[dispatch-scheduled-news] Error:", err?.message || err);
    return new Response(
      JSON.stringify({ error: err?.message || "Error interno en dispatch-scheduled-news" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
