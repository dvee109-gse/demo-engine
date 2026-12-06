import { config } from "../src/config.js";
import { createContact, deleteContact } from "../src/ghlAdmin.js";

// Weekly automated end-to-end check (.github/workflows/weekly-smoke-test.yml).
// Creates a real test contact, POSTs directly to the deployed /demo endpoint
// (bypassing GHL's "Send Mockup" pipeline-stage-drag trigger — that specific
// link can only be exercised by actually dragging a card in the GHL UI, which
// needs a browser; this test covers everything downstream of it: scraping,
// LLM extraction, and saving the demo), waits for the pipeline to
// actually finish, and verifies it got that far. Always deletes the test
// contact afterward, success or failure.
//
// IMPORTANT — do not use createContact()'s businessName/websiteUrl custom
// fields as the "pipeline finished" signal: createContact() writes those
// itself, synchronously, at creation time — they're on the contact before the
// pipeline even starts, so checking for them proves nothing (confirmed live,
// 2026-09-09: the first version of this script did exactly that and passed in
// under half a second, faster than a real scrape could possibly finish).
// Instead this polls GET /health's `lastBuilt`, which server.js only sets
// once the real pipeline has saved the demo — a genuine "this contact's
// pipeline actually executed" signal. It's a single shared value, so a real
// prospect's demo finishing at the exact same moment could overwrite it first;
// unlikely at a fixed early-morning schedule, and it would only cause a (safe)
// false failure alert, not a missed real failure. The request sets
// activate:false, so the test business is never loaded into the shared bot
// and can't end a real prospect's demo (src/demoSession.js).
//
// Uses an @example.com email deliberately — those can't receive real mail
// (confirmed in scripts/seedTestLead.js's own comment), so this never spams a
// real inbox on a weekly schedule. That also means it can't verify the actual
// sent email's rendering the way a human test can — this checks that the
// demo-engine pipeline itself (the most fragile part: live scraping + LLM
// extraction) completed successfully, not the separate GHL workflow's merge
// tags (see the business-name-fix project memory for that class of bug,
// which needs a human/browser check, not this).
//
// Exits non-zero on any failure so the GitHub Actions scheduled run fails and
// the repo owner gets GitHub's automatic failure-notification email.

const TEST_WEBSITE_URL = "https://capitalprotect.net";
const TEST_BUSINESS_NAME = "Capital Protection Group";
const POLL_INTERVAL_MS = 5000;
const POLL_TIMEOUT_MS = 3 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPipeline(contactId) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const health = await fetch(`${config.demoBaseUrl}/health`).then((r) => r.json());
    if (health.lastBuilt?.contactId === contactId) return health.lastBuilt;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out after ${POLL_TIMEOUT_MS / 1000}s waiting for /health to show this contact's demo as built — the pipeline likely failed partway through (scrape or LLM extraction). Check Render logs.`
  );
}

async function main() {
  const suffix = Date.now().toString().slice(-7);
  const email = `smoke-test-${Date.now()}@example.com`;
  let contactId;

  try {
    console.log("Creating test contact...");
    const contact = await createContact({
      firstName: "Smoke",
      lastName: `Test-${suffix.slice(-4)}`,
      email,
      phone: `+1555${suffix}`,
      businessName: TEST_BUSINESS_NAME,
      websiteUrl: TEST_WEBSITE_URL,
    });
    contactId = contact.contact?.id || contact.id;
    console.log(`Created contact: ${contactId}`);

    console.log("POSTing to /demo to trigger the real pipeline...");
    const res = await fetch(`${config.demoBaseUrl}/demo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contactId,
        businessName: TEST_BUSINESS_NAME,
        websiteUrl: TEST_WEBSITE_URL,
        email,
        // Build only: never load the test business into the shared bot, which
        // would end a real prospect's active demo (src/demoSession.js).
        activate: false,
      }),
    });
    if (res.status !== 202) {
      throw new Error(`/demo returned ${res.status} (expected 202): ${await res.text().catch(() => "")}`);
    }

    console.log("Waiting for the pipeline to actually run (scrape + LLM extraction)...");
    const primed = await waitForPipeline(contactId);
    console.log(`Pipeline completed — built demo for businessName="${primed.businessName}".`);
    console.log("Smoke test PASSED.");
  } finally {
    if (contactId) {
      console.log(`Cleaning up test contact ${contactId}...`);
      await deleteContact(contactId).catch((err) =>
        console.warn(`Cleanup failed (not fatal, but a stray test contact remains): ${err.message}`)
      );
    }
  }
}

main().catch((err) => {
  console.error(`Smoke test FAILED: ${err.message}`);
  process.exit(1);
});
