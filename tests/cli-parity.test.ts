import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const NATIVE_BIN = path.join(REPO_ROOT, "dist", process.platform === "win32" ? "singbox-coexist.exe" : "singbox-coexist");
const CLI_TS = path.join(REPO_ROOT, "src", "cli.ts");

function makeCrossPlatformFixture(): string {
  const example = fs.readFileSync(path.join(REPO_ROOT, "coexist.yaml.example"), "utf8");
  return example
    .replaceAll("uplink: auto", "uplink: en0")
    .replaceAll("system_dns: auto", "system_dns:\n    - 223.5.5.5");
}

describe("CLI detect/render & tsn native binary parity", () => {
  it("runs detect and render cleanly in Node and matches tsn native binary when built", () => {
    const hasNative = fs.existsSync(NATIVE_BIN);
    if (process.env.REQUIRE_NATIVE_PARITY === "1") {
      assert.ok(hasNative, `native binary missing at ${NATIVE_BIN}; run npm run build first`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "singbox-coexist-parity-"));
    try {
      const yamlPath = path.join(tmpDir, "coexist.yaml");
      fs.writeFileSync(yamlPath, makeCrossPlatformFixture(), "utf8");

      const nodeHelp = spawnSync(process.execPath, [CLI_TS, "--help"], { encoding: "utf8" });
      assert.equal(nodeHelp.status, 0, nodeHelp.stderr);
      assert.match(nodeHelp.stdout, /singbox-coexist v2/);

      const nodeDetect = spawnSync(
        process.execPath,
        [CLI_TS, "detect", "--config", yamlPath, "--profile", "office", "--json"],
        { encoding: "utf8" },
      );
      assert.equal(nodeDetect.status, 0, nodeDetect.stderr);
      const nJson = JSON.parse(nodeDetect.stdout);
      assert.equal(nJson.profile, "office");
      assert.equal(nJson.resolved.uplink_interface, "en0");
      assert.equal(nJson.resolved.geoip_cn_mode, "route");

      const nodeRender = spawnSync(
        process.execPath,
        [CLI_TS, "render", "--config", yamlPath, "--profile", "office", "--json"],
        { encoding: "utf8" },
      );
      assert.equal(nodeRender.status, 0, nodeRender.stderr);
      const nrJson = JSON.parse(nodeRender.stdout);
      assert.equal(nrJson.ok, true);
      assert.ok(fs.existsSync(nrJson.files.tun_config));
      assert.ok(fs.existsSync(nrJson.files.state_file));
      assert.ok(fs.existsSync(nrJson.files.blocked_ruleset));
      assert.ok(fs.existsSync(nrJson.files.core_egress_sidecar));

      if (hasNative) {
        const binHelp = spawnSync(NATIVE_BIN, ["--help"], { encoding: "utf8" });
        assert.equal(binHelp.status, 0, binHelp.stderr);
        assert.equal(binHelp.stdout, nodeHelp.stdout);

        const binDetect = spawnSync(
          NATIVE_BIN,
          ["detect", "--config", yamlPath, "--profile", "office", "--json"],
          { encoding: "utf8" },
        );
        assert.equal(binDetect.status, 0, binDetect.stderr);
        const bJson = JSON.parse(binDetect.stdout);
        assert.equal(bJson.profile, "office");
        assert.equal(bJson.config_hash, nJson.config_hash);
        assert.equal(bJson.context_hash, nJson.context_hash);
        assert.deepEqual(bJson.resolved, nJson.resolved);

        const binRender = spawnSync(
          NATIVE_BIN,
          ["render", "--config", yamlPath, "--profile", "office", "--json"],
          { encoding: "utf8" },
        );
        assert.equal(binRender.status, 0, binRender.stderr);
        const rJson = JSON.parse(binRender.stdout);
        assert.equal(rJson.ok, true);
        assert.equal(rJson.config_hash, nrJson.config_hash);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
