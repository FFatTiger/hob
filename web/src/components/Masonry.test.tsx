import { describe, expect, it } from "vitest";
import { place } from "./Masonry.tsx";

describe("错落排", () => {
  it("每张放进当前最矮的那列，一样矮放左边：读起来从左到右", () => {
    // 左边第一张很高，接下来几张都该排到右边，直到右边比左边高
    expect(place([300, 100, 100, 100, 50], 2, 10).map((spot) => spot.col)).toEqual([0, 1, 1, 1, 0]);
    expect(place([300, 100, 100], 2, 10)).toEqual([
      { col: 0, top: 0, span: 310 },
      { col: 1, top: 0, span: 110 },
      { col: 1, top: 110, span: 110 },
    ]);
  });

  it("一列时照先后往下排", () => {
    expect(place([20, 30], 1, 0)).toEqual([{ col: 0, top: 0, span: 20 }, { col: 0, top: 20, span: 30 }]);
  });
});
