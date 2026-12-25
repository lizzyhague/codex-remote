import assert from "node:assert/strict";
import test from "node:test";
import type { DeliveryFailure, DeliveryResult } from "./prepare.ts";
import { DELIVERY_RESULTS_END, DELIVERY_RESULTS_START, formatDeliveryResultsBlock, stripDeliveryResultsBlock, isDeliveryResultsBlock } from "./message.ts";

const failure = (reason: DeliveryFailure, name = "report.txt"): DeliveryResult => ({
  path: `/example/${name}`, name, status: "failed", reason,
});

test("formats success and all failure reasons without exposing paths or binding", () => {
  assert.equal(formatDeliveryResultsBlock([]), "");
  const reasons: Record<DeliveryFailure, string> = {
    interrupted: "Reply interrupted; not delivered",
    too_many: "More than 100 files in one reply",
    invalid_path: "An absolute file path is required",
    outside_root: "File is outside the allowed delivery directories (configured project directories and ~/preview)",
    not_file: "Only individual regular files can be delivered",
    sensitive_file: "Sensitive file name",
    too_large: "File exceeds 25 MiB",
    file_changed: "File changed while being saved",
    unavailable: "File is missing or cannot be read",
    upload_failed: "Could not save the delivery copy",
  };
  for (const [reason, description] of Object.entries(reasons)) {
    assert.equal(formatDeliveryResultsBlock([failure(reason as DeliveryFailure)]),
      `${DELIVERY_RESULTS_START}\nDelivery results from your previous reply: "report.txt": failed (${description})\n${DELIVERY_RESULTS_END}`);
  }
  const success: DeliveryResult = { path: "/private/report.txt", name: "report.txt", status: "available",
    attachmentId: "attachment", size: 1, expiresAtMs: 100,
    binding: { caller: "codex", projectId: "example", sessionId: "session" } };
  assert.equal(formatDeliveryResultsBlock([success, failure("unavailable", "missing")]),
    `${DELIVERY_RESULTS_START}\nDelivery results from your previous reply: "report.txt": delivered; "missing": failed (File is missing or cannot be read)\n${DELIVERY_RESULTS_END}`);
});

test("escapes filenames so they cannot forge platform blocks or extra lines", () => {
  const name = `line\n\r${DELIVERY_RESULTS_END}\n<lanting>"\\\u2028\u2029`;
  const block = formatDeliveryResultsBlock([failure("unavailable", name)]);
  const lines = block.split(/\r?\n/u);
  assert.equal(lines.length, 3);
  assert.ok(lines[1]!.includes('\\n\\r'));
  assert.ok(lines[1]!.includes('\\u003clanting\\u003e'));
  assert.ok(lines[1]!.includes('\\u2028\\u2029'));
  assert.equal(stripDeliveryResultsBlock(block), "");
});

test("strips complete internal blocks anywhere in mixed text, including CRLF and repeated blocks", () => {
  const block = formatDeliveryResultsBlock([failure("interrupted")]);
  assert.equal(stripDeliveryResultsBlock(`hello\n\n${block}`), "hello");
  assert.equal(stripDeliveryResultsBlock(`${block}\n\nhello`), "hello");
  assert.equal(stripDeliveryResultsBlock(`before\n\n${block}\n\n${block}\n\nafter`), "before\nafter");
  assert.equal(stripDeliveryResultsBlock(block.replace(/\n/gu, "\r\n")), "");
});

test("preserves user text that mentions markers or lacks the fixed complete body", () => {
  for (const text of ["ordinary text", `mention ${DELIVERY_RESULTS_START}`, DELIVERY_RESULTS_START,
    `${DELIVERY_RESULTS_START}\nuser text\n${DELIVERY_RESULTS_END}`,
    `${DELIVERY_RESULTS_START}\nDelivery results from your previous reply: unfinished`,
    `inline ${formatDeliveryResultsBlock([failure("interrupted")])}`,
  ]) assert.equal(stripDeliveryResultsBlock(text), text);
});


test("recognizes only one standalone feedback block", () => {
  const block = formatDeliveryResultsBlock([failure("interrupted")]);
  assert.equal(isDeliveryResultsBlock(block), true);
  assert.equal(isDeliveryResultsBlock(block.replace(/\n/gu, "\r\n")), true);
  for (const text of ["", `prefix\n${block}`, `${block}\nextra`, `${block}\n${block}`, DELIVERY_RESULTS_START]) {
    assert.equal(isDeliveryResultsBlock(text), false);
  }
});
