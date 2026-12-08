import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vitest";
import { resolveAudioStream } from "../shared/innertube";

type Seen = { url: string; init: RequestInit | undefined };

const audioFormat = (url: string, bitrate = 128_000) => ({
  itag: 251,
  url,
  mimeType: 'audio/webm; codecs="opus"',
  bitrate,
  contentLength: "4096",
  trackAbsoluteLoudnessLkfs: -13.5,
});

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

const visitor = (value: string) => json({ responseContext: { visitorData: value } });

const player = (status: string, formats: unknown[] = []) =>
  json({ playabilityStatus: { status }, streamingData: { adaptiveFormats: formats } });

const probe = (status = 206, total = 4096) =>
  new Response(null, {
    status,
    headers: { "Content-Range": `bytes 0-0/${total}` },
  });

function stubFetch(handler: (url: string, init: RequestInit | undefined) => Response) {
  const calls: Seen[] = [];
  const fake = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  vi.stubGlobal("fetch", fake);
  return calls;
}

const playerCalls = (calls: Seen[]) => calls.filter((call) => call.url.includes("/youtubei/v1/player"));
const visitorCalls = (calls: Seen[]) => calls.filter((call) => call.url.includes("visitor_id"));
const probeCalls = (calls: Seen[]) => calls.filter((call) => call.url.includes("googlevideo"));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("innertube resolver", () => {
  it.effect("uses the reference VISIONOS context and validates the URL", () =>
    Effect.promise(async () => {
      const calls = stubFetch((url) => {
        if (url.includes("visitor_id")) return visitor("visitor-1");
        if (url.includes("googlevideo")) return probe();
        return player("OK", [audioFormat("https://r1.googlevideo.com/audio?expire=2000000000")]);
      });

      const result = await resolveAudioStream("dQw4w9WgXcQ");
      expect(result.stream.url).toContain("googlevideo.com");
      expect(result.stream.userAgent).toContain("Macintosh");
      expect(result.stream.contentLength).toBe(4096);
      expect(result.stream.loudnessLufs).toBe(-13.5);
      expect(result.stream.expiresAt).toBe(2_000_000_000_000);
      expect(visitorCalls(calls)).toHaveLength(1);
      expect(probeCalls(calls)).toHaveLength(1);

      const [first] = playerCalls(calls);
      if (!first) throw new Error("no player request was made");
      const headers = new Headers(first.init?.headers);
      expect(headers.get("X-Youtube-Client-Name")).toBe("101");
      expect(headers.get("X-Goog-Visitor-Id")).toBe("visitor-1");
      const body = JSON.parse(String(first.init?.body)) as {
        context: { client: Record<string, unknown>; user: unknown; request: unknown };
        playbackContext: unknown;
      };
      expect(body.context.client.userAgent).toContain("Macintosh");
      expect(body.context.client.utcOffsetMinutes).toBe(0);
      expect(body.context.user).toEqual({ enableSafetyMode: false, lockedSafetyMode: false });
      expect(body.context.request).toEqual({ useSsl: true, internalExperimentFlags: [] });
      expect(body.playbackContext).toEqual({
        contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" },
      });
    }),
  );

  it.effect("retries with a fresh visitor when the first one is refused", () =>
    Effect.promise(async () => {
      let visitorNumber = 0;
      const calls = stubFetch((url) => {
        if (url.includes("visitor_id")) return visitor(`visitor-${++visitorNumber}`);
        if (url.includes("googlevideo")) return probe();
        return visitorNumber === 1 ? player("LOGIN_REQUIRED") : player("OK", [audioFormat("https://r2.googlevideo.com/audio?expire=2000000000")]);
      });

      const result = await resolveAudioStream("kJQP7kiw5Fk");
      expect(result.visitor).toBe("visitor-2");
      expect(visitorCalls(calls)).toHaveLength(2);
      expect(playerCalls(calls)).toHaveLength(5);
      expect(result.attempts.some((line) => line.includes("LOGIN_REQUIRED"))).toBe(true);
    }),
  );

  it.effect("skips a URL the media host refuses and takes the next client", () =>
    Effect.promise(async () => {
      let playerIndex = 0;
      stubFetch((url) => {
        if (url.includes("visitor_id")) return visitor("visitor-1");
        if (url.includes("googlevideo")) {
          return url.includes("/first") ? probe(403) : probe(206);
        }
        playerIndex += 1;
        return playerIndex === 1
          ? player("OK", [audioFormat("https://r1.googlevideo.com/first?expire=2000000000")])
          : player("OK", [audioFormat("https://r2.googlevideo.com/second?expire=2000000000")]);
      });

      const result = await resolveAudioStream("3JZ_D3ELwOQ");
      expect(result.stream.url).toContain("/second");
      expect(result.stream.client).toBe("IOS_PRODUCER");
      expect(result.attempts.some((line) => line.includes("refused by the media host"))).toBe(true);
    }),
  );

  it.effect("reports the refused clients when every round fails", () =>
    Effect.promise(async () => {
      stubFetch((url) => {
        if (url.includes("visitor_id")) return visitor("visitor-1");
        return player("LOGIN_REQUIRED");
      });

      await expect(resolveAudioStream("60ItHLz5WEA")).rejects.toThrow(/LOGIN_REQUIRED/);
    }),
  );
});
