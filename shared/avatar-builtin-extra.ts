// 收进自带系列的、用「沿用动物」设计出来的系列（手绘动画风、水彩绘本风、羊毛毡风……）。
// 由 scripts/import-builtin-series.mjs 维护：每收一套加一行 import 和一项，不要手改；要换一套就删掉它那一项再重跑脚本。
// 像素系列的角色网格在同目录的 avatar-<系列 id>-pixel.ts；插画系列的图在 web/public/avatars/<系列 id>/。
import type { AvatarSeries } from "./avatar-series.ts";
// @@imports
import { WHALE_GIRL_CAST } from "./avatar-cast.ts";
import { ANIMALS_CAST } from "./avatar-cast.ts";
import { DUTY_SLOTS } from "./avatar-cast.ts";

export const EXTRA_BUILTIN_SERIES: readonly AvatarSeries[] = [
  // @@series
  {
    "id": "whale-girl",
    "name": "小鲸鱼",
    "nameEn": "Chubby whale girl",
    "kind": "image",
    "hob": "main",
    "supportsProps": false,
    "cast": "whale-girl",
    "style": "anime",
    "castDesign": {
      "world": "同一个 Q 版二次元鲸鱼娘，所有助手都是她，外观一模一样：头大身小的两头身，深蓝色长波浪发（发梢渐变亮蓝），头顶一根呆毛，深蓝色带白边的鲸鱼鳍耳朵，白色蕾丝女仆发带，一侧别一个蝴蝶结，蓝色大眼睛，表情平静，深蓝色连衣裙配白色荷叶边围裙（围裙上有小鲸鱼图案），身后一条蓝色鲸鱼尾巴。每个助手只有三处不同：蝴蝶结用各自的代表色、手里拿着自己的工具、一个简单的搞怪小动作。画面干净：配色克制，衣服不换色，不要闪光、汗滴、速度线、漂浮的小图标这类多余装饰。",
      "style": "Cute anime chibi sticker style: bold clean shapes, crisp dark-blue outline, flat cel shading with soft gradients, big glossy eyes.",
      "character": "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem",
      "base": "main",
      "emblem": true
    },
    "background": "#ffffff",
    characters: WHALE_GIRL_CAST.characters.map((character, index) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, face: DUTY_SLOTS[index]!.face, defaultColor: character.defaultColor, src: `/avatars/whale-girl/${character.id}.webp` })),
  },
  {
    "id": "animals-anime",
    "name": "手绘动画",
    "nameEn": "Hand-painted",
    "kind": "image",
    "hob": "lion",
    "supportsProps": false,
    "cast": "animals",
    "style": "painted",
    "castDesign": {
      "world": "一群可爱的动物，每个助手是其中一种动物，按职责挑一种最贴切的。",
      "style": "Hand-painted animation film style: soft watercolor washes, gentle pencil outlines, warm natural palette, simple readable forms.",
      "base": "lion",
      "emblem": true
    },
    "background": "#ff00ff",
    characters: ANIMALS_CAST.characters.map((character, index) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, face: DUTY_SLOTS[index]!.face, defaultColor: character.defaultColor, src: `/avatars/animals-anime/${character.id}.webp` })),
  },
];
