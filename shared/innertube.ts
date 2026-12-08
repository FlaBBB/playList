/**
 * One YouTube audio stream, resolved with the clients that hand out plain URLs.
 *
 * The exact client contexts and headers here are the ones `sonorahq/ytmusic-rs`
 * (Sonora's stream engine) uses. They matter more than they look: the player
 * decides whether to answer or ask for a bot check partly from the context it is
 * given, and an incomplete context (missing `userAgent`, `utcOffsetMinutes`,
 * `user`, `request`) is refused for most tracks from a datacenter address. The
 * clients below are the tokenless ones, so no signature or JS challenge has to
 * be solved, and each is tried with a fresh visitor because YouTube's refusal is
 * per visitor as well as per address.
 */
export type AudioStream = {
  url: string;
  mimeType: string;
  /** Epoch ms at which the signed URL is expected to stop working. */
  expiresAt: number;
  /** Integrated loudness in LUFS, when the player response measured it. */
  loudnessLufs: number | null;
  /** The UA of the client that issued the URL; the stream host expects it. */
  userAgent: string;
  /** Bytes in the file, when the player or the probe reported it. */
  contentLength: number | null;
  /** Which client issued the URL, for diagnostics. */
  client: string;
};

export type ResolveResult = {
  stream: AudioStream;
  visitor: string;
  attempts: string[];
  ms: number;
};

type ClientId = "vision" | "ios" | "vr";

type PlayerClient = {
  id: number;
  name: string;
  version: string;
  userAgent: string;
  extra: Record<string, string | number>;
  signedPlayback: boolean;
};

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const CLIENTS: Record<ClientId, PlayerClient> = {
  vision: {
    id: 101,
    name: "VISIONOS",
    version: "1.02",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
    extra: {
      deviceMake: "Apple",
      deviceModel: "RealityDevice17,1",
      osName: "visionOS",
      osVersion: "26.5.23O471",
    },
    signedPlayback: false,
  },
  ios: {
    id: 92,
    name: "IOS_PRODUCER",
    version: "0.147.945",
    userAgent:
      "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    extra: {
      deviceMake: "Apple",
      deviceModel: "iPhone16,2",
      osName: "iPhone",
      osVersion: "18.3.2.22D82",
    },
    signedPlayback: true,
  },
  vr: {
    id: 28,
    name: "ANDROID_VR",
    version: "1.60.19",
    userAgent: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; GB) gzip",
    extra: {
      deviceMake: "Oculus",
      deviceModel: "Quest 3",
      androidSdkVersion: 32,
      osName: "Android",
      osVersion: "12",
    },
    signedPlayback: false,
  },
};

/** Clients per round. `vision`/`ios` answer with direct URLs most often. */
const ROUNDS: ClientId[][] = [
  ["vision", "ios"],
  ["vision", "ios", "vr"],
  ["vision", "ios"],
];

const PLAYER_ENDPOINT = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false&alt=json";
const VISITOR_ENDPOINT = "https://music.youtube.com/youtubei/v1/visitor_id?prettyPrint=false&alt=json";
const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const DEFAULT_PLAYER_TIMEOUT_MS = 6000;
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
/** A short first range is enough to know the media host will serve the file. */
const PROBE_BYTES = 256 * 1024;

type PlayerResponse = {
  playabilityStatus?: { status?: string; reason?: string };
  streamingData?: {
    adaptiveFormats?: Array<{
      itag?: number;
      url?: string;
      mimeType?: string;
      bitrate?: number;
      contentLength?: string | number;
      isDrc?: boolean;
      audioTrack?: { audioIsDefault?: boolean };
      trackAbsoluteLoudnessLkfs?: number;
    }>;
  };
  responseContext?: { visitorData?: string };
  playerConfig?: { audioConfig?: { perceptualLoudnessDb?: number } };
};

type Asked = {
  client: ClientId;
  status: string;
  reason?: string;
  formats: number;
  /** A visitor the player response itself names; worth reusing on a refusal. */
  issuedVisitor: string;
  stream: {
    url: string;
    mimeType: string;
    expiresAt: number;
    loudnessLufs: number | null;
    contentLength: number | null;
  } | null;
};

function randomId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ID_ALPHABET[byte % ID_ALPHABET.length];
  return out;
}

function readError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The anonymous visitor the player expects. Empty is tolerated by the caller. */
export async function fetchVisitor(timeoutMs = 4000): Promise<string> {
  const response = await fetch(VISITOR_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Youtube-Client-Name": "67",
      "X-Youtube-Client-Version": "1.20250219.01.00",
      Origin: "https://music.youtube.com",
      Referer: "https://music.youtube.com/",
      "User-Agent": DESKTOP_UA,
    },
    body: JSON.stringify({
      context: {
        client: { clientName: "WEB_REMIX", clientVersion: "1.20250219.01.00", hl: "en", gl: "US" },
      },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) throw new Error(`visitor request failed (${response.status})`);
  const data = (await response.json()) as { responseContext?: { visitorData?: string } };
  return data.responseContext?.visitorData ?? "";
}

function contextOf(client: PlayerClient, visitor: string): Record<string, unknown> {
  const context: Record<string, unknown> = {
    hl: "en",
    gl: "US",
    clientName: client.name,
    clientVersion: client.version,
    userAgent: client.userAgent,
    utcOffsetMinutes: 0,
    ...client.extra,
  };
  if (visitor) context.visitorData = visitor;

  return {
    client: context,
    user: { enableSafetyMode: false, lockedSafetyMode: false },
    request: { useSsl: true, internalExperimentFlags: [] },
  };
}

function playbackContextOf(client: PlayerClient): Record<string, unknown> {
  // The signed-playback clients want their own state flags; the rest only need the
  // HTML5 preference the reference sends.
  return client.signedPlayback
    ? { contentPlaybackContext: { vis: 0, splay: false, lactMilliseconds: "-1" } }
    : { contentPlaybackContext: { html5Preference: "HTML5_PREF_WANTS" } };
}

function bestAudioFormat(
  data: PlayerResponse,
): { url: string; mimeType: string; expiresAt: number; loudnessLufs: number | null; contentLength: number | null } | null {
  const formats = data.streamingData?.adaptiveFormats ?? [];
  const best = formats
    .filter(
      (format) =>
        format.url &&
        format.mimeType?.startsWith("audio/") &&
        !format.isDrc &&
        (format.audioTrack?.audioIsDefault ?? true),
    )
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];

  if (!best?.url) return null;

  const expire = Number(new URL(best.url).searchParams.get("expire"));
  const measured = best.trackAbsoluteLoudnessLkfs ?? data.playerConfig?.audioConfig?.perceptualLoudnessDb;
  const length = Number(best.contentLength);
  return {
    url: best.url,
    mimeType: best.mimeType ?? "audio/webm",
    expiresAt: Number.isFinite(expire) && expire > 0 ? expire * 1000 : Date.now() + 5 * 60_000,
    loudnessLufs: typeof measured === "number" && Number.isFinite(measured) ? measured : null,
    contentLength: Number.isFinite(length) && length > 0 ? length : null,
  };
}

async function askPlayer(
  clientId: ClientId,
  videoId: string,
  visitor: string,
  timeoutMs: number,
): Promise<Asked> {
  const client = CLIENTS[clientId];
  const headers: Record<string, string> = {
    Accept: "*/*",
    "Accept-Language": "*",
    "Content-Type": "application/json",
    Origin: "https://www.youtube.com",
    "User-Agent": client.userAgent,
    "X-Youtube-Client-Name": String(client.id),
    "X-Youtube-Client-Version": client.version,
  };
  if (visitor) headers["X-Goog-Visitor-Id"] = visitor;

  const response = await fetch(PLAYER_ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({
      context: contextOf(client, visitor),
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
      cpn: randomId(16),
      playbackContext: playbackContextOf(client),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`${client.name} player request failed (${response.status})`);
  }

  const data = (await response.json()) as PlayerResponse;
  const status = data.playabilityStatus?.status ?? "unknown";
  const stream = status === "OK" ? bestAudioFormat(data) : null;
  return {
    client: clientId,
    status,
    reason: data.playabilityStatus?.reason,
    formats: data.streamingData?.adaptiveFormats?.length ?? 0,
    issuedVisitor: data.responseContext?.visitorData ?? "",
    stream,
  };
}

/** Whether the media host will actually serve the URL the player just issued. */
export async function probeStream(
  url: string,
  userAgent: string,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<{ ok: boolean; total: number | null }> {
  const response = await fetch(url, {
    headers: {
      Range: `bytes=0-${PROBE_BYTES - 1}`,
      "User-Agent": userAgent,
      "Accept-Encoding": "identity",
      Origin: "https://www.youtube.com",
      Referer: "https://www.youtube.com/",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const range = response.headers.get("content-range");
  const total = range ? Number(range.split("/")[1]) : Number(response.headers.get("content-length"));
  await response.body?.cancel().catch(() => {});
  return {
    ok: response.ok || response.status === 206,
    total: Number.isFinite(total) && total > 0 ? total : null,
  };
}

/**
 * Resolve one video. The visitor the caller passes is reused for the first round;
 * a refusal gets one more round with a fresh visitor, which is what recovers the
 * per-visitor bot check.
 */
export async function resolveAudioStream(
  videoId: string,
  options: {
    visitor?: string;
    timeoutMs?: number;
    probe?: boolean;
    rounds?: number;
  } = {},
): Promise<ResolveResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLAYER_TIMEOUT_MS;
  const attempts: string[] = [];
  const rounds = Math.min(options.rounds ?? ROUNDS.length, ROUNDS.length);
  let visitor = options.visitor ?? "";
  let issuedVisitor = "";

  for (let round = 0; round < rounds; round++) {
    if (round > 0) {
      // Prefer the visitor the refused response named: YouTube hands out a fresh
      // one in `responseContext` precisely so a retry can use it. After that, a
      // brand new visitor is the only thing left to vary.
      if (round === 1 && issuedVisitor) {
        visitor = issuedVisitor;
        issuedVisitor = "";
      } else {
        try {
          visitor = await fetchVisitor();
        } catch (err) {
          attempts.push(`visitor: ${readError(err)}`);
        }
      }
    } else if (!visitor) {
      try {
        visitor = await fetchVisitor();
      } catch (err) {
        attempts.push(`visitor: ${readError(err)}`);
      }
    }

    const clients = ROUNDS[round] ?? ROUNDS[ROUNDS.length - 1] ?? ["vision"];
    const asked = await Promise.allSettled(
      clients.map((clientId) => askPlayer(clientId, videoId, visitor, timeoutMs)),
    );

    for (const [index, result] of asked.entries()) {
      const clientId = clients[index] ?? "vision";
      if (result.status === "rejected") {
        attempts.push(`${clientId}: ${readError(result.reason)}`);
        continue;
      }

      const answer = result.value;
      attempts.push(
        `${clientId}: ${answer.status}${answer.reason ? ` (${answer.reason})` : ""}${answer.stream ? " +url" : ""}`,
      );
      if (answer.issuedVisitor) issuedVisitor = answer.issuedVisitor;
      if (!answer.stream) continue;

      const probe =
        options.probe === false
          ? { ok: true, total: answer.stream.contentLength }
          : await probeStream(answer.stream.url, CLIENTS[clientId].userAgent).catch(() => null);
      if (!probe?.ok) {
        attempts.push(`${clientId}: url refused by the media host`);
        continue;
      }

      return {
        stream: {
          ...answer.stream,
          userAgent: CLIENTS[clientId].userAgent,
          client: CLIENTS[clientId].name,
          contentLength: answer.stream.contentLength ?? probe.total,
        },
        visitor,
        attempts,
        ms: Date.now() - started,
      };
    }
  }

  throw new Error(`No playable audio for ${videoId}: ${attempts.slice(-6).join("; ")}`);
}
