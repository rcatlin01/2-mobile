# 2MF Userscripts

Tampermonkey userscripts for [2mobilefootball.com](https://2mobilefootball.com/).

## Install (one-click with Tampermonkey)

Open any raw script link below in a browser with Tampermonkey installed and click **Install**:

- **2MF Auto Event** (`v1.1.3`) — automates repetitive live events (`PLAY AGAIN` → playcall → `SNAP` → bullet throw → cutscene skip):
  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-event.user.js
- **2MF Auto Auction House** (`v1.3.1`) — uses `MutationObserver` for instant card/modal/drop-button reaction, 0 ms buy-through, load-safe `New`-button refresh, optional 5-minute drop window (±30s default), and strict new-toast/exact-coin win counting:
  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-auction.user.js
- **2MF Auto Packs** (`v1.0.1`) — opens saved packs in `Store → My Packs` with optional pack filter and bulk quick-sell:
  https://raw.githubusercontent.com/rcatlin01/2-mobile/main/2mf-auto-packs.user.js

## Auto-updates

Each script includes `@updateURL` and `@downloadURL` pointing to `main` in this repository.

- Tampermonkey checks `@version` automatically on its configured schedule (**Dashboard → Settings → Script Update**).
- To update immediately after a push, click the **Tampermonkey icon → Check for userscript updates** (note that `raw.githubusercontent.com` caches files for ~5 minutes).
- Press **`Esc`** to stop any running script immediately.
