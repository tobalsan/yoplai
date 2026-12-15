import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTAINER_EVENT_PREFIX,
} from "@mage/shared";
import {
  ContainerProtocolDecoder,
  getMeaningfulStderr,
  parseProtocolOutput,
} from "./protocol.js";

describe("container protocol", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores AIHub records", () => {
    const decoder = new ContainerProtocolDecoder();
    const frames = decoder.write('---AIHUB_EVENT---{"type":"ignored"}\n---AIHUB_OUTPUT_START---\n{}\n---AIHUB_OUTPUT_END---\n');
    expect(frames).toEqual([]);
    expect(decoder.parseOutput()).toBeUndefined();
  });

  it("accepts legacy YOPLAI markers from pre-rename container images and warns once", () => {
    // Spelled out literally (not imported from the LEGACY_CONTAINER_* constants)
    // so that changing those constants' values can't silently break decoding of
    // the actual wire bytes a pre-rename container image emits.
    const legacyEventPrefix = "---YOPLAI_EVENT---";
    const legacyOutputStart = "---YOPLAI_OUTPUT_START---";
    const legacyOutputEnd = "---YOPLAI_OUTPUT_END---";

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const legacyDecoder = new ContainerProtocolDecoder();
    const event = { type: "assistant_text", text: "hi", timestamp: 1 };

    const legacyFrames = legacyDecoder.write(
      `${legacyEventPrefix}${JSON.stringify(event)}\n`
    );

    legacyDecoder.write(
      `${legacyOutputStart}\n${JSON.stringify({
        text: "done",
      })}\n${legacyOutputEnd}\n`
    );

    expect(legacyFrames).toEqual([{ type: "event", payload: '{"type":"assistant_text","text":"hi","timestamp":1}' }]);
    expect(legacyDecoder.parseOutput()).toEqual({ text: "done" });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toMatch(/legacy.*YOPLAI.*markers/i);
  });

  it("decodes split event frames and final output", () => {
    const decoder = new ContainerProtocolDecoder();
    const event = { type: "assistant_text", text: "hi", timestamp: 1 };
    const line = `---MAGE_EVENT---${JSON.stringify(event)}\n`;

    expect(decoder.write(line.slice(0, 12))).toEqual([]);
    expect(decoder.write(line.slice(12))).toEqual([
      { type: "event", payload: JSON.stringify(event) },
    ]);

    decoder.write(
      `---MAGE_OUTPUT_START---\n${JSON.stringify({
        text: "done",
      })}\n---MAGE_OUTPUT_END---\n`
    );

    expect(decoder.parseOutput()).toEqual({ text: "done" });
  });

  it("flushes a final unterminated event line", () => {
    const decoder = new ContainerProtocolDecoder();
    const event = { type: "assistant_text", text: "tail", timestamp: 1 };

    decoder.write(`${CONTAINER_EVENT_PREFIX}${JSON.stringify(event)}`);

    expect(decoder.flush()).toEqual([
      { type: "event", payload: JSON.stringify(event) },
    ]);
  });

  it("parses output blocks and filters benign runner stderr", () => {
    expect(parseProtocolOutput([JSON.stringify({ text: "ok" })])).toEqual({
      text: "ok",
    });
    expect(
      getMeaningfulStderr(
        "[agent-runner] Running agent cloud with SDK pi\nreal error\n"
      )
    ).toBe("real error");
  });
});
