/** Largest request body the exercise API reads. Every schema here is a few hundred characters. */
export const MAX_BODY_BYTES = 16 * 1024;

export class PayloadTooLargeError extends Error {
  constructor() {
    super(`The request body is larger than ${MAX_BODY_BYTES} bytes.`);
  }
}

/**
 * Reads a JSON body up to MAX_BODY_BYTES. The declared length is checked first, then the
 * bytes actually read, so a missing or false Content-Length cannot get past the limit.
 * Malformed JSON gives an empty object, as before; the schema then refuses it.
 */
export async function readBoundedJson(request: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) throw new PayloadTooLargeError();
  const bytes = await readStreamCapped(request.body, limit);
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return {};
  }
}

/**
 * Reads a body stream and stops at `limit`. A chunked body with no Content-Length is cut off as
 * soon as it passes the limit, so it is never buffered whole first.
 */
async function readStreamCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
