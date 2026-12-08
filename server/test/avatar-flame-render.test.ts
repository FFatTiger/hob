// 火苗渲染的逐字节快照：头像整理第 3 步（315）把火苗从 30 个角色收成一个、道具改成渲染时叠上去，
// 这一步一点样子都不能变。快照是在改代码之前录的：每件道具两种颜色、自画道具两种颜色、主助手，
// 记的是整份渲染数据（行、调色板、圆底、画框偏移、眼睛底色和眼睛步长），也就是 Avatar 画出来的全部东西。
import { describe, expect, it } from "vitest";
import { FLAME_SERIES, renderAvatar } from "../../shared/avatar-series.ts";
import { faceSprite } from "../../shared/faces.ts";
import { COLOR_IDS, PROPS, PROP_IDS, type ColorId, type PropId } from "../../shared/sprites.ts";
import type { CustomProp, Face } from "../../shared/types.ts";

/** 每件道具的默认色，外加一个和它隔开三种的颜色：两件不同道具撞上同一个颜色时也画得对。 */
function twoColors(prop: PropId): ColorId[] {
  const first = PROPS[prop].color;
  const second = COLOR_IDS[(COLOR_IDS.indexOf(first) + 3) % COLOR_IDS.length]!;
  return [first, second];
}

/** 自画的一把小钥匙：位置和颜色都跟内置道具不一样。 */
const CUSTOM_PROP: CustomProp = {
  art: [
    "................",
    "................",
    ".......kkk......",
    ".......kck......",
    ".......kck......",
    ".......kck......",
    ".......kck......",
    ".......kck......",
    "......kkkk......",
    "......k..k......",
    "................",
  ],
  pal: { c: "#f0c24a" },
  dx: 2,
};

describe("火苗的渲染数据，改动前后逐字节一样", () => {
  it("每件道具、两种颜色", () => {
    for (const prop of PROP_IDS) {
      for (const color of twoColors(prop)) {
        const sprite = faceSprite(prop, color);
        expect(renderAvatar({ series: FLAME_SERIES, sprite })).toMatchSnapshot(sprite);
      }
    }
  });

  it("自画道具、认不出的旧数据", () => {
    // 旧数据里的 custom / custom:颜色还没迁：画法和颜色照旧（快照和 315 录的时候一样）
    const face: Face = { id: "custom", name: "小钥匙", preset: false, flame: CUSTOM_PROP };
    for (const sprite of ["custom", "custom:teal"]) {
      expect(renderAvatar({ series: FLAME_SERIES, sprite, face })).toMatchSnapshot(sprite);
    }
    // 旧版生成头像留下的 sprite：画成灰蓝的空手火苗
    expect(renderAvatar({ series: FLAME_SERIES, sprite: "img:img-old.png" })).toMatchSnapshot("img:img-old.png");
  });

  it("主助手", () => {
    const art = renderAvatar({ series: FLAME_SERIES, sprite: "hob" });
    expect(art).toMatchSnapshot("hob");
  });
});
