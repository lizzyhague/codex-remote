import assert from "node:assert/strict";
import test from "node:test";
import { localize, t } from "./i18n.test-support.js";

import { deliveryPath, findDeliveryLinks, parseMarkdown, renderMarkdown, sanitizeHref, tokenizeInline } from "./markdown.js";

test("recognizes only local delivery URLs with a path parameter", () => {
  assert.equal(deliveryPath("/deliver?path=%2Fproject%2F%E4%B8%AD%E6%96%87.txt"), "/project/中文.txt");
  assert.equal(deliveryPath("/deliver?other=1&path=%2Fa%20b&extra=2"), "/a b");
  assert.equal(deliveryPath("/deliver?path="), "");
  for (const href of [null, "/deliver", "/deliver?other=1", "/deliver/?path=/a", "/view?path=/a",
    "https://example.com/deliver?path=/a", "//example.com/deliver?path=/a", "/deliver/../?path=/a"]) {
    assert.equal(deliveryPath(href), null);
  }
});

test("extracts delivery links through markdown blocks and inline nesting, excluding code and images", () => {
  const link = (name) => `[${name}](/deliver?path=%2F${name})`;
  const source = [link("paragraph"), `# ${link("heading")}`, `> ${link("quote")}`,
    `- ${link("list")}`, `**${link("strong")}** and *${link("emphasis")}*`,
    `| ${link("header")} | other |\n| --- | --- |\n| ${link("cell")} | text |`,
    `\`${link("inline-code")}\``, `\`\`\`\n${link("fenced-code")}\n\`\`\``,
    `![image](/deliver?path=%2Fimage)`, "[ordinary](/view?path=%2Fordinary)",
  ].join("\n\n");
  const names = ["paragraph", "heading", "quote", "list", "strong", "emphasis", "header", "cell"];
  assert.deepEqual(findDeliveryLinks(source), names.map((name) => ({
    href: `/deliver?path=%2F${name}`, path: `/${name}`,
  })));
});

test("parses common chat markdown including tables", () => {
  const blocks = parseMarkdown(`
# 标题

普通 **粗体** 和 \`代码\`。

- 第一项
- [ ] 任务列表仍是文字

> 引用

| 名称 | 状态 | 数量 |
| :--- | :---: | ---: |
| A | **完成** | 2 |

\`\`\`js
const value = "<safe>";
\`\`\`
`);

  assert.deepEqual(blocks.map((block) => block.type), [
    "heading",
    "paragraph",
    "list",
    "blockquote",
    "table",
    "code",
  ]);
  assert.deepEqual(blocks[4]?.alignments, ["left", "center", "right"]);
  assert.deepEqual(blocks[4]?.rows, [["A", "**完成**", "2"]]);
  assert.equal(blocks[2]?.items[1], "[ ] 任务列表仍是文字");
  assert.equal(blocks[5]?.text, 'const value = "<safe>";');
});

test("keeps html as text and rejects unsafe links", () => {
  const tokens = tokenizeInline('<script>alert(1)</script> ![图](https://example.com/a.png)');
  assert.equal(tokens[0]?.type, "text");
  assert.equal(tokens[0]?.text, "<script>alert(1)</script> ");
  assert.equal(tokens[1]?.type, "imageLink");
  assert.equal(sanitizeHref("javascript:alert(1)"), null);
  assert.equal(sanitizeHref("data:text/html,test"), null);
  assert.equal(sanitizeHref("\u0001javascript:alert(1)"), null);
  assert.equal(sanitizeHref("java\tscript:alert(1)"), null);
  assert.equal(sanitizeHref("//example.com"), null);
  assert.equal(sanitizeHref("https://example.com"), "https://example.com");
  assert.equal(sanitizeHref("/docs/page"), "/docs/page");
});

test("renders an icon copy button that copies the complete fenced code block", async () => {
  let copiedText = null;
  let resetFeedback = null;
  const ownerDocument = createRecordingDocument({
    async writeText(text) {
      copiedText = text;
    },
  }, (callback) => {
    resetFeedback = callback;
    return 1;
  });

  const root = renderMarkdown("```js\nconst first = 1;\nconst second = 2;\n```", ownerDocument);
  const wrapper = root.children[0];
  const button = wrapper.children[0];
  const code = wrapper.children[1].children[0];

  assert.equal(wrapper.className, "markdown-code-block");
  assert.equal(button.className, "markdown-code-copy");
  assert.equal(button.attributes["aria-label"], "复制代码");
  assert.equal(button.children[0].attributes.class, "markdown-code-copy-icon");
  assert.equal(button.children[0].children.length, 2);
  assert.equal(code.dataset.language, "js");
  await button.listeners.click();
  assert.equal(copiedText, "const first = 1;\nconst second = 2;");
  assert.equal(button.attributes["aria-label"], "已复制");
  assert.equal(button.children[0].children.length, 1);

  resetFeedback();
  assert.equal(button.attributes["aria-label"], "复制代码");
});

function createRecordingDocument(clipboard, setTimeout) {
  const createElement = (tagName) => ({
    tagName: tagName.toUpperCase(),
    attributes: {},
    children: [],
    className: "",
    dataset: {},
    style: {},
    listeners: {},
    textContent: "",
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = children;
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    querySelectorAll(selector) {
      const matches = [];
      const walk = (node) => {
        if (selector === `.${node.className}`) matches.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      for (const child of this.children) walk(child);
      return matches;
    },
    addEventListener(type, listener) {
      this.listeners[type] = listener;
    },
  });
  const ownerDocument = {
    defaultView: {
      navigator: { clipboard },
      clearTimeout() {},
      setTimeout,
    },
    createElement,
    createElementNS(_namespace, tagName) {
      return createElement(tagName);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: text };
    },
  };
  return ownerDocument;
}

test("replaces matching delivery links across blocks and nested formatting, preserving code and images", () => {
  const doc = createRecordingDocument({}, () => 1);
  const delivery = { path: "/example/report.txt", name: "report.txt", status: "failed", reason: "unavailable" };
  const link = "[report](/deliver?path=%2Fexample%2Freport.txt)";
  const source = [link, `# ${link}`, `> ${link}`, `- ${link}`, `**${link}**`, `*${link}*`,
    `| ${link} | other |\n| --- | --- |\n| ${link} | text |`,
    `\`${link}\``, `\`\`\`\n${link}\n\`\`\``, `![image](/deliver?path=%2Fexample%2Freport.txt)`,
    "[other](/deliver?path=%2Fother)",
  ].join("\n\n");
  const root = renderMarkdown(source, doc, [delivery]);
  assert.equal(root.querySelectorAll(".delivery-card").length, 8);
  assert.equal(root.querySelectorAll(".markdown-image-link").length, 1);
  assert.equal(root.querySelectorAll(".markdown-code-block").length, 1);
  for (const values of [[], [{ ...delivery, path: "/different" }]]) {
    const plain = renderMarkdown(link, doc, values);
    assert.equal(plain.querySelectorAll(".delivery-card").length, 0);
    assert.equal(plain.children[0].children[0].tagName, "A");
    assert.equal(plain.children[0].children[0].href, "/deliver?path=%2Fexample%2Freport.txt");
  }
});

test("active-turn delivery markers become non-clickable pending cards across markdown blocks", () => {
  const doc = createRecordingDocument({}, () => 1);
  const link = "[report](/deliver?path=%2Fexample%2F%E6%8A%A5%E5%91%8A.pdf)";
  const source = [link, `> ${link}`, `- ${link}`, `**${link}**`, `*${link}*`,
    `| file |\n| --- |\n| ${link} |`].join("\n\n");
  const root = renderMarkdown(source, doc, [], { pendingDeliveries: true });
  const cards = root.querySelectorAll(".delivery-card");
  assert.equal(cards.length, 6);
  for (const card of cards) {
    assert.equal(card.dataset.state, "pending");
    assert.equal(card.querySelectorAll(".delivery-name")[0].textContent, "报告.pdf");
    assert.equal(card.querySelectorAll(".delivery-download").length, 0);
  }
  const tags = (node) => [node.tagName, ...(node.children ?? []).flatMap(tags)];
  assert.equal(tags(root).includes("A"), false);
  const available = { path: "/example/报告.pdf", name: "报告.pdf", status: "available",
    attachmentId: "id", size: 10, expiresAtMs: Date.UTC(2030, 1, 1) };
  assert.equal(renderMarkdown(link, doc, [available], { pendingDeliveries: true })
    .querySelectorAll(".delivery-card")[0].dataset.state, "available");
  assert.equal(renderMarkdown("[label](/deliver?path=)", doc, [], { pendingDeliveries: true })
    .querySelectorAll(".delivery-name")[0].textContent, "label");
  assert.equal(renderMarkdown(link, doc).querySelectorAll(".delivery-card").length, 0);
  const code = renderMarkdown(`\`${link}\`\n\n\`\`\`\n${link}\n\`\`\`\n\n![image](/deliver?path=/example/a.pdf)`,
    doc, [], { pendingDeliveries: true });
  assert.equal(code.querySelectorAll(".delivery-card").length, 0);
});
