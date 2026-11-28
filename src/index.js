const ROUND_DURATION_MS = 300_000; // 5 minutos
const LOCK_BEFORE_MS = 30_000;     // 30 segundos antes
const PAYOUT_RATE = 0.94;
const HOUSE_RATE = 0.045;
const L1_RATE = 0.01;
const L2_RATE = 0.005;
const JACKPOT_TAX_RATE = 0.10;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Mini App HTML
    if (request.method === "GET" && (url.pathname === "/app" || url.pathname === "/app/")) {
      return new Response(renderMiniAppHtml(env), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    // API ligera: estado de ronda activa + últimos 5 resultados (2 lecturas D1 máximo)
    if (request.method === "GET" && url.pathname === "/api/state") {
      const now = Date.now();
      let round = await getActiveRound(env.DB_BETS);
      if (!round) {
        round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
      }
      const recent = await env.DB_HISTORY.prepare(
        `SELECT round_number, winning_number, winning_size, winning_color, total_volume, settled_at
         FROM round_history ORDER BY round_number DESC LIMIT 5`
      ).all();

      return jsonResponse({
        ok: true,
        server_time: now,
        round,
        recent: recent.results || [],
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

      ctx.waitUntil(handleTelegramUpdate(update, env));
      return new Response("OK", { status: 200 });
    }

    // Endpoint manual protegido para inicializar/forzar ciclo de ronda si se requiere
    if (request.method === "POST" && url.pathname === "/api/admin/tick") {
      const secret = request.headers.get("X-Admin-Secret");
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const result = await processRoundLifecycle(env, false);
      return jsonResponse({ ok: true, result });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(processRoundLifecycle(env, true));
  },
};

/* ==================== MOTOR DE RONDAS (5 MIN / BLOQUEO 30S) ==================== */

async function processRoundLifecycle(env, allowTimers) {
  const now = Date.now();
  let round = await getActiveRound(env.DB_BETS);

  if (!round) {
    round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
    return { action: "opened", round_number: round.round_number };
  }

  // Si ya venció settle_at, liquidar de inmediato
  if (now >= round.settle_at) {
    await settleRound(round, env);
    const nextRound = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
    return { action: "settled_and_opened", settled: round.round_number, next: nextRound.round_number };
  }

  // Si ya pasamos lock_at pero sigue en 'open', bloquear
  if (round.status === "open" && now >= round.lock_at) {
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
    )
      .bind(round.round_id)
      .run();

    if (allowTimers) {
      const msToSettle = Math.max(0, round.settle_at - Date.now());
      if (msToSettle <= 65_000) {
        await sleep(msToSettle);
        const fresh = await env.DB_BETS.prepare(`SELECT * FROM rounds WHERE round_id = ?`)
          .bind(round.round_id)
          .first();
        if (fresh && fresh.status !== "settled") {
          await settleRound(fresh, env);
          await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
        }
      }
    }
    return { action: "locked", round_number: round.round_number };
  }

  // Si falta <= 60s para el bloqueo (el cron corre cada 60s), esperar exacto hasta lock_at y luego settle_at
  const msToLock = round.lock_at - now;
  if (allowTimers && round.status === "open" && msToLock > 0 && msToLock <= 60_000) {
    await sleep(msToLock);
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
    )
      .bind(round.round_id)
      .run();

    const msToSettle = Math.max(0, round.settle_at - Date.now());
    if (msToSettle <= 35_000) {
      await sleep(msToSettle);
      const fresh = await env.DB_BETS.prepare(`SELECT * FROM rounds WHERE round_id = ?`)
        .bind(round.round_id)
        .first();
      if (fresh && fresh.status !== "settled") {
        await settleRound(fresh, env);
        await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
      }
    }
    return { action: "timed_lock_and_settle", round_number: round.round_number };
  }

  return { action: "noop", round_number: round.round_number, status: round.status };
}

async function getActiveRound(dbBets) {
  return await dbBets.prepare(
    `SELECT * FROM rounds WHERE status IN ('open', 'locked') ORDER BY round_number DESC LIMIT 1`
  ).first();
}

async function ensureOpenRound(dbBets, dbHistory, now) {
  const existing = await getActiveRound(dbBets);
  if (existing) return existing;

  // Determinar siguiente número correlativo de ronda
  const lastBetRound = await dbBets.prepare(
    `SELECT MAX(round_number) AS max_num FROM rounds`
  ).first();
  const lastHistRound = await dbHistory.prepare(
    `SELECT MAX(round_number) AS max_num FROM round_history`
  ).first();

  const nextNum = Math.max(lastBetRound?.max_num || 0, lastHistRound?.max_num || 0) + 1;

  // Alinear inicio al bloque de 5 minutos exacto para reloj limpio
  const alignedOpen = Math.floor(now / ROUND_DURATION_MS) * ROUND_DURATION_MS;
  const settleAt = alignedOpen + ROUND_DURATION_MS;
  const lockAt = settleAt - LOCK_BEFORE_MS;
  const roundId = `R_${nextNum}_${alignedOpen}`;

  await dbBets.prepare(
    `INSERT OR IGNORE INTO rounds
      (round_id, round_number, status, opened_at, lock_at, settle_at, total_volume, jackpot_tax_amount)
     VALUES (?, ?, 'open', ?, ?, ?, 0, 0)`
  )
    .bind(roundId, nextNum, alignedOpen, lockAt, settleAt)
    .run();

  return await getActiveRound(dbBets);
}

async function settleRound(round, env) {
  // Asegurar estado 'locked' antes de liquidar para evitar doble ejecución
  await env.DB_BETS.prepare(
    `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
  )
    .bind(round.round_id)
    .run();

  const winNum = secureRandomInt(0, 9);
  const winSize = winNum <= 4 ? "small" : "big";
  const winColor = getWinningColor(winNum);
  const settledAt = Date.now();

  const betsRes = await env.DB_BETS.prepare(
    `SELECT * FROM bets WHERE round_id = ? AND status = 'pending'`
  )
    .bind(round.round_id)
    .all();
  const bets = betsRes.results || [];

  let totalVolume = 0;
  let totalPayout = 0;
  let totalHouseComm = 0;
  let totalRefComm = 0;
  let totalJackpotAdd = 0;

  if (bets.length > 0) {
    // Cargar usuarios involucrados + referidos L1/L2 en 1 sola consulta
    const userIds = [...new Set(bets.map((b) => b.telegram_id))];
    const placeholders = userIds.map(() => "?").join(",");
    const usersRes = await env.DB_CORE.prepare(
      `SELECT telegram_id, balance, referrer_l1, referrer_l2 FROM users WHERE telegram_id IN (${placeholders})`
    )
      .bind(...userIds)
      .all();

    const userMap = new Map();
    for (const u of usersRes.results || []) {
      userMap.set(u.telegram_id, u);
    }

    // Calcular volúmenes por pool y comisiones L1/L2 por apuesta
    const pools = {
      size: { gross: 0, net: 0, winSelection: winSize, winGross: 0 },
      color: { gross: 0, net: 0, winSelection: winColor, winGross: 0 },
      number: { gross: 0, net: 0, winSelection: String(winNum), winGross: 0 },
    };

    const refCredits = new Map(); // telegram_id -> { l1: number, l2: number }
    const userBalanceDelta = new Map();
    const userStatsDelta = new Map();
    const ledgerStatements = [];
    const betUpdateStatements = [];

    for (const bet of bets) {
      totalVolume += bet.amount;
      const p = pools[bet.pool];
      if (!p) continue;

      const netForPool = Math.floor(bet.amount * PAYOUT_RATE);
      const l1Share = Math.floor(bet.amount * L1_RATE);
      const l2Share = Math.floor(bet.amount * L2_RATE);
      const user = userMap.get(bet.telegram_id);

      let actualL1 = 0;
      let actualL2 = 0;

      if (user?.referrer_l1 && l1Share > 0) {
        actualL1 = l1Share;
        const prev = refCredits.get(user.referrer_l1) || { l1: 0, l2: 0 };
        prev.l1 += l1Share;
        refCredits.set(user.referrer_l1, prev);
      }

      if (user?.referrer_l2 && l2Share > 0) {
        actualL2 = l2Share;
        const prev = refCredits.get(user.referrer_l2) || { l1: 0, l2: 0 };
        prev.l2 += l2Share;
        refCredits.set(user.referrer_l2, prev);
      }

      const refUsed = actualL1 + actualL2;
      const houseShare = bet.amount - netForPool - refUsed;

      totalRefComm += refUsed;
      totalHouseComm += houseShare;

      p.gross += bet.amount;
      p.net += netForPool;
      if (bet.selection === p.winSelection) {
        p.winGross += bet.amount;
      }

      const st = userStatsDelta.get(bet.telegram_id) || { bets: 0, wins: 0, wagered: 0, won: 0 };
      st.bets += 1;
      st.wagered += bet.amount;
      userStatsDelta.set(bet.telegram_id, st);
    }

    // Si algún pool tuvo apuestas pero 0 ganadores, su netPool pasa al Jackpot
    for (const poolKey of ["size", "color", "number"]) {
      const p = pools[poolKey];
      if (p.net > 0 && p.winGross === 0) {
        totalJackpotAdd += p.net;
      }
    }

    // Calcular premios por apuesta ganadora/perdedora
    for (const bet of bets) {
      const p = pools[bet.pool];
      if (!p || bet.selection !== p.winSelection || p.winGross === 0) {
        betUpdateStatements.push(
          env.DB_BETS.prepare(
            `UPDATE bets SET status = 'lost', payout_amount = 0, settled_at = ? WHERE bet_id = ?`
          ).bind(settledAt, bet.bet_id)
        );
        continue;
      }

      const grossPayout = Math.floor((bet.amount / p.winGross) * p.net);
      const profit = Math.max(0, grossPayout - bet.amount);
      const jackpotTax = Math.floor(profit * JACKPOT_TAX_RATE);
      const netPayout = grossPayout - jackpotTax;

      totalPayout += netPayout;
      totalJackpotAdd += jackpotTax;

      userBalanceDelta.set(bet.telegram_id, (userBalanceDelta.get(bet.telegram_id) || 0) + netPayout);

      const st = userStatsDelta.get(bet.telegram_id);
      st.wins += 1;
      st.won += netPayout;

      betUpdateStatements.push(
        env.DB_BETS.prepare(
          `UPDATE bets SET status = 'won', payout_amount = ?, settled_at = ? WHERE bet_id = ?`
        ).bind(netPayout, settledAt, bet.bet_id)
      );

      const currentBal = (userMap.get(bet.telegram_id)?.balance || 0) + userBalanceDelta.get(bet.telegram_id);
      ledgerStatements.push(
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'bet_win', ?, ?, ?, ?, ?)`
        ).bind(
          `WIN_${bet.bet_id}`,
          bet.telegram_id,
          netPayout,
          currentBal,
          round.round_id,
          `Premio Ronda #${round.round_number} (${bet.pool}:${bet.selection})`,
          settledAt
        )
      );
    }

    // Ejecutar actualizaciones en lotes (batch) para ahorrar invocaciones D1
    if (betUpdateStatements.length > 0) {
      await env.DB_BETS.batch(betUpdateStatements);
    }

    const coreStatements = [];
    for (const [uid, delta] of userBalanceDelta.entries()) {
      coreStatements.push(
        env.DB_CORE.prepare(
          `UPDATE users SET balance = balance + ?, updated_at = ? WHERE telegram_id = ?`
        ).bind(delta, settledAt, uid)
      );
    }

    for (const [refId, credit] of refCredits.entries()) {
      const totalRef = credit.l1 + credit.l2;
      if (totalRef <= 0) continue;
      coreStatements.push(
        env.DB_CORE.prepare(
          `UPDATE users SET balance = balance + ?, referral_earnings = referral_earnings + ?, updated_at = ? WHERE telegram_id = ?`
        ).bind(totalRef, totalRef, settledAt, refId)
      );
      ledgerStatements.push(
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'referral_commission', ?, 0, ?, ?, ?)`
        ).bind(
          `REF_${round.round_id}_${refId}`,
          refId,
          totalRef,
          round.round_id,
          `Comisión referidos Ronda #${round.round_number} (L1:${credit.l1}, L2:${credit.l2})`,
          settledAt
        )
      );
    }

    if (coreStatements.length > 0) {
      await env.DB_CORE.batch(coreStatements);
    }
    if (ledgerStatements.length > 0) {
      await env.DB_LEDGER.batch(ledgerStatements);
    }

    const statsStatements = [];
    for (const [uid, st] of userStatsDelta.entries()) {
      statsStatements.push(
        env.DB_HISTORY.prepare(
          `INSERT INTO user_stats (telegram_id, total_bets, total_wins, total_wagered, total_won, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(telegram_id) DO UPDATE SET
             total_bets = total_bets + excluded.total_bets,
             total_wins = total_wins + excluded.total_wins,
             total_wagered = total_wagered + excluded.total_wagered,
             total_won = total_won + excluded.total_won,
             updated_at = excluded.updated_at`
        ).bind(uid, st.bets, st.wins, st.wagered, st.won, settledAt)
      );
    }
    if (statsStatements.length > 0) {
      await env.DB_HISTORY.batch(statsStatements);
    }
  }

  // Actualizar Jackpot acumulado si hubo aporte
  let currentJackpotPool = 0;
  const lastJackpot = await env.DB_HISTORY.prepare(
    `SELECT pool_balance_after FROM jackpot_ledger ORDER BY created_at DESC LIMIT 1`
  ).first();
  currentJackpotPool = (lastJackpot?.pool_balance_after || 0) + totalJackpotAdd;

  if (totalJackpotAdd > 0) {
    await env.DB_HISTORY.prepare(
      `INSERT INTO jackpot_ledger (entry_id, round_id, type, amount, pool_balance_after, created_at)
       VALUES (?, ?, 'round_contribution', ?, ?, ?)`
    )
      .bind(`JP_${round.round_id}`, round.round_id, totalJackpotAdd, currentJackpotPool, settledAt)
      .run();
  }

  // Publicar resultado oficial en @CarambolaPool_Oficial
  const channelMsgId = await publishRoundResultToChannel(env, {
    roundNumber: round.round_number,
    winNum,
    winSize,
    winColor,
    totalVolume,
    totalPayout,
    jackpotPool: currentJackpotPool,
  });

  // Cerrar ronda en DB_BETS y archivar en DB_HISTORY
  await env.DB_BETS.prepare(
    `UPDATE rounds
     SET status = 'settled', winning_number = ?, winning_size = ?, winning_color = ?,
         total_volume = ?, jackpot_tax_amount = ?, settled_at = ?
     WHERE round_id = ?`
  )
    .bind(winNum, winSize, winColor, totalVolume, totalJackpotAdd, settledAt, round.round_id)
    .run();

  await env.DB_HISTORY.prepare(
    `INSERT OR IGNORE INTO round_history
      (round_id, round_number, winning_number, winning_size, winning_color,
       total_volume, total_payout, house_commission, referral_commission,
       jackpot_contribution, channel_message_id, settled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      round.round_id,
      round.round_number,
      winNum,
      winSize,
      winColor,
      totalVolume,
      totalPayout,
      totalHouseComm,
      totalRefComm,
      totalJackpotAdd,
      channelMsgId,
      settledAt
    )
    .run();
}

async function publishRoundResultToChannel(env, data) {
  const channel = env.RESULTS_CHANNEL || "@CarambolaPool_Oficial";
  if (!env.BOT_TOKEN || !channel) return null;

  const colorLabel =
    data.winColor === "green" ? "🟢 Verde" : data.winColor === "red" ? "🔴 Rojo" : "🟣 Violeta";
  const sizeLabel = data.winSize === "big" ? "⬆️ Grande (5–9)" : "⬇️ Pequeño (0–4)";

  const text =
    `🎱 *Resultado Oficial — Ronda #${data.roundNumber}*\n\n` +
    `🔢 *Número:* \`${data.winNum}\`\n` +
    `📏 *Tamaño:* ${escapeMarkdown(sizeLabel)}\n` +
    `🎨 *Color:* ${escapeMarkdown(colorLabel)}\n\n` +
    `💰 *Volumen:* \`${data.totalVolume}\` \\| 🏆 *Premios:* \`${data.totalPayout}\`\n` +
    `🎰 *Jackpot Acumulado:* \`${data.jackpotPool}\``;

  try {
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: channel,
        text,
        parse_mode: "MarkdownV2",
      }),
    });
    const json = await res.json();
    return json?.result?.message_id || null;
  } catch {
    return null;
  }
}

/* ==================== BOT TELEGRAM (/START) ==================== */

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

  const parts = text.split(/\s+/);
  let refL1 = null;
  if (parts.length > 1) {
    const candidate = Number(parts[1]);
    if (Number.isInteger(candidate) && candidate > 0 && candidate !== telegramId) {
      refL1 = candidate;
    }
  }

  const now = Date.now();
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
      if (row.telegram_id === refL1) refL2 = row.referrer_l1 || null;
    }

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

/* ==================== UTILIDADES ==================== */

function getWinningColor(num) {
  if (num === 0 || num === 5) return "violet";
  return num % 2 === 1 ? "green" : "red";
}

function secureRandomInt(min, max) {
  const range = max - min + 1;
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return min + (buf[0] % range);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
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
    <div class="badge">● Conectado a D1 · Motor Activo</div>
    <h1>🎱 Carambola Pool</h1>
    <p id="round-info">Cargando ronda activa...</p>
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
    fetch("/api/state").then(r => r.json()).then(d => {
      if (d.ok && d.round) {
        const secs = Math.max(0, Math.floor((d.round.settle_at - d.server_time) / 1000));
        document.getElementById("round-info").textContent =
          "Ronda #" + d.round.round_number + " (" + d.round.status + ") · Cierre en " + secs + "s";
      }
    }).catch(() => {});
  </script>
</body>
</html>`;
}
