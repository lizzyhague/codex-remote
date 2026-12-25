import type { DeliveryFailure, DeliveryResult } from "./prepare.ts";

export const DELIVERY_RESULTS_START = "[AI_REMOTE_DELIVERY_RESULTS_V1]";
export const DELIVERY_RESULTS_END = "[/AI_REMOTE_DELIVERY_RESULTS_V1]";

const FAILURE_REASONS: Record<DeliveryFailure, string> = {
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

/** Filenames are data: never allow them to introduce lines or platform tags. */
function quoted(value: string): string {
  return JSON.stringify(value).replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e")
    .replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
}

export function formatDeliveryResultsBlock(deliveries: readonly DeliveryResult[]): string {
  if (!deliveries.length) return "";
  const results = deliveries.map((delivery) => delivery.status === "available"
    ? `${quoted(delivery.name)}: delivered`
    : `${quoted(delivery.name)}: failed (${FAILURE_REASONS[delivery.reason]})`);
  return `${DELIVERY_RESULTS_START}\nDelivery results from your previous reply: ${results.join("; ")}\n${DELIVERY_RESULTS_END}`;
}

/** Recognize only one complete internal block, never a marker embedded in user prose. */
export function isDeliveryResultsBlock(text: string): boolean {
  return /^\[AI_REMOTE_DELIVERY_RESULTS_V1\]\r?\nDelivery results from your previous reply: [^\r\n]*\r?\n\[\/AI_REMOTE_DELIVERY_RESULTS_V1\]$/u.test(text);
}

/** Strip only complete internal blocks with the fixed single-line summary. */
export function stripDeliveryResultsBlock(text: string): string {
  const block = /^\[AI_REMOTE_DELIVERY_RESULTS_V1\]\r?\nDelivery results from your previous reply: [^\r\n]*\r?\n\[\/AI_REMOTE_DELIVERY_RESULTS_V1\](?:\r?\n|$)/mu;
  let remaining = text;
  let result = "";
  for (;;) {
    const match = block.exec(remaining);
    if (!match) return result + remaining;
    result = (result + remaining.slice(0, match.index)).replace(/(?:\r?\n)+$/u, "");
    remaining = remaining.slice(match.index + match[0].length).replace(/^(?:\r?\n)+/u, "");
    if (result.length > 0 && remaining.length > 0) result += "\n";
  }
}
