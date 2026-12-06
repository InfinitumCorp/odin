# inf512-v1 — vendored build notes

The `.ts` files here are byte-identical to upstream `InfinitumCorp/infinitum-crypto`
at commit `6d7b7751354059ee594cf3635e9cdf07780da371` (see `../UPSTREAM.md`).

The `.js` files are the compiled output of those exact sources:

```bash
npx tsc --outDir <tmp> --rootDir third_party/inf512-v1 \
  --target ES2022 --module NodeNext --moduleResolution NodeNext \
  --strict --skipLibCheck --declaration false --types node --lib ES2022,DOM \
  third_party/inf512-v1/src/index.ts
```

They exist because odin runs TypeScript directly through
`node --experimental-strip-types`, which resolves `./format.js` specifiers
literally. Import from this package via the compiled JS:

```ts
import { sealGcm, openGcm, infoString, randomMaster } from "../../third_party/inf512-v1/src/index.js";
```

`web.ts` is not compiled or imported by odin today; it stays vendored for parity
testing and future Worker-side use.
