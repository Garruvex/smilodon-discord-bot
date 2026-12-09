import { describe, expect, it } from "vitest";

import { MusicQueue } from "../../src/domain/music/music-queue.js";

function queueOf(...items: string[]): MusicQueue<string> {
  const queue = new MusicQueue<string>();
  queue.add(...items);
  return queue;
}

describe("MusicQueue", () => {
  it("makes the first added item current and reports positions", () => {
    const queue = new MusicQueue<string>();
    expect(queue.add("a", "b")).toBeNull();
    expect(queue.current).toBe("a");
    expect(queue.add("c")).toBe(2);
    expect(queue.upcoming).toEqual(["b", "c"]);
  });

  it("advances and runs out", () => {
    const queue = queueOf("a", "b");
    expect(queue.next("finished")).toBe("b");
    expect(queue.next("finished")).toBeNull();
    expect(queue.isEmpty).toBe(true);
    expect(queue.previous).toEqual(["b", "a"]);
  });

  it("repeats the track when it finishes but not when skipped", () => {
    const queue = queueOf("a", "b");
    queue.setRepeat("track");
    expect(queue.next("finished")).toBe("a");
    expect(queue.previous).toEqual([]);
    expect(queue.next("skipped")).toBe("b");
  });

  it("repeats the queue", () => {
    const queue = queueOf("a", "b");
    queue.setRepeat("queue");
    expect(queue.next("finished")).toBe("b");
    expect(queue.next("skipped")).toBe("a");
    expect(queue.next("finished")).toBe("b");
  });

  it("goes back, returning the current item to the front", () => {
    const queue = queueOf("a", "b", "c");
    queue.next("finished");
    expect(queue.back()).toBe("a");
    expect(queue.upcoming).toEqual(["b", "c"]);
    expect(queue.back()).toBeNull();
    expect(queue.current).toBe("a");
  });

  it("goes back in repeat-queue mode without leaving a duplicate", () => {
    const queue = queueOf("a", "b");
    queue.setRepeat("queue");
    queue.next("finished");
    expect(queue.back()).toBe("a");
    expect(queue.upcoming).toEqual(["b"]);
  });

  it("skips to a position, dropping the ones before it", () => {
    const queue = queueOf("a", "b", "c", "d");
    expect(queue.skipTo(2)).toBe("c");
    expect(queue.upcoming).toEqual(["d"]);
    expect(queue.previous).toEqual(["a"]);
    expect(queue.skipTo(5)).toBeNull();
    expect(queue.skipTo(0)).toBeNull();
    expect(queue.current).toBe("c");
  });

  it("keeps skipped items in repeat-queue mode", () => {
    const queue = queueOf("a", "b", "c", "d");
    queue.setRepeat("queue");
    queue.skipTo(3);
    expect(queue.current).toBe("d");
    expect(queue.upcoming).toEqual(["a", "b", "c"]);
  });

  it("removes, moves and clears", () => {
    const queue = queueOf("a", "b", "c", "d");
    expect(queue.remove(9)).toBeNull();
    expect(queue.remove(1)).toBe("b");
    expect(queue.move(1, 99)).toBe("c");
    expect(queue.upcoming).toEqual(["d", "c"]);
    expect(queue.move(2, 2)).toBe("c");
    expect(queue.upcoming).toEqual(["d", "c"]);
    expect(queue.move(3, 1)).toBeNull();
    expect(queue.clear()).toBe(2);
    expect(queue.current).toBe("a");
  });

  it("shuffles deterministically with an injected random source", () => {
    const queue = queueOf("current", "a", "b", "c");
    queue.shuffle(() => 0);
    expect(queue.upcoming).toEqual(["b", "c", "a"]);
    expect(queue.current).toBe("current");
  });

  it("caps the previous stack", () => {
    const queue = new MusicQueue<number>(2);
    queue.add(1, 2, 3, 4);
    queue.next("finished");
    queue.next("finished");
    queue.next("finished");
    expect(queue.previous).toEqual([3, 2]);
  });
});
