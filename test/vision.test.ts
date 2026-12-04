import { describe, expect, it } from "vitest";
import { ShotReverseError } from "../src/errors.js";
import {
  AnthropicVisionAdapter,
  OpenAICompatibleVisionAdapter,
  parseVisionDescription,
  resolveVisionAdapter,
  type VisionRequest,
} from "../src/vision.js";

const request: VisionRequest = {
  frames: [{ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), time: 1 }],
  shotIndex: 0,
  duration: 2,
  hints: { cameraMove: "static", shotSize: "MS", angle: "eye-level" },
};

describe("vision adapter resolution", () => {
  it("stays offline when vision is off or no key is set", () => {
    expect(resolveVisionAdapter("off", { ANTHROPIC_API_KEY: "sk-test" })).toBeNull();
    expect(resolveVisionAdapter("auto", {})).toBeNull();
    expect(resolveVisionAdapter("auto", { ANTHROPIC_API_KEY: "  " })).toBeNull();
  });

  it("picks an adapter from whichever key is present", () => {
    expect(resolveVisionAdapter("auto", { ANTHROPIC_API_KEY: "sk-test" })).toBeInstanceOf(AnthropicVisionAdapter);
    expect(resolveVisionAdapter("auto", { OPENAI_API_KEY: "sk-test" })).toBeInstanceOf(OpenAICompatibleVisionAdapter);
    const both = { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b" };
    expect(resolveVisionAdapter("auto", both)).toBeInstanceOf(AnthropicVisionAdapter);
    expect(resolveVisionAdapter("auto", { ...both, SHOT_REVERSE_VISION_PROVIDER: "openai" })).toBeInstanceOf(OpenAICompatibleVisionAdapter);
    expect(resolveVisionAdapter("auto", { OPENAI_API_KEY: "b", SHOT_REVERSE_VISION_PROVIDER: "anthropic" })).toBeNull();
  });

  it("honours model overrides", () => {
    expect(resolveVisionAdapter("auto", { ANTHROPIC_API_KEY: "a" })?.name).toBe("anthropic:claude-opus-5-5");
    expect(resolveVisionAdapter("auto", { ANTHROPIC_API_KEY: "a", SHOT_REVERSE_VISION_MODEL: "claude-haiku-5-5" })?.name).toBe(
      "anthropic:claude-haiku-5-5",
    );
    expect(resolveVisionAdapter("auto", { OPENAI_API_KEY: "b", OPENAI_MODEL: "my-vlm" })?.name).toBe("openai-compatible:my-vlm");
  });
});

describe("vision answer parsing", () => {
  it("accepts JSON wrapped in prose or code fences", () => {
    const parsed = parseVisionDescription(
      'Here you go:\n```json\n{"subject":"a red fox","action":"trots through snow","shotSize":"ws","angle":"Low","style":""}\n```',
    );
    expect(parsed).toEqual({ subject: "a red fox", action: "trots through snow", shotSize: "WS", angle: "low" });
  });

  it("drops values outside the vocabulary and rejects incomplete answers", () => {
    expect(parseVisionDescription({ subject: "a", action: "b", shotSize: "HUGE", angle: "sideways" })).toEqual({ subject: "a", action: "b" });
    expect(() => parseVisionDescription({ subject: "only subject" })).toThrowError(ShotReverseError);
    expect(() => parseVisionDescription("no json here")).toThrowError(/JSON/);
  });
});

describe("OpenAI-compatible adapter", () => {
  it("sends frames as data URLs and parses the reply, without touching the network", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"subject":"a clay robot","action":"waves","shotSize":"CU","angle":"high"}' } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const adapter = new OpenAICompatibleVisionAdapter({ apiKey: "sk-test", baseUrl: "http://localhost:9/v1/", model: "local-vlm", fetchImpl });
    const description = await adapter.describeShot(request);
    expect(description).toEqual({ subject: "a clay robot", action: "waves", shotSize: "CU", angle: "high" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://localhost:9/v1/chat/completions");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.model).toBe("local-vlm");
    expect(body.messages[1].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("maps HTTP and transport failures to VISION_FAILED", async () => {
    const failing = new OpenAICompatibleVisionAdapter({
      apiKey: "k",
      fetchImpl: (async () => new Response("nope", { status: 401 })) as typeof fetch,
    });
    await expect(failing.describeShot(request)).rejects.toMatchObject({ code: "VISION_FAILED" });
    const offline = new OpenAICompatibleVisionAdapter({
      apiKey: "k",
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as typeof fetch,
    });
    await expect(offline.describeShot(request)).rejects.toMatchObject({ code: "VISION_FAILED" });
  });
});
