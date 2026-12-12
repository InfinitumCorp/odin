// Ambient typing for crypto.argon2Sync, added to node:crypto in Node.js 22
// but typed in @types/node >= 24. This repository pins @types/node ^22, while
// the vendored inf512-v1 library calls argon2Sync from its node entrypoint.
// Keeping this shim out of third_party/ leaves the vendored sources unmodified.
//
// Only the option fields the vendored library passes are spelled out; anything
// else keeps TypeScript permissive rather than widening the surface silently.
declare module "node:crypto" {
  function argon2Sync(
    algorithm: string,
    options: {
      message: NodeJS.TypedArray | DataView;
      nonce: NodeJS.TypedArray | DataView;
      secret?: NodeJS.TypedArray | DataView;
      parallelism?: number;
      tagLength?: number | null;
      memory?: number;
      passes?: number;
    },
  ): Buffer;
}
