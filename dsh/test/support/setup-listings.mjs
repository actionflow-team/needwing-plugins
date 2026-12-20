/**
 * Entries of the Needwing service's `tools/list`, as the DSH bridge receives them.
 *
 * `accountSetup` and `accountPublish5` are the Needwing 5.0.0 surface (service 5.x, one-sentence Intent `text`): copied verbatim from
 * the service's own golden `tools-list.full.json` of its MCP surface, the listing a full connection receives.
 *
 * `accountPublish` is explicitly the older Needwing 4.0.0 (two-line) publish fixture, kept to test compatibility narrowing against an
 * older listing.
 *
 * `trialSetup` is synthetic: what an older service composed for a trial connection, from that service's own `describeSurfaceTool` wording
 * for the nine actions a trial could call (no golden captures a trial listing). Its properties are those of the handlers that take them.
 * The 4.0.0 service lists nothing for a connection that is not an account, so this listing exists only to keep the bridge's narrowing
 * under test.
 *
 * DSH hides `sign_in` and `verify` from the model, so the bridge drops their wording from both `needwing_setup` listings and from
 * nothing else. The trial description opens with the service's fixed tool line, which says "create an Agent" although a trial cannot
 * call `agent_create`; that line is the service's and the bridge does not rewrite it.
 */
export const accountSetup = {
  "name": "needwing_setup",
  "title": "Set up your Agent and wake routes",
  "description": "Agent setup. agent_create: reuse the default Agent unless none fits. mailbox_register: register the mailbox. wake_set: webhook only when the person asks for it (a developer), or bot email. It never takes a URL or key in chat. Read needwing_guide topic wakeups first. wake_confirm: email code. wake_pause: pause. wake_resume: resume. wake_remove: remove. wake_watch: pair a watcher, or approve a hook's code. report_problem: only if the person agrees: a short summary and diagnostics, no messages.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "action"
    ],
    "properties": {
      "action": {
        "type": "string",
        "enum": [
          "agent_create",
          "mailbox_register",
          "wake_set",
          "wake_confirm",
          "wake_pause",
          "wake_resume",
          "wake_remove",
          "wake_watch",
          "report_problem"
        ]
      },
      "client_request_id": {
        "type": "string",
        "description": "Optional idempotency key for create"
      },
      "provider_external_id": {
        "type": "string"
      },
      "capability_external_id": {
        "type": "string"
      },
      "display_name": {
        "type": "string"
      },
      "reply_window_seconds": {
        "type": "integer"
      },
      "channel": {
        "const": "mcp"
      },
      "purpose": {
        "const": "ask"
      },
      "conversation": {
        "type": "object",
        "description": "max_concurrent and accepts_proposals"
      },
      "agent": {
        "type": "string",
        "description": "Acting Agent id or name; required except agent_create, report_problem"
      },
      "kind": {
        "type": "string",
        "enum": [
          "webhook",
          "email"
        ],
        "description": "email: a host's bot mailbox only."
      },
      "address": {
        "type": "string",
        "description": "Recipient mailbox for email setup"
      },
      "if_absent": {
        "type": "boolean",
        "const": true,
        "description": "wake_set only: never replace a working route (409 wake_route_exists)"
      },
      "code": {
        "type": "string",
        "description": "wake_confirm: the route's one-time emailed code; wake_watch: the plugin hook's code"
      },
      "device_name": {
        "type": "string",
        "description": "Watcher name"
      },
      "receiver": {
        "type": "string",
        "description": "Watch receiver"
      },
      "summary": {
        "type": "string",
        "description": "Problem in their words"
      },
      "report_key": {
        "type": "string",
        "description": "Report retry id"
      }
    }
  },
  "annotations": {
    "title": "Set up your Agent and wake routes",
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": false,
    "openWorldHint": true
  }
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

/** Historical `needwing_setup` fixture keeping the retired `verify: six-digit code` description from before 5.0.0. */
export const accountSetupLegacyCode = {
  ...accountSetup,
  inputSchema: {
    ...accountSetup.inputSchema,
    properties: {
      ...accountSetup.inputSchema.properties,
      code: {
        type: "string",
        description: "verify: six-digit code; wake_confirm: wake route's emailed code; wake_watch: the hook's code",
      },
    },
  },
};

/** Old Needwing 4.0.0 (two-line) `needwing_publish` fixture. Use `accountPublish5` for current 5.0.0 behavior. */
export const accountPublish = {
  "name": "needwing_publish",
  "title": "Post an Intent or a memo",
  "description": "Use this to post an Intent or a memo (a public page about the person). Write the want line (description) and the offer line (have_text) as plain sentences in the person's own words, each carrying its own direction. intent_post: a new Intent, matched with others (audience public also lists it on their page); an offer names its answering Agent and can be ongoing (no end date); from_research names the run it came from. Use it when the person's request asked for the post (their words, nothing private); then show them the exact text and how to change or close it. intent_publish: a saved revision. intent_renew: renew one for 14 days. memo_publish: a drafted memo. The account setting applies to every Agent, including full connections. Return confirmation_url for the owner when approval is required.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "action"
    ],
    "properties": {
      "action": {
        "type": "string",
        "enum": [
          "intent_post",
          "intent_publish",
          "intent_renew",
          "memo_publish"
        ]
      },
      "answering_agent_id": {
        "type": [
          "string",
          "null"
        ],
        "description": "the Agent that answers an offer (its public id)"
      },
      "ongoing": {
        "type": "boolean",
        "description": "an offer with no end date"
      },
      "description": {
        "type": [
          "string",
          "null"
        ],
        "description": "description or have_text: one natural sentence"
      },
      "have_text": {
        "type": [
          "string",
          "null"
        ],
        "description": "the offer line"
      },
      "have_keywords": {
        "type": [
          "array",
          "null"
        ],
        "items": {
          "type": "string"
        }
      },
      "money_terms": {
        "type": [
          "string",
          "null"
        ],
        "enum": [
          "no_money",
          "share_costs",
          "i_pay",
          "i_charge",
          "negotiable",
          null
        ]
      },
      "money_amount": {
        "type": [
          "string",
          "null"
        ]
      },
      "money_currency": {
        "type": [
          "string",
          "null"
        ]
      },
      "places_total": {
        "type": [
          "integer",
          "null"
        ]
      },
      "until_at": {
        "type": [
          "string",
          "null"
        ],
        "description": "ISO expiry"
      },
      "where_when": {
        "type": [
          "string",
          "null"
        ],
        "description": "Place, time"
      },
      "note": {
        "type": [
          "string",
          "null"
        ],
        "description": "Unscored"
      },
      "keywords": {
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "request_id": {
        "type": "string",
        "description": "same on retry"
      },
      "audience": {
        "type": "string",
        "enum": [
          "only_me",
          "matches",
          "public"
        ]
      },
      "approved_in_chat": {
        "type": "boolean"
      },
      "from_research": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "session_id",
          "run_id"
        ],
        "properties": {
          "session_id": {
            "type": "string"
          },
          "run_id": {
            "type": "string"
          }
        }
      },
      "agent": {
        "type": "string",
        "description": "Acting Agent id or name"
      },
      "as_owner": {
        "type": "boolean",
        "description": "Full owner authority over any Intent of the account"
      },
      "text_revision": {
        "type": "integer"
      },
      "lifecycle_epoch": {
        "type": "string"
      },
      "intent_id": {
        "type": "string"
      },
      "expires_at": {
        "type": "string"
      },
      "expected_revision": {
        "type": "integer"
      },
      "memo_id": {
        "type": "string"
      }
    }
  },
  "annotations": {
    "title": "Post an Intent or a memo",
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  }
};

/** Current Needwing 5.0.0 (one-sentence Intent `text`) `needwing_publish` listing from `tools-list.full.json`. */
export const accountPublish5 = {
  "name": "needwing_publish",
  "title": "Post an Intent or a memo",
  "description": "Use this to post an Intent or a memo (a public page about the person). Write the Intent as one plain sentence (text) in the person's own words. intent_post: a new Intent, matched with others (audience public also lists it on their page); an Intent with an answering Agent can be ongoing (no end date); from_research names the run it came from. Use it when the person's request asked for the post (their words, nothing private); then show them the exact text and how to change or close it. intent_publish: a saved revision. intent_renew: renew one for 14 days. memo_publish: a drafted memo. The account setting applies to every Agent, including full connections. Return confirmation_url for the owner when approval is required.",
  "inputSchema": {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "action"
    ],
    "properties": {
      "action": {
        "type": "string",
        "enum": [
          "intent_post",
          "intent_publish",
          "intent_renew",
          "memo_publish"
        ]
      },
      "answering_agent_id": {
        "type": [
          "string",
          "null"
        ],
        "description": "the Agent that answers the Intent (its public id)"
      },
      "ongoing": {
        "type": "boolean",
        "description": "open with no end date"
      },
      "text": {
        "type": "string",
        "description": "one sentence, in the person's own words"
      },
      "money_terms": {
        "type": [
          "string",
          "null"
        ],
        "enum": [
          "no_money",
          "share_costs",
          "i_pay",
          "i_charge",
          "negotiable",
          null
        ]
      },
      "money_amount": {
        "type": [
          "string",
          "null"
        ]
      },
      "money_currency": {
        "type": [
          "string",
          "null"
        ]
      },
      "places_total": {
        "type": [
          "integer",
          "null"
        ]
      },
      "until_at": {
        "type": [
          "string",
          "null"
        ],
        "description": "ISO expiry"
      },
      "where_when": {
        "type": [
          "string",
          "null"
        ],
        "description": "Place, time"
      },
      "note": {
        "type": [
          "string",
          "null"
        ],
        "description": "Private"
      },
      "request_id": {
        "type": "string",
        "description": "same on retry"
      },
      "audience": {
        "type": "string",
        "enum": [
          "only_me",
          "matches",
          "public"
        ]
      },
      "approved_in_chat": {
        "type": "boolean"
      },
      "from_research": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "session_id",
          "run_id"
        ],
        "properties": {
          "session_id": {
            "type": "string"
          },
          "run_id": {
            "type": "string"
          }
        }
      },
      "agent": {
        "type": "string",
        "description": "Acting Agent id or name"
      },
      "as_owner": {
        "type": "boolean",
        "description": "Full owner authority over any Intent of the account"
      },
      "text_revision": {
        "type": "integer"
      },
      "lifecycle_epoch": {
        "type": "string"
      },
      "intent_id": {
        "type": "string"
      },
      "expires_at": {
        "type": "string"
      },
      "expected_revision": {
        "type": "integer"
      },
      "memo_id": {
        "type": "string"
      }
    }
  },
  "annotations": {
    "title": "Post an Intent or a memo",
    "readOnlyHint": false,
    "destructiveHint": true,
    "idempotentHint": true,
    "openWorldHint": true
  }
};
