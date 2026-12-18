import { describe, expect, it } from "vitest";

import { GuardedConversationContext } from "../../src/application/chat/guarded-conversation-context.js";
import { fixtureGraph } from "../helpers/fixture-graph.js";
import { guardedEvent, guardedFixture } from "../helpers/guarded-context-fixture.js";

const hikes = ["Can you recommend two hikes?", "Try Pine Ridge and Fern Loop."] as const;
const desserts = ["Can you recommend two desserts?", "Try lemon tart and apple pie."] as const;
const window = { count: 10, budget: 4000, burstIds: [] };

async function followUp(displayName: string, question: string): Promise<GuardedConversationContext> {
  const fixture = guardedFixture(guardedEvent("hikes", 1000, hikes[0]));
  const bystander = { id: "guest", displayName, roleNames: [], kind: "human" as const };
  fixture.actors.set(bystander.id, bystander);
  async function answer(id: string, timestamp: number, content: string): Promise<void> {
    fixture.port.sourceMessageId = id;
    fixture.port.actorId = fixture.sources.get(id)!.event.authorId;
    const lease = await GuardedConversationContext.open(fixture.port, { ...window, count: 0 });
    const reply = guardedEvent(id + "-reply", timestamp, content, "111", {
      replyToMessageId: id, author: { id: "111", displayName: "Bot", roleNames: [], kind: "bot" },
    });
    fixture.sources.set(reply.messageId, { event: reply, origin: "chat", sourceMessageId: id, provenance: lease.provenance(content) });
  }
  await answer("hikes", 1100, hikes[1]);
  fixture.add(guardedEvent("desserts", 2000, desserts[0], bystander.id, { author: bystander, authorDisplayName: displayName }));
  await answer("desserts", 2100, desserts[1]);
  const current = guardedEvent("follow-up", 3000, `<@111> ${question}`);
  fixture.add(current);
  fixture.port.sourceMessageId = current.messageId;
  fixture.port.actorId = current.authorId;
  fixtureGraph(fixture);
  return GuardedConversationContext.open(fixture.port, {
    ...window, target: { botId: "111", names: [], interaction: "direct_mention" },
  });
}

describe("follow-up history across interleaved conversations", () => {
  it.each([
    ["Bob", "Can you also explain the second hike you gave me?", hikes],
    ["Al", "Can you also explain the second hike you gave me?", hikes],
    ["Me", "Can you also explain the second hike you gave me?", hikes],
    ["Will", "Will you explain the second hike you recommended to me?", hikes],
    ["Al", "Can you explain the second dessert you gave Al?", desserts],
    ["Will", "Can you explain the second dessert you gave Will?", desserts],
  ] as const)("with %s in the channel: %s", async (name, question, expected) => {
    const lease = await followUp(name, question);
    expect.soft(lease.history.map((event) => event.content)).toEqual(expected);
    expect.soft(lease.retrievalHistory.map((event) => event.content)).toEqual(expected);
  });
});
