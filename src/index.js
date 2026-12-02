const ROUND_DURATION_MS = 180_000; // 3 minutos
const LOCK_BEFORE_MS = 10_000;     // 10 segundos antes del cierre

const L1_RATE = 0.015;          // 1.5% Nivel 1
const L2_RATE = 0.01;           // 1.0% Nivel 2
const HOUSE_MIN_MARGIN = 0.025; // 2.5% margen mínimo garantizado de la casa
const BET_MULTIPLIER = 1.9;     // 190%

const POOL_OPTIONS = {
  color: ["red", "blue"],
  size: ["small", "big"],
};

// --- CACHÉ CORTA PARA ESTADO PÚBLICO (/api/state) ---
const PUBLIC_STATE_CACHE_TTL_MS = 1800;
let publicStateCache = {
  expiresAt: 0,
  payload: null,
};

async function getCachedPublicState(loadFreshPublicState) {
  const now = Date.now();
  if (publicStateCache.payload && now < publicStateCache.expiresAt) {
    return publicStateCache.payload;
  }

  const fresh = await loadFreshPublicState();
  publicStateCache = {
    expiresAt: Date.now() + PUBLIC_STATE_CACHE_TTL_MS,
    payload: fresh,
  };
  return fresh;
}
const USER_META_CACHE_TTL_MS = 2500;
const userMetaCache = new Map();

function getCachedUserMeta(cacheKey, ttlMs, loader) {
  const now = Date.now();
  const hit = userMetaCache.get(cacheKey);
  if (hit && now < hit.expiresAt) {
    return Promise.resolve(hit.value);
  }
  return Promise.resolve(loader()).then((value) => {
    if (userMetaCache.size > 2000) {
      userMetaCache.clear();
    }
    userMetaCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
    return value;
  });
}

const VALID_SELECTIONS = {
  color: new Set(POOL_OPTIONS.color),
  size: new Set(POOL_OPTIONS.size),
};

const MIN_BET_AMOUNT = 0.1;
const MIN_DEPOSIT_AMOUNT = 1.0;
const MIN_WITHDRAW_AMOUNT = 5.0;
const MAX_WITHDRAW_AMOUNT = 50.0;
const DAILY_WITHDRAW_LIMIT_24H = 150.0;
const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

// Conteo de rondas desde cero (1, 2...)
const START_ROUND_NUMBER = 1;
const ROUND_RESET_AFTER = 240; // Ronda 241 -> #1, 242 -> #2...

function formatDisplayRoundNumber(rawRoundNumber) {
  const n = Number(rawRoundNumber) || 0;
  return n > ROUND_RESET_AFTER ? n - ROUND_RESET_AFTER : n;
}

// Margen de seguridad de gas en BNB (wallet caliente) y envío diario a wallet fría
const COLD_WALLET_ADDRESS = "0xcFcbcD6F2101B065397781FAb4AfCe7A3e46CEB3";
const DEFAULT_DEPOSIT_ADDRESS = "0x55F366C92f3fbE564eB9262150EF6eedbD18FEd3";
const MIN_BNB_GAS_BUFFER = 0.002;
const DAILY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

const WALLET_METHOD = "USDT BEP20";
const DEFAULT_BSC_RPC = "https://bsc-dataseed.binance.org";
const DEFAULT_USDT_BEP20_CONTRACT = "0x55d398326f99059fF775485246999027B3197955";
const USDT_DECIMALS = 18;
const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const ADMIN_TELEGRAM_IDS = new Set([6985217869]);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && (url.pathname === "/app" || url.pathname === "/app/")) {
      return new Response(renderMiniAppHtml(env), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

      if (request.method === "GET" && url.pathname === "/api/state") {
      const now = Date.now();
      let round = await getActiveRound(env.DB_BETS);
      if (!round) {
        round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
      }

      if (
        round &&
        now >= round.settle_at &&
        round.status !== "settled" &&
        round.status !== "settling"
      ) {
        ctx.waitUntil(processRoundLifecycle(env, false));
      } else if (
        round &&
        now >= round.lock_at &&
        round.status === "open"
      ) {
        ctx.waitUntil(
          env.DB_BETS.prepare(
            `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
          )
            .bind(round.round_id)
            .run()
        );
      }

      const liteMode = url.searchParams.get("lite") === "1";

       const publicData = await getCachedPublicState(async () => {
        const [totals, recentRows] = await Promise.all([
          getRoundPoolTotals(env.DB_BETS, round.round_id),
          env.DB_HISTORY.prepare(
            `SELECT round_number, winning_number, winning_size, winning_color, total_volume, settled_at
             FROM round_history ORDER BY round_number DESC LIMIT 10`
          ).all(),
        ]);
        return {
          roundId: round.round_id,
          poolTotals: totals,
          recent: recentRows.results || [],
        };
      });

      const poolTotals =
        publicData.roundId === round.round_id
          ? publicData.poolTotals
          : await getRoundPoolTotals(env.DB_BETS, round.round_id);
      const recentResults = publicData.recent;

       let userState = null;
      let lastRoundSummary = null;
      const initDataHeader = request.headers.get("X-Telegram-Init-Data");
      if (initDataHeader && env.BOT_TOKEN) {
        const verified = await verifyTelegramInitData(initDataHeader, env.BOT_TOKEN);
        if (verified?.user?.id) {
          const uid = verified.user.id;
                  const lastSettledRound = await getCachedUserMeta(
          "last_settled_round",
          1500,
          async () =>
            await env.DB_BETS.prepare(
              `SELECT round_id, round_number, winning_number, winning_color, winning_size, settled_at
               FROM rounds WHERE status = 'settled' ORDER BY round_number DESC LIMIT 1`
            ).first()
        );

        if (lastSettledRound) {
          lastRoundSummary = await getCachedUserMeta(
            `lrs:${uid}:${lastSettledRound.round_id}`,
            5000,
            async () => {
              const [wonRow, refRow] = await Promise.all([
                env.DB_BETS.prepare(
                  `SELECT COALESCE(ROUND(SUM(payout_amount), 2), 0) AS won_sum
                   FROM bets WHERE round_id = ? AND telegram_id = ? AND status = 'won'`
                )
                  .bind(lastSettledRound.round_id, uid)
                  .first(),
                env.DB_LEDGER.prepare(
                  `SELECT COALESCE(ROUND(SUM(amount), 4), 0) AS ref_sum
                   FROM ledger_entries WHERE telegram_id = ? AND type = 'referral_commission' AND reference_id = ?`
                )
                  .bind(uid, lastSettledRound.round_id)
                  .first(),
              ]);

              const wonAmount = round2(wonRow?.won_sum || 0);
              const refAmount = round4(refRow?.ref_sum || 0);
              const prevBetsRes = await env.DB_BETS.prepare(
                `SELECT pool, selection, amount, status, payout_amount
                 FROM bets WHERE round_id = ? AND telegram_id = ?`
              )
                .bind(lastSettledRound.round_id, uid)
                .all();
      
               return {
                round_id: lastSettledRound.round_id,
                round_number: lastSettledRound.round_number,
                winning_number: lastSettledRound.winning_number,
                winning_color: lastSettledRound.winning_color,
                winning_size: lastSettledRound.winning_size,
                won_amount: wonAmount,
                ref_amount: refAmount,
                net_added: round4(wonAmount + refAmount),
                settled_at: lastSettledRound.settled_at,
                next_round_settle_at: round.settle_at,
                prev_bets: prevBetsRes.results || [],
              };
            }
          );
        }

            const u = await env.DB_CORE.prepare(
            `SELECT telegram_id, balance, locked_balance, referral_earnings, ref_l1_earnings, ref_l2_earnings
             FROM users WHERE telegram_id = ?`
          )
            .bind(uid)
            .first();

          if (u) {
            const [myBetsRes, refCounts] = await Promise.all([
              env.DB_BETS.prepare(
                `SELECT pool, selection, amount, status, payout_amount FROM bets WHERE round_id = ? AND telegram_id = ?`
              )
                .bind(round.round_id, uid)
                .all(),
              getCachedUserMeta(`refcnt:${uid}`, 10000, async () => {
                const [l1Row, l2Row] = await Promise.all([
                  env.DB_CORE.prepare(
                    `SELECT COUNT(*) AS cnt FROM users WHERE referrer_l1 = ?`
                  )
                    .bind(uid)
                    .first(),
                  env.DB_CORE.prepare(
                    `SELECT COUNT(*) AS cnt FROM users WHERE referrer_l2 = ?`
                  )
                    .bind(uid)
                    .first(),
                ]);
                return {
                  l1: Number(l1Row?.cnt || 0),
                  l2: Number(l2Row?.cnt || 0),
                };
              }),
            ]);
            const l1CountRow = { cnt: refCounts.l1 };
            const l2CountRow = { cnt: refCounts.l2 };

            let deposits = [];
            let withdrawals = [];
            const used24h = await getWithdrawn24h(env.DB_LEDGER, uid, now);

            if (!liteMode) {
              const [myDeposits, myWithdrawals] = await Promise.all([
                env.DB_LEDGER.prepare(
                  `SELECT deposit_id, amount, method, tx_reference, status, created_at FROM deposits WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 15`
                )
                  .bind(uid)
                  .all(),
                env.DB_LEDGER.prepare(
                  `SELECT withdrawal_id, amount, method, destination, tx_hash, status, created_at FROM withdrawals WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 15`
                )
                  .bind(uid)
                  .all(),
              ]);
              deposits = myDeposits.results || [];
              withdrawals = myWithdrawals.results || [];
            }

            const l1Earnings = round4(u.ref_l1_earnings);
            const l2Earnings = round4(u.ref_l2_earnings);
            const totalRefEarnings = round4(u.referral_earnings);
            const formattedLastRoundSummary = lastRoundSummary
              ? {
                  ...lastRoundSummary,
                  round_number: formatDisplayRoundNumber(lastRoundSummary.round_number),
                }
              : null;

            userState = {
              telegram_id: u.telegram_id,
              balance: round2(u.balance),
              locked_balance: round2(u.locked_balance),
              referral_earnings: totalRefEarnings,
              referrals: {
                l1_count: Number(l1CountRow?.cnt || 0),
                l2_count: Number(l2CountRow?.cnt || 0),
                l1_earnings: l1Earnings,
                l2_earnings: l2Earnings,
                total_earnings: totalRefEarnings,
              },
               last_round_summary: formattedLastRoundSummary,

              withdrawn_24h: round2(used24h),
              remaining_24h: round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - used24h)),
              deposit_address: liteMode ? undefined : getDepositAddress(env),
              round_bets: myBetsRes.results || [],
              deposits,
              withdrawals,
            };
          }
        }
      }

      const displayRound = {
        ...round,
        round_number: formatDisplayRoundNumber(round.round_number),
      };

      const formattedRecent = recentResults.map((r) => ({
        ...r,
        round_number: formatDisplayRoundNumber(r.round_number),
      }));

      return jsonResponse({
        ok: true,
        server_time: now,
        round: displayRound,
        pool_totals: poolTotals,
        recent: formattedRecent,
        user: userState,
      });
    }

    if (request.method === "POST" && url.pathname === "/api/bet") {
      return await handlePlaceBet(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/wallet/deposit") {
      return await handleAutoDeposit(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/wallet/withdraw") {
      return await handleAutoWithdraw(request, env);
    }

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

    if (request.method === "POST" && url.pathname === "/api/admin/tick") {
      const secret = request.headers.get("X-Admin-Secret");
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const result = await processRoundLifecycle(env, false);
      return jsonResponse({ ok: true, result });
    }

    if (request.method === "POST" && url.pathname === "/api/admin/test-channel") {
      const secret = request.headers.get("X-Admin-Secret");
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const diag = await sendChannelMessageWithDiag(
        env.BOT_TOKEN,
        getChannelTarget(env),
        `🧪 <b>Prueba de Canal — Carambola Pool</b>\n\nConexión verificada en <b>${escapeHtml(WALLET_METHOD)}</b>.`
      );
      return jsonResponse({ ok: diag.ok, diag });
    }

    return new Response("Not Found", { status: 404 });
  },

        async scheduled(event, env, ctx) {
      ctx.waitUntil(
        (async () => {
          await processRoundLifecycle(env, true);
          const dailySweepCron = env.DAILY_SWEEP_CRON || "0 20 * * *";
          if (event?.cron === dailySweepCron) {
            await maybeSweepDailyHouseProfit(env);
          }
        })()
      );
    },
  };

/* ==================== RESOLUCIÓN DE BINDINGS ==================== */

function getDepositAddress(env) {
  const addr = String(env.BEP20_DEPOSIT_ADDRESS || "").trim();
  return /^0x[a-fA-F0-9]{40}$/.test(addr) ? addr : DEFAULT_DEPOSIT_ADDRESS;
}

function getChannelTarget(env) {
  // Soporta binding o variable RESULTS_CHANNEL (username @canal o chat_id numérico -100...)
  const raw = env.RESULTS_CHANNEL ?? env.CHANNEL_ID ?? "@CarambolaPool_Oficial";
  return typeof raw === "string" ? raw.trim() : String(raw);
}

/* ==================== GANANCIA DE LA CASA Y ENVÍO DIARIO A WALLET FRÍA ==================== */

async function ensureHouseWithdrawalsTable(env) {
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_withdrawals (
      withdrawal_id TEXT PRIMARY KEY,
      amount REAL NOT NULL,
      destination TEXT NOT NULL,
      tx_hash TEXT,
      source TEXT NOT NULL DEFAULT 'manual',
      note TEXT,
      created_at INTEGER NOT NULL
    )`
  ).run();
}

async function getHouseProfitSummary(env) {
  await ensureHouseWithdrawalsTable(env);

  const earnedRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(house_commission), 2), 0) AS total_earned FROM round_history`
  ).first();

  const withdrawnRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(amount), 4), 0) AS total_withdrawn FROM house_withdrawals`
  ).first();

  const usersBalRow = await env.DB_CORE.prepare(
    `SELECT COALESCE(ROUND(SUM(balance), 2), 0) AS users_balance FROM users`
  ).first();

  const lastAutoRow = await env.DB_HISTORY.prepare(
    `SELECT MAX(created_at) AS last_auto_at FROM house_withdrawals WHERE source = 'auto_daily'`
  ).first();

  const totalEarned = round2(earnedRow?.total_earned || 0);
  const totalWithdrawn = round4(withdrawnRow?.total_withdrawn || 0);
  const availableProfit = round4(Math.max(0, totalEarned - totalWithdrawn));
  const usersBalance = round2(usersBalRow?.users_balance || 0);
  const lastAutoAt = Number(lastAutoRow?.last_auto_at || 0);

  return {
    totalEarned,
    totalWithdrawn,
    availableProfit,
    usersBalance,
    lastAutoAt,
  };
}

async function getHotWalletBnbBalance(env) {
  if (!env.BEP20_HOT_PRIVATE_KEY) return null;
  const cleanKey = String(env.BEP20_HOT_PRIVATE_KEY).trim().replace(/^0x/i, "");
  if (!/^[a-fA-F0-9]{64}$/.test(cleanKey)) return null;
  const privBigInt = BigInt("0x" + cleanKey);
  if (privBigInt <= 0n || privBigInt >= SECP_N) return null;
  const fromAddr = getAddressFromPrivateKey(privBigInt);
  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const balHex = await bscRpc(rpcUrl, "eth_getBalance", [fromAddr, "latest"]);
  if (typeof balHex !== "string" || !/^0x[0-9a-fA-F]+$/.test(balHex.trim())) {
    return null;
  }
  const wei = BigInt(balHex.trim());
  return Number(wei) / 1e18;
}

async function getHotWalletUsdtBalance(env) {
  if (!env.BEP20_HOT_PRIVATE_KEY) return null;
  const cleanKey = env.BEP20_HOT_PRIVATE_KEY.trim().replace(/^0x/, "");
  if (!/^[a-fA-F0-9]{64}$/.test(cleanKey)) return null;
  const privBigInt = BigInt("0x" + cleanKey);
  if (privBigInt <= 0n || privBigInt >= SECP_N) return null;

  const fromAddr = getAddressFromPrivateKey(privBigInt);
  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;

  // Selector balanceOf(address): 0x70a08231 + dirección padded a 64 hex chars
  const addrPadded = fromAddr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const dataHex = "0x70a08231" + addrPadded;

  const rawHex = await bscRpc(rpcUrl, "eth_call", [
    { to: contractAddr, data: dataHex },
    "latest",
  ]);

  if (!rawHex || rawHex === "0x") return 0;
  const wei = BigInt(rawHex);
  return round2(weiToDecimalString(wei, USDT_DECIMALS));
}
async function maybeSweepDailyHouseProfit(env) {
  await ensureHouseWithdrawalsTable(env);
  const now = Date.now();
  const summary = await getHouseProfitSummary(env);

  if (summary.lastAutoAt > 0 && now - summary.lastAutoAt < DAILY_SWEEP_INTERVAL_MS) {
    return;
  }

  if (summary.availableProfit <= 0) {
    return;
  }

  if (!env.BEP20_HOT_PRIVATE_KEY) {
    return;
  }

  const coldDest = String(env.COLD_WALLET_ADDRESS || COLD_WALLET_ADDRESS).trim();
  const bnbBal = await getHotWalletBnbBalance(env);

    if (bnbBal === null || bnbBal < MIN_BNB_GAS_BUFFER) {
    await notifyAdmins(env.BOT_TOKEN, {
      text:
        `⛽ <b>Aviso de Gas (BNB)</b>\n\n` +
        `La wallet caliente tiene <b>${bnbBal !== null ? bnbBal.toFixed(6) + " BNB" : "saldo no disponible"}</b> (margen mínimo: <b>${MIN_BNB_GAS_BUFFER} BNB</b>).\n` +
        `Ganancia pendiente de envío: <b>${summary.availableProfit.toFixed(2)} ${escapeHtml(WALLET_METHOD)}</b>.\n` +
        `Recarga BNB para completar el envío diario a <code>${escapeHtml(coldDest)}</code>.`,
      parse_mode: "HTML",
    });
    return;
  }

    const hotUsdtBal = await getHotWalletUsdtBalance(env);
  if (hotUsdtBal === null || hotUsdtBal <= 0) {
    await notifyAdmins(env.BOT_TOKEN, {
      text:
        `⚠️ <b>Envío Diario Omitido — Sin USDT en Wallet Caliente</b>\n\n` +
        `Ganancia registrada disponible: <b>${summary.availableProfit.toFixed(2)} ${escapeHtml(WALLET_METHOD)}</b>.\n` +
        `Saldo real en wallet caliente: <b>${hotUsdtBal !== null ? hotUsdtBal.toFixed(2) : "0.00"} ${escapeHtml(WALLET_METHOD)}</b>.`,
      parse_mode: "HTML",
    });
    return;
  }

  const amountToSend = round2(Math.min(summary.availableProfit, hotUsdtBal));
  if (amountToSend <= 0) return;

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;
  const tokenWei = decimalToWeiBigInt(amountToSend.toFixed(2), USDT_DECIMALS);

  try {
    const txHash = await sendBep20TokenTransfer({
      rpcUrl,
      privateKeyHex: env.BEP20_HOT_PRIVATE_KEY,
      tokenContract: contractAddr,
      toAddress: coldDest,
      amountWei: tokenWei,
    });

    const id = `HW_AUTO_${now}_${crypto.randomUUID().slice(0, 6)}`;
    await env.DB_HISTORY.prepare(
      `INSERT INTO house_withdrawals (withdrawal_id, amount, destination, tx_hash, source, note, created_at)
       VALUES (?, ?, ?, ?, 'auto_daily', 'Envío diario automático ganancia casa', ?)`
    )
      .bind(id, amountToSend, coldDest, txHash, now)
      .run();

    const updated = await getHouseProfitSummary(env);
    await notifyAdmins(env.BOT_TOKEN, {
      text:
        `💰 <b>Envío Diario a Wallet Fría Completado</b>\n\n` +
        `📤 Enviado: <b>${amountToSend.toFixed(2)} ${escapeHtml(WALLET_METHOD)}</b>\n` +
        `❄️ Wallet fría: <code>${escapeHtml(coldDest)}</code>\n` +
        `🔗 HASH: <code>${escapeHtml(txHash)}</code>\n` +
        `⛽ BNB en caliente: <b>${bnbBal !== null ? bnbBal.toFixed(6) : "N/D"} BNB</b>\n` +
        `✅ Restante disponible: <b>${updated.availableProfit.toFixed(2)}</b>`,
      parse_mode: "HTML",
    });
  } catch (err) {
    await notifyAdmins(env.BOT_TOKEN, {
      text:
        `⚠️ <b>Error en Envío Diario a Wallet Fría</b>\n\n` +
        `Monto intentado: <b>${amountToSend.toFixed(2)} ${escapeHtml(WALLET_METHOD)}</b>\n` +
        `Motivo: <code>${escapeHtml(err?.message || "Error RPC")}</code>`,
      parse_mode: "HTML",
    });
  }
}

async function sweepHouseProfitToColdWallet(env, source = "auto") {
  const summary = await getHouseProfitSummary(env);
  const destination = String(env.COLD_WALLET_ADDRESS || COLD_WALLET_ADDRESS).trim();

  if (!Number.isFinite(summary.availableProfit) || summary.availableProfit <= 0) {
    return { ok: false, skipped: true, reason: "No hay ganancia disponible para mover." };
  }

  const hotUsdtBal = await getHotWalletUsdtBalance(env);
  if (hotUsdtBal === null || hotUsdtBal <= 0) {
    return {
      ok: false,
      skipped: true,
      reason: "La wallet caliente no tiene saldo USDT disponible en este momento.",
    };
  }

  const amount = round2(Math.min(summary.availableProfit, hotUsdtBal));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, skipped: true, reason: "No hay ganancia disponible para mover." };
  }

  if (!/^0x[a-fA-F0-9]{40}$/.test(destination)) {
    throw new Error("Dirección de wallet fría BEP20 inválida");
  }

  if (!env.BEP20_HOT_PRIVATE_KEY) {
    throw new Error("BEP20_HOT_PRIVATE_KEY no configurada en el servidor");
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;
  const tokenWei = decimalToWeiBigInt(amount.toFixed(2), USDT_DECIMALS);

  const txHash = await sendBep20TokenTransfer({
    rpcUrl,
    privateKeyHex: env.BEP20_HOT_PRIVATE_KEY,
    tokenContract: contractAddr,
    toAddress: destination,
    amountWei: tokenWei,
  });

  const now = Date.now();
  const id = `HW_${source === "admin_cmd" ? "CMD" : "CRON"}_${now}_${crypto.randomUUID().slice(0, 6)}`;

  await env.DB_HISTORY.prepare(
    `INSERT INTO house_withdrawals (withdrawal_id, amount, destination, tx_hash, source, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id,
      amount,
      destination,
      txHash,
      source,
      source === "admin_cmd"
        ? "Retiro de ganancia ejecutado con /retiro"
        : "Barrido automático programado de ganancia",
      now
    )
    .run();

  const updated = await getHouseProfitSummary(env);

  return {
    ok: true,
    withdrawal_id: id,
    amount,
    destination,
    tx_hash: txHash,
    available_after: round2(updated.availableProfit),
    total_withdrawn_after: round2(updated.totalWithdrawn),
  };
}

async function handleAdminHouseCommand(chatId, senderId, text, env) {
  if (!ADMIN_TELEGRAM_IDS.has(Number(senderId))) {
    return false;
  }

  const trimmed = String(text || "").trim();
  const lower = trimmed.toLowerCase();

      if (lower === "/casa") {
    const s = await getHouseProfitSummary(env);
    const bnbBal = await getHotWalletBnbBalance(env);
    const coldDest = String(env.COLD_WALLET_ADDRESS || COLD_WALLET_ADDRESS).trim();
    const testAddr = getAddressFromPrivateKey(1n);
    const emptyHash = bytesToHex(keccak256(new Uint8Array(0)), false);
    let hotAddr = "No configurada";
    let keyLen = 0;
    if (env.BEP20_HOT_PRIVATE_KEY) {
      const ck = String(env.BEP20_HOT_PRIVATE_KEY).trim().replace(/^0x/i, "");
      keyLen = ck.length;
      if (/^[a-fA-F0-9]{64}$/.test(ck)) {
        const pk = BigInt("0x" + ck);
        if (pk > 0n && pk < SECP_N) hotAddr = getAddressFromPrivateKey(pk);
      }
    }

    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: [
        "💰 <b>Panel de Ganancias — Carambola Pool</b>",
        "",
        `📈 Ganancia generada: <b>${s.totalEarned.toFixed(2)}</b>`,
        `📤 Ya retirado / enviado: <b>${s.totalWithdrawn.toFixed(2)}</b>`,
        `✅ Disponible para retirar: <b>${s.availableProfit.toFixed(2)}</b>`,
        `👥 Saldo total de usuarios: <b>${s.usersBalance.toFixed(2)}</b>`,
        `🔥 Wallet caliente: <code>${escapeHtml(hotAddr)}</code>`,
        `🧪 Test 1n: <code>${escapeHtml(testAddr)}</code> (len=${keyLen})`,
        `🧬 Empty k256: <code>${escapeHtml(emptyHash)}</code>`,
        `⛽ Gas en wallet caliente: <b>${bnbBal !== null ? bnbBal.toFixed(8) + " BNB" : "Error/No disponible"}</b>`,
        `❄️ Wallet fría: <code>${escapeHtml(coldDest)}</code>`,
        "",
        "Mover ganancia ahora a wallet fría: <code>/retiro</code>",
      ].join("\n"),
      parse_mode: "HTML",
    });
    return true;
  }

  if (lower === "/retiro") {
    try {
      const res = await sweepHouseProfitToColdWallet(env, "admin_cmd");

       if (!res.ok && res.skipped) {
        const s = await getHouseProfitSummary(env);
        await sendTelegramMessage(env.BOT_TOKEN, {
          chat_id: chatId,
          text:
            `ℹ️ <b>Envío a wallet fría omitido</b>\n\n` +
            `Ganancia registrada disponible: <b>${s.availableProfit.toFixed(2)}</b>\n` +
            `Motivo: <code>${escapeHtml(res.reason || "Sin saldo USDT en wallet caliente")}</code>`,
          parse_mode: "HTML",
        });
        return true;
      }

      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: chatId,
        text: [
          "✅ <b>Ganancia enviada a la wallet fría</b>",
          "",
          `📤 Monto enviado: <b>${res.amount.toFixed(2)} ${escapeHtml(WALLET_METHOD)}</b>`,
          `❄️ Wallet fría: <code>${escapeHtml(res.destination)}</code>`,
          `🔗 HASH: <code>${escapeHtml(res.tx_hash)}</code>`,
          `📊 Total retirado acumulado: <b>${res.total_withdrawn_after.toFixed(2)}</b>`,
          `✅ Ganancia restante disponible: <b>${res.available_after.toFixed(2)}</b>`,
        ].join("\n"),
        parse_mode: "HTML",
      });
    } catch (err) {
      await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: chatId,
        text: `❌ Error al mover ganancias a la wallet fría: <code>${escapeHtml(err?.message || "fallo RPC")}</code>`,
        parse_mode: "HTML",
      });
    }
    return true;
  }

  return false;
}

async function deleteIncomingMessageQuietly(botToken, chatId, messageId) {
  if (!botToken || !chatId || !messageId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
  } catch {}
}

function sanitizeDisplayName(rawName) {
  const cleaned = String(rawName ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim();
  return cleaned || "Jugador";
}

async function handleTelegramUpdate(update, env) {
  const msg = update?.message;
  if (!msg || !msg.from) return;

  const chatId = msg.chat?.id;
  const user = msg.from;
  const telegramId = Number(user.id);
  if (!chatId || !telegramId) return;

  const isAdmin = ADMIN_TELEGRAM_IDS.has(telegramId);
  const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
  const lowerText = rawText.toLowerCase();
  const isStartCommand = lowerText === "/start" || lowerText.startsWith("/start ");
  const isAllowedAdminCommand =
    isAdmin && (isStartCommand || lowerText === "/casa" || lowerText === "/retiro");

  // Borrar cualquier mensaje entrante para mantener limpio el chat del bot
  await deleteIncomingMessageQuietly(env.BOT_TOKEN, chatId, msg.message_id);

  // Bloquear cualquier cosa que no sea /start para usuarios,
  // y cualquier cosa distinta a /start, /casa o /retiro para administradores
  if (!rawText || (!isAdmin && !isStartCommand) || (isAdmin && !isAllowedAdminCommand)) {
    return;
  }

  if (isAdmin && (lowerText === "/casa" || lowerText === "/retiro")) {
    await handleAdminHouseCommand(chatId, telegramId, lowerText, env);
    return;
  }

  const username = typeof user.username === "string" && user.username.trim() ? user.username.trim() : null;
  const firstName = sanitizeDisplayName(user.first_name);

  const parts = rawText.split(/\s+/);
  let refL1 = null;
  if (parts.length > 1) {
    const rawRef = parts[1].replace(/^ref_/i, "");
    const candidate = Number(rawRef);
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
      if (Number(row.telegram_id) === telegramId) existingUser = row;
      if (Number(row.telegram_id) === refL1) refL2 = row.referrer_l1 || null;
    }

    const l1Exists = (rows.results || []).some((r) => Number(r.telegram_id) === refL1);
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
  } else {
    await env.DB_CORE.prepare(
      `UPDATE users SET username = COALESCE(?, username), first_name = ?, updated_at = ?
       WHERE telegram_id = ?`
    )
      .bind(username, firstName, now, telegramId)
      .run();
  }

  const resultsChannel = getChannelTarget(env);
  const welcomeText =
    `©️ <b>Carambola Pool</b> · ¡Bienvenido ${escapeHtml(firstName)}!\n\n` +
    `🔐 Cada ronda se resuelve mediante mecanismos de aleatoriedad y criptografía.\n\n` +
    `⚡️ La tasa fija es de <b>1.9x</b> porque el <b>0.10x</b> restante está destinado a las comisiones de referidos.\n\n` +
    `💡 Juega siempre con responsabilidad y solo arriesga lo que estés dispuesto a perder.`;

  await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text: welcomeText,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          { text: "🌐 Canal oficial", url: `https://t.me/${String(resultsChannel).replace(/^@/, "")}` },
          { text: "💬 Chat oficial", url: "https://t.me/CarambolaPool_Chat" },
        ],
      ],
    },
  });
}
 
/* ==================== TOTALES POR OPCIÓN EN RONDA ==================== */

async function getRoundPoolTotals(dbBets, roundId) {
  const totals = {
    color: { red: 0, blue: 0 },
    size: { small: 0, big: 0 },
  };
  if (!roundId) return totals;

  const rows = await dbBets.prepare(
    `SELECT pool, selection, ROUND(SUM(amount), 4) AS total_amt
     FROM bets WHERE round_id = ? AND status = 'pending'
     GROUP BY pool, selection`
  )
    .bind(roundId)
    .all();

  for (const r of rows.results || []) {
    if (totals[r.pool] && Object.prototype.hasOwnProperty.call(totals[r.pool], r.selection)) {
      totals[r.pool][r.selection] = round4(r.total_amt);
    }
  }
  return totals;
}

/* ==================== DEPÓSITOS Y RETIROS AUTOMÁTICOS (USDT BEP20) ==================== */

async function handleAutoDeposit(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Formato de solicitud inválido." }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  const verified = initData && env.BOT_TOKEN ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
  const telegramId = verified?.user?.id;
  if (!telegramId) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram inválida o expirada. Reabre la Mini App." }, 401);
  }

  const txHash = String(body?.tx_reference || body?.tx_hash || "").trim();
  if (!txHash) {
    return jsonResponse({ ok: false, error: "Ingresa el hash de la transacción (0x...)." }, 400);
  }
  if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    return jsonResponse(
      { ok: false, error: "Hash inválido: debe comenzar con 0x y tener 66 caracteres hexadecimales." },
      400
    );
  }

  const depositAddr = getDepositAddress(env).toLowerCase();

  const existingTx = await env.DB_LEDGER.prepare(
    `SELECT deposit_id, amount, status FROM deposits WHERE tx_reference = ?`
  )
    .bind(txHash)
    .first();
  if (existingTx) {
    return jsonResponse({ ok: false, error: "Este hash ya fue acreditado anteriormente." }, 409);
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = (env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT).toLowerCase();

  let receipt;
  try {
    receipt = await bscRpc(rpcUrl, "eth_getTransactionReceipt", [txHash]);
  } catch {
    return jsonResponse(
      { ok: false, error: "No se pudo consultar la red BSC en este momento. Intenta de nuevo." },
      502
    );
  }

  if (!receipt || receipt.status !== "0x1") {
    return jsonResponse(
      { ok: false, error: "Transacción no confirmada o fallida en la red BSC. Revisa el hash." },
      400
    );
  }

  let creditedWei = 0n;
  let sawAnyUsdtTransfer = false;
  for (const log of receipt.logs || []) {
    if (String(log.address || "").toLowerCase() !== contractAddr) continue;
    const topics = log.topics || [];
    if (!topics[0] || topics[0].toLowerCase() !== TRANSFER_TOPIC0) continue;
    if (!topics[2]) continue;
    sawAnyUsdtTransfer = true;
    const toAddr = "0x" + topics[2].slice(-40).toLowerCase();
    if (toAddr === depositAddr) {
      creditedWei += BigInt(log.data || "0x0");
    }
  }

  const amount = round2(weiToDecimalString(creditedWei, USDT_DECIMALS));
  if (!Number.isFinite(amount) || amount <= 0) {
    return jsonResponse(
      {
        ok: false,
        error: sawAnyUsdtTransfer
          ? "Este hash no envió USDT BEP20 a la wallet de depósito de Carambola Pool."
          : "No se encontró transferencia de USDT BEP20 hacia la wallet de depósito en este hash.",
      },
      400
    );
  }

  if (amount < MIN_DEPOSIT_AMOUNT) {
    return jsonResponse(
      {
        ok: false,
        error: `El monto recibido (${amount.toFixed(2)} ${WALLET_METHOD}) es menor al mínimo de ${MIN_DEPOSIT_AMOUNT.toFixed(2)} ${WALLET_METHOD}.`,
      },
      400
    );
  }

  const now = Date.now();
  const depositId = `DEP_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  const insRes = await env.DB_LEDGER.prepare(
    `INSERT OR IGNORE INTO deposits (deposit_id, telegram_id, amount, method, tx_reference, status, created_at, processed_at)
     VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`
  )
    .bind(depositId, telegramId, amount, WALLET_METHOD, txHash, now, now)
    .run();

  if ((insRes?.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: "Este hash ya fue acreditado anteriormente." }, 409);
  }

    await env.DB_CORE.prepare(
    `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
  )
    .bind(amount, now, telegramId)
    .run();

  const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
    .bind(telegramId)
    .first();
  const balAfter = round2(u?.balance ?? amount);

  await env.DB_LEDGER.prepare(
    `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
     VALUES (?, ?, 'deposit', ?, ?, ?, ?, ?)`
  )
    .bind(
      `DEP_${depositId}`,
      telegramId,
      amount,
      balAfter,
      depositId,
      `Depósito automático ${WALLET_METHOD} (${txHash.slice(0, 12)}...)`,
      now
    )
    .run();

  return jsonResponse({
    ok: true,
    deposit_id: depositId,
    amount,
    method: WALLET_METHOD,
    tx_hash: txHash,
    status: "approved",
    balance: balAfter,
  });
}

async function getWithdrawn24h(dbLedger, telegramId, now) {
  const cutoff = now - WINDOW_24H_MS;
  const row = await dbLedger.prepare(
    `SELECT ROUND(COALESCE(SUM(amount), 0), 2) AS total_24h
     FROM withdrawals
     WHERE telegram_id = ? AND status IN ('pending', 'approved', 'sent') AND created_at >= ?`
  )
    .bind(telegramId, cutoff)
    .first();
  return round2(row?.total_24h ?? 0);
}

async function handleAutoWithdraw(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Formato de solicitud inválido." }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  const verified = initData && env.BOT_TOKEN ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
  const telegramId = verified?.user?.id;
  if (!telegramId) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram inválida o expirada. Reabre la Mini App." }, 401);
  }

  const amount = round2(parseDecimal(body?.amount));
  const destination = String(body?.destination || "").trim();

  if (!Number.isFinite(amount) || amount <= 0) {
    return jsonResponse({ ok: false, error: "Ingresa un monto válido para retirar." }, 400);
  }
  if (amount < MIN_WITHDRAW_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `El retiro mínimo es de ${MIN_WITHDRAW_AMOUNT.toFixed(2)} ${WALLET_METHOD}.` },
      400
    );
  }
  if (amount > MAX_WITHDRAW_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `El retiro máximo por operación es de ${MAX_WITHDRAW_AMOUNT.toFixed(2)} ${WALLET_METHOD}.` },
      400
    );
  }
  if (!destination) {
    return jsonResponse({ ok: false, error: "Ingresa la wallet destino USDT BEP20 (0x...)." }, 400);
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(destination)) {
    return jsonResponse(
      { ok: false, error: "Wallet destino inválida: debe ser una dirección BEP20 (0x...) de 42 caracteres." },
      400
    );
  }
  if (destination.toLowerCase() === getDepositAddress(env).toLowerCase()) {
    return jsonResponse(
      { ok: false, error: "No puedes retirar hacia la wallet de depósito de Carambola Pool." },
      400
    );
  }
  if (!env.BEP20_HOT_PRIVATE_KEY) {
    return jsonResponse(
      { ok: false, error: "Retiros automáticos no disponibles temporalmente. Intenta más tarde." },
      500
    );
  }

  const now = Date.now();
  const withdrawalId = `WDR_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  // 0) Validar cupo 24h antes de debitar para evitar movimientos innecesarios en DB_CORE
  const usedBefore = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round2(usedBefore + amount) > DAILY_WITHDRAW_LIMIT_24H) {
    const rem = round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedBefore));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de ${DAILY_WITHDRAW_LIMIT_24H.toFixed(2)} ${WALLET_METHOD} (disponible hoy: ${rem.toFixed(2)}).`,
      },
      400
    );
  }

  // 1) Debitar saldo del usuario de forma atómica en DB_CORE
  const debitRes = await env.DB_CORE.prepare(
    `UPDATE users
     SET balance = ROUND(balance - ?, 4), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 4) >= ?`
  )
    .bind(amount, now, telegramId, amount)
    .run();

  if ((debitRes?.meta?.changes ?? 0) === 0) {
    const curUser = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const curBal = round2(curUser?.balance ?? 0);
    return jsonResponse(
      { ok: false, error: `Saldo insuficiente para retirar (disponible: ${curBal.toFixed(2)} ${WALLET_METHOD}).` },
      400
    );
  }

  // 2) Reservar cupo en withdrawals con estado 'pending' para bloquear carreras en 24h
  const usedAtInsert = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round2(usedAtInsert + amount) > DAILY_WITHDRAW_LIMIT_24H) {
    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, Date.now(), telegramId)
      .run();
    const rem = round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAtInsert));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de ${DAILY_WITHDRAW_LIMIT_24H.toFixed(2)} ${WALLET_METHOD} (disponible hoy: ${rem.toFixed(2)}).`,
      },
      400
    );
  }

  await env.DB_LEDGER.prepare(
    `INSERT INTO withdrawals (withdrawal_id, telegram_id, amount, method, destination, tx_hash, status, created_at, processed_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, NULL)`
  )
    .bind(withdrawalId, telegramId, amount, WALLET_METHOD, destination, now)
    .run();

    const usedAfterInsert = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round2(usedAfterInsert) > DAILY_WITHDRAW_LIMIT_24H) {
    await env.DB_LEDGER.prepare(`DELETE FROM withdrawals WHERE withdrawal_id = ?`)
      .bind(withdrawalId)
      .run();
    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, Date.now(), telegramId)
      .run();
    const rem = round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - Math.max(0, usedAfterInsert - amount)));
    return jsonResponse(
      {
        ok: false,
        error: `Límite diario alcanzado por otra solicitud en curso (disponible hoy: ${rem.toFixed(2)} ${WALLET_METHOD}).`,
      },
      409
    );
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;
  const tokenWei = decimalToWeiBigInt(amount.toFixed(2), USDT_DECIMALS);

    let expectedTxHash = null;

  try {
    const signed = await buildSignedBep20Transfer({
      rpcUrl,
      privateKeyHex: env.BEP20_HOT_PRIVATE_KEY,
      tokenContract: contractAddr,
      toAddress: destination,
      amountWei: tokenWei,
    });
    expectedTxHash = signed.txHash;

    const sentHash = await bscRpc(rpcUrl, "eth_sendRawTransaction", [signed.rawTxHex]);
    const finalHash = sentHash || expectedTxHash;

    const settledAt = Date.now();
    const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const balAfter = round2(u?.balance ?? 0);

    await env.DB_LEDGER.batch([
      env.DB_LEDGER.prepare(
        `UPDATE withdrawals SET tx_hash = ?, status = 'sent', processed_at = ? WHERE withdrawal_id = ?`
      ).bind(finalHash, settledAt, withdrawalId),
      env.DB_LEDGER.prepare(
        `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
         VALUES (?, ?, 'withdrawal_sent', ?, ?, ?, ?, ?)`
      ).bind(
        `WS_${withdrawalId}`,
        telegramId,
        -amount,
        balAfter,
        withdrawalId,
        `Retiro automático ${WALLET_METHOD} (${finalHash.slice(0, 12)}...)`,
        settledAt
      ),
    ]);

    try {
      await publishUserWithdrawalToChannel(env, telegramId, amount, destination, finalHash);
    } catch {}

    return jsonResponse({
      ok: true,
      withdrawal_id: withdrawalId,
      amount,
      method: WALLET_METHOD,
      tx_hash: finalHash,
      status: "sent",
      balance: balAfter,
      remaining_24h: round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
    });
  } catch (err) {
    const errMsg = String(err?.message || "fallo RPC");

    // Comprobar si la tx ya entró a BSC pese al error o timeout del RPC
    if (expectedTxHash) {
      for (let i = 0; i < 2; i++) {
        try {
          const txOnChain = await bscRpc(rpcUrl, "eth_getTransactionByHash", [expectedTxHash]);
          if (txOnChain && txOnChain.hash) {
            const settledAt = Date.now();
            const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
              .bind(telegramId)
              .first();
            const balAfter = round2(u?.balance ?? 0);

            await env.DB_LEDGER.batch([
              env.DB_LEDGER.prepare(
                `UPDATE withdrawals SET tx_hash = ?, status = 'sent', processed_at = ? WHERE withdrawal_id = ?`
              ).bind(expectedTxHash, settledAt, withdrawalId),
              env.DB_LEDGER.prepare(
                `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
                 VALUES (?, ?, 'withdrawal_sent', ?, ?, ?, ?, ?)`
              ).bind(
                `WS_${withdrawalId}`,
                telegramId,
                -amount,
                balAfter,
                withdrawalId,
                `Retiro confirmado en cadena ${WALLET_METHOD} (${expectedTxHash.slice(0, 12)}...)`,
                settledAt
              ),
            ]);

            try {
              await publishUserWithdrawalToChannel(env, telegramId, amount, destination, expectedTxHash);
            } catch {}

            return jsonResponse({
              ok: true,
              withdrawal_id: withdrawalId,
              amount,
              method: WALLET_METHOD,
              tx_hash: expectedTxHash,
              status: "sent",
              balance: balAfter,
              remaining_24h: round2(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
            });
          }
        } catch {}
        if (i === 0) await sleep(1200);
      }
    }

    const refundedAt = Date.now();
    await env.DB_LEDGER.prepare(
      `UPDATE withdrawals SET status = 'failed', processed_at = ? WHERE withdrawal_id = ?`
    )
      .bind(refundedAt, withdrawalId)
      .run();

    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, refundedAt, telegramId)
      .run();

    const uAfterRefund = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const balRestored = round2(uAfterRefund?.balance ?? amount);

    await env.DB_LEDGER.prepare(
      `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
       VALUES (?, ?, 'withdrawal_refund', ?, ?, ?, ?, ?)`
    )
      .bind(
        `WR_${withdrawalId}`,
        telegramId,
        amount,
        balRestored,
        withdrawalId,
        `Reembolso por fallo en retiro ${WALLET_METHOD}`,
        refundedAt
      )
      .run();

    await notifyAdmins(env.BOT_TOKEN, {
      text: `⚠️ <b>Fallo en retiro automático</b> <code>${escapeHtml(withdrawalId)}</code> (User: <code>${escapeHtml(String(telegramId))}</code>, Monto: <b>${amount.toFixed(2)}</b>): <code>${escapeHtml(errMsg)}</code>`,
      parse_mode: "HTML",
    });

    return jsonResponse(
      { ok: false, error: "No se pudo completar el envío en la red BSC; tu saldo ha sido devuelto." },
      502
    );
  }
}

async function buildSignedBep20Transfer({ rpcUrl, privateKeyHex, tokenContract, toAddress, amountWei }) {
  const cleanKey = privateKeyHex.trim().replace(/^0x/, "");
  if (!/^[a-fA-F0-9]{64}$/.test(cleanKey)) {
    throw new Error("Clave privada BEP20 inválida");
  }
  const privBigInt = BigInt("0x" + cleanKey);
  if (privBigInt <= 0n || privBigInt >= SECP_N) {
    throw new Error("Clave privada fuera de rango");
  }

  const fromAddr = getAddressFromPrivateKey(privBigInt);
  const [chainIdHex, nonceHex, gasPriceHex] = await Promise.all([
    bscRpc(rpcUrl, "eth_chainId", []),
    bscRpc(rpcUrl, "eth_getTransactionCount", [fromAddr, "latest"]),
    bscRpc(rpcUrl, "eth_gasPrice", []),
  ]);

  const chainId = Number(BigInt(chainIdHex));
  const nonce = BigInt(nonceHex);
  const gasPrice = BigInt(gasPriceHex);
  const gasLimit = 65000n;
  const dataBytes = hexToBytes(encodeErc20TransferData(toAddress, amountWei));

  const unsignedFields = [
    bigIntToMinimalBytes(nonce),
    bigIntToMinimalBytes(gasPrice),
    bigIntToMinimalBytes(gasLimit),
    hexToBytes(tokenContract),
    bigIntToMinimalBytes(0n),
    dataBytes,
    bigIntToMinimalBytes(BigInt(chainId)),
    new Uint8Array(0),
    new Uint8Array(0),
  ];

  const signingDigest = keccak256(rlpEncodeItem(unsignedFields));
  const { r, s, v } = signDigestSecp256k1(signingDigest, privBigInt, chainId);

  const signedFields = [
    bigIntToMinimalBytes(nonce),
    bigIntToMinimalBytes(gasPrice),
    bigIntToMinimalBytes(gasLimit),
    hexToBytes(tokenContract),
    bigIntToMinimalBytes(0n),
    dataBytes,
    bigIntToMinimalBytes(v),
    bigIntToMinimalBytes(r),
    bigIntToMinimalBytes(s),
  ];

  const rawTxBytes = rlpEncodeItem(signedFields);
  const rawTxHex = bytesToHex(rawTxBytes, true);
  const txHash = bytesToHex(keccak256(rawTxBytes), true);
  return { rawTxHex, txHash };
}

/* ==================== FIRMA Y ENVÍO BEP20 EN BSC (SIN DEPENDENCIAS EXTERNAS) ==================== */

async function bscRpc(rpcUrl, method, params) {
  const candidates = [
    rpcUrl,
    DEFAULT_BSC_RPC,
    "https://bsc-dataseed1.binance.org",
    "https://bsc-dataseed2.binance.org",
  ].filter((u, idx, arr) => typeof u === "string" && u.trim().length > 0 && arr.indexOf(u) === idx);

  let lastError = null;

  for (const endpoint of candidates) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} desde ${endpoint}`);
      }
      const json = await res.json();
      if (json.error) {
        throw new Error(json.error.message || `RPC ${method} error`);
      }
      return json.result;
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error(`No se pudo completar ${method} en BSC`);
}

function weiToDecimalString(weiBigInt, decimals) {
  const base = 10n ** BigInt(decimals);
  const whole = weiBigInt / base;
  const frac = weiBigInt % base;
  const fracStr = frac.toString().padStart(decimals, "0").slice(0, 2);
  return `${whole.toString()}.${fracStr}`;
}

function decimalToWeiBigInt(decStr, decimals) {
  const parts = String(decStr).split(".");
  const whole = BigInt(parts[0] || "0");
  const fracRaw = (parts[1] || "").padEnd(decimals, "0").slice(0, decimals);
  const frac = BigInt(fracRaw || "0");
  return whole * (10n ** BigInt(decimals)) + frac;
}

function hexToBytes(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes, prefix = true) {
  const s = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return prefix ? "0x" + s : s;
}

function encodeErc20TransferData(toAddress, amountWei) {
  const methodSelector = "a9059cbb";
  const addrPadded = toAddress.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const amtHex = amountWei.toString(16).padStart(64, "0");
  return "0x" + methodSelector + addrPadded + amtHex;
}

function rlpEncodeItem(item) {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0] < 0x80) {
      return item;
    }
    const lenPrefix = rlpEncodeLength(item.length, 0x80);
    return concatBytes(lenPrefix, item);
  }
  if (Array.isArray(item)) {
    const encodedItems = item.map(rlpEncodeItem);
    const totalLen = encodedItems.reduce((acc, b) => acc + b.length, 0);
    const listPrefix = rlpEncodeLength(totalLen, 0xc0);
    return concatBytes(listPrefix, ...encodedItems);
  }
  throw new Error("Tipo RLP no soportado");
}

function rlpEncodeLength(len, offset) {
  if (len < 56) {
    return new Uint8Array([offset + len]);
  }
  const lenHex = len.toString(16);
  const lenBytes = hexToBytes(lenHex.length % 2 === 0 ? lenHex : "0" + lenHex);
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

function bigIntToMinimalBytes(v) {
  if (v === 0n) return new Uint8Array(0);
  let hex = v.toString(16);
  if (hex.length % 2 !== 0) hex = "0" + hex;
  return hexToBytes(hex);
}

function keccak256(inputBytes) {
  const RC = [
    0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
    0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
    0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
    0x000000008000808bn, 0x000000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
    0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
    0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
  ];
  const ROTC = [
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
  ];
  const PIL = [
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
  ];
  const MASK64 = (1n << 64n) - 1n;
  const rotl64 = (x, n) => {
    const k = BigInt(n % 64);
    if (k === 0n) return x & MASK64;
    return ((x << k) | (x >> (64n - k))) & MASK64;
  };

  const rate = 136;
  const blockCount = Math.floor(inputBytes.length / rate) + 1;
  const padded = new Uint8Array(blockCount * rate);
  padded.set(inputBytes);
  padded[inputBytes.length] = 0x01;
  padded[padded.length - 1] |= 0x80;

  const state = new Array(25).fill(0n);

  for (let block = 0; block < blockCount; block++) {
    const base = block * rate;
    for (let i = 0; i < 17; i++) {
      let lane = 0n;
      for (let b = 0; b < 8; b++) {
        lane += BigInt(padded[base + i * 8 + b]) * (1n << BigInt(b * 8));
      }
      state[i] = (state[i] ^ lane) & MASK64;
    }

    for (let round = 0; round < 24; round++) {
      const C = new Array(5).fill(0n);
      for (let x = 0; x < 5; x++) {
        C[x] = (state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]) & MASK64;
      }

      const D = new Array(5).fill(0n);
      for (let x = 0; x < 5; x++) {
        D[x] = (C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1)) & MASK64;
      }

      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          const idx = y * 5 + x;
          state[idx] = (state[idx] ^ D[x]) & MASK64;
        }
      }

      let cur = state[1];
      for (let t = 0; t < 24; t++) {
        const idx = PIL[t];
        const next = state[idx];
        state[idx] = rotl64(cur, ROTC[t]);
        cur = next;
      }

      for (let y = 0; y < 5; y++) {
        const row = y * 5;
        const s0 = state[row];
        const s1 = state[row + 1];
        const s2 = state[row + 2];
        const s3 = state[row + 3];
        const s4 = state[row + 4];
        state[row] = (s0 ^ ((~s1 & MASK64) & s2)) & MASK64;
        state[row + 1] = (s1 ^ ((~s2 & MASK64) & s3)) & MASK64;
        state[row + 2] = (s2 ^ ((~s3 & MASK64) & s4)) & MASK64;
        state[row + 3] = (s3 ^ ((~s4 & MASK64) & s0)) & MASK64;
        state[row + 4] = (s4 ^ ((~s0 & MASK64) & s1)) & MASK64;
      }

      state[0] = (state[0] ^ RC[round]) & MASK64;
    }
  }

  const digest = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i] & MASK64;
    for (let b = 0; b < 8; b++) {
      digest[i * 8 + b] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return digest;
}

const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

function modP(n) {
  const r = n % SECP_P;
  return r >= 0n ? r : r + SECP_P;
}

function modPow(base, exp, mod) {
  let res = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) res = (res * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return res;
}

function modInv(a, mod) {
  return modPow(((a % mod) + mod) % mod, mod - 2n, mod);
}

function ptAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  if (x1 === x2) {
    if (modP(y1 + y2) === 0n) return null;
    return ptDouble(p1);
  }
  const dx = modP(x2 - x1);
  const dy = modP(y2 - y1);
  const lam = modP(dy * modInv(dx, SECP_P));
  const x3 = modP(lam * lam - x1 - x2);
  const y3 = modP(lam * (x1 - x3) - y1);
  return [x3, y3];
}

function ptDouble(p) {
  if (!p) return null;
  const [x1, y1] = p;
  if (modP(y1) === 0n) return null;
  const num = modP(3n * modP(x1 * x1));
  const den = modP(2n * modP(y1));
  const lam = modP(num * modInv(den, SECP_P));
  const x3 = modP(lam * lam - 2n * x1);
  const y3 = modP(lam * (x1 - x3) - y1);
  return [x3, y3];
}

function ptMul(k, p) {
  let res = null;
  let cur = p;
  let n = k;
  while (n > 0n) {
    if (n & 1n) res = ptAdd(res, cur);
    cur = ptDouble(cur);
    n >>= 1n;
  }
  return res;
}

function bytesToBigInt(b) {
  return BigInt(bytesToHex(b, true));
}

function bigIntTo32Bytes(n) {
  const clean = modP(n);
  return hexToBytes(clean.toString(16).padStart(64, "0"));
}

function getAddressFromPrivateKey(privKeyBigInt) {
  const pub = ptMul(privKeyBigInt, [SECP_GX, SECP_GY]);
  const pubUncompressed = concatBytes(bigIntTo32Bytes(pub[0]), bigIntTo32Bytes(pub[1]));
  const hash = keccak256(pubUncompressed);
  return "0x" + bytesToHex(hash.slice(12), false);
}

function signDigestSecp256k1(digest32, privKeyBigInt, chainId) {
  const z = bytesToBigInt(digest32) % SECP_N;
  while (true) {
    const randBuf = new Uint8Array(32);
    crypto.getRandomValues(randBuf);
    const k = (bytesToBigInt(randBuf) % (SECP_N - 1n)) + 1n;
    const R = ptMul(k, [SECP_GX, SECP_GY]);
    const r = R[0] % SECP_N;
    if (r === 0n) continue;
    const sRaw = (modInv(k, SECP_N) * (z + r * privKeyBigInt)) % SECP_N;
    if (sRaw === 0n) continue;
    let s = sRaw;
    let recId = R[1] & 1n;
    if (s > SECP_N / 2n) {
      s = SECP_N - s;
      recId ^= 1n;
    }
    const v = BigInt(chainId) * 2n + 35n + recId;
    return { r, s, v };
  }
}

async function sendBep20TokenTransfer(params) {
  const { rawTxHex } = await buildSignedBep20Transfer(params);
  return await bscRpc(params.rpcUrl, "eth_sendRawTransaction", [rawTxHex]);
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
  const amount = round2(parseDecimal(body?.amount));

  if (!VALID_SELECTIONS[pool] || !VALID_SELECTIONS[pool].has(selection)) {
    return jsonResponse(
      { ok: false, error: "Mercado o selección no válida (usa color: red/blue o size: small/big)" },
      400
    );
  }
      if (!Number.isFinite(amount) || amount + 1e-9 < MIN_BET_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Apuesta mínima: ${MIN_BET_AMOUNT.toFixed(2)} ${WALLET_METHOD}.` },
      400
    );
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
     SET balance = ROUND(balance - ?, 4), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 4) >= ?`
  )
    .bind(amount, now, telegramId, amount)
    .run();

    if ((debitRes?.meta?.changes ?? 0) === 0) {
    const curUser = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const curBal = round2(curUser?.balance ?? 0);
    return jsonResponse(
      { ok: false, error: `Saldo insuficiente para apostar (disponible: ${curBal.toFixed(2)} ${WALLET_METHOD}).` },
      400
    );
  }

  const betId = `BET_${round.round_number}_${telegramId}_${now}_${crypto.randomUUID().slice(0, 6)}`;
  const multiplier = getNetMultiplier(pool, selection);
  const potentialPayout = round2(amount * multiplier);

  try {
    const batchResults = await env.DB_BETS.batch([
      env.DB_BETS.prepare(
        `INSERT INTO bets (bet_id, round_id, telegram_id, pool, selection, amount, payout_amount, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?)`
      ).bind(betId, round.round_id, telegramId, pool, selection, amount, now),
      env.DB_BETS.prepare(
        `UPDATE rounds SET total_volume = ROUND(total_volume + ?, 2) WHERE round_id = ? AND status = 'open'`
      ).bind(amount, round.round_id),
    ]);

    const roundUpdatedChanges = batchResults?.[1]?.meta?.changes ?? 0;
    if (roundUpdatedChanges === 0) {
      throw new Error("ROUND_NOT_OPEN_ON_INSERT");
    }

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
      multiplier,
      potential_payout: potentialPayout,
      balance: balanceAfter,
    });
    
        } catch (err) {
    const refundAt = Date.now();
    await env.DB_BETS.prepare(
      `UPDATE bets SET status = 'cancelled', settled_at = ? WHERE bet_id = ? AND status = 'pending'`
    )
      .bind(refundAt, betId)
      .run()
      .catch(() => {});

    await env.DB_CORE.prepare(
      `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
    )
      .bind(amount, refundAt, telegramId)
      .run()
      .catch(() => {});

    const uRefund = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const balRefunded = round2(uRefund?.balance ?? amount);

    await env.DB_LEDGER.prepare(
      `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
       VALUES (?, ?, 'bet_refund', ?, ?, ?, ?, ?)`
    )
      .bind(
        `REFUND_${betId}`,
        telegramId,
        amount,
        balRefunded,
        round.round_id,
        `Reembolso por fallo al registrar apuesta Ronda #${round.round_number}`,
        refundAt
      )
      .run()
      .catch(() => {});

    if (err?.message === "ROUND_NOT_OPEN_ON_INSERT") {
      return jsonResponse({ ok: false, error: "La ronda cerró mientras se procesaba la apuesta" }, 409);
    }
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
/* ==================== MOTOR DE RONDAS (3 MIN / BLOQUEO 10S / CONTEO DESDE 0) ==================== */

async function processRoundLifecycle(env, allowTimers) {
  const now = Date.now();
  let round = await getActiveRound(env.DB_BETS);

  if (!round) {
    round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
    return { action: "opened", round_number: round.round_number };
  }

  // Bloquear apuestas en los últimos 10s, pero liquidar recién al cumplirse settle_at
  if (now >= round.lock_at && now < round.settle_at) {
    if (round.status === "open") {
      await env.DB_BETS.prepare(
        `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
      )
        .bind(round.round_id)
        .run();
    }

    const msLeft = round.settle_at - Date.now();
    if (allowTimers && msLeft > 0 && msLeft <= 15_000) {
      await sleep(msLeft);
      const fresh = await env.DB_BETS.prepare(`SELECT * FROM rounds WHERE round_id = ?`)
        .bind(round.round_id)
        .first();
      if (fresh && fresh.status !== "settled" && fresh.status !== "settling") {
        await settleRound(fresh, env);
        const nextRound = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
        return {
          action: "timed_settled_and_opened",
          settled: fresh.round_number,
          next: nextRound.round_number,
        };
      }
    }

    return { action: "locked_waiting_settle", round_number: round.round_id };
  }

  if (now >= round.settle_at && round.status !== "settled") {
    if (round.status === "open") {
      await env.DB_BETS.prepare(
        `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
      )
        .bind(round.round_id)
        .run();
    }

    await settleRound(round, env);
    const nextRound = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
    return {
      action: "settled_and_opened",
      settled: round.round_number,
      next: nextRound.round_number,
    };
  }

  const msToLock = round.lock_at - now;
  if (allowTimers && round.status === "open" && msToLock > 0 && msToLock <= 60_000) {
    await sleep(msToLock);
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
    )
      .bind(round.round_id)
      .run();
    return { action: "timed_lock", round_number: round.round_number };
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

  const baseNum = START_ROUND_NUMBER;
  const lastBetRound = await dbBets.prepare(
    `SELECT MAX(round_number) AS max_num FROM rounds WHERE round_number >= ?`
  )
    .bind(baseNum)
    .first();
  const lastHistRound = await dbHistory.prepare(
    `SELECT MAX(round_number) AS max_num FROM round_history WHERE round_number >= ?`
  )
    .bind(baseNum)
    .first();

  const hasAnyAtOrAboveBase =
    (lastBetRound?.max_num !== null && lastBetRound?.max_num !== undefined) ||
    (lastHistRound?.max_num !== null && lastHistRound?.max_num !== undefined);

  const nextNum = hasAnyAtOrAboveBase
    ? Math.max(Number(lastBetRound?.max_num ?? baseNum), Number(lastHistRound?.max_num ?? baseNum)) + 1
    : baseNum;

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

function pickLeastAmountOption(pool, totalsMap) {
  const options = POOL_OPTIONS[pool] || [];
  let minVal = Infinity;
  let candidates = [];

  for (const opt of options) {
    const amt = round2(totalsMap?.get(opt) || 0);
    if (amt < minVal) {
      minVal = amt;
      candidates = [opt];
    } else if (amt === minVal) {
      candidates.push(opt);
    }
  }

  if (candidates.length === 0) {
    return options[secureRandomInt(0, options.length - 1)];
  }
  return candidates[secureRandomInt(0, candidates.length - 1)];
}

function getColorFromNumber(num) {
  // Par (0, 2, 4, 6, 8) -> Rojo ("red") | Impar (1, 3, 5, 7, 9) -> Azul ("blue")
  return Number(num) % 2 === 0 ? "red" : "blue";
}

function getSizeFromNumber(num) {
  // Pequeño (0–4) -> "small" | Grande (5–9) -> "big"
  return Number(num) <= 4 ? "small" : "big";
}

function getNetMultiplier(pool, selection) {
  if (pool === "color" && (selection === "red" || selection === "blue")) {
    return BET_MULTIPLIER;
  }
  if (pool === "size" && (selection === "small" || selection === "big")) {
    return BET_MULTIPLIER;
  }
  return 1.0;
}

function getCandidateScore(num, optionTotals) {
  const colorVal = getColorFromNumber(num);
  const sizeVal = getSizeFromNumber(num);

  const amtColor = round2(optionTotals?.color?.get(colorVal) || 0);
  const amtSize = round2(optionTotals?.size?.get(sizeVal) || 0);

  return round2(amtColor + amtSize);
}

function pickCoherentWinningNumber(optionTotals) {
  let bestScore = Infinity;
  let candidates = [];

  for (let n = 0; n <= 9; n++) {
    const score = getCandidateScore(n, optionTotals);
    if (score < bestScore) {
      bestScore = score;
      candidates = [n];
    } else if (score === bestScore) {
      candidates.push(n);
    }
  }

  if (candidates.length === 0) {
    return secureRandomInt(0, 9);
  }
  return candidates[secureRandomInt(0, candidates.length - 1)];
}

async function settleRound(round, env) {
  const claimRes = await env.DB_BETS.prepare(
    `UPDATE rounds SET status = 'settling' WHERE round_id = ? AND status IN ('open', 'locked')`
  )
    .bind(round.round_id)
    .run();

  if ((claimRes?.meta?.changes ?? 0) === 0) {
    return;
  }

  const alreadySettled = await env.DB_HISTORY.prepare(
    `SELECT round_id FROM round_history WHERE round_id = ?`
  )
    .bind(round.round_id)
    .first();

    if (alreadySettled) {
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'settled' WHERE round_id = ?`
    )
      .bind(round.round_id)
      .run();
    return;
  }

  const settledAt = Math.max(Date.now(), Number(round.settle_at || 0));
  const waitBeforeCreditMs = settledAt - Date.now();
  if (waitBeforeCreditMs > 0 && waitBeforeCreditMs <= 15_000) {
    await sleep(waitBeforeCreditMs);
  }

  const betsRes = await env.DB_BETS.prepare(
    `SELECT * FROM bets WHERE round_id = ? AND status = 'pending'`
  )
    .bind(round.round_id)
    .all();

  const bets = betsRes.results || [];

  let rawVolumeCents = 0n;
  let rawPayoutCents = 0n;
  let rawRefCommCents = 0n;
  let totalVolume = 0;
  let totalPayout = 0;
  let totalHouseComm = 0;
  let totalRefComm = 0;


  const optionTotals = {
    color: new Map(),
    size: new Map(),
  };

    for (const bet of bets) {
    const amtCents = BigInt(Math.round((Number(bet.amount) || 0) * 100));
    const amt = centsToExactNum(amtCents);
    if (optionTotals[bet.pool]) {
      const prev = optionTotals[bet.pool].get(bet.selection) || 0;
      optionTotals[bet.pool].set(bet.selection, prev + amt);
    }
  }

  const winNum = pickCoherentWinningNumber(optionTotals);
  const winColor = getColorFromNumber(winNum);
  const winSize = getSizeFromNumber(winNum);

  const winByPool = {
    color: winColor,
    size: winSize,
  };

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
      userMap.set(u.telegram_id, { ...u, balance: Number(u.balance) || 0 });
    }

    const tenThousandthsToNum4 = (ttBigInt) => {
      const n = Number(ttBigInt);
      return Math.round((n + Number.EPSILON)) / 10000;
    };

    const refTenThousandthsByUser = new Map();
    const userBalanceDelta = new Map();
    const userStatsDelta = new Map();
    const ledgerStatements = [];
    const betUpdateStatements = [];

    const winningItems = [];
    let rawNetPayoutSum = 0;

    for (const bet of bets) {
      const amtCents = BigInt(Math.round((Number(bet.amount) || 0) * 100));
      rawVolumeCents += amtCents;
      const amt = centsToExactNum(amtCents);
      const user = userMap.get(bet.telegram_id);

      const l1Tt = amtCents > 0n ? (amtCents * 150n + 50n) / 100n : 0n;
      const l2Tt = amtCents > 0n ? (amtCents * 100n + 50n) / 100n : 0n;

      if (user?.referrer_l1 && l1Tt > 0n) {
        const prev = refTenThousandthsByUser.get(user.referrer_l1) || { l1Tt: 0n, l2Tt: 0n };
        prev.l1Tt += l1Tt;
        refTenThousandthsByUser.set(user.referrer_l1, prev);
      }

      if (user?.referrer_l2 && l2Tt > 0n) {
        const prev = refTenThousandthsByUser.get(user.referrer_l2) || { l1Tt: 0n, l2Tt: 0n };
        prev.l2Tt += l2Tt;
        refTenThousandthsByUser.set(user.referrer_l2, prev);
      }

      const st = userStatsDelta.get(bet.telegram_id) || { bets: 0, wins: 0, wagered: 0, won: 0 };
      st.bets += 1;
      st.wagered += amt;
      userStatsDelta.set(bet.telegram_id, st);

      const isWinner = winByPool[bet.pool] === bet.selection;
      if (!isWinner) {
        betUpdateStatements.push(
          env.DB_BETS.prepare(
            `UPDATE bets SET status = 'lost', payout_amount = 0, settled_at = ? WHERE bet_id = ?`
          ).bind(settledAt, bet.bet_id)
        );
        continue;
      }

      const mult = getNetMultiplier(bet.pool, bet.selection);
      const multScaled = BigInt(Math.round(mult * 100));
      const targetPayoutCents = (amtCents * multScaled + 50n) / 100n;
      const targetNetPayout = centsToExactNum(targetPayoutCents);

      rawNetPayoutSum += targetNetPayout;
      winningItems.push({ bet, amt, targetNetPayout });
    }

    let totalRefTt = 0n;
    const refCredits = new Map();
    for (const [refId, tt] of refTenThousandthsByUser.entries()) {
      totalRefTt += tt.l1Tt + tt.l2Tt;
      refCredits.set(refId, {
        l1: tenThousandthsToNum4(tt.l1Tt),
        l2: tenThousandthsToNum4(tt.l2Tt),
        l1Tt: tt.l1Tt,
        l2Tt: tt.l2Tt,
      });
    }

    rawRefCommCents = (totalRefTt + 50n) / 100n;

    totalVolume = centsToExactNum(rawVolumeCents);
    totalRefComm = tenThousandthsToNum4(totalRefTt);
    const minHouseProfitCents = (rawVolumeCents * 25n + 500n) / 1000n;
    const rawSafeCents = rawVolumeCents - rawRefCommCents - minHouseProfitCents;
    const maxSafePayoutCents = rawSafeCents > 0n ? rawSafeCents : 0n;
    const maxSafePayout = centsToExactNum(maxSafePayoutCents);
    const scaleFactor =
      rawNetPayoutSum > maxSafePayout && rawNetPayoutSum > 0
        ? maxSafePayout / rawNetPayoutSum
        : 1;

      for (const item of winningItems) {
      const finalNetPayout = round2(item.targetNetPayout * scaleFactor);
      const finalCents = BigInt(Math.round(finalNetPayout * 100));
      rawPayoutCents += finalCents;

      const prevDelta = userBalanceDelta.get(item.bet.telegram_id) || 0;
      const nextDelta = prevDelta + finalNetPayout;
      userBalanceDelta.set(item.bet.telegram_id, nextDelta);

      const st = userStatsDelta.get(item.bet.telegram_id);
      st.wins += 1;
      st.won += finalNetPayout;

      betUpdateStatements.push(
        env.DB_BETS.prepare(
          `UPDATE bets SET status = 'won', payout_amount = ?, settled_at = ? WHERE bet_id = ?`
        ).bind(finalNetPayout, settledAt, item.bet.bet_id)
      );

      const currentBal = round2((userMap.get(item.bet.telegram_id)?.balance || 0) + nextDelta);
      ledgerStatements.push(
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'bet_win', ?, ?, ?, ?, ?)`
        ).bind(
          `WIN_${item.bet.bet_id}`,
          item.bet.telegram_id,
          finalNetPayout,
          currentBal,
          round.round_id,
          `Premio Ronda #${round.round_number} (${item.bet.pool}:${item.bet.selection})`,
          settledAt
        )
      );
    }

    totalPayout = centsToExactNum(rawPayoutCents);
    const rawHouseCents = rawVolumeCents - rawPayoutCents - rawRefCommCents;
    totalHouseComm = centsToExactNum(rawHouseCents > 0n ? rawHouseCents : 0n);

    if (betUpdateStatements.length > 0) {
      await env.DB_BETS.batch(betUpdateStatements);
    }

    const combinedUserUpdates = new Map();

    for (const [uid, delta] of userBalanceDelta.entries()) {
      const cur = combinedUserUpdates.get(uid) || { balanceAdd: 0, refAdd: 0, l1Add: 0, l2Add: 0 };
      cur.balanceAdd += delta;
      combinedUserUpdates.set(uid, cur);
    }

      for (const [refId, credit] of refCredits.entries()) {
      const l1Add = round4(credit.l1);
      const l2Add = round4(credit.l2);
      const totalRef = round4(l1Add + l2Add);
      if (totalRef <= 0) continue;

      const cur = combinedUserUpdates.get(refId) || { balanceAdd: 0, refAdd: 0, l1Add: 0, l2Add: 0 };
      cur.balanceAdd = round4(cur.balanceAdd + totalRef);
      cur.refAdd = round4(cur.refAdd + totalRef);
      cur.l1Add = round4(cur.l1Add + l1Add);
      cur.l2Add = round4(cur.l2Add + l2Add);
      combinedUserUpdates.set(refId, cur);

      const prevRefBal = round4(userMap.get(refId)?.balance || 0);
      const priorDeltaForRef = round4(userBalanceDelta.get(refId) || 0);
      const refBalAfter = round4(prevRefBal + priorDeltaForRef + l1Add + l2Add);

      ledgerStatements.push(
        env.DB_LEDGER.prepare(
          `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'referral_commission', ?, ?, ?, ?, ?)`
        ).bind(
          `REF_${round.round_id}_${refId}_${crypto.randomUUID().slice(0, 6)}`,
          refId,
          totalRef,
          refBalAfter,
          round.round_id,
          `Comisión referidos Ronda #${round.round_number} (L1:${l1Add}, L2:${l2Add})`,
          settledAt
        )
      );
    }

    const coreStatements = [];
    for (const [uid, upd] of combinedUserUpdates.entries()) {
      const balAdd = round4(upd.balanceAdd);
      const refAdd = round4(upd.refAdd);
      const l1Add = round4(upd.l1Add);
      const l2Add = round4(upd.l2Add);
      if (balAdd === 0 && refAdd === 0 && l1Add === 0 && l2Add === 0) continue;
      coreStatements.push(
        env.DB_CORE.prepare(
          `UPDATE users
           SET balance = ROUND(balance + ?, 4),
               referral_earnings = ROUND(referral_earnings + ?, 4),
               ref_l1_earnings = ROUND(ref_l1_earnings + ?, 4),
               ref_l2_earnings = ROUND(ref_l2_earnings + ?, 4),
               updated_at = ?
           WHERE telegram_id = ?`
        ).bind(balAdd, refAdd, l1Add, l2Add, settledAt, uid)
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
        ).bind(uid, st.bets, st.wins, round2(st.wagered), round2(st.won), settledAt)
      );
    }
    if (statsStatements.length > 0) {
      await env.DB_HISTORY.batch(statsStatements);
    }
  }

  await env.DB_HISTORY.prepare(
    `INSERT OR IGNORE INTO round_history
      (round_id, round_number, winning_number, winning_size, winning_color,
       total_volume, total_payout, house_commission, referral_commission,
       channel_message_id, settled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      null,
      settledAt
    )
    .run();

  await env.DB_BETS.prepare(
    `UPDATE rounds
     SET status = 'settled', winning_number = ?, winning_size = ?, winning_color = ?,
         total_volume = ?, jackpot_tax_amount = 0, settled_at = ?
     WHERE round_id = ?`
  )
    .bind(winNum, winSize, winColor, totalVolume, settledAt, round.round_id)
    .run();

  publicStateCache.expiresAt = 0;
  userMetaCache.clear();

  let channelMsgId = null;
  try {
    channelMsgId = await publishRoundResultToChannel(env, {
      roundNumber: round.round_number,
      winNum,
      winColor,
      winSize,
      totalVolume,
      totalPayout,
    });
    if (channelMsgId) {
      await env.DB_HISTORY.prepare(
        `UPDATE round_history SET channel_message_id = ? WHERE round_id = ?`
      )
        .bind(channelMsgId, round.round_id)
        .run();
    }
  } catch (err) {
    await notifyAdmins(env.BOT_TOKEN, {
      text: `⚠️ <b>Fallo publicación Ronda #${round.round_number}</b>: <code>${escapeHtml(err?.message || "error")}</code>`,
      parse_mode: "HTML",
    });
  }
}

async function sendChannelMessageWithDiag(token, channel, htmlText, pin = false) {
  if (!token || !channel) {
    return { ok: false, error: "Falta BOT_TOKEN o canal" };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: channel,
        text: htmlText,
        parse_mode: "HTML",
      }),
    });
    const json = await res.json();
    if (!json?.ok) {
      return { ok: false, error: json?.description || "Telegram rechazó el envío", raw: json };
    }
    const messageId = json?.result?.message_id || null;

    if (pin && messageId) {
      await fetch(`https://api.telegram.org/bot${token}/pinChatMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: channel,
          message_id: messageId,
          disable_notification: true,
        }),
      }).catch(() => {});
    }

    return { ok: true, message_id: messageId };
  } catch (err) {
    return { ok: false, error: err?.message || "Error de red al enviar al canal" };
  }
}

async function publishRoundResultToChannel(env, data) {
  const channel = getChannelTarget(env);
  const n = Number(data?.winNum);
  const resolvedColor =
    data?.winColor === "red" || data?.winColor === "blue"
      ? data.winColor
      : Number.isFinite(n)
      ? getColorFromNumber(n)
      : "red";
  const resolvedSize =
    data?.winSize === "small" || data?.winSize === "big"
      ? data.winSize
      : Number.isFinite(n)
      ? getSizeFromNumber(n)
      : "small";

  const colorLabel = resolvedColor === "blue" ? "🔵 Azul (1•3•5•7•9)" : "🔴 Rojo (0•2•4•6•8)";
  const sizeLabel = resolvedSize === "big" ? "🔼 Grande (5–9)" : "🔽 Pequeño (0–4)";

  const displayRoundNumber = formatDisplayRoundNumber(data?.roundNumber);
const text =
  `®️ <b>Resultado oficial</b>\n` +
  `⏺️ <b>Ronda #${escapeHtml(String(displayRoundNumber))}</b>\n` +
  `#️⃣ <b>Número de referencia:</b> <code>${escapeHtml(String(Number.isFinite(n) ? n : "-"))}</code>\n` +
  `🔄 <b>Color:</b> ${escapeHtml(colorLabel)}\n` +
  `🔃 <b>Tamaño:</b> ${escapeHtml(sizeLabel)}`;

  const diag = await sendChannelMessageWithDiag(env.BOT_TOKEN, channel, text);
  if (!diag.ok) {
    await notifyAdmins(env.BOT_TOKEN, {
      text: `⚠️ <b>Error publicando Ronda #${escapeHtml(String(data?.roundNumber ?? ""))} en canal</b> (<code>${escapeHtml(channel)}</code>): ${escapeHtml(diag.error)}`,
      parse_mode: "HTML",
    });
    return null;
  }
  return diag.message_id;
}

async function publishUserWithdrawalToChannel(env, telegramId, amount, destination, txHash) {
  if (ADMIN_TELEGRAM_IDS.has(Number(telegramId))) {
    return null;
  }
  const channel = getChannelTarget(env);
  const shortDest = `${destination.slice(0, 6)}...${destination.slice(-4)}`;
  const text =
    `📤 <b>Retiro Confirmado — Carambola Pool</b>\n\n` +
    `👤 <b>Usuario:</b> <code>${escapeHtml(String(telegramId))}</code>\n` +
    `💵 <b>Monto:</b> <b>${escapeHtml(round2(Number(amount) || 0).toFixed(2))} ${escapeHtml(WALLET_METHOD)}</b>\n` +
    `📥 <b>Destino:</b> <code>${escapeHtml(shortDest)}</code>\n` +
    `🔗 <b>HASH:</b> <code>${escapeHtml(String(txHash || ""))}</code>`;

  const diag = await sendChannelMessageWithDiag(env.BOT_TOKEN, channel, text, true);
  return diag?.message_id || null;
}

/* ==================== UTILIDADES ==================== */

function parseDecimal(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  if (typeof val === "string") {
    const clean = val.trim().replace(",", ".");
    return clean === "" ? NaN : Number(clean);
  }
  return NaN;
}

function round2(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}
function round4(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

function centsToExactNum(centsBigInt) {
  const neg = centsBigInt < 0n ? -1 : 1;
  const abs = centsBigInt < 0n ? -centsBigInt : centsBigInt;
  const whole = Number(abs / 100n);
  const rem = Number(abs % 100n) / 100;
  return neg * (whole + rem);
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

async function notifyAdmins(token, payload) {
  if (!token) return;
  for (const adminId of ADMIN_TELEGRAM_IDS) {
    await sendTelegramMessage(token, { ...payload, chat_id: adminId });
  }
}

async function sendTelegramMessage(token, payload) {
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
  const channel = getChannelTarget(env);
  const botUsername = (env.BOT_USERNAME || "CarambolaPool_bot").replace(/^@/, "");
  const depAddr = getDepositAddress(env);
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Carambola Pool</title>
  <script src="https://telegram.org/js/telegram-web-app.js"></script>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0b101b; color: #f3f6fc; padding: 14px 14px 82px; }
    .card { max-width: 480px; margin: 0 auto 12px; background: #151e30; border: 1px solid #263554; border-radius: 16px; padding: 15px; box-shadow: 0 8px 24px rgba(0,0,0,0.25); }
    h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: 0.2px; }
    h2 { margin: 0 0 10px; font-size: 15px; color: #e2e8f0; }
    p { margin: 5px 0; color: #b8c4dc; font-size: 13px; word-break: break-word; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge { display: inline-block; background: #153626; color: #6ee7a8; border: 1px solid #1f5c3d; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .locked { background: #471920; color: #fca5a5; border-color: #7f1d1d; }
    .balance-chip { background: #0f1726; border: 1px solid #2b3e63; padding: 5px 11px; border-radius: 999px; font-weight: 700; font-size: 13px; color: #93c5fd; }
    .tabs { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin: 10px 0 12px; }
    .tab { padding: 9px 6px; border-radius: 10px; border: 1px solid #2a3a5c; background: #0e1524; color: #cbd5e1; font-weight: 600; font-size: 13px; cursor: pointer; transition: 0.15s ease; }
    .tab.active { background: #2563eb; border-color: #3b82f6; color: #fff; }
    .grid-opts { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; margin-bottom: 10px; }
    .opt { padding: 10px 6px; border-radius: 11px; border: 1px solid #2a3a5c; background: #0e1524; color: #f8fafc; font-weight: 600; cursor: pointer; text-align: center; transition: 0.15s ease; }
    .opt.selected { border-color: #22c55e; background: #133123; color: #86efac; }
    .disclaimer { font-size: 11px; color: #94a3b8; margin: 4px 0 10px; line-height: 1.4; }
    .amounts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 8px 0 10px; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid #2b3b5c; background: #0b101b; color: #fff; font-size: 14px; margin-bottom: 8px; }
    input:focus { outline: none; border-color: #3b82f6; }
    .fixed-method { padding: 9px 11px; border-radius: 10px; border: 1px solid #263859; background: #0e1626; color: #86efac; font-size: 12px; font-weight: 600; margin-bottom: 8px; }
    .wallet-box { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px; border-radius: 10px; border: 1px solid #2b3e63; background: #0b101b; margin-bottom: 8px; }
    .wallet-addr { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11.5px; color: #a7f3d0; word-break: break-all; user-select: all; }
    .btn-copy { flex-shrink: 0; padding: 8px 12px; border: 1px solid #3b82f6; border-radius: 8px; background: #1d4ed8; color: #fff; font-size: 12px; font-weight: 700; cursor: pointer; }
    .btn-bet { width: 100%; padding: 12px; border: none; border-radius: 12px; background: #16a34a; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; margin-top: 2px; }
    .btn-sec { width: 100%; padding: 11px; border: none; border-radius: 11px; background: #2563eb; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    .btn-bet:disabled, .btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }
    .status-msg { margin-top: 8px; font-size: 13px; min-height: 18px; word-break: break-word; line-height: 1.35; }
    .pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 8px; background: #1d2942; border: 1px solid #2e4066; font-size: 12px; margin: 3px 2px; color: #e2e8f0; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot-red { background: #ef4444; }
    .dot-blue { background: #3b82f6; }
    .info-box { background: #0e1626; border: 1px solid #243454; border-radius: 10px; padding: 10px 12px; margin: 8px 0; font-size: 12px; color: #cbd5e1; line-height: 1.45; }
    .bottom-nav {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      background: #090d16;
      border-top: 1px solid #334873;
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 6px;
      padding: 8px 10px calc(8px + env(safe-area-inset-bottom));
      z-index: 50;
    }
    .nav-btn {
      background: transparent;
      border: 1px solid transparent;
      color: #cbd5e1;
      font-size: 11px;
      font-weight: 600;
      padding: 6px 4px;
      border-radius: 10px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 2px;
      transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    .nav-btn.active {
      background: #2563eb;
      border-color: #60a5fa;
      color: #ffffff;
      font-weight: 700;
    }
    .nav-ico {
      font-size: 15px;
      line-height: 1.1;
      display: block;
    }
    .limit-24h-sky {
      color: #93c5fd;
      font-weight: 700;
    }

    .channel-link { color: #60a5fa; text-decoration: none; font-weight: 700; }
    .channel-link:hover { text-decoration: underline; }
      .round-gain-banner {
      display: none;
      margin: 8px 0 4px;
      padding: 8px 11px;
      border-radius: 10px;
      background: #102a21;
      border: 1px solid #22c55e;
      color: #dcfce7;
      font-size: 11.5px;
      line-height: 1.25;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .round-gain-banner strong {
      color: #86efac;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <span id="status-badge" class="badge">● Conectado</span>
      <span id="balance-view" class="balance-chip">Saldo: --</span>
    </div>
        <div id="round-gain-banner" class="round-gain-banner">
      <span id="round-gain-main"></span>
    </div>
    <h1 style="margin-top:10px;">©️ Carambola Pool</h1>
    <p id="round-info">Cargando ronda (3 min · bloqueo 10s)...</p>
    <p id="tg-user">Sesión: cargando...</p>
  </div>

 <div id="sec-play" class="card">
    <h2>Apuestas (Mín. 0.10)</h2>
    <div class="tabs">
      <button type="button" class="tab active" data-pool="color">Color</button>
      <button type="button" class="tab" data-pool="size">Tamaño</button>
    </div>

    <div id="options-container" class="grid-opts"></div>

    <p>Monto de apuesta (mín. 0.10):</p>
    <input id="bet-amount" type="text" inputmode="decimal" value="0.10" style="margin-bottom:4px;" />
    <div class="amounts">
      <button type="button" class="opt amt-btn" data-amt="0.10">0.10</button>
      <button type="button" class="opt amt-btn" data-amt="0.20">0.20</button>
      <button type="button" class="opt amt-btn" data-amt="0.50">0.50</button>
      <button type="button" class="opt amt-btn" data-amt="1">1</button>
    </div>

    <button id="btn-place-bet" type="button" class="btn-bet">Confirmar Apuesta</button>
    <div id="bet-feedback" class="status-msg"></div>

    <p style="margin-top:12px;"><strong>Apuestas activas:</strong></p>
    <div id="my-bets">Ninguna aún</div>
    <div id="prev-round-history" style="display:none;margin-top:10px;padding-top:8px;border-top:1px solid #243454;font-size:12px;"></div>
  </div>

  <div id="sec-wallet" class="card" style="display:none;">
    <h2>Depósitos y retiros automáticos (USDT BEP20)</h2>
    <div class="tabs">
      <button type="button" id="wtab-dep" class="tab active">Depositar</button>
      <button type="button" id="wtab-wdr" class="tab">Retirar</button>
    </div>

    <div id="form-deposit">
      <div class="fixed-method">Depósito mínimo: 1.00 USDT • Red BEP20</div>
      <div class="wallet-box">
        <span id="deposit-address-text" class="wallet-addr">${depAddr}</span>
        <button id="btn-copy-addr" type="button" class="btn-copy">Copiar</button>
      </div>
      <input id="dep-ref" type="text" placeholder="Hash de la transacción 0x... (USDT BEP20)" />
      <button id="btn-deposit" type="button" class="btn-sec">Acreditar depósito automático</button>
    </div>

    <div id="form-withdraw" style="display:none;">
      <div class="fixed-method">Mín. 5 - Máx. 50 | 24h: 150 • Red: USDT BEP20</div>
      <p id="limit-24h-info" class="limit-24h-sky">Disponible en 24h: 150.00 USDT BEP20</p>
      <input id="wdr-amount" type="text" inputmode="decimal" placeholder="Monto USDT BEP20 (5.00 a 50.00)" />
      <input id="wdr-dest" type="text" placeholder="Dirección 0x... destino USDT BEP20" />
      <button id="btn-withdraw" type="button" class="btn-sec">Solicitar retiro automático</button>
    </div>

    <div id="wallet-feedback" class="status-msg"></div>
      <div id="wallet-history" style="margin-top:12px;">
      <p style="margin-bottom:6px;"><strong>Historial de depósitos:</strong></p>
      <div id="deposits-list" class="info-box" style="margin-top:0;">Sin depósitos recientes.</div>

      <p style="margin:10px 0 6px;"><strong>Historial de retiros:</strong></p>
      <div id="withdrawals-list" class="info-box" style="margin-top:0;">Sin retiros recientes.</div>
    </div>
  </div>

  <div id="sec-refs" class="card" style="display:none;">
    <h2>Referidos (2 Niveles: L1 y L2)</h2>
    <p id="ref-earnings-view">Ganancias totales por referidos: 0.00</p>
    <div class="wallet-box">
      <span id="ref-link-text" class="wallet-addr">https://t.me/${botUsername}?start=ref_0</span>
      <button id="btn-copy-ref" type="button" class="btn-copy">Copiar</button>
    </div>

    <div class="grid-opts" style="margin-top:8px;">
      <div class="info-box" style="margin:0;">
        <div style="font-weight:700;color:#93c5fd;margin-bottom:4px;">Nivel 1 (1.5%)</div>
        <div>Referidos: <strong id="ref-l1-count">0</strong></div>
        <div>Ganado: <strong id="ref-l1-earnings">0.00</strong></div>
      </div>
      <div class="info-box" style="margin:0;">
        <div style="font-weight:700;color:#86efac;margin-bottom:4px;">Nivel 2 (1.0%)</div>
        <div>Referidos: <strong id="ref-l2-count">0</strong></div>
        <div>Ganado: <strong id="ref-l2-earnings">0.00</strong></div>
      </div>
    </div>

    <div class="info-box">
      <strong>¿Cómo funciona?</strong><br/>
      • <b>Nivel 1 (L1):</b> Ganas <b>1.5%</b> sobre las apuestas de quienes entran directo con tu enlace de referencia.<br/>
      • <b>Nivel 2 (L2):</b> Ganas <b>1.0%</b> sobre las apuestas de quienes inviten tus referidos de Nivel 1.<br/>
      • Las comisiones se acreditan automáticamente a tu saldo al liquidarse cada ronda.
    </div>
    <div id="ref-feedback" class="status-msg"></div>
  </div>

  <div id="sec-results" class="card" style="display:none;">
    <div class="row" style="margin-bottom:10px;">
      <h2 style="margin:0;">Últimos resultados</h2>
      <a id="channel-link" class="channel-link" href="#" target="_blank" rel="noopener noreferrer">🌐 Ir al canal</a>
    </div>
    <div id="recent-list">Cargando...</div>
    <div class="info-box" style="margin-top:12px;">
      <strong>Retornos netos de referencia:</strong><br/>
      • <b>Color (🔴 Rojo / 🔵 Azul):</b> 190% (1.90x)<br/>
      • <b>Tamaño (🔽 Pequeño / 🔼 Grande):</b> 190% (1.90x)
    </div>
  </div>

    <nav class="bottom-nav">
    <button type="button" class="nav-btn active" data-sec="sec-play"><span class="nav-ico">©️</span><span>Casa</span></button>
    <button type="button" class="nav-btn" data-sec="sec-wallet"><span class="nav-ico">💲</span><span>Billetera</span></button>
    <button type="button" class="nav-btn" data-sec="sec-refs"><span class="nav-ico">👥</span><span>Referidos</span></button>
    <button type="button" class="nav-btn" data-sec="sec-results"><span class="nav-ico">®️</span><span>Resultados</span></button>
  </nav>

  <script>
    const tg = window.Telegram && window.Telegram.WebApp;
    const initData = (tg && tg.initData) || "";
    const BOT_USER = "${botUsername}";
    if (tg) { tg.ready(); tg.expand(); }

    const u = tg && tg.initDataUnsafe && tg.initDataUnsafe.user;
    document.getElementById("tg-user").textContent = u
      ? "👤 Jugador: " + (u.first_name || "") + " (🆔️ " + u.id + ")"
      : "Ábrelo desde @CarambolaPool_bot";

    if (u && u.id) {
      document.getElementById("ref-link-text").textContent = "https://t.me/" + BOT_USER + "?start=" + u.id;
    }

    const RAW_CHANNEL = ${JSON.stringify(channel)};
    const channelLinkEl = document.getElementById("channel-link");
    if (channelLinkEl) {
      let cleanHandle = String(RAW_CHANNEL || "").trim();
      if (cleanHandle.indexOf("@") === 0) cleanHandle = cleanHandle.slice(1);
      if (cleanHandle.indexOf("https://t.me/") === 0) cleanHandle = cleanHandle.slice(13);
      if (cleanHandle.indexOf("http://t.me/") === 0) cleanHandle = cleanHandle.slice(12);
      if (cleanHandle && isNaN(Number(cleanHandle))) {
        channelLinkEl.href = "https://t.me/" + cleanHandle;
        channelLinkEl.textContent = "🌐 @" + cleanHandle;
      } else {
        channelLinkEl.style.display = "none";
      }
    }

    let betFeedbackTimer = null;
    let walletFeedbackTimer = null;
    let refFeedbackTimer = null;

    function setTimedText(elId, timerRefName, msg, color, autoClearMs) {
      const fb = document.getElementById(elId);
      if (!fb) return;
      if (timerRefName === "bet" && betFeedbackTimer) {
        clearTimeout(betFeedbackTimer);
        betFeedbackTimer = null;
      } else if (timerRefName === "wallet" && walletFeedbackTimer) {
        clearTimeout(walletFeedbackTimer);
        walletFeedbackTimer = null;
      } else if (timerRefName === "ref" && refFeedbackTimer) {
        clearTimeout(refFeedbackTimer);
        refFeedbackTimer = null;
      }
      fb.style.color = color || "#cbd5e1";
      fb.textContent = msg;
      if (autoClearMs && autoClearMs > 0) {
        const t = setTimeout(function () {
          fb.textContent = "";
          if (timerRefName === "bet") betFeedbackTimer = null;
          else if (timerRefName === "wallet") walletFeedbackTimer = null;
          else if (timerRefName === "ref") refFeedbackTimer = null;
        }, autoClearMs);
        if (timerRefName === "bet") betFeedbackTimer = t;
        else if (timerRefName === "wallet") walletFeedbackTimer = t;
        else if (timerRefName === "ref") refFeedbackTimer = t;
      }
    }

    function setBetFeedback(msg, color, autoClearMs) {
      setTimedText("bet-feedback", "bet", msg, color, autoClearMs);
    }

    function setWalletFeedback(msg, color, autoClearMs) {
      setTimedText("wallet-feedback", "wallet", msg, color, autoClearMs);
    }

    function setRefFeedback(msg, color, autoClearMs) {
      setTimedText("ref-feedback", "ref", msg, color, autoClearMs);
    }

        document.querySelectorAll(".nav-btn[data-sec]").forEach(function (btn) {
      btn.onclick = function () {
        document.querySelectorAll(".nav-btn[data-sec]").forEach(function (b) { b.classList.remove("active"); });
        btn.classList.add("active");
        const target = btn.dataset.sec;
        ["sec-play", "sec-wallet", "sec-refs", "sec-results"].forEach(function (id) {
          document.getElementById(id).style.display = id === target ? "block" : "none";
        });
        setBetFeedback("", "#cbd5e1", 0);
        setWalletFeedback("", "#cbd5e1", 0);
        setRefFeedback("", "#cbd5e1", 0);

        if (target !== "sec-wallet") {
          const depRefEl = document.getElementById("dep-ref");
          const wdrAmtEl = document.getElementById("wdr-amount");
          const wdrDestEl = document.getElementById("wdr-dest");
          if (depRefEl) depRefEl.value = "";
          if (wdrAmtEl) wdrAmtEl.value = "";
          if (wdrDestEl) wdrDestEl.value = "";
        }

        if (target === "sec-wallet") {
          refreshState(false, false);
        }
      };
    });

    let currentPool = "color";
    let currentSelection = "red";
    let shownSettledRoundId = null;
        let activeBannerSummary = null;

    function formatOutcomeEs(lrs) {
      const col = colorFromWinNum(lrs.winning_number, lrs.winning_color);
      const sz = sizeFromWinNum(lrs.winning_number, lrs.winning_size);
      return (col === "blue" ? "Azul" : "Rojo") + " " + (sz === "big" ? "Grande" : "Pequeño");
    }

    function renderTopGainBanner() {
      const gainBanner = document.getElementById("round-gain-banner");
      const gainMain = document.getElementById("round-gain-main");
      if (!gainBanner || !gainMain) return;
      if (!activeBannerSummary || Number(activeBannerSummary.net_added) <= 0) {
        gainBanner.style.display = "none";
        gainMain.textContent = "";
        return;
      }
        function fmtDec(val, dec = 2) {
        const n = Number(val);
        if (!Number.isFinite(n)) return (0).toFixed(dec);
        const s = n.toFixed(dec);
        return dec > 2 ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
      }

      const lrs = activeBannerSummary;
      const wonVal = Number(lrs.won_amount || 0);
      const refVal = Number(lrs.ref_amount || 0);
      const totalVal = Math.max(Number(lrs.net_added || 0), wonVal + refVal);

      const parts = [];
      if (wonVal > 0) parts.push("Ap: +" + wonVal.toFixed(2));
      if (refVal > 0) parts.push("Ref: +" + fmtDec(refVal, 4));
      const totalStr = fmtDec(totalVal, 2);

      gainMain.innerHTML =
        "R#" + lrs.round_number +
        " (" + formatOutcomeEs(lrs) + ") <strong>+" + totalStr + "</strong>" +
        (parts.length ? " · " + parts.join(" · ") : "");
      gainBanner.style.display = "block";

    }
    let isRefreshing = false;
    let refreshInFlight = null;
    let pollTimer = null;
    let roundData = null;
    let serverOffset = 0;
    
    function esc(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function parseNum(v) {
      const n = Number(String(v || "").trim().replace(",", "."));
      return Number.isFinite(n) ? n : NaN;
    }

    const POOL_OPTIONS = {
      color: [
        { val: "red", label: "🔴 Rojo (0•2•4•6•8)", fixedPct: "190%" },
        { val: "blue", label: "🔵 Azul (1•3•5•7•9)", fixedPct: "190%" }
      ],
      size: [
        { val: "small", label: "🔽 Pequeño (0–4)", fixedPct: "190%" },
        { val: "big", label: "🔼 Grande (5–9)", fixedPct: "190%" }
      ]
    };

    function sizeFromWinNum(winNum, winningSize) {
      if (winningSize === "small" || winningSize === "big") return winningSize;
      const n = Number(winNum);
      if (!Number.isFinite(n)) return "small";
      return n <= 4 ? "small" : "big";
    }

      function formatSizeEs(s) {
      return s === "big" ? "🔼 Grande" : "🔽 Pequeño";
    }


    function colorFromWinNum(winNum, winningColor) {
      if (winningColor === "red" || winningColor === "blue") return winningColor;
      const n = Number(winNum);
      if (!Number.isFinite(n)) return "red";
      return n % 2 === 0 ? "red" : "blue";
    }

    function formatColorEs(c) {
      return c === "blue" ? "Azul" : "Rojo";
    }

    function colorDotClass(c) {
      return c === "blue" ? "dot-blue" : "dot-red";
    }

    function renderOptions() {
      const box = document.getElementById("options-container");
      box.className = "grid-opts";
      const list = POOL_OPTIONS[currentPool] || POOL_OPTIONS.color;
      if (!list.some(function (o) { return o.val === currentSelection; })) {
        currentSelection = list[0].val;
      }
      box.innerHTML = "";
      list.forEach(function (opt) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "opt" + (opt.val === currentSelection ? " selected" : "");
        btn.innerHTML =
          "<div>" + opt.label + "</div>" +
          '<div style="font-size:11px;opacity:0.85;margin-top:3px;">' + opt.fixedPct + "</div>";
        btn.onclick = function () {
          currentSelection = opt.val;
          renderOptions();
          setBetFeedback("", "#cbd5e1", 0);
        };
        box.appendChild(btn);
      });
    }

    document.querySelectorAll(".tab[data-pool]").forEach(function (tab) {
      tab.onclick = function () {
        document.querySelectorAll(".tab[data-pool]").forEach(function (t) { t.classList.remove("active"); });
        tab.classList.add("active");
        currentPool = tab.dataset.pool;
        renderOptions();
        setBetFeedback("", "#cbd5e1", 0);
      };
    });

    document.getElementById("wtab-dep").onclick = function () {
      document.getElementById("wtab-dep").classList.add("active");
      document.getElementById("wtab-wdr").classList.remove("active");
      document.getElementById("form-deposit").style.display = "block";
      document.getElementById("form-withdraw").style.display = "none";
      setWalletFeedback("", "#cbd5e1", 0);
    };

    document.getElementById("wtab-wdr").onclick = function () {
      document.getElementById("wtab-wdr").classList.add("active");
      document.getElementById("wtab-dep").classList.remove("active");
      document.getElementById("form-withdraw").style.display = "block";
      document.getElementById("form-deposit").style.display = "none";
      setWalletFeedback("", "#cbd5e1", 0);
    };

    document.querySelectorAll(".amt-btn").forEach(function (b) {
      b.onclick = function () {
        document.getElementById("bet-amount").value = b.dataset.amt;
        setBetFeedback("", "#cbd5e1", 0);
      };
    });

    document.getElementById("bet-amount").addEventListener("input", function () {
      setBetFeedback("", "#cbd5e1", 0);
    });

    ["dep-ref", "wdr-amount", "wdr-dest"].forEach(function (id) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("input", function () {
          setWalletFeedback("", "#cbd5e1", 0);
        });
      }
    });

    async function copyTextWithFeedback(text, btnEl, onFeedback, okMsg) {
      let copied = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch (e) {}
      if (!copied) {
        try {
          const ta = document.createElement("textarea");
          ta.value = text;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand("copy");
          document.body.removeChild(ta);
        } catch (e) {}
      }
      if (copied) {
        const prev = btnEl.textContent;
        btnEl.textContent = "¡Copiado!";
        onFeedback(okMsg, "#86efac", 3500);
        setTimeout(function () { btnEl.textContent = prev; }, 1800);
      } else {
        onFeedback("Mantén presionado el texto para copiarlo.", "#fca5a5", 4000);
      }
    }

    document.getElementById("btn-copy-addr").onclick = function () {
      const addr = document.getElementById("deposit-address-text").textContent.trim();
      copyTextWithFeedback(
        addr,
        document.getElementById("btn-copy-addr"),
        setWalletFeedback,
        "Dirección USDT BEP20 copiada al portapapeles."
      );
    };

    document.getElementById("btn-copy-ref").onclick = function () {
      const link = document.getElementById("ref-link-text").textContent.trim();
      copyTextWithFeedback(
        link,
        document.getElementById("btn-copy-ref"),
        setRefFeedback,
        "Enlace de referido copiado al portapapeles."
      );
    };

let hasServerOffsetSample = false;
let lastKnownRoundNumber = null;
let lastTopResultRound = null;
let settlePollTimer = null;
let settlePollAttempts = 0;
let burstTriggeredForRoundId = null;

function stopSettleBurst() {
  if (settlePollTimer) {
    clearInterval(settlePollTimer);
    settlePollTimer = null;
  }
  settlePollAttempts = 0;
}

function startSettleBurst(roundId) {
  if (settlePollTimer) return;
  if (roundId && burstTriggeredForRoundId === roundId) return;
  burstTriggeredForRoundId = roundId || null;
  settlePollAttempts = 0;
  settlePollTimer = setInterval(function () {
    if (typeof document !== "undefined" && document.hidden) return;
    settlePollAttempts += 1;
    if (settlePollAttempts > 20) {
      stopSettleBurst();
      return;
    }
    if (!isRefreshing) {
      refreshState(true, true);
    }
  }, 750);
}

async function refreshState(lite = true, silent = false) {
  if (silent && typeof document !== "undefined" && document.hidden) return;
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    isRefreshing = true;
    try {
      const tBefore = Date.now();
      const headers = initData ? { "X-Telegram-Init-Data": initData } : {};
      const endpoint = lite ? "/api/state?lite=1" : "/api/state";
      const res = await fetch(endpoint, { headers: headers, cache: "no-store" });
      const tAfter = Date.now();
      const data = await res.json();
      if (!data.ok) return;

      const rttMs = Math.max(0, tAfter - tBefore);
      const midClientTime = Math.round((tBefore + tAfter) / 2);
      const rawOffset = Number(data.server_time) - midClientTime;
      if (!hasServerOffsetSample) {
        serverOffset = rawOffset;
        hasServerOffsetSample = true;
      } else if (rttMs < 1200) {
        // Si la respuesta llegó rápido, acercamos el offset con firmeza para evitar retrasos de segundos
        serverOffset = Math.round(serverOffset * 0.25 + rawOffset * 0.75);
      } else {
        serverOffset = Math.round(serverOffset * 0.7 + rawOffset * 0.3);
      }

      const prevRoundNum = lastKnownRoundNumber;
      const prevRoundId = roundData ? roundData.round_id : null;
      roundData = data.round;
      if (roundData && roundData.round_id && roundData.round_id !== prevRoundId) {
        burstTriggeredForRoundId = null;
      }
      if (roundData && typeof roundData.round_number !== "undefined") {
        lastKnownRoundNumber = roundData.round_number;
      }

      renderOptions();

      const recentBox = document.getElementById("recent-list");
      if (recentBox) {
        const rows = Array.isArray(data.recent) ? data.recent : [];
        const topRound = rows.length > 0 ? rows[0].round_number : null;

        if (
          topRound !== null &&
          ((lastTopResultRound !== null && topRound !== lastTopResultRound) ||
            (prevRoundNum !== null && roundData && prevRoundNum !== roundData.round_number))
        ) {
          stopSettleBurst();
        }
        if (topRound !== null) {
          lastTopResultRound = topRound;
        }

        if (rows.length === 0) {
          recentBox.textContent = "Aún no hay rondas liquidadas.";
        } else {
          recentBox.innerHTML = rows.map(function (r) {
            const col = colorFromWinNum(r.winning_number, r.winning_color);
            const colLabel = formatColorEs(col);
            const sz = sizeFromWinNum(r.winning_number, r.winning_size);
            const szLabel = formatSizeEs(sz);
            return (
              '<div style="padding:5px 0;border-bottom:1px solid #1e2d48;display:flex;align-items:center;justify-content:flex-start;gap:10px;font-size:12px;">' +
              '<strong style="font-size:12px;white-space:nowrap;min-width:74px;">Ronda #' + r.round_number + "</strong>" +
              '<div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">' +
              '<span class="pill" style="padding:2px 7px;font-size:11px;margin:0;font-weight:700;">' + r.winning_number + "</span>" +
              '<span class="pill" style="padding:2px 7px;font-size:11px;margin:0;"><span class="dot ' + colorDotClass(col) + '"></span>' + colLabel + "</span>" +
              '<span class="pill" style="padding:2px 7px;font-size:11px;margin:0;">' + szLabel + "</span>" +
              "</div>" +
              "</div>"
            );
          }).join("");
        }
      }

      if (data.user) {
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.user.balance).toFixed(2);
          if (data.user.referrals) {
          const r = data.user.referrals;
          document.getElementById("ref-earnings-view").textContent =
            "Ganancias totales por referidos: " + Number(r.total_earnings || 0).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
          document.getElementById("ref-l1-count").textContent = String(r.l1_count ?? 0);
          document.getElementById("ref-l2-count").textContent = String(r.l2_count ?? 0);
          document.getElementById("ref-l1-earnings").textContent = Number(r.l1_earnings || 0).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
          document.getElementById("ref-l2-earnings").textContent = Number(r.l2_earnings || 0).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        } else if (typeof data.user.referral_earnings === "number") {
          document.getElementById("ref-earnings-view").textContent =
            "Ganancias totales por referidos: " + Number(data.user.referral_earnings).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        }

        const lrs = data.user.last_round_summary;
        if (lrs && Number(lrs.net_added) > 0) {
          if (!activeBannerSummary || activeBannerSummary.round_id !== lrs.round_id) {
            activeBannerSummary = {
              round_id: lrs.round_id,
              round_number: lrs.round_number,
              winning_number: lrs.winning_number,
              winning_color: lrs.winning_color,
              winning_size: lrs.winning_size,
              won_amount: Number(lrs.won_amount || 0),
              ref_amount: Number(lrs.ref_amount || 0),
              net_added: Number(lrs.net_added || 0),
              expires_at: Number(lrs.next_round_settle_at || 0),
            };
          } else if (lrs.next_round_settle_at) {
            activeBannerSummary.expires_at = Number(lrs.next_round_settle_at);
          }
        } else if (
          activeBannerSummary &&
          (!lrs || (lrs.round_id && lrs.round_id !== activeBannerSummary.round_id && Number(lrs.net_added || 0) <= 0))
        ) {
          activeBannerSummary = null;
        }
        renderTopGainBanner();
        const prevBox = document.getElementById("prev-round-history");
        if (prevBox) {
          const prevBets = Array.isArray(lrs?.prev_bets) ? lrs.prev_bets : [];
          if (!lrs || prevBets.length === 0) {
            prevBox.style.display = "none";
            prevBox.innerHTML = "";
          } else {
            const grouped = {
              red: { name: "Rojo", amt: 0, pay: 0, won: false, count: 0 },
              blue: { name: "Azul", amt: 0, pay: 0, won: false, count: 0 },
              small: { name: "Pequeño", amt: 0, pay: 0, won: false, count: 0 },
              big: { name: "Grande", amt: 0, pay: 0, won: false, count: 0 },
            };
            prevBets.forEach(function (pb) {
              const g = grouped[pb.selection];
              if (!g) return;
              g.count += 1;
              g.amt += Number(pb.amount || 0);
              if (pb.status === "won") {
                g.won = true;
                g.pay += Number(pb.payout_amount || 0);
              }
            });
            const chips = ["red", "blue", "small", "big"]
              .filter(function (k) { return grouped[k].count > 0; })
              .map(function (k) {
                const g = grouped[k];
                return g.won
                  ? '<span class="pill">' + g.name + " (" + g.amt.toFixed(2) + ") ✅ +" + g.pay.toFixed(2) + "</span>"
                  : '<span class="pill">' + g.name + " (" + g.amt.toFixed(2) + ") ❌</span>";
              });
            prevBox.innerHTML =
              '<div style="margin-bottom:4px;color:#cbd5e1;"><strong>Ronda anterior [' + formatOutcomeEs(lrs) + "]</strong></div>" +
              "<div>" + chips.join(" ") + "</div>";
            prevBox.style.display = "block";
          }
        }
        
        if (typeof data.user.remaining_24h === "number") {
          const limEl = document.getElementById("limit-24h-info");
          if (limEl) {
            limEl.textContent =
              "Disponible en 24h: " + Number(data.user.remaining_24h).toFixed(2) + " USDT BEP20";
          }
        }

        const betsBox = document.getElementById("my-bets");
        if (!data.user.round_bets || data.user.round_bets.length === 0) {
          betsBox.textContent = "Ninguna aún";
        } else {
          const sums = { red: 0, blue: 0, small: 0, big: 0 };
          data.user.round_bets.forEach(function (b) {
            if (Object.prototype.hasOwnProperty.call(sums, b.selection)) {
              sums[b.selection] += Number(b.amount) || 0;
            }
          });
          const labels = [
            ["red", "Rojo"],
            ["blue", "Azul"],
            ["small", "Pequeño"],
            ["big", "Grande"],
          ];
          const items = labels
            .filter(function ([k]) { return sums[k] > 0; })
            .map(function ([k, name]) {
              return '<span class="pill">' + name + ": " + sums[k].toFixed(2) + "</span>";
            });
          betsBox.innerHTML = items.length ? items.join(" ") : "Ninguna aún";
        }

        if (!lite) {
          const depBox = document.getElementById("deposits-list");
          const wdrBox = document.getElementById("withdrawals-list");
          const deps = data.user.deposits || [];
          const wdrs = data.user.withdrawals || [];

               if (depBox) {
                if (deps.length === 0) {
                  depBox.textContent = "Sin depósitos recientes.";
                } else {
                  depBox.innerHTML = deps.map(function (d) {
                    const refShort = d.tx_reference
                      ? String(d.tx_reference).slice(0, 10) + "..."
                      : "";
                    return (
                      '<div style="padding:5px 0;border-bottom:1px solid #1e2d48;">' +
                      "<strong>+" + Number(d.amount).toFixed(2) + " " + esc(d.method || "USDT BEP20") + "</strong> · " +
                      "<span>[" + esc(d.status || "") + "]</span>" +
                      (refShort ? '<div style="font-size:11px;color:#94a3b8;">TX: ' + esc(refShort) + "</div>" : "") +
                      "</div>"
                    );
                  }).join("");
                }
              }

              if (wdrBox) {
                if (wdrs.length === 0) {
                  wdrBox.textContent = "Sin retiros recientes.";
                } else {
                  wdrBox.innerHTML = wdrs.map(function (w) {
                    const destShort = w.destination
                      ? String(w.destination).slice(0, 6) + "..." + String(w.destination).slice(-4)
                      : "";
                    const txShort = w.tx_hash
                      ? String(w.tx_hash).slice(0, 10) + "..."
                      : "";
                    return (
                      '<div style="padding:5px 0;border-bottom:1px solid #1e2d48;">' +
                      "<strong>-" + Number(w.amount).toFixed(2) + " " + esc(w.method || "USDT BEP20") + "</strong> · " +
                      "<span>[" + esc(w.status || "") + "]</span>" +
                      '<div style="font-size:11px;color:#94a3b8;">' +
                      (destShort ? "Destino: " + esc(destShort) : "") +
                      (txShort ? " · TX: " + esc(txShort) : "") +
                      "</div></div>"
                    );
                  }).join("");
                }
              }
            }
          }

      updateClock();
    } catch (e) {
      if (!silent) console.error("Error refrescando estado:", e);
    } finally {
      isRefreshing = false;
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

const ROUND_SECONDS = 180;

function updateClock() {
  const btn = document.getElementById("btn-place-bet");
  const badge = document.getElementById("status-badge");
  if (!roundData) return;

  const estNow = Date.now() + serverOffset;
    if (activeBannerSummary && activeBannerSummary.expires_at > 0 && estNow >= activeBannerSummary.expires_at) {
    activeBannerSummary = null;
    renderTopGainBanner();
  }
  const remainingMs = roundData.settle_at - estNow;
  let secsLeft;
  let isLocked = roundData.status !== "open" || estNow >= roundData.lock_at;

    if (remainingMs > 0) {
    secsLeft = Math.ceil(remainingMs / 1000);
    if (roundData.status === "open") {
      stopSettleBurst();
    }
  } else {
    const elapsedAfterSettle = Math.max(0, -remainingMs);
    const intoNextCycleMs = elapsedAfterSettle % (ROUND_SECONDS * 1000);
    secsLeft = ROUND_SECONDS - Math.floor(intoNextCycleMs / 1000);
    if (secsLeft <= 0) secsLeft = ROUND_SECONDS;
    if (secsLeft > ROUND_SECONDS) secsLeft = ROUND_SECONDS;
    isLocked = false;

    startSettleBurst(roundData.round_id);
  }

  document.getElementById("round-info").textContent =
    "🌀 Ronda #" + roundData.round_number + " • ⏳️ Cierra en " + secsLeft + "s";

  if (isLocked) {
    badge.textContent = "🛑 Apuestas bloqueadas (10s)";
    badge.className = "badge locked";
    btn.disabled = true;
  } else {
    badge.textContent = "🟢 Apuestas abiertas";
    badge.className = "badge";
    btn.disabled = false;
  }
}
    
      document.getElementById("btn-place-bet").onclick = async function () {
      const amount = parseNum(document.getElementById("bet-amount").value);
      setBetFeedback("Enviando apuesta...", "#cbd5e1", 0);
      try {
        const res = await fetch("/api/bet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData: initData, pool: currentPool, selection: currentSelection, amount: amount })
        });
        const data = await res.json();
        if (!data.ok) {
          setBetFeedback(data.error || "No se pudo apostar", "#fca5a5", 4500);
          return;
        }
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.balance).toFixed(2);
        setBetFeedback(
          "Apuesta registrada: " + data.pool + " → " + data.selection + " (" + Number(data.amount).toFixed(2) + ")",
          "#86efac",
          3500
        );
        await refreshState(true, false);
      } catch (e) {
        setBetFeedback("Error de red", "#fca5a5", 4500);
      }
    };

    document.getElementById("btn-deposit").onclick = async function () {
      const tx_reference = document.getElementById("dep-ref").value.trim();
      setWalletFeedback("Verificando transacción BEP20 en BSC...", "#cbd5e1", 0);
      try {
        const res = await fetch("/api/wallet/deposit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData: initData, tx_reference: tx_reference })
        });
        const data = await res.json();
        if (!data.ok) {
          setWalletFeedback(data.error || "Error al verificar depósito", "#fca5a5", 5500);
          return;
        }
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.balance).toFixed(2);
        setWalletFeedback(
          "Acreditado +" + Number(data.amount).toFixed(2) + " USDT BEP20 (TX: " + data.tx_hash + ")",
          "#86efac",
          4500
        );
        document.getElementById("dep-ref").value = "";
        await refreshState(false, false);
      } catch (e) {
        setWalletFeedback("Error de red", "#fca5a5", 5500);
      }
    };

    document.getElementById("btn-withdraw").onclick = async function () {
      const amount = parseNum(document.getElementById("wdr-amount").value);
      const destination = document.getElementById("wdr-dest").value.trim();
      setWalletFeedback("Enviando transferencia USDT BEP20...", "#cbd5e1", 0);
      try {
        const res = await fetch("/api/wallet/withdraw", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ initData: initData, amount: amount, destination: destination })
        });
        const data = await res.json();
        if (!data.ok) {
          setWalletFeedback(data.error || "Error al retirar", "#fca5a5", 5500);
          return;
        }
        document.getElementById("balance-view").textContent = "Saldo: " + Number(data.balance).toFixed(2);
        setWalletFeedback(
          "Retiro enviado -" + Number(data.amount).toFixed(2) + " USDT BEP20 (TX: " + data.tx_hash + ")",
          "#86efac",
          4500
        );
        document.getElementById("wdr-amount").value = "";
        document.getElementById("wdr-dest").value = "";
        await refreshState(false, false);
      } catch (e) {
        setWalletFeedback("Error de red", "#fca5a5", 5500);
      }
    };

    renderOptions();
    refreshState(false, false);
    setInterval(updateClock, 250);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () { refreshState(true, true); }, 25000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        refreshState(true, true);
      }
    });
  </script>
</body>
</html>`;
}
