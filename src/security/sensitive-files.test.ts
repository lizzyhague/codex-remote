import assert from "node:assert/strict";
import test from "node:test";
import { hasSensitiveFileName } from "./sensitive-files.ts";

test("rejects sensitive names and directory segments case-insensitively on both path styles", () => {
  for (const name of [".env", ".ENV.local", ".env*", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
    "secret.pem", "secret.KEY", "secret.p12", "secret.pfx", ".netrc", ".credentials.json"]) {
    assert.equal(hasSensitiveFileName(`/example/${name}`), true, name);
    assert.equal(hasSensitiveFileName(`/example/${name}/report`), true, name);
    assert.equal(hasSensitiveFileName(`example\\${name}\\report`), true, name);
  }
  for (const name of ["report.txt", "public.json", "id_rsa.pub", "example.env", "key-notes.md"]) {
    assert.equal(hasSensitiveFileName(`/example/${name}`), false, name);
  }
});
