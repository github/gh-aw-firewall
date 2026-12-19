import type { IncomingMessage, ServerResponse } from 'http';

export function createRequestAbortController(req: IncomingMessage, res: ServerResponse): AbortController {
  const controller = new AbortController();
  req.once('aborted', () => controller.abort());
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller;
}

// Only failures return undefined; JSON null still needs broker validation.
export async function readBoundedJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  { maxBytes, abortOnOverflow }: { maxBytes: number; abortOnOverflow?: AbortController },
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      abortOnOverflow?.abort();
      res.writeHead(413, { Connection: 'close', 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
      return;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    if (res.destroyed) return;
    res.writeHead(400, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
  }
}
