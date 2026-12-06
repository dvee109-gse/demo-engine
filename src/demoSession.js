/**
 * One prospect at a time, switched by Danny.
 *
 * The demo runs on ONE shared bot (one Knowledge Base, one Conversation AI
 * agent, one Voice AI agent, and the demo phone line that rings that voice
 * agent), so it can only hold one business at a time. Since 2026-12-05 the
 * bot is never loaded automatically: Danny activates a prospect right before
 * his call with them (a GHL workflow posts to /applicant or /demo), the engine
 * builds their demo and loads it, and that prospect becomes the ACTIVE one.
 *
 *   - Only the active prospect's demo link works. Any other prospect's link
 *     shows "this demo isn't running right now" and never touches the bot.
 *   - Activating someone else ends the previous demo; their open page is told
 *     on its next check-in and shows "this demo has ended".
 *
 * In-memory: a server restart forgets who is active (the bot itself still
 * holds their business), so after a deploy Danny re-activates the prospect.
 */

let active = null; // { contactId, businessName, at }

/** The bot is about to be reloaded: nobody's demo is valid while it's mid-load. */
export function clearActive() {
  active = null;
}

export function setActive(contactId, businessName) {
  active = { contactId, businessName, at: Date.now() };
  console.log(`[session] active demo: ${businessName} (${contactId})`);
}

export function isActive(contactId) {
  return active?.contactId === contactId;
}

/** The open demo page checking in. `active: false` means this demo was ended
 * (another prospect was activated), so the page stops the visitor. */
export function heartbeat(contactId) {
  return { active: isActive(contactId) };
}

/** For /health. */
export function activeSnapshot() {
  return active ? { ...active, activeForMin: Math.round((Date.now() - active.at) / 60000) } : null;
}
