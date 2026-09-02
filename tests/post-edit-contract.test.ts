import { describe, expect, it } from "vitest";
import {
  buildPostEditRequest,
  parsePostEditResponse,
  parsePostEditSse,
  POST_EDIT_OUTPUT_SCHEMA,
  POST_EDIT_REASONING_EFFORT,
} from "../electron/services/CodexAuthBroker";

describe("post-edit output contract", () => {
  it("uses correctedText as its only required field", () => {
    expect(POST_EDIT_OUTPUT_SCHEMA.required).toEqual(["correctedText"]);
    expect(Object.keys(POST_EDIT_OUTPUT_SCHEMA.properties)).toEqual(["correctedText"]);
    expect(POST_EDIT_OUTPUT_SCHEMA).not.toHaveProperty("additionalProperties");
  });

  it("builds one stateless direct Responses request", () => {
    const request = buildPostEditRequest("타임리스 입력", "앞 문장에는 Typeless가 있다") as {
      model: string;
      store: boolean;
      stream: boolean;
      input: Array<{ content: Array<{ text: string }> }>;
      reasoning: { effort: string };
      text: { format: { strict: boolean; schema: unknown } };
    };

    expect(request.model).toBe("gpt-5.6-luna");
    expect(request.store).toBe(false);
    expect(request.stream).toBe(true);
    expect(request.reasoning.effort).toBe("medium");
    expect(POST_EDIT_REASONING_EFFORT).toBe("medium");
    expect(request.input[0]?.content[0]?.text).toContain(
      "<editing_context>앞 문장에는 Typeless가 있다</editing_context>",
    );
    expect(request.input[0]?.content[0]?.text).toContain(
      "<transcript>타임리스 입력</transcript>",
    );
    expect(request.text.format.strict).toBe(false);
    expect(request.text.format.schema).toBe(POST_EDIT_OUTPUT_SCHEMA);
    expect(request).not.toHaveProperty("threadId");
    expect(request).not.toHaveProperty("previous_response_id");
  });

  it("uses explicitly selected model and reasoning effort", () => {
    const request = buildPostEditRequest(
      "설정 확인",
      "",
      "gpt-5.6-sol",
      "xhigh",
    ) as { model: string; reasoning: { effort: string } };

    expect(request.model).toBe("gpt-5.6-sol");
    expect(request.reasoning.effort).toBe("xhigh");
  });

  it("parses correctedText and ignores unrelated response fields", () => {
    expect(parsePostEditResponse(JSON.stringify({
      correctedText: "Typeless 입력",
      ignored: "not used by the app",
    }))).toBe("Typeless 입력");
  });

  it("rejects a response without correctedText", () => {
    expect(() => parsePostEditResponse("{}"))
      .toThrow("did not include correctedText");
  });

  it("parses correctedText from direct Responses SSE deltas", () => {
    const payload = JSON.stringify({ correctedText: "Typeless 입력" });
    const splitAt = 18;
    const sse = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: payload.slice(0, splitAt) })}`,
      "",
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: payload.slice(splitAt) })}`,
      "",
      `data: ${JSON.stringify({ type: "response.completed" })}`,
      "",
    ].join("\n");

    expect(parsePostEditSse(sse)).toBe("Typeless 입력");
  });
});
