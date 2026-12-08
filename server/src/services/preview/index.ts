import {
  resolveAudioStream,
  fetchVisitor,
  type AudioStream,
} from "../../../../shared/innertube";

export type { AudioStream };

/**
 * A resolved stream reused for a few minutes. The signed URL lives ~6h, but the
 * visitor it was issued to is what YouTube may start refusing, so the cache is
 * deliberately short and a refused URL is dropped the moment the proxy sees it.
 */
const CACHE_MAX_MS = 5 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const VISITOR_MAX_MS = 30 * 60_000;

const cache = new Map<string, { stream: AudioStream; cachedAt: number }>();
const inflight = new Map<string, Promise<AudioStream>>();

let visitor = "";
let visitorAt = 0;

async function currentVisitor(): Promise<string> {
  if (visitor && Date.now() - visitorAt < VISITOR_MAX_MS) return visitor;
  try {
    visitor = await fetchVisitor();
    visitorAt = Date.now();
  } catch {
    // A player request can still work without one; do not fail on the visitor.
    visitor = "";
  }
  return visitor;
}

/**
 * The resolved stream for a video.
 *
 * `fresh` is the recovery path: a URL the media server has started refusing must
 * not be handed back. It also skips a cached visitor, because the refusal is
 * usually per visitor as well as per address.
 */
export async function getAudioStream(videoId: string, fresh = false): Promise<AudioStream> {
  const cached = cache.get(videoId);
  if (
    !fresh &&
    cached &&
    Date.now() - cached.cachedAt < CACHE_MAX_MS &&
    cached.stream.expiresAt - Date.now() > EXPIRY_MARGIN_MS
  ) {
    return cached.stream;
  }

  const key = `${videoId}:${fresh ? "fresh" : "shared"}`;
  const pending = inflight.get(key);
  if (pending) return pending;

  const resolving = (async () => {
    if (fresh) {
      visitor = "";
      visitorAt = 0;
    }

    const result = await resolveAudioStream(videoId, {
      visitor: await currentVisitor(),
    });
    visitor = result.visitor;
    visitorAt = Date.now();
    cache.set(videoId, { stream: result.stream, cachedAt: Date.now() });
    return result.stream;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, resolving);
  return resolving;
}

/** Drops a URL the media host refused, so the next request resolves a new one. */
export function invalidateAudioStream(videoId: string): void {
  cache.delete(videoId);
}
