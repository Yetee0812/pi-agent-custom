import { describe, expect, it } from "vitest";
import { GatewayReportExtractor, unavailableReportExtractor } from "../../src/memory/report-extract.js";
import { DomainError } from "../../src/runtime/service.js";

function jsonResponse(content: string, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status });
}

function makeExtractor(content: string, status = 200, onCall?: (body: string) => void) {
  return new GatewayReportExtractor({
    baseUrl: "https://gw.example/v1",
    modelId: "test-model",
    apiKey: "k-test",
    fetchImpl: async (_url, init) => {
      onCall?.(String(init?.body));
      return jsonResponse(content, status);
    },
  });
}

async function errorOf(promise: Promise<unknown>): Promise<DomainError> {
  return (await promise.then(() => null, (err) => err)) as DomainError;
}

describe("GatewayReportExtractor", () => {
  it("文本提取：调用网关并解析出化验项", async () => {
    const content = JSON.stringify({
      observed_date: "2026-05-12",
      summary: "血脂偏高，建议复查",
      items: [
        { item_name: "总胆固醇", value_text: "5.8", unit: "mmol/L", ref_range: "3.1-5.7", uncertain: false },
        { item_name: "低密度脂蛋白", uncertain: true },
      ],
    });
    const extractor = makeExtractor(content);
    const result = await extractor.extract({ text: "总胆固醇 5.8 mmol/L" });
    expect(result.observed_date).toBe("2026-05-12");
    expect(result.summary).toBe("血脂偏高，建议复查");
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({ item_name: "总胆固醇", value_text: "5.8", unit: "mmol/L", certainty: "determined" });
    expect(result.items[1]!.certainty).toBe("uncertain");
  });

  it("请求体：URL、鉴权头、模型与 token 预算符合网关要求", async () => {
    let requestUrl = "";
    let requestBody = "";
    const extractor = new GatewayReportExtractor({
      baseUrl: "https://gw.example/v1/",
      modelId: "test-model",
      apiKey: "k-test",
      fetchImpl: async (url, init) => {
        requestUrl = String(url);
        requestBody = String(init?.body);
        return jsonResponse('{"observed_date": null, "summary": "", "items": []}');
      },
    });
    await extractor.extract({ text: "报告原文" });
    expect(requestUrl).toBe("https://gw.example/v1/chat/completions");
    expect(requestBody).toContain('"model":"test-model"');
    expect(requestBody).toContain('"max_tokens":4000');
  });

  it("图片提取：请求体带 data URL", async () => {
    let requestBody = "";
    const extractor = makeExtractor('{"observed_date": null, "summary": "", "items": []}', 200, (body) => {
      requestBody = body;
    });
    const result = await extractor.extract({ imageBase64: "aGVsbG8=", imageMime: "image/jpeg" });
    expect(requestBody).toContain("data:image/jpeg;base64,aGVsbG8=");
    expect(result.items).toEqual([]);
  });

  it("模型输出坏 JSON：抛 EXTRACT_BAD_JSON", async () => {
    const extractor = makeExtractor("我觉得这是张体检报告，但没法解析。");
    const err = await errorOf(extractor.extract({ text: "报告" }));
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("EXTRACT_BAD_JSON");
  });

  it("网关返回错误：抛 EXTRACT_HTTP_ERROR", async () => {
    const extractor = makeExtractor("{}", 502);
    const err = await errorOf(extractor.extract({ text: "报告" }));
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("EXTRACT_HTTP_ERROR");
  });

  it("网络失败：抛 EXTRACT_FAILED", async () => {
    const extractor = new GatewayReportExtractor({
      apiKey: "k-test",
      fetchImpl: async () => {
        throw new Error("boom");
      },
    });
    const err = await errorOf(extractor.extract({ text: "报告" }));
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("EXTRACT_FAILED");
  });

  it("未配置 API key：抛 EXTRACTOR_UNAVAILABLE，不发起请求", async () => {
    const extractor = new GatewayReportExtractor({ apiKey: undefined });
    const err = await errorOf(extractor.extract({ text: "报告" }));
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe("EXTRACTOR_UNAVAILABLE");
  });

  it("unavailableReportExtractor：测试桩直接抛 503", async () => {
    const err = await errorOf(unavailableReportExtractor().extract({ text: "报告" }));
    expect(err).toBeInstanceOf(DomainError);
    expect(err.status).toBe(503);
  });
});
