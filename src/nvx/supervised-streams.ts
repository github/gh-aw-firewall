import type { Readable, Writable } from 'stream';

export async function pump(
  source: Readable | null,
  destination: (chunk: Buffer) => Promise<void>,
): Promise<void> {
  if (!source) return;
  for await (const chunk of source) {
    await destination(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
}

export function endStream(stream: Writable, contents: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once('error', reject);
    stream.end(contents, (error?: Error | null) => error ? reject(error) : resolve());
  });
}
