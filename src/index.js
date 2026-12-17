import { keccak_256 } from "@noble/hashes/sha3";
import { secp256k1 } from "@noble/curves/secp256k1";

const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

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
  roundId: null,
  expiresAt: 0,
  payload: null,
};

async function getCachedPublicState(roundId, loadFreshPublicState) {
  const now = Date.now();
  if (
    publicStateCache.payload &&
    publicStateCache.roundId === roundId &&
    now < publicStateCache.expiresAt
  ) {
    return publicStateCache.payload;
  }

  const fresh = await loadFreshPublicState();
  publicStateCache = {
    roundId,
    expiresAt: Date.now() + PUBLIC_STATE_CACHE_TTL_MS,
    payload: fresh,
  };
  return fresh;
}

const lockedRoundIds = new Set();
let adminRefTableReady = false;
const precalculatingRoundIds = new Set();
const CHANNEL_PUBLISH_DELAY_MS = 150;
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

const settlingPromises = new Map();

function triggerBackgroundRoundSettlement(env, ctx) {
  const existing = settlingPromises.get("active");
  if (existing) return existing;

  const task = (async () => {
    try {
      await processRoundLifecycle(env, false, ctx);
    } finally {
      settlingPromises.delete("active");
    }
  })();

  settlingPromises.set("active", task);
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
  }
  return task;
}

const VALID_SELECTIONS = {
  color: new Set(POOL_OPTIONS.color),
  size: new Set(POOL_OPTIONS.size),
};

const MIN_BET_AMOUNT = 0.1;
const MIN_DEPOSIT_AMOUNT = 1.0;
const MIN_WITHDRAW_AMOUNT = 2.0;
const MAX_WITHDRAW_AMOUNT = 50.0;
const DAILY_WITHDRAW_LIMIT_24H = 150.0;
const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
const TRANSFER_FEE_RATE = 0.01;  // 1% transferencia interna
const WITHDRAW_FEE_RATE = 0.01;  // 1% retiro BEP20 (descontado del monto retirado)

// Conteo lineal de rondas desde 1 (sin reinicios automáticos por ciclo)
const START_ROUND_NUMBER = 1;

function formatDisplayRoundNumber(rawRoundNumber) {
  const n = Number(rawRoundNumber);
  return Number.isInteger(n) && n > 0 ? n : START_ROUND_NUMBER;
}

// Margen de seguridad de gas en BNB (wallet caliente) y envío diario a wallet fría
const MIN_BNB_GAS_BUFFER = 0.0002;
const LOW_BNB_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 horas entre alertas de BNB bajo
const DAILY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
const WALLET_METHOD = "USDT BEP20";
const DEFAULT_BSC_RPC = "https://bsc-dataseed.binance.org";
const DEFAULT_USDT_BEP20_CONTRACT = "0x55d398326f99059fF775485246999027B3197955";
const USDT_DECIMALS = 18;
const TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export default {
  async fetch(request, env, ctx) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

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
      try {
        const now = Date.now();
        let round = await getActiveRound(env.DB_BETS);
        if (!round) {
          round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
        }
        if (!round) {
          return jsonResponse(
            { ok: false, error: "No se pudo inicializar la ronda activa. Inténtalo de nuevo." },
            503
          );
        }

        if (round && now >= round.settle_at) {
          const settleBg = triggerBackgroundRoundSettlement(env, ctx);
          if (!ctx || typeof ctx.waitUntil !== "function") {
            await settleBg;
          }
          publicStateCache.expiresAt = 0;
          userMetaCache.clear();
        } else if (
          round &&
          now >= round.lock_at &&
          now < round.settle_at &&
          round.status === "open" &&
          !lockedRoundIds.has(round.round_id)
        ) {
          lockedRoundIds.add(round.round_id);
          if (lockedRoundIds.size > 200) {
            lockedRoundIds.clear();
            lockedRoundIds.add(round.round_id);
          }

          const lockTask = (async () => {
            await env.DB_BETS.prepare(
              `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
            )
              .bind(round.round_id)
              .run();
            await precomputeRoundOutcomeInRow(env.DB_BETS, round);
          })();

          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(lockTask);
          } else {
            await lockTask;
          }
        }

        const liteMode = url.searchParams.get("lite") === "1";

        const publicData = await getCachedPublicState(round.round_id, async () => {
          const [totals, recentRows] = await Promise.all([
            getRoundPoolTotals(env.DB_BETS, round.round_id),
            env.DB_BETS.prepare(
              `SELECT round_number, winning_number, winning_size, winning_color, total_volume, settled_at
               FROM rounds WHERE status = 'settled' ORDER BY round_number DESC LIMIT 10`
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
              400,
              async () =>
                await env.DB_BETS.prepare(
                  `SELECT round_id, round_number, winning_number, winning_color, winning_size, settled_at
                   FROM rounds WHERE status = 'settled' ORDER BY round_number DESC LIMIT 1`
                ).first()
            );

            if (lastSettledRound) {
              lastRoundSummary = await getCachedUserMeta(
                `lrs:${uid}:${lastSettledRound.round_id}`,
                500,
                async () => {
                  const [wonRow, refRow] = await Promise.all([
                    env.DB_BETS.prepare(
                      `SELECT COALESCE(ROUND(SUM(payout_amount), 4), 0) AS won_sum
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

                  const wonAmount = round4(wonRow?.won_sum || 0);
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

            let userRow = await env.DB_CORE.prepare(
              `SELECT telegram_id, balance, locked_balance, referral_earnings, ref_l1_earnings, ref_l2_earnings
               FROM users WHERE telegram_id = ?`
            )
              .bind(uid)
              .first();

            if (!userRow) {
              const safeFirst = sanitizeDisplayName(verified.user.first_name || "Admin");
              const safeUser =
                typeof verified.user.username === "string" && verified.user.username.trim()
                  ? verified.user.username.trim()
                  : null;
              await env.DB_CORE.prepare(
                `INSERT OR IGNORE INTO users
                  (telegram_id, username, first_name, referrer_l1, referrer_l2, balance, locked_balance, referral_earnings, ref_l1_earnings, ref_l2_earnings, status, created_at, updated_at)
                 VALUES (?, ?, ?, NULL, NULL, 0, 0, 0, 0, 0, 'active', ?, ?)`
              )
                .bind(uid, safeUser, safeFirst, now, now)
                .run();

              userRow = {
                telegram_id: uid,
                balance: 0,
                locked_balance: 0,
                referral_earnings: 0,
                ref_l1_earnings: 0,
                ref_l2_earnings: 0,
              };
            }

            if (userRow) {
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
              let transfers = [];
              let used24h = null;
              let usedTrf24h = null;

              if (!liteMode) {
                const [u24, t24, myDeposits, myWithdrawals, myTransfers] = await Promise.all([
                  getWithdrawn24h(env.DB_LEDGER, uid, now),
                  getTransferred24h(env.DB_LEDGER, uid, now),
                  env.DB_LEDGER.prepare(
                    `SELECT deposit_id, amount, method, tx_reference, status, created_at FROM deposits WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 5`
                  )
                    .bind(uid)
                    .all(),
                  env.DB_LEDGER.prepare(
                    `SELECT withdrawal_id, amount, method, destination, tx_hash, status, created_at FROM withdrawals WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 5`
                  )
                    .bind(uid)
                    .all(),
                  env.DB_LEDGER.prepare(
                 `SELECT entry_id, type, amount, description, created_at FROM ledger_entries WHERE telegram_id = ? AND type IN ('transfer_out', 'transfer_in') ORDER BY created_at DESC LIMIT 5`
                 )
                    .bind(uid)
                    .all(),
                ]);
                used24h = u24;
                usedTrf24h = t24;
                deposits = myDeposits.results || [];
                withdrawals = myWithdrawals.results || [];
                transfers = myTransfers.results || [];
              }

              const l1Earnings = round4(userRow.ref_l1_earnings);
              const l2Earnings = round4(userRow.ref_l2_earnings);
              const totalRefEarnings = round4(l1Earnings + l2Earnings);
              const formattedLastRoundSummary = lastRoundSummary
                ? {
                    ...lastRoundSummary,
                    round_number: formatDisplayRoundNumber(lastRoundSummary.round_number),
                  }
                : null;

              userState = {
                telegram_id: userRow.telegram_id,
                balance: round4(userRow.balance),
                locked_balance: round4(userRow.locked_balance),
                referral_earnings: totalRefEarnings,
                referrals: {
                  l1_count: Number(l1CountRow?.cnt || 0),
                  l2_count: Number(l2CountRow?.cnt || 0),
                  l1_earnings: l1Earnings,
                  l2_earnings: l2Earnings,
                  total_earnings: totalRefEarnings,
                },
                last_round_summary: formattedLastRoundSummary,

                withdrawn_24h: typeof used24h === "number" ? round4(used24h) : undefined,
                remaining_24h:
                  typeof used24h === "number"
                    ? round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - used24h))
                    : undefined,
                transferred_24h: typeof usedTrf24h === "number" ? round4(usedTrf24h) : undefined,
                remaining_transfer_24h:
                  typeof usedTrf24h === "number"
                    ? round4(Math.max(0, DAILY_TRANSFER_LIMIT_24H - usedTrf24h))
                    : undefined,

                round_bets: myBetsRes.results || [],
                deposits,
                withdrawals,
                transfers,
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
  } catch (err) { 
    return jsonResponse({ ok: false, error: err.message }, 500);
  }
}

    if (request.method === "POST" && url.pathname === "/api/bet") {
      return await handlePlaceBet(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/api/wallet/deposit") {
      return await handleAutoDeposit(request, env);
    }

    if (request.method === "POST" && url.pathname === "/api/wallet/withdraw") {
    return await handleAutoWithdraw(request, env, ctx);
   }
   
    if (request.method === "POST" && url.pathname === "/api/wallet/transfer") {
      return await handleInternalTransfer(request, env);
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
        ctx.waitUntil(runScheduledTasks(event, env, ctx));
        },
      };

  async function reconcilePendingWithdrawals(env, limit = 10) {
  const rows = await env.DB_LEDGER.prepare(
    `SELECT withdrawal_id, telegram_id, amount, destination, tx_hash, created_at
       FROM withdrawals
      WHERE status = 'processing'
        AND tx_hash IS NOT NULL
      ORDER BY created_at ASC
      LIMIT ?`
  )
    .bind(limit)
    .all();

  const pending = rows?.results || [];
  if (!pending.length) return;

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const now = Date.now();
  const staleAfterMs = 15 * 60 * 1000;
  const staleAlertCooldownMs = 30 * 60 * 1000;

  for (const w of pending) {
    try {
      const receipt = await bscRpc(rpcUrl, "eth_getTransactionReceipt", [w.tx_hash]);

      if (receipt && typeof receipt.status === "string") {
        const isOk = receipt.status.toLowerCase() === "0x1";
        const grossAmount = round4(Number(w.amount || 0));
        const destination = String(w.destination || "");
        const telegramId = Number(w.telegram_id);

        if (isOk) {
          const claimRes = await env.DB_LEDGER.prepare(
            `UPDATE withdrawals
                SET status = 'sent', processed_at = ?
              WHERE withdrawal_id = ? AND status = 'processing'`
          )
            .bind(now, w.withdrawal_id)
            .run();

          if ((claimRes?.meta?.changes ?? 0) > 0) {
            const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
              .bind(telegramId)
              .first();
            const balAfter = round4(u?.balance ?? 0);

            await env.DB_LEDGER.prepare(
              `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
               VALUES (?, ?, 'withdrawal_sent', ?, ?, ?, ?, ?)`
            )
              .bind(
                `WS_${w.withdrawal_id}`,
                telegramId,
                -grossAmount,
                balAfter,
                w.withdrawal_id,
                `Retiro confirmado en cadena ${WALLET_METHOD} (${String(w.tx_hash).slice(0, 12)}...)`,
                now
              )
              .run()
              .catch(() => {});

            const wdrTt = BigInt(Math.round(grossAmount * 10000));
            const wdrFeeTt = (wdrTt * 10n) / 1000n;
            const feeAmount = round4(Number(wdrFeeTt) / 10000);
            const netSendAmount = round4(Number(wdrTt - wdrFeeTt) / 10000);

            if (feeAmount > 0) {
              await env.DB_HISTORY.prepare(
                `INSERT OR IGNORE INTO house_withdrawal_fees (fee_id, withdrawal_id, telegram_id, gross_amount, fee_amount, net_sent, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
              )
                .bind(`WF_${w.withdrawal_id}`, w.withdrawal_id, telegramId, grossAmount, feeAmount, netSendAmount, now)
                .run()
                .catch(() => {});
            }

            try {
              await notifyIfHotBnbLow(env, `retiro ${w.withdrawal_id}`);
            } catch {}

            try {
              await publishUserWithdrawalToChannel(env, telegramId, grossAmount, destination, w.tx_hash);
            } catch {}
          }
        } else {
          const claimFailRes = await env.DB_LEDGER.prepare(
            `UPDATE withdrawals
                SET status = 'failed', processed_at = ?
              WHERE withdrawal_id = ? AND status = 'processing'`
          )
            .bind(now, w.withdrawal_id)
            .run();

          if ((claimFailRes?.meta?.changes ?? 0) > 0) {
            const refundedOk = await refundUserBalanceWithRetry(
              env.DB_CORE,
              env,
              telegramId,
              grossAmount,
              w.withdrawal_id
            );

            if (refundedOk) {
              const uAfterRefund = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
                .bind(telegramId)
                .first();
              const balRestored = round4(uAfterRefund?.balance ?? grossAmount);

              await env.DB_LEDGER.prepare(
                `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
                 VALUES (?, ?, 'withdrawal_refund', ?, ?, ?, ?, ?)`
              )
                .bind(
                  `WR_${w.withdrawal_id}`,
                  telegramId,
                  grossAmount,
                  balRestored,
                  w.withdrawal_id,
                  `Reembolso por transacción revertida en BSC (${receipt.status})`,
                  now
                )
                .run()
                .catch(() => {});
            } else {
              const uCurrent = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
                .bind(telegramId)
                .first();
              const balCurrent = round4(uCurrent?.balance ?? 0);

              await env.DB_LEDGER.prepare(
                `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
                 VALUES (?, ?, 'withdrawal_refund_pending', ?, ?, ?, ?, ?)`
              )
                .bind(
                  `WR_PEND_${w.withdrawal_id}`,
                  telegramId,
                  grossAmount,
                  balCurrent,
                  w.withdrawal_id,
                  `Reembolso pendiente tras reversión BSC (${receipt.status}) — revisar saldo`,
                  now
                )
                .run()
                .catch(() => {});

              await notifyAdmins(env, {
                text:
                  `🚨 <b>Reembolso pendiente en conciliación</b> <code>${escapeHtml(w.withdrawal_id)}</code>\n` +
                  `Usuario: <code>${escapeHtml(String(telegramId))}</code> · Monto: <b>${grossAmount.toFixed(4)}</b>\n` +
                  `TX revertida (<code>${escapeHtml(receipt.status)}</code>): <code>${escapeHtml(String(w.tx_hash))}</code>`,
                parse_mode: "HTML",
              }).catch(() => {});
            }
          }
        }
        continue;
      }

      const createdMs = Number(w.created_at || 0);
      if (createdMs > 0 && now - createdMs > staleAfterMs && env.DB_HISTORY) {
        await ensureGasAlertStateTable(env);
        const alertKey = `stale_wdr:${w.withdrawal_id}`;
        const alertRow = await env.DB_HISTORY.prepare(
          `SELECT last_sent_at FROM gas_alert_state WHERE alert_key = ?`
        )
          .bind(alertKey)
          .first();

        const lastAlertAt = Number(alertRow?.last_sent_at || 0);
        if (!lastAlertAt || now - lastAlertAt >= staleAlertCooldownMs) {
          await env.DB_HISTORY.prepare(
            `INSERT INTO gas_alert_state (alert_key, last_sent_at)
             VALUES (?, ?)
             ON CONFLICT(alert_key) DO UPDATE SET last_sent_at = excluded.last_sent_at`
          )
            .bind(alertKey, now)
            .run();

          await notifyAdmins(env, {
            text:
              `⏳ <b>Retiro pendiente prolongado (>15 min)</b> <code>${escapeHtml(w.withdrawal_id)}</code>\n` +
              `Usuario: <code>${escapeHtml(String(w.telegram_id))}</code> · Monto: <b>${round4(Number(w.amount || 0)).toFixed(4)}</b>\n` +
              `TX: <code>${escapeHtml(String(w.tx_hash))}</code>`,
            parse_mode: "HTML",
          }).catch(() => {});
        }
      }
    } catch (_) {}
  }
}

/* ==================== RESOLUCIÓN DE BINDINGS ==================== */

function getColdWalletAddress(env) {
  const raw = String(env?.COLD_WALLET_ADDRESS || env?.BEP20_COLD_WALLET || "").trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(raw)) {
    throw new Error("COLD_WALLET_ADDRESS no configurada o inválida en variables de entorno.");
  }
  return raw;
}

function getDepositAddress(env) {
  const hotPrivBigInt = parseHotPrivateKey(env);
  if (hotPrivBigInt) {
    return getAddressFromPrivateKey(hotPrivBigInt);
  }
  const fallbackAddr = String(env?.BEP20_DEPOSIT_ADDRESS || "").trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(fallbackAddr)) {
    return fallbackAddr;
  }
  return "";
}

function getChannelTarget(env) {
  const raw = env?.RESULTS_CHANNEL ?? env?.CHANNEL_ID ?? "";
  return typeof raw === "string" ? raw.trim() : String(raw).trim();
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

async function ensureGasAlertStateTable(env) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS gas_alert_state (
      alert_key TEXT PRIMARY KEY,
      last_sent_at INTEGER NOT NULL
    )`
  ).run();
}

async function ensureHouseTransferFeesTable(env) {
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_transfer_fees (
      fee_id TEXT PRIMARY KEY,
      transfer_id TEXT NOT NULL,
      sender_id INTEGER NOT NULL,
      recipient_id INTEGER NOT NULL,
      transfer_amount REAL NOT NULL,
      fee_amount REAL NOT NULL,
      created_at INTEGER NOT NULL
    )`
  ).run();
}
async function ensureHouseRetiroFeesTable(env) {
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_withdrawal_fees (
      fee_id TEXT PRIMARY KEY,
      withdrawal_id TEXT NOT NULL,
      telegram_id INTEGER NOT NULL,
      gross_amount REAL NOT NULL,
      fee_amount REAL NOT NULL,
      net_sent REAL NOT NULL,
      created_at INTEGER NOT NULL
    )`
  ).run();
}

async function ensureHouseAdminRefFeesTable(env) {
  if (adminRefTableReady) return;
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_admin_ref_fees (
      ref_fee_id TEXT PRIMARY KEY,
      round_id TEXT NOT NULL,
      admin_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      created_at INTEGER NOT NULL
    )`
  ).run();
  adminRefTableReady = true;
}

async function ensureStatsProcessedTable(env) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS rounds_stats_processed (
      round_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    )`
  ).run();
}

async function ensureCollaboratorsTables(env) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS collaborators (
      telegram_id INTEGER PRIMARY KEY,
      name TEXT,
      commission_pct REAL NOT NULL,
      total_earned_at_start REAL NOT NULL,
      total_paid REAL DEFAULT 0,
      started_at INTEGER NOT NULL,
      active INTEGER DEFAULT 1,
      rounds_count_start INTEGER DEFAULT 0,
      rounds_volume_start REAL DEFAULT 0,
      rounds_commission_start REAL DEFAULT 0,
      withdrawals_count_start INTEGER DEFAULT 0,
      withdrawals_volume_start REAL DEFAULT 0,
      withdrawals_commission_start REAL DEFAULT 0,
      transfers_count_start INTEGER DEFAULT 0,
      transfers_volume_start REAL DEFAULT 0,
      transfers_commission_start REAL DEFAULT 0
    )`
  ).run();
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS collaborator_payments (
      payment_id TEXT PRIMARY KEY,
      telegram_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      tx_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`
  ).run();

  // Migración para DBs existentes: añadir columnas nuevas si no existen
  const migrations = [
    "ALTER TABLE collaborators ADD COLUMN rounds_count_start INTEGER DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN rounds_volume_start REAL DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN rounds_commission_start REAL DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN withdrawals_count_start INTEGER DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN withdrawals_volume_start REAL DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN withdrawals_commission_start REAL DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN transfers_count_start INTEGER DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN transfers_volume_start REAL DEFAULT 0",
    "ALTER TABLE collaborators ADD COLUMN transfers_commission_start REAL DEFAULT 0",
  ];
  for (const sql of migrations) {
    await env.DB_HISTORY.prepare(sql).run().catch(() => {});
  }
}

async function isCollaborator(env, telegramId) {
  if (!telegramId || !env.DB_HISTORY) return false;
  await ensureCollaboratorsTables(env);
  const row = await env.DB_HISTORY.prepare(
    `SELECT telegram_id FROM collaborators WHERE telegram_id = ? AND active = 1`
  ).bind(Number(telegramId)).first();
  return !!row;
}

async function getHouseProfitSummary(env) {
  await Promise.all([
    ensureHouseWithdrawalsTable(env),
    ensureHouseTransferFeesTable(env),
    ensureHouseRetiroFeesTable(env),
    ensureHouseAdminRefFeesTable(env),
  ]);

  const earnedRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(house_commission), 4), 0) AS total_earned,
            COUNT(*) AS total_count,
            COALESCE(ROUND(SUM(total_volume), 4), 0) AS total_volume
     FROM round_history`
  ).first();

  const transferFeeRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(fee_amount), 4), 0) AS total_fees,
            COALESCE(ROUND(SUM(transfer_amount), 4), 0) AS total_volume,
            COUNT(*) AS total_count
     FROM house_transfer_fees`
  ).first();

  const withdrawFeeRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(fee_amount), 4), 0) AS total_wdr_fees,
            COALESCE(ROUND(SUM(gross_amount), 4), 0) AS total_volume,
            COUNT(*) AS total_count
     FROM house_withdrawal_fees`
  ).first();

  const adminRefRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(amount), 4), 0) AS total_admin_ref FROM house_admin_ref_fees`
  ).first();

  const withdrawnRow = await env.DB_HISTORY.prepare(
    `SELECT COALESCE(ROUND(SUM(amount), 4), 0) AS total_withdrawn FROM house_withdrawals`
  ).first();

  const usersBalRow = await env.DB_CORE.prepare(
    `SELECT COALESCE(ROUND(SUM(balance), 4), 0) AS users_balance FROM users`
  ).first();

  const lastAutoRow = await env.DB_HISTORY.prepare(
    `SELECT MAX(created_at) AS last_auto_at FROM house_withdrawals WHERE source = 'auto_daily'`
  ).first();

  const totalEarned = round4(
    Number(earnedRow?.total_earned || 0) +
    Number(transferFeeRow?.total_fees || 0) +
    Number(withdrawFeeRow?.total_wdr_fees || 0) +
    Number(adminRefRow?.total_admin_ref || 0)
  );

  const totalWithdrawn = round4(withdrawnRow?.total_withdrawn || 0);
  const availableProfit = round4(Math.max(0, totalEarned - totalWithdrawn));
  const usersBalance = round4(usersBalRow?.users_balance || 0);
  const lastAutoAt = Number(lastAutoRow?.last_auto_at || 0);

  return {
    totalEarned,
    totalWithdrawn,
    availableProfit,
    usersBalance,
    lastAutoAt,
    detail: {
      rounds: {
        count: Number(earnedRow?.total_count || 0),
        volume: round4(earnedRow?.total_volume || 0),
        commission: round4(earnedRow?.total_earned || 0),
      },
      withdrawals: {
        count: Number(withdrawFeeRow?.total_count || 0),
        volume: round4(withdrawFeeRow?.total_volume || 0),
        commission: round4(withdrawFeeRow?.total_wdr_fees || 0),
      },
      transfers: {
        count: Number(transferFeeRow?.total_count || 0),
        volume: round4(transferFeeRow?.total_volume || 0),
        commission: round4(transferFeeRow?.total_fees || 0),
      },
    },
  };
}

async function getHotWalletBnbBalance(env) {
  const privBigInt = parseHotPrivateKey(env);
  if (!privBigInt) return null;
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
  const privBigInt = parseHotPrivateKey(env);
  if (!privBigInt) return null;

  const fromAddr = getAddressFromPrivateKey(privBigInt);
  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;

  const addrPadded = fromAddr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const dataHex = "0x70a08231" + addrPadded;

  const rawHex = await bscRpc(rpcUrl, "eth_call", [
    { to: contractAddr, data: dataHex },
    "latest",
  ]);

  if (!rawHex || rawHex === "0x") return 0;
  const wei = BigInt(rawHex);
  return round4(weiToDecimalString(wei, USDT_DECIMALS));
}

const MIN_COLD_SWEEP_AMOUNT = 1.0;

async function ensureHouseColdSweepsTable(env) {
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_cold_sweeps (
      sweep_id TEXT PRIMARY KEY,
      trigger_type TEXT NOT NULL,
      amount REAL NOT NULL,
      cold_wallet TEXT NOT NULL,
      tx_hash TEXT,
      status TEXT NOT NULL DEFAULT 'sent',
      note TEXT,
      created_at INTEGER NOT NULL
    )`
  ).run();
}

async function getSweepableHouseProfit(env) {
  const summary = await getHouseProfitSummary(env);
  const availableProfit = round4(summary.availableProfit);
  return {
    sweepableAmount: availableProfit,
    totalEarned: round4(summary.totalEarned),
    totalWithdrawn: round4(summary.totalWithdrawn),
    availableProfit,
    usersBalance: round4(summary.usersBalance),
    lastAutoAt: Number(summary.lastAutoAt || 0),
  };
}

async function sweepHouseProfitToColdWallet(env, { trigger = "manual", force = false } = {}) {
  await Promise.all([
    ensureHouseWithdrawalsTable(env),
    ensureHouseTransferFeesTable(env),
    ensureHouseRetiroFeesTable(env),
    ensureHouseAdminRefFeesTable(env),
    ensureHouseColdSweepsTable(env),
  ]);

  const coldWallet = getColdWalletAddress(env);

  const hotPrivBigInt = parseHotPrivateKey(env);
  if (!hotPrivBigInt) {
    throw new Error("Clave privada de wallet caliente (BEP20_HOT_PRIVATE_KEY) inválida o no configurada.");
  }

  const hotAddr = getAddressFromPrivateKey(hotPrivBigInt);
  if (hotAddr.toLowerCase() === coldWallet.toLowerCase()) {
    throw new Error("La wallet fría no puede ser igual a la wallet caliente.");
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;
  const sweepable = await getSweepableHouseProfit(env);

  if (!force && round4(sweepable.sweepableAmount) < MIN_COLD_SWEEP_AMOUNT) {
    return {
      ok: true,
      skipped: true,
      reason: "below_threshold",
      trigger,
      sweepable_amount: round4(sweepable.sweepableAmount),
      min_amount: MIN_COLD_SWEEP_AMOUNT,
      cold_wallet: coldWallet,
      hot_wallet: hotAddr,
      breakdown: sweepable,
    };
  }

  const availableProfit = round4(sweepable.sweepableAmount);
  if (availableProfit <= 0) {
    return {
      ok: true,
      skipped: true,
      reason: "zero_amount",
      trigger,
      sweepable_amount: 0,
      cold_wallet: coldWallet,
      hot_wallet: hotAddr,
      breakdown: sweepable,
    };
  }

  const bnbBal = await getHotWalletBnbBalance(env);
  if (bnbBal === null || bnbBal < MIN_BNB_GAS_BUFFER) {
    await notifyAdmins(env, {
      text:
        `⛽ <b>Aviso de GAS (BNB)</b>\n\n` +
        `La wallet caliente tiene <b>${bnbBal !== null ? bnbBal.toFixed(6) + " BNB" : "saldo no disponible"}</b> (margen mínimo: <b>${MIN_BNB_GAS_BUFFER} BNB</b>).\n` +
        `Ganancia pendiente de envío: <b>${availableProfit.toFixed(4)} ${escapeHtml(WALLET_METHOD)}</b>.\n` +
        `Recarga BNB para completar el envío a <code>${escapeHtml(coldWallet)}</code>.`,
      parse_mode: "HTML",
    });
    return {
      ok: true,
      skipped: true,
      reason: "low_bnb_gas",
      trigger,
      sweepable_amount: availableProfit,
      cold_wallet: coldWallet,
      hot_wallet: hotAddr,
      breakdown: sweepable,
    };
  }

  const hotUsdtBal = await getHotWalletUsdtBalance(env);
  if (hotUsdtBal === null || hotUsdtBal <= 0) {
    return {
      ok: true,
      skipped: true,
      reason: "zero_hot_usdt",
      trigger,
      sweepable_amount: availableProfit,
      cold_wallet: coldWallet,
      hot_wallet: hotAddr,
      breakdown: sweepable,
    };
  }

  const amountToSweep = round4(Math.min(availableProfit, hotUsdtBal));
  if (amountToSweep <= 0) {
    return {
      ok: true,
      skipped: true,
      reason: "zero_amount",
      trigger,
      sweepable_amount: 0,
      cold_wallet: coldWallet,
      hot_wallet: hotAddr,
      breakdown: sweepable,
    };
  }

  const tokenWei = decimalToWeiBigInt(amountToSweep.toFixed(4), USDT_DECIMALS);
  const sweepId = `SWEEP_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
  const now = Date.now();

  let allocatedNonce = null;
  let expectedTxHash = null;
  let finalHash = null;

  try {
    allocatedNonce = await allocateHotWalletNonce(env, rpcUrl, hotAddr);

    const signed = await buildSignedBep20Transfer({
      rpcUrl,
      privateKeyHex: env.BEP20_HOT_PRIVATE_KEY,
      tokenContract: contractAddr,
      toAddress: coldWallet,
      amountWei: tokenWei,
      overrideNonce: allocatedNonce,
    });
    expectedTxHash = signed.txHash;

    const sentHash = await bscRpc(rpcUrl, "eth_sendRawTransaction", [signed.rawTxHex]);
    finalHash = sentHash || expectedTxHash;
  } catch (err) {
    let recoveredHash = null;
    if (expectedTxHash) {
      for (let i = 0; i < 3; i++) {
        try {
          const txOnChain = await bscRpc(rpcUrl, "eth_getTransactionByHash", [expectedTxHash]);
          if (txOnChain && txOnChain.hash) {
            recoveredHash = expectedTxHash;
            break;
          }
        } catch {}
        if (i < 2) await sleep(1500);
      }
    }

    if (!recoveredHash) {
      if (allocatedNonce !== null) {
        await syncHotWalletNonceToChain(env, rpcUrl, hotAddr, allocatedNonce).catch(() => {});
      }
      throw err;
    }
    finalHash = recoveredHash;
  }

  const sourceType = trigger === "auto_daily" ? "auto_daily" : "manual";

  await env.DB_HISTORY.batch([
    env.DB_HISTORY.prepare(
      `INSERT INTO house_cold_sweeps (sweep_id, trigger_type, amount, cold_wallet, tx_hash, status, note, created_at)
       VALUES (?, ?, ?, ?, ?, 'sent', ?, ?)`
    ).bind(
      sweepId,
      trigger,
      amountToSweep,
      coldWallet,
      finalHash,
      `Trigger: ${trigger} | Disponible previo: ${availableProfit.toFixed(4)}`,
      now
    ),
    env.DB_HISTORY.prepare(
      `INSERT INTO house_withdrawals (withdrawal_id, amount, destination, tx_hash, source, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      sweepId,
      amountToSweep,
      coldWallet,
      finalHash,
      sourceType,
      `Barrido ganancia casa (${trigger})`,
      now
    ),
  ]);

  try {
    await notifyIfHotBnbLow(env, `barrido ${sweepId}`);
  } catch {}

  const updatedSummary = await getHouseProfitSummary(env);

  return {
    ok: true,
    skipped: false,
    sweep_id: sweepId,
    trigger,
    amount: amountToSweep,
    cold_wallet: coldWallet,
    hot_wallet: hotAddr,
    tx_hash: finalHash,
    total_withdrawn_after: round4(updatedSummary.totalWithdrawn),
    available_after: round4(updatedSummary.availableProfit),
    breakdown: sweepable,
  };
}

async function ensureHouseSweepLockTable(env) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS house_sweep_locks (
      lock_key TEXT PRIMARY KEY,
      locked_until INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
}

async function acquireHouseSweepLock(env, lockKey, now, ttlMs) {
  if (!env.DB_HISTORY) return true;
  await ensureHouseSweepLockTable(env);

  await env.DB_HISTORY.prepare(
    `DELETE FROM house_sweep_locks WHERE lock_key = ? AND locked_until <= ?`
  )
    .bind(lockKey, now)
    .run();

  const res = await env.DB_HISTORY.prepare(
    `INSERT OR IGNORE INTO house_sweep_locks (lock_key, locked_until, updated_at)
     VALUES (?, ?, ?)`
  )
    .bind(lockKey, now + ttlMs, now)
    .run();

  return (res?.meta?.changes ?? 0) > 0;
}

async function releaseHouseSweepLock(env, lockKey) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(
    `DELETE FROM house_sweep_locks WHERE lock_key = ?`
  )
    .bind(lockKey)
    .run()
    .catch(() => {});
}

async function notifySweepErrorWithCooldown(env, err) {
  await ensureGasAlertStateTable(env);
  const now = Date.now();
  const alertKey = 'sweep_error';
  const cooldown = 6 * 60 * 60 * 1000; // 6 horas

  await env.DB_HISTORY.prepare(
    `DELETE FROM gas_alert_state WHERE alert_key = ? AND last_sent_at < ?`
  ).bind(alertKey, now - cooldown).run();

  const ins = await env.DB_HISTORY.prepare(
    `INSERT OR IGNORE INTO gas_alert_state (alert_key, last_sent_at) VALUES (?, ?)`
  ).bind(alertKey, now).run();

  if ((ins?.meta?.changes ?? 0) === 0) return; // Si ya se avisó hace menos de 6h, no hacer nada

  await notifyAdmins(env, {
    text:
      `⚠️ <b>Fallo en barrido diario automático</b>\n` +
      `Error: <code>${escapeHtml(err?.message || "fallo RPC o de red")}</code>`,
    parse_mode: "HTML",
  }).catch(() => {});
}

async function maybeSweepDailyHouseProfit(env) {
  await ensureHouseWithdrawalsTable(env);
  const now = Date.now();
  const lockKey = "daily_house_sweep";
  const lockTtlMs = 2 * 60 * 1000;

  const acquired = await acquireHouseSweepLock(env, lockKey, now, lockTtlMs);
  if (!acquired) {
    return { ok: true, skipped: true, reason: "sweep_in_progress" };
  }

  try {
    const lastRow = await env.DB_HISTORY.prepare(
      `SELECT MAX(created_at) AS last_sweep_at FROM house_withdrawals WHERE source = 'auto_daily'`
    ).first();
    const lastSweepAt = Number(lastRow?.last_sweep_at || 0);

    // Pequeño margen de 60s para absorber ligeras variaciones del cron diario
    if (lastSweepAt > 0 && now - lastSweepAt < DAILY_SWEEP_INTERVAL_MS - 60_000) {
      return { ok: true, skipped: true, reason: "interval_not_elapsed" };
    }

   return await sweepHouseProfitToColdWallet(env, { trigger: "auto_daily", force: false });
  } catch (err) {
    await notifySweepErrorWithCooldown(env, err);
    return {
      ok: false,
      skipped: false,
      reason: "rpc_or_sweep_error",
      error: err?.message || "fallo RPC o de red",
    };
  } finally {
    await releaseHouseSweepLock(env, lockKey);
  }
}

async function runScheduledTasks(event, env, ctx) {
  const tasks = [
    {
      name: "cleanupExpiredHousePanels",
      fn: () => cleanupExpiredHousePanels(env),
    },
    {
      name: "processRoundLifecycle",
      fn: () => processRoundLifecycle(env, true, ctx),
    },
    {
      name: "reconcilePendingWithdrawals",
      fn: () => reconcilePendingWithdrawals(env),
    },
  ];

  const dailySweepCron = String(env?.DAILY_SWEEP_CRON || "").trim();
  if (dailySweepCron && event?.cron === dailySweepCron) {
    tasks.push({
      name: "maybeSweepDailyHouseProfit",
      fn: () => maybeSweepDailyHouseProfit(env),
    });
  }

  for (const t of tasks) {
    try {
      await t.fn();
    } catch (err) {
      await notifyAdmins(env, {
        text:
          `⚠️ <b>Error en tarea programada</b> <code>${escapeHtml(t.name)}</code>\n` +
          `Detalle: <code>${escapeHtml(err?.message || "error inesperado")}</code>`,
        parse_mode: "HTML",
      }).catch(() => {});
    }
  }
}

async function handleCollaboratorCommand(chatId, telegramId, env) {
  await ensureCollaboratorsTables(env);
  const colab = await env.DB_HISTORY.prepare(
    `SELECT * FROM collaborators WHERE telegram_id = ? AND active = 1`
  ).bind(Number(telegramId)).first();

  if (!colab) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: "⚠️ No estás registrado como colaborador.",
    });
    return;
  }

  const s = await getHouseProfitSummary(env);
  const profitSinceStart = round4(s.totalEarned - colab.total_earned_at_start);
  const grossCommission = round4(profitSinceStart * colab.commission_pct);
  const totalPaid = round4(colab.total_paid);
  const pending = round4(Math.max(0, grossCommission - totalPaid));

  const paymentsRes = await env.DB_HISTORY.prepare(
    `SELECT amount, tx_hash, created_at FROM collaborator_payments WHERE telegram_id = ? ORDER BY created_at DESC LIMIT 5`
  ).bind(Number(telegramId)).all();
  const payments = paymentsRes.results || [];

  const startedDate = new Date(colab.started_at).toLocaleDateString("es-ES", {
    day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC",
  });

  const paymentsText = payments.length > 0
    ? payments.map((p) => {
        const d = new Date(p.created_at).toLocaleDateString("es-ES", {
          day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC",
        });
        return `   • ${d} → <b>${Number(p.amount).toFixed(4)} USDT</b>\n     <code>${escapeHtml(p.tx_hash)}</code>`;
      }).join("\n")
    : "   • Sin pagos registrados";

  const text = [
    "💰 <b>Panel de Colaborador — Carambola Pool</b>",
    "",
    `👤 <b>${escapeHtml(colab.name || "Colaborador")}</b>`,
    `🆔 <code>${colab.telegram_id}</code>`,
    `📅 Inicio: ${startedDate}`,
    `💼 Comisión: <b>${(colab.commission_pct * 100).toFixed(2)}%</b> sobre ganancia de la casa`,
    "",
    "📊 <b>Ganancia de la casa:</b>",
    `   • Acumulado total: <b>${s.totalEarned.toFixed(4)} USDT</b>`,
    `   • Al inicio de tu contrato: ${round4(colab.total_earned_at_start).toFixed(4)} USDT`,
    `   • Generado desde tu inicio: <b>${profitSinceStart.toFixed(4)} USDT</b>`,
    "",
    "💵 <b>Tu comisión:</b>",
    `   • Generada: <b>${grossCommission.toFixed(4)} USDT</b>`,
    `   • Ya pagado: ${totalPaid.toFixed(4)} USDT`,
    `   • Pendiente: <b>${pending.toFixed(4)} USDT</b>`,
    "",
    "🧾 <b>Historial de pagos:</b>",
    paymentsText,
    "",
    "ℹ️ <i>Los referidos N1 y N2 generan comisiones automáticas (2.5%) en tu saldo de la Mini App. Ese ingreso es EXTRA.</i>",
  ].join("\n");

  await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
  });
}

async function handleRegisterCollaborator(chatId, text, env) {
  const parts = text.trim().split(/\s+/);
  if (parts.length < 3) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: "❌ Uso: <code>/registrar ID pct [nombre]</code>\nEj: <code>/registrar 123456789 10 NaranSal</code>",
      parse_mode: "HTML",
    });
    return;
  }

  const collabId = Number(parts[1]);
  const pctRaw = parseFloat(parts[2]);
  const name = parts.slice(3).join(" ") || `ID ${collabId}`;

  if (!Number.isInteger(collabId) || collabId <= 0) {
    await sendTelegramMessage(env.BOT_TOKEN, { chat_id: chatId, text: "❌ ID inválido." });
    return;
  }
  if (!Number.isFinite(pctRaw) || pctRaw <= 0 || pctRaw > 100) {
    await sendTelegramMessage(env.BOT_TOKEN, { chat_id: chatId, text: "❌ Porcentaje inválido (0–100)." });
    return;
  }

  await ensureCollaboratorsTables(env);
  const existing = await env.DB_HISTORY.prepare(
    `SELECT telegram_id FROM collaborators WHERE telegram_id = ?`
  ).bind(collabId).first();
  if (existing) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: `❌ El ID <code>${collabId}</code> ya está registrado.`,
      parse_mode: "HTML",
    });
    return;
  }

  const s = await getHouseProfitSummary(env);
  const now = Date.now();
  const pct = pctRaw / 100;

  await env.DB_HISTORY.prepare(
  `INSERT INTO collaborators
   (telegram_id, name, commission_pct, total_earned_at_start, total_paid, started_at, active,
    rounds_count_start, rounds_volume_start, rounds_commission_start,
    withdrawals_count_start, withdrawals_volume_start, withdrawals_commission_start,
    transfers_count_start, transfers_volume_start, transfers_commission_start)
   VALUES (?, ?, ?, ?, 0, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
).bind(
  collabId, name, pct, s.totalEarned, now,
  s.detail.rounds.count, s.detail.rounds.volume, s.detail.rounds.commission,
  s.detail.withdrawals.count, s.detail.withdrawals.volume, s.detail.withdrawals.commission,
  s.detail.transfers.count, s.detail.transfers.volume, s.detail.transfers.commission
).run();

  await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text: [
      "✅ <b>Colaborador registrado</b>",
      "",
      `👤 <b>${escapeHtml(name)}</b>`,
      `🆔 <code>${collabId}</code>`,
      `💼 ${(pct * 100).toFixed(2)}% sobre ganancia de la casa`,
      `📸 Snapshot inicial: <b>${s.totalEarned.toFixed(4)} USDT</b>`,
      "",
      "El colaborador puede usar <code>/colaborador</code> para ver sus estadísticas.",
    ].join("\n"),
    parse_mode: "HTML",
  });
}

async function handlePayCollaborator(chatId, text, env) {
  const parts = text.trim().split(/\s+/);
  if (parts.length < 3) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: "❌ Uso: <code>/pagar ID txHash</code>\nEj: <code>/pagar 123456789 0xabc...</code>",
      parse_mode: "HTML",
    });
    return;
  }

  const collabId = Number(parts[1]);
  const txHash = parts[2].trim();

  if (!Number.isInteger(collabId) || collabId <= 0) {
    await sendTelegramMessage(env.BOT_TOKEN, { chat_id: chatId, text: "❌ ID inválido." });
    return;
  }
  if (!/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
    await sendTelegramMessage(env.BOT_TOKEN, { chat_id: chatId, text: "❌ txHash inválido (0x + 64 hex)." });
    return;
  }

  await ensureCollaboratorsTables(env);
  const colab = await env.DB_HISTORY.prepare(
    `SELECT * FROM collaborators WHERE telegram_id = ? AND active = 1`
  ).bind(collabId).first();
  if (!colab) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: `❌ El ID <code>${collabId}</code> no es colaborador activo.`,
      parse_mode: "HTML",
    });
    return;
  }

  const usedTx = await env.DB_HISTORY.prepare(
    `SELECT payment_id FROM collaborator_payments WHERE tx_hash = ?`
  ).bind(txHash).first();
  if (usedTx) {
    await sendTelegramMessage(env.BOT_TOKEN, { chat_id: chatId, text: "❌ Ese txHash ya fue registrado." });
    return;
  }

  const s = await getHouseProfitSummary(env);
  const profitSinceStart = round4(s.totalEarned - colab.total_earned_at_start);
  const grossCommission = round4(profitSinceStart * colab.commission_pct);
  const totalPaid = round4(colab.total_paid);
  const pending = round4(Math.max(0, grossCommission - totalPaid));

  if (pending <= 0) {
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: `ℹ️ Sin pago pendiente para <code>${collabId}</code>.`,
      parse_mode: "HTML",
    });
    return;
  }

  const paymentId = `CPAY_${collabId}_${Date.now()}_${crypto.randomUUID().slice(0, 6)}`;
  const now = Date.now();

  await env.DB_HISTORY.batch([
    env.DB_HISTORY.prepare(
      `INSERT INTO collaborator_payments (payment_id, telegram_id, amount, tx_hash, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(paymentId, collabId, pending, txHash, now),
    env.DB_HISTORY.prepare(
      `UPDATE collaborators SET total_paid = ROUND(total_paid + ?, 4) WHERE telegram_id = ?`
    ).bind(pending, collabId),
  ]);

  await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text: [
      "✅ <b>Pago registrado</b>",
      "",
      `👤 <b>${escapeHtml(colab.name || "ID " + collabId)}</b>`,
      `🆔 <code>${collabId}</code>`,
      `💵 Monto: <b>${pending.toFixed(4)} USDT</b>`,
      `🔗 txHash: <code>${escapeHtml(txHash)}</code>`,
      "",
      "El colaborador puede verificarlo en <code>/colaborador</code>.",
    ].join("\n"),
    parse_mode: "HTML",
  });
}

async function handleAdminHouseCommand(chatId, senderId, text, env) {
  if (!isAdmin(env, senderId)) {
    return false;
  }

  const trimmed = String(text || "").trim();
  const lower = trimmed.toLowerCase();

  if (lower === "/casa") {
    await clearPreviousHousePanel(env, chatId, senderId);

    const s = await getHouseProfitSummary(env);
    const [bnbBal, usdtBal] = await Promise.all([
      getHotWalletBnbBalance(env),
      getHotWalletUsdtBalance(env),
    ]);
    const coldDest = getColdWalletAddress(env);
    const hotPk = parseHotPrivateKey(env);
    const hotAddr = hotPk ? getAddressFromPrivateKey(hotPk) : "No configurada";

    const sent = await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: [
        "💰 <b>Panel de Ganancias — Carambola Pool</b>",
        "",
        `📈 Ganancia generada: <b>${s.totalEarned.toFixed(4)}</b>`,
        `📤 Ya retirado / enviado: <b>${s.totalWithdrawn.toFixed(4)}</b>`,
        `✅ Disponible para retirar: <b>${s.availableProfit.toFixed(4)}</b>`,
        `👥 Saldo total de usuarios: <b>${s.usersBalance.toFixed(4)}</b>`,
        `🔥 Wallet caliente: <code>${escapeHtml(hotAddr)}</code>`,
        `💵 USDT real en caliente: <b>${usdtBal !== null ? usdtBal.toFixed(4) + " USDT" : "Error/No disponible"}</b>`,
        `⛽ Gas en wallet caliente: <b>${bnbBal !== null ? bnbBal.toFixed(8) + " BNB" : "Error/No disponible"}</b>`,
        `❄️ Wallet fría: <code>${escapeHtml(coldDest)}</code>`,
        "",
        "Mover ganancias a la wallet fría: <code>/retiro</code>",
      ].join("\n"),
      parse_mode: "HTML",
    });

    if (sent?.ok && sent?.result?.message_id) {
      await registerHousePanel(env, chatId, senderId, sent.result.message_id, "casa");
    }

    // 💼 Sección de colaboradores pendientes
try {
  await ensureCollaboratorsTables(env);
  const collabRows = await env.DB_HISTORY.prepare(
    `SELECT telegram_id, name, commission_pct, total_earned_at_start, total_paid FROM collaborators WHERE active = 1`
  ).all();
  const collabs = collabRows.results || [];
  if (collabs.length > 0) {
    const lines = ["💼 <b>Colaboradores pendientes:</b>"];
    for (const c of collabs) {
      const profitSinceStart = round4(s.totalEarned - c.total_earned_at_start);
      const gross = round4(profitSinceStart * c.commission_pct);
      const pend = round4(Math.max(0, gross - round4(c.total_paid)));
      lines.push(`   • ${escapeHtml(c.name || "Colaborador")} · ID <code>${c.telegram_id}</code> (${(c.commission_pct * 100).toFixed(1)}%) — <b>${pend.toFixed(4)} USDT</b>`);
    }
    await sendTelegramMessage(env.BOT_TOKEN, {
      chat_id: chatId,
      text: lines.join("\n"),
      parse_mode: "HTML",
    });
  }
} catch (e) {}
    return true;
  }

  if (lower === "/retiro") {
    // Borra el panel de /casa anterior (o cualquier panel previo de este admin en este chat)
    await clearPreviousHousePanel(env, chatId, senderId);

    let sent = null;
    try {
      const res = await sweepHouseProfitToColdWallet(env, { trigger: "admin_cmd", force: true });

      if (res.skipped) {
        const s = await getHouseProfitSummary(env);
        sent = await sendTelegramMessage(env.BOT_TOKEN, {
          chat_id: chatId,
          text:
            `ℹ️ <b>Envío a wallet fría omitido</b>\n\n` +
            `Ganancia registrada disponible: <b>${s.availableProfit.toFixed(4)}</b>\n` +
            `Motivo: <code>${escapeHtml(res.reason || "Sin saldo USDT en wallet caliente")}</code>`,
          parse_mode: "HTML",
        });
      } else {
        sent = await sendTelegramMessage(env.BOT_TOKEN, {
          chat_id: chatId,
          text: [
            "✅ <b>Ganancia enviada a la wallet fría</b>",
            "",
            `📤 Monto enviado: <b>${Number(res.amount || 0).toFixed(4)} ${escapeHtml(WALLET_METHOD)}</b>`,
            `❄️ Wallet fría: <code>${escapeHtml(String(res.cold_wallet || ""))}</code>`,
            `🔗 HASH: <code>${escapeHtml(String(res.tx_hash || ""))}</code>`,
            `📊 Total retirado acumulado: <b>${Number(res.total_withdrawn_after || 0).toFixed(4)}</b>`,
            `✅ Ganancia restante disponible: <b>${Number(res.available_after || 0).toFixed(4)}</b>`,
          ].join("\n"),
          parse_mode: "HTML",
        });
      }
    } catch (err) {
      sent = await sendTelegramMessage(env.BOT_TOKEN, {
        chat_id: chatId,
        text: `❌ Error al mover ganancias a la wallet fría: <code>${escapeHtml(err?.message || "fallo RPC")}</code>`,
        parse_mode: "HTML",
      });
    }

    if (sent?.ok && sent?.result?.message_id) {
      await registerHousePanel(env, chatId, senderId, sent.result.message_id, "retiro");
    }
    return true;
  }

  if (lower === "/registrar" || lower.startsWith("/registrar ")) {
  await handleRegisterCollaborator(chatId, trimmed, env);
  return true;
}

if (lower === "/pagar" || lower.startsWith("/pagar ")) {
  await handlePayCollaborator(chatId, trimmed, env);
  return true;
}

  return false;
}

async function deleteTelegramMessage(botToken, chatId, messageId) {
  if (!botToken || !chatId || !messageId) return;
  try {
    await fetch(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(messageId),
      }),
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
  if (update?.inline_query) {
    const queryId = update.inline_query.id;
    const botUsername = String(env.BOT_USERNAME || "").replace(/^@/, "");
    const webAppUrl = `https://${env.WORKER_DOMAIN || "naranasal05.workers.dev"}/app`; 

    const results = [
      {
        type: "article",
        id: "carambola_play",
        title: "¡Juega y gana USDT!",
        description: "Rondas de 3 minutos: Adivina si el número será Rojo/Azul o Grande/Pequeño. ¡Gana 1.90x al instante!",
        thumbnail_url: "https://i.ibb.co/tu-imagen-del-logo.png", // Opcional: pon aquí la URL de tu logo si lo subes a un hosting de imágenes.
        input_message_content: {
          message_text: "¡Ven a jugar a <b>Carambola Pool</b>! Transparencia total: nuestro sistema criptográfico asegura que nadie pueda manipular los resultados.\n\n👇 Entra ahora y multiplica tu capital:",
          parse_mode: "HTML",
        },
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "©️ Jugar Carambola Pool",
                url: `https://t.me/${botUsername}?start=app` 
              }
            ]
          ]
        }
      }
    ];

    await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/answerInlineQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inline_query_id: queryId,
        results: results,
        cache_time: 300
      })
    });
    return;
  }
  
  const msg = update?.message;
  if (!msg || !msg.from) return;
  const chatId = msg.chat?.id;
  const user = msg.from;
  const telegramId = Number(user.id);
  if (!chatId || !telegramId) return;
  await cleanupExpiredHousePanels(env);
  const isAdminUser = isAdmin(env, telegramId);
  const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
  const lowerText = rawText.toLowerCase();
  const isStartCommand = lowerText === "/start" || lowerText.startsWith("/start ");
const isAdminHouseCmd =
  isAdminUser && (
    lowerText === "/casa" ||
    lowerText === "/retiro" ||
    lowerText === "/registrar" ||
    lowerText.startsWith("/registrar ") ||
    lowerText === "/pagar" ||
    lowerText.startsWith("/pagar ")
  );
const isCollaboratorUser = await isCollaborator(env, telegramId);
const isCollaboratorCmd = isCollaboratorUser && lowerText === "/colaborador";

const isAllowedAdminCommand = isAdminUser && (isStartCommand || isAdminHouseCmd);

if (isAdminUser && !isAllowedAdminCommand) {
  await touchHousePanel(env, chatId, telegramId);
}

await deleteTelegramMessage(env.BOT_TOKEN, chatId, msg.message_id);

const shouldProceed = rawText && (isStartCommand || isAdminHouseCmd || isCollaboratorCmd);
if (!shouldProceed) {
  return;
}

if (isAdminHouseCmd) {
  await handleAdminHouseCommand(chatId, telegramId, rawText.trim(), env);
  return;
}

if (isCollaboratorCmd) {
  await handleCollaboratorCommand(chatId, telegramId, env);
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
      `SELECT telegram_id, referrer_l1, referrer_l2 FROM users WHERE telegram_id IN (?, ?)`
    )
      .bind(telegramId, refL1)
      .all();

    let referrerRow = null;
    for (const row of rows.results || []) {
      if (Number(row.telegram_id) === telegramId) existingUser = row;
      if (Number(row.telegram_id) === refL1) referrerRow = row;
    }

    if (!referrerRow) {
      refL1 = null;
      refL2 = null;
    } else {
      refL2 = referrerRow.referrer_l1 || null;
    }
  } else {
    existingUser = await env.DB_CORE.prepare(
      `SELECT telegram_id, referrer_l1, referrer_l2 FROM users WHERE telegram_id = ?`
    )
      .bind(telegramId)
      .first();
  }

  if (!existingUser) {
    await env.DB_CORE.prepare(
      `INSERT OR IGNORE INTO users
        (telegram_id, username, first_name, referrer_l1, referrer_l2, balance, locked_balance, referral_earnings, ref_l1_earnings, ref_l2_earnings, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 'active', ?, ?)`
    )
      .bind(telegramId, username, firstName, refL1, refL2, now, now)
      .run();
  } else {
    // Solo asignar referidos si el usuario aún no tenía referrer_l1 fijado
    const canAssignReferral = !existingUser.referrer_l1 && refL1;
    if (canAssignReferral) {
      await env.DB_CORE.prepare(
        `UPDATE users
         SET username = COALESCE(?, username),
             first_name = ?,
             referrer_l1 = COALESCE(referrer_l1, ?),
             referrer_l2 = COALESCE(referrer_l2, ?),
             updated_at = ?
         WHERE telegram_id = ?`
      )
        .bind(username, firstName, refL1, refL2, now, telegramId)
        .run();
    } else {
      await env.DB_CORE.prepare(
        `UPDATE users
         SET username = COALESCE(?, username),
             first_name = ?,
             updated_at = ?
         WHERE telegram_id = ?`
      )
        .bind(username, firstName, now, telegramId)
        .run();
    }
  }

  const resultsChannel = getChannelTarget(env);
  const chatUrl = typeof env?.CHAT_URL === "string" ? env.CHAT_URL.trim() : "";
const channelHandle = String(resultsChannel).replace(/^@/, "");
const inlineKeyboardRows = [];
const socialRow = [];
if (channelHandle) {
  socialRow.push({ text: "🌐 Canal oficial", url: `https://t.me/${channelHandle}` });
}
if (chatUrl) {
  socialRow.push({ text: "💬 Chat oficial", url: chatUrl });
}
if (socialRow.length > 0) {
  inlineKeyboardRows.push(socialRow);
}

    const welcomeText =
    `Bienvenid@ ${escapeHtml(firstName)} a <b>Carambola Pool</b>\n\n` +
    `⏱️ <b>Rondas cada 3 minutos:</b> Las apuestas se bloquean en los últimos <b>10 segundos</b> de cada ronda.\n\n` +
    `🎯 <b>Mercados disponibles:</b>\n` +
    `• <b>Color:</b> Rojo (0•2•4•6•8) o Azul (1•3•5•7•9)\n` +
    `• <b>Tamaño:</b> Pequeño (0–4) o Grande (5–9)\n` +
    `• Apuesta mínima desde <b>0.10 USDT BEP20</b> con retorno fijo de <b>1.90x</b>.\n\n` +
    `👥 <b>¿Cómo funcionan los referidos? (2 niveles)</b>\n` +
    `• <b>Nivel 1 (1.5%):</b> Ganas ese porcentaje del monto total apostado por rondas de los referidos que entren directamente con tu enlace.\n` +
    `• <b>Nivel 2 (1.0%):</b> Ganas ese porcentaje del monto total apostado por rondas de los referidos de tus referidos Nivel 1.\n` +
    `• Las comisiones se suman automáticamente a tu saldo al liquidarse cada ronda.\n\n` +
    `💳 <b>Billetera USDT BEP20 (BSC):</b>\n` +
    `• <b>Depósitos:</b> mínimo <b>1 USDT</b> acreditado automáticamente por txHash.\n` +
    `• <b>Retiros:</b> de <b>2 a 50 USDT</b> por operación, comisión del <b>1%</b> y límite máximo de <b>150 USDT en 24 horas</b>.\n` +
    `• <b>Transferencias internas:</b> de <b>1 a 50 USDT</b> por operación, comisión del <b>1%</b> aplicable al remitente y límite máximo de <b>150 USDT en 24 horas</b>.\n\n` +
    `💡 Juega siempre con responsabilidad y solo arriesga lo que estés dispuesto a perder.`;

    await sendTelegramMessage(env.BOT_TOKEN, {
    chat_id: chatId,
    text: welcomeText,
    parse_mode: "HTML",
    reply_markup: inlineKeyboardRows.length > 0 ? { inline_keyboard: inlineKeyboardRows } : undefined,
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
    return jsonResponse({ ok: false, error: "Ingresa el txHash de la transacción (0x...)." }, 400);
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
    return jsonResponse({ ok: false, error: "Este txHash ya fue acreditado anteriormente." }, 409);
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = (env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT).toLowerCase();

  let receipt;
  try {
    receipt = await bscRpc(rpcUrl, "eth_getTransactionReceipt", [txHash]);
  } catch {
    return jsonResponse(
      { ok: false, error: "No se pudo verificar el depósito en este momento. Inténtalo de nuevo." },
      502
    );
  }

  if (!receipt || String(receipt.status || "").toLowerCase() !== "0x1") {
    return jsonResponse(
      { ok: false, error: "No se pudo validar este depósito. Verifica los datos e inténtalo de nuevo." },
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

  const amount = round4(weiToDecimalString(creditedWei, USDT_DECIMALS));
  if (!sawAnyUsdtTransfer || !Number.isFinite(amount) || amount < MIN_DEPOSIT_AMOUNT) {
    return jsonResponse(
      { ok: false, error: "No se pudo validar este depósito. Verifica los datos e inténtalo de nuevo." },
      400
    );
  }
  
  await ensureHouseWithdrawalsTable(env);
  const now = Date.now();
  const depositId = `DEP_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  const insRes = await env.DB_LEDGER.prepare(
    `INSERT OR IGNORE INTO deposits (deposit_id, telegram_id, amount, method, tx_reference, status, created_at, processed_at)
     VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`
  )
    .bind(depositId, telegramId, amount, WALLET_METHOD, txHash, now, now)
    .run();

  if ((insRes?.meta?.changes ?? 0) === 0) {
    return jsonResponse({ ok: false, error: "Este txHash ya fue acreditado anteriormente." }, 409);
  }

  const tgFirstName = sanitizeDisplayName(verified?.user?.first_name || "Jugador");
  const tgUsername =
    typeof verified?.user?.username === "string" && verified.user.username.trim()
      ? verified.user.username.trim()
      : null;

  await env.DB_CORE.prepare(
    `INSERT INTO users
      (telegram_id, username, first_name, referrer_l1, referrer_l2, balance, locked_balance, referral_earnings, ref_l1_earnings, ref_l2_earnings, status, created_at, updated_at)
     VALUES (?, ?, ?, NULL, NULL, 0, 0, 0, 0, 0, 'active', ?, ?)
     ON CONFLICT(telegram_id) DO UPDATE SET
       username = COALESCE(?, username),
       first_name = COALESCE(?, first_name),
       status = 'active',
       updated_at = ?`
  )
    .bind(
      telegramId,
      tgUsername,
      tgFirstName,
      now,
      now,
      tgUsername,
      tgFirstName,
      now
    )
    .run();

  const creditRes = await env.DB_CORE.prepare(
    `UPDATE users SET balance = ROUND(balance + ?, 4), status = 'active', updated_at = ? WHERE telegram_id = ?`
  )
    .bind(amount, now, telegramId)
    .run();

  if ((creditRes?.meta?.changes ?? 0) === 0) {
    await env.DB_LEDGER.prepare(
      `UPDATE deposits SET status = 'pending_credit', processed_at = NULL WHERE deposit_id = ?`
    )
      .bind(depositId)
      .run()
      .catch(() => {});

    return jsonResponse(
      { ok: false, error: "No se pudo acreditar el saldo en tu cuenta. Inténtalo de nuevo." },
      500
    );
  }

  const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
    .bind(telegramId)
    .first();
  const balAfter =
    typeof u?.balance === "number" ? round4(u.balance) : round4(amount);

  await env.DB_LEDGER.prepare(
    `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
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

async function notifyIfHotBnbLow(env, contextLabel) {
  const bnbBal = await getHotWalletBnbBalance(env);
  if (bnbBal === null || bnbBal >= MIN_BNB_GAS_BUFFER) {
    return;
  }

  await ensureGasAlertStateTable(env);
  const now = Date.now();
  const alertKey = 'hot_bnb_low';

  // 1. Borramos el aviso si ya pasó el tiempo de espera (cooldown)
  await env.DB_HISTORY.prepare(
    `DELETE FROM gas_alert_state WHERE alert_key = ? AND last_sent_at < ?`
  ).bind(alertKey, now - LOW_BNB_ALERT_COOLDOWN_MS).run();

  // 2. Intentamos insertarlo. Si otro proceso acaba de insertarlo, el "IGNORE" evitará el error.
  const ins = await env.DB_HISTORY.prepare(
    `INSERT OR IGNORE INTO gas_alert_state (alert_key, last_sent_at) VALUES (?, ?)`
  ).bind(alertKey, now).run();

  // 3. Si no se insertó nada (changes === 0), es que otro proceso ganó la carrera. Nos callamos.
  if ((ins?.meta?.changes ?? 0) === 0) return;

  await notifyAdmins(env, {
    text:
      `⛽ <b>BNB Bajo en la Wallet Caliente</b>\n\n` +
      `Saldo actual: <b>${bnbBal.toFixed(8)} BNB</b> (mínimo: <b>${MIN_BNB_GAS_BUFFER} BNB</b>)\n` +
      `Detectado tras: <code>${escapeHtml(contextLabel)}</code>\n` +
      `Recarga BNB para evitar fallos en los próximos retiros.`,
    parse_mode: "HTML",
  });
}

async function refundUserBalanceWithRetry(dbCore, envOrToken, telegramId, refundAmount, refLabel) {
  const amt = round4(refundAmount);
  if (!Number.isFinite(amt) || amt <= 0) return true;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const ts = Date.now();
      const res = await dbCore
        .prepare(
          `UPDATE users SET balance = ROUND(balance + ?, 4), updated_at = ? WHERE telegram_id = ?`
        )
        .bind(amt, ts, telegramId)
        .run();
      if ((res?.meta?.changes ?? 0) > 0) {
        return true;
      }
    } catch {}
    if (attempt === 0) {
      await sleep(150);
    }
  }

  await notifyAdmins(envOrToken, {
    text:
      `🚨 <b>Fallo crítico reembolsando saldo</b> (<code>${escapeHtml(String(refLabel))}</code>)\n` +
      `Usuario: <code>${escapeHtml(String(telegramId))}</code> · Monto: <b>${amt.toFixed(4)}</b>\n` +
      `Requiere revisión manual en <code>DB_CORE.users</code>.`,
    parse_mode: "HTML",
  }).catch(() => {});

  return false;
}

async function ensureHotWalletNonceTable(env) {
  await env.DB_HISTORY.prepare(
    `CREATE TABLE IF NOT EXISTS hot_wallet_nonces (
      address TEXT PRIMARY KEY,
      next_nonce TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`
  ).run();
}

async function allocateHotWalletNonce(env, rpcUrl, fromAddr) {
  await ensureHotWalletNonceTable(env);
  const addrLower = String(fromAddr || "").toLowerCase();

  // Pequeño escalonamiento aleatorio para reducir colisiones simultáneas entre isolates
  await sleep(20 + secureRandomInt(0, 60));

  const chainFloor = await getChainNonceFloor(rpcUrl, addrLower);

  const parseStoredBigInt = (raw) => {
    if (!raw) return 0n;
    try {
      const v = BigInt(String(raw).trim());
      return v >= 0n ? v : 0n;
    } catch {
      return 0n;
    }
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const row = await env.DB_HISTORY.prepare(
      `SELECT next_nonce FROM hot_wallet_nonces WHERE address = ?`
    )
      .bind(addrLower)
      .first();

    const storedNext = parseStoredBigInt(row?.next_nonce);
    const assignedNonce = storedNext > chainFloor ? storedNext : chainFloor;
    const nextToStore = assignedNonce + 1n;
    const now = Date.now();

    await env.DB_HISTORY.prepare(
      `INSERT INTO hot_wallet_nonces (address, next_nonce, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(address) DO UPDATE SET
         next_nonce = excluded.next_nonce,
         updated_at = excluded.updated_at`
    )
      .bind(addrLower, nextToStore.toString(), now)
      .run();

    // Breve pausa y relectura para detectar si otro envío avanzó el contador casi a la vez
    if (attempt === 0) {
      await sleep(25 + secureRandomInt(0, 35));
      const checkRow = await env.DB_HISTORY.prepare(
        `SELECT next_nonce FROM hot_wallet_nonces WHERE address = ?`
      )
        .bind(addrLower)
        .first();
      const confirmedNext = parseStoredBigInt(checkRow?.next_nonce);
      if (confirmedNext > nextToStore) {
        continue;
      }
    }

    return assignedNonce;
  }

  const finalRow = await env.DB_HISTORY.prepare(
    `SELECT next_nonce FROM hot_wallet_nonces WHERE address = ?`
  )
    .bind(addrLower)
    .first();
  const latestStored = parseStoredBigInt(finalRow?.next_nonce);
  const fallbackAssigned = latestStored > chainFloor ? latestStored : chainFloor;

  await env.DB_HISTORY.prepare(
    `INSERT INTO hot_wallet_nonces (address, next_nonce, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       next_nonce = excluded.next_nonce,
       updated_at = excluded.updated_at`
  )
    .bind(addrLower, (fallbackAssigned + 1n).toString(), Date.now())
    .run();

  return fallbackAssigned;
}

async function syncHotWalletNonceToChain(env, rpcUrl, fromAddr, failedNonce = null) {
  await ensureHotWalletNonceTable(env);
  const addrLower = String(fromAddr || "").toLowerCase();

  const chainFloor = await getChainNonceFloor(rpcUrl, addrLower);

  const row = await env.DB_HISTORY.prepare(
    `SELECT next_nonce FROM hot_wallet_nonces WHERE address = ?`
  )
    .bind(addrLower)
    .first();

  let storedNext = 0n;
  if (row?.next_nonce) {
    try {
      storedNext = BigInt(String(row.next_nonce));
    } catch {
      storedNext = 0n;
    }
  }

  // Si el nonce que falló era el último asignado (storedNext === failedNonce + 1n)
  // y la cadena no avanzó hasta failedNonce + 1n, retrocedemos a chainFloor
  // (nunca por debajo de chainFloor, y sin pisar si otro proceso ya avanzó más).
  let targetNext = storedNext;
  if (failedNonce !== null && failedNonce !== undefined) {
    const fNonce = BigInt(failedNonce);
    if (storedNext === fNonce + 1n && chainFloor <= fNonce) {
      targetNext = chainFloor;
    } else if (chainFloor > storedNext) {
      targetNext = chainFloor;
    }
  } else if (chainFloor > storedNext) {
    targetNext = chainFloor;
  }

  const now = Date.now();
  await env.DB_HISTORY.prepare(
    `INSERT INTO hot_wallet_nonces (address, next_nonce, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(address) DO UPDATE SET
       next_nonce = excluded.next_nonce,
       updated_at = excluded.updated_at`
  )
    .bind(addrLower, targetNext.toString(), now)
    .run();

  return targetNext;
}

async function waitForBscReceiptSuccess(rpcUrl, txHash, maxAttempts = 16, delayMs = 2000) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const receipt = await bscRpc(rpcUrl, "eth_getTransactionReceipt", [txHash]);
      if (receipt && typeof receipt.status === "string") {
        return {
          mined: true,
          success: receipt.status.toLowerCase() === "0x1",
          status: receipt.status,
        };
      }
    } catch {}
    if (i < maxAttempts - 1) {
      await sleep(delayMs);
    }
  }
  return { mined: false, success: false, status: null };
}

async function handleAutoWithdraw(request, env, ctx) {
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

  const amount = parseValidAmount(body?.amount);
  const destination = String(body?.destination || "").trim();

  if (!Number.isFinite(amount)) {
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
    return jsonResponse({ ok: false, error: "Ingresa la wallet de destino USDT BEP20 (0x...)." }, 400);
  }
  if (!/^0x[a-fA-F0-9]{40}$/.test(destination)) {
    return jsonResponse(
      { ok: false, error: "Wallet de destino inválida: debe ser una dirección BEP20 (0x...) de 42 caracteres." },
      400
    );
  }
  if (destination.toLowerCase() === getDepositAddress(env).toLowerCase()) {
    return jsonResponse(
      { ok: false, error: "No puedes retirar hacia la wallet de depósito de Carambola Pool." },
      400
    );
  }

    await Promise.all([
    ensureHouseRetiroFeesTable(env),
    ensureGasAlertStateTable(env),
    ensureHotWalletNonceTable(env),
  ]);

  const hotPrivBigInt = parseHotPrivateKey(env);
  if (!hotPrivBigInt) {
    return jsonResponse(
      { ok: false, error: "Retiros automáticos no disponibles temporalmente. Inténtalo más tarde." },
      500
    );
  }

  const wdrTt = BigInt(Math.round(amount * 10000));
  const wdrFeeTt = (wdrTt * 10n) / 1000n;
  const wdrNetTt = wdrTt - wdrFeeTt;
  const feeAmount = round4(Number(wdrFeeTt) / 10000);
  const netSendAmount = round4(Number(wdrNetTt) / 10000);

  // 1) Verificar liquidez real en la wallet caliente ANTES de debitar al usuario
  let hotBnbBal = null;
  let hotUsdtBal = null;
  try {
    [hotBnbBal, hotUsdtBal] = await Promise.all([
      getHotWalletBnbBalance(env),
      getHotWalletUsdtBalance(env),
    ]);
  } catch {
    return jsonResponse(
      { ok: false, error: "No se pudo verificar la liquidez en la red BSC en este momento. Inténtalo de nuevo." },
      503
    );
  }

  if (hotBnbBal === null || hotBnbBal < MIN_BNB_GAS_BUFFER) {
    await notifyAdmins(env, {
      text:
        `⛽ <b>Retiro bloqueado por gas BNB insuficiente</b>\n` +
        `Usuario: <code>${escapeHtml(String(telegramId))}</code> · Monto: <b>${amount.toFixed(4)}</b>\n` +
        `Gas actual: <b>${hotBnbBal !== null ? hotBnbBal.toFixed(8) + " BNB" : "N/D"}</b> (mínimo: <b>${MIN_BNB_GAS_BUFFER} BNB</b>)`,
      parse_mode: "HTML",
    }).catch(() => {});
    return jsonResponse(
      { ok: false, error: "No se pudo procesar el retiro en este momento. Inténtalo de nuevo en unos minutos." },
      503
    );
  }

  if (hotUsdtBal === null || hotUsdtBal < netSendAmount) {
    await notifyAdmins(env, {
      text:
        `🚨 <b>Retiro bloqueado por saldo USDT insuficiente en wallet caliente</b>\n` +
        `Usuario: <code>${escapeHtml(String(telegramId))}</code> · Neto requerido: <b>${netSendAmount.toFixed(4)} USDT</b>\n` +
        `USDT en wallet caliente: <b>${hotUsdtBal !== null ? hotUsdtBal.toFixed(4) + " USDT" : "N/D"}</b>`,
      parse_mode: "HTML",
    }).catch(() => {});
    return jsonResponse(
      { ok: false, error: "No se pudo procesar el retiro en este momento. Inténtalo de nuevo en unos minutos." },
      503
    );
  }

  const now = Date.now();
  const withdrawalId = `WDR_${telegramId}_${now}_${crypto.randomUUID().slice(0, 5)}`;

  const usedBefore = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round4(usedBefore + amount) > DAILY_WITHDRAW_LIMIT_24H) {
    const rem = round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedBefore));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de ${DAILY_WITHDRAW_LIMIT_24H.toFixed(2)} ${WALLET_METHOD} (disponible hoy: ${rem.toFixed(2)}).`,
      },
      400
    );
  }

  // 2) Reservar cupo de 24h en DB_LEDGER y debitar saldo en DB_CORE
  const insRes = await env.DB_LEDGER.prepare(
    `INSERT OR IGNORE INTO withdrawals (withdrawal_id, telegram_id, amount, method, destination, tx_hash, status, created_at, processed_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?, NULL)`
  )
    .bind(withdrawalId, telegramId, amount, WALLET_METHOD, destination, now)
    .run();

  if ((insRes?.meta?.changes ?? 0) === 0) {
    return jsonResponse(
      { ok: false, error: "No se pudo reservar el retiro; inténtalo de nuevo." },
      409
    );
  }

  const usedAfterInsert = await getWithdrawn24h(env.DB_LEDGER, telegramId, now);
  if (round4(usedAfterInsert) > DAILY_WITHDRAW_LIMIT_24H) {
    await env.DB_LEDGER.prepare(`DELETE FROM withdrawals WHERE withdrawal_id = ?`)
      .bind(withdrawalId)
      .run()
      .catch(() => {});
    const rem = round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - Math.max(0, usedAfterInsert - amount)));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de ${DAILY_WITHDRAW_LIMIT_24H.toFixed(2)} ${WALLET_METHOD} (disponible hoy: ${rem.toFixed(2)}).`,
      },
      400
    );
  }

  const debitRes = await env.DB_CORE.prepare(
    `UPDATE users
     SET balance = ROUND(balance - ?, 4), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 4) >= ?`
  )
    .bind(amount, now, telegramId, amount)
    .run();

  // Al fallar el descuento de saldo tras crear el registro 'pending'
  if ((debitRes?.meta?.changes ?? 0) === 0) {
    await env.DB_LEDGER.prepare(
      `UPDATE withdrawals SET status = 'failed', processed_at = ? WHERE withdrawal_id = ?`
    )
      .bind(now, withdrawalId)
      .run()
      .catch(() => {});

    return jsonResponse(
      { ok: false, error: "Saldo insuficiente para este retiro." },
      400
    );
  }

  const rpcUrl = env.BSC_RPC_URL || DEFAULT_BSC_RPC;
  const contractAddr = env.USDT_BEP20_CONTRACT || DEFAULT_USDT_BEP20_CONTRACT;
  const tokenWei = decimalToWeiBigInt(netSendAmount.toFixed(4), USDT_DECIMALS);
  const hotFromAddr = getAddressFromPrivateKey(hotPrivBigInt);

  let expectedTxHash = null;
  let allocatedNonce = null;

  try {
    allocatedNonce = await allocateHotWalletNonce(env, rpcUrl, hotFromAddr);

    // 3) Simula con eth_estimateGas (sin fallback silencioso) y firma
    const signed = await buildSignedBep20Transfer({
      rpcUrl,
      privateKeyHex: env.BEP20_HOT_PRIVATE_KEY,
      tokenContract: contractAddr,
      toAddress: destination,
      amountWei: tokenWei,
      overrideNonce: allocatedNonce,
    });
    expectedTxHash = signed.txHash;

    const sentHash = await bscRpc(rpcUrl, "eth_sendRawTransaction", [signed.rawTxHex]);
    const finalHash = sentHash || expectedTxHash;

    await env.DB_LEDGER.prepare(
      `UPDATE withdrawals SET tx_hash = ?, status = 'processing' WHERE withdrawal_id = ?`
    )
      .bind(finalHash, withdrawalId)
      .run()
      .catch(() => {});

    // 4) Esperar confirmación real en BSC (~32s: 16 x 2000ms)
    const receiptCheck = await waitForBscReceiptSuccess(rpcUrl, finalHash, 16, 2000);
    if (!receiptCheck.mined) {
      const pendingTimeoutErr = new Error("PENDING_ON_CHAIN_TIMEOUT");
      pendingTimeoutErr.code = "PENDING_ON_CHAIN_TIMEOUT";
      throw pendingTimeoutErr;
    }
    if (!receiptCheck.success) {
      throw new Error(`Transacción revertida en cadena BSC (status: ${receiptCheck.status})`);
    }

    const settledAt = Date.now();
    const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(telegramId)
      .first();
    const balAfter = round4(u?.balance ?? 0);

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

    if (feeAmount > 0) {
      try {
        await retryQuietly(() =>
          env.DB_HISTORY.prepare(
            `INSERT OR IGNORE INTO house_withdrawal_fees (fee_id, withdrawal_id, telegram_id, gross_amount, fee_amount, net_sent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(`WF_${withdrawalId}`, withdrawalId, telegramId, amount, feeAmount, netSendAmount, settledAt)
            .run()
        );
      } catch (feeErr) {
        await notifyAdmins(env, {
          text:
            `⚠️ <b>Fallo registrando comisión de retiro</b> <code>${escapeHtml(withdrawalId)}</code> ` +
            `(Comisión: <b>${feeAmount.toFixed(4)}</b>): <code>${escapeHtml(feeErr?.message || "error D1")}</code>`,
          parse_mode: "HTML",
        }).catch(() => {});
      }
    }

    // 🔧 FIX: Publicamos en el canal en segundo plano sin bloquear la respuesta al móvil
if (ctx && typeof ctx.waitUntil === "function") {
  ctx.waitUntil(publishUserWithdrawalToChannel(env, telegramId, amount, destination, finalHash).catch(() => {}));
  ctx.waitUntil(notifyIfHotBnbLow(env, `retiro ${withdrawalId}`).catch(() => {}));
} else {
  publishUserWithdrawalToChannel(env, telegramId, amount, destination, finalHash).catch(() => {});
  notifyIfHotBnbLow(env, `retiro ${withdrawalId}`).catch(() => {});
}

// Respondemos al móvil INMEDIATAMENTE
return jsonResponse({
  ok: true,
  withdrawal_id: withdrawalId,
  amount,
  method: WALLET_METHOD,
  tx_hash: finalHash,
  status: "sent",
  balance: balAfter,
  remaining_24h: round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
});
} catch (err) {
const errMsg = String(err?.message || "fallo RPC");

    // 1. Si tardó en minar, lo dejamos en 'processing'
    if (expectedTxHash && err?.code === "PENDING_ON_CHAIN_TIMEOUT") {
      await env.DB_LEDGER.prepare(
        `UPDATE withdrawals SET tx_hash = COALESCE(tx_hash, ?), status = 'processing' WHERE withdrawal_id = ? AND status IN ('pending', 'processing')`
      )
        .bind(expectedTxHash, withdrawalId)
        .run()
        .catch(() => {});

      const uPending = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
        .bind(telegramId)
        .first();
      const balPending = round4(uPending?.balance ?? 0);

      return jsonResponse({
        ok: true,
        withdrawal_id: withdrawalId,
        amount,
        method: WALLET_METHOD,
        tx_hash: expectedTxHash,
        status: "processing",
        balance: balPending,
        remaining_24h: round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
      });
    }

    // 2. Recuperación normal si ya minó
    if (expectedTxHash) {
      const recoveryReceipt = await waitForBscReceiptSuccess(rpcUrl, expectedTxHash, 3, 1500);
      if (recoveryReceipt.mined && recoveryReceipt.success) {
        const settledAt = Date.now();
        const claimSentRes = await env.DB_LEDGER.prepare(
          `UPDATE withdrawals
           SET tx_hash = COALESCE(tx_hash, ?), status = 'sent', processed_at = ?
           WHERE withdrawal_id = ? AND status IN ('pending', 'processing')`
        )
          .bind(expectedTxHash, settledAt, withdrawalId)
          .run();

        const u = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
          .bind(telegramId)
          .first();
        const balAfter = round4(u?.balance ?? 0);

        if ((claimSentRes?.meta?.changes ?? 0) > 0) {
          await env.DB_LEDGER.batch([
            env.DB_LEDGER.prepare(
              `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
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
          ]).catch(() => {});

          if (feeAmount > 0) {
            await env.DB_HISTORY.prepare(
              `INSERT OR IGNORE INTO house_withdrawal_fees (fee_id, withdrawal_id, telegram_id, gross_amount, fee_amount, net_sent, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(`WF_${withdrawalId}`, withdrawalId, telegramId, amount, feeAmount, netSendAmount, settledAt)
              .run()
              .catch(() => {});
          }

          try {
            await publishUserWithdrawalToChannel(env, telegramId, amount, destination, expectedTxHash);
          } catch {}
        }

        return jsonResponse({
          ok: true,
          withdrawal_id: withdrawalId,
          amount,
          method: WALLET_METHOD,
          tx_hash: expectedTxHash,
          status: "sent",
          balance: balAfter,
          remaining_24h: round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
        });
      }
    }
    
    if (expectedTxHash) {
      return jsonResponse({
        ok: true,
        withdrawal_id: withdrawalId,
        amount,
        method: WALLET_METHOD,
        tx_hash: expectedTxHash,
        status: "processing",
        balance: round4((await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`).bind(telegramId).first())?.balance ?? 0),
        remaining_24h: round4(Math.max(0, DAILY_WITHDRAW_LIMIT_24H - usedAfterInsert)),
      });
    }
    
    if (allocatedNonce !== null) {
      await syncHotWalletNonceToChain(env, rpcUrl, hotFromAddr, allocatedNonce).catch(() => {});
    }

    const refundedAt = Date.now();
    await env.DB_LEDGER.prepare(
      `UPDATE withdrawals SET tx_hash = COALESCE(?, tx_hash), status = 'failed', processed_at = ? WHERE withdrawal_id = ?`
    )
      .bind(expectedTxHash, refundedAt, withdrawalId)
      .run()
      .catch(() => {});

    const refundedOk = await refundUserBalanceWithRetry(
      env.DB_CORE,
      env,
      telegramId,
      amount,
      withdrawalId
    );

    if (!refundedOk) {
      await notifyAdmins(env, {
        text:
          `🚨 <b>Reembolso pendiente en retiro fallido</b> <code>${escapeHtml(withdrawalId)}</code>\n` +
          `Usuario: <code>${escapeHtml(String(telegramId))}</code> · Monto: <b>${amount.toFixed(4)}</b>`,
        parse_mode: "HTML",
      }).catch(() => {});
    }

    if (refundedOk) {
      const uAfterRefund = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
        .bind(telegramId)
        .first();
      const balRestored = round4(uAfterRefund?.balance ?? amount);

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
        .run()
        .catch(() => {});
    }

    await notifyAdmins(env, {
      text: `⚠️ <b>Fallo en el retiro automático</b> <code>${escapeHtml(withdrawalId)}</code> (User: <code>${escapeHtml(String(telegramId))}</code>, Monto: <b>${amount.toFixed(4)}</b>): <code>${escapeHtml(errMsg)}</code>`,
      parse_mode: "HTML",
    }).catch(() => {});

    return jsonResponse(
      { ok: false, error: "El retiro no pudo completarse y el saldo fue devuelto a tu cuenta. Inténtalo más tarde." },
      502
    );
  }
}

const MIN_TRANSFER_AMOUNT = MIN_DEPOSIT_AMOUNT; // 1.0
const MAX_TRANSFER_AMOUNT = MAX_WITHDRAW_AMOUNT; // 50.0
const DAILY_TRANSFER_LIMIT_24H = DAILY_WITHDRAW_LIMIT_24H; // 150.0 en 24h

async function getTransferred24h(dbLedger, senderId, now) {
  const cutoff = now - WINDOW_24H_MS;
  const row = await dbLedger.prepare(
    `SELECT ROUND(COALESCE(SUM(ABS(amount)), 0), 4) AS total_24h
     FROM ledger_entries
     WHERE telegram_id = ? AND type = 'transfer_out' AND created_at >= ?`
  )
    .bind(senderId, cutoff)
    .first();
  return round4(row?.total_24h ?? 0);
}

async function getWithdrawn24h(dbLedger, telegramId, now) {
  const cutoff = now - WINDOW_24H_MS;
  const row = await dbLedger.prepare(
    `SELECT ROUND(COALESCE(SUM(amount), 0), 4) AS total_24h
     FROM withdrawals
     WHERE telegram_id = ? AND status IN ('sent', 'processing', 'pending') AND created_at >= ?`
  )
    .bind(telegramId, cutoff)
    .first();
  return round4(row?.total_24h ?? 0);
}

async function handleInternalTransfer(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Formato de solicitud inválido." }, 400);
  }

  const initData = body?.initData || request.headers.get("X-Telegram-Init-Data") || "";
  const verified = initData && env.BOT_TOKEN ? await verifyTelegramInitData(initData, env.BOT_TOKEN) : null;
  const senderId = Number(verified?.user?.id || 0);
  if (!senderId) {
    return jsonResponse({ ok: false, error: "Sesión de Telegram inválida o expirada. Reabre la Mini App." }, 401);
  }

  const rawRecipient = String(body?.recipient_id ?? body?.to_telegram_id ?? "").replace(/^@/, "").trim();
  const recipientId = /^\d+$/.test(rawRecipient) ? Number(rawRecipient) : 0;
    if (!recipientId || recipientId <= 0) {
    return jsonResponse({ ok: false, error: "Ingresa un ID de Telegram válido para el destinatario." }, 400);
  }
  if (recipientId === senderId) {
    return jsonResponse({ ok: false, error: "No puedes enviarte una transferencia a ti mismo." }, 400);
  }
  const amount = parseValidAmount(body?.amount);
  if (!Number.isFinite(amount) || amount < MIN_TRANSFER_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Transferencia mínima: ${MIN_TRANSFER_AMOUNT.toFixed(4)} ${WALLET_METHOD}.` },
      400
    );
  }
  if (amount > MAX_TRANSFER_AMOUNT) {
    return jsonResponse(
      { ok: false, error: `Transferencia máxima: ${MAX_TRANSFER_AMOUNT.toFixed(4)} ${WALLET_METHOD}.` },
      400
    );
  }

  const recipientUser = await env.DB_CORE.prepare(
    `SELECT telegram_id, username, first_name, status FROM users WHERE telegram_id = ?`
  )
    .bind(recipientId)
    .first();

  if (!recipientUser) {
    return jsonResponse({ ok: false, error: "El usuario destinatario no existe en Carambola Pool." }, 404);
  }
  if (recipientUser.status && recipientUser.status !== "active") {
    return jsonResponse({ ok: false, error: "La cuenta del destinatario no está activa." }, 400);
  }

  await ensureHouseTransferFeesTable(env);
  const amtTt = BigInt(Math.round(amount * 10000));
  const feeTt = (amtTt * 10n) / 1000n; // 1% ganancia de la casa a cargo del remitente
  const feeAmount = round4(Number(feeTt) / 10000);
  const totalDebit = round4(amount + feeAmount);

  const now = Date.now();
  const usedTrf24h = await getTransferred24h(env.DB_LEDGER, senderId, now);
  if (round4(usedTrf24h + amount) > DAILY_TRANSFER_LIMIT_24H) {
    const remTrf = round4(Math.max(0, DAILY_TRANSFER_LIMIT_24H - usedTrf24h));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de transferencias de ${DAILY_TRANSFER_LIMIT_24H.toFixed(4)} ${WALLET_METHOD} (disponible hoy: ${remTrf.toFixed(4)}).`,
      },
      400
    );
  }

  const transferId = `TRF_${senderId}_${recipientId}_${now}_${crypto.randomUUID().slice(0, 5)}`;
  const reserveEntryId = `TOUT_${transferId}`;

  // 1) Debitar saldo del remitente
  const debitRes = await env.DB_CORE.prepare(
    `UPDATE users
     SET balance = ROUND(balance - ?, 4), updated_at = ?
     WHERE telegram_id = ? AND status = 'active' AND ROUND(balance, 4) >= ?`
  )
    .bind(totalDebit, now, senderId, totalDebit)
    .run();

  if ((debitRes?.meta?.changes ?? 0) === 0) {
    const curSender = await env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`)
      .bind(senderId)
      .first();
    const curBal = round4(curSender?.balance ?? 0);
    return jsonResponse(
      {
        ok: false,
        error: `Saldo insuficiente (necesitas ${totalDebit.toFixed(4)} = ${amount.toFixed(4)} + ${feeAmount.toFixed(4)} comisión 1%; disponible: ${curBal.toFixed(4)} ${WALLET_METHOD}).`,
      },
      400
    );
  }

  // 2) Reservar el cupo de 24h en DB_LEDGER antes de acreditar al destinatario
  let senderUser;
  let recipientLabel;
  let senderLabel;
  let senderBalAfterDebit;

  try {
    senderUser = await env.DB_CORE.prepare(
      `SELECT telegram_id, username, first_name, balance FROM users WHERE telegram_id = ?`
    )
      .bind(senderId)
      .first();

  const formatUserLabel = (u, fallbackId) => {
  const cleanName = sanitizeDisplayName(u?.first_name || "");
  const hasCustomName = cleanName && cleanName !== "Jugador";
  if (hasCustomName) return `${cleanName} · ID ${fallbackId}`;
  return `ID ${fallbackId}`;
};

    recipientLabel = formatUserLabel(recipientUser, recipientId);
    senderLabel = formatUserLabel(senderUser, senderId);
    senderBalAfterDebit = round4(senderUser?.balance ?? 0);

    await env.DB_LEDGER.prepare(
      `INSERT INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
       VALUES (?, ?, 'transfer_out', ?, ?, ?, ?, ?)`
    )
      .bind(
        reserveEntryId,
        senderId,
        -amount,
        senderBalAfterDebit,
        transferId,
        `Transferencia enviada a ${recipientLabel}`,
        now
      )
      .run();
  } catch (err) {
  console.error("Error en reserva ledger (transferencia):", err);
  await refundUserBalanceWithRetry(
    env.DB_CORE,
    env,
    senderId,
    totalDebit,
    transferId
  );
  return jsonResponse(
    { ok: false, error: "No se pudo completar la transferencia en este momento. Tu saldo sigue disponible." },
    500
  );
}

  // 3) Comprobar el total acumulado ya incluyendo esta reserva
  const usedAfterReserve = await getTransferred24h(env.DB_LEDGER, senderId, now);
  if (round4(usedAfterReserve) > DAILY_TRANSFER_LIMIT_24H) {
    await env.DB_LEDGER.prepare(`DELETE FROM ledger_entries WHERE entry_id = ?`)
      .bind(reserveEntryId)
      .run()
      .catch(() => {});
    await refundUserBalanceWithRetry(
      env.DB_CORE,
      env,
      senderId,
      totalDebit,
      transferId
    );

    const remTrf = round4(Math.max(0, DAILY_TRANSFER_LIMIT_24H - Math.max(0, usedAfterReserve - amount)));
    return jsonResponse(
      {
        ok: false,
        error: `Superaste el límite diario de transferencias de ${DAILY_TRANSFER_LIMIT_24H.toFixed(4)} ${WALLET_METHOD} (disponible hoy: ${remTrf.toFixed(4)}).`,
      },
      409
    );
  }

  // 4) Acreditar al destinatario; si falla, revertir reserva y saldo del remitente
  try {
    const creditRes = await env.DB_CORE.prepare(
      `UPDATE users
       SET balance = ROUND(balance + ?, 4), updated_at = ?
       WHERE telegram_id = ? AND status = 'active'`
    )
      .bind(amount, now, recipientId)
      .run();

    if ((creditRes?.meta?.changes ?? 0) === 0) {
      throw new Error("RECIPIENT_CREDIT_FAILED");
    }
  } catch {
    let reserveDeleted = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const delRes = await env.DB_LEDGER.prepare(
          `DELETE FROM ledger_entries WHERE entry_id = ?`
        )
          .bind(reserveEntryId)
          .run();
        if ((delRes?.meta?.changes ?? 0) > 0) {
          reserveDeleted = true;
          break;
        }
      } catch {
        if (attempt === 0) await sleep(150);
      }
    }

  const refundedOk = await refundUserBalanceWithRetry(
  env.DB_CORE,
  env,
  senderId,
  totalDebit,
  transferId
);

    if (!reserveDeleted || !refundedOk) {
      await notifyAdmins(env, {
        text:
          `🚨 <b>Revisión manual en transferencia fallida</b> <code>${escapeHtml(transferId)}</code>\n` +
          `Remitente: <code>${escapeHtml(String(senderId))}</code> · Monto debitado: <b>${totalDebit.toFixed(4)}</b>\n` +
          `Reserva borrada: <code>${reserveDeleted ? "sí" : "no"}</code> · Reembolso OK: <code>${refundedOk ? "sí" : "no"}</code>`,
        parse_mode: "HTML",
      }).catch(() => {});
    }

    return jsonResponse(
      {
        ok: false,
        error: refundedOk
          ? "No se pudo completar la transferencia en este momento. Tu saldo sigue disponible."
          : "La transferencia quedó en proceso de verificación. Si no se refleja en breve, inténtalo más tarde.",
      },
      500
    );
  }

  const [senderAfterRow, recipientAfterRow] = await Promise.all([
    env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`).bind(senderId).first(),
    env.DB_CORE.prepare(`SELECT balance FROM users WHERE telegram_id = ?`).bind(recipientId).first(),
  ]);

  const senderBalAfter =
    typeof senderAfterRow?.balance === "number"
      ? round4(senderAfterRow.balance)
      : round4(Math.max(0, senderBalAfterDebit));
  const recipientBalAfter =
    typeof recipientAfterRow?.balance === "number"
      ? round4(recipientAfterRow.balance)
      : round4(amount);

  const ledgerBatch = [
    env.DB_LEDGER.prepare(
      `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
       VALUES (?, ?, 'transfer_in', ?, ?, ?, ?, ?)`
    ).bind(
      `TIN_${transferId}`,
      recipientId,
      amount,
      recipientBalAfter,
      transferId,
      `Transferencia recibida de ${senderLabel}`,
      now
    ),
  ];

  if (feeAmount > 0) {
    ledgerBatch.push(
      env.DB_LEDGER.prepare(
        `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
         VALUES (?, ?, 'transfer_fee', ?, ?, ?, ?, ?)`
      ).bind(
        `TFEE_${transferId}`,
        senderId,
        -feeAmount,
        senderBalAfter,
        transferId,
        `Comisión casa (1%) por transferencia a ID ${recipientId}`,
        now
      )
    );
  }

    try {
    await retryQuietly(() => env.DB_LEDGER.batch(ledgerBatch), 3, 200);
  } catch (ledgerErr) {
    await notifyAdmins(env, {
      text:
        `⚠️ <b>Transferencia acreditada con asiento pendiente en ledger</b> <code>${escapeHtml(transferId)}</code>\n` +
        `De: <code>${escapeHtml(String(senderId))}</code> → Para: <code>${escapeHtml(String(recipientId))}</code> · Monto: <b>${amount.toFixed(4)}</b>\n` +
        `Error: <code>${escapeHtml(ledgerErr?.message || "error D1")}</code>`,
      parse_mode: "HTML",
    }).catch(() => {});
  }

    if (feeAmount > 0) {
    try {
      await retryQuietly(() =>
        env.DB_HISTORY.prepare(
          `INSERT OR IGNORE INTO house_transfer_fees (fee_id, transfer_id, sender_id, recipient_id, transfer_amount, fee_amount, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(`HF_${transferId}`, transferId, senderId, recipientId, amount, feeAmount, now)
          .run()
      );
    } catch (err) {
      await notifyAdmins(env, {
        text:
          `⚠️ <b>Fallo registrando comisión de transferencia</b> <code>${escapeHtml(transferId)}</code> ` +
          `(Comisión: <b>${feeAmount.toFixed(4)}</b>): <code>${escapeHtml(err?.message || "error D1")}</code>`,
        parse_mode: "HTML",
      }).catch(() => {});
    }
  }

  return jsonResponse({
    ok: true,
    transfer_id: transferId,
    recipient_id: recipientId,
    recipient_name: sanitizeDisplayName(recipientUser.first_name),
    recipient_username: recipientUser.username ? `@${recipientUser.username}` : null,
    amount,
    fee_amount: feeAmount,
    total_debited: totalDebit,
    balance: senderBalAfter,
  });
}

async function buildSignedBep20Transfer({
  rpcUrl,
  privateKeyHex,
  tokenContract,
  toAddress,
  amountWei,
  overrideNonce = null,
}) {
  const privBigInt = parsePrivateKeyHex(privateKeyHex);
  if (!privBigInt) {
    throw new Error("Clave privada BEP20 inválida o fuera de rango");
  }
  const fromAddr = getAddressFromPrivateKey(privBigInt);
  const transferDataHex = encodeErc20TransferData(toAddress, amountWei);

  const [chainIdHex, nonceHex, gasPriceHex, estGasHex] = await Promise.all([
    bscRpc(rpcUrl, "eth_chainId", []),
    overrideNonce !== null && overrideNonce !== undefined
      ? Promise.resolve(null)
      : bscRpc(rpcUrl, "eth_getTransactionCount", [fromAddr, "pending"]),
    bscRpc(rpcUrl, "eth_gasPrice", []),
    bscRpc(rpcUrl, "eth_estimateGas", [
      {
        from: fromAddr,
        to: tokenContract,
        value: "0x0",
        data: transferDataHex,
      },
    ]),
  ]);

  if (typeof chainIdHex !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainIdHex.trim())) {
    throw new Error("chainId RPC inválido o no disponible");
  }
  const chainIdBig = BigInt(chainIdHex.trim());
  const chainId = Number(chainIdBig);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`chainId fuera de rango seguro: ${chainIdHex}`);
  }
  const nonce =
    overrideNonce !== null && overrideNonce !== undefined ? BigInt(overrideNonce) : BigInt(nonceHex);
  const gasPrice = BigInt(gasPriceHex);
  const estimatedGas = BigInt(estGasHex.trim());
  const gasLimit = estimatedGas + estimatedGas / 5n;
  const dataBytes = hexToBytes(transferDataHex);

  const unsignedFields = [
    bigIntToMinimalBytes(nonce),
    bigIntToMinimalBytes(gasPrice),
    bigIntToMinimalBytes(gasLimit),
    hexToBytes(tokenContract),
    bigIntToMinimalBytes(0n),
    dataBytes,
    bigIntToMinimalBytes(chainIdBig),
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
  return { rawTxHex, txHash, nonce };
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
  const fracStr = frac.toString().padStart(decimals, "0");
  const num = Number(`${whole.toString()}.${fracStr}`);
  return (Math.round((num + Number.EPSILON) * 10000) / 10000).toFixed(4);
}

function decimalToWeiBigInt(decStr, decimals) {
  const clean = String(decStr ?? "0").trim();
  if (!/^\d+(\.\d+)?$/.test(clean)) {
    throw new Error(`Monto decimal inválido para conversión a wei: ${clean}`);
  }
  const [wholePart, fracPart = ""] = clean.split(".");
  const whole = BigInt(wholePart || "0");
  const fracPadded = fracPart.padEnd(decimals, "0").slice(0, decimals);
  const frac = BigInt(fracPadded || "0");
  return whole * (10n ** BigInt(decimals)) + frac;
}

function hexToBytes(hex) {
  let clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) clean = "0" + clean; 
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
  return keccak_256(inputBytes);
}

function getAddressFromPrivateKey(privKeyBigInt) {
  const hex = privKeyBigInt.toString(16).padStart(64, "0");
  const pubUncompressed = secp256k1.getPublicKey(hex, false);
  const hash = keccak_256(pubUncompressed.slice(1));
  const addrBytes = hash.slice(-20);
  return "0x" + bytesToHex(addrBytes, false).toLowerCase();
}

function signDigestSecp256k1(digestBytes, privKeyBigInt, chainId) {
  const privHex = privKeyBigInt.toString(16).padStart(64, "0");
  const sig = secp256k1.sign(digestBytes, privHex, { lowS: true });
  const v = BigInt(chainId) * 2n + 35n + BigInt(sig.recovery);
  return {
    r: sig.r,
    s: sig.s,
    v,
  };
}

/* ==================== APUESTAS (POST /api/bet, MÍN. 0.10) ==================== */

async function handlePlaceBet(request, env, ctx = null) {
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
  
  if (!VALID_SELECTIONS[pool] || !VALID_SELECTIONS[pool].has(selection)) {
    return jsonResponse(
      { ok: false, error: "Mercado o selección no válida (usa color: red/blue o size: small/big)" },
      400
    );
  }
  const amount = parseValidAmount(body?.amount);
  if (!Number.isFinite(amount) || amount < MIN_BET_AMOUNT) {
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
    const curBal = round4(curUser?.balance ?? 0);
    return jsonResponse(
      { ok: false, error: `Saldo insuficiente para apostar (disponible: ${curBal.toFixed(4)} ${WALLET_METHOD}).` },
      400
    );
  }

  const betId = `BET_${round.round_number}_${telegramId}_${now}_${crypto.randomUUID().slice(0, 6)}`;
  const multiplier = getNetMultiplier(pool, selection);
  const potentialPayout = round4(amount * multiplier);

  try {
    const batchResults = await env.DB_BETS.batch([
      env.DB_BETS.prepare(
        `INSERT INTO bets (bet_id, round_id, telegram_id, pool, selection, amount, payout_amount, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?)`
      ).bind(betId, round.round_id, telegramId, pool, selection, amount, now),
      env.DB_BETS.prepare(
        `UPDATE rounds SET total_volume = ROUND(total_volume + ?, 4) WHERE round_id = ? AND status = 'open'`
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
    const balanceAfter = round4(updatedUser?.balance ?? 0);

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
    const balRefunded = round4(uRefund?.balance ?? amount);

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
      return jsonResponse({ ok: false, error: "Esta ronda acaba de cerrar. Inténtalo en la siguiente." }, 409);
    }
    return jsonResponse({ ok: false, error: "No se pudo registrar la apuesta. Inténtalo de nuevo." }, 500);
  }
  }

async function verifyTelegramInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;

    const authDate = Number(params.get("auth_date") || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authDate || nowSec - authDate > 86400 || authDate > nowSec + 300) { // 🔧 B9: 5 min de margen para relojes adelantados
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

async function processRoundLifecycle(env, _allowTimers = false, ctx = null) {
  const now = Date.now();

  // 1) Recuperar rondas vencidas o atascadas en 'settling' (>10s)
  const stuckRoundsRes = await env.DB_BETS.prepare(
    `SELECT * FROM rounds
     WHERE (status = 'settling' AND settle_at <= ?)
        OR (status IN ('open', 'locked') AND settle_at <= ?)
     ORDER BY round_number ASC
     LIMIT 3`
  )
    .bind(now - 10_000, now)
    .all();

  for (const stuck of stuckRoundsRes.results || []) {
    await settleRound(stuck, env, stuck.status === "settling", ctx);
  }

  let round = await getActiveRound(env.DB_BETS);

  if (!round) {
    round = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, now);
    return { action: "opened", round_number: round.round_number };
  }

  // 2) Bloquear apuestas y precalcular resultado en los últimos 10s
  if (now >= round.lock_at && now < round.settle_at) {
    if (round.status === "open") {
      await env.DB_BETS.prepare(
        `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
      )
        .bind(round.round_id)
        .run();
    }
    await precomputeRoundOutcomeInRow(env.DB_BETS, round);
    return { action: "locked_precomputed", round_number: round.round_number };
  }

  // 3) Si ya pasó settle_at, liquidar y abrir la siguiente ronda
  if (now >= round.settle_at && round.status !== "settled") {
    if (round.status === "open") {
      await env.DB_BETS.prepare(
        `UPDATE rounds SET status = 'locked' WHERE round_id = ? AND status = 'open'`
      )
        .bind(round.round_id)
        .run();
    }

    await settleRound(round, env, round.status === "settling", ctx);
    const nextRound = await ensureOpenRound(env.DB_BETS, env.DB_HISTORY, Date.now());
    return {
      action: "settled_and_opened",
      settled: round.round_number,
      next: nextRound.round_number,
    };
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

  const maxBetNum = Number(lastBetRound?.max_num);
  const maxHistNum = Number(lastHistRound?.max_num);
  const hasAnyAtOrAboveBase =
    (Number.isFinite(maxBetNum) && maxBetNum >= baseNum) ||
    (Number.isFinite(maxHistNum) && maxHistNum >= baseNum);

  const nextNum = hasAnyAtOrAboveBase
    ? Math.max(
        Number.isFinite(maxBetNum) ? maxBetNum : baseNum,
        Number.isFinite(maxHistNum) ? maxHistNum : baseNum
      ) + 1
    : baseNum;

// 🔧 FIX: Buscamos el tiempo exacto en que terminó la ronda anterior.
// Si el servidor durmió, esto evita que las rondas se salten o se solapen.
const lastRoundRow = await dbBets.prepare(
  `SELECT settle_at FROM rounds ORDER BY settle_at DESC LIMIT 1`
).first();

// Calculamos el bloque de tiempo basado en el reloj actual
let alignedOpen = Math.floor(now / ROUND_DURATION_MS) * ROUND_DURATION_MS;

// Si existe una ronda anterior, la nueva ronda DEBE empezar justo donde terminó la anterior
if (lastRoundRow && lastRoundRow.settle_at) {
  alignedOpen = Math.max(alignedOpen, Number(lastRoundRow.settle_at));
}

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

  return (
    (await getActiveRound(dbBets)) ||
    (await dbBets.prepare(`SELECT * FROM rounds WHERE round_id = ?`).bind(roundId).first())
  );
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

  const amtColor = round4(optionTotals?.color?.get(colorVal) || 0);
  const amtSize = round4(optionTotals?.size?.get(sizeVal) || 0);

  return round4(amtColor + amtSize);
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

async function precomputeRoundOutcomeInRow(dbBets, round) {
  if (!round || !round.round_id) return null;

  const hasSavedOutcome =
    Number.isInteger(Number(round.winning_number)) &&
    (round.winning_color === "red" || round.winning_color === "blue") &&
    (round.winning_size === "small" || round.winning_size === "big");

  if (hasSavedOutcome) {
    return {
      winNum: Number(round.winning_number),
      winColor: round.winning_color,
      winSize: round.winning_size,
    };
  }

  if (precalculatingRoundIds.has(round.round_id)) {
    return null;
  }
  precalculatingRoundIds.add(round.round_id);
  if (precalculatingRoundIds.size > 200) {
    precalculatingRoundIds.clear();
    precalculatingRoundIds.add(round.round_id);
  }

  try {
    const freshRound = await dbBets
      .prepare(
        `SELECT round_id, status, winning_number, winning_color, winning_size
         FROM rounds WHERE round_id = ?`
      )
      .bind(round.round_id)
      .first();

    if (!freshRound || freshRound.status === "settled") return null;

    const alreadySaved =
      Number.isInteger(Number(freshRound.winning_number)) &&
      (freshRound.winning_color === "red" || freshRound.winning_color === "blue") &&
      (freshRound.winning_size === "small" || freshRound.winning_size === "big");

    if (alreadySaved) {
      return {
        winNum: Number(freshRound.winning_number),
        winColor: freshRound.winning_color,
        winSize: freshRound.winning_size,
      };
    }

    const betsRes = await dbBets
      .prepare(
        `SELECT pool, selection, amount FROM bets WHERE round_id = ? AND status = 'pending'`
      )
      .bind(round.round_id)
      .all();

    const optionTotals = {
      color: new Map(),
      size: new Map(),
    };

    for (const bet of betsRes.results || []) {
      const amt = round4(Number(bet.amount) || 0);
      if (optionTotals[bet.pool]) {
        const prev = optionTotals[bet.pool].get(bet.selection) || 0;
        optionTotals[bet.pool].set(bet.selection, round4(prev + amt));
      }
    }

    const winNum = pickCoherentWinningNumber(optionTotals);
    const winColor = getColorFromNumber(winNum);
    const winSize = getSizeFromNumber(winNum);

    await dbBets
      .prepare(
        `UPDATE rounds
         SET winning_number = COALESCE(winning_number, ?),
             winning_color = COALESCE(winning_color, ?),
             winning_size = COALESCE(winning_size, ?)
         WHERE round_id = ? AND status IN ('open', 'locked', 'settling')`
      )
      .bind(winNum, winColor, winSize, round.round_id)
      .run();

    return { winNum, winColor, winSize };
  } finally {
    precalculatingRoundIds.delete(round.round_id);
  }
}

async function settleRound(round, env, allowResumeSettling = false, ctx = null) {
  const alreadySettled = await env.DB_HISTORY.prepare(
    `SELECT round_id FROM round_history WHERE round_id = ?`
  )
    .bind(round.round_id)
    .first();

  if (alreadySettled) {
    await env.DB_BETS.prepare(
      `UPDATE rounds SET status = 'settled' WHERE round_id = ? AND status != 'settled'`
    )
      .bind(round.round_id)
      .run();
    return;
  }

  const allowedStatuses = allowResumeSettling
    ? `('open', 'locked', 'settling')`
    : `('open', 'locked')`;

  const claimRes = await env.DB_BETS.prepare(
    `UPDATE rounds SET status = 'settling' WHERE round_id = ? AND status IN ${allowedStatuses}`
  )
    .bind(round.round_id)
    .run();

  if ((claimRes?.meta?.changes ?? 0) === 0) {
    return;
  }
  const settledAt = Math.max(Date.now(), Number(round.settle_at || 0));
  await ensureHouseAdminRefFeesTable(env);

  const betsRes = await env.DB_BETS.prepare(
    `SELECT * FROM bets WHERE round_id = ? AND status = 'pending'`
  )
    .bind(round.round_id)
    .all();

  let bets = betsRes.results || [];
  let resumingSettledBets = false;

  if (bets.length === 0) {
    const settledBetsRes = await env.DB_BETS.prepare(
      `SELECT * FROM bets WHERE round_id = ? AND status IN ('won', 'lost')`
    )
      .bind(round.round_id)
      .all();

    const settledBets = settledBetsRes.results || [];
    if (settledBets.length > 0) {
      bets = settledBets;
      resumingSettledBets = true;
    }
  }

  const existingLedgerRes = await env.DB_LEDGER.prepare(
    `SELECT entry_id
     FROM ledger_entries
     WHERE reference_id = ? AND type IN ('bet_win', 'referral_commission')`
  )
    .bind(round.round_id)
    .all();

  const existingEntryIds = new Set(
    (existingLedgerRes.results || []).map((r) => String(r.entry_id))
  );

  const SCALE = 10000n; // 1.0000 = 10000n (4 decimales exactos)

  const toTt = (val) => BigInt(Math.round((Number(val) || 0) * 10000));
  const ttToNum4 = (tt) => Number(tt) / 10000;

  let rawVolumeTt = 0n;
  let totalVolume = 0;
  let totalPayout = 0;
  let totalHouseComm = 0;
  let totalRefComm = 0;

  const optionTotals = {
    color: new Map(),
    size: new Map(),
  };

    for (const bet of bets) {
    const amtTt = toTt(bet.amount);
    if (optionTotals[bet.pool]) {
      const prev = optionTotals[bet.pool].get(bet.selection) || 0;
      optionTotals[bet.pool].set(bet.selection, round4(prev + ttToNum4(amtTt)));
    }
  }

    const freshRoundRow = await env.DB_BETS.prepare(
    `SELECT winning_number, winning_color, winning_size
     FROM rounds WHERE round_id = ?`
  )
    .bind(round.round_id)
    .first();

  const srcRound = freshRoundRow || round;
  const hasSavedOutcome =
    Number.isInteger(Number(srcRound.winning_number)) &&
    (srcRound.winning_color === "red" || srcRound.winning_color === "blue") &&
    (srcRound.winning_size === "small" || srcRound.winning_size === "big");

  const winNum = hasSavedOutcome
    ? Number(srcRound.winning_number)
    : pickCoherentWinningNumber(optionTotals);
  const winColor = hasSavedOutcome
    ? srcRound.winning_color
    : getColorFromNumber(winNum);
  const winSize = hasSavedOutcome
    ? srcRound.winning_size
    : getSizeFromNumber(winNum);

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
      userMap.set(Number(u.telegram_id), { ...u, balance: round4(Number(u.balance) || 0) });
    }

    const refTenThousandthsByUser = new Map();
    const userBalanceDeltaTt = new Map();
    const userStatsDelta = new Map();
    const ledgerStatements = [];
    const betUpdateStatements = [];

    const winningItems = [];
    let targetPayoutSumTt = 0n;

    for (const bet of bets) {
      const amtTt = toTt(bet.amount);
      rawVolumeTt += amtTt;
      const amt = ttToNum4(amtTt);
      
      const user = userMap.get(Number(bet.telegram_id)) || {
      telegram_id: Number(bet.telegram_id),
      balance: 0,
      referrer_l1: null,
      referrer_l2: null,
    };

      // 1.5% exacto = * 15 / 1000 (ej: 1.0000 [10000n] * 15 / 1000 = 150n -> 0.0150)
      // 1.0% exacto = * 10 / 1000 (ej: 1.0000 [10000n] * 10 / 1000 = 100n -> 0.0100)
      const l1Tt = amtTt > 0n ? (amtTt * 15n) / 1000n : 0n;
      const l2Tt = amtTt > 0n ? (amtTt * 10n) / 1000n : 0n;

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

      const st = userStatsDelta.get(bet.telegram_id) || { bets: 0, wins: 0, wageredTt: 0n, wonTt: 0n };
      st.bets += 1;
      st.wageredTt += amtTt;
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
      const multScaled = BigInt(Math.round(mult * 10000));
      const targetPayoutTt = (amtTt * multScaled) / SCALE;

      targetPayoutSumTt += targetPayoutTt;
      winningItems.push({ bet, amtTt, targetPayoutTt });
    }

    let totalRefTt = 0n;
    const refCredits = new Map();
    for (const [refId, tt] of refTenThousandthsByUser.entries()) {
      totalRefTt += tt.l1Tt + tt.l2Tt;
      refCredits.set(refId, {
        l1: ttToNum4(tt.l1Tt),
        l2: ttToNum4(tt.l2Tt),
        l1Tt: tt.l1Tt,
        l2Tt: tt.l2Tt,
      });
    }

    // Sin recorte a usuarios: cada apuesta ganadora recibe su 1.90x íntegro
    let totalPayoutTt = 0n;

    for (let idx = 0; idx < winningItems.length; idx++) {
      const item = winningItems[idx];
      const payoutTt = item.targetPayoutTt;

      item.finalPayoutTt = payoutTt;
      totalPayoutTt += payoutTt;

      const finalNetPayout = ttToNum4(payoutTt);
      const st = userStatsDelta.get(item.bet.telegram_id);
      st.wins += 1;
      st.wonTt += payoutTt;

      if (
        !resumingSettledBets ||
        Number(item.bet.payout_amount || 0) !== finalNetPayout ||
        item.bet.status !== "won"
      ) {
        betUpdateStatements.push(
          env.DB_BETS.prepare(
            `UPDATE bets SET status = 'won', payout_amount = ?, settled_at = ? WHERE bet_id = ?`
          ).bind(finalNetPayout, settledAt, item.bet.bet_id)
        );
      }

      const winEntryId = `WIN_${item.bet.bet_id}`;
      if (!existingEntryIds.has(winEntryId)) {
        existingEntryIds.add(winEntryId);

        const prevDeltaTt = userBalanceDeltaTt.get(item.bet.telegram_id) || 0n;
        const nextDeltaTt = prevDeltaTt + payoutTt;
        userBalanceDeltaTt.set(item.bet.telegram_id, nextDeltaTt);

        const baseBalTt = toTt(userMap.get(item.bet.telegram_id)?.balance || 0);
        const currentBal = ttToNum4(baseBalTt + nextDeltaTt);

        ledgerStatements.push(
          env.DB_LEDGER.prepare(
            `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
             VALUES (?, ?, 'bet_win', ?, ?, ?, ?, ?)`
          ).bind(
            winEntryId,
            item.bet.telegram_id,
            finalNetPayout,
            currentBal,
            round.round_id,
            `Premio Ronda #${round.round_number} (${item.bet.pool}:${item.bet.selection})`,
            settledAt
          )
        );
      }
    }

    // Ganancia de la casa en la ronda: lo restante tras premios y referidos (nunca por debajo de 0)
    let houseCommTt = rawVolumeTt - totalPayoutTt - totalRefTt;
    if (houseCommTt < 0n) {
      houseCommTt = 0n;
    }

    totalVolume = ttToNum4(rawVolumeTt);
    totalPayout = ttToNum4(totalPayoutTt);
    totalRefComm = ttToNum4(totalRefTt);
    totalHouseComm = ttToNum4(houseCommTt);

    if (betUpdateStatements.length > 0) {
      await runBatchedInChunks(env.DB_BETS, betUpdateStatements, 50);
    }

    const combinedUserUpdates = new Map();

    for (const [uid, deltaTt] of userBalanceDeltaTt.entries()) {
      const cur = combinedUserUpdates.get(uid) || { balanceAdd: 0, refAdd: 0, l1Add: 0, l2Add: 0 };
      cur.balanceAdd = round4(cur.balanceAdd + ttToNum4(deltaTt));
      combinedUserUpdates.set(uid, cur);
    }

    const adminRefStatements = [];
    for (const [refId, credit] of refCredits.entries()) {
      const l1Add = round4(credit.l1);
      const l2Add = round4(credit.l2);
      const totalRef = round4(l1Add + l2Add);
      if (totalRef <= 0) continue;

      const refEntryId = `REF_${round.round_id}_${refId}`;
      if (existingEntryIds.has(refEntryId)) {
        continue;
      }
      existingEntryIds.add(refEntryId);

      if (isAdmin(env, refId)) {
        const adminRefEntryId = `AREF_${round.round_id}_${refId}`;
        adminRefStatements.push(
          env.DB_HISTORY.prepare(
            `INSERT OR IGNORE INTO house_admin_ref_fees (ref_fee_id, round_id, admin_id, amount, created_at)
             VALUES (?, ?, ?, ?, ?)`
          ).bind(
            adminRefEntryId,
            round.round_id,
            Number(refId),
            totalRef,
            settledAt
          )
        );
      }

      const cur = combinedUserUpdates.get(refId) || { balanceAdd: 0, refAdd: 0, l1Add: 0, l2Add: 0 };
      cur.balanceAdd = round4(cur.balanceAdd + totalRef);
      cur.refAdd = round4(cur.refAdd + totalRef);
      cur.l1Add = round4(cur.l1Add + l1Add);
      cur.l2Add = round4(cur.l2Add + l2Add);
      combinedUserUpdates.set(refId, cur);

      const refUser = userMap.get(Number(refId)) || { balance: 0 };
      const prevRefBal = round4(refUser.balance || 0);
      const priorDeltaForRef = ttToNum4(userBalanceDeltaTt.get(refId) || 0n);
      const refBalAfter = round4(prevRefBal + priorDeltaForRef + l1Add + l2Add);

      ledgerStatements.push(
        env.DB_LEDGER.prepare(
          `INSERT OR IGNORE INTO ledger_entries (entry_id, telegram_id, type, amount, balance_after, reference_id, description, created_at)
           VALUES (?, ?, 'referral_commission', ?, ?, ?, ?, ?)`
        ).bind(
          refEntryId,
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
           last_settled_round_id = ?,
           updated_at = ?
       WHERE telegram_id = ? AND (last_settled_round_id IS NULL OR last_settled_round_id != ?)`
    ).bind(balAdd, refAdd, l1Add, l2Add, round.round_id, settledAt, uid, round.round_id)
  );
}

    if (coreStatements.length > 0) {
      await runBatchedInChunks(env.DB_CORE, coreStatements, 50);
    }

    if (ledgerStatements.length > 0) {
      await runBatchedInChunks(env.DB_LEDGER, ledgerStatements, 50);
    }

    // 🛡️ B18: Verificamos si esta ronda ya fue procesada en las estadísticas
await ensureStatsProcessedTable(env);
const statsCheck = await env.DB_HISTORY.prepare(
  `INSERT OR IGNORE INTO rounds_stats_processed (round_id, created_at) VALUES (?, ?)`
).bind(round.round_id, settledAt).run();

const isNewStatsRound = (statsCheck?.meta?.changes ?? 0) > 0;

if (isNewStatsRound) {
  const statsStatements = [];
  for (const [uid, st] of userStatsDelta.entries()) {
    statsStatements.push(
      env.DB_HISTORY.prepare(
        `INSERT INTO user_stats (telegram_id, total_bets, total_wins, total_wagered, total_won, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(telegram_id) DO UPDATE SET
           total_bets = total_bets + excluded.total_bets,
           total_wins = total_wins + excluded.total_wins,
           total_wagered = ROUND(total_wagered + excluded.total_wagered, 4),
           total_won = ROUND(total_won + excluded.total_won, 4),
           updated_at = excluded.updated_at`
      ).bind(uid, st.bets, st.wins, ttToNum4(st.wageredTt), ttToNum4(st.wonTt), settledAt)
    );
  }
  if (statsStatements.length > 0) {
    await runBatchedInChunks(env.DB_HISTORY, statsStatements, 50);
  }
}

if (adminRefStatements.length > 0) {
  await runBatchedInChunks(env.DB_HISTORY, adminRefStatements, 50);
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
    const channelPayload = {
    roundId: round.round_id,
    roundNumber: round.round_number,
    winNum,
    winColor,
    winSize,
    totalVolume,
    totalPayout,
  };

  const publishTask = (async () => {
    if (CHANNEL_PUBLISH_DELAY_MS > 0) {
      await sleep(CHANNEL_PUBLISH_DELAY_MS);
    }
    try {
      const channelMsgId = await publishRoundResultToChannel(env, channelPayload);
      if (channelMsgId) {
        await env.DB_HISTORY.prepare(
          `UPDATE round_history SET channel_message_id = ? WHERE round_id = ?`
        )
          .bind(channelMsgId, channelPayload.roundId)
          .run()
          .catch(() => {});
      }
    } catch (err) {
      await notifyAdmins(env, {
        text: `⚠️ <b>Fallo la publicación de la Ronda #${channelPayload.roundNumber}</b>: <code>${escapeHtml(err?.message || "error")}</code>`,
        parse_mode: "HTML",
      }).catch(() => {});
    }
  })();

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(publishTask);
  } else {
    await publishTask;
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

  let diag = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    diag = await sendChannelMessageWithDiag(env.BOT_TOKEN, channel, text);
    if (diag.ok) break;
    if (attempt === 0) await sleep(600);
  }
  if (!diag?.ok) {
    await notifyAdmins(env, {
      text: `⚠️ <b>Error publicando Ronda #${escapeHtml(String(data?.roundNumber ?? ""))} en canal</b> (<code>${escapeHtml(channel)}</code>): ${escapeHtml(diag?.error || "error")}`,
      parse_mode: "HTML",
    });
    return null;
  }
  return diag.message_id;
}

async function publishUserWithdrawalToChannel(env, telegramId, amount, destination, txHash) {
  if (isAdmin(env, telegramId)) {
    return null;
  }
  const channel = getChannelTarget(env);
  let userLabel = String(telegramId);

  try {
    const userRow = await env.DB_CORE.prepare(
      "SELECT first_name, username FROM users WHERE telegram_id = ?"
    )
      .bind(Number(telegramId))
      .first();

    const cleanFirst = sanitizeDisplayName(userRow?.first_name || "");
    const hasCustomName = cleanFirst && cleanFirst !== "Jugador";
    const displayName = hasCustomName
      ? cleanFirst
      : userRow?.username
      ? `@${userRow.username}`
      : "";

    if (displayName) {
      userLabel = `${displayName} · ID ${telegramId}`;
    }
  } catch (_) {
    // Si falla la consulta, mantiene el ID como respaldo
  }

  const utcTime =
    new Date().toLocaleString("es-ES", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
    }) + " UTC";

  const amountNum = round4(Number(amount) || 0);
const feeAmount = round4(amountNum * WITHDRAW_FEE_RATE);
const netAmount = round4(amountNum - feeAmount);

const text =
  `🆕️ <b>Retiro confirmado</b>\n\n` +
  `👤 <b>Usuario:</b> <code>${escapeHtml(userLabel)}</code>\n` +
  `💵 <b>Monto solicitado:</b> <b>${escapeHtml(amountNum.toFixed(4))} ${escapeHtml(WALLET_METHOD)}</b>\n` +
  `✅ <b>Comisión (1%):</b> <b>-${escapeHtml(feeAmount.toFixed(4))} ${escapeHtml(WALLET_METHOD)}</b>\n` +
  `📤 <b>Monto enviado:</b> <b>${escapeHtml(netAmount.toFixed(4))} ${escapeHtml(WALLET_METHOD)}</b>\n` +
  `📥 <b>Destino:</b> <code>${escapeHtml(String(destination || ""))}</code>\n` +
  `🔗 <b>txHash:</b> <code>${escapeHtml(String(txHash || ""))}</code>\n` +
  `🕒 <b>Hora:</b> <code>${escapeHtml(utcTime)}</code>`;
  
  const diag = await sendChannelMessageWithDiag(env.BOT_TOKEN, channel, text, true);
  return diag?.message_id || null;
}

/* ==================== UTILIDADES ==================== */
const PANEL_IDLE_TTL_MS = 5 * 60 * 1000;

function getAdminIds(env) {
  const raw = String(env.ADMIN_TELEGRAM_IDS || "");
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function isAdmin(env, telegramId) {
  if (!telegramId) return false;
  return getAdminIds(env).includes(String(telegramId).trim());
}

async function ensureHousePanelsTable(env) {
  if (!env.DB_HISTORY) return;
  await env.DB_HISTORY.prepare(`
    CREATE TABLE IF NOT EXISTS house_admin_panels (
      panel_key TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      panel_type TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `).run();
}

async function getChainNonceFloor(rpcUrl, addrLower) {
  const [latestHex, pendingHex] = await Promise.all([
    bscRpc(rpcUrl, "eth_getTransactionCount", [addrLower, "latest"]).catch(() => "0x0"),
    bscRpc(rpcUrl, "eth_getTransactionCount", [addrLower, "pending"]).catch(() => "0x0"),
  ]);
  const latestNonce = /^0x[0-9a-fA-F]+$/.test(String(latestHex || "")) ? BigInt(latestHex) : 0n;
  const pendingNonce = /^0x[0-9a-fA-F]+$/.test(String(pendingHex || "")) ? BigInt(pendingHex) : 0n;
  return pendingNonce > latestNonce ? pendingNonce : latestNonce;
}

async function retryQuietly(fn, attempts = 3, delayMs = 200) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await sleep(delayMs);
      }
    }
  }
  throw lastErr;
}

async function clearPreviousHousePanel(env, chatId, adminId) {
  if (!env.DB_HISTORY) return;
  await ensureHousePanelsTable(env);
  const panelKey = `${chatId}:${adminId}`;
  const row = await env.DB_HISTORY.prepare(
    `SELECT chat_id, message_id FROM house_admin_panels WHERE panel_key = ?`
  )
    .bind(panelKey)
    .first();

  if (row) {
    await deleteTelegramMessage(env.BOT_TOKEN, row.chat_id, row.message_id);
    await env.DB_HISTORY.prepare(
      `DELETE FROM house_admin_panels WHERE panel_key = ?`
    )
      .bind(panelKey)
      .run();
  }
}

async function registerHousePanel(env, chatId, adminId, messageId, panelType) {
  if (!env.DB_HISTORY || !messageId) return;
  await ensureHousePanelsTable(env);
  const now = Date.now();
  const expiresAt = now + PANEL_IDLE_TTL_MS;
  const panelKey = `${chatId}:${adminId}`;

  await env.DB_HISTORY.prepare(`
    INSERT INTO house_admin_panels (panel_key, chat_id, message_id, panel_type, expires_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key) DO UPDATE SET
      chat_id = excluded.chat_id,
      message_id = excluded.message_id,
      panel_type = excluded.panel_type,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `)
    .bind(panelKey, String(chatId), Number(messageId), panelType, expiresAt, now)
    .run();
}

async function touchHousePanel(env, chatId, adminId) {
  if (!env.DB_HISTORY) return;
  await ensureHousePanelsTable(env);
  const now = Date.now();
  await env.DB_HISTORY.prepare(`
    UPDATE house_admin_panels
    SET expires_at = ?, updated_at = ?
    WHERE panel_key = ?
  `)
    .bind(now + PANEL_IDLE_TTL_MS, now, `${chatId}:${adminId}`)
    .run();
}

async function cleanupExpiredHousePanels(env) {
  if (!env.DB_HISTORY) return;
  await ensureHousePanelsTable(env);
  const now = Date.now();
  
  // Reintentar el SELECT si es error transitorio
  let expired;
  try {
    expired = await retryQuietly(() =>
      env.DB_HISTORY.prepare(
        `SELECT panel_key, chat_id, message_id FROM house_admin_panels WHERE expires_at <= ?`
      ).bind(now).all(),
      3, 500
    );
  } catch (e) {
    console.error("cleanupExpiredHousePanels: SELECT falló tras reintentos:", e);
    return; // salir sin romper el cron
  }

  const rows = expired?.results || [];
  for (const row of rows) {
    await deleteTelegramMessage(env.BOT_TOKEN, row.chat_id, row.message_id);
    await env.DB_HISTORY.prepare(
      `DELETE FROM house_admin_panels WHERE panel_key = ?`
    ).bind(row.panel_key).run().catch(() => {}); // si el DELETE falla, se limpiará en el próximo ciclo
  }
}

function parseDecimal(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  if (typeof val === "string") {
    const clean = val.trim().replace(",", ".");
    return clean === "" ? NaN : Number(clean);
  }
  return NaN;
}

function parsePrivateKeyHex(rawKey) {
  if (!rawKey) return null;
  const cleanKey = String(rawKey).trim().replace(/^0x/i, "");
  if (!/^[a-fA-F0-9]{64}$/.test(cleanKey)) return null;
  const privBigInt = BigInt("0x" + cleanKey);
  if (privBigInt <= 0n || privBigInt >= SECP_N) return null;
  return privBigInt;
}

function parseHotPrivateKey(env) {
  return parsePrivateKeyHex(env?.BEP20_HOT_PRIVATE_KEY);
}

function round4(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}
function parseValidAmount(rawVal) {
  const parsed = parseDecimal(rawVal);
  if (!Number.isFinite(parsed) || parsed <= 0) return NaN;
  const rounded = round4(parsed);
  return rounded > 0 ? rounded : NaN;
}

async function runBatchedInChunks(db, statements, chunkSize = 50) {
  for (let i = 0; i < statements.length; i += chunkSize) {
    const slice = statements.slice(i, i + chunkSize);
    if (slice.length > 0) {
      await db.batch(slice);
    }
  }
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

async function notifyAdmins(envOrToken, payload) {
  const isEnvObj = envOrToken && typeof envOrToken === "object" && "BOT_TOKEN" in envOrToken;
  const token = isEnvObj ? envOrToken.BOT_TOKEN : envOrToken;
  if (!token) return;

  const ids = getAdminIds(envOrToken);

  for (const adminId of ids) {
    if (!/^\d+$/.test(adminId)) continue;
    await sendTelegramMessage(token, { ...payload, chat_id: Number(adminId) });
  }
}

async function sendTelegramMessage(token, payload) {
  if (!token) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return await res.json();
  } catch {
    return null;
  }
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
  const rawChat = typeof env?.CHAT_URL === "string" ? env.CHAT_URL.trim() : "";
  const botUsername = String(env?.BOT_USERNAME || "").trim().replace(/^@/, "");
  const depAddr = getDepositAddress(env);
  const safeBotJson = JSON.stringify(botUsername).replace(/</g, "\\u003c");
  const safeChannelJson = JSON.stringify(channel).replace(/</g, "\\u003c");
  const safeChatJson = JSON.stringify(rawChat).replace(/</g, "\\u003c");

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
    h1 { 
  margin: 0 0 4px; 
  font-size: 22px; 
  letter-spacing: 0.5px;
  background: linear-gradient(90deg, #60a5fa, #c084fc);
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  font-weight: 800;
}

#tg-user {
  color: #c084fc; /* Violeta */
  font-weight: 600;
  font-size: 13px;
}
    h2 { margin: 0 0 10px; font-size: 15px; color: #e2e8f0; }
    p { margin: 5px 0; color: #b8c4dc; font-size: 13px; word-break: break-word; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
   .badge { 
  display: inline-block; 
  background: #08fd95; /* Fondo verde muy claro (casi blanco) */
  color: #047857; /* Texto verde oscuro fuerte (Emerald 700) */
  border: 2px solid #10b981; /* Borde verde grueso y fuerte */
  padding: 5px 12px; 
  border-radius: 999px; 
  font-size: 12px; 
  font-weight: 800; /* Letra más gruesa */
  box-shadow: 0 0 8px rgba(16, 185, 129, 0.4); 
}

.locked { 
  background: #f9a0ca; /* Fondo rojo muy claro (casi blanco) */
  color: #b91c1c; /* Texto rojo oscuro fuerte (Red 700) */
  border: 2px solid #ef4444; /* Borde rojo grueso y fuerte */
  box-shadow: 0 0 8px rgba(239, 68, 68, 0.4); 
}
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
    .wallet-addr { flex: 1; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11.5px; color: #a7f3d0; word-break: break-all; user-select: all; }
    .stack-featured-box { padding: 13px 12px; gap: 10px; border-radius: 12px; }
    .stack-featured-text { font-size: 14px; line-height: 1.4; font-weight: 600; }
    .ref-link-box {
      background: #0b101b;
      border: 1px solid #2b3f66;
      border-radius: 10px;
      padding: 8px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .epic-addr-text {
      font-size: 11.5px;
      font-weight: 800;
      letter-spacing: 0.04em;
      color: #e0f2fe;
      text-shadow: 0 0 10px rgba(56, 189, 248, 0.35);
    }
    .bet-input-box {
      background: transparent;
      border: none;
      padding: 0;
      margin: 10px 0;
    }
    .bet-input-box input,
    #bet-amount {
      width: 100%;
      box-sizing: border-box;
      background: #0b101b;
      border: 1px solid #2b3f66;
      border-radius: 10px;
      padding: 12px 14px;
      color: #f8fafc;
    }
    .btn-copy { flex-shrink: 0; padding: 8px 12px; border: 1px solid #3b82f6; border-radius: 8px; background: #1d4ed8; color: #fff; font-size: 12px; font-weight: 700; cursor: pointer; }
    .btn-bet { width: 100%; padding: 12px; border: none; border-radius: 12px; background: #16a34a; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; margin-top: 2px; }
    .btn-sec { width: 100%; padding: 11px; border: none; border-radius: 11px; background: #2563eb; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    .btn-bet:disabled, .btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }
    .status-msg { margin-top: 8px; font-size: 13px; min-height: 18px; word-break: break-word; line-height: 1.35; }
    .pill { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 8px; background: #1d2942; border: 1px solid #2e4066; font-size: 12px; margin: 3px 2px; color: #e2e8f0; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot-red { background: #ef4444; }
    .dot-blue { background: #3b82f6; }
    #my-bets {
      display: flex;
      flex-wrap: nowrap;
      gap: 4px;
      overflow-x: auto;
      scrollbar-width: none;
    }
    #my-bets::-webkit-scrollbar {
      display: none;
    }
    #prev-round-history-chips {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 5px;
    }
    #prev-round-history-chips .pill-compact {
      justify-content: center;
      text-align: center;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: unset;
    }
    .pill-compact {
      padding: 3px 6px;
      font-size: 10.5px;
      margin: 0;
      gap: 3px;
      white-space: nowrap;
      flex: 0 0 auto;
    }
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
    .tri-icon {
      display: inline;
      color: #4ade80;
      font-weight: 800;
      font-size: 11px;
      line-height: 1;
      margin-right: 0;
      letter-spacing: -2px;
      vertical-align: 0;
    }
    .channel-link { color: #60a5fa; text-decoration: none; font-weight: 700; }
    .channel-link:hover { text-decoration: underline; }
    .round-gain-banner {
      display: none;
      margin: 8px 0 4px;
      padding: 9px 11px;
      border-radius: 11px;
      background: linear-gradient(90deg, #0f2920 0%, #14362a 100%);
      border: 1px solid #22c55e;
      color: #e2fbe9;
      font-size: 12px;
      line-height: 1.35;
      white-space: normal;
      overflow: visible;
      text-overflow: clip;
      word-break: break-word;
    }
     .round-gain-banner strong {
      color: #4ade80;
      font-size: 12.5px;
      font-weight: 800;
    }
  @keyframes pulse-green {
  0% { opacity: 1; box-shadow: 0 0 0 0 rgba(4, 120, 87, 0.7); }
  50% { opacity: 0.5; box-shadow: 0 0 0 4px rgba(4, 120, 87, 0); }
  100% { opacity: 1; box-shadow: 0 0 0 0 rgba(4, 120, 87, 0); }
}

.dot-pulse {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: #047857;
  animation: pulse-green 2.5s infinite;
  vertical-align: middle;
  margin-right: 4px;
}

@keyframes pulse-red {
  0% { opacity: 1; box-shadow: 0 0 0 0 rgba(185, 28, 28, 0.7); }
  50% { opacity: 0.5; box-shadow: 0 0 0 4px rgba(185, 28, 28, 0); }
  100% { opacity: 1; box-shadow: 0 0 0 0 rgba(185, 28, 28, 0); }
}

.dot-pulse-red {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background-color: #b91c1c;
  animation: pulse-red 2.5s infinite;
  vertical-align: middle;
  margin-right: 4px;
}

  #round-info {
  font-size: 13.5px;
  color: #34a1b9;
  font-weight: 600;
  letter-spacing: 0.2px;
}

  </style>
</head>
<body>
  <div class="card">
    <div class="row">
      <span id="status-badge" class="badge">● Conectando</span>
      <div id="balance-view" class="balance-chip">Saldo: 0.00 USDT</div>
    </div>
    <div id="round-gain-banner" class="round-gain-banner">
      <span id="round-gain-main"></span>
    </div>
    <h1 style="margin-top:10px;">Carambola Pool</h1>
    <p id="round-info"><span style="color:#60a5fa;">⟳</span> Conectando... <span style="color:#fbbf24;">⧗</span> Esperando ronda...</p>
    <p id="tg-user">Sesión: cargando...</p>
  </div>

  <div id="sec-play" class="card">
    <h2 style="color:#ffffff;font-weight:700;">MERCADOS DISPONIBLES:</h2>
    <div class="tabs">
      <button type="button" class="tab active" data-pool="color">Color</button>
      <button type="button" class="tab" data-pool="size">Tamaño</button>
    </div>

    <div id="options-container" class="grid-opts"></div>

    <div class="bet-input-box">
      <input id="bet-amount" type="text" inputmode="decimal" placeholder="Monto de apuesta (Mín. 0.10 USDT)" />
    </div>
    <div class="amounts">
      <button type="button" class="opt amt-btn" data-amt="0.10">0.10</button>
      <button type="button" class="opt amt-btn" data-amt="0.20">0.20</button>
      <button type="button" class="opt amt-btn" data-amt="0.50">0.50</button>
      <button type="button" class="opt amt-btn" data-amt="1">1</button>
    </div>

    <button id="btn-place-bet" type="button" class="btn-bet">Confirmar apuesta</button>
    <div id="bet-feedback" class="status-msg"></div>

    <p style="margin-top:12px;"><strong>Apuestas activas:</strong></p>
    <div id="my-bets">Ninguna aún</div>
    <div id="prev-round-history" style="display:none;margin-top:10px;padding-top:8px;border-top:1px solid #243454;font-size:12px;"></div>
  </div>

  <div id="sec-wallet" class="card" style="display:none;">
    <h2>Depósitos, retiros y transferencias automáticas (USDT BEP20)</h2>
    <div class="tabs" style="grid-template-columns: repeat(3, 1fr);">
      <button type="button" id="wtab-dep" class="tab active">Depositar</button>
      <button type="button" id="wtab-wdr" class="tab">Retirar</button>
      <button type="button" id="wtab-trf" class="tab">Transferir</button>
    </div>

    <div id="form-deposit">
      <div class="fixed-method">Depósito mínimo: 1 USDT BEP20 (BSC)</div>
      <div class="wallet-box stack-featured-box">
        <span id="deposit-address-text" class="wallet-addr epic-addr-text">${escapeHtml(depAddr)}</span>
        <button id="btn-copy-addr" type="button" class="btn-copy">Copiar</button>
      </div>
      <input id="dep-ref" type="text" placeholder="txHash de la transacción 0x... (66 caracteres)" />
      <button id="btn-deposit" type="button" class="btn-sec">Acreditar depósito instantáneo</button>
    </div>

    <div id="form-withdraw" style="display:none;">
      <div class="fixed-method">Mín. 2 - Máx. 50 USDT • Comisión 1%</div>
      <p id="limit-24h-info" class="limit-24h-sky">Disponible en 24 horas: Cargando...</p>
      <input id="wdr-amount" type="text" inputmode="decimal" placeholder="Monto a retirar" />
      <input id="wdr-dest" type="text" placeholder="Wallet de destino 0x... (42 caracteres)" />
      <button id="btn-withdraw" type="button" class="btn-sec">Solicitar retiro instantáneo</button>
    </div>

    <div id="form-transfer" style="display:none;">
      <div class="fixed-method">Mín. 1 - Máx. 50 USDT • Comisión 1% al remitente</div>
      <p id="trf-limit-24h-info" class="limit-24h-sky">Disponible en 24 horas: Cargando...</p>
      <input id="trf-amount" type="text" inputmode="decimal" placeholder="Monto a transferir" />
      <input id="trf-recipient" type="text" inputmode="numeric" placeholder="ID de Telegram del destinatario" />
      <button id="btn-transfer" type="button" class="btn-sec">Enviar transferencia interna</button>
    </div>

    <div id="wallet-feedback" class="status-msg"></div>
    <div id="wallet-history" style="margin-top:12px;">
      <p style="margin-bottom:6px;"><strong>Historial de depósitos:</strong></p>
      <div id="deposits-list" class="info-box" style="margin-top:0;">Sin depósitos recientes.</div>
      <p style="margin:10px 0 6px;"><strong>Historial de retiros:</strong></p>
      <div id="withdrawals-list" class="info-box" style="margin-top:0;">Sin retiros recientes.</div>
      <p style="margin:10px 0 6px;"><strong>Historial de transferencias:</strong></p>
      <div id="transfers-list" class="info-box" style="margin-top:0;">Sin transferencias recientes.</div>
    </div>
  </div>

  <div id="sec-refs" class="card" style="display:none;">
    <h2>Referidos (2 niveles)</h2>
    <p id="ref-earnings-view" style="color:#93c5fd;font-weight:700;">Ganancias totales por referidos: 0.00</p>
    <div class="wallet-box stack-featured-box">
      <span id="ref-link-text" class="wallet-addr epic-addr-text">...</span>
      <button id="copy-ref-btn" type="button" class="btn-copy">Copiar</button>
    </div>

    <div class="grid-opts" style="margin-top:8px;">
      <div class="info-box" style="margin:0;">
        <div style="font-weight:700;color:#93c5fd;margin-bottom:4px;">Nivel 1 (1.5%)</div>
        <div>Referidos: <strong id="ref-l1-count">0</strong></div>
        <div>Ganado: <strong id="ref-l1-earnings">0.00</strong></div>
      </div>
      <div class="info-box" style="margin:0;">
        <div style="font-weight:700;color:#93c5fd;margin-bottom:4px;">Nivel 2 (1.0%)</div>
        <div>Referidos: <strong id="ref-l2-count">0</strong></div>
        <div>Ganado: <strong id="ref-l2-earnings">0.00</strong></div>
      </div>
    </div>

    <div class="info-box">
      <strong>¿Cómo funciona?</strong><br/>
      • <b>Nivel 1:</b> Ganas <b>1.5%</b> sobre las apuestas de quienes entran directo con tu enlace de referencia.<br/>
      • <b>Nivel 2:</b> Ganas <b>1.0%</b> sobre las apuestas de quienes inviten tus referidos de Nivel 1.<br/>
      • Las comisiones se acreditan automáticamente a tu saldo al liquidarse cada ronda.
    </div>
    <div id="ref-feedback" class="status-msg"></div>
  </div>

  <div id="sec-results" class="card" style="display:none;">
    <div style="margin-bottom:10px;">
      <div class="row">
        <h2 style="margin:0;">INFORMACIONES OFICIALES Y COMUNIDAD:</h2>
        <div class="links-stack" style="display:flex;flex-direction:column;align-items:flex-start;gap:6px;margin-bottom:10px;">
          <a id="channel-link" class="channel-link" href="#" target="_blank" rel="noopener noreferrer" style="margin:0;text-align:left;">🌐 @CarambolaPool_Oficial</a>
          <a id="chat-link" class="channel-link" href="#" target="_blank" rel="noopener noreferrer" style="display:none;margin:0;text-align:left;">💬 @CarambolaPool_Chat</a>
        </div>
      </div>
    </div>

    <div id="recent-list">Cargando...</div>

    <div class="info-box" style="margin-top:12px;">
      <strong>Retorno por acierto:</strong><br/>
      • <b>Color (<span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:#ef4444;vertical-align:-1.5px;"></span> Rojo / <span style="display:inline-block;width:12px;height:12px;border-radius:50%;background:#3b82f6;vertical-align:-1.5px;"></span> Azul):</b> 190% (1.90x)<br/>
      • <b>Tamaño (<span class="tri-icon">▼</span> Pequeño / <span class="tri-icon">▲</span> Grande):</b> 190% (1.90x)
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
    function getFreshInitData() {
      return (tg && tg.initData) || (typeof initData === "string" ? initData : "") || "";
    }
    const BOT_USER = ${safeBotJson};
    if (tg) { tg.ready(); tg.expand(); }

    const u = tg && tg.initDataUnsafe && tg.initDataUnsafe.user;
    document.getElementById("tg-user").innerHTML = u
  ? "👤 Jugador: " + (u.first_name || "") + ' (<span style="color:#c084fc;font-weight:700;">ID</span> ' + u.id + ")"
  : "Ábrelo desde @" + BOT_USER;
  
    if (u && u.id) {
      document.getElementById("ref-link-text").textContent = "https://t.me/" + BOT_USER + "?start=ref_" + u.id;
    }

    function normalizeTgUrl(raw) {
      let clean = String(raw || "").trim();
      if (!clean) return "";
      if (/^https?:\\/\\//i.test(clean)) return clean;
      if (clean.startsWith("@")) clean = clean.slice(1);
      if (!clean || !isNaN(Number(clean))) return "";
      return "https://t.me/" + clean;
    }

    const RAW_CHANNEL = ${safeChannelJson};
    const channelLinkEl = document.getElementById("channel-link");
    if (channelLinkEl) {
      const chUrl = normalizeTgUrl(RAW_CHANNEL);
      const chLabel = chUrl.replace(/^https?:\\/\\/t\\.me\\//i, "").replace(/^@/, "");
      if (chUrl && chLabel) {
        channelLinkEl.href = chUrl;
        channelLinkEl.textContent = "🌐 @" + chLabel;
      } else {
        channelLinkEl.style.display = "none";
      }
    }

    const RAW_CHAT = ${safeChatJson};
    const chatLinkEl = document.getElementById("chat-link");
    if (chatLinkEl) {
      const ctUrl = normalizeTgUrl(RAW_CHAT);
      const ctLabel = ctUrl.replace(/^https?:\\/\\/t\\.me\\//i, "").replace(/^@/, "");
      if (ctUrl && ctLabel) {
        chatLinkEl.href = ctUrl;
        chatLinkEl.textContent = "💬 @" + ctLabel;
        chatLinkEl.style.display = "";
      } else {
        chatLinkEl.style.display = "none";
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
      fb.innerHTML = msg;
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

    function setErrorFeedback(setterFn, msg) {
      setterFn('<span style="color:#ef4444;font-weight:900;">✖</span> ' + msg, "#fca5a5", 5000);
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
          const trfRecEl = document.getElementById("trf-recipient");
          const trfAmtEl = document.getElementById("trf-amount");
          if (depRefEl) depRefEl.value = "";
          if (wdrAmtEl) wdrAmtEl.value = "";
          if (wdrDestEl) wdrDestEl.value = "";
          if (trfRecEl) trfRecEl.value = "";
          if (trfAmtEl) trfAmtEl.value = "";
        }

        if (target === "sec-wallet") {
        loadWalletHistory(); 
        }
      };
    });

    let currentPool = "color";
    let currentSelection = "red";
    let activeBannerSummary = null;

    function formatOutcomeEs(lrs) {
      const col = colorFromWinNum(lrs.winning_number, lrs.winning_color);
      const sz = sizeFromWinNum(lrs.winning_number, lrs.winning_size);
      const sizeHtml =
        sz === "big"
          ? '<span class="tri-icon">▲</span> Grande'
          : '<span class="tri-icon">▼</span> Pequeño';
      const colorDot =
        col === "blue"
          ? '<span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:#3b82f6;vertical-align:-1px;"></span>'
          : '<span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:#ef4444;vertical-align:-1px;"></span>';
      const colorHtml = colorDot + " " + (col === "blue" ? "Azul" : "Rojo");
      return colorHtml + " <-> " + sizeHtml;
    }

    function formatDateTime(ts) {
      if (!ts) return "";
      const ms = Number(ts) < 1e12 ? Number(ts) * 1000 : Number(ts);
      const d = new Date(ms);
      if (Number.isNaN(d.getTime())) return "";
      const formatted = d.toLocaleString("es-ES", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "UTC",
      });
      return formatted + " UTC";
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

      const lrs = activeBannerSummary;
      const wonVal = Number(lrs.won_amount || 0);
      const refVal = Number(lrs.ref_amount || 0);

      const parts = [];
      if (wonVal > 0) parts.push("Acierto: <strong>+" + fmtNum(wonVal) + "</strong>");
      if (refVal > 0) parts.push("Referidos: <strong>+" + fmtNum(refVal) + "</strong>");

      gainMain.innerHTML =
     '🎉 Ronda #' + lrs.round_number +
     (parts.length ? " (" + parts.join(" · ") + ")" : "") + ' 🎊';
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

  function renderStatusIcon(status) {
  const st = String(status || "").toLowerCase();
  
  // Éxito: Símbolo de check verde 
  if (st === "approved" || st === "sent" || st === "completed" || st === "ok" || st === "done") {
    return '<span style="color:#4ade80;font-weight:900;font-size:15px;">✔</span>';
  }
  
  // Pendiente: Símbolo de interrogación amarillo
  if (st === "pending" || st === "processing" || st === "queued") {
    return '<span style="color:#fbbf24;font-weight:900;font-size:15px;">?</span>';
  }
  
  // Fallo: Símbolo de equis roja 
  if (st === "failed" || st === "rejected" || st === "error" || st === "cancelled" || st === "canceled") {
    return '<span style="color:#ef4444;font-weight:900;font-size:15px;">✖</span>';
  }
  
  return "<span>[" + esc(status || "") + "]</span>";
}

    function parseNum(v) {
      const n = Number(String(v || "").trim().replace(",", "."));
      return Number.isFinite(n) ? n : NaN;
    }

    function fmtNum(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return "0";
      const r4 = Math.round((n + Number.EPSILON) * 10000) / 10000;
      return Number.isInteger(r4) ? String(r4) : String(r4);
    }

    const POOL_OPTIONS = {
      color: [
        { val: "red", label: '<span style="display:inline-block;width:13px;height:13px;border-radius:50%;background:#ef4444;vertical-align:-2px;"></span> Rojo (0•2•4•6•8)', fixedPct: "190%" },
        { val: "blue", label: '<span style="display:inline-block;width:13px;height:13px;border-radius:50%;background:#3b82f6;vertical-align:-2px;"></span> Azul (1•3•5•7•9)', fixedPct: "190%" }
      ],
      size: [
        { val: "small", label: '<span class="tri-icon">▼</span> Pequeño (0–4)', fixedPct: "190%" },
        { val: "big", label: '<span class="tri-icon">▲</span> Grande (5–9)', fixedPct: "190%" }
      ]
    };

    function sizeFromWinNum(winNum, winningSize) {
      if (winningSize === "small" || winningSize === "big") return winningSize;
      const n = Number(winNum);
      if (!Number.isFinite(n)) return "small";
      return n <= 4 ? "small" : "big";
    }

    function formatSizeEs(s) {
      return s === "big"
        ? '<span class="tri-icon">▲</span> Grande'
        : '<span class="tri-icon">▼</span> Pequeño';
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

    function setWalletSubtab(activeId, formId) {
      ["wtab-dep", "wtab-wdr", "wtab-trf"].forEach(function (id) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle("active", id === activeId);
      });
      ["form-deposit", "form-withdraw", "form-transfer"].forEach(function (id) {
        const el = document.getElementById(id);
        if (el) el.style.display = id === formId ? "block" : "none";
      });
      setWalletFeedback("", "#cbd5e1", 0);
    }

    document.getElementById("wtab-dep").onclick = function () {
      setWalletSubtab("wtab-dep", "form-deposit");
    };
    document.getElementById("wtab-wdr").onclick = function () {
      setWalletSubtab("wtab-wdr", "form-withdraw");
    };
    document.getElementById("wtab-trf").onclick = function () {
      setWalletSubtab("wtab-trf", "form-transfer");
    };

    document.querySelectorAll(".amt-btn").forEach(function (b) {
      b.onclick = function () {
        const inp = document.getElementById("bet-amount");
        inp.value = b.dataset.amt;
        inp.dispatchEvent(new Event("input"));
        setBetFeedback("", "#cbd5e1", 0);
      };
    });

    document.getElementById("bet-amount").addEventListener("input", function () {
      setBetFeedback("", "#cbd5e1", 0);
    });

    ["dep-ref", "wdr-amount", "wdr-dest", "trf-recipient", "trf-amount"].forEach(function (id) {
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
        onFeedback(okMsg, "#86efac", 5000);
        setTimeout(function () { btnEl.textContent = prev; }, 1800);
      } else {
        onFeedback("Mantén presionado el texto para copiarlo.", "#fca5a5", 5000);
      }
    }

    document.getElementById("btn-copy-addr").onclick = function () {
  const addr = document.getElementById("deposit-address-text").textContent.trim();
  copyTextWithFeedback(
    addr,
    document.getElementById("btn-copy-addr"),
    setWalletFeedback,
    '<span style="color:#4ade80;font-weight:900;">✔</span> Dirección copiada al portapapeles.'
  );
};

document.getElementById("copy-ref-btn").onclick = function () {
  const link = document.getElementById("ref-link-text").textContent.trim();
  copyTextWithFeedback(
    link,
    document.getElementById("copy-ref-btn"),
    setRefFeedback,
    '<span style="color:#4ade80;font-weight:900;">✔</span> Enlace de referido copiado.'
  );
};

    let hasServerOffsetSample = false;
    let lastKnownRoundNumber = null;
    let lastTopResultRound = null;
    let settlePollTimer = null;
    let settlePollAttempts = 0;
    let burstTriggeredForRoundId = null;
    let lastZeroRefreshAt = 0;
    let recoveryPollTimer = null;

    function stopRecoveryPoll() {
      if (recoveryPollTimer) {
        clearInterval(recoveryPollTimer);
        recoveryPollTimer = null;
      }
    }

    function startRecoveryPoll() {
      if (recoveryPollTimer) return;
      recoveryPollTimer = setInterval(function () {
        if (typeof document !== "undefined" && document.hidden) return;
        if (!isRefreshing && !refreshInFlight) {
          refreshState(true, true);
        }
      }, 1500);
    }

    function stopSettleBurst() {
      if (settlePollTimer) {
        clearInterval(settlePollTimer);
        settlePollTimer = null;
      }
      settlePollAttempts = 0;
      stopRecoveryPoll();
    }

    function startSettleBurst(roundId) {
      if (settlePollTimer || recoveryPollTimer) return;
      if (roundId && burstTriggeredForRoundId === roundId) return;
      burstTriggeredForRoundId = roundId || null;
      settlePollAttempts = 0;

      const baseMs = 250;
      const maxAttempts = 80; // ~20s de ráfaga rápida

      settlePollTimer = setInterval(function () {
        if (typeof document !== "undefined" && document.hidden) return;
        settlePollAttempts += 1;
        if (settlePollAttempts > maxAttempts) {
          clearInterval(settlePollTimer);
          settlePollTimer = null;
          startRecoveryPoll();
          return;
        }
        if (!isRefreshing && !refreshInFlight) {
          refreshState(true, true);
        }
      }, baseMs);
    }

    async function refreshState(lite = true, silent = false) {
      if (silent && typeof document !== "undefined" && document.hidden) return;
      if (refreshInFlight) return refreshInFlight;

      refreshInFlight = (async () => {
        isRefreshing = true;
        try {
          const tBefore = Date.now();
          const currentInitData = getFreshInitData();
          const headers = currentInitData ? { "X-Telegram-Init-Data": currentInitData } : {};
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
          if (
            prevRoundNum !== null &&
            roundData &&
            typeof roundData.round_number !== "undefined" &&
            prevRoundNum !== roundData.round_number
          ) {
            setTimeout(function () {
              if (!isRefreshing && !refreshInFlight) {
                refreshState(true, true);
              }
            }, 500);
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
                  '<span class="pill" style="padding:2px 7px;font-size:11px;margin:0;"><span style="display:inline-block;width:11px;height:11px;border-radius:50%;background:' + (col === "blue" ? "#3b82f6" : "#ef4444") + ';vertical-align:-1px;"></span> ' + colLabel + "</span>" +
                  '<span class="pill" style="padding:2px 7px;font-size:11px;margin:0;">' + szLabel + "</span>" +
                  "</div>" +
                  "</div>"
                );
              }).join("");
            }
          }

          if (data.user) {
            const tgUserEl = document.getElementById("tg-user");
            if (tgUserEl && data.user.telegram_id) {
              const namePart = (u && u.first_name) ? u.first_name + " " : "";
              tgUserEl.innerHTML = "👤 Jugador: " + namePart + '(<span style="color:#c084fc;font-weight:700;">ID</span> ' + data.user.telegram_id + ")";
            }
            const refLinkEl = document.getElementById("ref-link-text");
            if (refLinkEl && data.user.telegram_id && BOT_USER) {
              refLinkEl.textContent = "https://t.me/" + BOT_USER + "?start=ref_" + data.user.telegram_id;
            }

            const balEl = document.getElementById("balance-view");
            if (balEl) {
              balEl.textContent = "Saldo: " + fmtNum(data.user.balance) + " USDT";
            }

            if (data.user.referrals) {
              const r = data.user.referrals;
              const l1Num = Number(r.l1_earnings || 0);
              const l2Num = Number(r.l2_earnings || 0);
              const totNum = Number(r.total_earnings ?? (l1Num + l2Num));
              document.getElementById("ref-earnings-view").textContent =
              "Ganancias totales por referidos: " + fmtNum(totNum) + " USDT";
              document.getElementById("ref-l1-count").textContent = String(r.l1_count ?? 0);
              document.getElementById("ref-l2-count").textContent = String(r.l2_count ?? 0);
              document.getElementById("ref-l1-earnings").textContent = fmtNum(l1Num) + " USDT";
              document.getElementById("ref-l2-earnings").textContent = fmtNum(l2Num) + " USDT";
            } else if (typeof data.user.referral_earnings === "number") {
             document.getElementById("ref-earnings-view").textContent =
             "Ganancias totales por referidos: " + fmtNum(data.user.referral_earnings) + " USDT";}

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
                      ? '<span class="pill pill-compact">' + g.name + " (" + fmtNum(g.amt) + ') <span style="color:#4ade80;font-weight:700;">✓</span> +' + fmtNum(g.pay) + "</span>"
                      : '<span class="pill pill-compact">' + g.name + " (" + fmtNum(g.amt) + ') <span style="color:#ef4444;font-weight:900;">✖</span></span>';
                  });
                prevBox.innerHTML =
                  '<div style="margin-bottom:4px;color:#cbd5e1;"><strong>Ronda anterior (' + formatOutcomeEs(lrs) + ")</strong></div>" +
                  '<div id="prev-round-history-chips">' + chips.join("") + "</div>";
                prevBox.style.display = "block";
              }
            }

            if (typeof data.user.remaining_24h === "number") {
              const limEl = document.getElementById("limit-24h-info");
              if (limEl) {
                limEl.textContent =
                  "Disponible en 24 horas: " + fmtNum(data.user.remaining_24h) + " USDT BEP20";
              }
            }
            if (typeof data.user.remaining_transfer_24h === "number") {
              const trfLimEl = document.getElementById("trf-limit-24h-info");
              if (trfLimEl) {
                trfLimEl.textContent =
                  "Disponible en 24 horas: " + fmtNum(data.user.remaining_transfer_24h) + " USDT BEP20";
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
                  return '<span class="pill pill-compact">' + name + ": " + fmtNum(sums[k]) + ' <span style="color:#fbbf24;font-weight:900;">?</span></span>';
                });
              betsBox.innerHTML = items.length ? items.join("") : "Ninguna aún";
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

  async function loadWalletHistory() {
  const depBox = document.getElementById("deposits-list");
  const wdrBox = document.getElementById("withdrawals-list");
  const trfBox = document.getElementById("transfers-list");
  if (!depBox || !wdrBox || !trfBox) return;

  depBox.textContent = "Cargando...";
  wdrBox.textContent = "Cargando...";
  trfBox.textContent = "Cargando...";

  try {
  const res = await fetch("/api/state", {
    headers: { "X-Telegram-Init-Data": getFreshInitData() },
    cache: "no-store"
  });
  
  const data = await res.json();
  
    if (!res.ok || !data.ok) {
    throw new Error(data.error || "Error HTTP " + res.status);
  }
  
  if (!data.user) {
  depBox.textContent = "Sesión inválida. Reabre la app.";
  wdrBox.textContent = "Sesión inválida. Reabre la app.";
  trfBox.textContent = "Sesión inválida. Reabre la app.";
  return;
}

if (typeof data.user.remaining_24h === "number") {
  const limEl = document.getElementById("limit-24h-info");
  if (limEl) limEl.textContent = "Disponible en 24 horas: " + fmtNum(data.user.remaining_24h) + " USDT BEP20";
}
if (typeof data.user.remaining_transfer_24h === "number") {
  const trfLimEl = document.getElementById("trf-limit-24h-info");
  if (trfLimEl) trfLimEl.textContent = "Disponible en 24 horas: " + fmtNum(data.user.remaining_transfer_24h) + " USDT BEP20";
}

  const deps = data.user.deposits || [];
  const wdrs = data.user.withdrawals || [];
  const trfs = data.user.transfers || [];

     if (deps.length === 0) {
      depBox.textContent = "Sin depósitos recientes.";
    } else {
      depBox.innerHTML = deps.map(function (d) {
        const fullTx = d.tx_reference ? String(d.tx_reference) : "";
        const statusHtml = renderStatusIcon(d.status);
        return '<div style="padding:4px 0;border-bottom:1px solid #1e2d48;">' +
               '<strong>+' + fmtNum(d.amount) + " " + esc(d.method || "USDT BEP20") + "</strong> " + statusHtml + 
               (fullTx ? '<div style="font-size:6px;color:#94a3b8;word-break:break-all;font-family:monospace;user-select:all;">txHash: ' + esc(fullTx) + "</div>" : "") +
               '<div style="font-size:6px;color:#94a3b8;">' + formatDateTime(d.created_at) + "</div></div>";
      }).join("");
    }

    if (wdrs.length === 0) {
      wdrBox.textContent = "Sin retiros recientes.";
    } else {
      wdrBox.innerHTML = wdrs.map(function (w) {
        const fullDest = w.destination ? String(w.destination) : "";
        const fullTx = w.tx_hash ? String(w.tx_hash) : "";
        const statusHtml = renderStatusIcon(w.status);
        return '<div style="padding:4px 0;border-bottom:1px solid #1e2d48;">' +
               '<strong>-' + fmtNum(w.amount) + " " + esc(w.method || "USDT BEP20") + "</strong> " + statusHtml + 
               (fullDest ? '<div style="font-size:6px;color:#94a3b8;word-break:break-all;font-family:monospace;user-select:all;">Destino: ' + esc(fullDest) + "</div>" : "") +
               (fullTx ? '<div style="font-size:6px;color:#94a3b8;word-break:break-all;font-family:monospace;user-select:all;">txHash: ' + esc(fullTx) + "</div>" : "") +
               '<div style="font-size:6px;color:#94a3b8;">' + formatDateTime(w.created_at) + "</div></div>";
      }).join("");
    }

    if (trfs.length === 0) {
      trfBox.textContent = "Sin transferencias recientes.";
    } else {
      trfBox.innerHTML = trfs.map(function (t) {
        const amtNum = Number(t.amount || 0);
        const isIn = t.type === "transfer_in" || amtNum > 0;
        const sign = isIn ? "+" : "-";
        const absVal = fmtNum(Math.abs(amtNum));
        const effectiveStatus = t.status || (t.error ? "failed" : "sent");
        const statusHtml = renderStatusIcon(effectiveStatus);
        return '<div style="padding:4px 0;border-bottom:1px solid #1e2d48;">' +
               '<strong>' + sign + absVal + " USDT BEP20</strong> " + statusHtml + 
               (t.description ? '<div style="font-size:9px;color:#94a3b8;">' + esc(t.description) + "</div>" : "") + 
               '<div style="font-size:9px;color:#94a3b8;">' + formatDateTime(t.created_at) + "</div></div>";
      }).join("");
    }
  } catch (err) {
  depBox.textContent = "Error: " + (err.message || "Desconocido");
  wdrBox.textContent = "Error: " + (err.message || "Desconocido");
  trfBox.textContent = "Error: " + (err.message || "Desconocido");
}
}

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
        secsLeft = 0;
        isLocked = true;
        startSettleBurst(roundData.round_id);
        const nowMs = Date.now();
        if (!isRefreshing && !refreshInFlight && nowMs - lastZeroRefreshAt >= 250) {
          lastZeroRefreshAt = nowMs;
          refreshState(true, true);
        }
      }

     document.getElementById("round-info").innerHTML =
     secsLeft > 0
    ? '<span style="color:#60a5fa;">⟳ Ronda #' + roundData.round_number + ' • ⏰️ Cierra en ' + secsLeft + " segundos</span>"
    : '<span style="color:#60a5fa;">⟳ Ronda #' + roundData.round_number + ' • ⏰️ Liquidando ronda...</span>';

  if (isLocked) {
  badge.innerHTML = '<span class="dot-pulse-red"></span>Mercado bloqueado';
  badge.className = "badge locked";
  btn.disabled = true;
} else {
  badge.innerHTML = '<span class="dot-pulse"></span>Mercado abierto'; 
  badge.className = "badge";
  btn.disabled = false;
  }
 }

document.getElementById("btn-place-bet").onclick = async function () {
const btn = document.getElementById("btn-place-bet");
if (btn.disabled) return;
btn.disabled = true;
btn.textContent = "Procesando...";

const amount = parseNum(document.getElementById("bet-amount").value);

if (isNaN(amount) || amount < 0.10) {
  setBetFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Ingresa un monto válido (mínimo 0.10 USDT).', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Confirmar apuesta"; 
  return;
}

setBetFeedback("Enviando apuesta...", "#cbd5e1", 0);
try {
    const res = await fetch("/api/bet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: getFreshInitData(), pool: currentPool, selection: currentSelection, amount: amount })
    });
    const data = await res.json();
    if (!data.ok) {
      setBetFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> ' + (data.error || "No se pudo procesar la apuesta."), "#fca5a5", 5000);
      return;
    }
    const poolEs = data.pool === "size" ? "Tamaño" : "Color";
    const selMap = { red: "Rojo", blue: "Azul", small: "Pequeño", big: "Grande" };
    const selEs = selMap[data.selection] || data.selection;
    document.getElementById("balance-view").textContent = "Saldo: " + fmtNum(data.balance) + " USDT";
    setBetFeedback('<span style="color:#4ade80;font-weight:900;">✔</span> Apuesta registrada: ' + poolEs + " → " + selEs + " (" + fmtNum(data.amount) + " USDT)", "#86efac", 5000); 
    await refreshState(true, false);
  } catch (e) {
    setBetFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Error de conexión. Revisa tu internet e inténtalo de nuevo.', "#fca5a5", 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Confirmar apuesta";
  }
};

document.getElementById("btn-deposit").onclick = async function () {
const btn = document.getElementById("btn-deposit");
if (btn.disabled) return;
btn.disabled = true;
btn.textContent = "Procesando...";

const tx_reference = document.getElementById("dep-ref").value.trim();

if (!tx_reference) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Por favor, ingresa el txHash.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Acreditar depósito instantáneo"; 
  return;
}
if (!tx_reference.startsWith("0x") || tx_reference.length !== 66) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> txHash inválido. Debe empezar por 0x y tener 66 caracteres.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Acreditar depósito instantáneo"; 
  return;
}

  setWalletFeedback("Verificando transacción BEP20...", "#cbd5e1", 0);
  try {
    const res = await fetch("/api/wallet/deposit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: getFreshInitData(), tx_reference: tx_reference })
    });
    const data = await res.json();
    if (!data.ok) {
      setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> ' + (data.error || "Error al verificar depósito"), "#fca5a5", 5000);
      return;
    }
    document.getElementById("balance-view").textContent = "Saldo: " + fmtNum(data.balance) + " USDT";
    setWalletFeedback('<span style="color:#4ade80;font-weight:900;">✔</span> Acreditado +' + fmtNum(data.amount) + " USDT", "#86efac", 5000);
    document.getElementById("dep-ref").value = "";
    await refreshState(false, false);
    loadWalletHistory();
  } catch (e) {
    setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Error de conexión. Revisa tu internet e inténtalo de nuevo.', "#fca5a5", 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Acreditar depósito instantáneo";
  }
};

document.getElementById("btn-withdraw").onclick = async function () {
const btn = document.getElementById("btn-withdraw");
if (btn.disabled) return;
btn.disabled = true;
btn.textContent = "Procesando...";

const amount = parseNum(document.getElementById("wdr-amount").value);
const destination = document.getElementById("wdr-dest").value.trim();

if (isNaN(amount) || amount <= 0) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Ingresa un monto válido.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Solicitar retiro instantáneo"; 
  return;
}
if (!destination) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Ingresa la wallet de destino.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Solicitar retiro instantáneo"; 
  return;
}
if (!destination.startsWith("0x") || destination.length !== 42) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Wallet inválida. Debe empezar por 0x y tener 42 caracteres.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Solicitar retiro instantáneo"; // 🔧 B20
  return;
}

  setWalletFeedback("Enviando retiro...", "#cbd5e1", 0);
  try {
    const res = await fetch("/api/wallet/withdraw", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: getFreshInitData(), amount: amount, destination: destination })
    });
    const data = await res.json();
    if (!data.ok) {
      setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> ' + (data.error || "No se pudo procesar el retiro."), "#fca5a5", 5000);
      return;
    }
    document.getElementById("balance-view").textContent = "Saldo: " + fmtNum(data.balance) + " USDT";
    const feeWdr = round4(data.amount * 0.01);
    setWalletFeedback('<span style="color:#4ade80;font-weight:900;">✔</span> Retiro enviado: -' + fmtNum(data.amount) + " USDT (Comisión 1%: -" + fmtNum(feeWdr) + " USDT)", "#86efac", 5000);
    document.getElementById("wdr-amount").value = "";
    document.getElementById("wdr-dest").value = "";
    await refreshState(false, false);
    loadWalletHistory();
  } catch (e) {
  setWalletFeedback("⏳ Procesando en la red... No cierres la app.", "#fbbf24", 8000);
  setTimeout(() => refreshState(false, false), 3000);
  // Mantenemos el botón bloqueado un poco más para evitar doble clic
  setTimeout(() => {
    btn.disabled = false;
    btn.textContent = "Solicitar retiro instantáneo";
  }, 6000);
} finally {
  // Si NO hubo error (éxito), lo reactivamos normal
  if (!document.getElementById("wallet-feedback").textContent.includes("⏳")) {
    btn.disabled = false;
    btn.textContent = "Solicitar retiro instantáneo";
  }
}
};

document.getElementById("btn-transfer").onclick = async function () {
const btn = document.getElementById("btn-transfer");
if (btn.disabled) return;
btn.disabled = true;
btn.textContent = "Procesando...";

const recipient_id = document.getElementById("trf-recipient").value.trim();
const amount = parseNum(document.getElementById("trf-amount").value);

if (!recipient_id || isNaN(Number(recipient_id))) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Ingresa un ID de Telegram válido.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Enviar transferencia interna"; 
  return;
}
if (isNaN(amount) || amount <= 0) {
  setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Ingresa un monto válido.', "#fca5a5", 5000);
  btn.disabled = false; 
  btn.textContent = "Enviar transferencia interna"; 
  return;
}

  setWalletFeedback("Enviando transferencia interna...", "#cbd5e1", 0);
  try {
    const res = await fetch("/api/wallet/transfer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: getFreshInitData(), recipient_id: recipient_id, amount: amount })
    });
    const data = await res.json();
    if (!data.ok) {
      setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> ' + (data.error || "No se pudo completar la transferencia."), "#fca5a5", 5000);
      return;
    }
    document.getElementById("balance-view").textContent = "Saldo: " + fmtNum(data.balance) + " USDT";
    const quien = data.recipient_name ? data.recipient_name : "ID " + data.recipient_id;
    setWalletFeedback('<span style="color:#4ade80;font-weight:900;">✔</span> Has transferido ' + fmtNum(data.amount) + " USDT a " + quien + " (Comisión 1%: -" + fmtNum(data.fee_amount || 0) + " USDT)", "#86efac", 5000);
    document.getElementById("trf-recipient").value = "";
    document.getElementById("trf-amount").value = "";
    await refreshState(false, false);
    loadWalletHistory();
  } catch (e) {
    setWalletFeedback('<span style="color:#ef4444;font-weight:900;">✖</span> Error de conexión.', "#fca5a5", 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = "Enviar transferencia interna";
  }
};

    renderOptions();
    refreshState(true, false);
    setInterval(updateClock, 250);
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () { refreshState(true, true); }, 40000);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) {
        refreshState(true, true);
      }
    });
  </script>
</body>
</html>`;
}
