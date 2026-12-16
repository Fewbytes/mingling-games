# Running an event: operator guide

This guide walks through one event from setup to cleanup. Every operator page asks for `ADMIN_TOKEN` once and then remembers it in that browser.

| Page | What it's for |
|---|---|
| `/admin` | All events: create, archive, open each event's pages |
| `/e/<event>/admin` | One event: settings, big-screen remote, scoring, badges, people, data |
| `/e/<event>/display` | The projector |
| `/e/<event>/print` | Printable join QR labels |
| `/e/<event>/` | What attendees open on their phones |

## 1. Create the event (a day before)

1. Open `/admin`, enter a name (e.g. "GeekEasy December") and optionally a URL id (`geekeasy-dec`). Leave the id empty to have it made from the name.
2. Open the event's **admin** page from the list.
3. Under **Game**, check the event name shown on screens and phones, and whether joining and connecting are open.
4. Optionally upload an **event logo** (PNG, JPEG, WebP or SVG). It's shown on the big screen next to the event name, on the phone join screen, on printed join labels and on staff cards. The browser shrinks it to 512 px before uploading; open screens pick it up right away. A wide logo on a transparent or solid background works best.

Archive old events in `/admin` so the start page (`/`) goes straight to the current one.

## 2. Pick the badge theme

Badges give people a concrete reason to walk up to someone ("do you have the 🦊?"). A new event plays with the emoji pack; choose your own theme in the **Badges** card:

![Badges card in the event admin page](admin-badges.png)

1. Pick one or more **packs** (emoji, open-source classics, programming languages, databases, cloud native, hobbies). Pick packs your audience will recognise; mixing two or three works well.
2. Click badges to make them **rare** (gold ring, double points). A few rare badges are enough.
3. Optionally add **custom badges** (an emoji plus a label) and **custom sets** (2–6 badges; completing one pays the set bonus).
4. Check the line under the card (e.g. "37 badges (2 rare), 9 sets") and click **Save badges**.

You can change the theme mid-event: people keep what they hold, and new deals use the new theme. A reset keeps the theme.

How it plays (the phone explains it too):
- Everyone holds 3 badges (shown big under their QR code) and hunts 2 that someone in the room holds right now.
- Scanning a person who holds a badge you hunt moves it to you: +3 for you, +2 for them. They get a fresh badge if they drop below 3.
- Each badge passes between the same two people only once, but people who already met can still trade other badges.
- Sets are 3 badges; completing one pays +8. Stuck players can swap a hunted badge every 5 minutes.

Point values are in the **Scoring** card.

![A phone in badge mode: rotating QR code, number code, the "I have" row and the hunting list](phone-badges.png)

## 3. Sponsors, speakers and organizers

Role badges send people to sponsor booths and speakers. They work differently from normal badges:
- Only people you assign hold them; they're never dealt at random.
- A visitor who scans a holder **collects a copy**. The holder keeps it, and the visitor can't pass it on.
- Visitors get the usual receive points. Holders are **hosts**: they earn nothing from visitors who come for their badge and are left out of the leaderboard and awards (their phone says "Host").
- People are asked to hunt role badges twice as often as other badges.

### Create the badge

In the Badges card, under **Custom badges**, click **+ Badge**, pick an emoji, type the label (the sponsor's name, "Speaker", "Organizer"), choose the role in the menu next to it, and **Save badges**.

### Hand it to the booth: staff links

After saving, the **Staff links** section shows a QR code and link for each role badge:

![Staff links in the Badges card, and role icons in the people list](admin-staff-links.png)

- **Print staff cards** prints one card per badge (big QR, badge, "Booth staff: scan to get the Acme badge"). Give the sponsor their card at setup.
- Each staff member opens the link on their phone (scan the card with the camera) and joins as usual. They now hold the badge, and their phone says so.
- **Booth tablet:** a tablet or laptop at the booth can open the link and join as "Acme booth". Visitors scan the tablet's QR, so the booth keeps collecting while staff rotate. Keep its screen on.
- The same link works for any number of staff. It's tied to the event and to `ADMIN_TOKEN`: changing the token invalidates printed cards.

![A booth phone holding the Acme sponsor badge](phone-staff.png)

### Assign by hand

The **People** list in the event admin page shows role icons next to names. Use the **Role…** menu on a row to give or take back a role badge, for example for a speaker who joined as a normal player, or to remove a badge given by mistake.

## 4. Printed labels (optional)

`/e/<event>/print?n=12&cols=3` prints join-QR labels to stick around the venue. If you use them, you can turn off **Join QR on big screen** under Game.

## 5. During the event

- Put `/e/<event>/display` on the projector and press `F` for fullscreen.
- Personal QR codes change every 30 s and number codes every minute, so a photo of someone's code shared in a chat stops working quickly. Number codes get longer as the event grows: 4 digits below 60 people, 5 from 60, 6 from 600.
- **Big screen remote** in the admin page shows or hides awards, replays the night, and goes back to live.
- **People**: search, rename an inappropriate name, see each person's current number code.
- Turn off **Connecting open** to freeze scores before announcing winners, then **Show awards**.

## 6. After the event

- **Download event log** (no player tokens) if you want to keep the data.
- **Reset** the event (type `RESET`) or archive it in `/admin`. The game stores names, topics and, when people choose to share them, profile links and photos.

## Deploys during an event

Avoid them. If you must deploy:
- **Phones** reload themselves when they next check in (within about 5 s), but not while the scanner, code entry or join form is open.
- **Big screens** reconnect within about 10 minutes. Reload the projector page to pick up the new version immediately.
