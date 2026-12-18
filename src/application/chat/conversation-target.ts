import type { ChannelHistoryMessage } from "./chat-provider.js";
import type { ChatInteraction } from "./chat-policy.js";
import { isOptionalInteraction } from "./chat-policy.js";
import { addressesBotName, containsBotName } from "../../domain/chat/name-mention.js";
import { continuityScore, continuityTerms, continuityThreshold, followUpShaped } from "./prior-answer-anchor.js";

export interface RecipientAliases { alias: string; subjectIds: readonly string[] }

// Only unquoted speech can change the speaker's participation boundary.
function unquotedSpeech(text: string): string {
  return text.replace(/^>[ \t].*$/gmu, "").replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|\x60[^\x60]*\x60/gu, " ");
}

const recipientObjection = /none of your business|mind your own business|who (?:did I|I) (?:tag|ping)|[干幹關]你(?:屁|什麼|啥)?事|(?:沒|没|有|不).{0,8}(?:看|注意).{0,6}(?:tag|標記|標註|@).{0,3}(?:誰|谁)|not talking to you|talking to someone else|wasn.t asking you|not asking you|不是在[跟和]你說|他の人に話して|あなたには聞いて/iu;
const stopInterruption = /(?:別|不要|不用)(?:再|一直)?插(?:嘴|話)/u;
const deniedAddressee = /(?:沒(?:有)?|不是)(?:在)?問[你妳您]/u;
const closingParticles = /^[的啦啊呀喔哦欸耶嘛呢吧了齁吼~～\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]*/u;

// A question word can follow its topic as well as precede it.
function asksAboutTopic(value: string): boolean {
  return /^(?:[你妳您]|怎|哪|誰|幾)|怎麼|怎樣|什麼|如何|是否|多少|哪裡|在哪|幾點|為何|([\p{Script=Han}])(?:不|沒)\1/u.test(value);
}

// A named addressee takes precedence over a question about their opinion.
function asksAnotherPerson(value: string, names: readonly string[]): boolean {
  return /^(?:他|她|別人|其他人|大家)/u.test(value) ||
    names.some((name) => value.toLowerCase().startsWith(name) && containsBotName(value, name));
}

function dismissesRecipient(clause: string, botId: string | undefined, names: readonly string[]): boolean {
  if (/(?:不是|並非|沒有)(?:要|叫|說|讓)[你妳您]|(?:不是|並非)沒(?:有)?(?:在)?問[你妳您]|翻譯|怎麼翻/u.test(clause)) return false;
  if (stopInterruption.test(clause)) return true;
  const denial = deniedAddressee.exec(clause);
  if (!denial) return false;
  // A denial can end here or redirect to another recipient without punctuation.
  // Keep complements such as 問你的意見 and 問你之前 distinct from a dismissal.
  const rest = clause.slice(denial.index + denial[0].length).replace(closingParticles, "");
  if (!rest) return true;
  const redirect = rest.replace(/^我?是?(?:在|要|想)?問/u, "");
  const tag = /^<@(\d+)>/u.exec(redirect);
  if (tag) return botId !== undefined && tag[1] !== botId;
  if (redirect === rest) return false;
  if (asksAnotherPerson(redirect, names)) return true;
  return !rest.startsWith("問") && /^\p{L}/u.test(redirect) && !asksAboutTopic(redirect);
}

export function isRecipientCorrection(text: string, botId?: string, names: readonly string[] = []): boolean {
  // Read the last explicit change of intent. A renewed request supersedes
  // an earlier dismissal, while an ordinary trailing remark does not.
  // Normalize nickname mentions before splitting on exclamation marks.
  const clauses = unquotedSpeech(text).replace(/<@!(\d+)>/gu, "<@$1>").split(/[，,。.!！?？；;：:…\n]+/u);
  for (const raw of clauses.reverse()) {
    const clause = raw.replace(/\s+/gu, "");
    if (/(?:現在|這次|接下來)我?(?:是|想|要|來)?(?:請)?問你|(?:現在|這次)換你/u.test(clause)) return false;
    // A comma can separate the denial from the actual question or addressee.
    const resumed = /^我?是?(?:在|要|想)?問(.+)$/u.exec(clause)?.[1];
    if (resumed) {
      const tag = /^<@(\d+)>/u.exec(resumed);
      if (tag && (botId === undefined || tag[1] === botId)) return false;
      if (!tag && !asksAnotherPerson(resumed, names) && asksAboutTopic(resumed)) return false;
    }
    if (recipientObjection.test(raw)) return true;
    if (dismissesRecipient(clause, botId, names)) return true;
  }
  return false;
}
export function namedRecipient(text: string, events: readonly ChannelHistoryMessage[], aliases: readonly RecipientAliases[] = [], knownNamesOnly = false): string | null {
  const names = new Map<string, Set<string>>();
  for (const entry of [...events.map((event) => ({ alias: event.authorDisplayName, subjectIds: [event.authorId] })), ...aliases]) {
    const name = entry.alias.trim().toLocaleLowerCase(); if (!name) continue;
    const ids = names.get(name) ?? new Set<string>(); entry.subjectIds.forEach((id) => ids.add(id)); names.set(name, ids);
  }
  const lower = text.trim().toLocaleLowerCase();
  for (const [name, ids] of [...names].sort((a, b) => b[0].length - a[0].length)) {
    if (lower.startsWith(name) && /^(?:[,，、:：]|(?:你|您)|\s+(?:did|do|are|can|could|would|will|have|what|how|why|你|您))/iu.test(lower.slice(name.length)))
      return ids.size === 1 ? [...ids][0]! : "unclear";
  }
  return !knownNamesOnly && /^[\p{L}\p{N}_-]{1,32}\s*[,，、:：]\s*\S/u.test(text.trim()) ? "unclear" : null;
}

type Event = ChannelHistoryMessage;
export interface TargetSettings { botId: string; names: readonly string[]; interaction: ChatInteraction; allowHumanReaction?: boolean }

const mentions = (event: Event): string[] => [...event.content.matchAll(/<@!?(\d+)>/gu)].map((match) => match[1]!);
// A quoted or embedded question ("I don't know who wants to play")
// does not reopen a conversation that the speaker just closed.
const publicInvitation = /(?:^|[，,。.!！?？；;\n])\s*(?:(?:大家|各位|有沒有人|有人|誰)[，、,\s]*(?:要|想|知道|會|可以|能|有興趣|覺得|怎麼看)|(?:(?:does|is|has|can)\s+)?(?:anyone|anybody)\s+(?:else\s+)?(?:wants?|up for|interested|tried|knows?|have|can|playing|join)\b)/iu;

// Only read events already admitted to this turn. An incoming tag binds the
// recipient's response too. Interleaved messages by bystanders do not reset it.
// A matching word alone may be a pronoun, verb or topic. Require a
// possessive, a named speaker or a recipient in an answer reference.
function referencesPerson(speech: string, name: string): boolean {
  if (name.length < 2 || !containsBotName(speech, name)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(escaped, "giu");
  for (const match of speech.matchAll(pattern)) {
    const before = speech.slice(0, match.index);
    const after = speech.slice(match.index + match[0].length);
    if (/(?:給|告訴|回覆|回答|跟|對)$/u.test(before) || /^(?:剛剛|剛才|之前)?(?:問|說|提到|的問題|的回答)/u.test(after)) return true;
    if (/[\p{L}\p{N}_]$/u.test(before) || /^[\p{L}\p{N}_]/u.test(after)) continue;
    if (/^['’]s\b/iu.test(after) || /^\s+(?:asked|said|requested|mentioned)\b/iu.test(after)) return true;
    if (/^\p{Lu}/u.test(match[0]) && /\b(?:gave|told|showed|offered|sent|recommended to|suggested to|explained to|answered|for|to)\s+$/iu.test(before)) return true;
  }
  return false;
}

export function conversationTarget(current: Event, events: readonly Event[], settings: TargetSettings): {
  silent: boolean; include: (event: Event) => boolean; allowSession: boolean; preferredPair: readonly string[];
} {
  const { botId, names, interaction } = settings;
  const history = events.filter((event) => event.timestampMs < current.timestampMs).sort((a, b) => a.timestampMs - b.timestampMs);
  const participants = [...new Set(history.filter((event) => event.authorId !== botId)
    .map((event) => event.authorDisplayName.replace(/\s+/gu, "").toLowerCase()).filter(Boolean))];
  const byId = new Map(history.map((event) => [event.messageId, event]));
  const author = current.authorId;
  const tags = mentions(current);
  const optional = isOptionalInteraction(interaction);
  const namedBot = (event: Event): boolean => names.some((name) => addressesBotName(event.content, name));
  const recipient = (event: Event): string[] => {
    const ids = mentions(event);
    if (ids.includes(botId) || namedBot(event)) return [botId];
    if (ids.length) return ids;
    if (event.replyToMessageId) return [byId.get(event.replyToMessageId)?.authorId ?? event.replyToAuthorId ?? "unknown"];
    const named = namedRecipient(event.content, history, [], true);
    return named ? [named] : [];
  };
  // The lease already bounds the window. Bystanders cannot reset a
  // speaker's boundary by occupying the last few positions.
  const recent = history.filter((event) => current.timestampMs - event.timestampMs < 5 * 60_000);
  let humanExchange = false;
  let rejected = false;
  let boundary = -Infinity;
  for (const event of recent) {
    if (event.authorId === botId) continue;
    const ids = recipient(event);
    if (event.authorId === author) {
      if (isRecipientCorrection(event.content, botId, participants)) { rejected = true; boundary = event.timestampMs; }
      else if (ids.includes(botId)) { humanExchange = false; rejected = false; }
      else if (ids.some((id) => id !== author)) { humanExchange = true; boundary = event.timestampMs; }
    } else if (ids.includes(author)) { humanExchange = true; boundary = event.timestampMs; }
  }
  const addressed = recipient(current);
  const open = publicInvitation.test(unquotedSpeech(current.content));
  const correction = isRecipientCorrection(current.content, botId, participants);
  const thirdPerson = names.some((name) => containsBotName(current.content, name)) && !namedBot(current);
  const elsewhere = addressed.some((id) => id !== botId && id !== author);
  const humanReaction = settings.allowHumanReaction && elsewhere &&
    (tags.length > 0 || byId.has(current.replyToMessageId ?? ""));
  const silent = correction || (optional || interaction === "name_address") && elsewhere && !humanReaction ||
    optional && !addressed.includes(botId) && !open && (humanExchange || rejected || thirdPerson);
  const subjects = new Set(tags.filter((id) => id !== botId && id !== author));
  const terms = continuityTerms(current.content.replace(/<@!?\d+>/gu, ""));
  const relevant = (event: Event): boolean => continuityScore(terms, continuityTerms(event.content), current.content,
    event.authorId === botId ? null : event.authorDisplayName) >= continuityThreshold;
  // A demonstrative or explicit reference to a previous bot answer can
  // point to someone else's exchange. Keep one real pair, never a channel post.
  const referring = followUpShaped(current.content) || /(?:剛剛|剛才|之前).{0,12}(?:你|他)|你(?:剛剛|剛才|之前)|\byou (?:said|told|answered)\b/iu.test(current.content);
  const answers = referring ? history.filter((event) => event.authorId === botId && event.replyToMessageId && byId.has(event.replyToMessageId)) : [];
  const ownAnswer = answers.findLast((event) => byId.get(event.replyToMessageId!)?.authorId === author);
  // Only a distinct speaker named in unquoted speech can displace the
  // requester's own exchange. Reuse the script-aware name boundaries.
  const speech = unquotedSpeech(current.content).replace(/<@!?\d+>/gu, " ");
  const namedIds = new Set<string>();
  if (answers.length && !subjects.size) {
    for (const event of [...history, current]) {
      const name = event.authorDisplayName.trim();
      if (referencesPerson(speech, name)) namedIds.add(event.authorId);
    }
  }
  const namedAnswer = namedIds.size === 1
    ? answers.findLast((event) => namedIds.has(byId.get(event.replyToMessageId!)!.authorId))
    : undefined;
  const selectedAnswer = namedAnswer ?? ownAnswer ??
    answers.findLast((event) => relevant(byId.get(event.replyToMessageId!)!) || relevant(event)) ?? answers.at(-1);
  const answered = new Set(history.filter((event) => event.authorId === botId).map((event) => event.replyToMessageId));
  const include = (event: Event): boolean => {
    if (event.messageId === current.messageId) return true;
    if (event.timestampMs <= boundary || event.timestampMs > current.timestampMs || current.replyToMessageId) return false;
    const human = event.authorId === botId ? byId.get(event.replyToMessageId ?? "") : event;
    if (!human || human.timestampMs <= boundary || isRecipientCorrection(human.content, botId, participants)) return false;
    const ids = recipient(human);
    if (ids.length && !ids.includes(botId) && !ids.includes(human.authorId)) return false;
    if (humanReaction) return human.authorId === author;
    if (subjects.size) return subjects.has(human.authorId) || human.authorId === author && mentions(human).some((id) => subjects.has(id));
    if (selectedAnswer && (ownAnswer || namedAnswer)) return human.messageId === selectedAnswer.replyToMessageId ||
      human.timestampMs > selectedAnswer.timestampMs && (human.authorId === author || !answered.has(human.messageId) && relevant(human));
    return human.authorId === author || relevant(human) || relevant(event) || human.messageId === selectedAnswer?.replyToMessageId;
  };
  const preferredPair = selectedAnswer && !subjects.size ? [selectedAnswer.replyToMessageId!, selectedAnswer.messageId] : [];
  return { silent, include, preferredPair, allowSession: !current.replyToMessageId && !selectedAnswer && !subjects.size && boundary === -Infinity && !optional };
}
