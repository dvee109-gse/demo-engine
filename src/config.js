import "dotenv/config";

function required(name, value) {
  if (!value) {
    console.warn(`[config] ${name} is not set — related functionality will fail until it is.`);
  }
  return value;
}

export const config = {
  port: Number(process.env.PORT || 3000),
  demoBaseUrl: (process.env.DEMO_BASE_URL || "").replace(/\/$/, ""),
  // The shared demo line (rings the Demo Studio Voice AI agent). Shown as the
  // big "Call" button on every demo page; the phone call is the main way
  // prospects try the demo (Danny, 2026-12-05), the browser widgets are 2nd.
  demoPhoneNumber: process.env.DEMO_PHONE_NUMBER || "+18776105117",

  ghl: {
    pitToken: required("GHL_PIT_TOKEN", process.env.GHL_PIT_TOKEN),
    locationId: required("GHL_LOCATION_ID", process.env.GHL_LOCATION_ID),
    apiBaseUrl: process.env.GHL_API_BASE_URL || "https://services.leadconnectorhq.com",
    apiVersion: process.env.GHL_API_VERSION || "2021-07-28",
    kbApiVersion: process.env.GHL_KB_API_VERSION || "v3",
    knowledgeBaseId: required("GHL_KNOWLEDGE_BASE_ID", process.env.GHL_KNOWLEDGE_BASE_ID),
    agentId: required("GHL_AGENT_ID", process.env.GHL_AGENT_ID),
    voiceAgentId: process.env.GHL_VOICE_AGENT_ID || "",
    chatWidgetEmbed: process.env.GHL_CHAT_WIDGET_EMBED || "",
    // Separate embed from the chat widget — GHL's "Voice AI Chat Widget" is its
    // own Sites > Chat Widgets entry (Agent tab -> Voice AI Agent), a WebRTC
    // browser mic widget distinct from the text chat widget above.
    voiceWidgetEmbed: process.env.GHL_VOICE_WIDGET_EMBED || "",
    demoReadyWebhookUrl: required("GHL_DEMO_READY_WEBHOOK_URL", process.env.GHL_DEMO_READY_WEBHOOK_URL),
    needsReviewWebhookUrl: process.env.GHL_NEEDS_REVIEW_WEBHOOK_URL || "",

    // Custom field IDs from setup:fields — needed to write values into them
    // (GHL's contact customFields update takes field IDs, not fieldKeys).
    fieldIds: {
      websiteUrl: process.env.GHL_FIELD_WEBSITE_URL_ID || "",
      businessName: process.env.GHL_FIELD_BUSINESS_NAME_ID || "",
      // Repurposed to store a small JSON blob (logoUrl/primaryColor/heroText)
      // so demo pages can be rebuilt on every request — see demoPageBuilder.js.
      servicesSummary: process.env.GHL_FIELD_SERVICES_SUMMARY_ID || "",
      // Short random code for the /d/:code short-link route — see server.js.
      shortCode: process.env.GHL_FIELD_SHORT_CODE_ID || "",
    },
  },

  inboundWebhookSecret: process.env.INBOUND_WEBHOOK_SECRET || "",

  // Beta applicant bridge (POST /applicant in server.js). The Apply form lives
  // in the Vox Ai Works sub-account; the demo bot lives in Demo Studio. This is
  // the Inbound Webhook URL of the Vox Ai Works workflow that receives the
  // result (demo link, or "needs review") and writes it onto the applicant.
  // Going back through an Inbound Webhook means no second API token is needed
  // for the Vox Ai Works sub-account.
  voxApplicantCallbackUrl: process.env.VOX_APPLICANT_CALLBACK_URL || "",

  // Optional: LLM extraction pass (src/llmExtractor.js) enriches services/FAQ
  // content for sites that don't structure it in scrapeable markup. Falls
  // back to DOM-only extraction if unset — see llmExtractor.js.
  llm: {
    apiKey: process.env.ANTHROPIC_API_KEY || "",
    model: process.env.ANTHROPIC_MODEL || "claude-opus-5",
  },
};
