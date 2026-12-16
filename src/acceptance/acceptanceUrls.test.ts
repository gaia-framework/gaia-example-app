import assert from "node:assert/strict";
import test from "node:test";
import { runPathId, stripTrailingSlash } from "./acceptanceUrls.js";

test("acceptance URLs retain the host, port and API prefix", () => {
  for (const base of ["http://127.0.0.1:3201/api/v1", "https://example.test/tenant//api/v1", ""]) {
    for (const count of [0, 1, 3, 100_000]) {
      assert.equal(stripTrailingSlash(base + "/".repeat(count)), base);
    }
  }
});

test("server IDs must remain a single opaque URL segment", () => {
  for (const id of ["01e01372-8d96-4013-8ef4-da3d58be475c", "run_1", "approval-2"]) {
    assert.equal(runPathId(id), id);
  }
  for (const invalid of ["", ".", "..", "../r", "%2e%2e", "a/b", "a\\b", "a?b", "a#b", "//example.test"]) {
    assert.throws(() => runPathId(invalid), /Expected a run or approval ID/);
  }
});
