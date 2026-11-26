import { Logger } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { raw } from 'express';
import { WEBHOOK_MAX_BODY_KB } from './adapters/webhook.adapter';

/** The route the public webhook lives under (`<prefix>/v1/reading-ingest/<source code>`). */
export const INGEST_ROUTE = 'reading-ingest';

/** The largest body the server will ever buffer for a webhook, whatever a source allows for itself (the adapter's own cap is lower or equal). */
export const INGEST_MAX_BODY_BYTES = WEBHOOK_MAX_BODY_KB * 1024;

/** The most bytes the reader holds at once across all the deliveries it is reading: a flood of large bodies can slow the endpoint (answered 503) but not exhaust memory. */
export const INGEST_BUFFER_BUDGET_BYTES = 64 * 1024 * 1024;

export interface IngestBodyOptions {
  /** The hard ceiling for any delivery (default: the largest body a webhook source may ever allow). */
  maxBytes?: number;
  /** The body size the source with this code accepts, or null when the request would be refused anyway (no such source, not a push source) — then nothing is read.
   *  Without it every code is read up to the hard ceiling. */
  limitFor?: (code: string) => Promise<number | null>;
  /** Bytes the reader may hold at once (default 64 MB). */
  budgetBytes?: number;
}

const logger = new Logger('ReadingIngest');

/** Leaves the request unread and marks its body as handled, so no later parser reads it either: the controller sees no bytes and refuses it like any unsigned request. */
function leaveUnread(req: Request): void {
  req.body = Buffer.alloc(0);
  (req as Request & { _body?: boolean })._body = true;
}

/**
 * Reads the body of a webhook delivery as RAW BYTES, whatever its content type.
 *
 * Why this exists: the signature is an HMAC over the exact bytes the sender signed, and the application-wide JSON parser (a) keeps those bytes only for JSON /
 * form bodies, so a CSV or XML delivery would arrive without any, and (b) refuses anything over 100 KB — too small for a batch of readings. This reader is mounted
 * on the webhook path only (before the global parsers, which then see the body as already read and leave it alone); every other route keeps the usual limits.
 *
 * The endpoint is public, so what it buffers BEFORE the sender has proved itself is kept small and bounded:
 *  - a request that presents no signature is not read at all;
 *  - a body is read only for a source that exists and takes pushes, and only up to the size that source allows (`limitFor`) — never the 5 MB ceiling just because
 *    a header was present; a body over that size is not read, and neither is one for an unknown code;
 *  - what is read at any moment is bounded by a global budget (a flood is answered 503 + Retry-After, which is the same for every code);
 *  - everything that is NOT read — unsigned, unknown code, too large — reaches the controller with no bytes and gets the SAME refusal as a wrong signature, so
 *    the endpoint tells an outsider nothing about which sources exist or how large they allow bodies to be. The server log says what happened.
 */
export function readingIngestBodyReader(options: IngestBodyOptions = {}): RequestHandler {
  const hardMax = options.maxBytes ?? INGEST_MAX_BODY_BYTES;
  const budget = options.budgetBytes ?? INGEST_BUFFER_BUDGET_BYTES;
  const readers = new Map<number, RequestHandler>();
  const readerFor = (limit: number): RequestHandler => {
    let reader = readers.get(limit);
    if (!reader) {
      reader = raw({ type: () => true, limit });
      readers.set(limit, reader);
    }
    return reader;
  };
  let held = 0;

  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || typeof req.headers['x-signature'] !== 'string') return next();
    try {
      const code = req.path.split('/').filter(Boolean)[0] ?? '';
      const header = req.headers['content-length'];
      const declared = header === undefined ? null : Number(header);
      const sized = declared !== null && Number.isFinite(declared) && declared >= 0;

      if (sized && declared > hardMax) {
        logger.warn(`A delivery for "${code.slice(0, 50)}" declared ${declared} bytes, over the ${hardMax} the server ever reads: it was not read.`);
        leaveUnread(req);
        return next();
      }

      // reserve what this request may hold BEFORE anything else is decided, so the busy answer is the same whatever the code is
      const reserve = sized ? declared : hardMax;
      if (held + reserve > budget) {
        res.setHeader('Retry-After', '5');
        res.status(503).json({ statusCode: 503, message: 'The server is receiving other deliveries right now. Try again shortly.' });
        return;
      }
      held += reserve;
      let released = false;
      const release = (): void => {
        if (!released) {
          released = true;
          held -= reserve;
        }
      };
      res.once('close', release);

      let limit: number | null = hardMax;
      if (options.limitFor) {
        try {
          limit = await options.limitFor(code);
        } catch {
          limit = null; // the database is not answering: nothing can be verified either
        }
      }
      if (limit === null) {
        release();
        leaveUnread(req);
        return next();
      }
      limit = Math.min(limit, hardMax);
      if (sized && declared > limit) {
        logger.warn(`A delivery for "${code.slice(0, 50)}" declared ${declared} bytes, over the ${limit} its source accepts: it was not read.`);
        release();
        leaveUnread(req);
        return next();
      }
      readerFor(limit)(req, res, (err?: unknown) => {
        if (err) {
          // too large without a declared length (chunked), or the connection broke: the body is not usable — the controller refuses it, the log says why
          logger.warn(`A delivery for "${code.slice(0, 50)}" could not be read: ${(err as { type?: string; message?: string }).type ?? (err as Error).message ?? 'error'}.`);
          release();
          leaveUnread(req);
        }
        next();
      });
    } catch (err) {
      next(err);
    }
  };
}

/** The raw bytes of a delivery: read by the reader above; for a JSON body that reached the application parser instead, the bytes it kept; otherwise nothing. */
export function rawBodyOf(req: Request & { rawBody?: Buffer }): Buffer {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  return Buffer.alloc(0);
}

/** A request's headers as plain lower-case strings (an array-valued header keeps its first value). */
export function plainHeaders(req: Request): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) out[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return out;
}
