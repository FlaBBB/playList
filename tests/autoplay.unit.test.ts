import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { afterAll, afterEach, beforeAll, vi } from "vitest";

type RedisClient = typeof import("../server/src/lib/redis")["redis"];
type Autoplay = typeof import("../server/src/services/autoplay");

let redis: RedisClient;
let nextAutoplay: Autoplay["nextAutoplay"];
let peekAutoplay: Autoplay["peekAutoplay"];

const roomId = "autoplay-test-room";
const keys = () => [
  `room:${roomId}:autoplay:pool`,
  `room:${roomId}:autoplay:history`,
  `room:${roomId}:autoplay:seed`,
  `room:${roomId}:nowPlaying`,
  `room:${roomId}:version`,
  `room:${roomId}:queue:pending`,
  `room:${roomId}:queue:approved`,
  "song:00000000-0000-4000-8000-000000000001",
];

const panel = (videoId: string, title: string) => ({
  playlistPanelVideoRenderer: {
    videoId,
    title: { simpleText: title },
    longBylineText: { runs: [{ text: "Channel" }] },
    lengthText: { simpleText: "3:30" },
    thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/x/hq.jpg" }] },
  },
});

function stubRadio() {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes("/next")) return new Response("no", { status: 500 });
    return new Response(
      JSON.stringify({
        contents: {
          singleColumnWatchNextResults: {
            playlist: {
              playlistContents: [
                panel("dQw4w9WgXcQ", "Seed"),
                panel("aaaaaaaaaaa", "Auto A"),
                panel("bbbbbbbbbbb", "Auto B"),
                panel("ccccccccccc", "Auto C"),
              ],
            },
          },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
}

beforeAll(async () => {
  process.env.REDIS_URL ??= "redis://:REDIS@localhost:6104";
  process.env.DATABASE_URL ??= "postgres://unused";
  ({ redis } = await import("../server/src/lib/redis"));
  ({ nextAutoplay, peekAutoplay } = await import("../server/src/services/autoplay"));
  await redis.ping();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await redis.del(...keys());
});

afterAll(async () => {
  await redis.quit();
});

describe("autoplay service", () => {
  it.effect("continues from radio without touching the request queues", () =>
    Effect.promise(async () => {
      stubRadio();
      await redis.set(`room:${roomId}:version`, "1");
      const last = {
        id: "first",
        youtubeId: "dQw4w9WgXcQ",
        title: "Seed",
        author: "Rick Astley",
        status: "done" as const,
      };

      const result = await nextAutoplay(roomId, last);
      expect(result).not.toBeNull();
      expect(result?.song.youtubeId).toBe("aaaaaaaaaaa");
      expect(result?.song.autoplay).toBe(true);
      expect(result?.song.submittedBy).toBe("auto-play");
      expect(result?.upNext?.youtubeId).toBe("bbbbbbbbbbb");

      const nowPlaying = await redis.get(`room:${roomId}:nowPlaying`);
      expect(nowPlaying).toBe(result?.song.id);
      expect(await redis.llen(`room:${roomId}:queue:approved`)).toBe(0);
      expect(await redis.llen(`room:${roomId}:queue:pending`)).toBe(0);

      const peek = await peekAutoplay(roomId);
      expect(peek?.youtubeId).toBe("bbbbbbbbbbb");
      expect(peek?.autoplay).toBe(true);
    }),
  );

  it.effect("skips a radio track that someone already requested", () =>
    Effect.promise(async () => {
      stubRadio();
      await redis.set(`room:${roomId}:version`, "1");
      // Leave only B and C in the pool, and queue B as a request.
      await redis.rpush(`room:${roomId}:autoplay:pool`, JSON.stringify({
        youtubeId: "bbbbbbbbbbb",
        title: "Auto B",
        author: "Channel",
        thumbnail: "",
        duration: "3:30",
      }), JSON.stringify({
        youtubeId: "ccccccccccc",
        title: "Auto C",
        author: "Channel",
        thumbnail: "",
        duration: "3:30",
      }));
      const request = {
        id: "00000000-0000-4000-8000-000000000001",
        youtubeId: "bbbbbbbbbbb",
        title: "Requested B",
        author: "Someone",
        status: "approved" as const,
      };
      await redis.set(`song:${request.id}`, JSON.stringify(request));
      await redis.rpush(`room:${roomId}:queue:approved`, request.id);

      const last = {
        id: "00000000-0000-4000-8000-000000000002",
        youtubeId: "aaaaaaaaaaa",
        title: "Auto A",
        author: "Channel",
        status: "playing" as const,
        autoplay: true,
      };
      const result = await nextAutoplay(roomId, last);
      expect(result?.song.youtubeId).toBe("ccccccccccc");
      expect(await redis.llen(`room:${roomId}:queue:approved`)).toBe(1);
      await redis.del(`song:${request.id}`);
    }),
  );
});
