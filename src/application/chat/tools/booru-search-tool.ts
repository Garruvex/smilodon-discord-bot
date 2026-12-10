import type { BooruClient, BooruSite } from "./ports.js";
import type { ChatTool, ChatToolContext, ChatToolResult } from "./chat-tool.js";
import { SocialOutputSuppressed } from "../message-origin-store.js";

interface BooruSearchToolArgs {
  query: string | null;
  order: "random" | "latest" | "favorites" | "score" | null;
}

const orderTags: Record<NonNullable<BooruSearchToolArgs["order"]>, string> = {
  random: "order:random",
  latest: "order:id",
  favorites: "order:favcount",
  score: "order:score",
};

// Tags whose posts are never searched for or shown, on either site. Discord forbids sexualised minors,
// drawn or not; e621 files that content under these tags (`cub` is an alias of `young`).
export const excludedBooruTags: readonly string[] = ["young", "cub", "loli", "shota", "child", "toddler", "infant", "underage"];
const excluded = new Set(excludedBooruTags);
// e621 refuses searches past 40 tags; the exclusions, order and score floor need the rest.
const maxQueryTags = 20;

function tagName(token: string): string {
  return token.replace(/^[-~]+/, "").toLowerCase();
}

// The model's tags, minus any mention of an excluded tag (so `~young` or `young` cannot widen the
// search), plus a negation of every excluded tag.
export function booruSearchTags(query: string | null, orderTag: string): string {
  const own = (query ?? "").split(/\s+/).filter((token) => token.length > 0 && !excluded.has(tagName(token))).slice(0, maxQueryTags);
  return [...own, orderTag, "favcount:>100", ...excludedBooruTags.map((tag) => `-${tag}`)].join(" ");
}

export function hasExcludedBooruTag(post: { readonly tags: Readonly<Record<string, readonly string[]>> }): boolean {
  return Object.values(post.tags).some((tags) => tags.some((tag) => excluded.has(tag.toLowerCase())));
}

export class BooruSearchTool implements ChatTool<BooruSearchToolArgs> {
  public constructor(private readonly client: BooruClient) {}

  public readonly name = "search_booru";
  public readonly description =
    "Searches e621/e926 for a furry-art image by tags (e.g. \"wolf solo\", an artist name, a species). " +
    "Automatically restricted to safe-for-work results outside age-restricted channels, regardless of what's asked.";
  public readonly parameters = {
    type: "object",
    additionalProperties: false,
    required: ["query", "order"],
    properties: {
      query: { type: ["string", "null"], description: "Space-separated search tags. Null for a random post." },
      order: {
        type: ["string", "null"],
        enum: ["random", "latest", "favorites", "score", null],
        description: "Sort order. Null defaults to random.",
      },
    },
  };

  public async execute(args: BooruSearchToolArgs, ctx: ChatToolContext): Promise<ChatToolResult> {
    await ctx.beforeModelAttempt?.(); ctx.signal?.throwIfAborted();
    if (args.query !== null && (typeof args.query !== "string" || args.query.length > 1000) ||
        args.order !== null && !(args.order in orderTags)) return { content: "Invalid image search query." };
    const site: BooruSite = ctx.channelIsNsfw ? "e621" : "e926";
    const orderTag = orderTags[args.order ?? "random"];
    const tags = booruSearchTags(args.query, orderTag);
    try {
      const post = await this.client.fetchPost(site, tags, ctx.signal);
      await ctx.beforeModelAttempt?.(); ctx.signal?.throwIfAborted();
      if (!post || hasExcludedBooruTag(post)) return { content: "No results found for that search." };
      return {
        content: JSON.stringify({
          site,
          postUrl: `https://${site}.net/posts/${post.id}`,
          mediaUrl: post.file.url,
          rating: post.rating,
          artist: post.tags.artist,
          species: post.tags.species,
        }),
      };
    } catch (error) {
      if (error instanceof SocialOutputSuppressed || ctx.signal?.aborted) throw error;
      return { content: "The image search failed. Tell the user to try again in a moment." };
    }
  }
}
