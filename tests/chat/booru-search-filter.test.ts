import { describe, expect, it } from "vitest";

import { booruSearchTags, excludedBooruTags, hasExcludedBooruTag } from "../../src/application/chat/tools/booru-search-tool.js";

describe("booru search filter", () => {
  it("always negates every excluded tag", () => {
    const tags = booruSearchTags("wolf solo", "order:random").split(" ");
    for (const tag of excludedBooruTags) expect(tags).toContain(`-${tag}`);
    expect(tags).toEqual(expect.arrayContaining(["wolf", "solo", "order:random", "favcount:>100"]));
  });

  it("drops model tags that would widen the search to excluded content", () => {
    const tags = booruSearchTags("wolf young ~cub -loli SHOTA", "order:score").split(" ");
    expect(tags).not.toContain("young");
    expect(tags).not.toContain("~cub");
    expect(tags).not.toContain("SHOTA");
    expect(tags.filter((tag) => tag === "-loli")).toHaveLength(1);
  });

  it("caps the model's own tags so the search stays under e621's limit", () => {
    const query = Array.from({ length: 50 }, (_, index) => `tag${index}`).join(" ");
    expect(booruSearchTags(query, "order:id").split(" ").length).toBeLessThanOrEqual(40);
  });

  it("refuses a post carrying an excluded tag in any group", () => {
    expect(hasExcludedBooruTag({ tags: { artist: [], species: ["wolf"], general: ["young"] } })).toBe(true);
    expect(hasExcludedBooruTag({ tags: { artist: [], species: ["wolf"], general: ["solo"] } })).toBe(false);
  });
});
