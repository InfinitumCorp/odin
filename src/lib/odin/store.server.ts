import { createLiveGeoRouter } from "../geo/router.ts";
import { createOdin, type OdinService } from "./service.ts";
import { parseLedgerSeed } from "./firmament/keys.ts";
import { EonSource, type EonEnv } from "./eon.ts";

let booting: Promise<OdinService> | null = null;

/** Worker bindings the ODIN° ledger reads at first start. */
export interface LedgerEnv {
  /** Optional base64 seed (at least 32 bytes) for stable ledger signers. A secret, never committed. */
  ODIN_LEDGER_SEED?: string;
}

/**
 * One exercise service per isolate. The first call reads the ledger seed from the Worker env;
 * a configuration error is not cached, so the next request tries again after a fix.
 */
export function getOdin(env?: LedgerEnv): Promise<OdinService> {
  if (!booting) {
    booting = (async () =>
      createOdin({ geo: createLiveGeoRouter(), signerSeed: parseLedgerSeed(env?.ODIN_LEDGER_SEED) }))().catch(
      (error: unknown) => {
        booting = null;
        throw error;
      },
    );
  }
  return booting;
}

let eon: EonSource | null = null;

/** One E(O)N™ source per isolate. Reads Worker env when given, else process.env. */
export function getEon(env?: EonEnv): EonSource {
  if (!eon) eon = new EonSource(env ? { env } : {});
  return eon;
}
