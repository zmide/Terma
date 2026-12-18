"use strict";
const assert = require("node:assert/strict");
const {loadFrontendService} = require("./frontend-service-test-helper");
const windowHost = new EventTarget();
const listeners = new Map();
class Element {
  closest() { return this; }
  getAttribute() { return "test-click"; }
  dataset = {};
}
const documentHost = {
  documentElement:{contains:() => true},
  addEventListener(type, listener) { listeners.set(type, listener); },
  removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type); }
};
const {installEventRegistry} = loadFrontendService("frontend/src/shared/actions/event-registry.ts",
  {window:windowHost, document:documentHost, Element, CustomEvent:class extends Event {}});
const registry = installEventRegistry({unregistered() { throw Error("Missing action"); }, error(error) { throw error; }});
let clicks = 0;
registry.register("test-click", () => { clicks++; });
const click = () => listeners.get("click")?.({target:new Element()});
click();
windowHost.dispatchEvent(new Event("beforeunload"));
click();
assert.equal(clicks, 2, "Canceled WebView navigation must leave delegated input alive");
windowHost.dispatchEvent(new Event("pagehide"));
assert.equal(listeners.size, 0);
windowHost.dispatchEvent(new Event("pageshow"));
windowHost.dispatchEvent(new Event("pageshow"));
click();
assert.equal(clicks, 3, "Returning from the page cache must rebind once");
assert.equal(listeners.size, 13);
const {onPageExit} = loadFrontendService("frontend/src/shared/page-lifecycle.ts");
let disposed = 0;
onPageExit(() => disposed++, windowHost);
windowHost.dispatchEvent(new Event("beforeunload"));
assert.equal(disposed, 0);
const cached = new Event("pagehide");
Object.defineProperty(cached, "persisted", {value:true});
windowHost.dispatchEvent(cached);
assert.equal(disposed, 0, "Cached pages must retain their panel and feature owners");
windowHost.dispatchEvent(new Event("pagehide"));
windowHost.dispatchEvent(new Event("pagehide"));
assert.equal(disposed, 1, "A committed exit disposes features exactly once");
console.log("PASS delegated input survives canceled navigation and restores once after a committed page exit");
