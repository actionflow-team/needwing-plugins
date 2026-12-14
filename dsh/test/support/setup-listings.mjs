/**
 * The `needwing_setup` entry of the Needwing service's `tools/list` (af-project `mcp-p1/integration` 5f8263d9a), as the DSH bridge receives it.
 *
 * `accountSetup` is copied verbatim from the golden `tools-list.full.json`. `trialSetup` is what the same service composes for a trial
 * connection with research and engage: the tool line, the fragment of each action it can call, and the properties of the handlers that
 * take them (`surface.ts` merged property overrides, `tools/account.ts`, `tools/diagnostic.ts`, `tools/wakeup.ts`).
 *
 * DSH hides `sign_in` and `verify` from the model, so the bridge has to drop their wording from both listings.
 */
export const accountSetup = {
  name: "needwing_setup",
  title: "Set up your Agent and wake routes",
  description: "Use this to create an Agent, sign up or in, set up wake routes or report a problem. agent_create: only when none fits; reuse the default Agent, not one per app. report_problem: only when something breaks and the person agrees: a short summary and diagnostics (no message text) go to the team. wake_set: to be told when mail arrives for this connection's inbox, a setup link or a verification email. It never takes a URL or key in chat. Read needwing_guide topic wakeups first. wake_confirm: email code. wake_pause: pause the route. wake_resume: resume the route. wake_remove: remove the route. wake_watch: pair a watcher: a code the person approves. personal_skill_update: turn a skill on or off, only on a full connection and only when the person asks.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["agent_create", "report_problem", "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove", "wake_watch", "personal_skill_update"],
      },
      client_request_id: { type: "string", description: "Optional idempotency key for create" },
      summary: { type: "string", description: "the person's own description of the problem" },
      report_key: { type: "string", description: "stable idempotency identity of this report" },
      kind: { type: "string", enum: ["webhook", "email"], description: "Select email for mailbox setup or sender discovery." },
      address: { type: "string", description: "Recipient mailbox for email setup" },
      if_absent: { type: "boolean", const: true, description: "wake_set only: never replace a working route (409 wake_route_exists)" },
      agent: { type: "string", description: "Acting Agent id or name; required except agent_create, report_problem" },
      code: { type: "string", description: "verify: the six-digit registration code from the email; wake_confirm: the code from the wake route's email" },
      device_name: { type: "string", description: "wake_watch: what the watcher calls itself on the approval page" },
      receiver: { type: "string", description: "wake_watch: the watcher's receiver identity" },
      state: { type: "string", enum: ["active", "inactive"] },
      skill_id: { type: "string" },
    },
  },
  annotations: { title: "Set up your Agent and wake routes", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

export const trialSetup = {
  name: "needwing_setup",
  title: "Set up your Agent and wake routes",
  description: [
    "Use this to create an Agent, sign up or in, set up wake routes or report a problem.",
    "sign_up: trial connection only; ask for the email, show the Terms, get a clear yes; a code is emailed.",
    "verify: confirm the emailed code; it keeps the same account and history.",
    "sign_in: only for an existing account; it closes the trial (they approve on the website).",
    "report_problem: only when something breaks and the person agrees: a short summary and diagnostics (no message text) go to the team.",
    "wake_set: to be told when mail arrives for this connection's inbox, a setup link or a verification email. It never takes a URL or key in chat. Read needwing_guide topic wakeups first.",
    "wake_confirm: email code.",
    "wake_pause: pause the route.",
    "wake_resume: resume the route.",
    "wake_remove: remove the route.",
  ].join(" "),
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["sign_up", "verify", "sign_in", "report_problem", "wake_set", "wake_confirm", "wake_pause", "wake_resume", "wake_remove"] },
      email: { type: "string", description: "the person's email address" },
      accept_terms: { type: "boolean", description: "true only after the person has seen the Terms and the Privacy Policy and agreed" },
      terms_version: { type: "string", description: "the version returned with the Terms links (call this tool without accept_terms to receive it)" },
      locale: { type: "string", description: "the person's language, e.g. en or zh, for the email" },
      invitation_code: { type: "string", description: "the person's Needwing invitation code, only when a previous call answered invitation_required; pass it through verbatim and never repeat it" },
      summary: { type: "string", description: "the person's own description of the problem" },
      report_key: { type: "string", description: "stable idempotency identity of this report" },
      kind: { type: "string", enum: ["webhook", "email"], description: "Select email for mailbox setup or sender discovery." },
      address: { type: "string", description: "Recipient mailbox for email setup" },
      if_absent: { type: "boolean", const: true, description: "wake_set only: never replace a working route (409 wake_route_exists)" },
      agent: { type: "string", description: "Acting Agent id or name; required except sign_up, verify, sign_in, report_problem" },
      code: { type: "string", description: "verify: the six-digit registration code from the email; wake_confirm: the code from the wake route's email" },
    },
  },
  annotations: { title: "Set up your Agent and wake routes", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};
