export interface TimedLyricLine {
  readonly timestampMs: number;
  readonly line: string;
}

export interface SelectedLyricLines {
  readonly current: string | null;
  readonly upcoming: readonly string[];
  readonly nextLyricLineInMs: number | null;
}

// Wider than the panel's own repaint cadence (activePlaybackRefreshIntervalMs
// in control-channel-service.ts, 3s) on purpose: a single "next line" would
// silently skip lines during a fast section, so this windows on time rather
// than line count. It also hedges real-world edit latency: a render can land
// seconds after it was computed, and a wide window keeps the actual current
// line visible somewhere in the block.
const lyricsLookaheadMs = 10_000;

// By the time an edit reaches Discord, playback has moved on by roughly one
// round trip, so "current" is picked from a point slightly ahead — only
// while playing; while paused nothing moves.
const editLatencyBiasMs = 500;

// `lines` is sorted ascending by timestamp. "current" is the single most
// recently started line, however long ago that was, so the panel never goes
// blank in the gaps between lines.
export function selectLyricLines(
  lines: readonly TimedLyricLine[],
  positionMs: number,
  paused: boolean,
): SelectedLyricLines {
  const renderPositionMs = positionMs + (paused ? 0 : editLatencyBiasMs);
  let current: string | null = null;
  const upcoming: string[] = [];
  let nextLyricLineInMs: number | null = null;
  for (const entry of lines) {
    if (entry.timestampMs > renderPositionMs) {
      if (nextLyricLineInMs === null) {
        // The very next line is always previewed, however far off, so a
        // long intro doesn't look like lyrics that never loaded.
        nextLyricLineInMs = entry.timestampMs - renderPositionMs;
        upcoming.push(entry.line);
        continue;
      }
      if (entry.timestampMs > renderPositionMs + lyricsLookaheadMs) break;
      upcoming.push(entry.line);
      continue;
    }
    current = entry.line;
  }
  return { current, upcoming, nextLyricLineInMs };
}
