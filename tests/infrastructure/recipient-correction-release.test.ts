import { describe, expect, it } from "vitest";

import { isRecipientCorrection } from "../../src/application/chat/conversation-target.js";

describe("recipient corrections in direct requests", () => {
  it.each([
    "我不是問你 我是問第二把劍怎麼拿？",
    "我不是問你 我是問怎麼拿到第二把劍？",
    "我不是問你 我是問<@111>第二把劍怎麼拿？",
    "我不是問你，我是問<@111>第二把劍怎麼拿？",
  ])("keeps the request open for %s", (text) => {
    expect(isRecipientCorrection(text, "111")).toBe(false);
  });

  it.each([
    "我不是問你 我是問小林",
    "我不是問你 我是問<@222>第二把劍怎麼拿？",
    "我不是問你，我是問<@222>第二把劍怎麼拿？",
    "我不是問你",
  ])("respects the redirect or dismissal in %s", (text) => {
    expect(isRecipientCorrection(text, "111")).toBe(true);
  });
});
