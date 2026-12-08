/**
 * An endless list of next tracks for a room with nothing queued.
 *
 * YouTube's own mix endpoint (`youtubei/v1/next` with `playlistId=RD<videoId>`)
 * returns the same 25-ish related tracks the watch page's autoplay uses, which is
 * what "auto-play" should mean here: it follows the vibe of the last track that
 * actually played, and it is a plain `fetch`, so it runs on Bun and on Workers.
 * A search by artist falls back when the mix endpoint refuses.
 */
export type RadioTrack = {
  youtubeId: string;
  title: string;
  author: string;
  thumbnail: string;
  duration: string;
};

const NEXT_ENDPOINT = "https://www.youtube.com/youtubei/v1/next?prettyPrint=false";
const SEARCH_ENDPOINT = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const WEB_VERSION = "2.20260707.00.00";
const WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

type Json = Record<string, unknown>;

const context = {
  client: {
    clientName: "WEB",
    clientVersion: WEB_VERSION,
    hl: "en",
    gl: "US",
    userAgent: WEB_USER_AGENT,
    utcOffsetMinutes: 0,
  },
  user: { enableSafetyMode: false, lockedSafetyMode: false },
  request: { useSsl: true, internalExperimentFlags: [] },
};

const headers = {
  "Content-Type": "application/json",
  Origin: "https://www.youtube.com",
  Referer: "https://www.youtube.com/",
  "User-Agent": WEB_USER_AGENT,
  "X-Youtube-Client-Name": "1",
  "X-Youtube-Client-Version": WEB_VERSION,
};

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const node = value as Json;
  if (typeof node.simpleText === "string") return node.simpleText;
  const runs = node.runs;
  if (Array.isArray(runs)) {
    return runs
      .map((run) => (run && typeof run === "object" && typeof (run as Json).text === "string" ? String((run as Json).text) : ""))
      .join("");
  }
  return "";
}

function thumbnailOf(node: Json | undefined): string {
  if (!node) return "";
  const thumbnails = node.thumbnails;
  if (!Array.isArray(thumbnails)) return "";
  const last = thumbnails[thumbnails.length - 1];
  if (!last || typeof last !== "object") return "";
  const url = (last as Json).url;
  return typeof url === "string" ? url : "";
}

function addTrack(
  track: RadioTrack,
  out: RadioTrack[],
  seen: Set<string>,
  seedVideoId: string,
): void {
  if (!VIDEO_ID.test(track.youtubeId) || track.youtubeId === seedVideoId) return;
  if (!track.title || !track.duration || track.duration.toUpperCase().includes("LIVE")) return;
  if (seen.has(track.youtubeId)) return;
  seen.add(track.youtubeId);
  out.push(track);
}

function collect(node: unknown, out: RadioTrack[], seen: Set<string>, seedVideoId: string): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collect(item, out, seen, seedVideoId);
    return;
  }

  const obj = node as Json;
  const panel = obj.playlistPanelVideoRenderer as Json | undefined;
  if (panel && typeof panel.videoId === "string") {
    addTrack(
      {
        youtubeId: panel.videoId,
        title: text(panel.title),
        author: text(panel.longBylineText) || text(panel.shortBylineText),
        thumbnail: thumbnailOf(panel.thumbnail as Json | undefined),
        duration: text(panel.lengthText),
      },
      out,
      seen,
      seedVideoId,
    );
  }

  const compact = obj.compactVideoRenderer as Json | undefined;
  if (compact && typeof compact.videoId === "string") {
    addTrack(
      {
        youtubeId: compact.videoId,
        title: text(compact.title),
        author: text(compact.longBylineText) || text(compact.shortBylineText),
        thumbnail: thumbnailOf(compact.thumbnail as Json | undefined),
        duration: text(compact.lengthText),
      },
      out,
      seen,
      seedVideoId,
    );
  }

  for (const value of Object.values(obj)) collect(value, out, seen, seedVideoId);
}

async function searchFallback(
  seed: { videoId?: string; title?: string; author?: string },
  limit: number,
  timeoutMs: number,
): Promise<RadioTrack[]> {
  const query = [seed.author, seed.title].filter(Boolean).join(" ").trim();
  if (!query) return [];

  const response = await fetch(SEARCH_ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({ context, query }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return [];

  const data = (await response.json()) as Json;
  const out: RadioTrack[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Json;
    const video = obj.videoRenderer as Json | undefined;
    if (video && typeof video.videoId === "string") {
      addTrack(
        {
          youtubeId: video.videoId,
          title: text(video.title),
          author: text(video.ownerText),
          thumbnail: thumbnailOf(video.thumbnail as Json | undefined),
          duration: text(video.lengthText),
        },
        out,
        seen,
        seed.videoId ?? "",
      );
    }
    for (const value of Object.values(obj)) walk(value);
  };

  walk(data);
  return out.slice(0, limit);
}

export async function fetchRadioTracks(
  seed: { videoId?: string; title?: string; author?: string },
  options: { limit?: number; timeoutMs?: number } = {},
): Promise<RadioTrack[]> {
  const limit = options.limit ?? 25;
  const timeoutMs = options.timeoutMs ?? 6000;
  if (!seed.videoId) return [];

  try {
    const response = await fetch(NEXT_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify({
        context,
        videoId: seed.videoId,
        playlistId: `RD${seed.videoId}`,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) {
      const data = (await response.json()) as Json;
      const out: RadioTrack[] = [];
      collect(data, out, new Set<string>(), seed.videoId);
      if (out.length > 0) return out.slice(0, limit);
    }
  } catch {
    // The mix endpoint can be refused while search still answers.
  }

  try {
    return await searchFallback(seed, limit, timeoutMs);
  } catch {
    return [];
  }
}
