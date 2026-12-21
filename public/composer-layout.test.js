import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const app = await readFile(new URL("./app.js", import.meta.url), "utf8");
const start = app.indexOf("// Keep menus above the controls,");
assert.ok(start >= 0);
const layout = app.slice(start, app.indexOf("const state = {", start));

function fixture({ keyboard = false, hidden = false } = {}) {
  const values = new Map();
  const events = new Map();
  const viewportEvents = new Map();
  const geometry = { bottom: 700, controlsTop: 640, shellTop: 0 };
  let resized;
  const actions = { getBoundingClientRect: () => ({ top: geometry.controlsTop }) };
  const shell = { getBoundingClientRect: () => ({ top: geometry.shellTop }) };
  const composer = {
    style: { setProperty: (key, value) => values.set(key, parseFloat(value)) },
    querySelector: () => actions,
    closest: () => shell,
    getClientRects: () => hidden ? [] : [{}],
    getBoundingClientRect: () => ({ bottom: geometry.bottom }),
  };
  const viewport = {
    offsetTop: 0, height: keyboard ? 320 : 800,
    addEventListener: (name, handler) => viewportEvents.set(name, handler),
  };
  const window = {
    innerHeight: 800,
    visualViewport: viewport,
    addEventListener: (name, handler) => events.set(name, handler),
  };
  const context = vm.createContext({
    elements: { composer }, window,
    ResizeObserver: class {
      constructor(callback) { resized = callback; }
      observe() {}
    },
  });
  vm.runInContext(layout, context);
  return { values, geometry, window, viewport, events, viewportEvents, resize: () => resized() };
}

test("attachment growth does not move menus away from the control row", () => {
  const f = fixture();
  assert.equal(f.values.get("--composer-menu-bottom"), 66);
  f.geometry.controlsTop = 620;
  f.resize();
  assert.equal(f.values.get("--composer-menu-bottom"), 86);
  assert.equal(f.values.get("--composer-menu-max-height"), 606);
});

test("keyboard resizing and viewport panning keep the menu within the visible area", () => {
  const f = fixture();
  f.viewport.height = 320;
  f.viewportEvents.get("resize")();
  assert.equal(f.values.get("--composer-viewport-height"), 320);
  assert.equal(f.values.get("--composer-menu-bottom"), 388);
  assert.equal(f.values.get("--composer-menu-max-height"), 304);
  f.viewport.offsetTop = 180;
  f.viewportEvents.get("scroll")();
  assert.equal(f.values.get("--composer-menu-bottom"), 208);
  assert.equal(f.values.get("--composer-menu-max-height"), 304);
});

test("clipping at the conversation edge and absent visualViewport have safe bounds", () => {
  const f = fixture();
  f.geometry.shellTop = 60;
  delete f.window.visualViewport;
  f.events.get("resize")();
  assert.equal(f.values.get("--composer-viewport-height"), 800);
  assert.equal(f.values.get("--composer-menu-max-height"), 566);
  f.geometry.controlsTop = 0;
  f.resize();
  assert.equal(f.values.get("--composer-menu-max-height"), 0);
});

test("the hidden login view does not produce invalid menu coordinates", () => {
  const f = fixture({ hidden: true, keyboard: true });
  assert.equal(f.values.get("--composer-viewport-height"), 320);
  assert.equal(f.values.has("--composer-menu-bottom"), false);
});

