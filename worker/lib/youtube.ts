import {
  fetchVisitor,
  resolveAudioStream,
  type AudioStream,
  type ResolveResult,
} from "../../shared/innertube";

export type { AudioStream };

export type SearchTrack = {
  id: string;
  youtubeId: string;
  title: string;
  thumbnail: string;
  duration: string;
  author: string;
};

const SEARCH_ENDPOINT = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";

// The desktop client is the one whose search results come back as plain
// `videoRenderer` entries with a video id, title, length and thumbnail.
const WEB_VERSION = "2.20260623.01.00";
const WEB_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

// Resolving costs a YouTube player call, and an `<audio>` element makes several
// range requests per track, so an uncached resolver spends one call per range
// request. A successful result is cached for five minutes: well inside the
// signed URL's life, and a miss is only one player call.
const RESOLVE_TTL_SECONDS = 300;
const VISITOR_TTL_SECONDS = 30 * 60;
const cacheKey = (videoId: string) => new Request(`https://preview.internal/stream/${videoId}`);
const VISITOR_KEY = "https://preview.internal/visitor";

// A module-level promise catches the range requests that arrive at this isolate
// while the first resolve is still in flight. The Cache API cannot dedupe them.
const resolving = new Map<string, Promise<AudioStream>>();

let visitor = "";
let visitorAt = 0;

async function currentVisitor(ctx: ExecutionContext | undefined, fresh: boolean): Promise<string> {
  if (!fresh && visitor && Date.now() - visitorAt < VISITOR_TTL_SECONDS * 1000) return visitor;

  if (!fresh) {
    const hit = await caches.default.match(new Request(VISITOR_KEY));
    const cached = hit ? await hit.text() : "";
    if (cached) {
      visitor = cached;
      visitorAt = Date.now();
      return cached;
    }
  }

  try {
    visitor = await fetchVisitor();
    visitorAt = Date.now();
    if (visitor) {
      const stored = new Response(visitor, {
        headers: { "Cache-Control": `public, max-age=${VISITOR_TTL_SECONDS}` },
      });
      if (ctx) ctx.waitUntil(caches.default.put(new Request(VISITOR_KEY), stored));
      else await caches.default.put(new Request(VISITOR_KEY), stored);
    }
  } catch (err) {
    // A resolve can still work without a visitor; do not fail here.
    console.log(`[youtube] visitor unavailable: ${err instanceof Error ? err.message : err}`);
  }
  return visitor;
}

/** The stream for a video, resolving it only on a cache miss. */
export async function getAudioStream(
  videoId: string,
  ctx?: ExecutionContext,
  fresh = false,
): Promise<AudioStream> {
  const key = cacheKey(videoId);

  // `fresh` is the recovery path: a cached URL that the media server has started
  // refusing must not be handed back, or a stalled player can never recover.
  const hit = fresh ? null : await caches.default.match(key);
  if (hit) return (await hit.json()) as AudioStream;

  const inflightKey = `${videoId}:${fresh ? "fresh" : "shared"}`;
  const pending = resolving.get(inflightKey);
  if (pending) return pending;

  const promise = (async () => {
    let stream: ResolveResult;
    try {
      stream = await resolveAudioStream(videoId, {
        visitor: await currentVisitor(ctx, fresh),
      });
    } catch (err) {
      // The visitor is the likeliest reason a resolution failed; drop it so the
      // next attempt starts from a fresh one instead of repeating the refusal.
      visitor = "";
      visitorAt = 0;
      const stale = caches.default.delete(new Request(VISITOR_KEY));
      if (ctx) ctx.waitUntil(stale);
      else await stale;
      throw err;
    }

    // Keep the visitor that actually worked. The resolver rotates it on refusal,
    // and reusing the rotated one avoids paying for another visitor call.
    if (stream.visitor && stream.visitor !== visitor) {
      visitor = stream.visitor;
      visitorAt = Date.now();
      const storedVisitor = new Response(stream.visitor, {
        headers: { "Cache-Control": `public, max-age=${VISITOR_TTL_SECONDS}` },
      });
      if (ctx) ctx.waitUntil(caches.default.put(new Request(VISITOR_KEY), storedVisitor));
      else await caches.default.put(new Request(VISITOR_KEY), storedVisitor);
    } else {
      visitor = stream.visitor || visitor;
      visitorAt = Date.now();
    }

    const stored = new Response(JSON.stringify(stream.stream), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${RESOLVE_TTL_SECONDS}`,
      },
    });
    if (ctx) ctx.waitUntil(caches.default.put(key, stored));
    else await caches.default.put(key, stored);
    return stream.stream;
  })().finally(() => {
    resolving.delete(inflightKey);
  });

  resolving.set(inflightKey, promise);
  return promise;
}

type Json = Record<string, unknown>;

function collectVideos(node: unknown, out: SearchTrack[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectVideos(item, out);
    return;
  }

  const obj = node as Json;
  const renderer = obj.videoRenderer as
    | {
        videoId?: string;
        title?: { runs?: { text?: string }[] };
        ownerText?: { runs?: { text?: string }[] };
        lengthText?: { simpleText?: string };
        thumbnail?: { thumbnails?: { url?: string }[] };
      }
    | undefined;

  if (renderer?.videoId && renderer.title?.runs?.[0]?.text) {
    const thumbs = renderer.thumbnail?.thumbnails ?? [];
    out.push({
      id: renderer.videoId,
      youtubeId: renderer.videoId,
      title: renderer.title.runs[0].text,
      author: renderer.ownerText?.runs?.[0]?.text ?? "",
      duration: renderer.lengthText?.simpleText ?? "",
      thumbnail: thumbs[thumbs.length - 1]?.url ?? "",
    });
  }

  for (const value of Object.values(obj)) collectVideos(value, out);
}

export async function searchYouTube(query: string): Promise<SearchTrack[]> {
  const response = await fetch(SEARCH_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Youtube-Client-Name": "1",
      "X-Youtube-Client-Version": WEB_VERSION,
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/",
      "User-Agent": WEB_USER_AGENT,
    },
    body: JSON.stringify({
      context: {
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
      },
      query,
    }),
  });

  if (!response.ok) throw new Error(`YouTube search failed (${response.status})`);

  const found: SearchTrack[] = [];
  collectVideos(await response.json(), found);

  const seen = new Set<string>();
  return found
    .filter((track) => {
      if (seen.has(track.youtubeId)) return false;
      seen.add(track.youtubeId);
      return true;
    })
    .slice(0, 15);
}

export async function searchSuggestions(query: string): Promise<string[]> {
  const url = `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${encodeURIComponent(query)}`;
  const response = await fetch(url);
  if (!response.ok) return [];

  const text = await response.text();
  const json = JSON.parse(text.replace(/^[^(]*\(|\)[^)]*$/g, "")) as [string, unknown[]];
  return (json[1] ?? [])
    .map((item) => (Array.isArray(item) ? String(item[0]) : String(item)))
    .slice(0, 8);
}
