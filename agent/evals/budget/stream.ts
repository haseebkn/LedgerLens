import type { RawUsage } from "../../src/lib/usage.js";

/**
 * Inspect the SSE stream as the SDK reads it. Do not accumulate completion text
 * or log individual events. Only a complete message has final cumulative usage.
 */
export function meterStream(response: Response, settle: (usage?: RawUsage) => void, expectedModel?: string): Response {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usage: RawUsage | undefined;
  let sawOutput = false;

  function readEvent(line: string) {
    if (!line.startsWith("data:")) return;
    const event = JSON.parse(line.slice(5));
    if (event.type === "message_start") {
      if (expectedModel && event.message.model !== expectedModel) {
        throw new Error("Unexpected model in evaluation stream.");
      }
      usage = event.message.usage;
    } else if (event.type === "message_delta" && usage && event.usage) {
      // Delta fields are cumulative. Some providers omit unchanged fields or
      // supply null, so retain the corresponding message_start values.
      usage = { ...usage, ...Object.fromEntries(Object.entries(event.usage).filter(([, value]) => value != null)) };
      if (event.usage.output_tokens != null) sawOutput = true;
    } else if (event.type === "message_stop") {
      settle(sawOutput ? usage : undefined);
    } else if (event.type === "error") {
      throw new Error("Evaluation provider stream error.");
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          readEvent(buffer + decoder.decode());
          settle(); // Truncation is uncertain unless message_stop already settled.
          controller.close();
          return;
        }
        buffer += decoder.decode(part.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) readEvent(line);
        controller.enqueue(part.value);
      } catch {
        settle();
        controller.error(new Error("Unable to reconcile evaluation stream."));
        await reader.cancel().catch(() => {});
      }
    },
    cancel() {
      settle();
      return reader.cancel();
    },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}
