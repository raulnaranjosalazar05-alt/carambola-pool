# Carambola Pool

Plataforma de rondas rápidas con Telegram Mini App, bot de Telegram y backend en **Cloudflare Workers + Cloudflare D1**, operando con **USDT BEP20 (BSC)**.

## Características principales

* **Rondas continuas de 3 minutos:** apertura automática, bloqueo de apuestas 10 segundos antes del cierre (`LOCK_BEFORE_MS = 10_000`) y liquidación por mercados (`color`: `red` / `blue`; `size`: `small` / `big`) con multiplicador de `1.9x` (`BET_MULTIPLIER = 1.9`).
* **Billetera automática en USDT BEP20:**
  * Depósitos verificados on-chain mediante hash de transacción en BSC (`POST /api/wallet/deposit`).
  * Retiros automáticos firmados desde wallet caliente con control de nonces y márgenes de seguridad (`POST /api/wallet/withdraw`).
  * Transferencias internas entre usuarios (`POST /api/wallet/transfer`).
* **Sistema de referidos de 2 niveles:** comisiones automáticas de `1.5%` (Nivel 1) y `1.0%` (Nivel 2) sobre las apuestas al liquidar cada ronda.
* **Bot de Telegram y canal oficial:** registro y bienvenida en `/start` (con soporte para enlaces de referido `ref_<id>`), publicación de resultados y notificaciones operativas.
* **Panel administrativo (`/casa` y `/retiro`):** consulta de ganancias, saldos y barrido hacia la wallet fría (`COLD_WALLET_ADDRESS`), con limpieza automática de paneles caducados.

## Estructura del proyecto

* `src/index.js`: Worker principal (rutas `/app`, `/api/state`, `/api/bet`, `/api/wallet/*`, `/telegram/webhook`, `/api/admin/*`, `scheduled`, lógica de rondas, firma BEP20 y HTML de la Mini App).
* `wrangler.toml`: configuración del Worker, cron triggers, variables de entorno y vinculaciones D1.
* `package.json`: dependencias criptográficas (`@noble/curves`, `@noble/hashes`) y configuración del módulo.

## Bases de datos D1

El Worker utiliza cuatro bases de datos Cloudflare D1 configuradas en `wrangler.toml`:

* **`DB_CORE` (`carambola-core`)**: usuarios, saldos y estructura de referidos (`users`).
* **`DB_BETS` (`carambola-bets`)**: rondas activas/liquidadas y apuestas (`rounds`, `bets`).
* **`DB_LEDGER` (`carambola-ledger`)**: libro mayor de movimientos, depósitos y retiros (`ledger_entries`, `deposits`, `withdrawals`).
* **`DB_HISTORY` (`carambola-history`)**: historial de rondas, estadísticas, comisiones de casa, barridos a wallet fría y paneles admin (`round_history`, `user_stats`, `house_withdrawals`, `house_transfer_fees`, `house_withdrawal_fees`, `house_admin_ref_fees`, `house_cold_sweeps`, `house_admin_panels`).

## Variables y secretos en Cloudflare

### Variables (`[vars]`)

* `ADMIN_TELEGRAM_IDS`: IDs de administradores separados por coma (ej. `123456789,987654321`).
* `BOT_USERNAME`: nombre de usuario del bot sin `@` (ej. `TuBot_bot`).
* `CHAT_URL`: enlace al grupo o chat oficial (ej. `https://t.me/TuChatOficial`).
* `COLD_WALLET_ADDRESS`: dirección BEP20 (`0x...`) destino para el barrido de ganancias.
* `DAILY_SWEEP_CRON`: expresión cron para el barrido diario (ej. `0 20 * * *`).
* `MINIAPP_URL`: URL pública de la Mini App (ej. `https://tu-worker.tu-subdominio.workers.dev/app`).
* `RESULTS_CHANNEL`: canal oficial (`@TuCanalOficial` o ID numérico).

### Secretos (`wrangler secret put`)

* `BOT_TOKEN`: token del bot de Telegram obtenido con `@BotFather`.
* `BEP20_HOT_PRIVATE_KEY`: clave privada de la wallet caliente en BSC.
* `TELEGRAM_WEBHOOK_SECRET`: secreto para validar el webhook de Telegram y rutas administrativas.

## Tareas programadas (`[triggers]`)

En `wrangler.toml` se ejecutan dos cron triggers:

* `* * * * *`: mantiene el ciclo de rondas al día y limpia paneles administrativos expirados.
* `0 20 * * *`: ejecuta la comprobación del barrido diario de ganancias hacia la wallet fría.

## Comandos en el chat del bot (Telegram)

* `/start` (o `/start ref_<id>`): registra o actualiza al usuario en `DB_CORE`, asigna referidos de Nivel 1 y Nivel 2 si corresponde y muestra el mensaje de bienvenida con enlaces al canal y chat oficiales.
* `/casa` *(solo administradores)*: abre el panel de ganancias de la casa (ganancia generada, retirado/enviado, disponible, saldo total de usuarios, wallets caliente/fría, saldos en USDT y BNB) y reemplaza cualquier panel previo del mismo admin en el chat.
* `/retiro` *(solo administradores)*: ejecuta el barrido de ganancias disponibles hacia la wallet fría (`COLD_WALLET_ADDRESS`), borra el panel anterior del admin y muestra el resultado o el hash (`tx_hash`) de la operación.

## Endpoints internos y administrativos (HTTP)

* `GET /app`: entrega la interfaz web de la Telegram Mini App.
* `GET /api/state`: devuelve el estado de la ronda activa, totales por opción, últimos resultados y, si se envía `X-Telegram-Init-Data` válido, el estado y el historial del usuario.
* `POST /api/bet`: registra una apuesta (`color`: `red`/`blue` o `size`: `small`/`big`) con monto mínimo de `0.10` USDT mientras la ronda esté abierta y antes del bloqueo de los últimos 10 segundos.
* `POST /api/wallet/deposit`: verifica un hash (`0x...`) de transferencia USDT BEP20 en BSC y acredita el saldo al usuario.
* `POST /api/wallet/withdraw`: procesa un retiro automático en USDT BEP20 desde la wallet caliente hacia la dirección destino indicada.
* `POST /api/wallet/transfer`: envía saldo interno a otro ID de Telegram con la comisión correspondiente.
* `POST /telegram/webhook`: recibe actualizaciones de Telegram (validando `X-Telegram-Bot-Api-Secret-Token` si está configurado).
* `POST /api/admin/tick`: fuerza manualmente un ciclo de revisión y liquidación de rondas (requiere cabecera `X-Admin-Secret` igual a `TELEGRAM_WEBHOOK_SECRET`).
* `POST /api/admin/test-channel`: envía un mensaje de prueba al canal configurado (requiere cabecera `X-Admin-Secret` igual a `TELEGRAM_WEBHOOK_SECRET`).

## Comandos de despliegue (Wrangler)

* `npx wrangler deploy`: despliega el Worker y aplica los cambios de `wrangler.toml` (variables, crons y bindings D1).
* `npx wrangler secret put <NOMBRE>`: guarda o actualiza un secreto cifrado (`BOT_TOKEN`, `BEP20_HOT_PRIVATE_KEY` o `TELEGRAM_WEBHOOK_SECRET`).
