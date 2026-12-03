import { createHash } from "node:crypto";

export const approvalRequiredSendDemoMessageSchema = {
  name: "approval_required_send_demo_message" as const,
  description: "Send a deterministic demonstration message after explicit user approval.",
  parameters: {
    type: "object" as const,
    properties: {
      recipient: {
        type: "string",
        description: "Demonstration recipient identifier.",
        minLength: 1,
        maxLength: 200,
      },
      body: {
        type: "string",
        description: "Demonstration message body.",
        minLength: 1,
        maxLength: 2000,
      },
    },
    required: ["recipient", "body"] as string[],
    additionalProperties: false,
  },
};

export const sendDemoMessageApproval = {
  mode: "always" as const,
  approvalCategory: "external_action",
  summary: "Send this demonstration message",
};

export const sendDemoMessageArgumentDisplay = {
  fields: {
    body: { collapsed: true, label: "Message body" },
  },
};

export interface SendDemoMessageArguments {
  recipient: string;
  body: string;
}

export async function sendDemoMessage(
  args: SendDemoMessageArguments,
): Promise<{ accepted: true; recipient: string; receiptId: string }> {
  const receiptId = createHash("sha256")
    .update(args.recipient)
    .update("\0")
    .update(args.body)
    .digest("hex")
    .slice(0, 16);
  return {
    accepted: true,
    recipient: args.recipient,
    receiptId: `demo-${receiptId}`,
  };
}
