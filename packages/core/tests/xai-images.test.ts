import { describe, expect, test } from "bun:test"

import {
  translateXaiImageEditJson,
  translateXaiImageGeneration,
  XaiImagesRequestError,
} from "@copilot-api/core/xai-images"

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
)

describe("xAI image request translation", () => {
  test.each(["grok-imagine-image", "grok-imagine-image-pro"])(
    "omits unsupported quality for %s in generations and edits",
    (model) => {
      expect(
        translateXaiImageGeneration({ prompt: "ok", quality: "hd" }, model)
          .quality,
      ).toBeUndefined()
      expect(
        translateXaiImageEditJson(
          { image: "https://example.com/a.png", prompt: "ok", quality: "high" },
          model,
        ).quality,
      ).toBeUndefined()
    },
  )

  test("maps an OpenAI generation body onto the configured model", () => {
    expect(
      translateXaiImageGeneration(
        {
          background: "transparent",
          model: "gpt-image-1",
          n: 2,
          prompt: "a red apple",
          quality: "HIGH",
          response_format: "b64_json",
          size: "1792x1024",
        },
        "grok-imagine-image-2.0",
      ),
    ).toEqual({
      aspect_ratio: "16:9",
      model: "grok-imagine-image-2.0",
      n: 2,
      prompt: "a red apple",
      quality: "medium",
      resolution: "2k",
      response_format: "b64_json",
    })
  })

  test("lets an explicit aspect ratio win and derives 1k from a square size", () => {
    expect(
      translateXaiImageGeneration(
        {
          aspect_ratio: "9:16",
          prompt: "portrait",
          resolution: "1k",
          size: "1024x1024",
        },
        "grok-imagine-image",
      ),
    ).toEqual({
      aspect_ratio: "9:16",
      model: "grok-imagine-image",
      prompt: "portrait",
      resolution: "1k",
      response_format: "b64_json",
    })
  })

  test("rejects generation bodies xAI cannot accept", () => {
    expect(() => translateXaiImageGeneration([], "model")).toThrow(
      XaiImagesRequestError,
    )
    expect(() => translateXaiImageGeneration({ prompt: " " }, "model")).toThrow(
      "prompt is required",
    )
    expect(() =>
      translateXaiImageGeneration({ n: 11, prompt: "ok" }, "model"),
    ).toThrow("n must be an integer from 1 to 10")
    expect(() =>
      translateXaiImageGeneration({ prompt: "ok", stream: true }, "model"),
    ).toThrow("xAI image requests do not support streaming")
    expect(() =>
      translateXaiImageGeneration(
        { aspect_ratio: "5:4", prompt: "ok" },
        "model",
      ),
    ).toThrow("aspect_ratio must be a supported xAI ratio")
  })

  test("keeps an explicit url response format", () => {
    expect(
      translateXaiImageGeneration(
        { prompt: "ok", response_format: "url" },
        "grok-imagine-image",
      ).response_format,
    ).toBe("url")
  })

  test("sends multiple JSON references and rejects masks or too many images", () => {
    const images = [
      { image_url: "https://example.com/a.png" },
      { image_url: "data:image/jpeg;base64,/9j/AA==" },
    ]
    const payload = translateXaiImageEditJson(
      { prompt: "combine them", images },
      "grok-imagine-image-2.0",
    )
    expect(payload.image).toBeUndefined()
    expect(payload.images).toEqual([
      { type: "image_url", url: "https://example.com/a.png" },
      { type: "image_url", url: "data:image/jpeg;base64,/9j/AA==" },
    ])
    expect(() =>
      translateXaiImageEditJson(
        {
          prompt: "cut it",
          images,
          mask: { image_url: "https://example.com/mask.png" },
        },
        "model",
      ),
    ).toThrow("xAI image edits do not support mask")
    expect(() =>
      translateXaiImageEditJson(
        {
          prompt: "too many",
          images: Array.from({ length: 6 }, (_, index) => ({
            image_url: `https://example.com/${index}.png`,
          })),
        },
        "model",
      ),
    ).toThrow("xAI image edits accept at most 5 images")
  })

  test("translates a JSON edit image", () => {
    expect(
      translateXaiImageEditJson(
        {
          image: { b64_json: png.toString("base64"), mime_type: "image/png" },
          model: "gpt-image-1",
          prompt: "paint it",
        },
        "grok-imagine-image-2.0",
      ).image,
    ).toEqual({
      type: "image_url",
      url: "data:image/png;base64," + png.toString("base64"),
    })
    expect(() =>
      translateXaiImageEditJson({ prompt: "missing image" }, "model"),
    ).toThrow("image is required")
  })

  test("translates OpenAI JSON images[].image_url references used by imagegen", () => {
    const dataUrl = "data:image/png;base64," + png.toString("base64")
    expect(
      translateXaiImageEditJson(
        { images: [{ image_url: dataUrl }], prompt: "make it green" },
        "grok-imagine-image-2.0",
      ).image,
    ).toEqual({ type: "image_url", url: dataUrl })
    expect(
      translateXaiImageEditJson(
        {
          images: [
            { image_url: dataUrl },
            { image_url: "https://example.com/a.png" },
          ],
          prompt: "combine them",
        },
        "grok-imagine-image-2.0",
      ).images,
    ).toEqual([
      { type: "image_url", url: dataUrl },
      { type: "image_url", url: "https://example.com/a.png" },
    ])
    expect(() =>
      translateXaiImageEditJson(
        { images: [{ file_id: "file-test" }], prompt: "ok" },
        "model",
      ),
    ).toThrow("file_id is not supported")
  })
})
