const t = (key, params) => globalThis.codexRemoteI18n ? globalThis.codexRemoteI18n.t(key, params) : key;

const relabelers = new WeakMap();

/** Refresh existing cards without replacing their download controls or in-flight requests. */
export function relabelDeliveryCards(root) {
  if (root?.matches?.(".delivery-card")) relabelers.get(root)?.();
  for (const card of root?.querySelectorAll?.(".delivery-card") ?? []) relabelers.get(card)?.();
}

export function formatDeliverySize(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

export function renderDeliveryCard(delivery, ownerDocument = document, options = {}) {
  const now = options.now ?? (() => Date.now());
  const request = options.fetch ?? ((...args) => globalThis.fetch(...args));
  const card = ownerDocument.createElement("span");
  card.className = "delivery-card";
  const badge = ownerDocument.createElement("span");
  badge.className = "delivery-type";
  badge.setAttribute("aria-hidden", "true");
  const name = String(delivery.name ?? "");
  const extension = /\.([^.]+)$/.exec(name)?.[1];
  badge.textContent = extension ? extension.toUpperCase().slice(0, 4) : "FILE";
  const details = ownerDocument.createElement("span");
  details.className = "delivery-details";
  const filename = ownerDocument.createElement("span");
  filename.className = "delivery-name";
  filename.textContent = name;
  filename.title = name;
  const metadata = ownerDocument.createElement("span");
  metadata.className = "delivery-meta";
  const directory = ownerDocument.createElement("span");
  directory.className = "delivery-directory";
  directory.textContent = delivery.directory ?? "";
  const detailRows = delivery.directory ? [filename, directory, metadata] : [filename, metadata];
  details.append(...detailRows);
  card.append(badge, details);

  let button = null;
  let feedback = null;
  let downloadFailed = false;
  function relabel() {
    if (card.dataset.state === "pending") metadata.textContent = t("delivery.preparing");
    else if (card.dataset.state === "expired") metadata.textContent = t("delivery.expired");
    else if (card.dataset.state === "failed") metadata.textContent = t(`delivery.failure.${delivery.reason}`);
    else {
      const locale = globalThis.codexRemoteI18n?.language() === "zh" ? "zh-CN" : "en";
      const date = new Date(delivery.expiresAtMs).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
      metadata.textContent = `${formatDeliverySize(delivery.size)} · ${t("delivery.until", { date })}`;
      button.textContent = t("delivery.download");
      button.setAttribute("aria-label", t("delivery.downloadFile", { name }));
      feedback.textContent = downloadFailed ? t("delivery.downloadFailed") : "";
    }
  }
  relabelers.set(card, relabel);

  function expire() {
    card.dataset.state = "expired";
    details.replaceChildren(...detailRows);
    card.replaceChildren(badge, details);
    relabel();
  }

  if (delivery.status === "pending") {
    card.dataset.state = "pending";
    relabel();
    return card;
  }
  if (delivery.status === "failed") {
    card.dataset.state = "failed";
    badge.textContent = "!";
    relabel();
    return card;
  }
  if (now() >= delivery.expiresAtMs) {
    expire();
    return card;
  }
  card.dataset.state = "available";
  button = ownerDocument.createElement("button");
  button.className = "delivery-download";
  button.type = "button";
  feedback = ownerDocument.createElement("span");
  feedback.className = "delivery-feedback";
  feedback.setAttribute("role", "status");
  details.append(feedback);
  relabel();
  const url = `/deliveries/${encodeURIComponent(delivery.attachmentId)}`;
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    if (now() >= delivery.expiresAtMs) { expire(); return; }
    button.disabled = true;
    downloadFailed = false;
    feedback.textContent = "";
    try {
      const response = await request(url, { method: "HEAD", cache: "no-store", credentials: "same-origin" });
      if (response.status === 410 || response.status === 404) { expire(); return; }
      if (response.status !== 200) throw new Error("Download unavailable");
      if (now() >= delivery.expiresAtMs) { expire(); return; }
      const link = ownerDocument.createElement("a");
      link.href = url;
      link.download = name;
      link.hidden = true;
      ownerDocument.body.append(link);
      link.click();
      link.remove();
    } catch {
      downloadFailed = true;
      relabel();
    } finally {
      button.disabled = false;
    }
  });
  card.append(button);
  return card;
}
