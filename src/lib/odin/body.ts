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
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > limit) throw new PayloadTooLargeError();
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return {};
  }
}
