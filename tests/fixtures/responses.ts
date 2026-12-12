import type { ResponsesResult } from "~/lib/types/responses"

// Replayed history with Copilot-issued IDs and ciphertext, which the input
// item contract types leave untyped.
export const replayedCopilotInput: Array<Record<string, unknown>> = [
  { type: "message", role: "user", id: "msg_1", content: "hello" },
  {
    type: "reasoning",
    id: "rs_1",
    summary: [],
    encrypted_content: "reasoning-cipher",
  },
  {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "shell",
    arguments: "{}",
    encrypted_content: "call-cipher",
  },
  {
    type: "function_call_output",
    id: "fco_1",
    call_id: "call_1",
    output: "ok",
  },
  {
    type: "message",
    role: "assistant",
    id: "msg_2",
    content: [{ type: "output_text", text: "done" }],
    encrypted_content: "message-cipher",
  },
  { type: "compaction", id: "cmp_1", encrypted_content: "compaction-cipher" },
  { type: "message", role: "user", content: "next" },
]

export const replayedCopilotInputWithoutState: Array<Record<string, unknown>> =
  [
    { type: "message", role: "user", content: "hello" },
    {
      type: "function_call",
      call_id: "call_1",
      name: "shell",
      arguments: "{}",
    },
    { type: "function_call_output", call_id: "call_1", output: "ok" },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "done" }],
    },
    { type: "message", role: "user", content: "next" },
  ]

export const createResponsesResult = (model: string): ResponsesResult => ({
  created_at: 0,
  error: null,
  id: "resp-test",
  incomplete_details: null,
  instructions: null,
  metadata: null,
  model,
  object: "response",
  output: [],
  output_text: "",
  parallel_tool_calls: false,
  status: "completed",
  temperature: null,
  tool_choice: "auto",
  tools: [],
  top_p: null,
  usage: null,
})
