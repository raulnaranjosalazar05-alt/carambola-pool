const ROUND_DURATION_MS = 180_000; // 3 minutos
const LOCK_BEFORE_MS = 10_000;     // 10 segundos antes del cierre
const PAYOUT_RATE = 0.94;
const L1_RATE = 0.01;
const L2_RATE = 0.005;
const JACKPOT_TAX_RATE = 0.10;

const MIN_BET_AMOUNT = 0.1;
const MIN_DEPOSIT_AMOUNT = 1.0;
const MIN_WITHDRAW_AMOUNT = 5.0;
const MAX_WITHDRAW_AMOUNT = 50.0;
const DAILY_WITHDRAW_LIMIT_24H = 150.0;
const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

const WALLET_METHOD = "USDT BEP20";
const ADMIN_TELEGRAM_IDS = new Set([6985217869]);

const POOL_OPTIONS = {
  size: ["small", "big"],
  color: ["green", "red", "violet"],
  number: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],
};

const VALID_SELECTIONS = {
  size: new Set(POOL_OPTIONS.size),
  color: new Set(POOL_OPTIONS.color),
  number: new Set(POOL_OPTIONS.number),
};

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

    // Estado de ronda + últimos resultados + saldo y movimientos del usuario
    if (request.method === "GET" && url.pathname === "/api/state") {
      const now = Date.now();
      let round = await getActiveRound(env.DB_BETS);
      if (!round) {
        round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
      }

      if (round && now >= round.settle_at && round.status !== "settled") {
        ctx.waitUntil(processRoundLifecycle(env, false));
      }

      const poolTotals = await getRoundPoolTotals(env.DB_BETS, round.round_id);

      const recent = await env.DB_HISTORY.prepare(
        `SELECT round_number, winning_number, winning_size, winning_color, total_volume, settled_at
         FROM round_history ORDER BY round_number DESC LIMIT 5`
      ).all();

      let userState = null;
      const initDataHeader = request.headers.get("X-Telegram-Init-Data");
      if (initDataHeader && env.BOT_TOKEN) {
        const verified = await verifyTelegramInitData(initDataHeader, env.BOT_TOKEN);
        if (verified?.user?.id) {
          const uid = verified.user.id;
          const u = await env.DB_CORE.prepare(
            `SELECT telegram_id, balance, locked_balance, referral_earnings FROM users WHERE telegram_id = ?`
          )
            .bind(uid)
            .first();
          if (u) {
            const myBets = await env.DB_BETS.prepare(
              `SELECT pool, selection, amount, status, payout_amount FROM bets WHERE round_id = ? AND telegram_id = ?`
            )
              .bind(round.round_id, uid)
              .all();

            const myDeposits = await env.DB_LEDGER.prepare(
              `SELECT deposit_id, amount, method, status, created_at FROM deposits WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 3`
            )
              .bind(uid)
              .all();

            const myWithdrawals = await env.DB_LEDGER.prepare(
              `SELECT withdrawal_id, amount, method, destination, status, created_at FROM withdrawals WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 3`
            )
              .bind(uid)
              .all();

            const used24h = await getWithdrawn24h(env.DB_LEDGER, uid, now);

            userState = {
              telegram_id: u.telegram_id,
              balance: round2(u.balance),
              locked_balance: round2(u.locked_balance),
              referral_earnings: round2(u.referral_earnings),
              withdrawn_24h: round2(used24h),
              remaining_24h: round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - used24h)),
              round_bets: myBets.results || [],
              deposits: myDeposits.results || [],
              withdrawals: myWithdrawals.results || [],
            };
          }
        }
      }

      return jsonResponse({
        ok: true,
        server_time: now,
        round,
        pool_totals: poolTotals,
        recent: recent.results || [],
        user: userState,
      });
    }

    // Apuestas en los 3 pools (mínimo 0.10)
    if (request.method === "POST" && url.pathname === "/api/bet") {
      return await handlePlaceBet(request, env);
    }

    // Solicitud de depósito (USDT BEP20, mín. 1.00)
    if (request.method === "POST" && url.pathname === "/api/wallet/deposit") {
      return await handleDepositRequest(request, env, ctx);
    }

    // Solicitud de retiro (USDT BEP20, mín. 5.00, máx. 50.00, 24h máx. 150.00)
    if (request.method === "POST" && url.pathname === "/api/wallet/withdraw") {
      return await handleWithdrawRequest(request, env, ctx);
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

    // Tick manual protegido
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

/* ==================== TOTALES POR OPCIÓN EN RONDA ==================== */

async function getRoundPoolTotals(dbBets, roundId) {
  const totals = {
    size: { small: 0, big: 0 },
    color: { green: 0, red: 0, violet: 0 },
    number: { "0": 0, "1": 0, "2": 0, "3": 0, "4": 0, "5": 0, "6": 0, "7": 0, "8": 0, "9": 0 },
  };
  if (!roundId) return totals;

  const rows = await dbBets.prepare(
    `SELECT pool, selection, ROUND(SUM(amount), 2) AS total_amt
     FROM bets WHERE round_id = ? AND status = 'pending'
     GROUP BY pool, selection`
  )
    .bind(roundId)
    .all();

  for (const r of rows.results || []) {
    if (totals[r.pool] && Object.prototype.hasOwnProperty.call(totals[r.pool], r.selection)) {
      totals[r.pool][r.selection] = round2(r.total_amt);
    }
  }
  return totals;
}

/* ==================== DEPÓSITOS Y RETIROS (USDT BEP20) ==================== */

async function handleDepositRequest(request, env, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "JSON inválido" }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  const verified = initData && env.BOT_TOKEN ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
  const telegramId = verified?.user?.id;
  if (!telegramId) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram inválida" }, 401);
  }

  const amount = round2(Number(body?.amount));
  const method = WALLET_METHOD;
  const txRef = String(body?.tx_reference || "").trim().slice(0, 120);

  if (!Number.isFinite(amount) || amount < MIN_DEPOSIT_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Depósito mínimo: ${MIN_DEPOSIT_AMOUNT.toFixed(2)} ${WALLET_METHOD}` },
      400
    );
  }
  if (!txRef) {
    return jsonResponse({ ok: false, error: `Indica el hash o referencia ${WALLET_METHOD}` }, 400);
  }

  const now = Date.now();
  const depositId = `DEP_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  await env.DB_LEDGER.prepare(
    `INSERT INTO deposits (deposit_id, telegram_id, amount, method, tx_reference, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`
  )
    .bind(depositId, telegramId, amount, method, txRef, now)
    .run();

  ctx.waitUntil(
    notifyAdmins(env.BOT_TOKEN, {
      text:
        `📥 *Nueva Solicitud de Depósito (${escapeMarkdown(WALLET_METHOD)})*\n\n` +
        `• *ID:* \`${escapeMarkdown(depositId)}\`\n` +
        `• *Jugador:* \`${telegramId}\`\n` +
        `• *Monto:* \`${amount}\` ${escapeMarkdown(WALLET_METHOD)}\n` +
        `• *Hash/Ref:* \`${escapeMarkdown(txRef)}\``,
      parse_mode: "MarkdownV2",
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Aprobar", callback_data: `dep_ok:${depositId}` },
            { text: "❌ Rechazar", callback_data: `dep_no:${depositId}` },
          ],
        ],
      },
    })
  );

  return jsonResponse({ ok: true, deposit_id: depositId, status: "pending" });
}

async function getWithdrawn24h(dbLedger, telegramId, now) {
  const cutoff = now - WINDOW_24H_MS;
  const row = await dbLedger.prepare(
    `SELECT ROUND(COALESCE(SUM(amount), 0), 2) AS total_24h
     FROM withdrawals
     WHERE telegram_id = ? AND status IN ('pending', 'approved') AND created_at >= ?`
  )
    .bind(telegramId, cutoff)
    .first();
  return round2(row?.total_24h ?? 0);
}

async function handleWithdrawRequest(request, env, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "JSON inválido" }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  const verified = initData && env.BOT_TOKEN ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
  const telegramId = verified?.user?.id;
  if (!telegramId) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram inválida" }, 401);
  }

  const amount = round2(Number(body?.amount));
  const method = WALLET_METHOD;
  const destination = String(body?.destination || "").trim().slice(0, 140);

  if (!Number.isFinite(amount) || amount < MIN_WITHDRAW_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Retiro mínimo: ${MIN_WITHDRAW_AMOUNT.toFixed(2)} ${WALLET_METHOD}` },
      400
    );
  }
  if (amount > MAX_WITHDRAW_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Retiro máximo por operación: ${MAX_WITHDRAW_AMOUNT.toFixed(2)} ${WALLET_METHOD}` },
      400
    );
  }
  if (!destination) {
    return jsonResponse({ ok: false, error: `Indica la dirección ${WALLET_METHOD} de destino` }, 400);
  }

  const now = Date.now();
  const used24h = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round2(used24h + amount) > DAILY_WITHDRAW_LIMIT_24H) {
    const rem = round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - used24h));
    return jsonResponse(
      {
        ok: false,
        error: `Límite de 24h excedido (máx. ${DAILY_WITHDRAW_LIMIT_24H.toFixed(2)} ${WALLET_METHOD}; disponible hoy: ${rem.toFixed(2)})`,
      },
      400
    );
  }

  const withdrawalId = `WDR_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  const debitRes = await env.DB_CORE.prepare(
    `UPDATE users
     SET balance = ROUND(balance - ?, 2), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 2) >= ?`
  )
    .bind(amount, now, telegramId, amount)
    .run();

  if ((debitRes?.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: "Saldo insuficiente para solicitar el retiro" }, 400);
  }

  try {
    const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const balAfter = round2(u?.balance ?? 0);

    await env.DB_LEDGER.batch([
      env.DB_LEDGER.prepare(
        `INSERT INTO withdrawals (withdrawal_id, telegram_id, amount, method, destination, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`
      ).bind(withdrawalId, telegramId, amount, method, destination, now),
      env.DB_LEDGER.prepare(
        `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
         VALUES (?, ?, 'withdrawal_hold', ?, ?, ?, ?, ?)`
      ).bind(
        `WH_${withdrawalId}`,
        telegramId,
        -amount,
        balAfter,
        withdrawalId,
        `Solicitud de retiro (${method})`,
        now
      ),
    ]);

    ctx.waitUntil(
      notifyAdmins(env.BOT_TOKEN, {
        text:
          `📤 *Nueva Solicitud de Retiro (${escapeMarkdown(WALLET_METHOD)})*\n\n` +
          `• *ID:* \`${escapeMarkdown(withdrawalId)}\`\n` +
          `• *Jugador:* \`${telegramId}\`\n` +
          `• *Monto:* \`${amount}\` ${escapeMarkdown(WALLET_METHOD)}\n` +
          `• *Destino:* \`${escapeMarkdown(destination)}\``,
        parse_mode: "MarkdownV2",
        reply_markup: {
          inline_keyboard: [
            [
              { text: "✅ Aprobar", callback_data: `wdr_ok:${withdrawalId}` },
              { text: "❌ Rechazar y Devolver", callback_data: `wdr_no:${withdrawalId}` },
            ],
          ],
        },
      })
    );

    return jsonResponse({ ok: true, withdrawal_id: withdrawalId, status: "pending", balance: balAfter });
  } catch {
    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, Date.now(), telegramId)
      .run();
    return jsonResponse({ ok: false, error: "Error registrando retiro, saldo devuelto" }, 500);
  }
}

async function handleAdminCallback(cq, env) {
  const adminId = cq?.from?.id;
  if (!ADMIN_TELEGRAM_IDS.has(adminId)) {
    await answerCallback(env.BOT_TOKEN, cq.id, "Sin permisos de administrador", true);
    return;
  }

  const data = String(cq.data || "");
  const [action, id] = data.split(":");
  const now = Date.now();

  if (action === "dep_ok" || action === "dep_no") {
    const dep = await env.DB_LEDGER.prepare(`SELECT * FROM deposits WHERE deposit_id = ?`)
      .bind(id)
      .first();
    if (!dep || dep.status !== "pending") {
      await answerCallback(env.BOT_TOKEN, cq.id, "Solicitud ya procesada o inexistente");
      return;
    }

    const depAmount = round2(dep.amount);

    if (action === "dep_ok") {
      await env.DB_CORE.prepare(
        `UPDATE users SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE telegram_id = ?`
      )
        .bind(depAmount, now, dep.telegram_id)
        .run();

      const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
        .bind(dep.telegram_id)
        .first();
      const balAfter = round2(u?.balance ?? depAmount);

      await env.DB_LEDGER.batch([
        env.DB_LEDGER.prepare(
          `UPDATE deposits SET status = 'approved', reviewed_by = ?, processed_at = ? WHERE deposit_id = ?`
        ).bind(adminId, now, id),
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'deposit', ?, ?, ?, ?, ?)`
        ).bind(
          `DEP_OK_${id}`,
          dep.telegram_id,
          depAmount,
          balAfter,
          id,
          `Depósito aprobado (${WALLET_METHOD})`,
          now
        ),
      ]);

      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: dep.telegram_id,
        text: `✅ Tu depósito de *${escapeMarkdown(depAmount)} ${escapeMarkdown(WALLET_METHOD)}* \\(\`${escapeMarkdown(id)}\`\\) fue *aprobado*\\. Saldo actual: *${escapeMarkdown(balAfter)}*\\.`,
        parse_mode: "MarkdownV2",
      });
      await answerCallback(env.BOT_TOKEN, cq.id, "Depósito aprobado");
    } else {
      await env.DB_LEDGER.prepare(
        `UPDATE deposits SET status = 'rejected', reviewed_by = ?, processed_at = ? WHERE deposit_id = ?`
      )
        .bind(adminId, now, id)
        .run();

      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: dep.telegram_id,
        text: `❌ Tu solicitud de depósito \\(\`${escapeMarkdown(id)}\`\\) fue *rechazada*\\.`,
        parse_mode: "MarkdownV2",
      });
      await answerCallback(env.BOT_TOKEN, cq.id, "Depósito rechazado");
    }
    return;
  }

  if (action === "wdr_ok" || action === "wdr_no") {
    const wdr = await env.DB_LEDGER.prepare(`SELECT * FROM withdrawals WHERE withdrawal_id = ?`)
      .bind(id)
      .first();
    if (!wdr || wdr.status !== "pending") {
      await answerCallback(env.BOT_TOKEN, cq.id, "Retiro ya procesado o inexistente");
      return;
    }

    const wdrAmount = round2(wdr.amount);

    if (action === "wdr_ok") {
      await env.DB_LEDGER.prepare(
        `UPDATE withdrawals SET status = 'approved', reviewed_by = ?, processed_at = ?
         WHERE withdrawal_id = ?`
      )
        .bind(adminId, now, id)
        .run();

      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: wdr.telegram_id,
        text: `✅ Tu retiro de *${escapeMarkdown(wdrAmount)} ${escapeMarkdown(WALLET_METHOD)}* \\(\`${escapeMarkdown(id)}\`\\) fue *aprobado*\\.`,
        parse_mode: "MarkdownV2",
      });
      await answerCallback(env.BOT_TOKEN, cq.id, "Retiro aprobado");
    } else {
      await env.DB_CORE.prepare(
        `UPDATE users SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE telegram_id = ?`
      )
        .bind(wdrAmount, now, wdr.telegram_id)
        .run();

      const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
        .bind(wdr.telegram_id)
        .first();
      const balAfter = round2(u?.balance ?? wdrAmount);

      await env.DB_LEDGER.batch([
        env.DB_LEDGER.prepare(
          `UPDATE withdrawals SET status = 'rejected', reviewed_by = ?, processed_at = ? WHERE withdrawal_id = ?`
        ).bind(adminId, now, id),
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'withdrawal_refund', ?, ?, ?, ?, ?)`
        ).bind(
          `WR_${id}`,
          wdr.telegram_id,
          wdrAmount,
          balAfter,
          id,
          `Reembolso por retiro rechazado (${id})`,
          now
        ),
      ]);

      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: wdr.telegram_id,
        text: `❌ Tu retiro de *${escapeMarkdown(wdrAmount)} ${escapeMarkdown(WALLET_METHOD)}* \\(\`${escapeMarkdown(id)}\`\\) fue *rechazado*\\. Saldo devuelto: *${escapeMarkdown(balAfter)}*\\.`,
        parse_mode: "MarkdownV2",
      });
      await answerCallback(env.BOT_TOKEN, cq.id, "Retiro rechazado y saldo devuelto");
    }
  }
}

async function notifyAdmins(token, payload) {
  if (!token) return;
  for (const adminId of ADMIN_TELEGRAM_IDS) {
    await sendTelegramMessage(token, { ...payload, chat_id: adminId });
  }
}

async function answerCallback(token, callbackQueryId, text, showAlert = false) {
  if (!token || !callbackQueryId) return;
  await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      callback_query_id: callbackQueryId,
      text,
      show_alert: showAlert,
    }),
  });
}

/* ==================== APUESTAS (POST /api/bet, MÍN. 0.10) ==================== */

async function handlePlaceBet(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "JSON inválido" }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  if (!initData || !env.BOT_TOKEN) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram requerida" }, 401);
  }

  const verified = await verifyTelegramInitData(initData, env.BOT_TOKEN);
  const telegramId = verified?.user?.id;
  if (!telegramId) {
    return jsonResponse({ ok: false, error: "initData de Telegram inválido o expirado" }, 401);
  }

  const pool = String(body?.pool || "").toLowerCase().trim();
  const selection = String(body?.selection ?? "").toLowerCase().trim();
  const amount = round2(Number(body?.amount));

  if (!VALID_SELECTIONS[pool] || !VALID_SELECTIONS[pool].has(selection)) {
    return jsonResponse({ ok: false, error: "Pool o selección no válida" }, 400);
  }
  if (!Number.isFinite(amount) || amount < MIN_BET_AMOUNT) {
    return jsonResponse({ ok: false, error: `Apuesta mínima: ${MIN_BET_AMOUNT.toFixed(2)}` }, 400);
  }

  const now = Date.now();
  const round = await getActiveRound(env.DB_BETS);
  if (!round) {
    return jsonResponse({ ok: false, error: "No hay ronda activa en este momento" }, 409);
  }

  if (round.status !== "open" || now >= round.lock_at) {
    if (round.status === "open") {
      await env.DB_BETS.prepare(
        `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
      )
        .bind(round.round_id)
        .run();
    }
    return jsonResponse({ ok: false, error: "Apuestas cerradas (últimos 10 segundos de la ronda)" }, 409);
  }

  const debitRes = await env.DB_CORE.prepare(
    `UPDATE users
     SET balance = ROUND(balance - ?, 2), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 2) >= ?`
  )
    .bind(amount, now, telegramId, amount)
    .run();

  if ((debitRes?.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: "Saldo insuficiente o cuenta inactiva" }, 400);
  }

  const betId = `BET_${round.round_number}_${telegramId}_${now}_${crypto.randomUUID().slice(0, 6)}`;

  try {
    await env.DB_BETS.batch([
      env.DB_BETS.prepare(
        `INSERT INTO bets (bet_id, round_id, telegram_id, pool, selection, amount, payout_amount, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?)`
      ).bind(betId, round.round_id, telegramId, pool, selection, amount, now),
      env.DB_BETS.prepare(
        `UPDATE rounds SET total_volume = ROUND(total_volume + ?, 2) WHERE round_id = ? AND status = 'open'`
      ).bind(amount, round.round_id),
    ]);

    const updatedUser = await env.DB_CORE.prepare(
      `SELECT balance FROM users WHERE telegram_id = ?`
    )
      .bind(telegramId)
      .first();
    const balanceAfter = round2(updatedUser?.balance ?? 0);

    await env.DB_LEDGER.prepare(
      `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
       VALUES (?, ?, 'bet_place', ?, ?, ?, ?, ?)`
    )
      .bind(
        `PLC_${betId}`,
        telegramId,
        -amount,
        balanceAfter,
        round.round_id,
        `Apuesta Ronda #${round.round_number} (${pool}:${selection})`,
        now
      )
      .run();

    return jsonResponse({
      ok: true,
      bet_id: betId,
      round_number: round.round_number,
      pool,
      selection,
      amount,
      balance: balanceAfter,
    });
  } catch {
    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, Date.now(), telegramId)
      .run();

    return jsonResponse({ ok: false, error: "Error registrando apuesta, saldo reembolsado" }, 500);
  }
}

async function verifyTelegramInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;

    const authDate = Number(params.get("auth_date") || 0);
    if (!authDate || Math.floor(Date.now() / 1000) - authDate > 86400) {
      return null;
    }

    params.delete("hash");
    const pairs = [];
    for (const [k, v] of [...params.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      pairs.push(`${k}=${v}`);
    }
    const dataCheckString = pairs.join("\n");

    const encoder = new TextEncoder();
    const secretKey = await hmacSha256Raw(encoder.encode("WebAppData"), encoder.encode(botToken));
    const sigBytes = await hmacSha256Raw(secretKey, encoder.encode(dataCheckString));
    const computedHex = [...new Uint8Array(sigBytes)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    if (!timingSafeEqualHex(computedHex, hash.toLowerCase())) {
      return null;
    }

    const userRaw = params.get("user");
    const user = userRaw ? JSON.parse(userRaw) : null;
    return { user, auth_date: authDate };
  } catch {
    return null;
  }
}

async function hmacSha256Raw(keyBytes, messageBytes) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return await crypto.subtle.sign("HMAC", cryptoKey, messageBytes);
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/* ==================== MOTOR DE RONDAS (3 MIN / BLOQUEO 10S) ==================== */

async function processRoundLifecycle(env, allowTimers) {
  const now = Date.now();
  let round = await getActiveRound(env.DB_BETS);

  if (!round) {
    round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
    return { action: "opened", round_number: round.round_number };
  }

  if (now >= round.settle_at) {
    await settleRound(round, env);
    const nextRound = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
    return { action: "settled_and_opened", settled: round.round_number, next: nextRound.round_number };
  }

  if (round.status === "open" && now >= round.lock_at) {
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
    )
      .bind(round.round_id)
      .run();

    if (allowTimers) {
      const msToSettle = Math.max(0, round.settle_at - Date.now());
      if (msToSettle <= 15_000) {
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

  const msToLock = round.lock_at - now;
  if (allowTimers && round.status === "open" && msToLock > 0 && msToLock <= 60_000) {
    await sleep(msToLock);
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
    )
      .bind(round.round_id)
      .run();

    const msToSettle = Math.max(0, round.settle_at - Date.now());
    if (msToSettle <= 15_000) {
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

  const lastBetRound = await dbBets.prepare(
    `SELECT MAX(round_number) AS max_num FROM rounds`
  ).first();
  const lastHistRound = await dbHistory.prepare(
    `SELECT MAX(round_number) AS max_num FROM round_history`
  ).first();

  const nextNum = Math.max(lastBetRound?.max_num || 0, lastHistRound?.max_num || 0) + 1;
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

function getColorForNumber(num) {
  if (num === 0 || num === 5) return "violet";
  return num % 2 === 1 ? "green" : "red";
}

function getSizeForNumber(num) {
  return num <= 4 ? "small" : "big";
}

function pickLeastAmountOption(poolKey, totalsByOption) {
  const options = POOL_OPTIONS[poolKey];
  let minAmt = Infinity;
  for (const opt of options) {
    const amt = round2(totalsByOption.get(opt) || 0);
    if (amt < minAmt) {
      minAmt = amt;
    }
  }
  const tied = options.filter((opt) => round2(totalsByOption.get(opt) || 0) === minAmt);
  return tied[secureRandomInt(0, tied.length - 1)];
}

async function settleRound(round, env) {
  await env.DB_BETS.prepare(
    `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
  )
    .bind(round.round_id)
    .run();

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

  const optionTotals = {
    size: new Map(),
    color: new Map(),
    number: new Map(),
  };

  for (const bet of bets) {
    const amt = round2(bet.amount);
    totalVolume = round2(totalVolume + amt);
    if (optionTotals[bet.pool]) {
      const prev = round2(optionTotals[bet.pool].get(bet.selection) || 0);
      optionTotals[bet.pool].set(bet.selection, round2(prev + amt));
    }
  }

  // Regla de monto menor ganador en cada pool
  const winSize = pickLeastAmountOption("size", optionTotals.size);
  const winColor = pickLeastAmountOption("color", optionTotals.color);
  const winNumberStr = pickLeastAmountOption("number", optionTotals.number);
  const winNum = Number(winNumberStr);

  if (bets.length > 0) {
    const userIds = [...new Set(bets.map((b) => b.telegram_id))];
    const placeholders = userIds.map(() => "?").join(",");
    const usersRes = await env.DB_CORE.prepare(
      `SELECT telegram_id, balance, referrer_l1, referrer_l2 FROM users WHERE telegram_id IN (${placeholders})`
    )
      .bind(...userIds)
      .all();

    const userMap = new Map();
    for (const u of usersRes.results || []) {
      userMap.set(u.telegram_id, { ...u, balance: round2(u.balance) });
    }

    const pools = {
      size: { gross: 0, net: 0, winSelection: winSize, winGross: 0 },
      color: { gross: 0, net: 0, winSelection: winColor, winGross: 0 },
      number: { gross: 0, net: 0, winSelection: winNumberStr, winGross: 0 },
    };

    const refCredits = new Map();
    const userBalanceDelta = new Map();
    const userStatsDelta = new Map();
    const ledgerStatements = [];
    const betUpdateStatements = [];

    for (const bet of bets) {
      const amt = round2(bet.amount);
      const p = pools[bet.pool];
      if (!p) continue;

      const netForPool = round2(amt * PAYOUT_RATE);
      const l1Share = round2(amt * L1_RATE);
      const l2Share = round2(amt * L2_RATE);
      const user = userMap.get(bet.telegram_id);

      let actualL1 = 0;
      let actualL2 = 0;

      if (user?.referrer_l1 && l1Share > 0) {
        actualL1 = l1Share;
        const prev = refCredits.get(user.referrer_l1) || { l1: 0, l2: 0 };
        prev.l1 = round2(prev.l1 + l1Share);
        refCredits.set(user.referrer_l1, prev);
      }

      if (user?.referrer_l2 && l2Share > 0) {
        actualL2 = l2Share;
        const prev = refCredits.get(user.referrer_l2) || { l1: 0, l2: 0 };
        prev.l2 = round2(prev.l2 + l2Share);
        refCredits.set(user.referrer_l2, prev);
      }

      const refUsed = round2(actualL1 + actualL2);
      const houseShare = round2(amt - netForPool - refUsed);

      totalRefComm = round2(totalRefComm + refUsed);
      totalHouseComm = round2(totalHouseComm + houseShare);

      p.gross = round2(p.gross + amt);
      p.net = round2(p.net + netForPool);
      if (bet.selection === p.winSelection) {
        p.winGross = round2(p.winGross + amt);
      }

      const st = userStatsDelta.get(bet.telegram_id) || { bets: 0, wins: 0, wagered: 0, won: 0 };
      st.bets += 1;
      st.wagered = round2(st.wagered + amt);
      userStatsDelta.set(bet.telegram_id, st);
    }

    for (const poolKey of ["size", "color", "number"]) {
      const p = pools[poolKey];
      if (p.net > 0 && p.winGross === 0) {
        totalJackpotAdd = round2(totalJackpotAdd + p.net);
      }
    }

    for (const bet of bets) {
      const amt = round2(bet.amount);
      const p = pools[bet.pool];
      if (!p || bet.selection !== p.winSelection || p.winGross === 0) {
        betUpdateStatements.push(
          env.DB_BETS.prepare(
            `UPDATE bets SET status = 'lost', payout_amount = 0, settled_at = ? WHERE bet_id = ?`
          ).bind(settledAt, bet.bet_id)
        );
        continue;
      }

      const grossPayout = round2((amt / p.winGross) * p.net);
      const profit = Math.max(0, round2(grossPayout - amt));
      const jackpotTax = round2(profit * JACKPOT_TAX_RATE);
      const netPayout = round2(grossPayout - jackpotTax);

      totalPayout = round2(totalPayout + netPayout);
      totalJackpotAdd = round2(totalJackpotAdd + jackpotTax);

      const prevDelta = round2(userBalanceDelta.get(bet.telegram_id) || 0);
      const nextDelta = round2(prevDelta + netPayout);
      userBalanceDelta.set(bet.telegram_id, nextDelta);

      const st = userStatsDelta.get(bet.telegram_id);
      st.wins += 1;
      st.won = round2(st.won + netPayout);

      betUpdateStatements.push(
        env.DB_BETS.prepare(
          `UPDATE bets SET status = 'won', payout_amount = ?, settled_at = ? WHERE bet_id = ?`
        ).bind(netPayout, settledAt, bet.bet_id)
      );

      const currentBal = round2((userMap.get(bet.telegram_id)?.balance || 0) + nextDelta);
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

    if (betUpdateStatements.length > 0) {
      await env.DB_BETS.batch(betUpdateStatements);
    }

    const coreStatements = [];
    for (const [uid, delta] of userBalanceDelta.entries()) {
      coreStatements.push(
        env.DB_CORE.prepare(
          `UPDATE users SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE telegram_id = ?`
        ).bind(round2(delta), settledAt, uid)
      );
    }

    for (const [refId, credit] of refCredits.entries()) {
      const totalRef = round2(credit.l1 + credit.l2);
      if (totalRef <= 0) continue;
      coreStatements.push(
        env.DB_CORE.prepare(
          `UPDATE users SET balance = ROUND(balance + ?, 2), referral_earnings = ROUND(referral_earnings + ?, 2), updated_at = ? WHERE telegram_id = ?`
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
             total_wagered = ROUND(total_wagered + excluded.total_wagered, 2),
             total_won = ROUND(total_won + excluded.total_won, 2),
             updated_at = excluded.updated_at`
        ).bind(uid, st.bets, st.wins, st.wagered, st.won, settledAt)
      );
    }
    if (statsStatements.length > 0) {
      await env.DB_HISTORY.batch(statsStatements);
    }
  }

  let currentJackpotPool = 0;
  const lastJackpot = await env.DB_HISTORY.prepare(
    `SELECT pool_balance_after FROM jackpot_ledger ORDER BY created_at DESC LIMIT 1`
  ).first();
  currentJackpotPool = round2((lastJackpot?.pool_balance_after || 0) + totalJackpotAdd);

  if (totalJackpotAdd > 0) {
    await env.DB_HISTORY.prepare(
      `INSERT INTO jackpot_ledger (entry_id, round_id, type, amount, pool_balance_after, created_at)
       VALUES (?, ?, 'round_contribution', ?, ?, ?)`
    )
      .bind(`JP_${round.round_id}`, round.round_id, totalJackpotAdd, currentJackpotPool, settledAt)
      .run();
  }

  const channelMsgId = await publishRoundResultToChannel(env, {
    roundNumber: round.round_number,
    winNum,
    winSize,
    winColor,
    totalVolume,
    totalPayout,
    jackpotPool: currentJackpotPool,
  });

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
  const sizeLabel = data.winSize === "big" ? "⬆️ Grande" : "⬇️ Pequeño";

  const text =
    `🎱 *Resultado Oficial — Ronda #${data.roundNumber}*\n\n` +
    `🔢 *Número:* \`${data.winNum}\`\n` +
    `📏 *Tamaño:* ${escapeMarkdown(sizeLabel)}\n` +
    `🎨 *Color:* ${escapeMarkdown(colorLabel)}\n\n` +
    `💰 *Volumen:* \`${escapeMarkdown(data.totalVolume)}\` \\| 🏆 *Premios:* \`${escapeMarkdown(data.totalPayout)}\`\n` +
    `🎰 *Jackpot Acumulado:* \`${escapeMarkdown(data.jackpotPool)}\``;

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
    if (!json?.ok) {
      await notifyAdmins(env.BOT_TOKEN, {
        text: `⚠️ *Error publicando en canal* (${escapeMarkdown(channel)}): ${escapeMarkdown(json?.description || "sin detalle")}`,
        parse_mode: "MarkdownV2",
      });
      return null;
    }
    return json?.result?.message_id || null;
  } catch (err) {
    await notifyAdmins(env.BOT_TOKEN, {
      text: `⚠️ *Excepción publicando en canal* (${escapeMarkdown(channel)}): ${escapeMarkdown(err?.message || "error")}`,
      parse_mode: "MarkdownV2",
    });
    return null;
  }
}

/* ==================== BOT TELEGRAM (/START & CALLBACKS) ==================== */

async function handleTelegramUpdate(update, env) {
  if (update?.callback_query) {
    await handleAdminCallback(update.callback_query, env);
    return;
  }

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
    `• Rondas cada *3 min* con cierre *10s* antes\\.\n` +
    `• Apuesta mínima: *0\\.10* en *Tamaño*, *Color* y *Número \\(0\\-9\\)*\\.\n` +
    `• Pago del *94%* \\(comisión *6%*: *4\\.5%* casa, *1%* L1, *0\\.5%* L2\\) y *10%* al Jackpot\\.\n` +
    `• Depósitos \\(mín\\. *1*\\) y retiros \\(mín\\. *5*, máx\\. *50*, 24h máx\\. *150*\\) en *${escapeMarkdown(WALLET_METHOD)}*\\.\n\n` +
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

function round2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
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
    body { margin: 0; font-family: system-ui, sans-serif; background: #0e131f; color: #f3f6fc; padding: 16px; }
    .card { max-width: 480px; margin: 0 auto 14px; background: #172033; border: 1px solid #273552; border-radius: 14px; padding: 16px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    h2 { margin: 0 0 8px; font-size: 15px; }
    p { margin: 6px 0; color: #b8c4dc; font-size: 13px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge { display: inline-block; background: #1f3b2c; color: #6ee7a8; padding: 4px 10px; border-radius: 999px; font-size: 12px; }
    .locked { background: #4a1d24; color: #fca5a5; }
    .tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 12px 0; }
    .tab { padding: 8px; border-radius: 10px; border: 1px solid #2b3b5c; background: #101726; color: #cbd5e1; font-weight: 600; cursor: pointer; }
    .tab.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
    .grid-opts { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-bottom: 12px; }
    .grid-nums { grid-template-columns: repeat(5, 1fr); }
    .opt { padding: 10px 6px; border-radius: 10px; border: 1px solid #2b3b5c; background: #101726; color: #f8fafc; font-weight: 600; cursor: pointer; text-align: center; }
    .opt.selected { border-color: #22c55e; background: #143324; color: #86efac; }
    .amounts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 10px 0; }
    input { width: 100%; box-sizing: border-box; padding: 10px; border-radius: 10px; border: 1px solid #2b3b5c; background: #0e131f; color: #fff; font-size: 14px; margin-bottom: 8px; }
    .fixed-method { padding: 10px; border-radius: 10px; border: 1px solid #2b3b5c; background: #101726; color: #86efac; font-size: 13px; font-weight: 600; margin-bottom: 8px; }
    .btn-bet { width: 100%; padding: 12px; border: none; border-radius: 12px; background: #16a34a; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; margin-top: 4px; }
    .btn-sec { width: 100%; padding: 10px; border: none; border-radius: 10px; background: #2563eb; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    .btn-bet:disabled, .btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }
    .status-msg { margin-top: 8px; font-size: 13px; min-height: 18px; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 6px; background: #22304d; font-size: 12px; margin: 2px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <span id="status-badge" class="badge">● Conectado</span>
      <span id="balance-view" style="font-weight:700;">Saldo: --</span>
    </div>
    <h1 style="margin-top:10px;">🎱 Carambola Pool</h1>
    <p id="round-info">Cargando ronda (3 min · bloqueo 10s)...</p>
    <p id="tg-user">Sesión: cargando...</p>
  </div>

  <div class="card">
    <h2>Apuestas (Mín. 0.10)</h2>
    <div class="tabs">
      <button type="button" class="tab active" data-pool="size">Tamaño</button>
      <button type="button" class="tab" data-pool="color">Color</button>
      <button type="button" class="tab" data-pool="number">Número (0–9)</button>
    </div>

    <div id="options-container" class="grid-opts"></div>

    <p>Monto de apuesta (mín. 0.10):</p>
    <input id="bet-amount" type="number" min="0.1" step="0.1" value="0.1" style="margin-bottom:4px;" />
    <div class="amounts">
      <button type="button" class="opt amt-btn" data-amt="0.1">0.10</button>
      <button type="button" class="opt amt-btn" data-amt="1">1</button>
      <button type="button" class="opt amt-btn" data-amt="5">5</button>
      <button type="button" class="opt amt-btn" data-amt="10">10</button>
    </div>

    <button id="btn-place-bet" type="button" class="btn-bet">Confirmar Apuesta</button>
    <div id="bet-feedback" class="status-msg"></div>
  </div>

  <div class="card">
    <h2>Depósitos y Retiros (USDT BEP20)</h2>
    <div class="tabs" style="grid-template-columns: repeat(2, 1fr);">
      <button type="button" id="wtab-dep" class="tab active">Depositar</button>
      <button type="button" id="wtab-wdr" class="tab">Retirar</button>
    </div>

    <div id="form-deposit">
      <div class="fixed-method">Método: USDT BEP20 · Mín. 1.00</div>
      <input id="dep-amount" type="number" min="1" step="0.1" placeholder="Monto USDT BEP20 (mín. 1.00)" />
      <input id="dep-ref" type="text" placeholder="Hash o referencia USDT BEP20" />
      <button id="btn-deposit" type="button" class="btn-sec">Enviar Solicitud de Depósito</button>
    </div>

    <div id="form-withdraw" style="display:none;">
      <div class="fixed-method">Método: USDT BEP20 · Mín. 5 · Máx. 50 · 24h: 150</div>
      <p id="limit-24h-info">Disponible en 24h: 150.00 USDT BEP20</p>
      <input id="wdr-amount" type="number" min="5" max="50" step="0.1" placeholder="Monto USDT BEP20 (5.00 a 50.00)" />
      <input id="wdr-dest" type="text" placeholder="Dirección wallet USDT BEP20" />
      <button id="btn-withdraw" type="button" class="btn-sec">Solicitar Retiro</button>
    </div>

    <div id="wallet-feedback" class="status-msg"></div>
    <div id="wallet-history" style="margin-top:8px;"></div>
  </div>

  <div class="card">
    <p><strong>Mis apuestas en esta ronda:</strong></p>
    <div id="my-bets">Ninguna aún</div>
    <p style="margin-top:12px;"><strong>Últimos resultados (${channel}):</strong></p>
    <div id="recent-list">Cargando...</div>
  </div>

  <script>
    const tg = window.Telegram && window.Telegram.WebApp;
    const initData = (tg && tg.initData) || "";
    if (tg) { tg.ready(); tg.expand(); }

    const u = tg && tg.initDataUnsafe && tg.initDataUnsafe.user;
    document.getElementById("tg-user").textContent = u
      ? "Jugador: " + (u.first_name || "") + " (ID: " + u.id + ")"
      : "Ábrelo desde @CarambolaPool_bot";

    let currentPool = "size";
    let currentSelection = "small";
    let roundData = null;
    let poolTotals = null;
    let serverOffset = 0;

    const POOL_OPTIONS = {
      size: [
        { val: "small", label: "⬇️ Pequeño", basePct: 94 },
        { val: "big", label: "⬆️ Grande", basePct: 94 }
      ],
      color: [
        { val: "green", label: "🟢 Verde", basePct: 94 },
        { val: "red", label: "🔴 Rojo", basePct: 94 },
        { val: "violet", label: "🟣 Violeta", basePct: 94 }
      ],
      number: ["0","1","2","3","4","5","6","7","8","9"].map(n => ({ val: n, label: n, basePct: 940 }))
    };

    function getOptionPct(poolKey, optObj) {
      const pMap = poolTotals && poolTotals[poolKey];
      if (!pMap) return optObj.basePct + "%";
      let poolGross = 0;
      for (const k of Object.keys(pMap)) {
        poolGross += Number(pMap[k] || 0);
      }
      const optGross = Number(pMap[optObj.val] || 0);
      if (poolGross <= 0 || optGross <= 0) {
        return optObj.basePct + "%";
      }
      const poolNet = poolGross * 0.94;
      const mult = poolNet / optGross;
      return Math.round(mult * 100) + "%";
    }

    function renderOptions() {
      const box = document.getElementById("options-container");
      box.className = "grid-opts" + (currentPool === "number" ? " grid-nums" : "");
      const list = POOL_OPTIONS[currentPool];
      if (!list.some(o => o.val === currentSelection)) {
        currentSelection = list[0].val;
      }
      box.innerHTML = "";
      for (const opt of list) {
        const pctText = getOptionPct(currentPool, opt);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "opt" + (opt.val === currentSelection ? " selected" : "");
        btn.innerHTML =
          "<div>" + opt.label + "</div>" +
          '<div style="font-size:11px;opacity:0.85;margin-top:3px;">' + pctText + "</div>";
        btn.onclick = () => {
          currentSelection = opt.val;
          renderOptions();
        };
        box.appendChild(btn);
      }
    }

    document.querySelectorAll(".tab[data-pool]").forEach(tab => {
      tab.onclick = () => {
        document.querySelectorAll(".tab[data-pool]").forEach(t => t.classList.remove("active"));
        tab.classList.add("active");
        currentPool = tab.dataset.pool;
        renderOptions();
      };
    });

    document.getElementById("wtab-dep").onclick = () => {
      document.getElementById("wtab-dep").classList.add("active");
      document.getElementById("wtab-wdr").classList.remove("active");
      document.getElementById("form-deposit").style.display = "block";
      document.getElementById("form-withdraw").style.display = "none";
    };

    document.getElementById("wtab-wdr").onclick = () => {
      document.getElementById("wtab-wdr").classList.add("active");
      document.getElementById("wtab-dep").classList.remove("active");
      document.getElementById("form-withdraw").style.display = "block";
      document.getElementById("form-deposit").style.display = "none";
    };

    document.querySelectorAll(".amt-btn").forEach(b => {
      b.onclick = () => {
        document.getElementById("bet-amount").value = b.dataset.amt;
      };
    });

    async function refreshState() {
      try {
        const headers = initData ? { "X-Telegram-Init-Data": initData } : {};
        const res = await fetch("/api/state", { headers });
        const data = await res.json();
        if (!data.ok) return;

        serverOffset = data.server_time - Date.now();
        roundData = data.round;
        poolTotals = data.pool_totals || null;
        renderOptions();

        if (data.user) {
          document.getElementById("balance-view").textContent = "Saldo: " + Number(data.user.balance).toFixed(2);
          if (typeof data.user.remaining_24h === "number") {
            document.getElementById("limit-24h-info").textContent =
              "Disponible en 24h: " + Number(data.user.remaining_24h).toFixed(2) + " USDT BEP20";
          }
          const betsBox = document.getElementById("my-bets");
          if (!data.user.round_bets || data.user.round_bets.length === 0) {
            betsBox.textContent = "Ninguna aún";
          } else {
            betsBox.innerHTML = data.user.round_bets.map(b =>
              '<span class="pill">' + b.pool + ": " + b.selection + " (" + Number(b.amount).toFixed(2) + ")</span>"
            ).join(" ");
          }

          const whBox = document.getElementById("wallet-history");
          const items = [];
          for (const d of (data.user.deposits || [])) {
            items.push('<span class="pill">Dep +' + Number(d.amount).toFixed(2) + " USDT BEP20 [" + d.status + "]</span>");
          }
          for (const w of (data.user.withdrawals || [])) {
            items.push('<span class="pill">Ret -' + Number(w.amount).toFixed(2) + " USDT BEP20 [" + w.status + "]</span>");
          }
          whBox.innerHTML = items.join(" ");
        }

        const recBox = document.getElementById("recent-list");
        if (!data.recent || data.recent.length === 0) {
          recBox.textContent = "Aún no hay rondas cerradas.";
        } else {
          recBox.innerHTML = data.recent.map(r =>
            '<span class="pill">#' + r.round_number + " → " + r.winning_number + " (" + r.winning_size + "/" + r.winning_color + ")</span>"
          ).join(" ");
        }
        updateClock();
      } catch {}
    }

    function updateClock() {
      const btn = document.getElementById("btn-place-bet");
      const badge = document.getElementById("status-badge");
      if (!roundData) return;
      const estNow = Date.now() + serverOffset;
      const secsLeft = Math.max(0, Math.floor((roundData.settle_at - estNow) / 1000));
      const isLocked = roundData.status !== "open" || estNow >= roundData.lock_at;

      document.getElementById("round-info").textContent =
        "Ronda #" + roundData.round_number + " · " + (isLocked ? "BLOQUEADA" : "ABIERTA") + " · Cierre en " + secsLeft + "s";

      if (isLocked) {
        badge.textContent = "🔒 Bloqueada (10s)";
        badge.className = "badge locked";
        btn.disabled = true;
      } else {
        badge.textContent = "● Apuestas Abiertas";
        badge.className = "badge";
        btn.disabled = false;
      }
    }

    document.getElementById("btn-place-bet").onclick = async () => {
      const fb = document.getElementById("bet-feedback");
      const amount = Number(document.getElementById("bet-amount").value);
      fb.textContent = "Enviando apuesta...";
      try {
        const res = await fetch("/api/bet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData, pool: currentPool, selection: currentSelection, amount })
        });
        const data = await res.json();
        if (!data.ok) {
          fb.style.color = "#fca5a5";
          fb.textContent = data.error || "No se pudo apostar";
          return;
        }
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.balance).toFixed(2);
        fb.style.color = "#86efac";
        fb.textContent = "Apuesta registrada: " + data.pool + " → " + data.selection + " (" + Number(data.amount).toFixed(2) + ")";
        await refreshState();
      } catch {
        fb.style.color = "#fca5a5";
        fb.textContent = "Error de red";
      }
    };

    document.getElementById("btn-deposit").onclick = async () => {
      const fb = document.getElementById("wallet-feedback");
      const amount = Number(document.getElementById("dep-amount").value);
      const tx_reference = document.getElementById("dep-ref").value.trim();
      fb.textContent = "Enviando depósito...";
      try {
        const res = await fetch("/api/wallet/deposit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData, amount, method: "USDT BEP20", tx_reference })
        });
        const data = await res.json();
        if (!data.ok) {
          fb.style.color = "#fca5a5";
          fb.textContent = data.error || "Error al depositar";
          return;
        }
        fb.style.color = "#86efac";
        fb.textContent = "Depósito USDT BEP20 enviado (" + data.deposit_id + "). Pendiente de aprobación.";
        document.getElementById("dep-ref").value = "";
        await refreshState();
      } catch {
        fb.style.color = "#fca5a5";
        fb.textContent = "Error de red";
      }
    };

    document.getElementById("btn-withdraw").onclick = async () => {
      const fb = document.getElementById("wallet-feedback");
      const amount = Number(document.getElementById("wdr-amount").value);
      const destination = document.getElementById("wdr-dest").value.trim();
      fb.textContent = "Enviando retiro...";
      try {
        const res = await fetch("/api/wallet/withdraw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData, amount, method: "USDT BEP20", destination })
        });
        const data = await res.json();
        if (!data.ok) {
          fb.style.color = "#fca5a5";
          fb.textContent = data.error || "Error al retirar";
          return;
        }
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.balance).toFixed(2);
        fb.style.color = "#86efac";
        fb.textContent = "Retiro USDT BEP20 solicitado (" + data.withdrawal_id + ").";
        document.getElementById("wdr-dest").value = "";
        await refreshState();
      } catch {
        fb.style.color = "#fca5a5";
        fb.textContent = "Error de red";
      }
    };

    renderOptions();
    refreshState();
    setInterval(updateClock, 1000);
    setInterval(refreshState, 8000);
  </script>
</body>
</html>`;
}
