// 297 演示数据：总指挥用真实模型和真实生图跑出来的两套「自己设计」的系列，原样搬过来。
// 数据来自 .scratch/v2/ref/avatar-gen/design-297/：series.json 是系列本身（模型写的画风 + 拼好的生成模板），
// gen-*.json 是每个生成好的角色，图在 web/public/mock/design-297/（像素系列是放大预览 png，插画系列是 256×256 webp）。
// 这里只做两件事：把图片地址指到演示目录、把「水彩小怪兽」标成做完了（真实跑的时候它是设计中的那一步之后的成品）。
import robotSeriesJson from "./mock-design-297/robot-series.json?raw";
import robotGen1 from "./mock-design-297/gen-w17r1o.json?raw";
import robotGen2 from "./mock-design-297/gen-aslr1i.json?raw";
import robotGen3 from "./mock-design-297/gen-26ikcy.json?raw";
import robotGen4 from "./mock-design-297/gen-nhlk9b.json?raw";
import monsterSeriesJson from "./mock-design-297/monster-series.json?raw";
import monsterGen1 from "./mock-design-297/gen-bcgo5z.json?raw";
import monsterGen2 from "./mock-design-297/gen-2y8ko2.json?raw";
import monsterGen3 from "./mock-design-297/gen-2mx5uu.json?raw";
import monsterGen4 from "./mock-design-297/gen-24kb03.json?raw";
import type { AvatarSeries, GeneratedAvatarCharacter, ImageAvatarCharacter } from "../../shared/avatar-series.ts";

const parse = <T>(raw: string): T => JSON.parse(raw) as T;

/** 像素系列「圆脸机器人」：设计中的那套（Hob 第三次才过），角色是四个生成好的机器人。 */
export const MOCK_ROBOT_SERIES = parse<AvatarSeries>(robotSeriesJson);
export const MOCK_ROBOT_CHARACTERS = [robotGen1, robotGen2, robotGen3, robotGen4].map((raw) => parse<GeneratedAvatarCharacter>(raw));

/** 插画系列「水彩小怪兽」：已经设计完的一套，四个角色都是真实生成的水彩图。 */
export const MOCK_MONSTER_SERIES: AvatarSeries = (() => {
  const series = parse<AvatarSeries>(monsterSeriesJson);
  return { ...series, design: { ...series.design!, status: "ready" } };
})();

export const MOCK_MONSTER_CHARACTERS = [monsterGen1, monsterGen2, monsterGen3, monsterGen4].map((raw) => {
  const entry = parse<GeneratedAvatarCharacter>(raw);
  const character = entry.character as ImageAvatarCharacter;
  return { ...entry, character: { ...character, src: `/mock/design-297/monster/${character.id}.webp` } };
});
