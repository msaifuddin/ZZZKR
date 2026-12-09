# Third-party notices

## Code adapted into this project

### zeekr-dash

`backend/app/commands.py` adapts the remote-control service IDs, parameter
payloads and known-limitation notes from zeekr-dash `server.py`, `consts.py`,
`README.md` and `TODO.md` (https://github.com/billsegall/zeekr-dash).

```
BSD 2-Clause License

Copyright (c) 2026, Bill Segall

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### zeekr_homeassistant

Field meanings (charger state codes, tyre warning fields, the Sentry state
field) in `backend/app/normalize.py` and `cloudflare/src/normalize.ts` follow
zeekr_homeassistant
(https://github.com/Fryyyyy/zeekr_homeassistant).

```
MIT License

Copyright (c) 2025 Fryyyyy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### zeekr_ev_api

The Cloudflare version (`cloudflare/src/zeekr.ts`) is a TypeScript port of the
request signing (HMAC and app signature), VIN and password encryption, sign-in
sequence and endpoint calls of zeekr_ev_api 0.1.15
(https://github.com/Fryyyyy/zeekr_ev_api). The Python server uses the library
unmodified, except that it sets two sign-in header values (`device-name` and
`user-agent`) at runtime to the ones from zeekr_ev_api pull request #49, which
Zeekr accepts since December 2026. The Cloudflare version uses the same values.

```
MIT License

Copyright (c) 2025 Fryyyyy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Dependencies

| Package | Licence | Use |
|---|---|---|
| zeekr_ev_api (Fryyyyy) | MIT | Zeekr cloud client (runtime dependency, unmodified; two sign-in header values set at runtime, from its PR #49). The Cloudflare version ports its request signing and client calls to TypeScript (`cloudflare/src/zeekr.ts`) |
| FastAPI, Starlette, Pydantic | MIT | Web framework |
| Uvicorn | BSD-3-Clause | ASGI server |
| cryptography | Apache-2.0 / BSD-3-Clause | Encryption at rest, VAPID keys |
| httpx | BSD-3-Clause | Webhooks, map tiles |
| pywebpush | MPL-2.0 | Web Push delivery (unmodified) |
| segno | BSD-3-Clause | QR code for two-step sign-in set-up |
| jose (panva) | MIT | Cloudflare version: Cloudflare Access JWT validation |
| Wrangler, @cloudflare/workers-types | MIT OR Apache-2.0 | Cloudflare version: build and deploy tooling (not shipped) |
| wysie/zeekr_key_extractor | MIT | App-key extraction (`scripts/extract-keys.sh`). Downloaded at a pinned commit when the script runs, into a temporary folder that is deleted afterwards; not included in this repository |
| Svelte | MIT | Frontend |
| Vite | MIT | Build tool |
| Leaflet | BSD-2-Clause | Maps |
| Inter (via @fontsource-variable/inter) | SIL OFL 1.1 | Typeface |

Map data (c) OpenStreetMap contributors, ODbL. Tiles are fetched from the
configured tile server under its usage policy.

## Reference only (no code used)

- MyZeekr (https://api.appventureai.com/) - proprietary; feature descriptions only.
- ioBroker.zeekr (MIT) - read for feature ideas; no code reused.
- mescon/zeekr-7x-home-assistant (MIT) - setup notes referenced in docs.
- kitnipanz/7xdash-companion (GPL-3.0) - read for in-car feature scope; no code reused.
- Dantenothing/openavm-recorder - no licence granted; not used.

## Artwork

The vehicle status diagrams, icons and the app icon (a white "Z" on black,
drawn for this project; it is not Zeekr's emblem) are covered by this
project's licence.

The vehicle picture in `frontend/src/assets/` (`zeekr-7x.webp`) is an
AI-generated image of a white Zeekr 7X Performance, made by the owner with
ChatGPT (`Zeekr_7X.png` in `Zeekr_Studio_Transparent_PNGs.zip`). It is not
Zeekr artwork. Trimmed, centred and compressed to WebP (about 42 KB) for this
app. It shows the car's own badges and design, which belong to Zeekr; it is
used only to show which car the app is for.
