export type QueueRepeatMode = "off" | "track" | "queue";
export type QueueAdvanceReason = "finished" | "skipped";

const defaultPreviousLimit = 25;

// One server's queue: the current item, what's next, and what played
// before. Pure: it decides what plays next and never starts playback. The
// repeat rules live here and nowhere else.
//
// Positions in the public methods are 1-based, matching what users type
// in /queue commands.
export class MusicQueue<T> {
  private currentItem: T | null = null;
  private readonly upcomingItems: T[] = [];
  // Most recent first.
  private readonly previousItems: T[] = [];
  private repeat: QueueRepeatMode = "off";

  public constructor(private readonly previousLimit = defaultPreviousLimit) {}

  public get current(): T | null {
    return this.currentItem;
  }

  public get upcoming(): readonly T[] {
    return this.upcomingItems;
  }

  public get previous(): readonly T[] {
    return this.previousItems;
  }

  public get repeatMode(): QueueRepeatMode {
    return this.repeat;
  }

  public get isEmpty(): boolean {
    return this.currentItem === null && this.upcomingItems.length === 0;
  }

  public setRepeat(mode: QueueRepeatMode): void {
    this.repeat = mode;
  }

  // Adds items to the end. Returns the 1-based position of the first added
  // item, or null when it became the current item.
  public add(...items: T[]): number | null {
    if (items.length === 0) return null;
    if (this.currentItem === null) {
      const [first, ...rest] = items;
      this.currentItem = first!;
      this.upcomingItems.push(...rest);
      return null;
    }
    const position = this.upcomingItems.length + 1;
    this.upcomingItems.push(...items);
    return position;
  }

  // Moves to the next item and returns it (null when the queue ran out).
  // "finished" honours repeat-track; "skipped" always moves on, as a skip
  // in repeat-track mode would otherwise replay the same song.
  public next(reason: QueueAdvanceReason): T | null {
    const finishedItem = this.currentItem;
    if (finishedItem !== null && reason === "finished" && this.repeat === "track") {
      return finishedItem;
    }
    if (finishedItem !== null) {
      this.pushPrevious(finishedItem);
      if (this.repeat === "queue") this.upcomingItems.push(finishedItem);
    }
    this.currentItem = this.upcomingItems.shift() ?? null;
    return this.currentItem;
  }

  // Goes back one item; the current one returns to the front of the queue.
  // Returns null (and changes nothing) when there's nothing to go back to.
  public back(): T | null {
    const previousItem = this.previousItems.shift();
    if (previousItem === undefined) return null;
    if (this.currentItem !== null) {
      // In repeat-queue mode the current item was appended when it
      // finished; going back shouldn't leave a duplicate behind.
      if (this.repeat === "queue" && this.upcomingItems.at(-1) === previousItem) {
        this.upcomingItems.pop();
      }
      this.upcomingItems.unshift(this.currentItem);
    }
    this.currentItem = previousItem;
    return previousItem;
  }

  // Jumps to the item at `position`, dropping the ones before it (as a
  // skip of each would). Returns null for a position outside the queue.
  public skipTo(position: number): T | null {
    const index = position - 1;
    if (!Number.isInteger(index) || index < 0 || index >= this.upcomingItems.length) return null;
    const skipped = this.upcomingItems.splice(0, index);
    if (this.currentItem !== null) this.pushPrevious(this.currentItem);
    if (this.repeat === "queue") {
      if (this.currentItem !== null) this.upcomingItems.push(this.currentItem);
      this.upcomingItems.push(...skipped);
    }
    this.currentItem = this.upcomingItems.shift()!;
    return this.currentItem;
  }

  public remove(position: number): T | null {
    const index = position - 1;
    if (!Number.isInteger(index) || index < 0 || index >= this.upcomingItems.length) return null;
    return this.upcomingItems.splice(index, 1)[0]!;
  }

  // Moves an item; a target past the end moves it to the end.
  public move(from: number, to: number): T | null {
    const fromIndex = from - 1;
    if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= this.upcomingItems.length) return null;
    const [item] = this.upcomingItems.splice(fromIndex, 1);
    const toIndex = Math.max(0, Math.min(Math.trunc(to) - 1, this.upcomingItems.length));
    this.upcomingItems.splice(toIndex, 0, item!);
    return item!;
  }

  // Empties the upcoming items and returns how many there were.
  public clear(): number {
    const count = this.upcomingItems.length;
    this.upcomingItems.length = 0;
    return count;
  }

  // Fisher–Yates over the upcoming items. `random` returns [0, 1).
  public shuffle(random: () => number = Math.random): void {
    for (let index = this.upcomingItems.length - 1; index > 0; index -= 1) {
      const swapIndex = Math.floor(random() * (index + 1));
      [this.upcomingItems[index], this.upcomingItems[swapIndex]] = [this.upcomingItems[swapIndex]!, this.upcomingItems[index]!];
    }
  }

  // Drops everything, e.g. on stop or disconnect.
  public reset(): void {
    this.currentItem = null;
    this.upcomingItems.length = 0;
    this.previousItems.length = 0;
  }

  // Replaces the current item in place (e.g. with a refreshed copy) without
  // touching history.
  public replaceCurrent(item: T): void {
    this.currentItem = item;
  }

  private pushPrevious(item: T): void {
    this.previousItems.unshift(item);
    if (this.previousItems.length > this.previousLimit) this.previousItems.length = this.previousLimit;
  }
}
