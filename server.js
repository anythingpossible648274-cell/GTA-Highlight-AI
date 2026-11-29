const express = require("express");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 3000;
const CLIPS_DIR = process.env.CLIPS_DIR || path.join(__dirname, "clips");
const TMP_DIR = process.env.TMP_DIR || path.join(__dirname, "tmp");
const PUBLIC_DIR = path.join(__dirname, "public");

fs.mkdirSync(CLIPS_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

const jobs = new Map();

function runCmd(cmd, args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error((stderr || "").trim() || err.message));
      }
      resolve({ stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

function isValidYoutubeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\.|^m\./, "");
    return host === "youtube.com" || host === "youtu.be" || host.endsWith(".youtube.com");
  } catch {
    return false;
  }
}

function secondsToTimestamp(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = (s % 60).toFixed(2).padStart(5, "0");
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${rem}`;
}

function parseTimestampToSeconds(val, fallbackSec) {
  if (typeof val === "number" && !Number.isNaN(val)) return Math.max(0, val);
  if (typeof val === "string" && val.trim()) {
    const parts = val.trim().split(":").map(Number);
    if (parts.some(Number.isNaN)) return fallbackSec;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 1) return parts[0];
  }
  return fallbackSec;
}

async function detectHypeMoments(videoPath, maxClips = 3, clipDuration = 15) {
  let candidates = [];
  try {
    const { stderr } = await runCmd("ffmpeg", [
      "-i", videoPath,
      "-vf", "select='gt(scene,0.32)',showinfo",
      "-vsync", "vfr",
      "-f", "null",
      "-"
    ], 120000);

    const ptsRegex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
    let match;
    while ((match = ptsRegex.exec(stderr)) !== null) {
      const t = parseFloat(match[1]);
      if (!Number.isNaN(t) && t >= 2) {
        candidates.push(t);
      }
    }
  } catch {
    // Fallback if scene scan fails
  }

  const picked = [];
  for (const t of candidates) {
    if (picked.every((existing) => Math.abs(existing - t) >= clipDuration)) {
      picked.push(t);
    }
    if (picked.length >= maxClips) break;
  }

  let fallbackOffset = 10;
  while (picked.length < maxClips) {
    if (picked.every((existing) => Math.abs(existing - fallbackOffset) >= clipDuration)) {
      picked.push(fallbackOffset);
    }
    fallbackOffset += clipDuration + 10;
    if (fallbackOffset > 300) break;
  }

  return picked.slice(0, maxClips).map((startSec, idx) => ({
    index: idx + 1,
    startSec,
    endSec: startSec + clipDuration,
    start: secondsToTimestamp(startSec),
    end: secondsToTimestamp(startSec + clipDuration)
  }));
}

async function renderBlurCenterClip(sourcePath, startTs, endTs, outPath) {
  const filterComplex = [
    "[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,boxblur=20:5[bg]",
    "[0:v]scale=720:-1[fg]",
    "[bg][fg]overlay=(W-w)/2:(H-h)/2:shortest=1,fps=30,format=yuv420p[v]"
  ].join(";");

  await runCmd("ffmpeg", [
    "-y",
    "-ss", startTs,
    "-to", endTs,
    "-i", sourcePath,
    "-filter_complex", filterComplex,
    "-map", "[v]",
    "-map", "0:a?",
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "24",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    outPath
  ], 180000);
}

async function processJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  const rawFile = path.join(TMP_DIR, `${jobId}_source.mp4`);
  job.status = "downloading";
  job.updatedAt = new Date().toISOString();

  try {
    const ytArgs = [
      "--no-playlist",
      "--no-warnings",
      "-f", "bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]",
      "--merge-output-format", "mp4",
      "-o", rawFile,
      job.url
    ];

    if (process.env.YTDLP_COOKIES_B64) {
      const cookiePath = path.join(TMP_DIR, `${jobId}_cookies.txt`);
      fs.writeFileSync(cookiePath, Buffer.from(process.env.YTDLP_COOKIES_B64, "base64"));
      ytArgs.splice(1, 0, "--cookies", cookiePath);
    }

    await runCmd("yt-dlp", ytArgs, 180000);

    if (!fs.existsSync(rawFile)) {
      throw new Error("yt-dlp did not produce an output video file.");
    }

    job.status = "analyzing_and_rendering";
    job.updatedAt = new Date().toISOString();

    let segments = [];
    if (job.start || job.end) {
      const sSec = parseTimestampToSeconds(job.start, 5);
      const eSec = parseTimestampToSeconds(job.end, sSec + job.duration);
      segments = [{
        index: 1,
        startSec: sSec,
        endSec: Math.max(eSec, sSec + 3),
        start: secondsToTimestamp(sSec),
        end: secondsToTimestamp(Math.max(eSec, sSec + 3))
      }];
    } else {
      segments = await detectHypeMoments(rawFile, job.maxClips, job.duration);
    }

    const generatedClips = [];
    for (const seg of segments) {
      const clipName = `${jobId}_clip_${seg.index}.mp4`;
      const clipPath = path.join(CLIPS_DIR, clipName);
      await renderBlurCenterClip(rawFile, seg.start, seg.end, clipPath);
      generatedClips.push({
        id: `${jobId}_${seg.index}`,
        filename: clipName,
        url: `/clips/${clipName}`,
        start: seg.start,
        end: seg.end,
        resolution: "720x1280",
        fps: 30,
        aspect: "9:16"
      });
    }

    job.status = "completed";
    job.clips = generatedClips;
    job.updatedAt = new Date().toISOString();
  } catch (err) {
    job.status = "failed";
    job.error = err.message || "Processing failed";
    job.updatedAt = new Date().toISOString();
  } finally {
    if (fs.existsSync(rawFile)) {
      try { fs.unlinkSync(rawFile); } catch {}
    }
    const cookiePath = path.join(TMP_DIR, `${jobId}_cookies.txt`);
    if (fs.existsSync(cookiePath)) {
      try { fs.unlinkSync(cookiePath); } catch {}
    }
  }
}

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "yt-clip-render-service", time: new Date().toISOString() });
});

app.post("/api/jobs", (req, res) => {
  const { url, start, end, duration = 15, maxClips = 3 } = req.body || {};
  if (!url || !isValidYoutubeUrl(url)) {
    return res.status(400).json({ ok: false, error: "Provide a valid YouTube URL." });
  }

  const jobId = crypto.randomUUID().slice(0, 8);
  const job = {
    id: jobId,
    url: url.trim(),
    start: start || null,
    end: end || null,
    duration: Math.min(60, Math.max(5, Number(duration) || 15)),
    maxClips: Math.min(5, Math.max(1, Number(maxClips) || 3)),
    status: "queued",
    clips: [],
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  jobs.set(jobId, job);
  processJob(jobId);

  res.status(202).json({ ok: true, job });
});

app.get("/api/jobs", (_req, res) => {
  res.json({ ok: true, jobs: Array.from(jobs.values()).reverse() });
});

app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "Job not found" });
  res.json({ ok: true, job });
});

app.get("/api/clips", (_req, res) => {
  const allClips = [];
  for (const job of jobs.values()) {
    for (const c of job.clips) {
      allClips.push({ ...c, jobId: job.id, sourceUrl: job.url });
    }
  }
  res.json({ ok: true, clips: allClips });
});

app.delete("/api/clips/:filename", (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(CLIPS_DIR, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ ok: false, error: "Clip not found" });
  }
  fs.unlinkSync(filePath);
  for (const job of jobs.values()) {
    job.clips = job.clips.filter((c) => c.filename !== safeName);
  }
  res.json({ ok: true, deleted: safeName });
});

app.use("/clips", express.static(CLIPS_DIR));
app.use(express.static(PUBLIC_DIR));

app.get("/", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, () => {
  console.log(`Render clip service running on port ${PORT}`);
});
