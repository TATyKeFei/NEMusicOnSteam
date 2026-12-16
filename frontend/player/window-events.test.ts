import assert from "node:assert/strict";
import { it } from "node:test";
import { PlayerWindowEvents } from "./window-events.ts";

function desktop() {
  return Object.assign(new EventTarget(), { document: Object.assign(new EventTarget(), { hidden: false }) });
}

it("moves resize and visibility listeners across Steam windows and detaches on shutdown", () => {
  const first = desktop(), second = desktop();
  const calls: string[] = [];
  const events = new PlayerWindowEvents(() => calls.push("resize"), () => calls.push("visibility"));
  events.bind(first);
  events.bind(second);
  events.bind(second);
  for (const win of [first, second]) {
    win.dispatchEvent(new Event("resize"));
    win.document.dispatchEvent(new Event("visibilitychange"));
  }
  assert.deepEqual(calls, ["resize", "visibility"]);
  events.unbind();
  events.unbind();
  second.dispatchEvent(new Event("resize"));
  second.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(calls.length, 2);
});

it("rebinds visibility when the desktop keeps its window but replaces its document", () => {
  const win = desktop();
  const previous = win.document;
  const visibility: boolean[] = [];
  const events = new PlayerWindowEvents(() => {}, () => visibility.push(events.hidden));
  events.bind(win);
  win.document = desktop().document;
  win.document.hidden = true;
  events.bind(win);
  previous.dispatchEvent(new Event("visibilitychange"));
  win.document.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(visibility, [true]);
});
