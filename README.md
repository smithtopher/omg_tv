# omg tv

A small Plex-style setup: a **Fire TV app** that talks to a **server on your Mac**, which
searches omgwtfnzbs, hands NZBs to **SABnzbd**, and streams the results back, either as the
original file (direct play) or transcoded with ffmpeg + VideoToolbox when the Fire Stick
can't decode it.

```
Fire TV app (Kotlin, Compose for TV, Media3/ExoPlayer)
        │  HTTP on your LAN (UDP 32414 for auto-discovery)
        ▼
omg-tv server (Node, port 32400)
  ├── omgwtfnzbs Newznab API ── search / latest (API key stays on the Mac)
  ├── TMDB ──────────────────── posters, backdrops, synopses (images proxied + cached)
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

It prints the URL to use, e.g. `http://192.168.0.236:32400`. Open that URL in a browser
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

### Remote controls in the player
- Left / Right (with controls hidden): seek -10 s / +10 s (hold right to seek +60 s)
- Rewind / Fast-forward buttons: -30 s / +30 s
- Center: show controls (audio and subtitle track selection)
- When transcoding, seeking past what has been transcoded so far restarts ffmpeg at that point.

## Notes / next steps
- Posters, backdrops, synopses and episode stills come from TMDB, matched by release name
  (or by the IMDb id when omgwtfnzbs provides one). Matches are cached in `server/data/tmdb.json`
  and images in `server/cache/img`, and the TV loads images through the Mac's `/img` proxy.
- Downloads have to finish (and unpack) before they can be played. SABnzbd doesn't support
  streaming a download while it's in progress.
- Set `ACCESS_TOKEN` in `.env` if your LAN isn't trusted, and enter the same token in the app.
