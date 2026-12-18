import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming, Usage as ApiUsage } from "@anthropic-ai/sdk/resources/messages/messages";
import { type Usage } from "./cost.js";
import { RequestStopped, type RequestGate } from "./errors.js";

export type ModelResponse = {
  text: string;
  stopReason: string;
  usage: Usage;
  inferenceGeo: string | null;
};

/**
 * One page request. With a gate, the gate is asked right before every HTTP request the SDK makes, its own
 * automatic retries included. A no aborts the call (the SDK does not retry an aborted call) and throws
 * RequestStopped. A gate that throws also aborts, and its error is thrown. Without a gate nothing changes.
 * `fetch` replaces the network in tests.
 */
export async function readAnthropicPage(
  request: MessageCreateParamsNonStreaming,
  apiKey: string,
  options: { beforeRequest?: RequestGate; fetch?: typeof globalThis.fetch } = {},
): Promise<ModelResponse> {
  const gate = options.beforeRequest;
  const base = options.fetch;
  const stop = new AbortController();
  let stopped: { error: unknown } | null = null;
  const client =
    gate === undefined && base === undefined
      ? new Anthropic({ apiKey })
      : new Anthropic({
          apiKey,
          fetch: async (url: string | URL | Request, init?: RequestInit) => {
            if (gate !== undefined) {
              let allowed: boolean;
              try {
                allowed = await gate();
              } catch (error) {
                stopped = { error };
                stop.abort();
                throw error;
              }
              if (!allowed) {
                stopped = { error: new RequestStopped() };
                stop.abort();
                throw stopped.error;
              }
            }
            return (base ?? globalThis.fetch)(url, init);
          },
        });
  let message: Message;
  try {
    message = gate === undefined ? await client.messages.create(request) : await client.messages.create(request, { signal: stop.signal });
  } catch (error) {
    if (stopped !== null) throw (stopped as { error: unknown }).error;
    throw error;
  }
  return {
    text: textOf(message),
    stopReason: message.stop_reason ?? "",
    usage: usageOf(message.usage),
    inferenceGeo: message.usage.inference_geo,
  };
}

function textOf(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function usageOf(usage: ApiUsage): Usage {
  const cache = usage.cache_creation;
  return {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_5m_tokens: cache === null ? (usage.cache_creation_input_tokens ?? 0) : cache.ephemeral_5m_input_tokens,
    cache_1h_tokens: cache === null ? 0 : cache.ephemeral_1h_input_tokens,
    cache_read_tokens: usage.cache_read_input_tokens ?? 0,
  };
}
