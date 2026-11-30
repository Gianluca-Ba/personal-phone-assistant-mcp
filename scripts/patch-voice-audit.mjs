// Apply only the audit fixes to the verified production Voice source map.
// Never substitutes the staging Voice bridge or changes its configuration.
import { readFileSync } from "node:fs";

const stagedBridgePath = new URL(
  "../workers/voice/src/bridge.mjs",
  import.meta.url,
);

function replaceOne(source, from, to) {
  if (source.split(from).length !== 2)
    throw new Error("Unrecognized production Voice audit patch point");
  return source.replace(from, to);
}

function section(source, start, end) {
  if (source.split(start).length !== 2)
    throw new Error("Unrecognized start of production Voice audit section");
  const index = source.indexOf(start);
  const last = source.indexOf(end, index + start.length);
  if (last < 0)
    throw new Error("Unrecognized end of production Voice audit section");
  return source.slice(index, last);
}

export function patchVoiceAuditBridge(original) {
  if (
    original.includes("spokenBoundaryViolation") ||
    !original.includes("this.env.PHONE_STATUS")
  )
    throw new Error(
      "Use the verified private-callback Voice release as the audit baseline",
    );
  const testedBridge = readFileSync(stagedBridgePath, "utf8");
  const methods = section(
    testedBridge,
    "  stopLocalMedia() {",
    "  async onWebhook(event) {",
  );
  const boundary = section(
    testedBridge,
    "        if (!response.suppressed && response.bytes) {\n          const boundary = spokenBoundaryViolation(",
    "        if (response.overlongAudio && !response.suppressed) {",
  );
  const recipientGate = section(
    testedBridge,
    "      if (\n        this.context.dialogue_candidate_observed &&\n        !this.controller.hold &&\n        !this.controller.menu?.isIvr\n      ) {\n        if (declinesEmail(text))",
    "      this.silence.activity();",
  );
  let source =
    'import { configuredSpokenNames, outboundSpokenBoundaries, spokenBoundaryViolation } from "./spoken-boundaries.mjs";\n' +
    'import { declinesEmail, requestsEmail } from "./spelling.mjs";\n' +
    original;
  source = replaceOne(
    source,
    "  async onWebhook(event) {",
    methods + "  async onWebhook(event) {",
  );
  source = replaceOne(
    source,
    "        if (response.overlongAudio && !response.suppressed) {",
    boundary + "        if (response.overlongAudio && !response.suppressed) {",
  );
  source = replaceOne(
    source,
    "    if (!listening) {\n      this.silence.activity();",
    "    if (!listening) {\n" +
      recipientGate +
      "      this.silence.activity();",
  );
  source = replaceOne(
    source,
    "    await this.bindCall(payload.call_control_id);\n    if (",
    `    const hangup = event.event_type === "call.hangup";
    if (hangup && this.context.call_id && this.context.call_id === payload.call_control_id)
      this.stopLocalMedia();
    else await this.bindCall(payload.call_control_id);
    if (hangup) this.stopLocalMedia();
    if (`,
  );
  const oldDelivery = section(
    source,
    "      await this.callback(\n        this.context.failure",
    '      await this.recordEvent("hangup_completed",',
  );
  source = replaceOne(
    source,
    oldDelivery,
    `      const status = this.context.failure
        ? "failed"
        : statusForEnd(payload, !!this.context.answered_at);
      this.context.terminal_at ??= event.occurred_at;
      this.context.terminal_status ??= {
        status,
        duration: Number.isFinite(duration) ? duration : null,
        finished_at: this.now(),
        retry_at: this.now(),
        attempts: 0,
        delivered: false,
        failure_detail: this.context.failure === "ivr_transition_timeout"
          ? "ivr_transition_timeout" : null,
      };
      await this.persist();
`,
  );
  const oldCleanup = section(
    source,
    "      this.context.terminal_at = event.occurred_at;",
    "    } else if (",
  );
  source = replaceOne(
    source,
    oldCleanup,
    `      const delivered = await this.deliverTerminalStatus().catch(() => false);
      if (!delivered) return json({ error: "Status delivery pending" }, 503);
`,
  );
  return replaceOne(
    source,
    "    if (created) console.info(JSON.stringify(entry));",
    `    if (created) console.info(JSON.stringify({ event, at: entry.at }));`,
  );
}

export function patchVoiceAuditIndex(source) {
  return replaceOne(
    source,
    "  async alarm() {\n    this.bridge.ended = true;",
    "  async alarm() {\n    if (await this.bridge.handleTerminalAlarm()) return;\n    this.bridge.ended = true;",
  );
}
