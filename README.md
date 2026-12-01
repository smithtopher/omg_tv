# omg tv

A small Plex-style setup: a **Fire TV app** that talks to a **server on your Mac**. Browse films
and TV from TMDB (posters, seasons, episode stills), press Play, and the server finds the best
release on omgwtfnzbs and **streams it straight from Usenet**. Nothing is downloaded first: articles
are fetched as the player asks for them. Or send a release to **SABnzbd** to keep it. Playback is
either the original file (direct play) or transcoded with ffmpeg + VideoToolbox when the Fire Stick
can't decode it.

```
Fire TV app (Kotlin, Compose for TV, Media3/ExoPlayer)
        │  HTTP on your LAN (UDP 32515 for auto-discovery)
        ▼
omg-tv server (Node, port 32500)
  ├── TMDB ──────────────────── catalog: trending/popular, search, seasons, episodes, artwork
  ├── omgwtfnzbs Newznab API ── releases by IMDb / TVDB id (API key stays on the Mac)
  ├── Usenet (NNTP) ─────────── streams releases on demand (login read from sabnzbd.ini)
  ├── SABnzbd API ───────────── grab, queue, history (key read from sabnzbd.ini)
  ├── library scan ──────────── ~/Downloads/complete + MEDIA_DIRS, ffprobe
  └── playback
        ├── direct: byte-range file serving (MKV/MP4 + codecs the TV reports)
        └── HLS: ffmpeg, copies video when it can, otherwise h264_videotoolbox;
                 DTS/TrueHD audio becomes EAC3 5.1 (or AAC stereo)
```

## Server (Mac)

```sh
cd server
npm install
$EDITOR .env          # OMG_API_KEY, TMDB_API_KEY
npm start
```

It prints the URL to use, e.g. `http://192.168.0.236:32500`. Open that URL in a browser
for a basic test page (search, downloads, library).

SABnzbd's address and API key are read automatically from
`~/Library/Application Support/SABnzbd/sabnzbd.ini`.

## Fire TV app

1. On the Fire Stick: Settings → My Fire TV → Developer options → **ADB debugging** on.
   (If Developer options is hidden: Settings → My Fire TV → About → click the device name 7 times.)
2. Find its IP: Settings → My Fire TV → About → Network.
3. Build and install:
   ```sh
   cd tv-app
   ./gradlew assembleDebug
   adb connect <firestick-ip>:5555      # accept the prompt on the TV
   adb install -r app/build/outputs/apk/debug/app-debug.apk
   ```
4. Open **omg tv**. It finds the Mac on the network automatically (or you can type the URL
   in Settings).

### Remote
- Home / Movies / TV / Search browse TMDB. OK on a film or episode plays it; **hold OK** on an
  episode (or "Choose release" on a film) to pick a specific release, where hold OK = download.

### Remote controls in the player
- Left / Right (with controls hidden): seek -10 s / +10 s (hold right to seek +60 s)
- Rewind / Fast-forward buttons: -30 s / +30 s
- Center: show controls (audio and subtitle track selection)
- When transcoding, seeking past what has been transcoded so far restarts ffmpeg at that point.

## Streaming from Usenet

When you press Play on a title, the server:
1. finds releases on omgwtfnzbs (by IMDb id for films, TVDB id + season/episode for TV) and ranks
   them for the Fire Stick (1080p, h264/hevc, sensible size, popular);
2. fetches the NZB and works out where the video sits: a bare MKV/MP4, a byte-split, or **stored
   RAR volumes, including password-protected RAR5** (the password comes from the NZB; data is
   decrypted on the fly);
3. spot-checks that the articles still exist, then serves the video over HTTP with byte ranges,
   fetching ~700 KB articles from your provider as needed (16 parts read ahead).

If the best release can't be streamed it tries the next one (up to 6). Not supported yet:
compressed archives, encrypted 7z, old-style encrypted RAR4, and RAR-inside-RAR. Use "hold OK →
download" for those. Missing articles are zero-filled (a brief glitch) rather than stopping playback.

It uses half of SABnzbd's connection count to your provider (`NNTP_CONNECTIONS` to change).

## Notes / next steps
- Posters, backdrops, synopses and episode stills come from TMDB, matched by release name
  (or by the IMDb id when omgwtfnzbs provides one). Matches are cached in `server/data/tmdb.json`
  and images in `server/cache/img`, and the TV loads images through the Mac's `/img` proxy.
- Things sent to SABnzbd have to finish (and unpack) before they show in Library; streaming
  doesn't need SABnzbd at all.
- Watch progress for streamed titles is kept per film/episode, so Resume works across releases.
- Set `ACCESS_TOKEN` in `.env` if your LAN isn't trusted, and enter the same token in the app.
