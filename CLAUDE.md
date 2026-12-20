# Project notes: Nordic Attendance

- **Live app:** https://ahf1.github.io/ms-attendance/
- **Repo:** https://github.com/ahf1/ms-attendance (public, GitHub Pages from `main` / root)
- **Owner:** a volunteer coach, not a professional developer. Explain steps plainly and give click-by-click instructions for anything done in GitHub or Google Cloud.

## Keep this repo anonymous

The repo is public. Never put names of people, schools, teams or places in it, and no email addresses or other identifying details. That applies to code, comments, docs, commit messages and commit author info. Use roles instead ("the owner", "the head coach", "a coach").

## What it is

A phone-browser attendance app for middle school (MS) and high school (HS) skiers. Coaches pick a date and tap **Present** or **Absent** under each skier, with an optional note. Once an athlete is marked Present, smaller buttons appear to mark them as not riding the bus to and/or back from that day's event. Each date can have an event (type Practice/Race/Other, name, location). A filter shows All / MS / HS, and **Summary** shows the day's counts (total, by status, on bus at pickup and drop-off) and name lists, filterable by MS/HS. It must:

- work in the browser (no app-store app), including **with no cell signal** (practice is often out of coverage), and show clearly when it's offline
- let multiple coaches (at most 8) sign in and see each other's changes in near real time
- show **only first name + last initial**
- use large, high-contrast text, readable without reading glasses. Names are the most prominent element; buttons are secondary
- flag disagreements between coaches (e.g. both edited while offline) for review, instead of silently overwriting
- write results to a Google Sheet

## Architecture

Plain static files, with no build step and no framework.

| File | Role |
|---|---|
| `index.html` | Markup + all CSS. Black background, white text. A small sticky header: date row, the day's event (or "+ Add event details" in the same spot), All/MS/HS + counts, and offline/sign-in/conflict bars only when they need action. The online sync line scrolls away with the list. Summary is a full-screen dialog with its own scrolling area. Loads `config.js?v=N` and `app.js?v=N`. |
| `app.js` | All logic: Google sign-in, Sheets API reads/writes, offline queue, conflict detection, rendering. |
| `config.js` | `CLIENT_ID`, spreadsheet IDs, ranges, poll interval. |
| `sw.js` | Service worker: network-first for same-origin files, falls back to cache offline. Only successful responses are cached, so an error page never replaces the offline copy. |
| `manifest.json`, `icon*.{svg,png}` | Add-to-home-screen support. |

- **Auth:** Google Identity Services token client (`accounts.google.com/gsi/client`), scopes `spreadsheets openid email`. Access tokens last about 1 hour. Refreshing needs a user tap, because iOS blocks popups without a gesture. Coach email comes from `oauth2/v3/userinfo`.
  - The token client is created as soon as the Google script loads (`initClient`), so a tap can request a token synchronously, inside the gesture.
  - **Auto-reconnect:** a capture-phase click listener (`autoReconnect`) renews the token on any tap (Present, Absent, bus, date arrows…) once a coach has signed in before and the token has expired or has under 5 minutes left. It tries at most once a minute and skips the alert bar, Refresh and Sign out buttons (they sign in themselves).
  - **Unsent banner:** when taps are queued and sign-in has lapsed, the alert bar turns red: "⚠ N taps NOT SENT – tap here to send". It also turns red ("tap here to retry") when signed in but taps have been stuck for over `STUCK_MS`. With nothing queued, it stays the white "Tap to reconnect".
- **Google Cloud:** project "MS Attendance", OAuth consent in **Testing** mode with coaches added as test users; client type "Web application"; authorized JS origin `https://ahf1.github.io`.
- **Storage:** `localStorage` keys prefixed `att:` (`roster`, `entries`, `queue`, `events`, `evQueue`, `email`, `lastSync`, `level`).
- **Sync:** `sync()` = push queued entries (`values:append`, RAW) then pull roster + full log. Runs on every edit, every `POLL_MS` (15 s) while visible, on `online`, and on `visibilitychange`.
- **Rendering:** each athlete's element is cached and rebuilt only when what it shows changes; Summary redraws only when its content changes. Don't go back to rebuilding the whole list or calling `scrollTo` on each sync: on iPhones that stops scrolling mid-flick. Don't change the header's size on scroll either: that made it hard to reach the top.
- **Quiet sync:** online, a tap sends within a second, so nothing on the page flashes for it. "not sent" (yellow, next to the name) and "N to send" appear only when offline, signed out, or stuck for over 20 s (`STUCK_MS`).

## Data: spreadsheet "MS Nordic Attendance Data"

ID `1_W0lqtZ9oourD9iY4EsMRo0_HUYL6Zs_-u06YcbDg-o`, owned by the owner and shared with coaches as Editors.

- **Roster** tab, `A:D` = First Name | Last Initial | Group (Green/Blue/White) | Level (`HS`/`MS`; blank = MS). It's protected, so only the owner can edit it. The app builds the display name and key `"First L."` from it, so two athletes with the same first name and last initial would collide, even across HS and MS.
- **Attendance Log** tab, `A:J` = Entry ID | Entered At (ISO) | Practice Date (YYYY-MM-DD) | Skier ("First L.") | Status (`P`/`A`/blank) | Note | Coach (email) | Based On (comma-separated entry IDs) | No Bus To (`N`/blank) | No Bus Back (`N`/blank). Blank bus columns mean the athlete rides (older 8-column rows read that way). The whole tab is formatted as plain text.
  - **Append-only.** Each tap is a new row holding the full state (status + note + both bus flags).
  - `Based On` = the "head" entry IDs the coach saw when tapping.
  - For one skier on one date, the **heads** are entries that no other entry is based on. Several heads that disagree = conflict, which shows in "Review differences". Resolving appends an entry based on all the heads. Current value = latest head.
  - An online correction is based on the entry it corrects, so it is *not* a conflict.
- **Events** tab, `A:G` = Entry ID | Entered At | Date | Event Name | Type (Practice/Race/Other) | Location | Coach. Append-only; the latest row for a date wins (no conflict review for events). If the tab is missing, attendance still syncs and the app shows a warning.
- **Summary counts:** bus at pickup = Present − Present marked "No bus to"; drop-off = Present − Present marked "No bus back". Absent and unmarked athletes aren't counted on the bus.

### Privacy rules (important)

- This sheet deliberately holds **no last names or contact info**. The full roster lives in a separate contact-list spreadsheet owned by the head coach. The app must **never** read from or write to that file.
- The owner pulls the log *into* the contact list with `IMPORTRANGE`. **Never** add an `IMPORTRANGE` in the other direction: once allowed, any editor of this sheet could import any column from the contact list.
- Don't put student data in the repo. Spreadsheet and client IDs are fine to commit.
- Don't add anything that refers to specific students or past events.

## Status

- Files deployed, and GitHub Pages is live.
- **Open issue:** sign-in failed with `Error 401: invalid_client` ("The OAuth client was not found"). Likely causes, in order:
  1. The browser served an old cached `config.js` with the placeholder ID (Pages sends `max-age=600`). Cache-busting (`?v=N` on the scripts) was added to address this. Check "error details" on the Google page for the `client_id` actually sent.
  2. The client was newly created and hadn't propagated yet (minutes).
  3. The ID doesn't match the client in Cloud Console (typo, wrong project, or the client was deleted).
- Not yet verified end to end: sign-in, roster load, append to log, two-coach conflict flow, offline launch from the home screen on iOS Safari.
- The offline display and the conflict/resolve logic were tested headlessly with seeded `localStorage`, and they work.

## Possible next steps

- Fix sign-in, then test on an iPhone: add to home screen, turn on airplane mode, relaunch, tap, reconnect, confirm rows land in the sheet.
- Quality-of-life: filter by group (Green/Blue/White), "mark all unmarked as Absent".
- Token refresh: auto-reconnect on the next tap covers most of the hourly expiry. Sign-ins lasting days would need a small backend (e.g. Apps Script holding a refresh token); not worth it unless auto-reconnect falls short. Not yet verified: whether Google's sign-in window behaves in an iOS home-screen (standalone) app.

## Conventions

- Keep it dependency-free static files. Test locally with `python3 -m http.server`. Google sign-in only works on authorized origins, so add `http://localhost:8000` to the OAuth client for local testing.
- **After changing any app file:** bump `VERSION` in `sw.js`, and bump the `?v=N` on `config.js` / `app.js` in `index.html` (keep N matching the `VERSION` number).
- Ask the owner before changing the spreadsheet's structure or sharing.
