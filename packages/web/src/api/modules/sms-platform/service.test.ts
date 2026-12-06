import { describe, expect, test } from "bun:test";
import { parseNumbers } from "./recipients";

describe("SMS Platform recipient parsing", () => {
  test("normalizes comma-separated local numbers and removes duplicates", () => {
    expect(parseNumbers("0771234567, +94771234567; 0711234567")).toEqual([
      "+94771234567",
      "+94711234567",
    ]);
  });

  test("rejects malformed and non-Sri-Lankan numbers", () => {
    expect(parseNumbers("hello, 12345, +14155550100")).toEqual([]);
  });
});
