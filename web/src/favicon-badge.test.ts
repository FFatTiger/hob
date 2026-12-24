import { describe, expect, it } from "vitest";
import { badgeLabel } from "./favicon-badge";

describe("badgeLabel", () => {
  it("shows the count itself up to 99", () => {
    expect(badgeLabel(1)).toBe("1");
    expect(badgeLabel(99)).toBe("99");
  });
  it("caps at 99+", () => {
    expect(badgeLabel(100)).toBe("99+");
  });
});
