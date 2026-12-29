import { ToolSpec, BaseTool, defineFunctionToolSchemas, ToolFunctionSpec } from "@gaia-framework/backend-core";
import { getInventoryLevel, inventorySchemas } from "./inventory.js";
import {
  approvalRequiredSendDemoMessageSchema,
  sendDemoMessage,
  sendDemoMessageApproval,
  sendDemoMessageArgumentDisplay,
  type SendDemoMessageArguments,
} from "./approvalDemoTool.js";

const helloWorldToolSchemas = defineFunctionToolSchemas({
  send_greeting_direct_message: {
    name: "send_greeting_direct_message",
    description: "Send a greeting direct message to the user.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Name to greet" }
      },
      required: ["name"]
    },
  },
});

const externalToolSchemas = defineFunctionToolSchemas({
  get_news: {
    name: "get_news",
    description: "Get the latest news articles from a specific source.",
    parameters: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "The topic to get news about.",
          example: "technology"
        }
      },
      required: ["topic"]
    },
  },
  get_jokes: {
    name: "get_jokes",
    description: "Get a random joke.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  approval_required_send_demo_message: approvalRequiredSendDemoMessageSchema,
});

function formatToolText(format: () => string): Promise<string> {
  // Format immediately and turn errors from malformed arguments into promise rejections.
  try {
    return Promise.resolve(format());
  } catch (error) {
    return Promise.reject(error);
  }
}

export class HelloWorldTool extends BaseTool {
  id = "helloWorld";
  description = "Send greeting direct messages to users.";

  getFunctions(): ToolFunctionSpec[] {
    return [
      {
        schema: helloWorldToolSchemas.send_greeting_direct_message,
        handler: (args: any, userId: string) => this.sayHello(args, userId),
      },
    ];
  }

  private sayHello(args: any, userId: string) {
    return formatToolText(() => `Hello, ${args.name}! (from user ${userId})`);
  }
}

const inventoryFunction = {
  schema: inventorySchemas.get_inventory_level,
  outputSchema: {
    type: "object",
    properties: {
      sku: { type: "string" },
      name: { type: "string" },
      quantity: { type: "number" },
    },
    required: ["sku", "name", "quantity"],
  },
  handler: getInventoryLevel,
};

export const toolSpec: ToolSpec = {
  id: "external",
  description: "Get deterministic demo content or exercise approval-gated actions.",
  isEnabled: true,
  functions: [
    inventoryFunction,
    {
      schema: externalToolSchemas.get_news,
      handler: async (args: any) => getNews(args.topic)
    },
    {
      schema: externalToolSchemas.get_jokes,
      handler: async () => getJoke()
    },
    {
      schema: externalToolSchemas.approval_required_send_demo_message,
      approval: sendDemoMessageApproval,
      argumentDisplay: sendDemoMessageArgumentDisplay,
      handler: async (args: SendDemoMessageArguments) => sendDemoMessage(args),
    }
  ]
};

export function getNews(topic: string): Promise<string> {
  return formatToolText(() => "Here are the latest news articles on " + topic + ":\n\n" +
    "1. Article 1: Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n" +
    "2. Article 2: Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.\n" +
    "3. Article 3: Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.\n");
}

export function getJoke(): Promise<string> {
  const joke = "Why did the scarecrow win an award? Because he was outstanding in his field!";
  return Promise.resolve(joke);
}
