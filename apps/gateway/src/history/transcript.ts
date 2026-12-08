export type ToolStep = {
  callId: string;
  name: string;
  arguments: unknown;
  result?: { id: string; text: string; isError: boolean };
};

export type TranscriptEntry = {
  /** Stable public identifier of the original transcript entry. */
  id: string;
  role: "user" | "assistant";
  author?: { id?: string; name?: string };
  text: string;
  timestamp?: number;
  /** Channel the request came from, when known. */
  surface?: string;
  /** Stands in for a background event or digest note; never an indexed request. */
  digest?: true;
  toolCalls?: ToolStep[];
};
