import express from "express";
import { randomInt, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import { scrapeSite } from "./scraper.js";
import { buildKnowledgeContent } from "./contentBuilder.js";
import { extractWithLLM } from "./llmExtractor.js";
import { primeKnowledgeBase, primeAgent, primeVoiceAgent, notifyDemoReady, notifyNeedsReview } from "./ghlClient.js";
import { getContact, updateContactCustomField, findContactByShortCode, upsertContact } from "./ghlAdmin.js";
import { renderDemoPage, getDemoUrl } from "./demoPageBuilder.js";
import { markPrimed, getPrimed } from "./store.js";
import { assessScrapeQuality } from "./qualityGate.js";

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => res.json({ ok: true, primed: getPrimed() }));

// Renders the demo page fresh on every request — see demoPageBuilder.js for why
// this isn't a static file. The render data was persisted to GHL (durable) at
// pipeline time via saveDemoPageData() below.
//
// Reprimes the shared bot before render, but ONLY when it isn't already
// correctly primed for this contact — this is a shared-bot design (one
// Conversation AI agent, one Voice AI agent, one Knowledge Base reused across
// every prospect), so if a second demo gets triggered for a different
// prospect before this one is opened, the bot would otherwise still be primed
// with the WRONG business by the time this person clicks their link.
// Unconditionally repriming on every view (the first version of this fix)
// caused an 11+ second load on every single view, confirmed live
// (2026-08-23) — repriming means ~10-20+ sequential GHL API calls (KB
// description, FAQ list/delete/recreate, agent PUT, voice agent PATCH), which
// is fine to pay once when the bot's state is actually stale, but not on
// every repeat view of the same demo. getPrimed() tracks who the bot is
// CURRENTLY primed for (in-memory — resets on restart, which just means the
// next view reprimes again, a safe fallback) so repeat views by the same
// person, or views while no other demo has been triggered since, skip the
// expensive reprime entirely.
app.get("/demos/:contactId", (req, res) => renderDemoResponse(req.params.contactId, res));

// Short-link route — this is the one actually emailed to prospects (see
// getDemoUrl() in demoPageBuilder.js). Resolves the short code back to a
// contactId via GHL's Contact Search Advanced API (confirmed live,
// 2026-08-26: filtering by customFields.{id}+eq works) instead of needing our
// own database, since Render's filesystem is ephemeral. /demos/:contactId
// above still works directly for any already-sent long-form links.
app.get("/d/:code", async (req, res) => {
  const { code } = req.params;
  try {
    const contact = await findContactByShortCode(code.toUpperCase());
    if (!contact) {
      return res.status(404).send("Demo not found for this link.");
    }
    // The search result already has the full customFields array we need —
    // pass it straight through instead of making a second getContact() call
    // for the same contact, shaving an API round-trip off the load time for
    // the route real prospects actually use (see the years of debugging this
    // session put into keeping that load fast for mobile Mail clients).
    await renderDemoResponse(contact.id, res, contact);
  } catch (err) {
    console.error(`[server] failed to resolve short code ${code}:`, err.message);
    res.status(500).send("Could not load this demo right now.");
  }
});

async function renderDemoResponse(contactId, res, prefetchedContact = null) {
  try {
    const contact = prefetchedContact || (await getContact(contactId));
    const raw = findCustomFieldValue(contact, config.ghl.fieldIds.servicesSummary);
    if (!raw) {
      return res.status(404).send("Demo not found for this contact.");
    }
    const content = JSON.parse(raw);
    // Demo pages saved before this reprime-on-view feature stored a flat
    // {businessName, logoUrl, ...} object with no businessSummary/faqPairs —
    // there's nothing to reprime with, so fall back to rendering as before
    // rather than crashing on content.variables being undefined.
    const variables = content.variables || content;
    if (content.businessSummary && content.faqPairs) {
      if (getPrimed()?.contactId === contactId) {
        console.log(`[server] ${contactId}: already primed for ${variables.businessName} — skipping reprime`);
      } else {
        console.log(`[server] ${contactId}: repriming shared bot before render — ${variables.businessName}`);
        await primeSharedBot(content);
        markPrimed(contactId, variables.businessName);
      }
    } else {
      console.warn(`[server] ${contactId}: no saved businessSummary/faqPairs (pre-reprime-on-view data) — rendering without repriming`);
    }
    const beaconUrl = `${config.demoBaseUrl}/beacon`;
    const html = await renderDemoPage(variables, { contactId, beaconUrl });
    res.set("Content-Type", "text/html").send(html);
  } catch (err) {
    console.error(`[server] failed to render demo for ${contactId}:`, err.message);
    res.status(500).send("Could not load this demo right now.");
  }
}

// GET /contacts/{id}'s customFields shape wasn't fully confirmed against a live
// response for this build — handle a couple of plausible shapes rather than
// assuming one. Adjust if this misses on your account.
function findCustomFieldValue(contactResponse, fieldId) {
  const contact = contactResponse?.contact || contactResponse;
  const fields = contact?.customFields || contact?.customField || [];
  const match = fields.find((f) => f.id === fieldId);
  return match?.value ?? match?.fieldValue ?? null;
}

/** Persists the FULL content GET /demos/:contactId needs — not just display
 * variables — into GHL (durable) instead of local disk (wiped on every
 * restart — see demoPageBuilder.js). businessSummary/faqPairs are what let
 * the demo page reprime the shared bot on every view (see the /demos/:contactId
 * route above) without having to rescrape the site from scratch. */
async function saveDemoPageData(contactId, content) {
  const payload = JSON.stringify({
    businessSummary: content.businessSummary,
    faqPairs: content.faqPairs,
    variables: content.variables,
  });
  await updateContactCustomField(contactId, config.ghl.fieldIds.servicesSummary, payload);
}

// Excludes visually ambiguous characters (0/O, 1/I/L) so a typed-by-hand code
// (the whole point of this — see getDemoUrl()) isn't a guessing game.
const SHORT_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function generateShortCode(length = 6) {
  let code = "";
  for (let i = 0; i < length; i++) {
    code += SHORT_CODE_ALPHABET[randomInt(SHORT_CODE_ALPHABET.length)];
  }
  return code;
}

/** Generates a short code for this contact and saves it — or reuses the one
 * it already has. Confirmed live (2026-08-28): re-running the pipeline for
 * an already-demoed contact (e.g. regenerating their demo) always minted a
 * BRAND NEW code, silently orphaning any link already sent to that prospect.
 * Retries on the astronomically unlikely case of a collision when actually
 * generating a new one (32^6 ≈ 1B possible codes — cheap insurance, not a
 * real expected occurrence). */
async function assignShortCode(contactId) {
  const contact = await getContact(contactId);
  const existingCode = findCustomFieldValue(contact, config.ghl.fieldIds.shortCode);
  if (existingCode) {
    return existingCode;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateShortCode();
    const existing = await findContactByShortCode(code);
    if (!existing) {
      await updateContactCustomField(contactId, config.ghl.fieldIds.shortCode, code);
      return code;
    }
  }
  throw new Error("Could not generate a unique short code after 5 attempts");
}

/** GHL's contact search lags behind writes — confirmed live (2026-12-02): a
 * freshly saved short code 404'd on /d/:code for ~25s before resolving. A
 * prospect tapping a texted link that fast would see "Demo not found", so the
 * link isn't reported as ready until search actually finds it. Gives up
 * after ~2 minutes and sends it anyway (it will resolve shortly after). */
async function waitUntilShortCodeSearchable(code, contactId, { timeoutMs = 120000, intervalMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await findContactByShortCode(code).catch(() => null);
    if (found?.id === contactId) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  console.warn(`[pipeline] ${contactId}: short code ${code} still not searchable after ${timeoutMs / 1000}s — sending link anyway`);
  return false;
}

/** Reprimes the shared Knowledge Base + Conversation AI + Voice AI agent with
 * one prospect's content. Called both right after the scrape pipeline
 * completes and again on every /demos/:contactId view — see that route for why. */
async function primeSharedBot(content) {
  await primeKnowledgeBase(content);
  await primeAgent({
    businessName: content.variables.businessName,
    heroText: content.variables.heroText,
  });
  await primeVoiceAgent({ businessName: content.variables.businessName });
}

// Fired by the GHL workflow when an opportunity moves to "Send Mockup" (blueprint §3.3).
app.post("/demo", async (req, res) => {
  // GHL's Webhook workflow action nests the action's own Custom Data fields
  // under `customData` alongside a large flat object of standard contact/
  // opportunity/location fields — confirmed live (2026-08-16) via raw body
  // logging. Falls back to top-level for direct/manual POSTs (e.g. curl tests).
  const body = req.body?.customData || req.body || {};
  const { contactId, businessName, websiteUrl, email, phone } = body;

  if (!contactId || !websiteUrl) {
    return res.status(400).json({ error: "contactId and websiteUrl are required" });
  }

  // Webhooks shouldn't be left hanging — ack immediately, do the work async, and
  // let notifyDemoReady() carry the result back into GHL when it's done.
  res.status(202).json({ accepted: true });

  enqueue(`demo ${contactId}`, () => runPipeline({ contactId, businessName, websiteUrl, email, phone }));
});

// One shared bot means only one pipeline may prime it at a time — two runs
// interleaving would leave the bot primed with a mix of two businesses. Every
// pipeline run goes through this single-file queue. In-memory, so a restart
// drops anything still waiting (GHL won't resend; check Render logs).
let queueTail = Promise.resolve();
let queueLength = 0;
function enqueue(label, job) {
  queueLength++;
  if (queueLength > 1) console.log(`[queue] ${label} waiting — ${queueLength - 1} ahead of it`);
  queueTail = queueTail
    .then(job)
    .catch((err) => console.error(`[queue] ${label} failed:`, err))
    .finally(() => queueLength--);
}

const defaultNotifier = { ready: notifyDemoReady, needsReview: notifyNeedsReview };

async function runPipeline({ contactId, businessName, websiteUrl, email, phone, preferGivenName = false }, notifier = defaultNotifier) {
  const { ready: notifyDemoReady, needsReview: notifyNeedsReview } = notifier;
  console.log(`[pipeline] ${contactId}: scraping ${websiteUrl}`);
  let scrape;
  try {
    scrape = await scrapeSite(websiteUrl);
  } catch (err) {
    // Network-level failures (DNS, timeout, connection reset, empty response)
    // throw from Playwright's page.goto() rather than returning a bad
    // httpStatus — confirmed live (2026-08-22) via httpstat.us/404, which
    // returns net::ERR_EMPTY_RESPONSE instead of a clean 404. Without this,
    // the whole pipeline crashed before ever reaching the quality gate, so
    // notifyNeedsReview() never ran and nothing told the agency to follow up.
    console.warn(`[pipeline] ${contactId}: scrape failed — ${err.message}`);
    await notifyNeedsReview({
      contactId,
      businessName: businessName || "this business",
      reasons: [`Site could not be reached: ${err.message}`],
      email,
    });
    return;
  }
  // Applicants type their business name on the form, which beats whatever
  // the scraper guessed from the page title/headline (confirmed live
  // 2026-12-05: voxaiworks.com scraped as "AI-Powered Voice Receptionists for
  // Local Businesses").
  scrape.businessName = (preferGivenName && businessName) || scrape.businessName || businessName || "your business";
  // The quality gate must judge the SITE, so it sees only the site's own
  // phone — the CRM/form phone filled in below would otherwise let a dead or
  // empty site pass the "no content at all" check.
  const sitePhone = scrape.phone;
  scrape.phone = scrape.phone || phone || "";

  // LLM extraction runs BEFORE the gate: plenty of real small-business sites
  // (GHL/Wix/Squarespace) describe their services in prose, not as a list the
  // DOM heuristics can see. Confirmed live 2026-12-05: voxaiworks.com failed
  // the old DOM-only gate, while the LLM pulled 5 services and 8 FAQs from it.
  console.log(`[pipeline] ${contactId}: LLM extraction pass`);
  const llmExtraction = await extractWithLLM(scrape);

  const quality = assessScrapeQuality({ ...scrape, phone: sitePhone }, llmExtraction);
  if (!quality.ok) {
    console.warn(`[pipeline] ${contactId}: quality gate failed — ${quality.reasons.join(" ")}`);
    await notifyNeedsReview({ contactId, businessName: scrape.businessName, reasons: quality.reasons, email });
    return;
  }

  const content = buildKnowledgeContent(scrape, llmExtraction);

  markPrimed(contactId, content.variables.businessName);

  console.log(`[pipeline] ${contactId}: priming knowledge base + agent`);
  await primeSharedBot(content);

  console.log(`[pipeline] ${contactId}: saving demo page data`);
  await saveDemoPageData(contactId, content);
  const shortCode = await assignShortCode(contactId);
  const demoLink = getDemoUrl(shortCode);
  await waitUntilShortCodeSearchable(shortCode, contactId);

  console.log(`[pipeline] ${contactId}: notifying GHL — ${demoLink}`);
  await notifyDemoReady({ contactId, demoLink, businessName: content.variables.businessName, email });

  console.log(`[pipeline] ${contactId}: done`);
  return { status: "ready", demoLink };
}

// ---------------------------------------------------------------------------
// Beta applicant bridge.
//
// The Apply form lives in the Vox Ai Works sub-account, but the demo bot, its
// custom fields and its short links all live in Demo Studio (GHL_PIT_TOKEN is
// scoped to Demo Studio only). So the "Beta Applicant Intake" workflow in Vox
// Ai Works POSTs the applicant here; we copy them into Demo Studio, run the
// normal pipeline there, and report the result back to Vox Ai Works through
// an Inbound Webhook (VOX_APPLICANT_CALLBACK_URL), matched on email/phone.
// Demo Studio's own "demo ready" workflow is NOT fired for applicants, so
// they never get a second, differently branded message from Demo Studio.
// ---------------------------------------------------------------------------

/** Turns whatever the applicant typed in "Website or Instagram" into either a
 * scrapeable URL or a reason we can't build the demo automatically. */
export function classifyWebsite(raw) {
  const value = String(raw || "").trim();
  if (!value) return { kind: "none", reason: "No website was given on the application." };
  const lower = value.toLowerCase();
  const social = ["instagram.com", "instagr.am", "facebook.com", "fb.com", "tiktok.com", "linktr.ee", "yelp.com", "google.com/maps", "maps.app.goo.gl", "g.page"];
  const hit = social.find((d) => lower.includes(d));
  if (hit || lower.startsWith("@")) {
    return { kind: "social", reason: `Applicant gave a social/listing page (${value}) instead of a website. Build this demo by hand.` };
  }
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value.replace(/^\/+/, "")}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname.includes(".") || /\s/.test(value)) throw new Error("no domain");
    return { kind: "website", url: url.toString() };
  } catch {
    return { kind: "none", reason: `"${value}" doesn't look like a website address.` };
  }
}

function secretMatches(given) {
  const expected = config.inboundWebhookSecret;
  if (!expected || !given) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function notifyVox(payload) {
  if (!config.voxApplicantCallbackUrl) {
    console.warn(`[applicant] VOX_APPLICANT_CALLBACK_URL not set — result not sent back:`, payload);
    return;
  }
  const res = await fetch(config.voxApplicantCallbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`Callback to Vox Ai Works failed: ${res.status} ${await res.text().catch(() => "")}`);
  }
}

app.post("/applicant", (req, res) => {
  // Fails closed: this endpoint triggers a scrape + LLM call and reprimes the
  // shared demo bot, so it must not be callable by anyone who finds the URL.
  if (!config.inboundWebhookSecret) {
    console.error("[applicant] INBOUND_WEBHOOK_SECRET is not set — refusing all applicant webhooks");
    return res.status(503).json({ error: "not configured" });
  }
  const body = { ...(req.body || {}), ...(req.body?.customData || {}) };
  if (!secretMatches(req.get("x-vox-secret") || body.secret)) {
    return res.status(401).json({ error: "bad secret" });
  }

  const fullName = String(body.name || body.full_name || "").trim();
  const [firstFromFull, ...restFromFull] = fullName.split(/\s+/);
  const applicant = {
    voxContactId: body.vox_contact_id || body.contact_id || "",
    firstName: body.first_name || firstFromFull || "",
    lastName: body.last_name || restFromFull.join(" ") || "",
    email: String(body.email || "").trim(),
    phone: String(body.phone || "").trim(),
    businessName: String(body.business_name || body.company_name || "").trim(),
    website: body.website || "",
  };
  const present = Object.entries(applicant).filter(([, v]) => v).map(([k]) => k);
  console.log(`[applicant] received fields: ${present.join(", ")} (customData keys: ${Object.keys(req.body?.customData || {}).join(", ")})`);
  if (!applicant.email && !applicant.phone) {
    return res.status(400).json({ error: "email or phone is required" });
  }

  res.status(202).json({ accepted: true });
  enqueue(`applicant ${applicant.email || applicant.phone}`, () => runApplicant(applicant));
});

async function runApplicant(applicant) {
  const { email, phone, businessName, voxContactId } = applicant;
  const base = { email, phone, business_name: businessName, vox_contact_id: voxContactId };
  const site = classifyWebsite(applicant.website);
  const reportNeedsReview = (reasons) =>
    notifyVox({ ...base, status: "needs_review", demo_link: "", reasons: reasons.join(" ") });

  try {
    const contact = await upsertContact({
      firstName: applicant.firstName,
      lastName: applicant.lastName,
      email,
      phone,
      businessName,
      websiteUrl: site.url || String(applicant.website || ""),
      tags: ["beta-applicant"],
    });
    const contactId = contact?.id;
    if (!contactId) throw new Error("Demo Studio upsert returned no contact id");
    console.log(`[applicant] ${email || phone}: Demo Studio contact ${contactId} (${site.kind})`);

    if (site.kind !== "website") {
      await reportNeedsReview([site.reason]);
      return;
    }

    const result = await runPipeline(
      { contactId, businessName, websiteUrl: site.url, email, phone, preferGivenName: true },
      {
        ready: ({ demoLink }) => notifyVox({ ...base, status: "ready", demo_link: demoLink, reasons: "" }),
        needsReview: ({ reasons }) => reportNeedsReview(reasons),
      }
    );
    console.log(`[applicant] ${email || phone}: ${result?.status || "needs_review"}`);
  } catch (err) {
    // Anything unexpected (GHL API error, LLM failure) still reaches Danny as
    // "needs review" instead of the applicant silently never getting a demo.
    console.error(`[applicant] ${email || phone}: failed —`, err);
    await reportNeedsReview([`Demo engine error: ${err.message}`]).catch((e) =>
      console.error(`[applicant] could not report failure back to Vox Ai Works:`, e.message)
    );
  }
}

// Hit by the demo page's tracking beacon on first real interaction (blueprint §3.5).
// This just relays to GHL's own inbound-webhook workflow — point BEACON_FORWARD_URL
// at a *second* GHL inbound webhook (the one wired to move the stage to
// "AI Mockup Opened"), separate from GHL_DEMO_READY_WEBHOOK_URL.
app.post("/beacon", async (req, res) => {
  const forwardUrl = process.env.BEACON_FORWARD_URL;
  if (!forwardUrl) {
    console.warn("[beacon] BEACON_FORWARD_URL not set — logging only:", req.body);
    return res.status(202).end();
  }
  try {
    await fetch(forwardUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req.body),
    });
  } catch (err) {
    console.error("[beacon] forward failed:", err.message);
  }
  res.status(202).end();
});

app.listen(config.port, () => {
  console.log(`Demo engine listening on :${config.port}`);
});
