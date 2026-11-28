export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Verificación real de conexión del Worker y las 4 bases D1
    if (request.method === "GET" && url.pathname === "/health") {
      try {
        const [core, bets, ledger, history] = await Promise.all([
          env.DB_CORE.prepare("SELECT 1 AS ok").first(),
          env.DB_BETS.prepare("SELECT 1 AS ok").first(),
          env.DB_LEDGER.prepare("SELECT 1 AS ok").first(),
          env.DB_HISTORY.prepare("SELECT 1 AS ok").first(),
        ]);

        return Response.json({
          ok: true,
          service: "carambola-pool",
          bot: env.BOT_USERNAME || "CarambolaPool_bot",
          d1: {
            core: core?.ok === 1,
            bets: bets?.ok === 1,
            ledger: ledger?.ok === 1,
            history: history?.ok === 1,
          },
          timestamp: Date.now(),
        });
      } catch (err) {
        return Response.json(
          {
            ok: false,
            error: "Error conectando con una o más bases D1",
            detail: err?.message || String(err),
          },
          { status: 500 }
        );
      }
    }

    // 2. Webhook oficial de Telegram (CarambolaPool_bot)
    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const secret = request.headers.get("x-telegram-bot-api-secret-token");
        if (secret !== env.TELEGRAM_WEBHOOK_SECRET) {
          return new Response("Unauthorized", { status: 401 });
        }
      }

      if (!env.BOT_TOKEN) {
        return Response.json(
          { ok: false, error: "Falta configurar el secreto BOT_TOKEN en Cloudflare" },
          { status: 503 }
        );
      }

      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }

      ctx.waitUntil(handleUpdate(env, update));
      return new Response("OK", { status: 200 });
    }

    return new Response("Not Found", { status: 404 });
  },

  // 3. Cron automático (cada 1 minuto) para el ciclo de rondas de 5 minutos
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledCycle(env, controller.scheduledTime));
  },
};

async function handleUpdate(env, update) {
  // Aquí conectaremos el módulo de botones y /start con referidos L1/L2 en el siguiente paso
  if (!update?.message && !update?.callback_query) {
    return;
  }
}

async function runScheduledCycle(env, scheduledTime) {
  // Aquí conectaremos la apertura y liquidación de rondas de 5 minutos en el siguiente paso
  void env;
  void scheduledTime;
}
