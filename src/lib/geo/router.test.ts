import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createLiveGeoRouter } from "./router.ts";
import { noteGeoEnv, resetGeoEnvForTests } from "./settings.ts";

describe("ODIN° live geo router", () => {
  it("never throws when the datasets cannot be read, even with routing forced on", async () => {
    // A directory where a dataset file should be: readFile fails with EISDIR, not ENOENT.
    const dataDir = mkdtempSync(path.join(tmpdir(), "odin-geo-"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(dataDir, "geoip.dat"));
    noteGeoEnv("on");
    try {
      const router = createLiveGeoRouter({
        dataDir,
        settingsPath: path.join(dataDir, "settings.json"),
        configPath: path.join(dataDir, "odin.json"),
      });
      assert.equal(await router.annotate("traffic to 203.0.113.9"), null);
    } finally {
      resetGeoEnvForTests();
    }
  });

  it("answers no note with routing off, without reading any file", async () => {
    resetGeoEnvForTests();
    const router = createLiveGeoRouter({ dataDir: path.join(tmpdir(), "odin-geo-missing"), env: "off" });
    assert.equal(await router.annotate("traffic to 203.0.113.9"), null);
  });
});
