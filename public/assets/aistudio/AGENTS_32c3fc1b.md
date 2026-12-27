# Famday-pulse: notes for agents and developers

Front end only. One file, `index_nexlevr_pulse.html`, with embedded CSS and
vanilla JS. No build step, no dependencies. Open it in a browser to run it.

## Where things are

Search the file for the bracketed tag.

| Tag | Contents |
| --- | --- |
| `[C1]` to `[C10]` | CSS: tokens, base, header, hero, carousel, cards, Sunday strip, archive, dialogs, responsive |
| `[J1]` | `CONFIG`: backend URL, Sarvam settings, limits |
| `[J2]` | Demo family and archive |
| `[J3]` | Utilities, including the `h()` DOM builder |
| `[J4]` | `Store`: the single localStorage record |
| `[J5]` | `PulseAPI` and `SarvamTTS` hooks |
| `[J6]` | `Player`: one sound at a time |
| `[J7]` | `Recorder`: voice notes, 30 s maximum |
| `[J8]` | `Carousel`: arc geometry, drag, wheel, keyboard |
| `[J9]` | Rendering: cards, pager, Sunday strip, archive, toast |
| `[J10]` | Composer and call sheet |
| `[J11]` | Boot and event wiring |

## Rules to keep

- Put user or server text into the DOM with `h()` or `textContent`, never `innerHTML`.
- Cards must stay direct children of `.stage`, which owns `perspective`.
- Animate only `transform`, `opacity` and `clip-path` in per-frame code.
- Buttons act through `data-action`, handled in one listener in `[J11]`.
- Colours and sizes come from the tokens in `[C1]`.
- Never put an API key in this file.
- If you change card contents, check 375x812 and 1280x720: the card is shorter there.

## Connecting Sarvam

1. Make a server route that forwards the JSON body to
   `POST https://api.sarvam.ai/text-to-speech`, adds the
   `api-subscription-key` header, and returns Sarvam's response unchanged.
2. Set `CONFIG.tts.endpoint` to that route.

The app sends `{ text, speaker, model, language_code }` and reads `audios[0]`
(base64 WAV). Protect the route with sign-in and rate limits, or anyone can
spend your credits.

**Model name:** the brief says "Bulbul V4 Pro". Sarvam's docs (December 2026)
list `bulbul:v4-flash` and `bulbul:v3` only. `CONFIG.tts.model` is what gets
sent; `CONFIG.tts.displayName` is the label on screen. Change either in one place.

- API reference: https://docs.sarvam.ai/api-reference/text-to-speech/convert.md
- Voices: https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/voices

## Connecting PostgreSQL

A browser cannot talk to PostgreSQL directly. Build a REST service and set
`CONFIG.apiBaseUrl`. Requests are sent with cookies (`credentials: 'include'`),
so configure CORS for that. Suggested tables are listed above `PulseAPI`.

| Method and path | Purpose |
| --- | --- |
| `GET /circle/members` | Array of members (shape below) |
| `GET /pulses?highlights=1` | Array of `{ id, from, weeksAgo, title, text, audio? }` |
| `POST /pulses` | `{ id, to, text, spokenText, createdAt, duration, audio, peaks, speaker }` |
| `DELETE /pulses/:id` | Delete one of your pulses |
| `POST /calls` | `{ memberId, calledAt }` |

Member shape:

```js
{ id, name, tag, city, tz,        // tz is an IANA name, e.g. 'Asia/Kolkata'
  contact,                        // 'new' | 'called' | 'messaged'
  daysAgo,                        // days since that contact
  speaker, text,                  // latest pulse
  audio, phone }                  // optional
```

`to` is a member id or `'family'`. `audio` is a data URL today; a real service
should store the file and return its URL.

## What is still demo behaviour

- The family, the archive, and four past Sundays in the streak are sample data.
  Remove the seeded Sundays in `renderSunday()` once real history exists.
- Sent pulses live in this browser only. There is no delivery to other people,
  and the app does not yet read your sent pulses back from the server.
- A failed server request is reported or logged, not retried.
- Without Sarvam, typed pulses use the device's speech voice.
- "Call Now" opens the phone dialler once a number has been added.
- Fonts load from Google Fonts and fall back to system fonts offline.

## Before you hand it on

Check: drag, swipe, wheel, arrow keys; play and pause; send a typed pulse and a
voice note; reload and confirm both remain; delete and undo; no console errors.
