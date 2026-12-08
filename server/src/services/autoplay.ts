import { redis } from "../lib/redis";
import { fetchRadioTracks, type RadioTrack } from "../../../shared/radio";
import { queueKeys, type QueueSong } from "./liveQueue/index";

/**
 * The room's endless fallback.
 *
 * Autoplay tracks are Redis-only: they are never added to the pending or
 * approved queues, never inserted into Postgres, and therefore never reach the
 * moderation list or the most-played chart. A request always wins the next
 * transition because the queue script pops the approved list before this module
 * is consulted.
 */
const REFILL_AT = 3;
const HISTORY_MAX = 50;

const autoKeys = {
  pool: (roomId: string) => `room:${roomId}:autoplay:pool`,
  history: (roomId: string) => `room:${roomId}:autoplay:history`,
  seed: (roomId: string) => `room:${roomId}:autoplay:seed`,
};

export type AutoplayResult = {
  song: QueueSong;
  upNext: QueueSong | null;
  queueVersion: number;
};

function parseTrack(raw: string): RadioTrack | null {
  try {
    const track = JSON.parse(raw) as RadioTrack;
    return track?.youtubeId && track.title ? track : null;
  } catch {
    return null;
  }
}

async function readPool(roomId: string): Promise<RadioTrack[]> {
  const rows = await redis.lrange(autoKeys.pool(roomId), 0, -1);
  return rows.flatMap((row) => {
    const track = parseTrack(row);
    return track ? [track] : [];
  });
}

async function videoIdsOf(songIds: string[]): Promise<Set<string>> {
  if (songIds.length === 0) return new Set();
  const rows = await redis.mget(songIds.map(queueKeys.song));
  const ids = new Set<string>();
  for (const raw of rows) {
    if (!raw) continue;
    try {
      const song = JSON.parse(raw) as QueueSong;
      if (song.youtubeId) ids.add(song.youtubeId);
    } catch {
      // A corrupt row should not stop autoplay.
    }
  }
  return ids;
}

/** Videos already requested or waiting for approval; autoplay must not spoil them. */
async function queuedVideoIds(roomId: string): Promise<Set<string>> {
  const [pending, approved] = await Promise.all([
    redis.lrange(queueKeys.pending(roomId), 0, -1),
    redis.lrange(queueKeys.approved(roomId), 0, -1),
  ]);
  return videoIdsOf([...pending, ...approved]);
}

async function historyVideoIds(roomId: string): Promise<Set<string>> {
  const rows = await redis.lrange(autoKeys.history(roomId), 0, -1);
  return new Set(rows);
}

/**
 * Fetches another radio batch and appends the tracks this room has not seen.
 * The mix endpoint includes the seed itself, which is filtered here.
 */
async function fillPool(
  roomId: string,
  seed: { youtubeId: string; title?: string; author?: string },
  existing: RadioTrack[],
): Promise<RadioTrack[]> {
  const fetched = await fetchRadioTracks({
    videoId: seed.youtubeId,
    title: seed.title,
    author: seed.author,
  });
  if (fetched.length === 0) return [];

  const [history, queued] = await Promise.all([historyVideoIds(roomId), queuedVideoIds(roomId)]);
  const seen = new Set(existing.map((track) => track.youtubeId));
  const fresh = fetched.filter(
    (track) =>
      !history.has(track.youtubeId) &&
      !queued.has(track.youtubeId) &&
      !seen.has(track.youtubeId) &&
      track.youtubeId !== seed.youtubeId,
  );

  if (fresh.length > 0) {
    await redis.rpush(autoKeys.pool(roomId), ...fresh.map((track) => JSON.stringify(track)));
  }
  return fresh;
}

function asQueueSong(track: RadioTrack): QueueSong {
  return {
    id: crypto.randomUUID(),
    youtubeId: track.youtubeId,
    title: track.title,
    author: track.author,
    thumbnail: track.thumbnail,
    duration: track.duration,
    status: "playing",
    submittedBy: "auto-play",
    autoplay: true,
    createdAt: new Date().toISOString(),
  };
}

function asPeek(track: RadioTrack): QueueSong {
  return {
    id: `auto:${track.youtubeId}`,
    youtubeId: track.youtubeId,
    title: track.title,
    author: track.author,
    thumbnail: track.thumbnail,
    duration: track.duration,
    status: "approved",
    submittedBy: "auto-play",
    autoplay: true,
  };
}

/** The next pool entry, for `upNext` and for warming its stream. */
export async function peekAutoplay(roomId: string): Promise<QueueSong | null> {
  const pool = await readPool(roomId);
  if (pool.length === 0) return null;

  const [history, queued] = await Promise.all([historyVideoIds(roomId), queuedVideoIds(roomId)]);
  const next = pool.find(
    (track) => !history.has(track.youtubeId) && !queued.has(track.youtubeId),
  );
  return next ? asPeek(next) : null;
}

/**
 * The track to play when nothing is queued.
 *
 * A request resets the pool: the room follows the song the people in the room
 * actually chose. An autoplay track keeps the same pool and refills it when it
 * runs low. Returns `null` when the radio endpoint refuses and no pool is left,
 * so the room still stops cleanly.
 */
export async function nextAutoplay(
  roomId: string,
  last: QueueSong | null,
): Promise<AutoplayResult | null> {
  if (!last?.youtubeId) return null;

  const isAutoplay = Boolean(last.autoplay);
  let pool = await readPool(roomId);

  if (!isAutoplay) {
    await redis.del(autoKeys.pool(roomId));
    await redis.set(autoKeys.seed(roomId), last.youtubeId);
    await fillPool(roomId, last, []);
    pool = await readPool(roomId);
  } else if (pool.length < REFILL_AT) {
    await fillPool(roomId, last, pool);
  }

  const [history, queued] = await Promise.all([historyVideoIds(roomId), queuedVideoIds(roomId)]);

  for (let attempt = 0; attempt < 50; attempt++) {
    const raw = await redis.lpop(autoKeys.pool(roomId));
    if (!raw) return null;
    const track = parseTrack(raw);
    if (!track) continue;
    if (track.youtubeId === last.youtubeId) continue;
    if (history.has(track.youtubeId) || queued.has(track.youtubeId)) continue;

    const song = asQueueSong(track);
    await redis
      .multi()
      .set(queueKeys.song(song.id), JSON.stringify(song))
      .set(queueKeys.nowPlaying(roomId), song.id)
      .lpush(autoKeys.history(roomId), track.youtubeId)
      .ltrim(autoKeys.history(roomId), 0, HISTORY_MAX - 1)
      .incr(queueKeys.version(roomId))
      .exec();

    const version = Number(await redis.get(queueKeys.version(roomId)) ?? 0);
    return {
      song,
      upNext: await peekAutoplay(roomId),
      queueVersion: Number.isFinite(version) && version > 0 ? version : 0,
    };
  }

  return null;
}
