/** The messages between the server and the process that runs the code */

export interface ErrorData {
  name: string;
  message: string;
  // What the errors of the client tell, and code compares: their code, the HTTP status, the network failure
  code?: string;
  statusCode?: number;
  networkCode?: string;
  cause?: ErrorData;
  errors?: ErrorData[];
}

export interface StreamStatus {
  state: unknown;
  retryCount: unknown;
}

export interface RunMessage {
  type: "run";
  code: string;
  commandNames: string[];
  maxOutputLength: number;
}

export type ParentMessage =
  | RunMessage
  | ({ type: "reply"; id: number; streamId?: number; streamStatus?: StreamStatus } & (
      | { ok: true; value: unknown }
      | { ok: false; error: ErrorData }
    ))
  | { type: "event"; streamId: number; listenerId: number; args: unknown[]; streamStatus: StreamStatus };

export type ChildMessage =
  | { type: "send"; id: number; name: string; params: unknown }
  | { type: "stream"; id: number; name: string; params: unknown }
  | { type: "streamCall"; id: number; streamId: number; method: string; args: unknown[] }
  | { type: "listen"; streamId: number; listenerId: number; method: string; eventType?: string }
  | { type: "console"; line: string }
  | { type: "memory"; bytes: number }
  | { type: "done"; ok: boolean; text: string; omitted: number };
