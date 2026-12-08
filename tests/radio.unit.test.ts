import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vitest";
import { fetchRadioTracks } from "../shared/radio";

const panel = (videoId: string, title: string, duration = "3:30") => ({
  playlistPanelVideoRenderer: {
    videoId,
    title: { simpleText: title },
    longBylineText: { runs: [{ text: "Channel" }] },
    lengthText: { simpleText: duration },
    thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/x/hq.jpg" }] },
  },
});

const video = (videoId: string, title: string) => ({
  videoRenderer: {
    videoId,
    title: { runs: [{ text: title }] },
    ownerText: { runs: [{ text: "Channel" }] },
    lengthText: { simpleText: "4:00" },
    thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/y/hq.jpg" }] },
  },
});

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function mockFetch(handler: (url: string) => Response) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    return handler(url);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("radio autoplay", () => {
  it.effect("takes the mix, drops the seed, duplicates and live items", () =>
    Effect.promise(async () => {
      mockFetch(() =>
        json({
          contents: {
            singleColumnWatchNextResults: {
              playlist: {
                playlistContents: [
                  panel("dQw4w9WgXcQ", "The seed"),
                  panel("aaaaaaaaaaa", "First related"),
                  panel("aaaaaaaaaaa", "Duplicate"),
                  panel("bbbbbbbbbbb", "Live", "LIVE"),
                  panel("ccccccccccc", "No length", ""),
                  panel("ddddddddddd", "Second related"),
                ],
              },
            },
          },
        }),
      );

      const tracks = await fetchRadioTracks({ videoId: "dQw4w9WgXcQ" });
      expect(tracks.map((track) => track.youtubeId)).toEqual(["aaaaaaaaaaa", "ddddddddddd"]);
      expect(tracks[0]?.title).toBe("First related");
      expect(tracks[0]?.author).toBe("Channel");
    }),
  );

  it.effect("falls back to a search when the mix is empty", () =>
    Effect.promise(async () => {
      mockFetch((url) => {
        if (url.includes("/next")) return json({ contents: {} });
        return json({
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: {
                  contents: [{ itemSectionRenderer: { contents: [video("eeeeeeeeeee", "Found")] } }],
                },
              },
            },
          },
        });
      });

      const tracks = await fetchRadioTracks({
        videoId: "dQw4w9WgXcQ",
        title: "Never Gonna Give You Up",
        author: "Rick Astley",
      });
      expect(tracks.map((track) => track.youtubeId)).toEqual(["eeeeeeeeeee"]);
    }),
  );

  it.effect("returns an empty list when both sources fail", () =>
    Effect.promise(async () => {
      mockFetch(() => new Response("nope", { status: 500 }));
      await expect(fetchRadioTracks({ videoId: "dQw4w9WgXcQ" })).resolves.toEqual([]);
    }),
  );
});
