import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const NATIVE_BIN = path.join(REPO_ROOT, "dist", "singbox-coexist");
const CLI_TS = path.join(REPO_ROOT, "src", "cli.ts");

describe("tsn native binary vs Node CLI parity", () => {
  it("produces identical detect and render output in native tsn binary and Node", () => {
    assert.ok(fs.existsSync(NATIVE_BIN), `native binary missing at ${NATIVE_BIN}; run npm run build first`);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "singbox-coexist-parity-"));
    try {
      const yamlPath = path.join(tmpDir, "coexist.yaml");
      const example = fs.readFileSync(path.join(REPO_ROOT, "coexist.yaml.example"), "utf8");
      fs.writeFileSync(yamlPath, example, "utf8");

      const nodeHelp = spawnSync(process.execPath, [CLI_TS, "--help"], { encoding: "utf8" });
      const binHelp = spawnSync(NATIVE_BIN, ["--help"], { encoding: "utf8" });
      assert.equal(nodeHelp.status, 0);
      assert.equal(binHelp.status, 0);
      assert.equal(binHelp.stdout, nodeHelp.stdout);

      const nodeDetect = spawnSync(process.execPath, [CLI_TS, "detect", "--config", yamlPath, "--profile", "office", "--json"], {
        encoding: "utf8",
      });
      const binDetect = spawnSync(NATIVE_BIN, ["detect", "--config", yamlPath, "--profile", "office", "--json"], {
        encoding: "utf8",
      });
      assert.equal(nodeDetect.status, 0, nodeDetect.stderr);
      assert.equal(binDetect.status, 0, binDetect.stderr);

      const nJson = JSON.parse(nodeDetect.stdout);
      const bJson = JSON.parse(binDetect.stdout);
      assert.equal(bJson.profile, "office");
      assert.equal(bJson.config_hash, nJson.config_hash);
      assert.equal(bJson.context_hash, nJson.context_hash);
      assert.deepEqual(bJson.resolved, nJson.resolved);

      const binRender = spawnSync(NATIVE_BIN, ["render", "--config", yamlPath, "--profile", "office", "--json"], {
        encoding: "utf8",
      });
      assert.equal(binRender.status, 0, binRender.stderr);
      const rJson = JSON.parse(binRender.stdout);
      assert.equal(rJson.ok, true);
      assert.equal(rJson.profile, "office");
      assert.ok(fs.existsSync(rJson.files.tun_config));
      assert.ok(fs.existsSync(rJson.files.state_file));
      assert.ok(fs.existsSync(rJson.files.blocked_ruleset));
      assert.ok(fs.existsSync(rJson.files.core_egress_sidecar));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
