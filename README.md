# Mingle Graph

A mingling game for meetups. People meet in person and scan each other's QR code with their phone. A projector page shows a live, Gource-style graph of who has met whom.

Production: **https://mingling.fewbytes.com**. It runs many events side by side, each under its own URL:

| | |
|---|---|
| `/` | Event picker. It goes straight to the event when only one is active |
| `/admin` | All events: create, archive, see counts, open each event's pages |
| `/e/<event>/` | Phone (join, QR code, scanning) |
| `/e/<event>/display` | Projector |
| `/e/<event>/admin` | That event's operator page |
| `/e/<event>/print` | That event's join-QR labels |

![Big screen in badge mode: people meet, badges fly along new links, the most-wanted panel updates](docs/display-badges.gif)

<img src="docs/phone-badges.png" alt="Phone view: rotating QR code, number code, held badges and the badges to hunt" width="300" align="right">

**Big screen** (above): the graph with badges flying along new links, the leaderboard, the most-wanted badges, a ticker of trades and connections, and a QR code to join. **Phone** (right): your rotating QR code and number code, the badges you hold and the ones you hunt, scanning, sets, your score and rank, and the people you've met.

<br clear="right">

- **Phone** (`/e/<event>/`): a phone keeps a separate player for each event. Join with a name, and optionally a topic and a profile link. It can also fill the form from GitHub, LinkedIn or X. It shows your rotating QR code and a number code, and lets you scan other people. It also shows the badges you hold and hunt, your sets, score and rank, and the people you've met.
- **Display** (`/e/<event>/display`): force-directed graph (d3-force on Canvas 2D) with glow, edge pulses, fading labels, camera drift and zoom-to-fit. It also has a ticker, a leaderboard, the most-wanted badges, a QR code people can scan to join, replay mode and awards.
- **Backend** (Cloudflare):
  - A Worker (`src/worker.js`) in front of static assets. It looks up the event in D1 (`src/rooms.js`) and routes `/e/<event>/…` to that event's Durable Object.
  - One Durable Object per event, `GameRoom` (`src/room.js`), named by the event's URL id. It keeps that event's game in memory and streams updates to displays over SSE.
  - D1 holds the `rooms` table (the events) and the append-only `events` log (game actions, tagged by room). Each room replays its own log whenever it starts.
  - The game rules live in `src/game.js`. They are pure and deterministic, and covered by unit tests.

No app install, Bluetooth or NFC. The camera works through `getUserMedia` and jsQR, which needs HTTPS; production is on HTTPS.

## Develop

```sh
just install
just dev            # wrangler dev on :8787 with local D1 (.dev.vars: rate limits off, ADMIN_TOKEN=dev)
open http://localhost:8787/admin   # log in with "dev", create an event, e.g. URL id "demo"
just sim demo 60 2  # in another shell: 60 fake people in event "demo", ~2 actions/s
just sim demo 40 4 http://localhost:8787 --badges emoji,databases --admin dev   # same, in badge mode
open http://localhost:8787/e/demo/display
just test
```

To try it on a real phone you need HTTPS, so test against production or a preview deploy.

## Operator pages

**New to running an event? Read the [operator guide](docs/operator-guide.md)**: step by step from creating an event to badges, sponsor staff links and cleanup.

Both pages use the same `ADMIN_TOKEN`. For this deployment it is stored in `.admin-token`, which is git-ignored, and the browser remembers it after the first login.

**All events (`/admin`)**: create an event (a name, plus an optional URL id; one is made from the name otherwise), see players, connections and last activity per event, open each event's pages, and archive an event. Archiving hides it from the start page but keeps its data and links working.

**One event (`/e/<event>/admin`)**:

- See live counts: people, connections, screens showing the display, events.
- **Game settings** (they apply immediately and survive restarts): the event name shown (it defaults to the name set in `/admin`) on the screens and phones, whether joining is open, whether connecting is open (turn it off to freeze scores for awards), and whether the big screen shows the join QR.
- **Big screen remote**: show or hide awards, replay the night at a chosen speed, go back to live. Commands reach every open display.
- **Scoring**: points per connection, for receiving and giving a badge, the rare multiplier and the set bonus. Each change is written to the event log, so replays match.
- **People**: search, open profile links, see their current number codes, give or take back role badges, and rename a player (use this to hide an inappropriate name).
- **Data**: download the event's log as JSON (no tokens), or **reset the event** (type `RESET`). This wipes only that event. Settings are kept; scoring changes are kept if you tick the box.

## Deploy

```sh
just deploy         # tests, D1 migrations (remote), wrangler deploy
just secret ADMIN_TOKEN   # or: npx wrangler secret put ADMIN_TOKEN < .admin-token
just reset <event>  # wipe one event (asks for ADMIN_TOKEN); /e/<event>/admin does the same
just labels <event> # open the event's printable join labels
just backup         # export the whole D1 database to data/
just tail           # live logs
```

`wrangler.jsonc` binds the custom domain `mingling.fewbytes.com`; Cloudflare creates its DNS record and certificate.

## Configuration

| Setting | Where | |
|---|---|---|
| `PUBLIC_URL` | `vars` in `wrangler.jsonc` | Origin used in every QR code and in the OAuth callback URLs |
| `SHOW_JOIN_QR` | `vars` | Default for each event's join-QR setting on the big screen (`1`/`0`); change it live in the event's admin page. `?joinqr=1\|0` on the display URL overrides it for one screen, and `J` toggles it live |
| `ADMIN_TOKEN` | secret | Enables both operator pages and all admin APIs |
| `GITHUB_`, `LINKEDIN_`, `X_` + `CLIENT_ID`/`CLIENT_SECRET` | secrets | Optional "fill in from…" login. A provider's button appears only when both values are set. Register `https://mingling.fewbytes.com/auth/<github\|linkedin\|x>/callback` with the provider. The same callback serves every event: the event travels in the OAuth `state` |
| `NO_RATELIMIT` | `.dev.vars` | `1` for local dev and the simulator |

`.dev.vars` (git-ignored) overrides these for `wrangler dev`.

**Login** only fills in the form. The access token is used once and discarded, the player can edit everything, and they can untick "Show my profile link and photo". LinkedIn's OpenID login gives a name and photo but no profile URL, so players paste their own link. X needs a developer app with OAuth 2.0 enabled and an API tier that allows `users/me`. Profile links are accepted only from linkedin.com, github.com, x.com and twitter.com, over HTTPS.

**Printed labels**: open `/e/<event>/print?n=12&cols=3`. You can edit the count, the number of columns and the text, then print.

## Display keys

`F` fullscreen · `R` replay (an end-of-night timelapse) · `+`/`-` replay speed · `L` back to live · `A` awards · `S` sound · `J` show/hide the join QR · `H` help

`/e/<event>/display?replay=1&speed=60` starts in replay mode. Idle gaps are shortened to at most 20 s, and by default the whole night plays in about 90 s.

## Rules

Mingle Graph is a badge-trading game. Each event has a badge theme, picked in `/e/<event>/admin` (the emoji pack until the operator changes it).

| | |
|---|---|
| New connection | +1 each (undirected, once per pair, no self-connect) |
| Awards | Biggest connector (degree), best bridge (betweenness centrality), badge collector, most generous |

Colours on the graph and phones are decorative, assigned by join order.

### Badge trading

Everyone is dealt 3 badges (shown big under their QR code) and hunts 2 others, always ones someone in the room holds right now.

| | |
|---|---|
| Scan someone holding a badge you hunt | The badge moves to you: **+3** for you, **+2** for them. You get a new badge to hunt; if they're left with fewer than 3, they get a fresh one |
| Rare badges | Both rewards ×2 |
| Sets (3 badges each) | **+8** once, when a badge you receive completes a set. Sets count every badge you've ever held, so giving one away costs nothing |
| Already met | You can still trade a different badge; a given badge passes between the same two people only once (no ping-pong) |
| Stuck | Swap a hunted badge for another, once every 5 minutes |

Themes are made of packs: emoji, open-source classics, programming languages, databases, cloud native, hobbies (brand icons from [Simple Icons](https://simpleicons.org), CC0; the trademarks belong to their owners). The operator can mark badges rare and add custom badges (e.g. 🎤 Speaker) and custom sets. Every random choice (deals, new targets, fresh badges) is made by the server and stored in the event, so replays and restarts rebuild exactly the same state.

### Sponsors, speakers and organizers (role badges)

In the Badges card, give a custom badge a role (sponsor, speaker or organizer). Role badges are never dealt at random: only people you assign hold them, and visitors who scan a holder **collect a copy** (the holder keeps it, the visitor can't pass it on). Visitors get the receive points. Holders are **hosts**: they earn nothing from visitors who come for their badge, and they are left out of the leaderboard and awards (their phone says "Host"). Role badges come up as hunting targets twice as often, which sends people to booths and speakers.

To assign one:
- **Staff link**: the Badges card shows a link and QR code per role badge (print them as staff cards). Booth staff, or a booth tablet that joins as "Acme booth", open it on their phone and join; they get the badge. The link is an HMAC of `ADMIN_TOKEN`, the event and the badge, so changing `ADMIN_TOKEN` invalidates printed staff cards.
- **People list**: give or take back a role badge for anyone already playing.

### Rotating codes

Personal QR codes carry a token that changes every 30 s, and the fallback number code changes every 60 s (`public/rotate.js`, an HMAC of the player's secret token, computed on the phone). The server accepts the current and previous window, so a photo of someone's code shared in a chat stops working within a minute or two. Codes grow with the event so a typed code rarely matches two people (about 1% or less): 4 digits below 60 players, 5 from 60, 6 from 600 (`codeDigits` in `public/rotate.js`). Phones get the current length from `/api/me` and `/api/config`; the server matches a typed 4–6 digit code against codes of that length, so a code shown just before the switch still works. Someone who opens a QR with their camera app and then has to join first gets a 5-minute grace.

## API

Per-event paths are relative to `/e/<event>`.

| Method | Path | |
|---|---|---|
| GET | `/api/rooms` (site-wide) | active events for the picker |
| GET · POST | `/api/admin/rooms` (site-wide) + bearer `ADMIN_TOKEN` | list all events with counts · create `{name, slug?}` |
| PATCH | `/api/admin/rooms/<event>` (site-wide) + bearer | `{name?, archived?}` |
| POST | `/api/join` `{name, topic?, link?, share?, prefill?}` | → `{id, token, code}` |
| POST | `/api/connect` `{target}` + `Authorization: Bearer <token>` | `target` is a rotating QR target `<id>.<token>` or the current 4–6 digit code; the reply includes the trade, if any |
| POST | `/api/swap` `{badge}` + bearer | swap a hunted badge (badge mode) |
| POST | `/api/claim` `{claim}` + bearer | claim a role badge from a staff link (`?claim=<badge>.<key>`) |
| GET | `/api/me` + bearer | own stats, goals, people met |
| GET | `/api/config` | base URL, whether the join QR shows, enabled login providers |
| GET | `/api/state` · `/api/log` | snapshot + stats · public event log (for replay; no tokens) |
| GET | `/events` | SSE: `snapshot`, `stats`, `config`, `join`, `connect`, `trade`, `swap`, `badges`, `rules`, `rename`, `command` |
| GET | `/api/admin/status` · `players` · `export` + bearer `ADMIN_TOKEN` | operator data |
| POST | `/api/admin/settings` · `rules` · `rename` · `command` · `reset` + bearer | operator actions (reset needs `{confirm:"RESET"}`) |
| POST | `/api/admin/badges` `{packs, custom: [{label, icon, role?}], rare, sets}` + bearer | the event's badge theme (kept across resets) |
| POST | `/api/admin/reload` + bearer | re-read the event log from D1 (after importing rows directly) |
| POST / DELETE | `/api/admin/logo` (PNG/JPEG/WebP body, max 512 KB) + bearer | set or remove the event logo; `config.logo` is its version |
| GET | `/api/logo?v=<version>` | the event logo (cached forever per version) |
| POST | `/api/admin/assign` `{id, badge, on}` + bearer | give or take back a role badge |

Stored log entry: `{room, t, type: "join"|"connect"|"trade"|"swap"|"badges"|"rules"|"rename", a, b?, attrs?}`, one row in the D1 `events` table.

Each action is applied in memory in the same step that validates it, so two simultaneous requests can't both pass the duplicate check. It is then written to D1 through a serialized queue. If a write fails, the room reloads from D1 and the request gets a 503.

## Privacy

The game stores the name, topic and, if the player chooses, a profile link and photo. All of it is in the D1 `events` table, tagged with the event it belongs to. Reset an event after it ends (`just reset <event>` or its admin page).

## Scale

The game server handles hundreds of players: number codes grow with the event, betweenness is cached for big rooms (and computed exactly when awards are shown), and ranks are cached. The display has been load-tested with 500 simulated players.
