import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseYaml, stringifyYaml } from "../src/yaml.ts";

describe("yaml parser and serializer", () => {
  it("parses nested mappings, sequences, scalars, and comments", () => {
    const doc = `
# Top comment
version: 2
singbox:
  tun_bin: /opt/homebrew/bin/sing-box # inline comment
  geoip_cn_path: ""
tun:
  mtu: 9000
  strict: false
  enabled: true
  empty_list: []
  inline_list: [a, "b # c", 'd''e']
  blocked_domains:
    - douyin.com
    - bilibili.com
profiles:
  - name: office
    match:
      gateway_cidrs:
        - 172.17.32.0/22
      atrust: any
    tun:
      geoip_cn_mode: route
      ipv6: ""
  - name: home
    match:
      gateway_cidrs: [192.168.1.0/24]
`;
    const parsed = parseYaml(doc) as Record<string, any>;
    assert.equal(parsed.version, 2);
    assert.equal(parsed.singbox.tun_bin, "/opt/homebrew/bin/sing-box");
    assert.equal(parsed.singbox.geoip_cn_path, "");
    assert.equal(parsed.tun.mtu, 9000);
    assert.equal(parsed.tun.strict, false);
    assert.equal(parsed.tun.enabled, true);
    assert.deepEqual(parsed.tun.empty_list, []);
    assert.deepEqual(parsed.tun.inline_list, ["a", "b # c", "d'e"]);
    assert.deepEqual(parsed.tun.blocked_domains, ["douyin.com", "bilibili.com"]);
    assert.equal(parsed.profiles.length, 2);
    assert.equal(parsed.profiles[0].name, "office");
    assert.deepEqual(parsed.profiles[0].match.gateway_cidrs, ["172.17.32.0/22"]);
    assert.equal(parsed.profiles[0].tun.geoip_cn_mode, "route");
    assert.equal(parsed.profiles[0].tun.ipv6, "");
    assert.deepEqual(parsed.profiles[1].match.gateway_cidrs, ["192.168.1.0/24"]);
  });

  it("supports block scalars and round-trips via stringifyYaml", () => {
    const input = {
      version: 2,
      name: "demo: value",
      items: ["one", "two"],
      nested: { flag: true, count: 3, empty: [] },
    };
    const yaml = stringifyYaml(input);
    const roundTrip = parseYaml(yaml);
    assert.deepEqual(roundTrip, input);

    const block = parseYaml("note: |\n  line 1\n  line 2\n") as Record<string, unknown>;
    assert.equal(block.note, "line 1\nline 2");
  });

  it("rejects tab indentation with line number", () => {
    assert.throws(() => parseYaml("a:\n\tb: 1\n"), /line 2.*tabs/i);
  });
});
