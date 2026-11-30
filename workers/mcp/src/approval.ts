import { WorkerEntrypoint } from "cloudflare:workers";
import { type OutboundEnv, type OwnerProof } from "./outbound";
import { z } from "zod";
// Compatibility tombstone: the already-deployed auth Worker still binds this entrypoint.
// Retaining it lets us deploy MCP alone while permanently disabling old web approvals.
export class ApprovalServer extends WorkerEntrypoint {
  async describeTicket() {
    throw new Error("WEB_APPROVAL_REMOVED");
  }
  async confirmTicket() {
    throw new Error("WEB_APPROVAL_REMOVED");
  }
}

// Bound directly to the production owner portal. There is no HTTP route to
// this entrypoint and neither OAuth clients nor the model get the signing key.
export class OwnerApprovalServer extends WorkerEntrypoint<OutboundEnv> {
  private gate(rawId: string) {
    const id = z.string().uuid().parse(rawId);
    return this.env.OUTBOUND_GATE.get(
      this.env.OUTBOUND_GATE.idFromName(`approval:${id}`),
    );
  }

  async describeOutboundApproval(id: string) {
    try {
      return await this.gate(id).describeOwnerApproval(id);
    } catch (error) {
      if (
        error instanceof Error &&
        ["NOT_PENDING_APPROVAL", "DESTINATION_NOT_ALLOWED"].includes(
          error.message,
        )
      )
        return null;
      throw error;
    }
  }

  async recordOutboundApproval(id: string, digest: string, proof: OwnerProof) {
    z.string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(digest);
    return this.gate(id).recordOwnerApproval(id, digest, proof);
  }
}
