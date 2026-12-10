// Strips YouTube/video-style suffixes — "(Official Video)", "[Official
// Music Video]", "(Lyrics)", "(Audio)", "(Visualizer)" — that a track title
// carries verbatim when it came from a video upload, and which proper
// song titles never include. Used by the lyrics lookup here and, as a Go
// port checked against the same fixtures (media/testdata/cleaning), by the
// media service's matcher.
const metadataSuffixPattern = /\s*[[(【](?:official\s+)?(?:(?:music\s+)?video(?:\s+clip)?|mv|audio|lyrics?|lyric\s+video|visuali[sz]er)[\])】]/gi;
// The same suffixes without brackets, trailing after a dash or pipe — Asian
// label uploads often write "…】-Official Music Video" or "… | Official MV".
const trailingMetadataPattern = /\s*[-–—|]\s*(?:official\s+)?(?:(?:music\s+)?video|mv|audio|lyrics?(?:\s+video)?|visuali[sz]er)\s*$/i;
// Some uploads attach "Official MV" directly to the closing song bracket.
const postBracketMetadataPattern = /(?<=[】》〗〉」』〕］\]）)｣｝}⟧⟩])\s*(?:official\s+)?(?:(?:music\s+)?video|mv|audio|lyrics?(?:\s+video)?|visuali[sz]er)\s*$/i;

export function cleanTrackTitle(value: string): string {
  return value.replace(metadataSuffixPattern, " ").trim()
    .replace(trailingMetadataPattern, "").replace(postBracketMetadataPattern, "").trim();
}
