# WTFlicks

<p align="center"><img src="icon.png" alt="WTFlicks icon" width="160"></p>

Browse films and TV on your Fire TV (posters, seasons, episode stills from TMDB; trending, popular
or by genre, narrowed to a year or decade if you like), press Play, and
WTFlicks finds a release on your Usenet indexer and **streams it straight from your Usenet
provider**. Nothing is downloaded first. Or send a release to SABnzbd to keep it.

Two parts:
- **The server** runs on a computer at home (Mac, Windows or Linux). It talks to your indexer,
  your Usenet provider and TMDB, and converts video when the TV can't play it directly.
- **The app** runs on a Fire TV (or any Android TV / Google TV).

You need your own:
- a **Newznab indexer** account (NZBgeek, omgwtfnzbs, DrunkenSlug, NZBFinder…), for its API key;
- a **Usenet provider** account (Newshosting, Eweka, Frugal…), for its server, username and password;
- a free **TMDB** API key from [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api).

## 1. Install the server

**macOS or Linux** (Terminal):
```sh
curl -fsSL https://github.com/smithtopher/omg_tv/releases/latest/download/install.sh | sh
```

**Windows 10/11** (PowerShell):
```powershell
irm https://github.com/smithtopher/omg_tv/releases/latest/download/install.ps1 | iex
```

The installer puts the server in your user folder, installs **ffmpeg** if it's missing (Homebrew,
apt/dnf/pacman, or winget), starts it now and every time you log in, and opens the setup page.
Run it again to update. On Windows it also adds a **WTFlicks** folder to the Start menu with
**Start WTFlicks server**, **Stop WTFlicks server**, **WTFlicks setup** and **Watch WTFlicks**.

<details><summary>Manual install / uninstall</summary>

- Download the file for your system from the [latest release](https://github.com/smithtopher/omg_tv/releases/latest)
  (`wtflicks-macos-arm64`, `wtflicks-macos-x64`, `wtflicks-linux-x64`, `wtflicks-linux-arm64`,
  `wtflicks-windows-x64.exe`) and run it. It prints the setup page address. You need ffmpeg installed.
- Uninstall (macOS/Linux): `curl -fsSL …/install.sh | sh -s -- --uninstall`
- Uninstall (Windows): `& ([scriptblock]::Create((irm …/install.ps1))) -Uninstall`
</details>

## 2. Set it up

Open the setup page (the installer opens it; otherwise `http://<that computer's IP>:32500`):

1. Choose an **admin password** for the page.
2. Add your **indexer(s)**: API URL and key, then **Test**.
3. Add your **Usenet provider**. If SABnzbd is installed on the same computer, **Import from
   SABnzbd** fills it in.
4. Paste your **TMDB** key.
5. Optional: **SABnzbd** address and key, for "download to keep".

Every section has a **Test** button. Saved passwords and keys are never shown again: leave a
field blank to keep what's saved. If you change the server or URL a password or key belongs to,
type it again: a saved secret is never sent somewhere new.

## 3. Install the TV app

On the Fire TV:
1. Install **Downloader** (by AFTVnews) from the Amazon Appstore.
2. Settings → My Fire TV → Developer options → **Install unknown apps** → turn on **Downloader**.
   (No Developer options? Settings → My Fire TV → About → click the device name 7 times.)
3. Open Downloader and enter:
   `https://github.com/smithtopher/omg_tv/releases/latest/download/wtflicks.apk`
4. Install, open **WTFlicks**. It finds the server on your network; sign in with your **email and
   6-digit code** (see [Who can watch](#who-can-watch)).

**Updates.** From version 0.8.4 the app offers its own updates: when it starts, it checks whether
your server is on a newer release whose app has changed, and offers **Update now**. TVs only move
after you update the server, and releases that only change the server don't prompt anyone. The
first time, the app asks for permission to install apps (on a Fire TV: Settings → My Fire TV →
Developer options → Install unknown apps → **WTFlicks**); Android then asks to confirm each update.
Settings in the app shows its version and has **Check for updates**. Apps older than 0.8.4 need
one last update through Downloader, as above.

## Who can watch

Each person asks for access at `http://<server address>:32500/register`, with their email and a
6-digit code they choose. You approve or decline the request under **People** on the setup page.
Once approved, they sign in with that email and code on any number of TVs and browsers.

Under **People** you can also suspend someone (their devices stop at once, cutting off anything
playing, and work again when you resume them), give them a new code, unlock them after too many
wrong codes, or delete them (their devices are unpaired, and they'd have to ask again).

**View as** next to someone under **People** opens the browser player in a new tab as that person sees it:
their Home rows, recommendations, watch list and resume points. You can look around and play things, but
nothing is saved to their account, and changing their lists is switched off. Settings kept in their own
browser (subtitles, recent searches) can't be shown. It works while you're signed in to the setup page.

**Parental controls:** next to each person you can choose the highest rating they may see: G, PG,
PG-13 or R (the default is no limit). It covers everything they see and play, on TVs and in browsers:
Home, lists, search, recommendations, their watch list, the library, releases and downloads.

- US film ratings are used. US TV ratings are matched to them (TV-Y and TV-G as G; TV-Y7 and TV-PG
  as PG; TV-14 as PG-13; TV-MA as R), and titles without a US rating go by their British, Irish,
  Australian, German or Dutch one. If a title has several US ratings, the strictest counts.
- With a limit, titles without any rating are hidden too, and so is the download queue.
- NC-17 is only shown without a limit. Ratings come from TMDB.
- The limit belongs to the account, so someone could still sign in with another person's email and code.

**Language:** next to each person you can also choose one language, so Home's lists, films and TV,
search and recommendations only offer titles made in it (the default is all languages). It goes by a
title's original language on TMDB, so a dubbed foreign show counts as foreign. It's a preference, not a
lock: what someone already watches, their watch list and the library stay as they are.

- Each address can make 2 requests a day (mistakes in the form don't count), and at most 50 can
  wait for approval at once. The page answers the same whether or not an email already has an
  account.
- Codes are stored hashed. Obvious ones (`123456`, `111111`, `121212`…) are refused. After 10
  wrong codes an account is locked until you unlock it; devices already signed in keep working.
- Accounts are kept in `accounts.json` in the settings folder.
- The old shared pairing code is gone (since 0.8.11). Devices paired with it were unpaired; TV apps
  older than 0.8 must be updated, then sign in with an email and code.

## Unplayable releases

When a release can't be opened, the server remembers it for everyone: Play skips it straight away and
it's left out of the release lists. That covers posts whose articles are gone from your Usenet
provider (tried again after a day, then every 30 days), archives the server can't read (tried again
after each server update) and season packs without the episode asked for. A login or network problem
never counts. With SABnzbd set up, archives only the server can't read stay in the list, as SABnzbd can
unpack them. See and allow them again under **Unplayable releases** on the setup page.

## Watch on a computer

Open `http://<server address>:32500/watch` in any browser (Chrome, Edge, Firefox, Safari) on the same
network, or click **Watch in this browser** on the setup page. Nothing to install. The first time,
sign in with your email and code (or just open it in a browser that's signed in to the setup page).

The search box in the top bar (the Search page on phones) suggests titles as you type; ↑/↓ and
Enter pick one, Enter alone shows all results. The Search page keeps your last 10 searches (in that
browser) as shortcuts.

It has the same Home / Films / TV / Search as the TV app, resume points shared with your TVs, and a
player with seeking (←/→ 10 s, Space, F for full screen) and subtitles (**CC**, or C): the
release's own text subtitles, off until you choose a track, then remembered in that browser with
the size you pick. Picture-based subtitles (PGS, VobSub) can't be shown in a browser.

**Continue watching and Watched** (both apps, top of Home): each person's own. Continue watching
holds what you started (it resumes where you were) and, for shows, the next episode once you've
finished one. Watched holds finished films and shows with nothing more to watch yet. Remove a title
with ✕ in the browser or by holding OK on the TV; it comes back if you watch it again. Resume points
and "watched" marks are per person too (per account; setup-page sign-ins count as one person).
Resume points saved before 0.8.17 were shared by everyone: they still apply until you save your own.

**More like this and Because you watched** (both apps): every film's and show's page ends with a row
of similar titles from TMDB. Home has a row of what TMDB recommends for your own latest titles,
without those you've already started, downloaded or put on your watch list. Titles you saved to your
device or sent to SABnzbd count too, a little less than ones you watched. (Downloads made by your own
SABnzbd, also through the Usenet relay, don't.) It appears once there's something to go on.

**Title page while watching**: the **Title page** button at the top of the player (I on a keyboard; Up,
then OK on a TV remote) goes to the page of the film or show that's playing. The card at the end of
an episode has a **Show page** button too.

**My WTF Watch List** (both apps): **+ My WTF Watch List** on a film's or show's page saves it for
later in a row of its own on Home, each person their own list. Remove a title with ✕ in the browser,
by holding OK on the TV, or with the same button on its page. A film leaves the list by itself once
you've watched it to the end; a show stays until you remove it.

**Next episode** (both apps): in the last 45 seconds of an episode a "Next episode" card appears
(click it in the browser, press OK on the TV), and when the episode ends the player offers the next
one instead of closing. It never starts by itself. Meanwhile the server looks up the next episode's
releases, so it starts quickly. After a season's last episode it offers the next season's first, if aired.
Specials (Christmas episodes and the like) are the last choice in a show's seasons, and have no next episode.

**Audio tracks** (both apps): when a release has several, the server picks one in your language
(the browser's or TV's, or the last one you chose), else a track titled "Original", else the
release's default. Change it under **Audio · CC** in the browser, or with the menu button (≡) on
the Fire TV remote. The choice is remembered for the next title. Browsers can't play MKV files or DTS/AC-3
sound, so the server repackages those on the fly (the video is copied, only the sound is converted,
which is light work); anything the browser can't decode at all is converted with ffmpeg.

**Saving a release** (browser): under **Choose release**, **⤓ Save** downloads that release's video
file to the device as it is (unpacked from its RAR/7z and decrypted, but not converted; play it with
VLC or similar). It's named after the release. Anyone signed in can save; each device can run 2 at a
time, at full speed, which counts towards the server's traffic. If an article is missing from your
Usenet provider the download stops (the browser shows it as failed) rather than saving a damaged
file. Browsers can resume an interrupted download, even after the server restarted (for 7 days).
Downloads show under **Now playing** and in the history as "download". Releases that can't be
streamed (compressed archives) can't be saved either.

## Using it

- **Home / Movies / TV / Search** browse TMDB. **OK** on a film or episode plays it.
- **Hold OK** on an episode (or "Choose release" on a film) to pick a specific release.
  There, OK streams it and hold OK sends it to SABnzbd.
- In the player: Left/Right seek ±10 s (hold Right for +60 s), Rewind/Fast-forward ±30 s,
  OK shows controls (audio and subtitle tracks).
- **Library** lists finished downloads from the folders set on the setup page.
- The app opens with a short logo animation and jingle; any key skips it. Turn the sound off under
  **Settings → Startup sound**. The web player shows it once per browser tab and waits for a click
  ("Click to start"), because browsers only allow sound after one; Esc skips it.

## How streaming works

When you press Play, the server:
1. searches every enabled indexer (by IMDb id for films, TVDB id + season/episode for TV, where
   the indexer supports it) and ranks results for the TV: 1080p, h264/hevc, sensible size, popular;
2. fetches the NZB and works out where the video sits: a bare MKV/MP4, a byte-split, a stored 7z, or
   **stored RAR volumes, including password-protected RAR5** (password from the NZB, decrypted on
   the fly);
3. spot-checks the articles still exist, then serves the video with byte ranges, fetching ~700 KB
   articles from your provider only as the player needs them.

If a release can't be streamed it tries the next (up to 6). Not supported yet: compressed archives,
encrypted 7z, old-style encrypted RAR4, RAR-inside-RAR. Download those instead. Missing articles
become a brief glitch rather than stopping playback.

Video the TV can't decode is converted with ffmpeg using the best encoder that works on the
server: Apple VideoToolbox, NVIDIA NVENC, Intel Quick Sync, AMD AMF, VA-API, or software x264.

## Privacy and security

- Your keys and passwords stay on the server, in a settings file only your user can read:
  `~/Library/Application Support/WTFlicks` (macOS), `%APPDATA%\WTFlicks` (Windows),
  `~/.config/wtflicks` (Linux). They're masked in the log.
- The setup page needs the admin password, and is only shown to the server's own network
  (including Tailscale). Anywhere else gets "only available on the server's own network".
- Each TV or browser gets its own key when it signs in. The setup page lists them under **Paired
  devices**, with whose they are, where you can remove one; **Unpair all devices** removes them all
  (people can sign in again with their email and code).
- **Now playing** on the setup page shows who is watching what, from where (approximate city, looked
  up on the server in DB-IP's free database, downloaded monthly; no address is sent anywhere), how
  it's being played, whose account it is, the bitrate, and how busy the server is. A history of plays is kept for 30 days
  in `history.jsonl` in the settings folder; **Clear history** deletes it. `GEOIP=off` skips the
  location database (a ~60 MB download).
- **Server** on the setup page charts the computer's CPU, memory, swap and free disk over the last
  hour, day or week, next to WTFlicks' own share. One sample a minute goes to `metrics.jsonl` in the
  settings folder (about 1 MB for the 7 days kept), so the history survives restarts and crashes.
  On Linux it also charts network use and totals the data in and out per month (`traffic.json`),
  from the system's own counters for the internet connection: everything on the computer, not just
  WTFlicks.
- **Phone notifications** (setup page, optional) through [ntfy](https://ntfy.sh), a free app for
  Android and iPhone with no account: subscribe to the topic shown on the setup page. Each can be
  switched on or off: someone asks for access, someone starts watching, the server starts or
  restarts, it ran out of memory or stopped unexpectedly (also: memory nearly full for 3 minutes),
  the Usenet provider stops working (and works again), and less than 3 GB of disk is left.
  Anyone who knows the topic's name can read the notifications, which include people's emails and
  what they watch, so keep the long random topic, or use your own ntfy server with an access token.
- **Maintenance mode** on the setup page takes the server offline, e.g. to have all your Usenet
  connections for something else. It closes every Usenet connection at once (even mid-download)
  and stops all streams. TVs and browsers show "Down for maintenance" with your optional note,
  check every 15 seconds, and pick up where they were when you end it. It stays on across restarts.
- Wrong codes and admin passwords back off per address: 3 free tries, then a wait of 30 s, 1 min,
  2 min… up to an hour. On top of that, an account locks after 10 wrong codes.
- Rate limits: each paired device gets about 4 API requests a second (bursts of 120), 20 indexer
  searches a minute and 150 an hour (indexers cap your API calls), and 30 playback starts a
  minute. Each device can run at most 2 conversions at once. Requests with a wrong key and poster
  images are limited per address. Over a limit, the player shows "Too many requests. Try again
  in …".
- On a home network, don't forward the server's port to the internet. To watch from elsewhere,
  use [Tailscale](https://tailscale.com) (there's a Fire TV app), or host it as below.

## Hosting it on the internet

To stream to TVs in other places, run the server on a VPS or home machine behind **HTTPS**. Plain
HTTP would send each device's key over the internet unencrypted. [Caddy](https://caddyserver.com)
gets a certificate by itself. You need a domain name (or a free one from DuckDNS) pointing at the
server.

1. Install WTFlicks with the Linux command above, and Caddy (`sudo apt install caddy`).
2. Make WTFlicks listen only to Caddy:
   ```sh
   systemctl --user edit wtflicks
   ```
   and add:
   ```ini
   [Service]
   Environment=HOST=127.0.0.1
   ```
   then `systemctl --user restart wtflicks`. (This also turns off LAN discovery.)
3. `/etc/caddy/Caddyfile`:
   ```
   tv.example.com {
       reverse_proxy 127.0.0.1:32500
       header Strict-Transport-Security "max-age=31536000"
       log {
           output discard
       }
   }
   ```
   then `sudo systemctl reload caddy`. Discarding the access log keeps device keys out of it
   (video URLs carry the key). The `Strict-Transport-Security` line makes browsers use https from
   then on, even for an old `http://` bookmark. The TV app does the same by itself: an internet
   address typed as `http://` is used as `https://`. Only home-network addresses use plain http.
4. Firewall: allow only SSH, 80 and 443 (`sudo ufw allow OpenSSH && sudo ufw allow 80,443/tcp && sudo ufw enable`).
5. Open the setup page through an SSH tunnel. It isn't served to the internet:
   `ssh -L 32500:127.0.0.1:32500 you@server`, then visit `http://localhost:32500`.
6. People ask for access at `https://tv.example.com/register`. On each TV, type
   `https://tv.example.com` as the server address, then the email and code. In a browser, open
   `https://tv.example.com/watch`.

Settings for unusual setups:
- `TRUST_PROXY=172.17.0.1`: the proxy isn't on this machine's loopback (e.g. Caddy in Docker).
  The server believes `X-Forwarded-For` only from loopback and these addresses.
- `ADMIN_FROM=any`: serve the setup page over the internet too, so you don't need the SSH tunnel.
  Signing in from the internet is stricter than at home: the admin password must be at least 12
  characters (set it on the server's own network first), 3 wrong tries from an address lock it out
  for 5 minutes, doubling up to a day, 10 wrong passwords in an hour from anywhere pause internet
  sign-in for an hour, and sessions last a day instead of a week. Each internet sign-in is logged
  with its address. The first admin password can only be created on the server's own network.
- `DISCOVERY=off`: don't answer LAN discovery even when listening on all addresses.

### Usenet relay: downloading through the server

Some providers (Newshosting, for one) allow an account on one IP address at a time, so SABnzbd at
home and a hosted WTFlicks can't both connect directly. Switch on **Usenet relay** on the setup
page: the server listens on its own port (5563 by default, on all addresses even with
`HOST=127.0.0.1`) and passes the bytes on, untouched, to the Usenet provider set up above. Your
download app does its own SSL and logs in to the provider itself, so the server never sees the
password or the articles, and it can't be used to reach anything but your provider. The provider
only sees the server's address.

1. Open the port: `sudo ufw allow 5563/tcp`.
2. In SABnzbd, Config → Servers → Add Server: Host `tv.example.com`, Port `5563`, SSL on,
   your provider's username and password, Connections no more than the relay's. Certificate
   verification: Minimal (the certificate is the provider's, under its own name). If the test still
   refuses it, add `<server IP> news.yourprovider.com` to your computer's hosts file and use the
   provider's name as Host instead.
3. Switch off the direct server for the same provider in SABnzbd, or it adds a second address.
4. Keep the server's connections plus the relay's within your plan (e.g. 50 + 50 of 100), and give
   SABnzbd a speed limit (Config → General) so downloads leave room for people watching.

The relay has its own connection cap (extra ones are closed), drops connections idle for 5
minutes, and closes everything in maintenance mode. The setup page shows who is connected, from
where, and how much they downloaded.

**Relay usage** on the setup page keeps 30 days of who downloaded how much (`relay-history.jsonl` in
the settings folder, at most 2000 sessions after the daily clean-up). People are told apart by address,
or by the name given to their password map entry. While the relay decrypts (see below), it also lists
the names of the posted files. For posts with random names it looks for the real one at the start of
their RAR and par2 files; where there is none, only the size is counted. Tell the people using your
relay that this is kept.

**Password map (optional).** Lets a download app log in with a password of your choosing instead of
the provider's. Add pairs under Usenet relay on the setup page: when the app sends a password on the
list, the provider gets the other one; any other password, and the username, are passed on as they
are. The pairs are kept in plain text in `password-map.json` in the settings folder, as
`{ "password from the app": "password for the provider" }`, or with a name for the usage list,
`{ "password from the app": { "to": "password for the provider", "name": "Sam" } }`; edits by hand
work without a restart. Versions up to 0.8.31 can't read entries with a name.
Pick long passwords: one of them plus your username is enough to use your account through the relay.

To read the login, the relay has to decrypt the connection while the map has entries (it opens its
own SSL connection to the provider). With SSL that needs a certificate the download app accepts, for
the server's own name: `relay-cert.pem` (full chain) and `relay-key.pem` in the settings folder,
e.g. copies of your reverse proxy's. Renewed files are picked up by themselves. Without them nothing
is swapped, and the setup page says so. The download app must then use the server's own name as Host.
To change the Usenet server later, empty the map first: its passwords aren't sent to another server.

## Troubleshooting

- **TV can't find the server:** both must be on the same network (not a guest network). Type the
  address from the setup page into the app's Settings. On Windows, allow WTFlicks through the
  firewall on private networks.
- **"Can't stream this one":** hold OK to try another release, or download it.
- **Logs:** setup page → Advanced → Server log.

---

## Development

```sh
cd server && npm install && npm start      # runs from source; settings as above
cd tv-app && ./gradlew assembleDebug       # app-debug.apk
```

A `server/.env` (see `.env.example`) seeds the settings on the very first run only; after that the
setup page is the source of truth.

**Building release files:** `cd server && npm run build` builds this machine's server binary;
`node build/build.mjs linux-x64 linux-arm64 windows-x64 macos-arm64 macos-x64` builds them all
(macOS ones need a Mac). Pushing a `v*` tag runs `.github/workflows/release.yml`, which builds every
binary and the signed APK, tests the server on macOS, Linux and Windows, and publishes a release with
the installers.

**App signing:** release APKs are signed with a dedicated key, kept outside the repo and given to CI
as the `WTFLICKS_KEYSTORE_B64` / `WTFLICKS_KEYSTORE_PASSWORD` secrets. Every release must use the same
key, or Fire TVs refuse to install the update. Back it up.

```
Fire TV app (Kotlin, Compose for TV, Media3/ExoPlayer)
        │  HTTP on your LAN (UDP 32515 for discovery), token from signing in
        ▼
WTFlicks server (Node, single executable, port 32500)
  ├── setup page ─────────────── admin password, settings, people, Test buttons, logs
  ├── TMDB ──────────────────── catalog, search, seasons, episodes, artwork (proxied + cached)
  ├── Newznab indexers ──────── releases by IMDb / TVDB id, merged across indexers
  ├── Usenet (NNTP) ─────────── streams releases on demand
  ├── SABnzbd (optional) ────── download to keep
  └── playback
        ├── direct: byte-range serving
        └── HLS: ffmpeg, copies what the TV can play, converts the rest
```


## Legal Disclaimer

### Purpose and Intended Use

This software (`omg_tv`) is provided as a general-purpose tool for accessing, organizing, and playing media. It is not intended to facilitate, encourage, or promote copyright infringement or any other unlawful activity.

The software itself does not grant users any license, permission, or other rights to access, download, stream, reproduce, distribute, or otherwise use any third-party media.

### User Responsibility

Users are solely responsible for their use of this software and for ensuring that they possess all necessary rights, licenses, permissions, and authorizations to access, stream, download, reproduce, or otherwise consume any media or content through it.

Users must ensure that their use of the software, including any third-party sources, services, plugins, integrations, URLs, or media libraries they configure or access, complies with all applicable laws, regulations, copyright requirements, and contractual obligations in their jurisdiction.

The author and contributors do not endorse, encourage, or condone unauthorized access to copyrighted content or infringement of intellectual property rights.

### No Warranty

This software is provided **"AS IS" and "AS AVAILABLE"**, without warranties or representations of any kind, express or implied, to the maximum extent permitted by applicable law.

The author and contributors disclaim all implied warranties, including warranties of merchantability, fitness for a particular purpose, non-infringement, accuracy, reliability, and availability.

There is no guarantee that the software will operate uninterrupted, be error-free, or be suitable for any particular purpose.

### Limitation of Liability

To the maximum extent permitted by applicable law, the author and contributors shall not be liable for any indirect, incidental, consequential, special, or punitive damages, or for any loss, claim, liability, or expense arising from or relating to the use, misuse, or inability to use this software, including users' access to, acquisition of, or consumption of third-party media.

Nothing in this disclaimer excludes or limits any liability that cannot lawfully be excluded or limited under applicable law.

### Third-Party Content and Services

This software may interact with third-party websites, services, APIs, and media sources. Such third-party resources are independent of this project, and the author and contributors have no control over their availability, content, licensing, or legal status.

Users are responsible for independently verifying the legitimacy and authorization of any third-party content or service they choose to access.

### Acceptance

By using this software, you acknowledge that you are responsible for your use of it and agree to comply with applicable laws and the rights of third parties.
