import { describe, expect, it, vi } from "vitest";
import { installWithFinalFlush } from "../updateFlow";

describe("signed update final acknowledgment", () => {
  it("flushes after download before authorizing installation", async () => {
    const order: string[] = [];
    const result = await installWithFinalFlush("2.0.0", {
      prepare: async () => {
        order.push("download");
        return { installed: false, readyToInstall: true, token: "one-use" };
      },
      flush: async () => {
        order.push("flush newest text");
        return true;
      },
      complete: async (token, action) => {
        order.push(`${action}:${token}`);
        return { installed: true };
      },
    });
    expect(order).toEqual(["download", "flush newest text", "install:one-use"]);
    expect(result).toEqual({ installed: true, blockedByUnsaved: false });
  });

  it("cancels the prepared update when the final save cannot protect edits", async () => {
    const complete = vi.fn(async () => ({ installed: false }));
    const result = await installWithFinalFlush("2.0.0", {
      prepare: async () => ({
        installed: false,
        readyToInstall: true,
        token: "one-use",
      }),
      flush: async () => false,
      complete,
    });
    expect(complete).toHaveBeenCalledExactlyOnceWith("one-use", "cancel");
    expect(result).toEqual({ installed: false, blockedByUnsaved: true });
  });

  it("does not flush or install after native consent is declined", async () => {
    const flush = vi.fn(async () => true);
    const complete = vi.fn(async () => ({ installed: true }));
    expect(
      await installWithFinalFlush("2.0.0", {
        prepare: async () => ({ installed: false }),
        flush,
        complete,
      }),
    ).toEqual({ installed: false, blockedByUnsaved: false });
    expect(flush).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
