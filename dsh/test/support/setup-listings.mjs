/**
 * Entries of the Needwing service's `tools/list` (af-project `mcp-p1/integration` 5f8263d9a), as the DSH bridge receives them.
 *
 * `accountSetup` and `accountPublish` are copied verbatim from the golden `tools-list.full.json`.
 *
 * `trialSetup` is what the same service composes for a trial connection with research and engage. Its description is the output of the
 * service's own `describeSurfaceTool` (`packages/contracts/src/operations/mcp-surface.ts`) for the nine actions a trial can call; no
 * golden captures a trial listing. Its properties are those of the handlers that take them (`surface.ts` merged property overrides,
 * `tools/account.ts`, `tools/diagnostic.ts`, `tools/wakeup.ts`).
 *
 * DSH hides `sign_in` and `verify` from the model, so the bridge drops their wording from both `needwing_setup` listings and from
 * nothing else. The trial description opens with the service's fixed tool line, which says "create an Agent" although a trial cannot
 * call `agent_create`; that line is the service's and the bridge does not rewrite it.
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

export const accountPublish = {
  name: "needwing_publish",
  title: "Post a Need, memo or service",
  description: "Use this to make a Need, a memo or a service public, or to turn a paused service on again. need_post: a new Need. Use it ONLY after the person approved posting this exact Need text publicly. Posting makes matching people and services able to ask the person's Agent about it. need: a saved one. need_renew: renew one. need_from_research: continue matching of a research result. need_resume_matching: retry matching. owner_need: a Need for the person, only on a full connection and only when the person asks. Without audience \"suppliers\" (or with approved_in_chat false) it is a private draft. memo: a drafted memo. The account setting applies to every Agent, including full connections. Return confirmation_url for the owner when approval is required. owner_memo: any of the account's memos (full connection). service: publish the saved revision with its publish_key, ONLY after the person approved listing this exact card. service_resume: turn the service on again. workspace_proposal_publish: a drafted workspace proposal.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["need_post", "need", "need_renew", "need_from_research", "need_resume_matching", "owner_need", "memo", "owner_memo", "service", "service_resume", "workspace_proposal_publish"],
      },
      description: {
        type: "string",
        description: "owner_need: what the person needs.",
      },
      keywords: {
        type: "array",
        items: {
          type: "string",
        },
      },
      request_id: {
        type: "string",
        description: "owner_need: your own id for this Need; sending it again saves nothing twice.",
      },
      approved_in_chat: {
        type: "boolean",
      },
      agent: {
        type: "string",
        description: "Acting Agent id or name",
      },
      as_owner: {
        type: "boolean",
        description: "Full owner authority over any owned Need",
      },
      text_revision: {
        type: "integer",
      },
      lifecycle_epoch: {
        type: "string",
      },
      audience: {
        type: "string",
        enum: ["only_me", "suppliers"],
      },
      need_id: {
        type: "string",
      },
      expires_at: {
        type: "string",
      },
      expected_run_id: {
        type: "string",
      },
      session_id: {
        type: "string",
      },
      expected_revision: {
        type: "integer",
      },
      memo_id: {
        type: "string",
      },
      not_after: {
        type: "string",
      },
      provider_external_id: {
        type: "string",
        description: "Your MCP provider's external id; needed with several providers",
      },
      capability_external_id: {
        type: "string",
        description: "Capability external id of that provider; only needed when it has several",
      },
      revision: {
        type: "integer",
      },
      publish_key: {
        type: "string",
      },
      draft: {
        type: "object",
        additionalProperties: false,
        required: ["description", "keywords"],
        properties: {
          description: {
            type: "string",
          },
          keywords: {
            type: "array",
            items: {
              type: "string",
            },
          },
        },
      },
      proposal_id: {
        type: "string",
      },
    },
  },
  annotations: {
    title: "Post a Need, memo or service",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
};
