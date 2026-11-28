export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Endpoint base de la Mini App
    if (request.method === "GET" && (url.pathname === "/app" || url.pathname === "/app/")) {
      return new Response(renderMiniAppHtml(env), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // Webhook de Telegram
    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (headerSecret !== env.TELEGRAM_WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      // Responder rápido a Telegram y procesar en segundo plano
      ctx.waitUntil(handleTelegramUpdate(update, env));
      return new Response("OK", { status: 200 });
    }

    // Cron de 1 minuto (placeholder optimizado hasta activar el motor de rondas)
    if (url.pathname === "/__health") {
      return new Response(JSON.stringify({ ok: true, bot: env.BOT_USERNAME || "CarambolaPool_bot" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    // Listo para el motor de rondas de 5 min (300s) y bloqueo a los 30s
    // Mantenido ligero para ahorrar CPU y filas D1 mientras no haya rondas activas
  },
};

async function handleTelegramUpdate(update, env) {
  const msg = update?.message;
  if (!msg || !msg.from || typeof msg.text !== "string") return;

  const text = msg.text.trim();
  if (!text.startsWith("/start")) return;

  const chatId = msg.chat.id;
  const user = msg.from;
  const telegramId = user.id;
  const username = user.username || null;
  const firstName = user.first_name || "Jugador";

  // Extraer posible código de referido: /start <referrer_id>
  const parts = text.split(/\s+/);
  let refL1 = null;
  if (parts.length > 1) {
    const candidate = Number(parts[1]);
    if (Number.isInteger(candidate) && candidate > 0 && candidate !== telegramId) {
      refL1 = candidate;
    }
  }

  const now = Date.now();

  // 1 sola lectura a DB_CORE: verificar usuario y, si aplica, buscar el L1 del referente para L2
  let existingUser = null;
  let refL2 = null;

  if (refL1) {
    const rows = await env.DB_CORE.prepare(
      `SELECT telegram_id, referrer_l1 FROM users WHERE telegram_id IN (?, ?)`
    )
      .bind(telegramId, refL1)
      .all();

    for (const row of rows.results || []) {
      if (row.telegram_id === telegramId) existingUser = row;
      if (row.telegram_id === refL1) {
        refL2 = row.referrer_l1 || null;
      }
    }

    // Si refL1 no existe como usuario registrado, no asignamos un L1 fantasma
    const l1Exists = (rows.results || []).some((r) => r.telegram_id === refL1);
    if (!l1Exists) {
      refL1 = null;
      refL2 = null;
    }
  } else {
    existingUser = await env.DB_CORE.prepare(
      `SELECT telegram_id FROM users WHERE telegram_id = ?`
    )
      .bind(telegramId)
      .first();
  }

  if (!existingUser) {
    await env.DB_CORE.prepare(
      `INSERT OR IGNORE INTO users
        (telegram_id, username, first_name, referrer_l1, referrer_l2, balance, locked_balance, referral_earnings, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'active', ?, ?)`
    )
      .bind(telegramId, username, firstName, refL1, refL2, now, now)
      .run();
  } else if (username !== null || firstName) {
    await env.DB_CORE.prepare(
      `UPDATE users SET username = COALESCE(?, username), first_name = COALESCE(?, first_name), updated_at = ?
       WHERE telegram_id = ?`
    )
      .bind(username, firstName, now, telegramId)
      .run();
  }

  const botUsername = env.BOT_USERNAME || "CarambolaPool_bot";
  const miniAppUrl = env.MINIAPP_URL || "https://carambola-pool.naransal05.workers.dev/app";
  const resultsChannel = env.RESULTS_CHANNEL || "@CarambolaPool_Oficial";
  const inviteLink = `https://t.me/${botUsername}?start=${telegramId}`;

  const welcomeText =
    `🎱 *Bienvenido a Carambola Pool*, ${escapeMarkdown(firstName)}\\!\n\n` +
    `• Rondas cada *5 min* con cierre *30s* antes\\.\n` +
    `• 3 pools: *Tamaño*, *Color* y *Número \\(0\\-9\\)*\\.\n` +
    `• Pago del *94%* \\(comisión *6%*: *4\\.5%* casa, *1%* L1, *0\\.5%* L2\\) y *10%* al Jackpot\\.\n\n` +
    `📢 Resultados en vivo: ${escapeMarkdown(resultsChannel)}\n` +
    `🔗 Tu enlace de referido:\n\`${inviteLink}\``;

  await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text: welcomeText,
    parse_mode: "MarkdownV2",
    reply_markup: {
      inline_keyboard: [
        [{ text: "🎱 Abrir Carambola Pool", web_app: { url: miniAppUrl } }],
        [{ text: "📢 Canal Oficial", url: `https://t.me/${resultsChannel.replace(/^@/, "")}` }],
      ],
    },
  });
}

async function sendTelegramMessage(token, payload) {
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function escapeMarkdown(str) {
  return String(str).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, "\\$&");
}

function renderMiniAppHtml(env) {
  const channel = env.RESULTS_CHANNEL || "@CarambolaPool_Oficial";
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Carambola Pool</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0e131f; color: #f3f6fc; padding: 20px; }
    .card { max-width: 460px; margin: 0 auto; background: #172033; border: 1px solid #273552; border-radius: 14px; padding: 18px; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 6px 0; color: #b8c4dc; font-size: 14px; }
    .badge { display: inline-block; background: #1f3b2c; color: #6ee7a8; padding: 4px 10px; border-radius: 999px; font-size: 12px; margin-bottom: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">● Conectado a D1</div>
    <h1>🎱 Carambola Pool</h1>
    <p>Rondas de 5 minutos · Bloqueo 30s · 3 Pools (Tamaño, Color, Número 0–9).</p>
    <p>Resultados oficiales: <strong>${channel}</strong></p>
    <p id="tg-user">Cargando sesión de Telegram...</p>
  </div>
  <script>
    const tg = window.Telegram && window.Telegram.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      const u = tg.initDataUnsafe && tg.initDataUnsafe.user;
      document.getElementById("tg-user").textContent = u
        ? "Jugador: " + (u.first_name || "") + " (ID: " + u.id + ")"
        : "Ábrelo desde el botón dentro de @CarambolaPool_bot";
    }
  </script>
</body>
</html>`;
}
