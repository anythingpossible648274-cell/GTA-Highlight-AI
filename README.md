# Render Clip Service (yt-dlp + FFmpeg)

Node.js service that downloads YouTube videos with `yt-dlp`, detects scene/action moments via `ffmpeg`, and renders **9:16 (`720x1280` @ `30fps`)** clips with blurred top/bottom fill and centered gameplay/video framing.

## Deploy on Render (Docker)

1. Push these files (`Dockerfile`, `package.json`, `server.js`) to a GitHub repository.
2. On Render, click **New +** -> **Web Service** and connect your repository.
3. Choose **Docker** as the runtime environment.
4. Deploy. Render provides `PORT` automatically and runs `node server.js` with `ffmpeg` and `yt-dlp` pre-installed inside the container.

## Optional Environment Variables

- `YTDLP_COOKIES_B64`: Base64-encoded `cookies.txt` if YouTube requests sign-in/verification from shared cloud IPs.

## Important Notes

- Render free/ephemeral disks clear generated files on restarts or redeploys; attach a persistent disk on a paid plan if you want clips to persist across restarts.
- Respect copyright and platform rules when clipping and publishing videos.
