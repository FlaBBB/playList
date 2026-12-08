import { readFile } from "node:fs/promises";
import { sql } from "../../db/client";
import { redis } from "../../lib/redis";
import { makeDbEvent } from "../../workers/dbEvents";

const approveSongScript = await readFile(new URL("./scripts/approve.lua", import.meta.url), "utf8");
const deleteSongScript = await readFile(new URL("./scripts/delete.lua", import.meta.url), "utf8");
const previousTrackScript = await readFile(
  new URL("./scripts/previous.lua", import.meta.url),
  "utf8",
);
const transitionNextScript = await readFile(
  new URL("./scripts/transition.lua", import.meta.url),
  "utf8",
);
const updateSongScript = await readFile(new URL("./scripts/update.lua", import.meta.url), "utf8");
const clearQueueScript = await readFile(
  new URL("./scripts/clear_queue.lua", import.meta.url),
  "utf8",
);

export type QueueSong = {
  id: string;
  youtubeId: string;
  title: string;
  author?: string;
  thumbnail?: string;
  duration?: string;
  /** True for a track the room chose from its radio pool, not a request. */
  autoplay?: boolean;
  status: "pending" | "approved" | "playing" | "done";
  submittedBy?: string;
  createdAt?: string;
};

const key = {
  pending: (roomId: string) => `room:${roomId}:queue:pending`,
  approved: (roomId: string) => `room:${roomId}:queue:approved`,
  done: (roomId: string) => `room:${roomId}:queue:done`,
  nowPlaying: (roomId: string) => `room:${roomId}:nowPlaying`,
  version: (roomId: string) => `room:${roomId}:version`,
  song: (songId: string) => `song:${songId}`,
  eventStream: () => "db-events",
  transitionId: (roomId: string, idempotencyKey: string) =>
    `room:${roomId}:transition:${idempotencyKey}`,
};

// Only a short window of finished tracks is kept in Redis; previous-track needs
// the last few and the list would otherwise grow for the life of the room.
const DONE_HISTORY_MAX = 50;

export async function rebuildRoomQueue(roomId: string) {
  const [activeRows, doneRows] = await Promise.all([
    sql`
      SELECT id, youtube_id as "youtubeId", title, author, status, submitted_by as "submittedBy", created_at as "createdAt"
      FROM songs
      WHERE room_id = ${roomId} AND status IN ('pending', 'approved', 'playing')
      ORDER BY approved_at ASC NULLS LAST, created_at ASC
    `,
    sql`
      SELECT id, youtube_id as "youtubeId", title, author, status, submitted_by as "submittedBy", created_at as "createdAt"
      FROM songs
      WHERE room_id = ${roomId} AND status = 'done'
      ORDER BY done_at DESC NULLS LAST
      LIMIT ${DONE_HISTORY_MAX}
    `,
  ]);
  const rows = [...activeRows, ...doneRows] as unknown as QueueSong[];

  const pending: string[] = [];
  const approved: string[] = [];
  let nowPlaying: string | null = null;
  const pipeline = redis.pipeline();

  pipeline.del(key.pending(roomId), key.approved(roomId), key.done(roomId), key.nowPlaying(roomId));

  for (const row of rows as unknown as QueueSong[]) {
    const song = {
      ...row,
      author: row.author ?? "",
      createdAt: row.createdAt ? String(row.createdAt) : undefined,
    };
    pipeline.set(key.song(song.id), JSON.stringify(song));

    if (song.status === "pending") pending.push(song.id);
    if (song.status === "approved") approved.push(song.id);
    if (song.status === "done") pipeline.rpush(key.done(roomId), song.id);
    if (song.status === "playing") nowPlaying = song.id;
  }

  if (pending.length > 0) pipeline.rpush(key.pending(roomId), ...pending);
  if (approved.length > 0) pipeline.rpush(key.approved(roomId), ...approved);
  if (nowPlaying) pipeline.set(key.nowPlaying(roomId), nowPlaying);
  pipeline.incr(key.version(roomId));

  await pipeline.exec();
}

export async function getQueueWindow(
  roomId: string,
  role: "participant" | "admin" | "eo",
  limit = 50,
) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const pendingIds = role === "admin" ? await redis.lrange(key.pending(roomId), 0, limit - 1) : [];
  const approvedIds = await redis.lrange(key.approved(roomId), 0, limit - 1);
  const songIds = [...pendingIds, ...approvedIds];
  if (songIds.length === 0) return [];

  const songs = await redis.mget(songIds.map(key.song));
  return songs.flatMap((raw) => (raw ? [JSON.parse(raw) as QueueSong] : []));
}

export async function getQueuePage(
  roomId: string,
  status: "pending" | "approved",
  cursor = 0,
  limit = 50,
) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const safeCursor = Math.max(0, cursor);
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const queueKey = status === "pending" ? key.pending(roomId) : key.approved(roomId);
  const [songIds, total] = await Promise.all([
    redis.lrange(queueKey, safeCursor, safeCursor + safeLimit - 1),
    redis.llen(queueKey),
  ]);

  const songs = songIds.length > 0 ? await redis.mget(songIds.map(key.song)) : [];
  const items = songs.flatMap((raw) => (raw ? [JSON.parse(raw) as QueueSong] : []));
  const nextCursor = safeCursor + items.length < total ? safeCursor + items.length : null;

  return { items, nextCursor, total };
}

/** The metadata for one song, request or autoplay. */
export async function getSong(songId: string): Promise<QueueSong | null> {
  if (!songId) return null;
  const raw = await redis.get(key.song(songId));
  return raw ? (JSON.parse(raw) as QueueSong) : null;
}

/** Redis keys shared with the autoplay service. */
export const queueKeys = key;

export async function getNowPlaying(roomId: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const songId = await redis.get(key.nowPlaying(roomId));
  if (!songId) return null;

  const raw = await redis.get(key.song(songId));
  return raw ? (JSON.parse(raw) as QueueSong) : null;
}

/**
 * Pending counts for a room: the total, and optionally how many one submitter has.
 *
 * The total comes from `LLEN`, which is O(1) in Redis. It used to be
 * `LRANGE 0 -1` followed by a length read, and the submit path called this twice
 * per request, so every submission fetched the whole pending list twice and
 * JSON-parsed every row once. The per-submitter count still needs the rows, so it
 * is one list read plus one `MGET`; both counts now come from a single call.
 */
export async function pendingCounts(roomId: string, submittedBy?: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const total = await redis.llen(key.pending(roomId));
  if (!submittedBy || total === 0) return { total, mine: 0 };

  const pendingIds = await redis.lrange(key.pending(roomId), 0, -1);
  const songs = await redis.mget(pendingIds.map(key.song));
  const mine = songs.reduce((count, raw) => {
    if (!raw) return count;
    const song = JSON.parse(raw) as QueueSong;
    return song.submittedBy === submittedBy ? count + 1 : count;
  }, 0);
  return { total, mine };
}

export async function submitSong(roomId: string, song: Omit<QueueSong, "status">) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const pendingSong = { ...song, status: "pending" as const };
  const event = makeDbEvent({
    type: "song_submitted",
    roomId,
    songId: song.id,
    payload: pendingSong,
  });

  await redis
    .multi()
    .set(key.song(song.id), JSON.stringify(pendingSong))
    .rpush(key.pending(roomId), song.id)
    .incr(key.version(roomId))
    .xadd(key.eventStream(), "*", "event", JSON.stringify(event))
    .exec();

  return pendingSong;
}

export async function addApprovedSong(roomId: string, song: Omit<QueueSong, "status">) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const approvedSong = { ...song, status: "approved" as const };
  const event = makeDbEvent({
    type: "song_added",
    roomId,
    songId: song.id,
    payload: approvedSong,
  });

  await redis
    .multi()
    .set(key.song(song.id), JSON.stringify(approvedSong))
    .rpush(key.approved(roomId), song.id)
    .incr(key.version(roomId))
    .xadd(key.eventStream(), "*", "event", JSON.stringify(event))
    .exec();

  return approvedSong;
}

export async function approveSong(roomId: string, songId: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({ type: "song_approved", roomId, songId, payload: {} });
  const raw = await redis.eval(
    approveSongScript,
    5,
    key.pending(roomId),
    key.approved(roomId),
    key.version(roomId),
    key.eventStream(),
    key.song(songId),
    roomId,
    songId,
    event.eventId,
    event.createdAt,
  );

  const result = JSON.parse(String(raw)) as
    | { ok: true; song: QueueSong; queueVersion: number; alreadyApproved?: boolean }
    | { ok: false; error: "missing_song" | "not_pending" };

  // Approving is idempotent. A second click lands after the first has already
  // moved the song, and answering "not pending" made the dashboard roll the whole
  // queue back to the snapshot it took before the click — which dropped any song
  // approved in between. A song that is already approved is the desired end
  // state, so report success and let the caller skip the duplicate broadcast.
  if (!result.ok && result.error === "not_pending") {
    const existing = await redis.get(key.song(songId));
    if (existing) {
      const song = JSON.parse(existing) as QueueSong;
      if (song.status === "approved") return { ok: true as const, song, alreadyApproved: true };
    }
  }

  return result;
}

export async function deleteSong(roomId: string, songId: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({ type: "song_deleted", roomId, songId, payload: {} });
  const raw = await redis.eval(
    deleteSongScript,
    7,
    key.pending(roomId),
    key.approved(roomId),
    key.done(roomId),
    key.nowPlaying(roomId),
    key.version(roomId),
    key.eventStream(),
    key.song(songId),
    roomId,
    songId,
    event.eventId,
    event.createdAt,
  );

  return JSON.parse(String(raw)) as
    | { ok: true; song: QueueSong; queueVersion: number }
    | { ok: false; error: "missing_song" };
}

export async function updateSongTitle(roomId: string, songId: string, title: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({ type: "song_updated", roomId, songId, payload: { title } });
  const raw = await redis.eval(
    updateSongScript,
    3,
    key.song(songId),
    key.version(roomId),
    key.eventStream(),
    roomId,
    songId,
    title,
    event.eventId,
    event.createdAt,
  );

  return JSON.parse(String(raw)) as
    | { ok: true; song: QueueSong; queueVersion: number }
    | { ok: false; error: "missing_song" };
}

/**
 * Moves one approved song to a new index.
 *
 * Redis holds the live order, but `approved_at` is the order a rebuild restores
 * from, so both have to move together or a reconnect puts the queue back the way
 * it was.
 */
export async function reorderQueue(roomId: string, songId: string, toIndex: number) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const ids = await redis.lrange(key.approved(roomId), 0, -1);
  const from = ids.indexOf(songId);
  if (from < 0) return { ok: false as const, error: "Song not in the queue" };

  const to = Math.max(0, Math.min(toIndex, ids.length - 1));
  ids.splice(from, 1);
  ids.splice(to, 0, songId);

  const base = Date.now() - ids.length * 1000;
  await redis
    .multi()
    .del(key.approved(roomId))
    .rpush(key.approved(roomId), ...ids)
    .incr(key.version(roomId))
    .exec();

  for (const [index, id] of ids.entries()) {
    await sql`UPDATE songs SET approved_at = ${new Date(base + index * 1000)} WHERE id = ${id}`;
  }

  return { ok: true as const };
}

export async function transitionToNextTrack(
  roomId: string,
  idempotencyKey: string,
  expectedTrackId?: string | null,
) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({
    type: "track_transitioned",
    roomId,
    payload: {},
    eventId: `track_transitioned:${roomId}:${idempotencyKey}`,
  });

  const raw = await redis.eval(
    transitionNextScript,
    6,
    key.approved(roomId),
    key.nowPlaying(roomId),
    key.version(roomId),
    key.transitionId(roomId, idempotencyKey),
    key.eventStream(),
    key.done(roomId),
    "song:",
    roomId,
    event.eventId,
    event.createdAt,
    expectedTrackId ?? "",
  );

  return JSON.parse(String(raw)) as {
    /** The room had already moved past the track the caller named. */
    stale?: boolean;
    oldTrackId: string | null;
    nextTrack: QueueSong | null;
    upNext: QueueSong | null;
    queueVersion: number;
  };
}

export async function clearQueue(roomId: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({
    type: "queue_cleared",
    roomId,
    payload: {},
    eventId: `queue_cleared:${roomId}:${crypto.randomUUID()}`,
  });
  const raw = await redis.eval(
    clearQueueScript,
    5,
    key.pending(roomId),
    key.approved(roomId),
    key.nowPlaying(roomId),
    key.version(roomId),
    key.eventStream(),
    roomId,
    event.eventId,
    event.createdAt,
  );

  return JSON.parse(String(raw)) as
    | { ok: true; clearedCount: number; queueVersion: number }
    | { ok: false; error: string };
}

export async function previousTrack(roomId: string) {
  if ((await redis.exists(key.version(roomId))) === 0) await rebuildRoomQueue(roomId);

  const event = makeDbEvent({ type: "track_previous", roomId, payload: {} });
  const raw = await redis.eval(
    previousTrackScript,
    5,
    key.approved(roomId),
    key.done(roomId),
    key.nowPlaying(roomId),
    key.version(roomId),
    key.eventStream(),
    "song:",
    roomId,
    event.eventId,
    event.createdAt,
  );

  return JSON.parse(String(raw)) as
    | {
        ok: true;
        previousTrack: QueueSong;
        returnedTrack: QueueSong | null;
        hasPrevious: boolean;
        queueVersion: number;
      }
    | { ok: false; error: "no_previous_track" };
}
