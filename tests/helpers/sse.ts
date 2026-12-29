/**
 * Downstream Responses API SSE parsing and invariant assertions.
 *
 * Lets tests validate explicit `event:`/`data:` framing, contiguous
 * `sequence_number`s and the single terminal event (`response.completed` or
 * `response.failed`).
 */

export class SSEEvent {
  readonly event: string | null;
  readonly data: any;
  readonly rawData: string;

  constructor(event: string | null, data: any, rawData: string) {
    this.event = event;
    this.data = data;
    this.rawData = rawData;
  }

  get type(): string {
    if (typeof this.data === "object" && this.data !== null && !Array.isArray(this.data)) {
      const value = (this.data as Record<string, unknown>).type;
      return typeof value === "string" ? value : "";
    }
    return "";
  }
}

/** Parse an SSE body into events, validating the `event:`/`data:` framing. */
export function parseSse(input: string | Uint8Array): SSEEvent[] {
  const text = typeof input === "string" ? input : new TextDecoder("utf-8").decode(input);
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.trim().length > 0 && !normalized.endsWith("\n\n")) {
    throw new Error(
      `SSE body does not end with a blank-line frame terminator: ${JSON.stringify(normalized.slice(-80))}`,
    );
  }
  const events: SSEEvent[] = [];
  for (const frame of normalized.split("\n\n")) {
    if (frame.trim().length === 0) continue;
    let eventName: string | null = null;
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        if (eventName !== null) {
          throw new Error(`multiple event: lines in one frame: ${JSON.stringify(frame)}`);
        }
        const value = line.slice("event:".length);
        eventName = value.startsWith(" ") ? value.slice(1) : value;
      } else if (line.startsWith("data:")) {
        const value = line.slice("data:".length);
        dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
      } else {
        throw new Error(`unexpected SSE line ${JSON.stringify(line)} in frame ${JSON.stringify(frame)}`);
      }
    }
    if (eventName === null) {
      throw new Error(`SSE frame without event: line: ${JSON.stringify(frame)}`);
    }
    if (dataLines.length === 0) {
      throw new Error(`SSE frame without data: line: ${JSON.stringify(frame)}`);
    }
    const raw = dataLines.join("\n");
    events.push(new SSEEvent(eventName, JSON.parse(raw), raw));
  }
  return events;
}

/**
 * Validate framing/sequencing invariants and return the terminal event.
 */
export function assertSseInvariants(events: Iterable<SSEEvent>): SSEEvent {
  const eventList = [...events];
  if (eventList.length === 0) throw new Error("no SSE events were emitted");
  const terminal: SSEEvent[] = [];
  eventList.forEach((event, index) => {
    if (event.event !== event.type) {
      throw new Error(
        `event: header ${JSON.stringify(event.event)} does not match data.type ${JSON.stringify(event.type)} at index ${index}`,
      );
    }
    if (!Number.isInteger(event.data?.sequence_number)) {
      throw new Error(`missing or non-integer sequence_number: ${JSON.stringify(event.data)}`);
    }
    if (event.data.sequence_number !== index) {
      throw new Error(`sequence_number ${event.data.sequence_number} !== event index ${index}`);
    }
    if (event.type === "response.completed" || event.type === "response.failed") {
      terminal.push(event);
    }
  });
  if (terminal.length !== 1) {
    throw new Error(
      `expected exactly one terminal event, got ${eventList
        .map((event, index) => `${event.type}@${index}`)
        .join(", ")}`,
    );
  }
  if (eventList[eventList.length - 1] !== terminal[0]) {
    throw new Error(`terminal event ${terminal[0]!.type} is not the last event`);
  }
  return terminal[0]!;
}

export function typesOf(events: Iterable<SSEEvent>): string[] {
  return [...events].map((event) => event.type);
}

export function responseOutput(terminal: SSEEvent): any[] {
  return terminal.data.response.output;
}
