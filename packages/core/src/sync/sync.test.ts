import { describe, it } from "vitest";

// Work queue for the sync layer — docs/ARCHITECTURE.md §2.4.
// Backlog: turn each todo into a real test using the in-memory transport
// and an injected clock, then implement.

describe("sync: Poller", () => {
  it.todo("sends If-None-Match and does nothing on 304");
  it.todo("on a new head, fetches the tree and only the blobs whose sha changed");
  it.todo("polls every 10s when focused or a local agent is active, 30s otherwise");
  it.todo("slows to 120s when rate-limit remaining drops below 10%");
  it.todo("honors retry-after on 403/429 secondary rate limits");
  it.todo("adds ±20% jitter to the interval");
});

describe("sync: Merger", () => {
  it.todo("converges to each writer's last seq under random latency, drops and reordering");
});
