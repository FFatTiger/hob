// 收进自带系列的、用「沿用动物」设计出来的系列（手绘动画风、水彩绘本风、羊毛毡风……）。
// 由 scripts/import-builtin-series.mjs 维护：每收一套加一行 import 和一项，不要手改；要换一套就删掉它那一项再重跑脚本。
// 像素系列的角色网格在同目录的 avatar-<系列 id>-pixel.ts；插画系列的图在 web/public/avatars/<系列 id>/。
import type { AvatarSeries } from "./avatar-series.ts";
// @@imports
import { WHALE_GIRL_CAST } from "./avatar-cast.ts";
import { ANIMALS_CAST } from "./avatar-cast.ts";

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
    "generation": {
      "style": "二次元 Q 版",
      "prompt": "A single character avatar for a small round profile picture: upper body, the face large and centered, the whole pose inside the frame, a clear and distinctive silhouette that stays readable at very small size. Plain flat white background. No text, no logo, no border, no frame, no scenery.\nStyle: Cute anime chibi sticker style: bold clean shapes, crisp dark-blue outline, flat cel shading with soft gradients, big glossy eyes.\nCharacter: the same character as the reference images, same face and body shape: {subject}.",
      "refs": [
        "main",
        "writing",
        "assistant"
      ],
      "background": "#ffffff",
      "subjectClass": "小鲸鱼"
    },
    characters: WHALE_GIRL_CAST.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, src: `/avatars/whale-girl/${character.id}.webp` })),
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
    "generation": {
      "style": "手绘动画电影风格：柔和的水彩晕染搭配干净的手绘线条，温暖自然光下色彩清新柔和，表情温和灵动",
      "prompt": "Use case: chat app avatar, one of a matching set of avatars in the same style. Primary request: an illustration of {subject}: head portrait only (no body, no shoulders), front-facing, centered, filling about 80% of the frame, cute and friendly. Style: Soft watercolor washes with clean hand-drawn linework, fresh pastel palette, warm natural light, gentle painterly texture, expressive yet tender features, consistent with the reference images. Background: solid flat pure magenta #FF00FF filling everything outside the character. Constraints: no text, no border, no shadow, no frame.",
      "refs": [
        "lion",
        "cat",
        "dog"
      ],
      "background": "#ff00ff",
      "subjectClass": "动物"
    },
    characters: ANIMALS_CAST.characters.map((character) => ({ id: character.id, name: character.name, nameEn: character.nameEn, keywords: character.keywords, defaultColor: character.defaultColor, src: `/avatars/animals-anime/${character.id}.webp` })),
  },
];
