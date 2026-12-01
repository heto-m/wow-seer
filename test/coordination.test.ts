import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import "./lua.js";
import { slotRanges, startBackground, State } from "../src/server.js";
import { LeaderLock } from "../src/shared.js";

test("one leader, followers forward requests and see its state", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seer-coord-"));
  process.env.WOW_SEER_DIR = tmp;
  process.env.WOW_DIR = path.join(tmp, "missing");
  const leader = new State();
  const follower = new State();
  const stops = [startBackground(leader)];
  try {
    assert.ok(await leader.wait(() => leader.role === "leader", 3));
    stops.push(startBackground(follower));
    assert.ok(await follower.wait(() => follower.role === "follower", 3));
    const req = follower.request("item", { item: 7 });
    assert.ok(await waitFor(() => leader.pending.some((r) => r.id === req), 3));
    leader.apply({ msg: 1, t: Date.now() / 1000, acks: [req], sections: { player: { level: 24 } } });
    assert.ok(await waitFor(() => follower.answered(req), 3));
    assert.equal(follower.sections.player.data.level, 24);
  } finally {
    for (const stop of stops) stop();
    delete process.env.WOW_SEER_DIR;
    delete process.env.WOW_DIR;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("a stale lock socket left by a dead process is taken over", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seer-lock-"));
  try {
    const first = new LeaderLock(tmp);
    assert.ok(await first.acquire());
    assert.equal(await new LeaderLock(tmp).acquire(), false);
    await first.release();
    if (process.platform !== "win32") fs.writeFileSync(path.join(tmp, "leader.sock"), "");
    const second = new LeaderLock(tmp);
    assert.ok(await second.acquire());
    await second.release();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

test("an older leader steps down for a newer server, not for an equal one", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seer-yield-"));
  try {
    const old = new LeaderLock(tmp, "0.5.0");
    let yielded = 0;
    old.onYield = () => yielded++;
    assert.ok(await old.acquire());
    const same = new LeaderLock(tmp, "0.5.0");
    assert.equal(await same.askToYield(), false);
    assert.equal(yielded, 0);
    const newer = new LeaderLock(tmp, "0.6.0");
    assert.equal(await newer.askToYield(), true);
    assert.equal(yielded, 1);
    assert.ok(await waitFor(() => !old.held, 2));
    let taken = false;
    for (let i = 0; i < 20 && !taken; i++) {
      taken = await newer.acquire();
      if (!taken) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(taken);
    await newer.release();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a leader whose socket file was replaced steps down instead of leading twice", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "seer-split-"));
  process.env.WOW_SEER_DIR = tmp;
  process.env.WOW_DIR = path.join(tmp, "missing");
  const state = new State();
  const stop = startBackground(state);
  try {
    const end = Date.now() + 5000;
    while (state.role !== "leader" && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.role, "leader");
    if (process.platform !== "win32") {
      const sock = path.join(tmp, "leader.sock");
      fs.unlinkSync(sock);
      fs.writeFileSync(sock, "");
      while (state.role === "leader" && Date.now() < end + 3000) await new Promise((r) => setTimeout(r, 50));
      assert.equal(state.role, "follower");
    }
  } finally {
    stop();
    delete process.env.WOW_SEER_DIR;
    delete process.env.WOW_DIR;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("slot writes cover the first slots and a few minutes past the addon's slot", () => {
  assert.deepEqual(slotRanges({}, 1000, 100), [[1, 1000]]);
  assert.deepEqual(slotRanges({ slot: 5, last_message: 100 }, 1000, 100), [[1, 35]]);
  assert.deepEqual(slotRanges({ slot: 391, last_message: 100 }, 1000, 100), [[1, 20], [391, 421]]);
  assert.deepEqual(slotRanges({ slot: 391, last_message: 100 }, 1000, 700), [[1, 20], [391, 481]]);
  assert.deepEqual(slotRanges({ slot: 990, last_message: 100 }, 1000, 100), [[1, 20], [990, 1000]]);
  assert.deepEqual(slotRanges({ slot: 1001, last_message: 100 }, 1000, 100), [[1, 20]]);
  assert.deepEqual(slotRanges({ slot: 391, last_message: 100 }, 1000, 100 + 3600), [[1, 1000]]);
});
