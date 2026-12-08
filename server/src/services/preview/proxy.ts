import type { IncomingMessage, ServerResponse } from "http";
import { getAudioStream, invalidateAudioStream, type AudioStream } from "./index";

// 11-char YouTube ids only — also prevents this from becoming an open proxy.
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/**
 * The stream host serves a bounded range at full speed but trickles or drops a
 * long open connection. So the body is asked for in one-mebibyte ranges, each
 * read has a stall deadline, and a range that breaks is asked for again from the
 * byte it stopped at. That is the same shape as Sonora's ytmusic-rs engine.
 */
const CHUNK_BYTES = 1024 * 1024;
const STALL_MS = 12_000;
const RETRIES = 3;

export function isValidVideoId(videoId: string): boolean {
  return VIDEO_ID_PATTERN.test(videoId);
}

type ParsedRange = { start: number; end: number | null };
type RangeResult = ParsedRange | "invalid" | null;

function parseRange(header: string | undefined): RangeResult {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";

  const [, rawStart = "", rawEnd = ""] = match;
  if (!rawStart && !rawEnd) return "invalid";

  if (!rawStart) {
    // A suffix range needs the file size; let the caller satisfy it from the
    // resolved length rather than guessing here.
    const length = Number(rawEnd);
    return Number.isFinite(length) && length > 0 ? { start: -length, end: null } : "invalid";
  }

  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : null;
  if (!Number.isFinite(start) || start < 0) return "invalid";
  if (end !== null && (!Number.isFinite(end) || end < start)) return "invalid";
  return { start, end };
}

function upstreamHeaders(stream: AudioStream, start: number, end: number): Record<string, string> {
  return {
    Range: `bytes=${start}-${end}`,
    "User-Agent": stream.userAgent,
    "Accept-Encoding": "identity",
    Origin: "https://www.youtube.com",
    Referer: "https://www.youtube.com/",
  };
}

async function fetchRange(
  stream: AudioStream,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(stream.url, { headers: upstreamHeaders(stream, start, end), signal });
}

function totalOf(response: Response): number | null {
  const range = response.headers.get("content-range");
  if (range) {
    const total = Number(range.split("/")[1]);
    if (Number.isFinite(total) && total > 0) return total;
  }
  const length = Number(response.headers.get("content-length"));
  return Number.isFinite(length) && length > 0 ? length : null;
}

/** True for the refusals that mean "this URL is dead", not "try again". */
function isRefusal(status: number): boolean {
  return status === 401 || status === 403 || status === 410 || status === 416;
}

type WriteResult = "written" | "closed";

/** Writes one chunk, waiting for drain so a slow client cannot buffer a track. */
async function writeChunk(res: ServerResponse, req: IncomingMessage, chunk: Uint8Array): Promise<WriteResult> {
  if (res.destroyed || req.destroyed) return "closed";
  if (res.write(chunk)) return "written";

  return new Promise<WriteResult>((resolve) => {
    const settle = (result: WriteResult) => {
      res.off("drain", onDrain);
      req.off("close", onClose);
      resolve(result);
    };
    const onDrain = () => settle("written");
    const onClose = () => settle("closed");
    res.once("drain", onDrain);
    req.once("close", onClose);
  });
}

type ChunkRead = { done: boolean; value?: Uint8Array };

async function readWithStall(
  reader: { read(): Promise<ChunkRead> },
  controller: AbortController,
): Promise<ChunkRead> {
  const { promise, resolve, reject } = Promise.withResolvers<ChunkRead>();
  const timer = setTimeout(() => {
    controller.abort();
    reject(new Error("upstream stalled"));
  }, STALL_MS);

  reader.read().then(
    (result) => {
      clearTimeout(timer);
      resolve(result);
    },
    (err: unknown) => {
      clearTimeout(timer);
      reject(err);
    },
  );

  return promise;
}

/**
 * Streams a resolved audio URL through this origin.
 *
 * The signed googlevideo URL is bound to the resolver's IP, so the browser
 * cannot fetch it directly (it 403s from any other IP and sends no CORS header).
 * Streaming it through our own origin fixes both: same-origin for the browser,
 * server IP for the upstream.
 */
export async function proxyAudioStream(
  videoId: string,
  req: IncomingMessage,
  res: ServerResponse,
  options: { fresh?: boolean } = {},
): Promise<void> {
  const parsed = parseRange(req.headers.range);
  if (parsed === "invalid") {
    res.writeHead(416, { "Content-Range": "bytes */*", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid range" }));
    return;
  }

  let stream = await getAudioStream(videoId, options.fresh);
  let total = stream.contentLength;
  const range = parsed;
  const start = range ? (range.start < 0 ? Math.max(0, (total ?? 0) + range.start) : range.start) : 0;
  const requestedEnd = range?.end ?? null;
  const end = requestedEnd !== null ? (total !== null ? Math.min(requestedEnd, total - 1) : requestedEnd) : null;

  if (total !== null && start >= total) {
    res.writeHead(416, { "Content-Range": `bytes */${total}`, "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Range not satisfiable" }));
    return;
  }

  const sendSatisfied = () => {
    const length = end !== null && total !== null ? end - start + 1 : total !== null ? total - start : undefined;
    const headers: Record<string, string> = {
      "Content-Type": stream.mimeType.split(";")[0] ?? "audio/webm",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    };
    if (length !== undefined) headers["Content-Length"] = String(length);
    if (range) {
      const rangeEnd = end !== null ? end : total !== null ? total - 1 : 0;
      headers["Content-Range"] = total !== null ? `bytes ${start}-${rangeEnd}/${total}` : `bytes ${start}-${rangeEnd}/*`;
      res.writeHead(206, headers);
    } else {
      res.writeHead(200, headers);
    }
  };

  if (req.method === "HEAD") {
    sendSatisfied();
    res.end();
    return;
  }

  let headersSent = false;
  let pos = start;
  let failures = 0;
  let refreshedAt = Number.NaN;
  let active: AbortController | null = null;

  const onClientClose = () => {
    active?.abort();
  };
  req.on("close", onClientClose);

  const sendHeaders = (first: Response) => {
    if (headersSent) return;
    const length = end !== null && total !== null ? end - start + 1 : total !== null ? total - start : undefined;
    const headers: Record<string, string> = {
      "Content-Type": stream.mimeType.split(";")[0] ?? "audio/webm",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
    };
    if (length !== undefined) headers["Content-Length"] = String(length);
    if (range) {
      const rangeEnd = end !== null ? end : total !== null ? total - 1 : 0;
      headers["Content-Range"] = total !== null ? `bytes ${start}-${rangeEnd}/${total}` : `bytes ${start}-${rangeEnd}/*`;
      res.writeHead(206, headers);
    } else {
      // A client that sent no Range gets a normal 200 even though the upstream
      // request that primed the headers was itself a bounded range.
      res.writeHead(200, headers);
    }
    headersSent = true;
  };

  try {
    while (end === null || pos <= end) {
      if (req.destroyed || res.destroyed) break;
      if (total !== null && pos >= total) break;

      const chunkEnd =
        end !== null
          ? Math.min(pos + CHUNK_BYTES - 1, end)
          : total !== null
            ? Math.min(pos + CHUNK_BYTES - 1, total - 1)
            : pos + CHUNK_BYTES - 1;

      const controller = new AbortController();
      active = controller;
      let response: Response;
      try {
        response = await fetchRange(stream, pos, chunkEnd, controller.signal);
      } catch (err) {
        active = null;
        failures += 1;
        if (failures > RETRIES) throw err;
        await Bun.sleep(150 * failures);
        continue;
      }

      if (isRefusal(response.status)) {
        active = null;
        await response.body?.cancel().catch(() => {});
        if (refreshedAt === pos) throw new Error(`Upstream refused the stream (${response.status})`);
        refreshedAt = pos;
        invalidateAudioStream(videoId);
        stream = await getAudioStream(videoId, true);
        total = stream.contentLength ?? total;
        continue;
      }

      if (!response.ok && response.status !== 206) {
        active = null;
        await response.body?.cancel().catch(() => {});
        failures += 1;
        if (failures > RETRIES) throw new Error(`Upstream audio request failed (${response.status})`);
        await Bun.sleep(150 * failures);
        continue;
      }

      total = totalOf(response) ?? total;

      // The browser asked with a suffix range; now that the size is known, turn
      // it into an absolute one before the first byte goes out.
      if (range && range.start < 0 && !headersSent) {
        pos = Math.max(0, (total ?? 0) + range.start);
      }

      if (!response.body) {
        active = null;
        break;
      }

      const reader = response.body.getReader();
      let moved = false;
      try {
        while (true) {
          const { done, value } = await readWithStall(reader, controller);
          if (done || !value) break;
          if (end !== null && pos > end) break;
          // Headers go out with the first real byte. A chunk that stalls before
          // that can still be retried, because nothing has been committed yet.
          if (!headersSent) sendHeaders(response);
          const result = await writeChunk(res, req, value);
          if (result === "closed") {
            await reader.cancel().catch(() => {});
            return;
          }
          pos += value.length;
          moved = true;
          if (end !== null && pos > end) break;
          if (total !== null && pos >= total) break;
        }
      } catch (err) {
        await reader.cancel().catch(() => {});
        failures += 1;
        if (failures > RETRIES) throw err;
        if (req.destroyed || res.destroyed) return;
        await Bun.sleep(150 * failures);
        continue;
      } finally {
        active = null;
      }

      failures = moved ? 0 : failures + 1;
      if (failures > RETRIES) throw new Error("The stream stopped responding");

      // A complete chunk moves on; a short one asks again from where it stopped.
      if (!moved && pos === start) break;
    }

    if (!headersSent) {
      // No bytes were available at all.
      throw new Error("The stream produced no audio");
    }
    if (!res.writableEnded) res.end();
  } catch (err) {
    if (!headersSent) {
      throw err;
    }
    if (!res.writableEnded) res.end();
  } finally {
    req.off("close", onClientClose);
    active?.abort();
  }
}
