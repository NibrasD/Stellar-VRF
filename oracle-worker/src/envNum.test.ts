/**
 * envNum.test.ts — numeric env vars fall back when unset and refuse bad values.
 */

import { describe, it, expect, afterEach } from "vitest";
import { envInt, parseIntStrict } from "./envNum.js";

const NAME = "VRF_TEST_ENV_INT";

describe("envInt", () => {
  afterEach(() => {
    delete process.env[NAME];
  });

  it("returns the default when unset or empty", () => {
    expect(envInt(NAME, 30000, { min: 1 })).toBe(30000);
    process.env[NAME] = "";
    expect(envInt(NAME, 30000, { min: 1 })).toBe(30000);
  });

  it("parses an integer in range", () => {
    process.env[NAME] = "15000";
    expect(envInt(NAME, 30000, { min: 1000, max: 60000 })).toBe(15000);
    process.env[NAME] = " 42 ";
    expect(envInt(NAME, 1)).toBe(42);
  });

  it("accepts the bounds themselves", () => {
    process.env[NAME] = "1";
    expect(envInt(NAME, 5, { min: 1, max: 1 })).toBe(1);
  });

  it.each(["abc", "30s", "1.5", "1e3", "NaN", "Infinity", "0x10", "99999999999999999999"])(
    "throws on a non-integer value %j",
    (raw) => {
      process.env[NAME] = raw;
      expect(() => envInt(NAME, 1)).toThrow(new RegExp(`Invalid ${NAME}.*expected an integer`));
    }
  );

  it("throws when out of range", () => {
    process.env[NAME] = "0";
    expect(() => envInt(NAME, 5, { min: 1 })).toThrow(`Invalid ${NAME}=0: must be >= 1`);
    process.env[NAME] = "101";
    expect(() => envInt(NAME, 5, { max: 100 })).toThrow(`Invalid ${NAME}=101: must be <= 100`);
  });
});

describe("parseIntStrict", () => {
  it("allows negatives only when the bounds do", () => {
    expect(parseIntStrict("X", "-3")).toBe(-3);
    expect(() => parseIntStrict("X", "-3", { min: 0 })).toThrow(/must be >= 0/);
  });
});
