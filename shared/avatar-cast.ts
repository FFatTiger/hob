// 角色表：一组角色，每个有 id、中英文名、职责关键词、默认颜色，加一句出图用的英文外观描述；还记着哪个角色是主助手的。
// 一套头像系列 = 一张角色表 + 一种画风。自带的扁平、黏土、像素三套动物系列都是「动物」这张表拼出来的；
// 设计新系列选「沿用动物」时按这张表把每个角色用新画风再画一遍，角色 id、名字和「对应哪个头像」都不变。
// 角色只是画得对不对得上的记录：取图只看头像（每张图带 face，见 shared/avatar-series.ts 的 characterForFace）。
import type { ColorId, PropId } from "./sprites.ts";

export interface CastCharacter {
  id: string;
  name: string;
  nameEn: string;
  /** 职责关键词：设计时给模型看这个角色是干什么的 */
  keywords: string[];
  /** 圆底用的默认色 */
  defaultColor: ColorId;
  /** 出图用的主体：一句英文名词短语，写清是什么、主要颜色、一眼能认出的特征，不带道具 */
  subject: string;
}

export interface AvatarCast {
  id: string;
  /** 这类角色叫什么（中文几个字）：写进提示词给模型看，界面上标「角色：动物 · 16 个」 */
  name: string;
  nameEn: string;
  /** 哪个角色是主助手的 */
  hob: string;
  characters: CastCharacter[];
}

/** 第一份角色表「动物」：外观描述照扁平 / 黏土图里这些动物的样子写，新画风画出来的要和老的认得出是同一只。 */
export const ANIMALS_CAST: AvatarCast = {
  id: "animals",
  name: "动物",
  nameEn: "Animals",
  hob: "lion",
  characters: [
    { id: "lion", name: "狮子", nameEn: "Lion", defaultColor: "orange", subject: "a friendly lion with a big golden mane", keywords: ["主助手", "统筹", "协调", "总管", "日常", "hob", "main"] },
    { id: "cat", name: "猫", nameEn: "Cat", defaultColor: "purple", subject: "a gray tabby cat with dark stripes and pink ears", keywords: ["写作", "文档", "文章", "周报", "编辑", "文案", "笔记", "整理", "内容"] },
    { id: "dog", name: "狗", nameEn: "Dog", defaultColor: "blue", subject: "a friendly cream-colored dog with floppy ears", keywords: ["助手", "提醒", "日程", "待办", "消息", "客服", "陪伴", "邮件", "通知"] },
    { id: "fox", name: "狐狸", nameEn: "Fox", defaultColor: "red", subject: "an orange fox with white cheeks and pointed ears", keywords: ["策划", "产品", "需求", "市场", "运营", "营销", "创意", "分析"] },
    { id: "owl", name: "猫头鹰", nameEn: "Owl", defaultColor: "slate", subject: "a brown owl with big round eyes and a cream face", keywords: ["调研", "研究", "学习", "读书", "知识", "审查", "学术", "翻译", "论文", "夜班"] },
    { id: "rabbit", name: "兔子", nameEn: "Rabbit", defaultColor: "pink", subject: "a white rabbit with tall pink-lined ears", keywords: ["设计", "界面", "视觉", "排版", "美工", "画图", "图像", "敏捷", "迭代"] },
    { id: "bear", name: "熊", nameEn: "Bear", defaultColor: "orange", subject: "a brown bear with small round ears", keywords: ["管理", "项目", "仓库", "备份", "存储", "文件", "归档", "管理员"] },
    { id: "penguin", name: "企鹅", nameEn: "Penguin", defaultColor: "slate", subject: "a black-and-white penguin with an orange beak", keywords: ["服务器", "运维", "linux", "部署", "容器", "系统", "主机", "监控"] },
    { id: "beaver", name: "海狸", nameEn: "Beaver", defaultColor: "teal", subject: "a brown beaver with two big front teeth and a flat tail", keywords: ["代码", "开发", "编程", "工程", "架构", "构建", "前端", "后端", "脚本"] },
    { id: "hedgehog", name: "刺猬", nameEn: "Hedgehog", defaultColor: "blue", subject: "a hedgehog with dark brown spikes and a cream face", keywords: ["安全", "权限", "审计", "密码", "隐私", "合规", "防护", "告警", "值班"] },
    { id: "squirrel", name: "松鼠", nameEn: "Squirrel", defaultColor: "green", subject: "an orange-brown squirrel with a big bushy tail", keywords: ["记账", "财务", "账单", "预算", "报销", "钱", "资产", "采购", "购物"] },
    { id: "frog", name: "青蛙", nameEn: "Frog", defaultColor: "green", subject: "a green frog with big round eyes and darker spots", keywords: ["测试", "质量", "bug", "qa", "验证", "检查", "回归", "调试"] },
    { id: "deer", name: "鹿", nameEn: "Deer", defaultColor: "pink", subject: "a light brown deer with small antlers and a spotted forehead", keywords: ["健康", "运动", "健身", "饮食", "睡眠", "医疗", "习惯"] },
    { id: "panda", name: "熊猫", nameEn: "Panda", defaultColor: "teal", subject: "a black-and-white panda bear with black eye patches", keywords: ["家庭", "家居", "nas", "生活", "旅行", "美食", "清单"] },
    { id: "whale", name: "鲸", nameEn: "Whale", defaultColor: "blue", subject: "a blue whale with a cream belly and a small water spout", keywords: ["数据", "数据库", "sql", "统计", "报表", "ai", "终端", "命令行"] },
    { id: "turtle", name: "乌龟", nameEn: "Turtle", defaultColor: "teal", subject: "a green turtle with dark spots on its head and a shell", keywords: ["网络", "路由", "dns", "代理", "后台", "稳定", "定时", "服务器"] },
  ],
};

/**
 * 一个常见职责位：「动物」角色表里的那 16 个职责各占一个位，自带系列按位预先画好一张角色表。
 * 设计这类系列时把这 16 个职责各当一个助手（id 就是这里的 id），画出来的角色带职责位的关键词，
 * 收进仓库时按 `owner` 认出是哪个职责（scripts/import-builtin-series.mjs）。
 */
export interface DutySlot {
  /** 英文 slug，也是设计时那个助手的 id */
  id: string;
  /** 中文名，设计时那个助手的名字 */
  label: string;
  /** 职责关键词：和「动物」角色表里同一个位置的角色一样，助手按职责分到角色 */
  keywords: string[];
  defaultColor: ColorId;
  /** 这个职责对应的预设头像 id（火苗里那件道具的键）：设计时给这个头像画的图就记着它；主助手是 hob */
  face: PropId;
}

/** 职责位的名字和对应头像；关键词、默认颜色按同一个位置的「动物」角色取，不另写一份。 */
const DUTY_SLOT_META: readonly { id: string; label: string; face: PropId }[] = [
  { id: "main", label: "主助手", face: "hob" },
  { id: "writing", label: "写作", face: "page" },
  { id: "assistant", label: "日程提醒", face: "calendar" },
  { id: "planning", label: "策划", face: "rocket" },
  { id: "research", label: "调研", face: "book" },
  { id: "design", label: "设计", face: "palette" },
  { id: "management", label: "项目管理", face: "kanban" },
  { id: "server", label: "服务器", face: "server" },
  { id: "code", label: "代码", face: "code" },
  { id: "security", label: "安全", face: "shield" },
  { id: "finance", label: "记账", face: "coin" },
  { id: "test", label: "测试", face: "bug" },
  { id: "health", label: "健康", face: "gym" },
  { id: "home", label: "家庭", face: "house" },
  { id: "data", label: "数据", face: "database" },
  { id: "network", label: "网络", face: "wifi" },
];

/**
 * 常见职责表：16 个职责位，顺序和「动物」角色表一致（第一个是主助手）。
 * 自带系列可以是动物以外的任何世界，但一个职责位画出来的图都记着同一个头像（它对应的预设头像）。
 */
export const DUTY_SLOTS: readonly DutySlot[] = DUTY_SLOT_META.map((meta, index) => {
  const animal = ANIMALS_CAST.characters[index]!;
  return {
    id: meta.id,
    label: meta.label,
    keywords: [...animal.keywords],
    defaultColor: animal.defaultColor,
    face: meta.face,
  };
});

/** 角色表里一个角色对应的预设头像：两张表按位置对齐（主助手都在第一个，自带的那几套都照这个做的）。 */
export function castFaceOf(characterId: string): PropId | undefined {
  const duty = DUTY_SLOT_META.find((meta) => meta.id === characterId);
  if (duty) return duty.face;
  for (const cast of AVATAR_CASTS) {
    const index = cast.characters.findIndex((character) => character.id === characterId);
    if (index >= 0) return DUTY_SLOT_META[index]?.face;
  }
  return undefined;
}

/**
 * 收进来的角色表（scripts/import-builtin-series.mjs 写）：每收一套新系列在这里多一个常量，并加进 AVATAR_CASTS。
 * 新的写在标记上面，不要手改。
 */
/** 「小鲸鱼」的角色表：由 scripts/import-builtin-series.mjs 从一套按常见职责位设计完的系列收进来，
 * 角色的名字和外观是设计时定的，关键词和默认颜色按职责位（DUTY_SLOTS）。不要手改。 */
export const WHALE_GIRL_CAST: AvatarCast = {
  id: "whale-girl",
  name: "小鲸鱼",
  nameEn: "Chubby whale girl",
  hob: "main",
  characters: [
    { id: "main", name: "主助手鲸娘", nameEn: "main", keywords: ["主助手","统筹","协调","总管","日常","hob","main"], defaultColor: "orange", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "writing", name: "写作鲸娘", nameEn: "writing", keywords: ["写作","文档","文章","周报","编辑","文案","笔记","整理","内容"], defaultColor: "purple", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "assistant", name: "日程鲸娘", nameEn: "assistant", keywords: ["助手","提醒","日程","待办","消息","客服","陪伴","邮件","通知"], defaultColor: "blue", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "planning", name: "策划鲸娘", nameEn: "planning", keywords: ["策划","产品","需求","市场","运营","营销","创意","分析"], defaultColor: "red", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "research", name: "调研鲸娘", nameEn: "research", keywords: ["调研","研究","学习","读书","知识","审查","学术","翻译","论文","夜班"], defaultColor: "slate", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "design", name: "设计鲸娘", nameEn: "design", keywords: ["设计","界面","视觉","排版","美工","画图","图像","敏捷","迭代"], defaultColor: "pink", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "management", name: "项目鲸娘", nameEn: "management", keywords: ["管理","项目","仓库","备份","存储","文件","归档","管理员"], defaultColor: "orange", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "server", name: "服务器鲸娘", nameEn: "server", keywords: ["服务器","运维","linux","部署","容器","系统","主机","监控"], defaultColor: "slate", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "code", name: "代码鲸娘", nameEn: "code", keywords: ["代码","开发","编程","工程","架构","构建","前端","后端","脚本"], defaultColor: "teal", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "security", name: "安全鲸娘", nameEn: "security", keywords: ["安全","权限","审计","密码","隐私","合规","防护","告警","值班"], defaultColor: "blue", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "finance", name: "记账鲸娘", nameEn: "finance", keywords: ["记账","财务","账单","预算","报销","钱","资产","采购","购物"], defaultColor: "green", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "test", name: "测试鲸娘", nameEn: "test", keywords: ["测试","质量","bug","qa","验证","检查","回归","调试"], defaultColor: "green", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "health", name: "健康鲸娘", nameEn: "health", keywords: ["健康","运动","健身","饮食","睡眠","医疗","习惯"], defaultColor: "pink", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "home", name: "家庭鲸娘", nameEn: "home", keywords: ["家庭","家居","nas","生活","旅行","美食","清单"], defaultColor: "teal", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "data", name: "数据鲸娘", nameEn: "data", keywords: ["数据","数据库","sql","统计","报表","ai","终端","命令行"], defaultColor: "blue", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
    { id: "network", name: "网络鲸娘", nameEn: "network", keywords: ["网络","路由","dns","代理","后台","稳定","定时","服务器"], defaultColor: "teal", subject: "chibi whale girl, deep-blue wavy hair, ahoge, whale-fin ears, white lace maid headband, navy dress, white apron with whale emblem" },
  ],
};

// @@casts

export const AVATAR_CASTS: readonly AvatarCast[] = [
  ANIMALS_CAST,
  WHALE_GIRL_CAST,
  // @@more-casts
];

export function castById(id: string | undefined): AvatarCast | undefined {
  return AVATAR_CASTS.find((cast) => cast.id === id);
}

/** 系列用的角色表（没写、或不认识就是没有）。 */
export function castOf(series: { cast?: string }): AvatarCast | undefined {
  return castById(series.cast);
}
