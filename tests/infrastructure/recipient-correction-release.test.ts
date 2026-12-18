import { describe, expect, it } from "vitest";

import { conversationTarget, isRecipientCorrection } from "../../src/application/chat/conversation-target.js";
import { guardedEvent } from "../helpers/guarded-context-fixture.js";

describe("recipient corrections in direct requests", () => {
  it.each([
    "我不是問你 我是問第二把劍怎麼拿？",
    "我不是問你 我是問怎麼拿到第二把劍？",
    "我不是問你 我是問要不要重開機？",
    "我不是問你 我是問<@111>第二把劍怎麼拿？",
    "我不是問你，我是問<@111>第二把劍怎麼拿？",
  ])("keeps the request open for %s", (text) => {
    expect(isRecipientCorrection(text, "111")).toBe(false);
  });

  it.each([
    "我不是問你，我是問小林怎麼看？",
    "我不是問你 我是問小林怎麼看？",
  ])("stays silent when the speaker redirects to a known participant in %s", (text) => {
    const guest = { id: "222", displayName: "小林", roleNames: [], kind: "human" as const };
    const prior = guardedEvent("prior", 1000, "我有個想法。", guest.id, { author: guest, authorDisplayName: guest.displayName });
    const current = guardedEvent("redirect", 2000, text, "requester", { replyToMessageId: "answer", replyToAuthorId: "111" });
    const target = conversationTarget(current, [prior], { botId: "111", names: [], interaction: "explicit_reply" });
    expect(target.silent).toBe(true);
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
