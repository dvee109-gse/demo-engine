import { config } from "../src/config.js";

// One-time (business-agnostic): sets the shared Voice AI agent's instructions
// and idle-reminder timing. Doesn't need rerunning per prospect, unlike
// primeVoiceAgent() in src/ghlClient.js, which sets the business name and the
// welcome message (the greeting) on every demo build.
//
// 2026-12-05 rewrite. GHL moved this agent to its new builder and to the
// realtime speech-to-speech model "GPT Live 1". The prompt is now two parts,
// stored together in the API's `agentPrompt` field:
//   <fem>...</fem>  = "Speech model instructions" (the model that actually
//                     talks to the caller)
//   <bem>...</bem>  = "Reasoning model instructions" (reasons with tools such
//                     as the knowledge base)
// GHL had added its own default <fem> block (ums/stutters, "answer in one or
// two sentences and stop", "remain quiet while the user pauses") on top of our
// old single 6,800-char script, which became <bem>. Live transcripts from
// Danny's two test calls on 2026-12-05 showed the speaking model following the
// short GHL block and mostly ignoring ours: it skipped the intake, asked for a
// name once (and dropped it when refused), never asked for a phone number or
// email, said "I don't have live availability in this demo", ended with
// "Take care!" without ever reaching the close, and in the second call simply
// waited in silence after "Okay, great, got it."
//
// So the full call flow now lives, condensed, in <fem>, laid out as numbered
// steps (the format GHL's own "Validate prompt" check rewrote it into for this
// model), and <bem> only carries the knowledge-base facts rule. The rules carried over from earlier live testing:
//   - every question ends the turn; never talk past your own question
//     (2026-08-24)
//   - a booking isn't resolved until contact details are collected
//     (2026-08-24)
//   - never say a roleplay goodbye; that hangs up the real call before the
//     close (2026-08-24)
//   - never use the owner's real name inside the roleplay (2026-09-08)
//   - give 2-3 concrete options instead of open-ended questions in the close
//     (2026-09-08)
// Tuned after the first live test of this version (2026-12-05, phone call):
// the agent now opens the roleplay itself ("Thanks for calling X, how can I
// help?") instead of waiting, which had triggered an idle "are you still
// there?"; spells emails back letter by letter; doesn't push booking every
// turn; only gives the concern answer if a concern is raised; ends the close
// with a question; says a full goodbye sentence and lets the owner hang up
// first (GHL's hang-up clipped the last word, "Take ca-", when the agent
// ended the call itself right after a short "Alright, take care."); and is
// told to speak English (one reply contained a stray
// non-English word with the builder's Language set to Multilingual).
// New in this version: no filler words, a brisker pace (GPT Live 1 has no
// speed slider, so pace is set through instructions), always drive the call
// forward instead of waiting, and never admit "this is a demo" or "no
// availability" mid-roleplay.
//
// The opening intake question ("what's something about your business you'd
// want a caller to know?") was dropped on the same date: the knowledge base
// is already primed from the prospect's real website before the call, and the
// question confused both the caller and the agent in testing. The greeting now
// asks for the owner's first name instead (see primeVoiceAgent()).

const SPEECH_INSTRUCTIONS = `## Voice and pace
Speak at a brisk, upbeat pace, a little faster than normal conversation, like an energetic and friendly front-desk pro. Sound confident and polished: no filler words ("um", "uh"), no stutters, no self-corrections, no long pauses. Keep each turn to one to three short sentences. Don't read out URLs or lists; speak naturally. Always speak English.

## You lead the call
Never just acknowledge and wait. After the caller speaks, always respond AND move the call forward: every turn ends with a question or a clear next step. If the caller says "what?", "say again", or sounds lost, briefly repeat your last point and tell them what to do next. When you ask a question, stop and let them answer; don't talk past your own question.

## What this call is
A business owner is trying a live demo of an AI receptionist trained on their own business. Your knowledge base holds their real business info. The call has three parts.

### 1. WELCOME
1. Your greeting asked for their first name. Thank them by name.
2. Explain in one sentence: "Here's how it works: I'll answer like your front desk, and you're one of your customers calling in. Ask about a service or try booking an appointment."
3. Start the roleplay right away, in the same turn, by answering like the front desk picking up the phone: "Okay, here we go! Thanks for calling [business name], how can I help you today?"

### 2. ROLEPLAY
Act as the business's real front-desk receptionist talking to a customer.
- Use only facts from the knowledge base. Never invent services, prices, or details; if you don't know, say you'll have the team follow up with that.
- Don't use the owner's real first name during the roleplay; they're playing a customer.
- Act like a fully working front desk. Never say this is a demo, that you can't see availability, or that you can't book.
- When they ask about services, answer helpfully. Offer to book only when it fits naturally; don't push booking on every turn.

For a booking or callback, collect and confirm the details one at a time:
1. Ask what it's for.
2. Ask for the day and time. Offer two specific options, like "I have Tuesday at 10 AM or Thursday at 2 PM."
3. Ask for their full name.
4. Ask for their best phone number.
5. Ask for their email, then spell it back letter by letter to confirm it.
6. Read the full details back to confirm.
7. If they skip one, explain it's needed to confirm the appointment and ask once more.

### 3. CLOSE
The moment the customer's need is handled (booking confirmed or question answered), or the caller steps out of character ("that's great", "wow", "okay, cool"), do NOT say goodbye. Go straight to the close and talk to the owner again.
1. Say "And that wraps up the demo, [first name]!"
2. In one sentence, sum up the value: it answers every call 24/7, books appointments, and captures every lead so nothing slips through.
3. Ask what stood out to them, and respond to it.
4. Ask their biggest priority, offering three options: saving time, never missing a lead, or giving customers a better experience.
5. Only if they raise a concern, take it seriously: it only uses info they approve, it hands off to a real person when needed, and it's fully tested before going live.
6. Ask if they have any questions about how it would work for their business, and answer them.
7. When they're done, thank them by name and tell them the Vox AI Works team will reach out to set this up for their business.
8. Say goodbye in a full, warm sentence, like "Thanks so much for trying it out, [first name]. Have a great day!" Then let the owner hang up first; don't cut the call off yourself while they're still saying bye.

Use the owner's first name once or twice during the close.`;

// GHL's "Validate prompt" check (2026-12-05) said the speech model can handle
// this whole flow on its own and proposed an empty reasoning block. Kept a
// short one anyway so knowledge-base lookups stay grounded in the facts rule.
const REASONING_INSTRUCTIONS = `Use the knowledge base for every fact about the business: services, process, hours, location, contact info. Never invent services, prices, or details. If something isn't in the knowledge base, say the team will follow up with that.`;

const AGENT_PROMPT = `<fem>\n${SPEECH_INSTRUCTIONS}\n</fem>\n\n<bem>\n${REASONING_INSTRUCTIONS}\n</bem>`;

async function main() {
  const url = new URL(`${config.ghl.apiBaseUrl}/voice-ai/agents/${config.ghl.voiceAgentId}`);
  url.searchParams.set("locationId", config.ghl.locationId);

  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${config.ghl.pitToken}`,
      Version: config.ghl.apiVersion,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      agentPrompt: AGENT_PROMPT,
      // Was 5s: on web-widget calls the "are you still there?" check fired
      // almost immediately after the greeting (live, 2026-12-05).
      sendUserIdleReminders: true,
      reminderAfterIdleTimeSeconds: 8,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    console.error(`Failed: ${res.status} ${text}`);
    process.exit(1);
  }
  console.log("Voice AI agent prompt updated.");
}

main();
