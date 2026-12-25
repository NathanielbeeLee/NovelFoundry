import { gzipSync } from "node:zlib";
import type { NextFunction, Request, Response } from "express";

const MIN_GZIP_BYTES = 1024;
const GZIP_LEVEL = 6;

function clientAcceptsGzip(req: Request): boolean {
  const acceptEncoding = req.headers["accept-encoding"];
  if (typeof acceptEncoding !== "string") {
    return false;
  }
  return /\bgzip\b/i.test(acceptEncoding);
}

function isSseOrNoTransform(req: Request, res: Response): boolean {
  const reqAccept = req.headers.accept;
  if (typeof reqAccept === "string" && reqAccept.toLowerCase().includes("text/event-stream")) {
    return true;
  }
  const contentType = String(res.getHeader("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    return true;
  }
  const cacheControl = String(res.getHeader("Cache-Control") ?? "").toLowerCase();
  if (cacheControl.includes("no-transform")) {
    return true;
  }
  if (res.getHeader("Content-Encoding")) {
    return true;
  }
  return false;
}

/**
 * Non-buffering JSON gzip middleware:
 * - Compresses buffered JSON payloads >= 1024 bytes when client accepts gzip.
 * - Never wraps `res.write` or touches `text/event-stream` SSE responses, so
 *   streaming chapter output and live telemetry remain strictly unbuffered.
 */
export function nonBufferingJsonCompression(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.method === "HEAD" || !clientAcceptsGzip(req) || isSseOrNoTransform(req, res)) {
    next();
    return;
  }

  const originalJson = res.json.bind(res);
  res.json = ((body?: unknown) => {
    if (res.headersSent || isSseOrNoTransform(req, res)) {
      return originalJson(body);
    }
    const serialized = JSON.stringify(body);
    if (typeof serialized !== "string") {
      return originalJson(body);
    }
    const rawBuffer = Buffer.from(serialized, "utf8");
    if (rawBuffer.byteLength < MIN_GZIP_BYTES) {
      return originalJson(body);
    }
    const compressed = gzipSync(rawBuffer, { level: GZIP_LEVEL });
    if (compressed.byteLength >= rawBuffer.byteLength) {
      return originalJson(body);
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Encoding", "gzip");
    res.vary("Accept-Encoding");
    res.setHeader("Content-Length", String(compressed.byteLength));
    res.end(compressed);
    return res;
  }) as Response["json"];

  next();
}
