# Betting Hub

A React workspace for betting operations, research, and reporting, hosted on DigitalOcean App Platform.

Run `zsh RUNMODEL.txt` from this checkout to refresh and publish Hockey and League of Legends. See the [Betting Hub refresh runbook](docs/feed-monitoring.md) for the script order, individual jobs, and upload recovery. See [Hockey Future Games](docs/hockey-future-games.md) for publisher setup.

## Workspaces

- **Monitoring:** planned sources, data freshness, model-to-hub delivery stages, run history, and attention items.
- **Active Bets:** Sends draft cards with selected markets and individual play-to prices; Confirms extracts partner fills, supports field corrections, and grades each bet with persisted P/L.
- **Currency Conversion:** `/currency-conversion` saves one manual rate, expressed as USD per 1 CAD. USD remains the default; only the exact, case-sensitive four-character marker `CAD$` anywhere in the incoming message makes all its reported risks CAD. `CAD`, `cad$`, and `CAD $` do not trigger conversion. Telegram captions use the same rule; image-only currency labels do not trigger conversion. Incoming webhook confirmation text follows the same rule.
- **Luke Originator:** `/luke-originator` groups NCAA and World Juniors (WJC-20) hockey fills from Confirms by Bet ID across all partners and selections. Both leagues use the same allocation percentage. Each partner’s current global split is applied to their original stake and current Confirms net P/L before grouping. Pregame decimal odds are weighted by original risk after those splits; 0% partners contribute no exposure or P/L. Luke’s saved allocation defaults to 45% of that combined risk and applies to historical and future groups. Each Bet ID has its own editable risk / to-win cap in the table, with a Save button per row and a $3,000 starting value. Saving one cap recalculates only that Bet ID’s allocation; the allocation percentage remains global. Risk uses each fill’s earliest complete audited amount and pregame American price. Above decimal 2.00, risk is capped at the configured dollar amount; at or below 2.00, the risk cap is that amount divided by decimal odds minus one. Luke’s net P/L is allocated risk multiplied by Confirms P/L after partner splits divided by original risk after partner splits. For example, $1,000 risk and $200 net profit at a 50% partner split become $500 risk and $100 profit before Luke’s allocation; at 45%, Luke receives $225 risk and $45 profit, subject to the cap. Voids and resettlements leave the original fill amounts and odds intact. Open groups show P/L to date; settled odds appear only after every contributing fill is graded. Older fills with no complete audit history are flagged and use current values for review. Allocation settings persist in `hub_luke_settings`; individual Bet ID caps persist in `hub_luke_bet_caps`, with revision checks to prevent stale edits. Previously saved shared caps are preserved as the starting value for Bet IDs without an override. Date/status/search filters and CSV export operate on whole Bet IDs, and exports include the configured cap.
- **Trading Dashboard:** the combined game list, initially backed by League of Legends, with the same market-selection workflow as the sport pages.
- **Hockey, League of Legends, and NASCAR:** direct sidebar links to each sport's research views.
- **Partner Accounting:** All Partners overview and individual partner tabs with balances, bet reports, and payments. Select a partner tab or name in a ledger to drill in. Add partners with an optional Telegram channel username, `t.me` link (including private invite links), or negative chat ID. Select a partner to add, edit, or remove their channel later. Partner names and channel references persist in the current browser; saving them does not connect Telegram, send messages, or import bets. Bet/payment records and published balances remain awaiting connection and are never inferred from missing data.
- **Analytics:** performance, date/sport/scope filters, breakdowns, and export placeholders.

In Luke Originator, the checkbox beside each Bet ID manually records whether it has been settled with Luke. It defaults to unchecked, can be checked or unchecked, and persists centrally in `hub_luke_settlements` across app sessions, devices, and deployments. Changes save immediately and are acknowledged only after the database write succeeds; revision checks reject stale changes from another screen. This marker is independent of Confirms grades and the allocation/P&L calculations. CSV exports include `Settled with Luke` as Yes/No. The table is created automatically using the existing app database connection.

The League of Legends dashboard reads published model outputs directly from DigitalOcean MySQL. Sends and Confirms store drafts, reported fills, and grades centrally. External financial accounts, partner payment balances, and settlement imports remain unconnected.

## CAD risk conversion

Open **Currency Conversion** and save the USD value of 1 CAD (up to six decimal places). There is no default or automatic market rate. For example, a manually saved rate of `0.74` converts a message containing `CAD$` and a reported risk of `1000` into USD risk `740.00`. The marker can occur anywhere in the message and applies to every reported fill. Odds are unchanged. The extraction model returns the original numeric amount; server-side integer arithmetic converts and rounds risk once to USD cents before saving, recording the audit, or queuing the Telegram receipt.

Telegram captures the rate and its settings revision alongside the raw event at receipt, before AI processing. The rate snapshot, raw event, bet links, and receiver cursor commit together. Replays, AI retries, and restarts retain that snapshot. Incoming webhook confirmations also snapshot the rate at first acceptance, and duplicate submission IDs reuse it. Settings changes apply to future submissions. Edits to Telegram messages already logged flag review and retain saved bets and their conversions. Existing historical bets are not recalculated.

The logged Telegram receipt shows USD risk, original CAD risk, and the applied rate. Confirms shows the original amount and rate below the editable USD risk. Original CAD amount, applied rate, converted amount, and receipt timestamp persist in each bet payload and are included in Raw Bet Data CSV exports. All accounting, grades, partner splits, analytics, and Luke allocations use the USD risk. Editing risk or PARTRETURN in Confirms means entering USD; grading does not convert it again. If no rate was saved when a CAD message arrived, the raw submission is preserved and an alert explains that USD risk needs manual entry in Confirms. Saving a rate later does not apply it retroactively to that submission.

Settings persist in `hub_currency_settings`; Telegram snapshots persist in `hub_telegram_currency_snapshots`. Both tables are created automatically using the existing app database connection. Authenticated `GET/HEAD/PATCH /api/currency-conversion` reads/saves settings; writes require JSON, `X-Betting-Hub: currency-conversion`, and the same browser write protections as other settings. Revision checks reject stale saves.

## League of Legends: Upcoming Games

Open **League of Legends** from the sidebar (`#/sports/lol`). This reproduces only the Shiny app's Upcoming Games tab, using `defaultdb.TREVORFAIRS` instead of local CSV files. The existing LoL model publisher already writes this table; the hub only reads it.

The view includes the 34 Shiny columns plus a leading series-format column, Team A's Map 1/BO3/BO5 prices and probabilities, totals, duration, both player lineups, league and column filters, search, sorting, and pagination (200 rows by default). Repeated map rows with identical lineups and predictions collapse into one match entry. Different lineups or predictions remain separate. BO1/BO3/BO5 is inferred from the count of distinct published map IDs per match before collapsing; unsupported counts show a dash. The corresponding XGB fair price and probability are shaded light grey. The last confirmed lineup filter defaults on, matching Shiny. The visible table shows Eastern Time. Series calculations retain Shiny's assumption of the same independent map win probability throughout the series.

Add these **Runtime** environment variables to the DigitalOcean web service, alongside the app authentication variables below. Keep database values server-side; do not use a `REACT_APP_` prefix.

| Key | Value |
| --- | --- |
| `LOL_DO_DB_HOST` | Managed MySQL cluster hostname |
| `LOL_DO_DB_PORT` | `25060` |
| `LOL_DO_DB_USER` | Database username |
| `LOL_DO_DB_PASSWORD` | Database password; select **Encrypt** |
| `LOL_DO_DB_NAME` | `defaultdb` |
| `LOL_DO_DB_SSL_CA` | Cluster CA certificate PEM, downloaded from the database's Connection Details |

The connection requires TLS with certificate verification. Set `LOL_DO_DB_SSL_CA` for this cluster's private CA; either a multiline PEM or a PEM with literal `\n` separators works. Make sure the web service is an allowed trusted source for the database. Credentials and connection errors are never included in the browser bundle or API response.

`GET /api/lol/upcoming-games` uses the same password gate as the app. It performs a fixed `SELECT` from `TREVORFAIRS`, with no database writes. Fetching the dashboard or clicking **Refresh data** rereads the table; it does not run the model. The source publication timestamp and fetch time are displayed separately. As in Shiny, rows are not removed based on today's date, so an old model publication remains visible with its original timestamp. When a refresh fails, old results are cleared and an error is shown.

## Sends and market selection

Click a LoL game row or its Team A name in League of Legends or Trading Dashboard. A checklist lets you select markets separately for either team or the match: series ML, Map 1–5 winners, team kill totals over/under per map, map handicaps ±1.5/±2.5, total maps over/under, and match kill totals over/under per map. Markets outside a known series format are disabled.

**Add to Sends** creates a card under **Active Bets → Sends**. Enter an American play-to price for each market and a total/line for total markets. Blank fields are allowed while drafting. Select partners/groups from Partner Accounting and add notes in the last table row. **Save changes** saves without sending. **Send to Telegram** saves current edits and sends the bet ID, matchup, start time (ET), selected markets, play-to prices, and notes to each selected partner channel using the connected bot. Prices, totals, and valid destinations are required before sending. Delivery status is persisted per destination; retries skip identical messages already delivered, and only confirmed failures can be retried automatically. Unconfirmed delivery requires checking the partner chat. Sending a card does not place bets.

**Active Bets → Send Groups** (`#/bets?tab=groups`) creates, edits, and deletes reusable named partner selections. On a Sends card, click a group beside **Select all partners** to highlight exactly that group's partners. Individual checkboxes remain editable. Groups are shared across devices in `hub_send_groups`; changes require a saved revision and group names are unique. Editing or deleting a group does not change sends already scheduled.

To queue a send, choose a group or select partners individually, enter the date and **Send at (Eastern time)**, then click **Schedule send**. For example, schedule Early for 5:00 PM, choose Later on the same card, and schedule 5:30 PM. Each entry stores its own bet instructions/markets, prices, notes, and partner membership. Later card edits do not change those snapshots; cancel and recreate a schedule to change it. Current saved partner destinations and enabled webhook settings are resolved at delivery time. **Scheduled sends** shows the saved recipients, bet details, status, and **Cancel scheduled send** for pending entries. Save any current edits before cancelling. **Refresh Sends** reloads statuses and group selections. Cards with pending sends cannot be removed until their schedules are cancelled.

To schedule several bets together, check **Select bet** on each card or **Select all visible bets** in the batch bar. Choose **Send group** and **Batch send at (Eastern time)**, then click **Schedule selected bets**. Up to 100 bets can be queued in one batch, including unsaved card edits. The chosen group applies to every selected bet; each bet keeps its own Bet ID, message, and delivery status. Changing filters clears selections that are no longer visible. Every bet is validated and saved in one database transaction, so an invalid, stale, or duplicate selection queues none of the batch. Pending sends can be cancelled on their individual cards.

Scheduling always interprets dates in `America/New_York`, regardless of browser/server timezone, and switches between EST and EDT automatically. Past times, nonexistent spring-forward times, and ambiguous fall-back times are rejected. The API process checks the durable queue every five seconds and sends due entries without an open browser. Keep the API service running; queued entries survive restarts and overdue entries run when service resumes. Delivery uses the existing per-message/per-destination deduplication: overlapping groups do not resend identical confirmed or unconfirmed messages. Confirmed failures are shown for manual review; an interrupted reservation becomes unconfirmed after ten minutes without delivery progress, permitting later groups to proceed without automatically resending an uncertain message. Replies from every delivered group retain their partner attribution.

`GET/HEAD/POST /api/send-groups`, `PATCH/DELETE /api/send-groups/:id`, `POST /api/send-drafts/:id/schedule|cancel-schedule`, and `POST /api/send-drafts/schedule-batch` use app authentication/HTTPS and same-site JSON with `X-Betting-Hub: sends`. Batch requests contain `drafts` (IDs, revisions, and editable fields), `groupId`, `groupRevision`, and `scheduledLocal`; they return the updated `drafts`. Groups require CREATE/SELECT/INSERT/UPDATE/DELETE on `hub_send_groups`, using the existing database connection. Schedule snapshots and statuses are stored in `hub_send_drafts.payload`; no separate cron service or browser timer is needed. Deployment must include both the updated frontend and the API process; restart the API to start the scheduler. Tests mock all deliveries and never contact partner channels.

**Active Bets → Confirms** (`#/bets?tab=confirms`) shows partner fills and refreshes every 10 seconds. Eligible replies must contain a recognized six-character send ID **and** originate in a partner chat listed in that send's archived recipients or resolved delivery chat IDs. Matching uses numeric chat IDs or public usernames, never display titles. Unrelated messages remain archived but do not appear in Confirms. Each reply retains its original raw text and originating partner; each reported fill becomes a separate row with editable **BETID, GAME, TEAM, BET, RISK, ODDS**, a grade, and P/L. Search includes those fields, partner/chat, sender, and message text. Existing `#/telegram` bookmarks open Confirms; no separate Telegram settings tab is needed.

Submissions with a six-character Bet ID that cannot be matched to a send for their configured partner chat also appear in Confirms for review and queue a Telegram warning to that submitting chat. Matching still uses numeric IDs or public usernames, never chat display titles. Unknown IDs from unrelated chats and messages without an ID remain archived without generating alerts. A mixed submission keeps any valid fills and warns about the unmatched IDs only.

The server extracts context from the original send and uses AI only to interpret the reply. It never substitutes a play-to price for reported odds. Missing or ambiguous fields are left blank and marked for review. When extraction throws an error or returns no bets, a Telegram warning identifies the Bet ID, says that no bet was logged, and asks for the selection, risk, and odds. The warning uses the original bot and chat (or the configured confirmation channel for a webhook submission), and never includes provider errors or private diagnostics. One warning is queued per submitted message version, including across automatic and manual AI retries. Unsent warnings are cancelled when the source has been resolved or edited; outgoing receipts are excluded from the parser backlog to prevent notification loops. **Save** persists field changes and grades; polling preserves unsaved form edits and stale revision checks prevent overwriting changes from another screen. **Reset edits** restores the saved row. Manual entry works even without an AI key. Later Telegram edits flag review and preserve existing bet corrections and grades; AI retries cannot replace saved rows.

Each bet also stores a read-only **Raw response** snapshot of the Telegram text/caption, displayed in Confirms and Raw Bet Data and included in CSV downloads. Existing bets receive their archived reply text on startup. Bet corrections and later Telegram edits preserve the saved snapshot. Explicit shorthand such as `HAR561 Harvard +2.5 and Chiefs ML parlay +300 $2,500.00` is saved as one parlay with both legs, $2,500 risk and +300 combined odds even if AI returns a straight handicap or separate legs. Other replies mentioning a parlay are sent for review if AI drops the parlay label.

New AI-created fills from either Telegram or webhook submissions queue a Telegram confirmation with labeled **BetID**, **Match**, **Bet**, **Risk**, and **Odds** fields, followed by the original **Partner text** snapshot and "Bet was logged 🎯". Missing values show "Not provided"; incomplete fills retain the warning that some details need review in Confirms. Original partner text preserves line breaks. If the receipt would exceed Telegram's 4,096-character limit, only the quoted text is shortened with an explicit notice; the full saved response remains available in Confirms. Receipt metadata omits the partner/bettor names. Saving a changed grade/result sends compact selection, risk, and odds details with grade and signed net P/L, ending with ✅ for WIN or ❌ for LOSS, preceded by a header containing **BetID**, **Game Date (ET)**, and the full **Match** name. The game date comes from the saved game start time in Eastern time, rather than the bet submission date; unavailable game dates show "Not provided". Deletion receipts omit the Bet ID, date, and full matchup and end with 🗑. Clearing a grade sends the same header with a sentence saying the bet is now ungraded. Telegram-origin receipts go to the original reply's numeric chat ID using its original bot, independent of later partner channel edits; webhook-origin receipts use their saved confirmation channel and bot. Existing historical fills do not generate retroactive log receipts. Manual row additions and edits that do not change the grade/result do not generate messages.

Receipts are saved transactionally with the bet/grade/deletion in `hub_confirm_notifications` and delivered by the background worker every 10 seconds. The outbox keys each event by bet row/revision/type; refreshes and worker restarts cannot repeat confirmed sends. Confirmed Telegram rejections retry up to three times, one minute apart. Timeouts or interrupted sends are marked **Delivery unconfirmed** and never automatically resent, since Telegram has no delivery idempotency key. The latest log/grade delivery status and sanitized failure message appear in Confirms. Deleting a bet cancels queued log/grade receipts and queues a single-sentence notice ending "was deleted from the bet log" to the original partner chat. Deletion delivery status remains visible below the raw reply after the row is removed. Receipt failures cannot erase saved bets or raw replies. The outbox requires CREATE/SELECT/INSERT/UPDATE permissions on the existing database connection.

Every fill stores its originating partner ID/name, Telegram bot/chat/message and sender ID/name/username, editable **Bettor** and **Bet date (ET)**, original reply and ingestion timestamps, contextual game ID/sport/league/start time, created/updated times, and graded timestamp. Attribution comes from the archived send and Telegram event, not AI. The original sender identity stays fixed when correcting the bettor's display name. The bet date defaults to the reply's Eastern calendar date; timestamps are stored in UTC and displayed in Eastern time. A reply posted anonymously or as a channel cannot identify a human sender; enter the bettor manually when needed.

**Delete bet → Confirm delete** updates that same row with `deleted_at` and a new revision, removes it from active Confirms, and saves a before/after audit entry. It does not erase raw messages or history. Deleted rows must be excluded from reporting (`WHERE deleted_at IS NULL`) and are never automatically re-extracted, including after a restart or Telegram edit. Save or reset unsaved edits before deleting. Edits and grades likewise update the existing row, rather than inserting another fill.

Grades are **UNGRADED**, **VOID**, **WIN**, **LOSS**, and **PARTRETURN**. Ungraded P/L is blank; VOID is zero; LOSS is negative risk; WIN is net profit excluding returned stake, using American odds and rounding to cents. PARTRETURN takes a manually entered **signed net P/L**, directly: `+50` is $50 profit, `-25` is $25 loss, and `0` is break-even. All required bet fields must be complete before grading. The backend calculates P/L and ignores any client-supplied P/L. These records belong to the originating partner; this does not infer sharing agreements or update payment balances.

## Low-cost AI setup

Add **`DO_INFERENCE_API_KEY`** as an encrypted **Runtime** variable in DigitalOcean, using a model access key with access to **Ministral 3 14B Instruct**. This is separate from the Telegram bot token. The default model ID is **`mistral-3-14B`**; override it with `DO_INFERENCE_MODEL` only if needed. Requests go to the fixed DigitalOcean serverless endpoint `https://inference.do-ai.run/v1/chat/completions`. DigitalOcean inference requires available credits. Published model IDs/prices: https://docs.digitalocean.com/products/inference/details/models/ and https://docs.digitalocean.com/products/inference/details/pricing/.

Telegram screenshots are downloaded server-side and sent as inline images alongside the caption and compact send context. Send a photo or a JPG/PNG/WebP image document **with the six-character Bet ID in its caption**. The highest-resolution photo is used, with a 10 MB download limit. The default model supports vision; if overriding the text model with one that does not, set `DO_INFERENCE_VISION_MODEL` to a vision-capable model accessible to the same key. Bot tokens and Telegram file URLs are never sent to inference or the browser. Unsupported/unreadable attachments stay available for review rather than being parsed as caption-only messages. **Retry AI** also retrieves images from older archived events; reposting is unnecessary unless Telegram can no longer provide the file. Existing saved bets remain protected from replacement.

For prediction-market slips, the extraction prompt distinguishes cost, separately charged fees, and total potential payout. Where unambiguous, total risk includes fees and effective odds can be derived from total cost/payout, with a review issue explaining the conversion. A rounded chance percentage alone does not establish exact execution odds. Potential winnings do not grade a bet. Image request format: https://docs.digitalocean.com/products/inference/how-to/use-multimodal-inference/.

No model key or actual inference call was used during automated tests. After deployment, the app clearly reports missing AI configuration; adding the key enables background extraction of existing and new eligible replies. Set `DO_INFERENCE_ENABLED=false` to pause paid parsing while preserving receiving and manual editing. The worker checks every 10 seconds, processes up to five queued messages per pass, shares one database lock across instances, and retries transient failures up to three times with a one-minute backoff. Refreshing the browser reads saved results and does not itself invoke the LLM.

The AI receives only reply text and compact send/game/market context. Bot tokens, database credentials, partner contact data, and full Telegram events are not sent to the model. Validated output is persisted transactionally; extraction never grades bets. Input/output token counts and model ID are recorded for completed parses. This phase handles text only; screenshots retain raw metadata and require manual entry.

The service automatically creates `hub_confirm_sources` (one durable job per Telegram bot/chat/message), `hub_confirm_bets` (editable fills and grades), and `hub_confirm_history` (before/after changes, grades, deletion, and actor). All three use the existing `LOL_DO_DB_*` connection and require CREATE/SELECT/INSERT/UPDATE permissions; the bet schema migration also requires ALTER and INDEX. Existing fills receive attribution/date metadata on startup without replacing bet details or grades. `hub_confirm_bets` exposes typed, stored generated columns (`bet_id`, `game`, `team`, `bet`, `risk`, `odds`, `grade`, `pl`, partner/bettor/Telegram identity fields, date fields, sport/league/game ID) from its current JSON record, with indexes for partner/date and sender/date reporting. Updating the JSON record automatically updates these columns in the same database write. Telegram intake and its acknowledgement cursor stay separate from model calls, so AI outages cannot block raw message preservation. Original and edited Telegram events remain in `hub_telegram_inbox`.

`GET /api/confirms`, `PATCH/DELETE /api/confirms/bets/:rowId`, and `POST /api/confirms/sources/:sourceId/manual|retry` require the app authentication and HTTPS. Writes additionally require same-site JSON with `X-Betting-Hub: confirms` and saved revision checks. A corrected BETID must refer to an existing reserved Sends ID; manually corrected game/team/market text is retained independently of the raw reply.

`GET/POST /api/send-drafts`, `PATCH/DELETE /api/send-drafts/:id`, and `POST /api/send-drafts/:id/send` use the app authentication gate. Mutations require JSON and the `X-Betting-Hub: sends` header. The service uses the existing `LOL_DO_DB_*` connection variables and creates `hub_send_drafts` on first access, requiring `CREATE`, `SELECT`, `INSERT`, `UPDATE`, and `DELETE` permissions on that app table. It does not write to `TREVORFAIRS`. This provides a shared queue across devices after deployment, without relying on browser-local draft storage.

One card is kept per match and lineup combination. Each card displays a permanent six-character Bet ID, such as `KAR145`: the first three letters of the first selected team's name, followed by three digits (000–999). Match-only selections use Team A; names with fewer than three letters are padded with X. The server assigns IDs to existing cards on load and reserves them in `hub_send_ids`, which also requires CREATE/SELECT/INSERT permission. IDs remain reserved after removal; after all 1,000 numbers for a prefix are used, creating another card with that prefix returns an error. Adding more markets merges them into the card without replacing its ID, play-to prices, notes, recipients, or the captured model publication. Revision checks reject stale edits and removals from another screen. Partners/groups are read from the shared database registry. Saving/sending a card uses current saved partner channel details, while prior delivery snapshots remain preserved.

Partner Accounting saves partners centrally in `hub_partners` using the existing DigitalOcean `LOL_DO_DB_*` connection (CREATE/SELECT/INSERT/UPDATE). Records include a stable ID, name, Telegram channel, revision, and created/updated timestamps. Additions and channel edits are acknowledged only after database commit. Partners persist across browser refreshes, different devices, deployments, and app restarts. **Refresh partners** reloads the shared registry; **Refresh Sends** also reloads destinations. Partner changes do not send Telegram messages by themselves or alter historical bets/payment balances.

The first visit to Partner Accounting or Sends imports legacy browser partners, retaining their IDs. A stale browser backup never overwrites a newer saved channel. If another browser used a different ID for the same name, `hub_partner_aliases` retains that old ID for historical joins and Sends resolves it to the central partner. Local backups are removed only after successful import and readback; failed imports keep the backup. New partner records are not stored only in local storage. `GET/HEAD/POST /api/partners`, `PATCH /api/partners/:id`, and `POST /api/partners/import` require authentication and HTTPS; writes require same-site JSON and `X-Betting-Hub: partners`, and updates reject stale revisions.

## Partner webhooks

In **Partner Accounting**, select a saved partner and open **Edit webhooks**. Outgoing bet delivery and incoming confirmation access are enabled separately and are disabled by default. Existing partner channel and split edits preserve these settings.

For outgoing delivery, enable **Also send bets to this partner’s webhook** and save their public HTTPS URL. Clicking the existing Send button delivers to each selected partner’s Telegram channel and enabled webhook. Each destination has its own persisted result. Sending again skips successful deliveries and retries failed webhook deliveries with the original payload and `Idempotency-Key`; the receiving system must deduplicate that key. Telegram’s existing uncertain-delivery protection remains in effect. Redirects and private/local network targets are rejected, and the validated public DNS address is pinned for the request. Webhook requests time out after 10 seconds. These are manual retries through Send; no recurring webhook sender is added.

For troubleshooting, expand **Webhook attempt log** below the destination’s delivery status in **Active Bets → Sends**. The latest 20 attempts are stored with the Sends card and remain available after refreshes and restarts, including failures before a later successful retry. Each entry records start/finish timestamps, failure stage, native error code, hostname/port, elapsed time, DNS elapsed time, resolved/selected IP addresses, system call/errno, and HTTP status or timeout limit when available. For example, a missing-name lookup reports `stage: dns`, `code: ENOTFOUND`, and `syscall: getaddrinfo`; a lookup exceeding the three-second cutoff reports `DNS_TIMEOUT` with `timeoutMs: 3000`. The immediate failure message also includes the DNS or network code. No older discarded DNS exceptions can be recovered; detailed records begin with new attempts after deployment. Removing the card removes its stored attempt history.

The server also emits one structured JSON log line per webhook attempt, with `event: webhook.delivery.failed` or `webhook.delivery.sent`, delivery/draft/BetID/partner identifiers, timestamps, and the diagnostic fields. These appear in the DigitalOcean application runtime logs. Logs exclude header values, webhook secrets, URL paths/query strings, bet contents, response bodies, stack traces, and arbitrary exception text. Codes and fields are explicitly allowlisted. Logging failures do not change delivery or persistence behavior.

To authenticate outgoing sends, enter the partner’s actual secret value in **Outgoing webhook secret (optional)**. For example, for Yale, enter the value of `TREVOR_WEBHOOK_SECRET`; the app sends it as `X-Webhook-Secret: <saved-value>`. The field accepts the value, not a shell variable reference. Partners without a secret receive no `X-Webhook-Secret` header. Leave the field blank to retain an existing secret, enter a new value to replace it, or check **Remove saved outgoing webhook secret** to remove it.

Outgoing secrets are encrypted with AES-256-GCM using the existing `TELEGRAM_CREDENTIALS_KEY`, bound to the partner ID, and stored in `hub_partners.webhook_secret_encrypted`. Keep that runtime encryption key stable. Partner responses expose only `webhookSecretConfigured`; secrets are never returned to the browser after saving or written into bet payloads, send history, or AI context. Failed webhook retries use the latest saved secret while preserving their original delivery ID and payload. The server verifies that the partner’s enabled destination still matches the delivery before loading its secret.

Outgoing requests use `Content-Type: application/json`, `X-Betting-Hub-Event: bet.sent`, `Idempotency-Key: DELIVERY_ID`, and optionally `X-Webhook-Secret: PARTNER_SECRET`. The payload has this shape:

```json
{
  "event": "bet.sent",
  "version": 1,
  "deliveryId": "stable-delivery-id",
  "BETID": "HAN187",
  "partnerName": "Partner name",
  "sentAt": "2026-12-02T17:00:00.000Z",
  "match": "Team A vs Team B",
  "gameDate": "2026-12-02",
  "sport": "hockey",
  "league": "NCAA",
  "instructions": "The bet instructions",
  "markets": [{ "id": "a:ml", "label": "Team A ML", "line": "", "playTo": "-110" }],
  "notes": ""
}
```

`BETID` contains only the six-character Sends BetID, such as `HAN187`. The partner is identified by `partnerName` only; outgoing payloads omit `partnerId`. The bet message appears in `instructions`; outgoing payloads do not include duplicate `text` or `betId` fields. This format applies to newly created delivery payloads; retries preserve their original saved payload. `gameDate` is the game’s Eastern calendar date. Manual sends have null `match` and `gameDate`, an empty `markets` array, and their free-text instructions. Model fair prices and webhook access keys are excluded from outgoing payloads.

For incoming submissions, enable **Allow incoming bet confirmations** and choose the **Confirmation Telegram channel** (blank uses the partner’s Telegram channel). Saving generates a private access key, displayed once. The server stores only its SHA-256 hash. **Replace webhook access key** immediately revokes the old key; disabling incoming confirmations also blocks it. The partner’s endpoint is displayed in the same panel:

```http
POST /api/webhooks/partners/PARTNER_ID/confirms
Authorization: Bearer PARTNER_WEBHOOK_ACCESS_KEY
Content-Type: application/json
```

```json
{
  "submissionId": "external-fill-123",
  "betId": "HAN187",
  "text": "HAN187 Team A ML $500 -110",
  "partnerName": "Partner name",
  "placedAt": "2026-12-02T17:00:00Z"
}
```

`submissionId`, `betId`, `text`, and `partnerName` are required; `placedAt` is optional. `partnerName` replaces the incoming `bettorName` field and must exactly match the partner’s name on the Partners page for the supplied webhook key (surrounding whitespace is ignored; case must match). A different partner name returns **403** before anything is queued. Saved attribution and sender display use the partner’s canonical saved name. Use a unique submission ID for each fill and reuse it only for retries. The BetID must belong to a retained Sends card selecting that authenticated partner. Partner attribution comes from the key and archived send, never from supplied text or AI output. This first version accepts text submissions; images continue through the Telegram intake.

A new submission returns HTTP **202** with `{ "sourceId": "...", "submissionId": "...", "status": "pending", "duplicate": false }`. This means durably queued, not yet AI confirmed. An identical retry returns **200** and the current parsing status; reuse with different details returns **409**. Requests are capped at 32 KB and 60 per minute per partner per server instance. Only this endpoint accepts partner bearer authentication; dashboard APIs retain their existing login requirements.

Webhook submissions enter the existing confirmation source queue and AI worker. Parsed bets appear in Confirms, reports, and accounting with the same validation and review behavior as Telegram replies. Raw text and the external submission ID are preserved; the UI labels their source **Webhook**. Saved AI fills queue the usual logged receipt to the configured Telegram channel, with subsequent grade/delete receipts using that saved destination. AI errors and empty extractions do not send a success receipt. Existing model and Telegram configuration are reused. Telegram receiving failures do not prevent processing queued webhook submissions.

Startup adds `webhook_settings`, `webhook_token_hash`, and `webhook_secret_encrypted` to `hub_partners`, allows null Telegram source identifiers for webhook jobs, and widens notification chat IDs to support public channel usernames. These migrations require ALTER permission and preserve existing records.

## Telegram bot connection

Set **`TELEGRAM_BOT_TOKEN`** as an encrypted **Runtime** variable in DigitalOcean to provision `@bettingtasks_bot`. On first connection, when no saved bot exists, the backend verifies the token with `getMe` and saves the connection automatically. The server stores bot credentials as AES-256-GCM encrypted JSON in `hub_telegram_settings`, shared across browsers and deployments. Existing saved settings take priority over the bootstrap environment variable. There is no credential-entry form in the app. The table is created on first use with the existing `LOL_DO_DB_*` connection. Tokens are never returned to the browser or stored in browser local storage.

Also set **`TELEGRAM_CREDENTIALS_KEY`** as an **encrypted Runtime** environment variable on the DigitalOcean service. Generate its 64-character hex value once with:

```sh
openssl rand -hex 32
```

Keep this key stable and backed up; replacing it prevents the server from decrypting saved credentials. Do not use a `REACT_APP_` prefix or commit the token/key. Database and Telegram failures are sanitized before returning them to the browser. All Telegram routes require the existing app authentication and HTTPS; writes also require same-site JSON requests and the app's custom header.

**Refresh replies** in Confirms reads only saved matching partner messages and receiver status. It never contacts Telegram or advances the cursor. Sending from Sends and background receiving use the same saved bot connection. Tests use mocked Telegram responses and never send live messages.

## Raw Telegram receiving

The Node server starts a receiver immediately and checks for updates every **10 seconds**, independently of the browser. It uses the saved bot provisioned from DigitalOcean runtime settings, the existing encrypted credentials, and the existing `LOL_DO_DB_*` MySQL connection. No AI API or additional package is needed. It automatically creates these InnoDB/utf8mb4 tables, requiring `CREATE`, `SELECT`, `INSERT`, and `UPDATE` permissions:

| Table | Stored data |
| --- | --- |
| `hub_telegram_inbox` | Exact message text/caption, bot/update/chat/message/sender IDs, receipt time, candidate bet IDs, and the full raw Telegram update JSON. |
| `hub_telegram_message_bets` | Recognized bet IDs, permanent draft IDs, and a snapshot of the send's context at receipt. One message can reference multiple sends. |
| `hub_telegram_poll_state` | Per-bot cursor, most recent successful poll and incoming update time, and sanitized receiver errors. |

For example, `BOS145 ML -110 $500 -1.5 +150 200` is saved unchanged and linked to `BOS145` if it exists in `hub_send_ids`. Matching is case-insensitive and requires a complete six-character token; unknown IDs and messages without IDs are still saved. Confirms queues eligible partner replies for extraction after their raw data is durable. Existing ID reservations remain recognizable after draft deletion, although deleted draft context may be unavailable; previously archived context is retained. A raw reply or AI extraction alone is not an independently verified bookmaker receipt.

The Bot API returns a bot-wide stream, so every message delivered to this bot is preserved, including partner channels such as `trevor_partner`, group messages, and direct messages. There is no per-channel polling call or dependency on browser-local partner records. Add the bot to each intended chat. For channels, grant administrator access. For plain text in groups, make the bot an administrator or disable its privacy mode through BotFather. Comments on a channel post arrive in its linked discussion group, where the bot also needs access.

Raw events, bet links, and the cursor commit in one transaction **before** a subsequent request acknowledges those updates to Telegram. A failed write leaves the committed cursor unchanged for retry. `(bot_id, update_id)` deduplicates retries; new edit events append without replacing the original. A MySQL session lock prevents competing receivers across app instances/rolling deployments. Backlogs drain in batches of 100, up to 1,000 updates per polling pass. A cursor older than a week without incoming updates is reset because Telegram can randomize subsequent update IDs.

Use this app as the bot's only polling consumer. An existing webhook blocks polling and is left intact; the saved inbox reports the conflict. Set `TELEGRAM_POLLING_ENABLED=false` on a server that should not receive updates (for example, a development copy sharing production credentials). Otherwise receiving starts automatically after deploying this code with a valid database connection and saved bot. The receiver pauses and retries if configuration or the database is unavailable.

Telegram retains unreceived updates for at most **24 hours** and cannot return arbitrary prior chat history. Preserved text and JSON stay in MySQL until explicitly removed. Media messages preserve captions and file metadata. Supported screenshots are downloaded on demand for AI parsing; image bytes are not stored in confirmation payloads. These Bot API behaviors are documented at https://core.telegram.org/bots/api#getting-updates and https://core.telegram.org/bots/api#getfile.

## Production password protection

The production `start` command runs `server/index.cjs`, which requires HTTP Basic authentication before serving the app, its assets, and deep links. The browser presents the sign-in prompt. Credentials are checked on the server and are never bundled into React.

Before deploying this change, configure these variables in DigitalOcean under the web service's **Settings → Environment Variables**:

| Key | Value | Scope |
| --- | --- | --- |
| `APP_AUTH_USERNAME` | Your chosen username | Runtime |
| `APP_AUTH_PASSWORD` | Your chosen password; select **Encrypt** | Runtime |

Save the variables, then deploy the new code. If the service has an explicit Run Command, set it to `yarn start` or `npm start`. A command that directly runs `serve` bypasses the password gate.

The server refuses to start when credentials are missing. Existing deployments are not protected until the new server is deployed successfully. `/healthz` returns only `ok` without authentication for platform health checks. Partner webhook intake requires its own scoped bearer key; all other routes require the app login.

Production traffic requires HTTPS through DigitalOcean's proxy. For a local preview of the built app only, set `APP_ALLOW_HTTP=true` alongside test credentials. Keep that option unset in DigitalOcean. The `yarn dev` development server is separate from the production password gate.

## Local development

With Node and Yarn installed:

```sh
yarn install --frozen-lockfile
yarn dev
```

For the LoL data view, also run `yarn dev:api` in another terminal with the authentication and database environment variables set. The React development server proxies `/api` requests to port 8080. The API continues to require the app credentials; the development API accepts local HTTP. Production continues to require HTTPS.

## Validation

```sh
CI=true yarn test --watchAll=false
yarn test:server
yarn build
```

The production build is written to `_static/`. The build command is unchanged; the production start command serves that directory and the data API through the authenticated Node server. MySQL access uses `mysql2`; server tests use Node's built-in test runner.

See [the structure guide](docs/structure.md) for routes, source organization, and future integration boundaries.
