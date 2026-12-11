import { describe, expect, it } from "vitest";
import { describeError, maaxError } from "./errors";

/**
 * No service effect is executed here: `errors.ts` reaches Effect only through the
 * `Schema.TaggedError` base class of `MaaxError`. Every test goes through the module's
 * own `maaxError` factory and `describeError`, whose signatures the rewrite keeps.
 */

describe("maaxError", () => {
  it("renders an Error cause as its message", () => {
    expect(maaxError("导入 MaaCore 失败", new Error("ENOENT: no such file")).detail).toBe("ENOENT: no such file");
  });

  it("keeps a string cause verbatim and leaves the detail absent without a cause", () => {
    expect(maaxError("失败", "原始文本").detail).toBe("原始文本");
    expect(maaxError("失败").detail).toBeUndefined();
    expect(maaxError("失败", undefined).detail).toBeUndefined();
  });

  it("renders a plain object cause as JSON", () => {
    expect(maaxError("开始任务失败", { code: 500, reason: "busy" }).detail).toBe('{"code":500,"reason":"busy"}');
  });

  it("never throws on a circular cause", () => {
    const cause: Record<string, unknown> = { code: 1 };
    cause.self = cause;
    expect(maaxError("失败", cause).detail).toBe("[object Object]");
  });

  it("never throws when the cause refuses to serialize", () => {
    const cause = {
      toJSON() {
        throw new Error("nope");
      },
    };
    expect(maaxError("失败", cause).detail).toBe("[object Object]");
  });
});

describe("describeError", () => {
  it("returns tag, message and detail for an application error", () => {
    expect(describeError(maaxError("导入 MaaCore 失败", new Error("ENOENT: no such file")))).toStrictEqual({
      tag: "MaaxError",
      message: "导入 MaaCore 失败",
      detail: "ENOENT: no such file",
    });
  });

  it("keeps the detail key but leaves it empty for an application error without a cause", () => {
    expect(describeError(maaxError("设备未连接"))).toStrictEqual({
      tag: "MaaxError",
      message: "设备未连接",
      detail: undefined,
    });
  });

  it("keeps the error name and its stack for an unexpected error", () => {
    const error = new TypeError("cannot read properties of undefined");
    expect(describeError(error)).toStrictEqual({
      tag: "TypeError",
      message: "cannot read properties of undefined",
      detail: error.stack,
    });
  });

  it("falls back to the Error tag when the name is empty", () => {
    const error = new Error("读取失败");
    error.name = "";
    expect(describeError(error).tag).toBe("Error");
  });

  it("wraps a thrown non-error under the Error tag", () => {
    expect(describeError("连接被拒绝")).toStrictEqual({ tag: "Error", message: "连接被拒绝" });
    expect(describeError({ code: 500 })).toStrictEqual({ tag: "Error", message: '{"code":500}' });
  });

  it("uses a Chinese placeholder when nothing was thrown", () => {
    expect(describeError(undefined)).toStrictEqual({ tag: "Error", message: "未知错误" });
  });
});
