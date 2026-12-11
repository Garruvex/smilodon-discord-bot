// What the chat tools need from the network. Infrastructure supplies them (net/link-reader.ts,
// booru/booru-client.ts); the composition root passes them in.

export type LinkReadResult =
  | { readonly ok: true; readonly finalUrl: string; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export interface LinkReadOptions {
  readonly signal?: AbortSignal;
  // Checked on the link and on every redirect before anything is fetched.
  readonly allowUrl?: (url: URL) => boolean;
}

export interface LinkReader {
  read(url: string, options: LinkReadOptions): Promise<LinkReadResult>;
}

export type BooruSite = "e621" | "e926";

export interface BooruPost {
  readonly id: number;
  readonly rating: "s" | "q" | "e";
  readonly file: { readonly url: string | null };
  // Tag groups as the site returns them (artist, species, general, character, …).
  readonly tags: { readonly artist: readonly string[]; readonly species: readonly string[]; readonly [group: string]: readonly string[] };
}

export interface BooruClient {
  fetchPost(site: BooruSite, tags: string, signal?: AbortSignal): Promise<BooruPost | null>;
}
