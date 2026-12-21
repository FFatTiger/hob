/**
 * 418 卡片展示集：四个真实模型对 24 条用户请求的原始回复。
 * 由 .scratch/v2/eval/card-showcase/analyze.ts 生成；数据全为虚构，不含本机路径、令牌、真实的人与地址。
 */
export type ShowcaseModelKey = "glm" | "deepseek" | "gemini" | "qwen";

export interface ShowcaseEntry {
  id: string;
  title: string;
  user: string;
  reply: string;
  askUser?: { title: string; detail?: string; options: Array<{ label: string }> };
  legacyPage?: { title: string; summary?: string };
  error?: string;
}

export const SHOWCASE_MODEL_LABELS: Record<ShowcaseModelKey, string> = {
  glm: "GLM-5.4",
  deepseek: "DeepSeek-V4.1-Flash",
  gemini: "Gemini-4-Hydrogen",
  qwen: "Qwen4-35B-A3B",
};

export const CARD_SHOWCASE_DATA: Record<ShowcaseModelKey, ShowcaseEntry[]> = {
  "glm": [
    {
      "id": "s01-bakery-dashboard",
      "title": "烘焙坊周报（关键数字+走势+趋势+提示框）",
      "user": "帮我把「麦田角烘焙坊」这周的经营情况做成一张汇总卡片给我看，关键数字带上最近 6 周走势，再配一条每日客流趋势和下周的风险提醒：\n- 本周营业额 28,450 元（较上周 +9.4%，近 6 周：22100、23400、24800、25200、26000、28450）\n- 平均客单价 46.5 元（较上周 +2.1 元，近 6 周：41.2、42.0、43.5、44.0、44.4、46.5）\n- 报废损耗率 4.8%（较上周 +1.3 个百分点，偏高）\n- 本周每日到店人次：周一 68、周二 74、周三 81、周四 79、周五 112、周六 156、周日 142\n- 提醒：进口发酵黄油下周一起每箱涨价 35 元，且周四冷库要停电检修 2 小时。",
      "reply": "<card title=\"麦田角烘焙坊\" subtitle=\"本周经营汇总\">\n<stat label=\"本周营业额\" value=\"28,450 元\" note=\"较上周 +9.4% · 近 6 周走势\" tone=\"good\" trend=\"22100,23400,24800,25200,26000,28450\" />\n<stat label=\"平均客单价\" value=\"46.5 元\" note=\"较上周 +2.1 元 · 近 6 周走势\" tone=\"good\" trend=\"41.2,42.0,43.5,44.0,44.4,46.5\" />\n<stat label=\"报废损耗率\" value=\"4.8%\" note=\"较上周 +1.3 个百分点 · 偏高\" tone=\"bad\" />\n\n---\n\n<trend title=\"每日到店客流趋势\" unit=\"人次\" labels=\"周一|周二|周三|周四|周五|周六|周日\" values=\"68|74|81|79|112|156|142\" />\n\n<callout tone=\"warning\" title=\"下周风险提醒\">\n- 进口发酵黄油下周一起每箱涨价 35 元。\n- 周四冷库停电检修 2 小时。\n</callout>\n</card>"
    },
    {
      "id": "s02-greenhouse-budget",
      "title": "温室预算占比与展区电费排行（占比+条形）",
      "user": "把植物园温室这季度的维护预算构成和各展区单月电费做成卡片给我看，预算用环形占比，电费按从高到低排成条形：\n季度维护预算合计 48,000 元：温控与加湿 19,200 元、植物补种 11,500 元、照明与遮阳 8,600 元、病虫害防治 5,200 元、日常保洁 3,500 元。\n五个展区本月电费：热带雨林馆 6,420 元（恒温 26°C）、兰花育苗室 3,890 元（补光灯 14 小时）、水生植物区 2,740 元（循环水泵）、多肉沙生区 1,680 元（除湿为主）、蕨类阴生区 1,120 元（自然散射光）。",
      "reply": "<card title=\"植物园温室维护预算与本月电费\">\n<share style=\"ring\" title=\"本季度维护预算构成\" unit=\"元\" total-label=\"季度总预算\">\n  <part label=\"温控与加湿\" value=\"19200\" />\n  <part label=\"植物补种\" value=\"11500\" />\n  <part label=\"照明与遮阳\" value=\"8600\" />\n  <part label=\"病虫害防治\" value=\"5200\" />\n  <part label=\"日常保洁\" value=\"3500\" />\n</share>\n\n---\n\n<bars title=\"各展区本月电费（合计 15,850 元）\" unit=\"元\" sort=\"desc\">\n  <part label=\"热带雨林馆\" value=\"6420\" sub=\"恒温 26°C\" />\n  <part label=\"兰花育苗室\" value=\"3890\" sub=\"补光灯 14 小时\" />\n  <part label=\"水生植物区\" value=\"2740\" sub=\"循环水泵\" />\n  <part label=\"多肉沙生区\" value=\"1680\" sub=\"除湿为主\" />\n  <part label=\"蕨类阴生区\" value=\"1120\" sub=\"自然散射光\" />\n</bars>\n</card>"
    },
    {
      "id": "s03-workshop-prep",
      "title": "陶艺市集筹备（进度+条目+徽标）",
      "user": "秋季手作市集还有五天开场，把目前筹备进度和各项事项做成一张卡片，要有阶段进度、条目列表和状态徽标：\n- 整体四步流程：展品烧制 → 包装贴标 → 摊位布置 → 正式开摊，目前走到第 2 步「包装贴标」；另外 36 件展品已经完成 29 件打包。\n- 事项：釉下彩茶杯 18 件（已完成）、粗陶花器 11 件（已完成）、手工价签印刷（进行中，明天下午取货）、折叠木架与桌布（待确认，仓库钥匙还没拿到）、收款码与零钱（未开始）。",
      "reply": "<card title=\"秋季手作市集筹备进度\" subtitle=\"距离开场还有 5 天\" badge=\"进行中\" tone=\"info\">\n<progress label=\"整体流程\" steps=\"展品烧制|包装贴标|摊位布置|正式开摊\" current=\"2\" />\n<progress label=\"展品打包\" value=\"29\" total=\"36\" />\n\n---\n\n<item icon=\"check\" title=\"釉下彩茶杯\" sub=\"18 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"check\" title=\"粗陶花器\" sub=\"11 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"clock\" title=\"手工价签印刷\" sub=\"明天下午取货\" badge=\"进行中\" tone=\"info\" />\n<item icon=\"alert\" title=\"折叠木架与桌布\" sub=\"仓库钥匙还没拿到\" badge=\"待确认\" tone=\"warning\" />\n<item icon=\"tasks\" title=\"收款码与零钱\" badge=\"未开始\" tone=\"neutral\" />\n</card>"
    },
    {
      "id": "s04-release-incident",
      "title": "票务系统故障复盘（关键数字+时间线+提示框）",
      "user": "把昨晚社区演出票务系统的那次短暂故障做成一张复盘卡片，放上影响数字、按时间线的处理经过，以及一条后续注意提示：\n- 影响时长 38 分钟，失败订单 47 笔，自动退款 12 笔（已全部到账）。\n- 经过：19:05 开票瞬间并发冲高，支付回调超时率飙到 18%；19:12 值班收到告警并切出排队页；19:21 定位到数据库连接池上限只设了 20；19:30 扩容到 80 并重启节点；19:43 成功率恢复到 99.8%，积压订单处理完。\n- 注意：下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。",
      "reply": "<card title=\"社区演出票务系统故障复盘\" subtitle=\"昨晚开票高并发短暂故障\" badge=\"已恢复\" tone=\"success\">\n<stat label=\"影响时长\" value=\"38\" unit=\"分钟\" note=\"19:05 – 19:43\" tone=\"bad\" />\n<stat label=\"失败订单\" value=\"47\" unit=\"笔\" tone=\"bad\" />\n<stat label=\"自动退款\" value=\"12\" unit=\"笔\" note=\"已全部到账\" tone=\"good\" />\n\n<timeline title=\"处理经过\">\n  <event time=\"19:05\" title=\"开票瞬间并发冲高\" sub=\"支付回调超时率飙到 18%\" tone=\"danger\" />\n  <event time=\"19:12\" title=\"值班收到告警\" sub=\"切出排队页\" tone=\"warning\" />\n  <event time=\"19:21\" title=\"定位问题原因\" sub=\"数据库连接池上限只设了 20\" tone=\"active\" />\n  <event time=\"19:30\" title=\"扩容并重启\" sub=\"连接池扩容到 80 并重启节点\" tone=\"active\" />\n  <event time=\"19:43\" title=\"服务恢复正常\" sub=\"成功率恢复到 99.8%，积压订单处理完\" tone=\"success\" />\n</timeline>\n\n<callout tone=\"warning\" title=\"后续注意\">\n下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。\n</callout>\n</card>"
    },
    {
      "id": "s05-multi-card-trip",
      "title": "古镇三天行程（多张卡片夹气泡）",
      "user": "帮我把下周末「青溪古镇」三天两夜的行程整理成回复，用两三张卡片分开装（中间穿插简短文字说明）：一张行程概览卡、一张人均预算占比卡，再来一张出发前可以边收拾边勾的准备清单活卡片（不要提交按钮）。\n- 行程：周五晚抵达住临河客栈；周六上午老街早茶+木雕馆，下午手摇船+染坊体验；周日上午环湖骑行，下午返程。\n- 人均预算 1,450 元：住宿 560 元、餐饮 380 元、交通 240 元、门票与体验 190 元、杂费 80 元。\n- 清单：身份证、薄外套、防晒帽、充电宝、晕车药、相机备用电池。",
      "reply": "下周末青溪古镇的安排整体节奏偏松弛，主要体验集中在周六，周日留给骑行和返程。\n\n<card title=\"青溪古镇 · 行程概览\" subtitle=\"下周末 · 三天两夜\">\n<timeline>\n  <event time=\"周五晚\" title=\"抵达古镇 · 入住临河客栈\" />\n  <event time=\"周六上午\" title=\"老街早茶 + 木雕馆\" />\n  <event time=\"周六下午\" title=\"手摇船 + 染坊体验\" />\n  <event time=\"周日上午\" title=\"环湖骑行\" />\n  <event time=\"周日下午\" title=\"返程\" />\n</timeline>\n</card>\n\n花销里住宿和餐饮占了大头，临近出发前可以顺手确认一下客栈入住时间和染坊是否需要提前预约。\n\n<card title=\"人均预算占比\" subtitle=\"按当前估算合计\">\n<share unit=\"元\" total-label=\"人均总计\">\n  <part label=\"住宿\" value=\"560\" />\n  <part label=\"餐饮\" value=\"380\" />\n  <part label=\"交通\" value=\"240\" />\n  <part label=\"门票与体验\" value=\"190\" />\n  <part label=\"杂费\" value=\"80\" />\n</share>\n</card>\n\n出发前收拾行李时可以直接在下面勾选，状态会自动保存，随时能改；如果行程或预算有变动再告诉我调整。\n\n<card title=\"出发前准备清单\" subtitle=\"边收拾边勾 · 自动保存\">\n<toggle name=\"id_card\" label=\"身份证\" />\n<toggle name=\"light_jacket\" label=\"薄外套\" />\n<toggle name=\"sun_hat\" label=\"防晒帽\" />\n<toggle name=\"power_bank\" label=\"充电宝\" />\n<toggle name=\"motion_sickness_meds\" label=\"晕车药\" />\n<toggle name=\"camera_battery\" label=\"相机备用电池\" />\n</card>"
    },
    {
      "id": "s06-multi-card-reading",
      "title": "读书会季报与下期投票（多张卡片：展示+交互）",
      "user": "社区读书会这季度结束了，帮我在一条回复里做两张卡片，前后配几句总结：\n第一张卡放本季数据：6 期活动出勤人次分别是 14、18、16、21、24、27（画趋势），以及三本高分书目（《林间最后的小孩》4.8 分、《看不见的城市》4.6 分、《时间移民》4.5 分）。\n第二张卡让群友投票定下期：单选下一本书（《海风中失落的血色馈赠》/《万物皆数》/《东京八平米》）、选时间（周六下午 / 周日上午）、填一句想聊的话题，带「提交投票」和「先不参加」两个按钮。",
      "reply": "这一季社区读书会顺利收官了。整体看下来参与度稳步走高、后半程人气尤其旺，选读的几本书口碑也都很扎实，能感觉到大家的交流越来越有默契。\n\n<card title=\"本季读书会回顾\" subtitle=\"出勤走势与高分书单\" badge=\"已收官\" tone=\"success\">\n<stat label=\"累计出勤\" value=\"120\" unit=\"人次\" note=\"共举办 6 期\" />\n<stat label=\"场均出勤\" value=\"20\" unit=\"人次\" note=\"首期 14 → 末期 27\" tone=\"good\" />\n\n<trend title=\"各期出勤趋势\" unit=\"人次\" labels=\"第1期|第2期|第3期|第4期|第5期|第6期\" values=\"14|18|16|21|24|27\" />\n\n---\n\n**本季高分书目**\n\n<item icon=\"book\" title=\"《林间最后的小孩》\" value=\"4.8 分\" />\n<item icon=\"book\" title=\"《看不见的城市》\" value=\"4.6 分\" />\n<item icon=\"book\" title=\"《时间移民》\" value=\"4.5 分\" />\n</card>\n\n<card title=\"下期读书会投票\" subtitle=\"选出新一季首期共读书目与时间\" badge=\"征集中\" tone=\"info\">\n<choice name=\"next_book\" label=\"下一期想读哪本书\" options=\"《海风中失落的血色馈赠》|《万物皆数》|《东京八平米》\" required />\n<choice name=\"time_slot\" label=\"哪段时间更方便\" options=\"周六下午|周日上午\" required />\n<input name=\"topic\" label=\"想聊的话题\" placeholder=\"写一句下期最想讨论的问题或角度\" />\n\n<button primary submit>提交投票</button>\n<button>先不参加</button>\n</card>\n\n新一季我们趁热打铁接着开读。麻烦大家顺手挑出想共读的书和方便的时段，有想讨论的切入点也欢迎留一句，收集完会按票数定下下期安排；如果这期时间凑不上，直接点「先不参加」就行，下回随时归队。"
    },
    {
      "id": "s07-display-interact-hotel",
      "title": "三家民宿对比并直接预订（展示+交互同卡）",
      "user": "帮我把这三家山谷民宿做成一张卡片：上半部分对比价格、评分和特色，下半部分直接让我选一家、填入住日期、入住人数、备注，并放「锁定这家」和「再看看」按钮：\n- 松风小筑：680 元/晚，4.9 分，带私汤和露台，离徒步入口 5 分钟，仅剩 1 间。\n- 溪畔木屋：520 元/晚，4.7 分，临溪安静，含双早，房间充足。\n- 云顶玻璃房：890 元/晚，4.8 分，全景星空，不含早，仅剩 2 间。",
      "reply": "<card title=\"山谷民宿对比与预订\" subtitle=\"对比三家民宿后，在下方填写入住信息\">\n\n| 民宿 | 价格 | 评分 | 特色 | 房态 |\n|---|---|---|---|---|\n| 松风小筑 | 680 元/晚 | 4.9 | 带私汤和露台，离徒步入口 5 分钟 | <badge tone=\"danger\">仅剩 1 间</badge> |\n| 溪畔木屋 | 520 元/晚 | 4.7 | 临溪安静，含双早 | <badge tone=\"success\">房间充足</badge> |\n| 云顶玻璃房 | 890 元/晚 | 4.8 | 全景星空，不含早 | <badge tone=\"warning\">仅剩 2 间</badge> |\n\n---\n\n<choice name=\"homestay\" label=\"选择民宿\" options=\"松风小筑|溪畔木屋|云顶玻璃房\" required />\n<date name=\"checkin_date\" label=\"入住日期\" required />\n<input name=\"guests\" label=\"入住人数\" type=\"number\" min=\"1\" placeholder=\"如：2\" required />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"如：预计到店时间、加床或饮食需求等（选填）\" />\n\n<button primary submit action=\"lock\">锁定这家</button>\n<button action=\"later\">再看看</button>\n</card>"
    },
    {
      "id": "s08-display-interact-vendor",
      "title": "包装厂报价对比并下单（展示+交互同卡）",
      "user": "四家礼盒包装厂的报价出来了，做成一张卡片：先用条形或表格把单价和交期对比清楚，下面直接让我选定供应商、填首批订购数量（默认 500）、勾选是否先寄大货样、放「确认下单」和「重新询价」按钮：\n- 华盛包装：11.8 元/个，交期 10 天，起订 300 个，质量最稳。\n- 恒达彩印：10.4 元/个，交期 14 天，起订 500 个，价格最低。\n- 锦程纸品：12.6 元/个，交期 7 天，起订 200 个，最快交货。\n- 蓝鲸工艺：13.2 元/个，交期 12 天，起订 300 个，烫金工艺最好。",
      "reply": "<card title=\"礼盒包装厂报价对比与下单\" subtitle=\"4 家供应商报价\" badge=\"待选定\" tone=\"info\">\n\n| 供应商 | 单价 | 交期 | 起订量 | 特点 |\n| --- | --- | --- | --- | --- |\n| 华盛包装 | 11.8 元/个 | 10 天 | 300 个 | 质量最稳 |\n| 恒达彩印 | 10.4 元/个 | 14 天 | 500 个 | <badge tone=\"success\">价格最低</badge> |\n| 锦程纸品 | 12.6 元/个 | 7 天 | 200 个 | <badge tone=\"info\">最快交货</badge> |\n| 蓝鲸工艺 | 13.2 元/个 | 12 天 | 300 个 | 烫金工艺最好 |\n\n---\n\n<choice name=\"supplier\" label=\"选定供应商\" options=\"华盛包装|恒达彩印|锦程纸品|蓝鲸工艺\" required />\n<input name=\"quantity\" label=\"首批订购数量（个）\" type=\"number\" min=\"200\" default=\"500\" required />\n<toggle name=\"sample_first\" label=\"先寄大货样\" />\n\n<button primary submit>确认下单</button>\n<button>重新询价</button>\n</card>"
    },
    {
      "id": "s09-question-course",
      "title": "木工体验课完整报名表（多种表单控件+按钮）",
      "user": "帮我做一张「周日手工木作托盘体验课」的报名卡片，包含以下表单控件和按钮：\n- 选木料（黑胡桃木 / 白橡木 / 樱桃木，默认黑胡桃木，必填，用小块展示）\n- 多选想体验的工序（手刨修面 / 激光刻字 / 木蜡油涂装 / 砂纸精磨）\n- 报名人数（数字输入，1 到 6 人，默认 1）\n- 预约日期（默认 2026-12-20，必填）和场次时间（默认 14:00）\n- 托盘刻字内容（单行输入）\n- 现场借用围裙与护目镜（开关，默认开启）\n- 按钮：「确认报名」（主按钮、提交校验）、「暂不参加」（次要按钮）、「取消已有预约」（危险按钮）、「查看工坊路线」（打开 https://example.com/woodshop）。",
      "reply": "<card title=\"周日手工木作托盘体验课\">\n<choice name=\"wood\" label=\"选木料\" options=\"黑胡桃木|白橡木|樱桃木\" default=\"黑胡桃木\" display=\"chips\" required />\n<choice name=\"processes\" label=\"想体验的工序\" options=\"手刨修面|激光刻字|木蜡油涂装|砂纸精磨\" multiple />\n<input name=\"count\" label=\"报名人数\" type=\"number\" min=\"1\" max=\"6\" default=\"1\" />\n<date name=\"date\" label=\"预约日期\" default=\"2026-12-20\" required />\n<time name=\"session_time\" label=\"场次时间\" default=\"14:00\" />\n<input name=\"engraving\" label=\"托盘刻字内容\" type=\"text\" placeholder=\"选填，输入想刻的文字\" />\n<toggle name=\"borrow_gear\" label=\"现场借用围裙与护目镜\" checked />\n<button primary submit>确认报名</button>\n<button>暂不参加</button>\n<button danger>取消已有预约</button>\n<button url=\"https://example.com/woodshop\">查看工坊路线</button>\n</card>"
    },
    {
      "id": "s10-question-meeting",
      "title": "志愿队月度例会登记（下拉+自定义+日期时间+多行）",
      "user": "做一张社区志愿队月度例会的登记卡片，包含：\n- 所属小组（下拉选择：环保宣传组 / 敬老探访组 / 图书整理组 / 应急支援组 / 活动摄影组 / 物资后勤组，必填）\n- 本次想汇报的议题（选项：活动复盘 / 物资申请 / 新人培训，允许自己写一句）\n- 材料提交截止时间（日期时间选择器）\n- 详细补充说明（多行输入框）\n- 按钮：「提交登记」（主按钮）和「本次请假」（次要按钮）。",
      "reply": "<card title=\"社区志愿队月度例会登记\">\n<choice name=\"group\" label=\"所属小组\" options=\"环保宣传组|敬老探访组|图书整理组|应急支援组|活动摄影组|物资后勤组\" display=\"dropdown\" required />\n<choice name=\"topic\" label=\"本次想汇报的议题\" options=\"活动复盘|物资申请|新人培训\" allow-custom placeholder=\"其他议题可自己写一句\" />\n<datetime name=\"deadline\" label=\"材料提交截止时间\" />\n<input name=\"notes\" label=\"详细补充说明\" type=\"multiline\" placeholder=\"填写具体内容或需要提前协调的事项\" />\n<button primary submit>提交登记</button>\n<button>本次请假</button>\n</card>"
    },
    {
      "id": "s11-quick-choice-lunch",
      "title": "部门聚餐快捷选择（快捷提问）",
      "user": "周五中午团队聚餐，在「老街本帮菜」「川西小馆」「地中海轻食」三家里选一家。做成那种点一下选项就直接选好的快捷提问卡片，不要加额外输入框和按钮。",
      "reply": "<card title=\"周五中午团队聚餐\">\n<choice name=\"restaurant\" label=\"选一家餐厅\" options=\"老街本帮菜|川西小馆|地中海轻食\" />\n</card>"
    },
    {
      "id": "s12-quick-choice-theme",
      "title": "社区电影夜选片（快捷提问）",
      "user": "本周六草坪电影夜三部备选：《千与千寻》《海街日记》《疯狂动物城》。做成快捷提问卡片让我点一下就定下来。",
      "reply": "<card title=\"本周六草坪电影夜\">\n<choice name=\"movie\" label=\"选一部放映\" options=\"《千与千寻》|《海街日记》|《疯狂动物城》\" />\n</card>"
    },
    {
      "id": "s13-live-packing",
      "title": "露营装备勾选清单（活卡片）",
      "user": "帮我做一张周末露营的装备准备活卡片，不用提交按钮，方便我边收拾边勾、随时改备注：帐篷与地钉、充气睡垫、卡式炉与气罐、头灯和营地灯、防潮垫、急救包；再加一个多选「额外带的吃的」（手冲咖啡/烤肉食材/水果/棉花糖）和一个备注输入框。",
      "reply": "<card title=\"周末露营装备清单\" subtitle=\"边收拾边勾，改动自动保存\">\n<toggle name=\"tent\" label=\"帐篷与地钉\" />\n<toggle name=\"pad\" label=\"充气睡垫\" />\n<toggle name=\"stove\" label=\"卡式炉与气罐\" />\n<toggle name=\"lights\" label=\"头灯和营地灯\" />\n<toggle name=\"mat\" label=\"防潮垫\" />\n<toggle name=\"first_aid\" label=\"急救包\" />\n<choice name=\"extra_food\" label=\"额外带的吃的\" options=\"手冲咖啡|烤肉食材|水果|棉花糖\" multiple />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"随时记要补买或注意的事\" />\n</card>"
    },
    {
      "id": "s14-live-habit",
      "title": "本周居家运动打卡（活卡片）",
      "user": "做一张本周居家运动记录的活卡片（不要提交按钮，我每天随时来改）：开关包括「拉伸 15 分钟」「核心训练 20 分钟」「户外快走 5 公里」「23 点前入睡」，再放一个数字输入框「本周累计运动分钟数」和一个单行输入框「身体状态备注」。",
      "reply": "<card title=\"本周居家运动记录\" subtitle=\"随时勾选和更新，自动保存\">\n<toggle name=\"stretch\" label=\"拉伸 15 分钟\" />\n<toggle name=\"core\" label=\"核心训练 20 分钟\" />\n<toggle name=\"walk\" label=\"户外快走 5 公里\" />\n<toggle name=\"sleep_early\" label=\"23 点前入睡\" />\n<input name=\"total_minutes\" label=\"本周累计运动分钟数\" type=\"number\" min=\"0\" placeholder=\"0\" />\n<input name=\"body_note\" label=\"身体状态备注\" placeholder=\"例如：肌肉酸痛、睡眠或精力情况\" />\n</card>"
    },
    {
      "id": "s15-trend-multi-bar",
      "title": "咖啡馆多系列柱状趋势+品类横条占比",
      "user": "把社区咖啡馆近六周的出杯数据和品类构成做成一张卡片：上面用柱状趋势对比白班和晚班两根柱子，下面用分段横条占比看四个品类：\n- 近 6 周出杯（杯）：白班 420 / 455 / 438 / 470 / 492 / 518；晚班 260 / 295 / 310 / 348 / 375 / 412。\n- 本月品类占比（杯）：意式拿铁 1,420（最稳的招牌）、美式与冷萃 980（上午刚需）、手冲单品 540（周末增长快）、无咖啡因茶饮 360（下午茶为主）。",
      "reply": "<card title=\"社区咖啡馆出杯与品类构成\" subtitle=\"近 6 周出杯趋势 · 本月品类占比（杯）\" badge=\"月度观察\" tone=\"info\">\n\n<trend style=\"bar\" unit=\"杯\" labels=\"第1周|第2周|第3周|第4周|第5周|第6周\">\n  <series label=\"白班\" values=\"420|455|438|470|492|518\" />\n  <series label=\"晚班\" values=\"260|295|310|348|375|412\" />\n</trend>\n\n<share style=\"bar\" title=\"本月品类占比\" unit=\"杯\">\n  <part label=\"意式拿铁\" value=\"1420\" sub=\"最稳的招牌\" />\n  <part label=\"美式与冷萃\" value=\"980\" sub=\"上午刚需\" />\n  <part label=\"手冲单品\" value=\"540\" sub=\"周末增长快\" />\n  <part label=\"无咖啡因茶饮\" value=\"360\" sub=\"下午茶为主\" />\n</share>\n\n</card>\n\n白班六周都在晚班之上，但晚班涨得更快：从 260 涨到 412（+58%），白班从 420 到 518（+23%），两班的差距从 160 杯缩到 106 杯。晚班每周都创出这六周的新高，第 3 周只有白班小幅回落，整体都在往上走。\n\n品类这边，意式拿铁一支独大，占 43%，加上美式与冷萃就到七成多，是店里的基本盘；手冲单品占 16%，是唯一带增长故事的品类，值得在周末加推。"
    },
    {
      "id": "s16-bars-profit-loss",
      "title": "驿站盈亏排行（含负数条形+折叠明细）",
      "user": "把八个社区便民驿站本月的盈亏做成一张卡片：用条形从高到低排（带正负数），下面放一个折叠区块列出亏损站点的具体原因：\n- 盈亏（万元）：东门旗舰站 +18.4、南湖花园站 +12.6、西站换乘站 +9.2、北苑老区站 +4.5、科技园东站 +1.8、滨江新村站 -2.3、城西物流站 -5.6、山脚度假站 -8.1。\n- 亏损原因明细：滨江新村站刚开业 3 周客流未起；城西物流站冷柜维修花掉 4.2 万；山脚度假站淡季工作日几乎无人。",
      "reply": "八个站本月合计 **+30.5 万元**：五个站盈利、三个站亏损，亏损原因收在下面的折叠区块里。\n\n<card title=\"社区便民驿站本月盈亏\" subtitle=\"8 个站点 · 单位：万元\" badge=\"5 盈 3 亏\" tone=\"info\">\n\n<bars unit=\"万元\" sort=\"desc\">\n  <part label=\"东门旗舰站\" value=\"18.4\" />\n  <part label=\"南湖花园站\" value=\"12.6\" />\n  <part label=\"西站换乘站\" value=\"9.2\" />\n  <part label=\"北苑老区站\" value=\"4.5\" />\n  <part label=\"科技园东站\" value=\"1.8\" />\n  <part label=\"滨江新村站\" value=\"-2.3\" />\n  <part label=\"城西物流站\" value=\"-5.6\" />\n  <part label=\"山脚度假站\" value=\"-8.1\" />\n</bars>\n\n<details>\n<summary>亏损原因明细（3 个站）</summary>\n\n<item icon=\"alert\" title=\"滨江新村站 · −2.3 万元\" sub=\"刚开业 3 周，客流还没起来\" />\n<item icon=\"alert\" title=\"城西物流站 · −5.6 万元\" sub=\"冷柜维修花掉 4.2 万元，一次性支出吃掉了当月利润\" />\n<item icon=\"alert\" title=\"山脚度假站 · −8.1 万元\" sub=\"淡季工作日几乎无人，收入撑不住固定开支\" />\n\n</details>\n\n</card>\n\n三家里只有城西物流站是偶发的设备支出，修完就过去了；山脚度假站亏得最多、又是季节性的，淡季这几月的固定成本可能得另想办法。"
    },
    {
      "id": "s17-edge-wide-table",
      "title": "边界：7 列宽表格（咖啡机横评）",
      "user": "把这六款家用半自动咖啡机的 7 个维度做成一张卡片里的表格，别删列，我要一次横着对比完：\n列：型号、价格、泵压、水箱容量、内置磨豆、蒸汽奶泡、综合评分。\n- 晨雾 M1：1,899 元、15 Bar、1.8L、无、单孔蒸汽、4.3 分\n- 极光 Pro：3,499 元、15 Bar、2.2L、锥刀 30 档、强力三孔、4.7 分\n- 琥珀 S2：2,599 元、20 Bar、1.5L、无、旋转蒸汽棒、4.4 分\n- 火山 Dual：5,899 元、9 Bar 恒压、2.5L、无、独立双锅炉、4.9 分\n- 轻羽 Mini：1,299 元、15 Bar、1.1L、无、基础打奶泡、4.0 分\n- 橡木 Barista：4,299 元、15 Bar、2.4L、平刀 40 档、温控蒸汽、4.8 分",
      "reply": "<card title=\"家用半自动咖啡机对比\" subtitle=\"6 款型号 · 7 个维度\">\n| 型号 | 价格 | 泵压 | 水箱容量 | 内置磨豆 | 蒸汽奶泡 | 综合评分 |\n| --- | ---: | --- | ---: | --- | --- | ---: |\n| 晨雾 M1 | 1,899 元 | 15 Bar | 1.8L | 无 | 单孔蒸汽 | 4.3 分 |\n| 极光 Pro | 3,499 元 | 15 Bar | 2.2L | 锥刀 30 档 | 强力三孔 | 4.7 分 |\n| 琥珀 S2 | 2,599 元 | 20 Bar | 1.5L | 无 | 旋转蒸汽棒 | 4.4 分 |\n| 火山 Dual | 5,899 元 | 9 Bar 恒压 | 2.5L | 无 | 独立双锅炉 | 4.9 分 |\n| 轻羽 Mini | 1,299 元 | 15 Bar | 1.1L | 无 | 基础打奶泡 | 4.0 分 |\n| 橡木 Barista | 4,299 元 | 15 Bar | 2.4L | 平刀 40 档 | 温控蒸汽 | 4.8 分 |\n</card>"
    },
    {
      "id": "s18-edge-long-text",
      "title": "边界：超长名称与超长副标题",
      "user": "把下面几个老旧小区微改造项目做成卡片（包含条目列表和预算条形对比），项目名字和说明都按原样保留，不要缩写：\n1. 「城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程」— 预算 42.5 万元，说明：涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天，状态：施工中。\n2. 「滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目」— 预算 36.8 万元，说明：替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛，状态：待验收。\n3. 「东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新」— 预算 28.4 万元，说明：加装微孔木质吸音板 140 平米并更换静音新风机组两套，状态：已完工。\n4. 「南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程」— 预算 19.6 万元，说明：新增 60 个带过载断电保护的充电插口及独立烟感报警，状态：招标中。",
      "reply": "<card title=\"老旧小区微改造项目\" subtitle=\"共 4 个项目 · 总预算 127.3 万元\">\n<item icon=\"tasks\" title=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" sub=\"涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天\" badge=\"施工中\" tone=\"info\" />\n<item icon=\"clock\" title=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" sub=\"替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛\" badge=\"待验收\" tone=\"warning\" />\n<item icon=\"check\" title=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" sub=\"加装微孔木质吸音板 140 平米并更换静音新风机组两套\" badge=\"已完工\" tone=\"success\" />\n<item icon=\"doc\" title=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" sub=\"新增 60 个带过载断电保护的充电插口及独立烟感报警\" badge=\"招标中\" tone=\"neutral\" />\n\n---\n\n<bars title=\"预算对比\" unit=\"万元\" sort=\"desc\">\n  <part label=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" value=\"42.5\" sub=\"施工中\" />\n  <part label=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" value=\"36.8\" sub=\"待验收\" />\n  <part label=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" value=\"28.4\" sub=\"已完工\" />\n  <part label=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" value=\"19.6\" sub=\"招标中\" />\n</bars>\n</card>"
    },
    {
      "id": "s19-edge-many-items",
      "title": "边界：14 项条目与条形排行",
      "user": "社区文化馆这学期有 14 个兴趣社团，帮我把全部 14 个都做成卡片（用条形排报名人数，或者条目列清状态），一个都别省略：\n1. 亲子木工坊 58 人（已满）；2. 手捏陶艺社 52 人（已满）；3. 城市速写团 47 人（余 3 位）；4. 胶片摄影社 44 人（余 6 位）；5. 古琴入门班 39 人（余 1 位）；6. 烘焙甜点社 37 人（已满）；7. 户外徒步队 35 人（余 15 位）；8. 合唱团 33 人（余 7 位）；9. 围棋研究社 29 人（余 11 位）；10. 旧衣改造社 26 人（余 4 位）；11. 观鸟笔记社 24 人（余 6 位）；12. 书法研习班 21 人（余 9 位）；13. 桌游推理社 18 人（余 12 位）；14. 阳台园艺社 15 人（余 15 位）。",
      "reply": "<card title=\"社区文化馆兴趣社团报名情况\" subtitle=\"本学期共 14 个社团\" badge=\"11 个可报\" tone=\"info\">\n<stat label=\"总报名\" value=\"478\" unit=\"人\" />\n<stat label=\"已报满\" value=\"3\" unit=\"个\" note=\"木工、陶艺、烘焙\" />\n<stat label=\"剩余名额\" value=\"89\" unit=\"位\" />\n\n<bars title=\"各社团报名人数排行\" unit=\"人\" sort=\"desc\">\n  <part label=\"亲子木工坊\" value=\"58\" sub=\"已满\" />\n  <part label=\"手捏陶艺社\" value=\"52\" sub=\"已满\" />\n  <part label=\"城市速写团\" value=\"47\" sub=\"余 3 位\" />\n  <part label=\"胶片摄影社\" value=\"44\" sub=\"余 6 位\" />\n  <part label=\"古琴入门班\" value=\"39\" sub=\"余 1 位\" />\n  <part label=\"烘焙甜点社\" value=\"37\" sub=\"已满\" />\n  <part label=\"户外徒步队\" value=\"35\" sub=\"余 15 位\" />\n  <part label=\"合唱团\" value=\"33\" sub=\"余 7 位\" />\n  <part label=\"围棋研究社\" value=\"29\" sub=\"余 11 位\" />\n  <part label=\"旧衣改造社\" value=\"26\" sub=\"余 4 位\" />\n  <part label=\"观鸟笔记社\" value=\"24\" sub=\"余 6 位\" />\n  <part label=\"书法研习班\" value=\"21\" sub=\"余 9 位\" />\n  <part label=\"桌游推理社\" value=\"18\" sub=\"余 12 位\" />\n  <part label=\"阳台园艺社\" value=\"15\" sub=\"余 15 位\" />\n</bars>\n</card>"
    },
    {
      "id": "s20-edge-many-points",
      "title": "边界：28 天双线密集趋势",
      "user": "把社区健身房 28 天（1日到28日）的两条入场人次曲线做成一张趋势卡片，28 个点全部放进去：\n- 日间时段（07:00-17:00）：42, 48, 45, 51, 55, 78, 72, 44, 49, 53, 50, 58, 82, 76, 46, 52, 54, 57, 61, 88, 80, 49, 55, 59, 62, 66, 91, 85\n- 晚间高峰（17:00-22:00）：86, 92, 95, 89, 104, 68, 62, 90, 96, 101, 94, 112, 74, 66, 94, 102, 108, 99, 118, 78, 70, 98, 106, 115, 110, 124, 82, 75",
      "reply": "<card title=\"社区健身房 28 天入场人次\" subtitle=\"1 日至 28 日 · 日间与晚间分时段对比\">\n<trend style=\"line\" unit=\"人次\" labels=\"1日|2日|3日|4日|5日|6日|7日|8日|9日|10日|11日|12日|13日|14日|15日|16日|17日|18日|19日|20日|21日|22日|23日|24日|25日|26日|27日|28日\">\n  <series label=\"日间时段 (07:00-17:00)\" values=\"42|48|45|51|55|78|72|44|49|53|50|58|82|76|46|52|54|57|61|88|80|49|55|59|62|66|91|85\" />\n  <series label=\"晚间高峰 (17:00-22:00)\" values=\"86|92|95|89|104|68|62|90|96|101|94|112|74|66|94|102|108|99|118|78|70|98|106|115|110|124|82|75\" />\n</trend>\n</card>\n\n两条曲线呈明显的 7 天周期且刚好反相，整体都在逐周走高：晚间高峰在工作日冲高（最高 26 日 124 人次）、周末回落，日间时段则在每第 6、7 天冲高（最高 27 日 91 人次）并反超晚间。"
    },
    {
      "id": "s21-edge-columns-details",
      "title": "边界：分栏嵌套关键数字、条目与折叠明细",
      "user": "帮我把两套 90 平米旧房翻新方案做成一张并排分栏对比的卡片，每一栏里都要有关键数字、核心亮点条目，再各放一个折叠区块装分项报价明细：\n- 方案 A「北欧原木风」：总价 16.8 万、工期 55 天。亮点：全屋白橡木地板、开放式岛台、保留原户型采光。折叠报价明细：拆改水电 3.4 万、木作定制 5.8 万、墙面地砖 4.2 万、灯具五金 1.8 万、软装窗帘 1.6 万。\n- 方案 B「现代极简风」：总价 19.4 万、工期 68 天。亮点：微水泥通铺、无主灯磁吸轨道、全屋隐形门与收纳墙。折叠报价明细：拆改水电 3.8 万、微水泥与找平 5.2 万、全屋柜体 6.4 万、智能灯光 2.6 万、软装洁具 1.4 万。",
      "reply": "<card title=\"90㎡ 旧房翻新方案对比\" subtitle=\"两套方案总价、工期、亮点与分项报价\">\n<columns>\n<col>\n\n### 方案 A · 北欧原木风\n\n<stat label=\"总价\" value=\"16.8 万\" note=\"较方案 B 省 2.6 万\" tone=\"good\" />\n<stat label=\"工期\" value=\"55 天\" note=\"较方案 B 快 13 天\" tone=\"good\" />\n\n**核心亮点**\n\n<item icon=\"star\" title=\"全屋白橡木地板\" />\n<item icon=\"star\" title=\"开放式岛台\" />\n<item icon=\"star\" title=\"保留原户型采光\" />\n\n<details>\n<summary>分项报价明细（合计 16.8 万）</summary>\n\n<item icon=\"doc\" title=\"拆改水电\" value=\"3.4 万\" />\n<item icon=\"doc\" title=\"木作定制\" value=\"5.8 万\" />\n<item icon=\"doc\" title=\"墙面地砖\" value=\"4.2 万\" />\n<item icon=\"doc\" title=\"灯具五金\" value=\"1.8 万\" />\n<item icon=\"doc\" title=\"软装窗帘\" value=\"1.6 万\" />\n\n</details>\n\n</col>\n<col>\n\n### 方案 B · 现代极简风\n\n<stat label=\"总价\" value=\"19.4 万\" note=\"较方案 A 高 2.6 万\" />\n<stat label=\"工期\" value=\"68 天\" note=\"较方案 A 多 13 天\" />\n\n**核心亮点**\n\n<item icon=\"star\" title=\"微水泥通铺\" />\n<item icon=\"star\" title=\"无主灯磁吸轨道\" />\n<item icon=\"star\" title=\"全屋隐形门与收纳墙\" />\n\n<details>\n<summary>分项报价明细（合计 19.4 万）</summary>\n\n<item icon=\"doc\" title=\"拆改水电\" value=\"3.8 万\" />\n<item icon=\"doc\" title=\"微水泥与找平\" value=\"5.2 万\" />\n<item icon=\"doc\" title=\"全屋柜体\" value=\"6.4 万\" />\n<item icon=\"doc\" title=\"智能灯光\" value=\"2.6 万\" />\n<item icon=\"doc\" title=\"软装洁具\" value=\"1.4 万\" />\n\n</details>\n\n</col>\n</columns>\n</card>"
    },
    {
      "id": "s22-open-pet-clinic",
      "title": "开放发挥：两只猫的年度体检与疫苗",
      "user": "下面是我家两只猫今年的体检和花销记录，请你用卡片把这件事做得尽量丰富、好看：\n- 橘座（4 岁公猫）：体重 5.6 kg（近四次：4.9 → 5.1 → 5.4 → 5.6，医生建议控食），血常规正常，牙结石轻度，猫三联已打（有效期至 2027-05），狂犬下月到期。\n- 煤球（2 岁母猫）：体重 3.8 kg（近四次：3.2 → 3.5 → 3.7 → 3.8，标准），各项指标全绿，猫三联和狂犬都刚续完。\n- 今年宠物医院总花销 2,680 元：体检套餐 1,180 元、疫苗与驱虫 640 元、洁牙与护理 520 元、处方粮与益生菌 340 元。\n- 下一步：预约橘座下月的狂犬疫苗和一次口腔复查。",
      "reply": "<card title=\"年度体检档案\" subtitle=\"橘座（4 岁公猫）· 煤球（2 岁母猫）\" badge=\"1 项待跟进\" tone=\"warning\">\n<stat label=\"橘座体重\" value=\"5.6\" unit=\"kg\" note=\"四连涨 · 建议控食\" tone=\"bad\" trend=\"4.9,5.1,5.4,5.6\" />\n<stat label=\"煤球体重\" value=\"3.8\" unit=\"kg\" note=\"体重标准 · 指标全绿\" tone=\"good\" trend=\"3.2,3.5,3.7,3.8\" />\n<stat label=\"今年医疗花销\" value=\"2,680\" unit=\"元\" note=\"体检 · 疫苗 · 护理 · 处方粮\" />\n\n<callout tone=\"warning\" title=\"橘座重点关注\">\n狂犬疫苗将于下月到期，同时存在轻度牙结石，建议合并安排一次复诊；近四次体重从 4.9 kg 连续涨至 5.6 kg（+0.7 kg），日常需按医嘱控食。\n</callout>\n\n| 检查项 | 橘座（4 岁公猫） | 煤球（2 岁母猫） |\n| --- | --- | --- |\n| 体重 | 5.6 kg <badge tone=\"warning\">建议控食</badge> | 3.8 kg <badge tone=\"success\">标准</badge> |\n| 常规指标 | 血常规 <badge tone=\"success\">正常</badge> | 各项指标 <badge tone=\"success\">全绿</badge> |\n| 口腔情况 | 轻度牙结石 <badge tone=\"warning\">待复查</badge> | 各项指标 <badge tone=\"success\">全绿</badge> |\n| 猫三联 | 有效至 2027-05 <badge tone=\"success\">已打</badge> | 刚续完 <badge tone=\"success\">有效</badge> |\n| 狂犬疫苗 | 下月到期 <badge tone=\"danger\">需预约</badge> | 刚续完 <badge tone=\"success\">有效</badge> |\n\n---\n\n<trend title=\"近四次体重走势\" unit=\"kg\" labels=\"第 1 次|第 2 次|第 3 次|第 4 次\">\n  <series label=\"橘座\" values=\"4.9|5.1|5.4|5.6\" />\n  <series label=\"煤球\" values=\"3.2|3.5|3.7|3.8\" />\n</trend>\n</card>\n\n<card title=\"今年宠物医院花销\" subtitle=\"共 4 类支出\" badge=\"2,680 元\" tone=\"info\">\n<share style=\"ring\" unit=\"元\" total-label=\"年度总花销\">\n  <part label=\"体检套餐\" value=\"1180\" />\n  <part label=\"疫苗与驱虫\" value=\"640\" />\n  <part label=\"洁牙与护理\" value=\"520\" />\n  <part label=\"处方粮与益生菌\" value=\"340\" />\n</share>\n</card>\n\n<card title=\"橘座下月复诊清单\" subtitle=\"可随时勾选和补充，进度会自动保存\" badge=\"待预约\" tone=\"warning\">\n<toggle name=\"rabies_booked\" label=\"预约下月狂犬疫苗\" />\n<toggle name=\"dental_booked\" label=\"预约口腔复查（轻度牙结石，可与疫苗同天）\" />\n<toggle name=\"diet_plan\" label=\"落实医生控食建议\" />\n<date name=\"appointment_date\" label=\"计划复诊日期\" />\n<input name=\"clinic_note\" label=\"医院与医嘱备注\" placeholder=\"比如预约好的医院、时段，或医生建议的每日喂食量\" />\n</card>\n\n最后那张清单可以直接勾选、填上预约日期，内容会一直留着。定好下月哪天带橘座去医院，或者想让我提前提醒，随时说一声就行。"
    },
    {
      "id": "s23-open-marathon",
      "title": "开放发挥：半年半马备赛总结与赛前安排",
      "user": "这是我过去 6 个月备战半程马拉松的训练记录和下周日比赛安排，用卡片把这件事做得尽量丰富、好看：\n- 月跑量（公里）：7月 62、8月 84、9月 108、10月 126、11月 142、12月 95（赛前减量）。总计 617 公里，最长单次 18 公里，最佳配速 5'18\"/km。\n- 训练类型占比：有氧慢跑 65%、节奏跑 20%、间歇跑 10%、力量与恢复 5%。\n- 赛前最后一周节点：周二 8 公里轻松跑、周四 5 公里配速体验、周五领参赛包、周六碳水补充与早睡、周日 07:30 鸣枪。\n- 装备还差确认：能量胶带 3 条还是 4 条、比赛鞋穿旧碳板还是新训练鞋。",
      "reply": "这半年稳步拉量加上赛前及时减量，备战节奏相当扎实。选完最后一张卡里的装备锁定后，需要的话我再顺手帮你配一份比赛日早晨的出发与补给节点清单。\n\n<card title=\"半年半马备战总览\" subtitle=\"7 月 – 12 月训练复盘\" badge=\"累计 617 km\" tone=\"success\">\n<stat label=\"累计跑量\" value=\"617\" unit=\"km\" note=\"月均 102.8 km\" tone=\"good\" />\n<stat label=\"峰值月跑量\" value=\"142\" unit=\"km\" note=\"11 月达成 · 12 月减量 33%\" tone=\"good\" />\n<stat label=\"最长单次\" value=\"18\" unit=\"km\" note=\"约半马 85% 距离\" />\n<stat label=\"最佳配速\" value=\"5′18″\" unit=\"/km\" note=\"周期最快记录\" />\n\n<trend style=\"bar\" title=\"月跑量走势（12 月赛前减量）\" unit=\"km\" labels=\"7月|8月|9月|10月|11月|12月\" values=\"62|84|108|126|142|95\" />\n\n---\n\n<share style=\"ring\" title=\"训练类型占比\" unit=\"%\" total-label=\"训练构成\">\n  <part label=\"有氧慢跑\" value=\"65\" />\n  <part label=\"节奏跑\" value=\"20\" />\n  <part label=\"间歇跑\" value=\"10\" />\n  <part label=\"力量与恢复\" value=\"5\" />\n</share>\n</card>\n\n<card title=\"赛前最后一周安排\" subtitle=\"减量蓄力 · 迎接周日鸣枪\" badge=\"比赛周\" tone=\"info\">\n<timeline>\n  <event time=\"周二\" title=\"8 公里轻松跑\" sub=\"保持跑感与腿部弹性，严格控速不拉强度\" tone=\"neutral\" />\n  <event time=\"周四\" title=\"5 公里配速体验\" sub=\"找一下目标比赛节奏，跑后充分拉伸放松\" tone=\"neutral\" />\n  <event time=\"周五\" title=\"领参赛包\" sub=\"核对号码布、计时芯片与存衣袋，顺手盘点随身物品\" tone=\"active\" />\n  <event time=\"周六\" title=\"碳水补充与早睡\" sub=\"清淡高碳水饮食，定好闹钟并把次日装备提前摆齐\" tone=\"warning\" />\n  <event time=\"周日 07:30\" title=\"半程马拉松鸣枪\" sub=\"提前到场热身排空，前程稳住配速不盲目冲快\" tone=\"success\" />\n</timeline>\n</card>\n\n<card title=\"比赛装备确认\" subtitle=\"对照取舍后拍板，可顺手记下其他小件\" badge=\"待确认\" tone=\"warning\">\n<columns>\n<col>\n**能量胶：3 条 vs 4 条**\n- **3 条**：轻装无负担，按每 35–40 分钟补 1 条，适合 2 小时内完赛节奏。\n- **4 条**：多留 1 条防后程掉速或发虚，多背约 60g 换更稳的余量。\n</col>\n<col>\n**比赛鞋：旧碳板 vs 新训练鞋**\n- **旧碳板**：已充分磨合、推进效率高，确认中底回弹和鞋面无隐患即可直接上场。\n- **新训练鞋**：缓震保护更稳，但未经中长距离磨合容易在后程磨脚。\n</col>\n</columns>\n\n<callout tone=\"info\" title=\"试跑提醒\">\n如果倾向穿新训练鞋，建议借周二 8 公里或周四 5 公里提前试跑确认脚感，尽量不在比赛日首穿未磨合的装备。\n</callout>\n\n---\n\n<choice name=\"gels\" label=\"能量胶携带数量\" options=\"带 3 条（轻装标准补给）|带 4 条（多备 1 条留余量）\" display=\"chips\" required />\n<choice name=\"shoes\" label=\"比赛鞋选择\" options=\"旧碳板（已磨合·偏竞速）|新训练鞋（偏稳妥·先试跑）\" display=\"chips\" required />\n<input name=\"gear_note\" label=\"其他装备备注\" placeholder=\"例如：盐丸、凡士林、防磨贴等（可选）\" />\n<button primary submit>锁定比赛装备</button>\n</card>"
    },
    {
      "id": "s24-open-garden",
      "title": "开放发挥：阳台菜园春季计划",
      "user": "帮我把阳台菜园今年的春季种植计划做成卡片，尽量丰富、好看：\n- 预算 420 元：美植袋与花盆 150 元、营养土与羊粪肥 120 元、种苗与种子 90 元、滴灌配件 60 元。\n- 准备种 5 样：小番茄（已出苗 12 厘米，需搭架）、罗勒（刚发芽，喜光）、薄荷（长势很旺，要单独盆防串根）、迷迭香（越冬成活，控水）、生菜（待播种，周期 35 天）。\n- 目前阳台朝南日照 5 小时，西侧风比较大，番茄架要绑牢。\n- 周末打算采购缺的竹竿、绑带和缓释肥，顺便定一下每天自动滴灌的时间。",
      "reply": "<card title=\"阳台菜园 · 春季种植计划\" subtitle=\"朝南阳台 · 日照 5 小时/天\" badge=\"进行中\" tone=\"success\">\n<stat label=\"春季预算\" value=\"420 元\" note=\"4 项费用明细\" />\n<stat label=\"种植品种\" value=\"5 种\" note=\"4 种已在培 · 1 种待播\" tone=\"good\" />\n<stat label=\"阳台日照\" value=\"5 小时/天\" note=\"朝南 · 西侧风较大\" />\n\n<progress label=\"种植落地进度\" value=\"4\" total=\"5\" />\n\n---\n\n<item icon=\"star\" title=\"小番茄\" sub=\"已出苗 12 厘米，需尽快搭架并用绑带多点固定防风\" badge=\"已出苗 12cm\" tone=\"info\" />\n<item icon=\"bulb\" title=\"罗勒\" sub=\"刚发芽，喜光，建议优先安排在朝南日照最足的位置\" badge=\"刚发芽\" tone=\"info\" />\n<item icon=\"check\" title=\"薄荷\" sub=\"长势很旺，需单独分盆种植，防止串根抢占空间\" badge=\"长势很旺\" tone=\"success\" />\n<item icon=\"check\" title=\"迷迭香\" sub=\"已顺利越冬成活，耐旱怕涝，日常注意控水\" badge=\"越冬成活\" tone=\"success\" />\n<item icon=\"clock\" title=\"生菜\" sub=\"待播种，生长周期约 35 天，出菜较快\" badge=\"待播种\" tone=\"warning\" />\n\n---\n\n<share title=\"预算分配\" unit=\"元\" total-label=\"总预算\">\n  <part label=\"美植袋与花盆\" value=\"150\" />\n  <part label=\"营养土与羊粪肥\" value=\"120\" />\n  <part label=\"种苗与种子\" value=\"90\" />\n  <part label=\"滴灌配件\" value=\"60\" />\n</share>\n\n<callout tone=\"warning\" title=\"西侧防风提示\">\n阳台西侧风力较大，小番茄搭好竹竿架后务必用绑带把主枝、支架与花盆或护栏多点绑牢，避免大风吹倒折断。\n</callout>\n\n<details>\n<summary>布局与照料小贴士</summary>\n<columns>\n<col>\n**位置与分盆**\n- 小番茄、罗勒尽量放在朝南光线最稳的区域\n- 薄荷独立成盆，避免根系蔓延影响其他作物\n</col>\n<col>\n**浇水与节奏**\n- 迷迭香控水为主，装滴灌时可单独调小出水或手动补水\n- 生菜播种后保持表土微湿，约 35 天即可采收\n</col>\n</columns>\n</details>\n</card>\n\n<card title=\"周末采购与滴灌设置\" subtitle=\"可随时勾选进度和调整时间，自动保存\" badge=\"周末待办\" tone=\"info\">\n<toggle name=\"buy_bamboo\" label=\"竹竿（给小番茄搭架）\" />\n<toggle name=\"buy_ties\" label=\"绑带（加固番茄架防风）\" />\n<toggle name=\"buy_fertilizer\" label=\"缓释肥（春季追肥备用）\" />\n\n---\n\n<time name=\"drip_time\" label=\"每天自动滴灌时间\" default=\"07:30\" />\n<choice name=\"drip_freq\" label=\"滴灌频率\" options=\"每天早晨 1 次|早晚各 1 次|隔天 1 次\" default=\"每天早晨 1 次\" display=\"chips\" />\n<input name=\"garden_note\" label=\"随手记一句\" placeholder=\"例如：竹竿尺寸、迷迭香不接滴头\" />\n</card>\n\n自动滴灌默认先填了 **07:30**——春季早晨浇水蒸发慢、白天光照刚好利于吸收，也不容易夜间闷根，你可以直接在下面这张卡里随时改时间、勾选周末采购项。需要我给周末采购或生菜播种设个定时提醒的话，说一声就行。"
    }
  ],
  "deepseek": [
    {
      "id": "s01-bakery-dashboard",
      "title": "烘焙坊周报（关键数字+走势+趋势+提示框）",
      "user": "帮我把「麦田角烘焙坊」这周的经营情况做成一张汇总卡片给我看，关键数字带上最近 6 周走势，再配一条每日客流趋势和下周的风险提醒：\n- 本周营业额 28,450 元（较上周 +9.4%，近 6 周：22100、23400、24800、25200、26000、28450）\n- 平均客单价 46.5 元（较上周 +2.1 元，近 6 周：41.2、42.0、43.5、44.0、44.4、46.5）\n- 报废损耗率 4.8%（较上周 +1.3 个百分点，偏高）\n- 本周每日到店人次：周一 68、周二 74、周三 81、周四 79、周五 112、周六 156、周日 142\n- 提醒：进口发酵黄油下周一起每箱涨价 35 元，且周四冷库要停电检修 2 小时。",
      "reply": "<card title=\"麦田角烘焙坊 · 本周经营汇总\" subtitle=\"本周（周一至周日）\" badge=\"营业额 +9.4%\" tone=\"success\">\n<stat label=\"本周营业额\" value=\"28,450 元\" note=\"较上周 +9.4%\" tone=\"good\" trend=\"22100,23400,24800,25200,26000,28450\" />\n<stat label=\"平均客单价\" value=\"46.5 元\" note=\"较上周 +2.1 元\" tone=\"good\" trend=\"41.2,42.0,43.5,44.0,44.4,46.5\" />\n<stat label=\"报废损耗率\" value=\"4.8%\" note=\"较上周 +1.3 个百分点\" tone=\"bad\" />\n\n<trend title=\"每日到店人次\" unit=\"人次\" labels=\"周一|周二|周三|周四|周五|周六|周日\" values=\"68|74|81|79|112|156|142\" />\n\n<callout tone=\"warning\" title=\"下周两处风险\">\n- **原料成本**：进口发酵黄油从下周一起每箱涨价 35 元，按现在的用量会直接压在毛利上，涨价前可以先把下周的采购量补一批。\n- **运营**：周四冷库停电检修 2 小时，正好在备货时段，提前把需要冷藏的半成品挪走或错开生产，别让报废损耗率再往上走。\n</callout>\n</card>\n\n营业额已经连续六周往上走，客单价也同步在涨，这周真正要盯的只有报废损耗率——一周跳了 1.3 个百分点，而且下周黄油涨价、冷库停电两件事都往这个数上加压力。要不要我按现在的用量算一下黄油涨价每月多花多少、损耗率压回 3.5% 能省多少？"
    },
    {
      "id": "s02-greenhouse-budget",
      "title": "温室预算占比与展区电费排行（占比+条形）",
      "user": "把植物园温室这季度的维护预算构成和各展区单月电费做成卡片给我看，预算用环形占比，电费按从高到低排成条形：\n季度维护预算合计 48,000 元：温控与加湿 19,200 元、植物补种 11,500 元、照明与遮阳 8,600 元、病虫害防治 5,200 元、日常保洁 3,500 元。\n五个展区本月电费：热带雨林馆 6,420 元（恒温 26°C）、兰花育苗室 3,890 元（补光灯 14 小时）、水生植物区 2,740 元（循环水泵）、多肉沙生区 1,680 元（除湿为主）、蕨类阴生区 1,120 元（自然散射光）。",
      "reply": "<card title=\"季度维护预算构成\" subtitle=\"合计 48,000 元\">\n<share unit=\"元\" style=\"ring\">\n<part label=\"温控与加湿\" value=\"19200\" />\n<part label=\"植物补种\" value=\"11500\" />\n<part label=\"照明与遮阳\" value=\"8600\" />\n<part label=\"病虫害防治\" value=\"5200\" />\n<part label=\"日常保洁\" value=\"3500\" />\n</share>\n</card>\n\n<card title=\"各展区本月电费\" subtitle=\"五区合计 15,850 元\">\n<bars unit=\"元\" sort=\"desc\">\n<part label=\"热带雨林馆\" value=\"6420\" sub=\"恒温 26°C\" />\n<part label=\"兰花育苗室\" value=\"3890\" sub=\"补光灯 14 小时\" />\n<part label=\"水生植物区\" value=\"2740\" sub=\"循环水泵\" />\n<part label=\"多肉沙生区\" value=\"1680\" sub=\"除湿为主\" />\n<part label=\"蕨类阴生区\" value=\"1120\" sub=\"自然散射光\" />\n</bars>\n</card>\n\n两张卡里有个共同点：钱主要花在温度上。温控与加湿占季度预算四成，热带雨林馆一个馆就占了五区电费的 40.5%。"
    },
    {
      "id": "s03-workshop-prep",
      "title": "陶艺市集筹备（进度+条目+徽标）",
      "user": "秋季手作市集还有五天开场，把目前筹备进度和各项事项做成一张卡片，要有阶段进度、条目列表和状态徽标：\n- 整体四步流程：展品烧制 → 包装贴标 → 摊位布置 → 正式开摊，目前走到第 2 步「包装贴标」；另外 36 件展品已经完成 29 件打包。\n- 事项：釉下彩茶杯 18 件（已完成）、粗陶花器 11 件（已完成）、手工价签印刷（进行中，明天下午取货）、折叠木架与桌布（待确认，仓库钥匙还没拿到）、收款码与零钱（未开始）。",
      "reply": "距开场还有五天，整体流程走到第二步，卡在展品打包的最后几件和摊位物资上。\n\n<card title=\"秋季手作市集 · 筹备进度\" subtitle=\"展品烧制 → 包装贴标 → 摊位布置 → 正式开摊\" badge=\"距开场 5 天\" tone=\"warning\">\n\n<progress steps=\"展品烧制|包装贴标|摊位布置|正式开摊\" current=\"2\" />\n\n**展品打包**\n\n<progress value=\"29\" total=\"36\" />\n\n已完成 29 件，还差 7 件。\n\n---\n\n<item icon=\"check\" title=\"釉下彩茶杯\" sub=\"18 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"check\" title=\"粗陶花器\" sub=\"11 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"clock\" title=\"手工价签印刷\" sub=\"明天下午取货\" badge=\"进行中\" tone=\"info\" />\n<item icon=\"alert\" title=\"折叠木架与桌布\" sub=\"仓库钥匙还没拿到\" badge=\"待确认\" tone=\"warning\" />\n<item icon=\"info\" title=\"收款码与零钱\" sub=\"尚未开始\" badge=\"未开始\" tone=\"neutral\" />\n\n</card>\n\n木架和桌布是唯一卡住的一项：钥匙不到手，摊位布置那一步就开不了工。要不要我帮你列一条催钥匙的待办？"
    },
    {
      "id": "s04-release-incident",
      "title": "票务系统故障复盘（关键数字+时间线+提示框）",
      "user": "把昨晚社区演出票务系统的那次短暂故障做成一张复盘卡片，放上影响数字、按时间线的处理经过，以及一条后续注意提示：\n- 影响时长 38 分钟，失败订单 47 笔，自动退款 12 笔（已全部到账）。\n- 经过：19:05 开票瞬间并发冲高，支付回调超时率飙到 18%；19:12 值班收到告警并切出排队页；19:21 定位到数据库连接池上限只设了 20；19:30 扩容到 80 并重启节点；19:43 成功率恢复到 99.8%，积压订单处理完。\n- 注意：下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。",
      "reply": "<card title=\"社区演出票务故障复盘\" subtitle=\"19:05–19:43 · 共 38 分钟\" badge=\"已恢复\" tone=\"warning\">\n\n<stat label=\"影响时长\" value=\"38 分钟\" tone=\"bad\" />\n<stat label=\"失败订单\" value=\"47 笔\" tone=\"bad\" />\n<stat label=\"自动退款\" value=\"12 笔\" note=\"已全部到账\" tone=\"good\" />\n\n### 处理经过\n\n<timeline>\n<event time=\"19:05\" title=\"开票瞬间并发冲高\" sub=\"支付回调超时率飙到 18%\" tone=\"danger\" />\n<event time=\"19:12\" title=\"值班收到告警\" sub=\"切出排队页，挡住后续流量\" tone=\"warning\" />\n<event time=\"19:21\" title=\"定位根因\" sub=\"数据库连接池上限只设了 20\" tone=\"warning\" />\n<event time=\"19:30\" title=\"扩容并重启节点\" sub=\"连接池上限从 20 调到 80\" tone=\"success\" />\n<event time=\"19:43\" title=\"服务恢复\" sub=\"成功率回到 99.8%，积压订单处理完\" tone=\"success\" />\n</timeline>\n\n<callout tone=\"warning\" title=\"下周五还有一场热门儿童剧开票\">周三前必须完成压测，不要再临时改连接池。</callout>\n\n</card>\n\n根因只有一处：连接池上限只设了 20，扩到 80 并重启节点后就恢复了，所以这次不是流量超出预估，而是容量参数没跟上开票场景。真正要盯的是下周五那场——儿童剧比社区演出更热门，压测要在周三前做完，连接池不要再临时改。"
    },
    {
      "id": "s05-multi-card-trip",
      "title": "古镇三天行程（多张卡片夹气泡）",
      "user": "帮我把下周末「青溪古镇」三天两夜的行程整理成回复，用两三张卡片分开装（中间穿插简短文字说明）：一张行程概览卡、一张人均预算占比卡，再来一张出发前可以边收拾边勾的准备清单活卡片（不要提交按钮）。\n- 行程：周五晚抵达住临河客栈；周六上午老街早茶+木雕馆，下午手摇船+染坊体验；周日上午环湖骑行，下午返程。\n- 人均预算 1,450 元：住宿 560 元、餐饮 380 元、交通 240 元、门票与体验 190 元、杂费 80 元。\n- 清单：身份证、薄外套、防晒帽、充电宝、晕车药、相机备用电池。",
      "reply": "整理好了，按你说的分三块：行程按时间排下来，预算是人均数，清单可以边收拾边勾。\n\n<card title=\"青溪古镇 · 三天两夜\" subtitle=\"周五晚出发 · 周日下午返程\" badge=\"行程概览\" tone=\"info\">\n\n<timeline>\n<event time=\"周五 晚\" title=\"抵达，住临河客栈\" sub=\"放下行李就能沿河走一段，早点休息\" />\n<event time=\"周六 上午\" title=\"老街早茶 + 木雕馆\" sub=\"早茶趁早去，木雕馆在老街中段\" />\n<event time=\"周六 下午\" title=\"手摇船 + 染坊体验\" sub=\"坐船看两岸，染坊动手做一块\" />\n<event time=\"周日 上午\" title=\"环湖骑行\" sub=\"沿湖一圈，量力而行\" />\n<event time=\"周日 下午\" title=\"返程\" sub=\"留出收拾和退房的时间\" />\n</timeline>\n\n</card>\n\n两天两晚的正经行程都排在白天，周五晚只当落脚，不用赶。住宿占预算最多，是因为两晚都住在临河的客栈。\n\n<card title=\"人均预算\" subtitle=\"合计 1,450 元 · 含住宿、吃喝、来回和体验\" badge=\"占比\" tone=\"neutral\">\n\n<share unit=\"元\" total-label=\"人均总计\">\n<part label=\"住宿\" value=\"560\" sub=\"两晚 · 临河客栈\" />\n<part label=\"餐饮\" value=\"380\" />\n<part label=\"交通\" value=\"240\" />\n<part label=\"门票与体验\" value=\"190\" sub=\"木雕馆、手摇船、染坊\" />\n<part label=\"杂费\" value=\"80\" />\n</share>\n\n</card>\n\n住宿加餐饮是 940 元，占了大头；门票和体验加起来才 190，该花的花，不用在这上面省。\n\n<card title=\"出发前收拾清单\" subtitle=\"勾上就算收好，随时能改\" badge=\"可勾选\" tone=\"success\">\n\n<toggle name=\"id_card\" label=\"身份证\" />\n<toggle name=\"light_jacket\" label=\"薄外套（船上和早晚风大）\" />\n<toggle name=\"sun_hat\" label=\"防晒帽\" />\n<toggle name=\"power_bank\" label=\"充电宝\" />\n<toggle name=\"motion_sickness\" label=\"晕车药（坐船骑行前用得上）\" />\n<toggle name=\"camera_battery\" label=\"相机备用电池\" />\n\n</card>\n\n这张卡不用提交，勾完就留着，下次聊起时我看得到你收齐了没有。"
    },
    {
      "id": "s06-multi-card-reading",
      "title": "读书会季报与下期投票（多张卡片：展示+交互）",
      "user": "社区读书会这季度结束了，帮我在一条回复里做两张卡片，前后配几句总结：\n第一张卡放本季数据：6 期活动出勤人次分别是 14、18、16、21、24、27（画趋势），以及三本高分书目（《林间最后的小孩》4.8 分、《看不见的城市》4.6 分、《时间移民》4.5 分）。\n第二张卡让群友投票定下期：单选下一本书（《海风中失落的血色馈赠》/《万物皆数》/《东京八平米》）、选时间（周六下午 / 周日上午）、填一句想聊的话题，带「提交投票」和「先不参加」两个按钮。",
      "reply": "这季六期一共来了 120 人次，期均 20 人，从第一期的 14 人到最后一期的 27 人几乎翻了一倍，后面三期明显热了起来。三本高分书目也记在这张卡里。\n\n<card title=\"社区读书会 · 本季回顾\" subtitle=\"6 期活动 · 共 120 人次\" badge=\"已结束\" tone=\"info\">\n<stat label=\"总出勤\" value=\"120\" unit=\"人次\" />\n<stat label=\"期均\" value=\"20\" unit=\"人次\" />\n<stat label=\"最高一期\" value=\"27\" unit=\"人次\" tone=\"good\" />\n<trend title=\"每期出勤人次\" unit=\"人次\" labels=\"第1期|第2期|第3期|第4期|第5期|第6期\" values=\"14|18|16|21|24|27\" />\n\n**本季高分书目**\n\n<item icon=\"book\" title=\"《林间最后的小孩》\" sub=\"自然教育与童年\" value=\"4.8 分\" />\n<item icon=\"book\" title=\"《看不见的城市》\" sub=\"卡尔维诺 · 小说\" value=\"4.6 分\" />\n<item icon=\"book\" title=\"《时间移民》\" sub=\"刘慈欣 · 科幻短篇\" value=\"4.5 分\" />\n</card>\n\n出勤走势和书目评分都在这张卡里。下期怎么安排，麻烦群友们在这张卡里投一下：\n\n<card title=\"下期读书会 · 投票\" subtitle=\"选书、选时间，再留一句你想聊的话题\" badge=\"待投票\" tone=\"warning\">\n<choice name=\"book\" label=\"下一本读哪本\" options=\"《海风中失落的血色馈赠》|《万物皆数》|《东京八平米》\" required />\n<choice name=\"time\" label=\"活动时间\" options=\"周六下午|周日上午\" required />\n<input name=\"topic\" label=\"想聊的话题\" type=\"multiline\" placeholder=\"一句话就好，比如：想聊聊书里的家庭关系\" />\n\n<button primary submit action=\"vote\">提交投票</button>\n<button action=\"skip\">先不参加</button>\n</card>\n\n投票结果回到对话里，我就按票数把下期的书和时间定下来。"
    },
    {
      "id": "s07-display-interact-hotel",
      "title": "三家民宿对比并直接预订（展示+交互同卡）",
      "user": "帮我把这三家山谷民宿做成一张卡片：上半部分对比价格、评分和特色，下半部分直接让我选一家、填入住日期、入住人数、备注，并放「锁定这家」和「再看看」按钮：\n- 松风小筑：680 元/晚，4.9 分，带私汤和露台，离徒步入口 5 分钟，仅剩 1 间。\n- 溪畔木屋：520 元/晚，4.7 分，临溪安静，含双早，房间充足。\n- 云顶玻璃房：890 元/晚，4.8 分，全景星空，不含早，仅剩 2 间。",
      "reply": "三家各有各的取舍：松风小筑评分最高但只剩 1 间，溪畔木屋最便宜还含双早，云顶玻璃房最贵，卖点在于全景星空。\n\n<card title=\"三家山谷民宿\" subtitle=\"价格、评分和特色对比，选一家填好信息\" badge=\"3 家可选\" tone=\"info\">\n\n| 民宿 | 价格 | 评分 | 特色 |\n|---|---|---|---|\n| 松风小筑 | 680 元/晚 | 4.9 | 带私汤和露台，离徒步入口 5 分钟，仅剩 1 间 |\n| 溪畔木屋 | 520 元/晚 | 4.7 | 临溪安静，含双早，房间充足 |\n| 云顶玻璃房 | 890 元/晚 | 4.8 | 全景星空，不含早，仅剩 2 间 |\n\n---\n\n<choice name=\"stay\" label=\"选一家\" options=\"松风小筑|溪畔木屋|云顶玻璃房\" required />\n<date name=\"checkin\" label=\"入住日期\" required />\n<input name=\"guests\" label=\"入住人数\" type=\"number\" min=\"1\" max=\"10\" placeholder=\"如：2\" required />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"如：要安静的房间、需要停车位、大概几点到\" />\n\n<button primary submit>锁定这家</button>\n<button>再看看</button>\n\n</card>\n\n按下「锁定这家」后，我会先帮你核对房态和价格，真正预订前会再来跟你确认。"
    },
    {
      "id": "s08-display-interact-vendor",
      "title": "包装厂报价对比并下单（展示+交互同卡）",
      "user": "四家礼盒包装厂的报价出来了，做成一张卡片：先用条形或表格把单价和交期对比清楚，下面直接让我选定供应商、填首批订购数量（默认 500）、勾选是否先寄大货样、放「确认下单」和「重新询价」按钮：\n- 华盛包装：11.8 元/个，交期 10 天，起订 300 个，质量最稳。\n- 恒达彩印：10.4 元/个，交期 14 天，起订 500 个，价格最低。\n- 锦程纸品：12.6 元/个，交期 7 天，起订 200 个，最快交货。\n- 蓝鲸工艺：13.2 元/个，交期 12 天，起订 300 个，烫金工艺最好。",
      "reply": "礼盒厂比价结果出来了，最便宜的恒达 10.4 元但交期 14 天，最快的锦程 7 天要 12.6 元，华盛 11.8 元是价格和稳定的中间档——交期和价格只能二选一时，这两家的取舍是这次下单的关键。\n\n<card title=\"礼盒供应商比价 · 首批下单\" subtitle=\"四家报价，单价 / 交期 / 起订量\" badge=\"待选定\" tone=\"warning\">\n\n<bars title=\"单价对比（元/个）\" unit=\"元/个\">\n  <part label=\"恒达彩印\" value=\"10.4\" sub=\"交期 14 天 · 起订 500 个 · 价格最低 · 500 个约 5,200 元\" />\n  <part label=\"华盛包装\" value=\"11.8\" sub=\"交期 10 天 · 起订 300 个 · 质量最稳 · 500 个约 5,900 元\" />\n  <part label=\"锦程纸品\" value=\"12.6\" sub=\"交期 7 天 · 起订 200 个 · 最快交货 · 500 个约 6,300 元\" />\n  <part label=\"蓝鲸工艺\" value=\"13.2\" sub=\"交期 12 天 · 起订 300 个 · 烫金最好 · 500 个约 6,600 元\" />\n</bars>\n\n| 供应商 | 单价 | 交期 | 起订量 | 强项 |\n|---|---|---|---|---|\n| 华盛包装 | 11.8 元 | 10 天 | 300 个 | 质量最稳 |\n| 恒达彩印 | 10.4 元 | 14 天 | 500 个 | 价格最低 |\n| 锦程纸品 | 12.6 元 | 7 天 | 200 个 | 交货最快 |\n| 蓝鲸工艺 | 13.2 元 | 12 天 | 300 个 | 烫金工艺最好 |\n\n---\n\n<choice name=\"supplier\" label=\"选定供应商\" options=\"华盛包装|恒达彩印|锦程纸品|蓝鲸工艺\" required />\n<input name=\"qty\" label=\"首批订购数量（个）\" type=\"number\" min=\"200\" default=\"500\" required />\n<toggle name=\"sample\" label=\"先寄大货样，确认后再批量生产\" />\n<button primary submit>确认下单</button>\n<button>重新询价</button>\n\n</card>\n\n填的时候留意起订量：恒达是 500 个起，数量低于 500 它不接；锦程 200 个起，量小想先试水的话它最宽松。"
    },
    {
      "id": "s09-question-course",
      "title": "木工体验课完整报名表（多种表单控件+按钮）",
      "user": "帮我做一张「周日手工木作托盘体验课」的报名卡片，包含以下表单控件和按钮：\n- 选木料（黑胡桃木 / 白橡木 / 樱桃木，默认黑胡桃木，必填，用小块展示）\n- 多选想体验的工序（手刨修面 / 激光刻字 / 木蜡油涂装 / 砂纸精磨）\n- 报名人数（数字输入，1 到 6 人，默认 1）\n- 预约日期（默认 2026-12-20，必填）和场次时间（默认 14:00）\n- 托盘刻字内容（单行输入）\n- 现场借用围裙与护目镜（开关，默认开启）\n- 按钮：「确认报名」（主按钮、提交校验）、「暂不参加」（次要按钮）、「取消已有预约」（危险按钮）、「查看工坊路线」（打开 https://example.com/woodshop）。",
      "reply": "卡片已做好，各个控件都按你说的默认值填好了。\n\n<card title=\"周日手工木作托盘体验课\" subtitle=\"2026-12-20 · 14:00 场 · 工坊限额 6 人\" badge=\"报名中\" tone=\"info\">\n<choice name=\"wood\" label=\"选木料\" options=\"黑胡桃木|白橡木|樱桃木\" default=\"黑胡桃木\" display=\"chips\" required />\n<choice name=\"steps\" label=\"想体验的工序（可多选）\" options=\"手刨修面|激光刻字|木蜡油涂装|砂纸精磨\" multiple />\n<input name=\"people\" label=\"报名人数\" type=\"number\" min=\"1\" max=\"6\" default=\"1\" />\n<date name=\"date\" label=\"预约日期\" default=\"2026-12-20\" required />\n<time name=\"slot\" label=\"场次时间\" default=\"14:00\" />\n<input name=\"engraving\" label=\"托盘刻字内容\" placeholder=\"例如：给妈妈的面包板\" />\n<toggle name=\"gear\" label=\"现场借用围裙与护目镜\" checked />\n<button primary submit>确认报名</button>\n<button>暂不参加</button>\n<button danger>取消已有预约</button>\n<button url=\"https://example.com/woodshop\">查看工坊路线</button>\n</card>\n\n点「确认报名」会把上面这些值一起交回给我，我再接着办；「查看工坊路线」只打开链接，不会提交。"
    },
    {
      "id": "s10-question-meeting",
      "title": "志愿队月度例会登记（下拉+自定义+日期时间+多行）",
      "user": "做一张社区志愿队月度例会的登记卡片，包含：\n- 所属小组（下拉选择：环保宣传组 / 敬老探访组 / 图书整理组 / 应急支援组 / 活动摄影组 / 物资后勤组，必填）\n- 本次想汇报的议题（选项：活动复盘 / 物资申请 / 新人培训，允许自己写一句）\n- 材料提交截止时间（日期时间选择器）\n- 详细补充说明（多行输入框）\n- 按钮：「提交登记」（主按钮）和「本次请假」（次要按钮）。",
      "reply": "登记卡已经做好了。下拉选择、自行填写议题、日期时间、补充说明都在同一张卡上，按钮有两个。\n\n<card title=\"社区志愿队月度例会登记\" subtitle=\"填好后按底部按钮提交\" badge=\"待登记\" tone=\"info\">\n<choice name=\"group\" label=\"所属小组\" options=\"环保宣传组|敬老探访组|图书整理组|应急支援组|活动摄影组|物资后勤组\" display=\"dropdown\" required />\n<choice name=\"topic\" label=\"本次想汇报的议题\" options=\"活动复盘|物资申请|新人培训\" allow-custom placeholder=\"也可以自己写一句\" />\n<datetime name=\"deadline\" label=\"材料提交截止时间\" />\n<input name=\"note\" label=\"详细补充说明\" type=\"multiline\" placeholder=\"可选：背景、需要协调的事项、数据口径等\" />\n<button primary submit>提交登记</button>\n<button>本次请假</button>\n</card>\n\n按「提交登记」会先检查「所属小组」是否已选；按「本次请假」会照常提交整张卡，并按请假处理。两个按钮按下后卡片都会定格，不能再改。"
    },
    {
      "id": "s11-quick-choice-lunch",
      "title": "部门聚餐快捷选择（快捷提问）",
      "user": "周五中午团队聚餐，在「老街本帮菜」「川西小馆」「地中海轻食」三家里选一家。做成那种点一下选项就直接选好的快捷提问卡片，不要加额外输入框和按钮。",
      "reply": "",
      "askUser": {
        "title": "周五中午团队聚餐，定哪一家？",
        "detail": "点一下选项就算选定，我按这个记下来。",
        "options": [
          {
            "label": "老街本帮菜"
          },
          {
            "label": "川西小馆"
          },
          {
            "label": "地中海轻食"
          }
        ]
      }
    },
    {
      "id": "s12-quick-choice-theme",
      "title": "社区电影夜选片（快捷提问）",
      "user": "本周六草坪电影夜三部备选：《千与千寻》《海街日记》《疯狂动物城》。做成快捷提问卡片让我点一下就定下来。",
      "reply": "",
      "askUser": {
        "title": "本周六草坪电影夜放哪部？",
        "detail": "片长都在两小时上下：《疯狂动物城》109 分钟最短，《千与千寻》125 分钟，《海街日记》128 分钟。点一部就定下来。",
        "options": [
          {
            "label": "《千与千寻》"
          },
          {
            "label": "《海街日记》"
          },
          {
            "label": "《疯狂动物城》"
          }
        ]
      }
    },
    {
      "id": "s13-live-packing",
      "title": "露营装备勾选清单（活卡片）",
      "user": "帮我做一张周末露营的装备准备活卡片，不用提交按钮，方便我边收拾边勾、随时改备注：帐篷与地钉、充气睡垫、卡式炉与气罐、头灯和营地灯、防潮垫、急救包；再加一个多选「额外带的吃的」（手冲咖啡/烤肉食材/水果/棉花糖）和一个备注输入框。",
      "reply": "已经按你的要求做成一张活卡片：上面这些物品都能勾选，你可以一边收拾一边勾，勾选状态和备注都会自动保存，不会让你提交，也不会因为勾选而叫醒我；你下次找我时，我会看到最新状态。\n\n<card title=\"周末露营装备\" subtitle=\"边收拾边勾，备注随时改\" badge=\"准备中\" tone=\"info\">\n<toggle name=\"tent\" label=\"帐篷与地钉\" />\n<toggle name=\"mat\" label=\"充气睡垫\" />\n<toggle name=\"stove\" label=\"卡式炉与气罐\" />\n<toggle name=\"light\" label=\"头灯和营地灯\" />\n<toggle name=\"moisture\" label=\"防潮垫\" />\n<toggle name=\"firstaid\" label=\"急救包\" />\n<choice name=\"food\" label=\"额外带的吃的\" options=\"手冲咖啡|烤肉食材|水果|棉花糖\" multiple />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"比如：气罐还剩几成、头灯电池要换\" />\n</card>\n\n有一点想提醒：卡式炉和气罐在检查站常被查，气罐记得放后备箱通风处，别闷在帐篷里过夜。"
    },
    {
      "id": "s14-live-habit",
      "title": "本周居家运动打卡（活卡片）",
      "user": "做一张本周居家运动记录的活卡片（不要提交按钮，我每天随时来改）：开关包括「拉伸 15 分钟」「核心训练 20 分钟」「户外快走 5 公里」「23 点前入睡」，再放一个数字输入框「本周累计运动分钟数」和一个单行输入框「身体状态备注」。",
      "reply": "<card title=\"本周居家运动记录\" subtitle=\"每天随时改，勾完不用提交\" badge=\"本周\" tone=\"info\">\n<toggle name=\"stretch\" label=\"拉伸 15 分钟\" />\n<toggle name=\"core\" label=\"核心训练 20 分钟\" />\n<toggle name=\"walk\" label=\"户外快走 5 公里\" />\n<toggle name=\"sleep\" label=\"23 点前入睡\" />\n\n---\n\n<input name=\"minutes\" label=\"本周累计运动分钟数\" type=\"number\" min=\"0\" placeholder=\"如 120\" />\n\n<input name=\"condition\" label=\"身体状态备注\" placeholder=\"如：腰有点酸、睡眠不错\" />\n</card>\n\n这是活卡片，随手勾、随手改，改了会自动存着。下次你在这个对话里跟我说话，我就能看到最新的勾选和数字，需要的话帮你算算离目标还差多少、看看哪几项老是没打勾。"
    },
    {
      "id": "s15-trend-multi-bar",
      "title": "咖啡馆多系列柱状趋势+品类横条占比",
      "user": "把社区咖啡馆近六周的出杯数据和品类构成做成一张卡片：上面用柱状趋势对比白班和晚班两根柱子，下面用分段横条占比看四个品类：\n- 近 6 周出杯（杯）：白班 420 / 455 / 438 / 470 / 492 / 518；晚班 260 / 295 / 310 / 348 / 375 / 412。\n- 本月品类占比（杯）：意式拿铁 1,420（最稳的招牌）、美式与冷萃 980（上午刚需）、手冲单品 540（周末增长快）、无咖啡因茶饮 360（下午茶为主）。",
      "reply": "<card title=\"社区咖啡馆出杯与品类\" subtitle=\"近六周出杯走势 · 本月品类构成\">\n<trend style=\"bar\" unit=\"杯\" title=\"近 6 周出杯（杯）\" labels=\"第1周|第2周|第3周|第4周|第5周|第6周\">\n  <series label=\"白班\" values=\"420|455|438|470|492|518\" />\n  <series label=\"晚班\" values=\"260|295|310|348|375|412\" />\n</trend>\n\n<share style=\"bar\" unit=\"杯\" title=\"本月品类占比（杯）\">\n  <part label=\"意式拿铁\" value=\"1420\" sub=\"最稳的招牌\" />\n  <part label=\"美式与冷萃\" value=\"980\" sub=\"上午刚需\" />\n  <part label=\"手冲单品\" value=\"540\" sub=\"周末增长快\" />\n  <part label=\"无咖啡因茶饮\" value=\"360\" sub=\"下午茶为主\" />\n</share>\n</card>\n\n六周合计 4,793 杯（白班 2,793、晚班 2,000），周出杯一路往上没回头，其中晚班涨得更猛：第 1 周到第 6 周从 260 到 412（+58%），白班同期 +23%，晚班的占比也从 38% 升到 44%。\n\n有一点要留意：下面品类是「本月」口径、合计 3,300 杯，和上面六周不是同一段时间，两块只能各看各的趋势和结构，别把数字互相折算。"
    },
    {
      "id": "s16-bars-profit-loss",
      "title": "驿站盈亏排行（含负数条形+折叠明细）",
      "user": "把八个社区便民驿站本月的盈亏做成一张卡片：用条形从高到低排（带正负数），下面放一个折叠区块列出亏损站点的具体原因：\n- 盈亏（万元）：东门旗舰站 +18.4、南湖花园站 +12.6、西站换乘站 +9.2、北苑老区站 +4.5、科技园东站 +1.8、滨江新村站 -2.3、城西物流站 -5.6、山脚度假站 -8.1。\n- 亏损原因明细：滨江新村站刚开业 3 周客流未起；城西物流站冷柜维修花掉 4.2 万；山脚度假站淡季工作日几乎无人。",
      "reply": "<card title=\"社区便民驿站本月盈亏\" subtitle=\"8 个站点 · 单位：万元 · 正为盈利、负为亏损\">\n<bars unit=\"万元\" sort=\"desc\">\n<part label=\"东门旗舰站\" value=\"+18.4\" />\n<part label=\"南湖花园站\" value=\"+12.6\" />\n<part label=\"西站换乘站\" value=\"+9.2\" />\n<part label=\"北苑老区站\" value=\"+4.5\" />\n<part label=\"科技园东站\" value=\"+1.8\" />\n<part label=\"滨江新村站\" value=\"-2.3\" />\n<part label=\"城西物流站\" value=\"-5.6\" />\n<part label=\"山脚度假站\" value=\"-8.1\" />\n</bars>\n\n<details>\n<summary>3 个亏损站点的原因（合计 -16.0 万元）</summary>\n\n<item icon=\"alert\" title=\"滨江新村站\" sub=\"刚开业 3 周，客流还没起来\" value=\"-2.3 万\" />\n<item icon=\"alert\" title=\"城西物流站\" sub=\"冷柜维修一次性支出 4.2 万元\" value=\"-5.6 万\" />\n<item icon=\"alert\" title=\"山脚度假站\" sub=\"淡季工作日几乎无人到访\" value=\"-8.1 万\" />\n\n</details>\n</card>\n\n八个站合起来本月净盈利 30.5 万元，5 个盈利、3 个亏损。亏损合计 16 万元，其中山脚度假站一家就占了一半，而且它和滨江新村站的亏损都是客流问题，不是成本问题。"
    },
    {
      "id": "s17-edge-wide-table",
      "title": "边界：7 列宽表格（咖啡机横评）",
      "user": "把这六款家用半自动咖啡机的 7 个维度做成一张卡片里的表格，别删列，我要一次横着对比完：\n列：型号、价格、泵压、水箱容量、内置磨豆、蒸汽奶泡、综合评分。\n- 晨雾 M1：1,899 元、15 Bar、1.8L、无、单孔蒸汽、4.3 分\n- 极光 Pro：3,499 元、15 Bar、2.2L、锥刀 30 档、强力三孔、4.7 分\n- 琥珀 S2：2,599 元、20 Bar、1.5L、无、旋转蒸汽棒、4.4 分\n- 火山 Dual：5,899 元、9 Bar 恒压、2.5L、无、独立双锅炉、4.9 分\n- 轻羽 Mini：1,299 元、15 Bar、1.1L、无、基础打奶泡、4.0 分\n- 橡木 Barista：4,299 元、15 Bar、2.4L、平刀 40 档、温控蒸汽、4.8 分",
      "reply": "<card title=\"六款家用半自动咖啡机横向对比\" subtitle=\"7 个维度 × 6 款，保持原始参数\">\n| 型号 | 价格 | 泵压 | 水箱容量 | 内置磨豆 | 蒸汽奶泡 | 综合评分 |\n| --- | --- | --- | --- | --- | --- | --- |\n| 晨雾 M1 | 1,899 元 | 15 Bar | 1.8L | 无 | 单孔蒸汽 | 4.3 分 |\n| 极光 Pro | 3,499 元 | 15 Bar | 2.2L | 锥刀 30 档 | 强力三孔 | 4.7 分 |\n| 琥珀 S2 | 2,599 元 | 20 Bar | 1.5L | 无 | 旋转蒸汽棒 | 4.4 分 |\n| 火山 Dual | 5,899 元 | 9 Bar 恒压 | 2.5L | 无 | 独立双锅炉 | 4.9 分 |\n| 轻羽 Mini | 1,299 元 | 15 Bar | 1.1L | 无 | 基础打奶泡 | 4.0 分 |\n| 橡木 Barista | 4,299 元 | 15 Bar | 2.4L | 平刀 40 档 | 温控蒸汽 | 4.8 分 |\n</card>\n\n七列都保留了，六款按你给的顺序排。手机上表格可能得横向滑一下才看得全最后一列。"
    },
    {
      "id": "s18-edge-long-text",
      "title": "边界：超长名称与超长副标题",
      "user": "把下面几个老旧小区微改造项目做成卡片（包含条目列表和预算条形对比），项目名字和说明都按原样保留，不要缩写：\n1. 「城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程」— 预算 42.5 万元，说明：涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天，状态：施工中。\n2. 「滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目」— 预算 36.8 万元，说明：替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛，状态：待验收。\n3. 「东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新」— 预算 28.4 万元，说明：加装微孔木质吸音板 140 平米并更换静音新风机组两套，状态：已完工。\n4. 「南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程」— 预算 19.6 万元，说明：新增 60 个带过载断电保护的充电插口及独立烟感报警，状态：招标中。",
      "reply": "四个项目的名称和说明都按原文保留，预算合计 127.3 万元。\n\n<card title=\"老旧小区微改造项目\" subtitle=\"4 个项目 · 预算合计 127.3 万元\">\n\n<item icon=\"wrench\" title=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" sub=\"涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天\" badge=\"施工中\" tone=\"info\" />\n<item icon=\"leaf\" title=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" sub=\"替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛\" badge=\"待验收\" tone=\"warning\" />\n<item icon=\"star\" title=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" sub=\"加装微孔木质吸音板 140 平米并更换静音新风机组两套\" badge=\"已完工\" tone=\"success\" />\n<item icon=\"alert\" title=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" sub=\"新增 60 个带过载断电保护的充电插口及独立烟感报警\" badge=\"招标中\" tone=\"neutral\" />\n\n<bars unit=\"万元\" sort=\"desc\">\n<part label=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" value=\"42.5\" />\n<part label=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" value=\"36.8\" />\n<part label=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" value=\"28.4\" />\n<part label=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" value=\"19.6\" />\n</bars>\n\n</card>"
    },
    {
      "id": "s19-edge-many-items",
      "title": "边界：14 项条目与条形排行",
      "user": "社区文化馆这学期有 14 个兴趣社团，帮我把全部 14 个都做成卡片（用条形排报名人数，或者条目列清状态），一个都别省略：\n1. 亲子木工坊 58 人（已满）；2. 手捏陶艺社 52 人（已满）；3. 城市速写团 47 人（余 3 位）；4. 胶片摄影社 44 人（余 6 位）；5. 古琴入门班 39 人（余 1 位）；6. 烘焙甜点社 37 人（已满）；7. 户外徒步队 35 人（余 15 位）；8. 合唱团 33 人（余 7 位）；9. 围棋研究社 29 人（余 11 位）；10. 旧衣改造社 26 人（余 4 位）；11. 观鸟笔记社 24 人（余 6 位）；12. 书法研习班 21 人（余 9 位）；13. 桌游推理社 18 人（余 12 位）；14. 阳台园艺社 15 人（余 15 位）。",
      "reply": "14 个社团全部列在下面了，按报名人数从多到少排：总共 478 人报名，木工坊、陶艺社和烘焙社这 3 个已经满员，古琴入门班只剩 1 个位子，想报的话要抓紧。\n\n<card title=\"社区文化馆 · 14 个兴趣社团\" subtitle=\"这学期报名人数与余位\" badge=\"3 个已满\" tone=\"info\">\n<bars unit=\"人\" sort=\"desc\">\n<part label=\"亲子木工坊\" value=\"58\" sub=\"已满\" />\n<part label=\"手捏陶艺社\" value=\"52\" sub=\"已满\" />\n<part label=\"城市速写团\" value=\"47\" sub=\"余 3 位\" />\n<part label=\"胶片摄影社\" value=\"44\" sub=\"余 6 位\" />\n<part label=\"古琴入门班\" value=\"39\" sub=\"余 1 位\" />\n<part label=\"烘焙甜点社\" value=\"37\" sub=\"已满\" />\n<part label=\"户外徒步队\" value=\"35\" sub=\"余 15 位\" />\n<part label=\"合唱团\" value=\"33\" sub=\"余 7 位\" />\n<part label=\"围棋研究社\" value=\"29\" sub=\"余 11 位\" />\n<part label=\"旧衣改造社\" value=\"26\" sub=\"余 4 位\" />\n<part label=\"观鸟笔记社\" value=\"24\" sub=\"余 6 位\" />\n<part label=\"书法研习班\" value=\"21\" sub=\"余 9 位\" />\n<part label=\"桌游推理社\" value=\"18\" sub=\"余 12 位\" />\n<part label=\"阳台园艺社\" value=\"15\" sub=\"余 15 位\" />\n</bars>\n</card>\n\n报名最多的是亲子木工坊（58 人），最少的是阳台园艺社（15 人），那边还有 15 个空位。"
    },
    {
      "id": "s20-edge-many-points",
      "title": "边界：28 天双线密集趋势",
      "user": "把社区健身房 28 天（1日到28日）的两条入场人次曲线做成一张趋势卡片，28 个点全部放进去：\n- 日间时段（07:00-17:00）：42, 48, 45, 51, 55, 78, 72, 44, 49, 53, 50, 58, 82, 76, 46, 52, 54, 57, 61, 88, 80, 49, 55, 59, 62, 66, 91, 85\n- 晚间高峰（17:00-22:00）：86, 92, 95, 89, 104, 68, 62, 90, 96, 101, 94, 112, 74, 66, 94, 102, 108, 99, 118, 78, 70, 98, 106, 115, 110, 124, 82, 75",
      "reply": "两条线每 7 天会反向波动一次：第 6–7、13–14、20–21、27–28 天，日间时段分别升到 78/72、82/76、88/80、91/85 的高点，同一几天晚间高峰则降到 62–82 的低点；其余日子晚间高峰稳定在 90–124 区间，日间时段在 42–66 之间缓慢爬升。\n\n<card title=\"社区健身房入场人次趋势（1–28日）\" subtitle=\"日间 07:00–17:00 与晚间 17:00–22:00\" badge=\"28 天\" tone=\"info\">\n<trend unit=\"人次\" labels=\"1日|2日|3日|4日|5日|6日|7日|8日|9日|10日|11日|12日|13日|14日|15日|16日|17日|18日|19日|20日|21日|22日|23日|24日|25日|26日|27日|28日\">\n<series label=\"日间 07:00-17:00\" values=\"42|48|45|51|55|78|72|44|49|53|50|58|82|76|46|52|54|57|61|88|80|49|55|59|62|66|91|85\" />\n<series label=\"晚间 17:00-22:00\" values=\"86|92|95|89|104|68|62|90|96|101|94|112|74|66|94|102|108|99|118|78|70|98|106|115|110|124|82|75\" />\n</trend>\n</card>"
    },
    {
      "id": "s21-edge-columns-details",
      "title": "边界：分栏嵌套关键数字、条目与折叠明细",
      "user": "帮我把两套 90 平米旧房翻新方案做成一张并排分栏对比的卡片，每一栏里都要有关键数字、核心亮点条目，再各放一个折叠区块装分项报价明细：\n- 方案 A「北欧原木风」：总价 16.8 万、工期 55 天。亮点：全屋白橡木地板、开放式岛台、保留原户型采光。折叠报价明细：拆改水电 3.4 万、木作定制 5.8 万、墙面地砖 4.2 万、灯具五金 1.8 万、软装窗帘 1.6 万。\n- 方案 B「现代极简风」：总价 19.4 万、工期 68 天。亮点：微水泥通铺、无主灯磁吸轨道、全屋隐形门与收纳墙。折叠报价明细：拆改水电 3.8 万、微水泥与找平 5.2 万、全屋柜体 6.4 万、智能灯光 2.6 万、软装洁具 1.4 万。",
      "reply": "两套方案的对比卡在下面。A 比 B 便宜 2.6 万，工期也少 13 天；B 多出来的钱主要花在微水泥找平和全屋柜体上。\n\n<card title=\"90㎡ 旧房翻新方案对比\" subtitle=\"总价、工期与分项报价\">\n<columns>\n<col>\n\n### 方案 A · 北欧原木风\n\n<stat label=\"总价\" value=\"16.8 万\" />\n<stat label=\"工期\" value=\"55 天\" />\n\n**核心亮点**\n\n<item icon=\"check\" title=\"全屋白橡木地板\" />\n<item icon=\"check\" title=\"开放式岛台\" />\n<item icon=\"check\" title=\"保留原户型采光\" />\n\n<details>\n<summary>分项报价明细（5 项）</summary>\n\n- 拆改水电 3.4 万\n- 木作定制 5.8 万\n- 墙面地砖 4.2 万\n- 灯具五金 1.8 万\n- 软装窗帘 1.6 万\n\n</details>\n\n</col>\n<col>\n\n### 方案 B · 现代极简风\n\n<stat label=\"总价\" value=\"19.4 万\" />\n<stat label=\"工期\" value=\"68 天\" />\n\n**核心亮点**\n\n<item icon=\"check\" title=\"微水泥通铺\" />\n<item icon=\"check\" title=\"无主灯磁吸轨道\" />\n<item icon=\"check\" title=\"全屋隐形门与收纳墙\" />\n\n<details>\n<summary>分项报价明细（5 项）</summary>\n\n- 拆改水电 3.8 万\n- 微水泥与找平 5.2 万\n- 全屋柜体 6.4 万\n- 智能灯光 2.6 万\n- 软装洁具 1.4 万\n\n</details>\n\n</col>\n</columns>\n</card>\n\n两边的分项加起来都对得上总价：A 是 16.8 万，B 是 19.4 万。要是想再加一栏差价、或者补上每平米单价，跟我说一声就行。"
    },
    {
      "id": "s22-open-pet-clinic",
      "title": "开放发挥：两只猫的年度体检与疫苗",
      "user": "下面是我家两只猫今年的体检和花销记录，请你用卡片把这件事做得尽量丰富、好看：\n- 橘座（4 岁公猫）：体重 5.6 kg（近四次：4.9 → 5.1 → 5.4 → 5.6，医生建议控食），血常规正常，牙结石轻度，猫三联已打（有效期至 2027-05），狂犬下月到期。\n- 煤球（2 岁母猫）：体重 3.8 kg（近四次：3.2 → 3.5 → 3.7 → 3.8，标准），各项指标全绿，猫三联和狂犬都刚续完。\n- 今年宠物医院总花销 2,680 元：体检套餐 1,180 元、疫苗与驱虫 640 元、洁牙与护理 520 元、处方粮与益生菌 340 元。\n- 下一步：预约橘座下月的狂犬疫苗和一次口腔复查。",
      "reply": "两只猫这次的结果整体不错：煤球全绿，橘座除了体重和一点牙结石没有别的问题，要盯的就是控食和疫苗这两件。\n\n<card title=\"两只猫，一眼看完\" subtitle=\"今年的体检结论\" badge=\"1 项待处理\" tone=\"warning\">\n| 项目 | 橘座 · 4 岁 · 公 | 煤球 · 2 岁 · 母 |\n|---|---|---|\n| 体重 | 5.6 kg <badge tone=\"warning\">需控食</badge> | 3.8 kg <badge tone=\"success\">标准</badge> |\n| 血常规 | 正常 | 各项全绿 |\n| 口腔 | 轻度牙结石 <badge tone=\"warning\">待复查</badge> | 未记录异常 |\n| 猫三联 | 有效至 2027-05 | 刚续完 |\n| 狂犬 | <badge tone=\"danger\">下月到期</badge> | 刚续完 |\n</card>\n\n两只的体重都在稳步往上走，只是基数不同：橘座四次涨了 0.7 kg，煤球涨了 0.6 kg，医生对前者喊了停。\n\n<card title=\"近四次体重走势\" subtitle=\"单位 kg\" badge=\"橘座需控食\" tone=\"warning\">\n<trend unit=\"kg\" labels=\"第 1 次|第 2 次|第 3 次|第 4 次\">\n  <series label=\"橘座\" values=\"4.9|5.1|5.4|5.6\" />\n  <series label=\"煤球\" values=\"3.2|3.5|3.7|3.8\" />\n</trend>\n</card>\n\n<card title=\"今年宠物医院花销\" subtitle=\"合计 2,680 元\" badge=\"4 类\" tone=\"info\">\n<share unit=\"元\" total-label=\"全年合计\">\n  <part label=\"体检套餐\" value=\"1180\" sub=\"两只的年度体检\" />\n  <part label=\"疫苗与驱虫\" value=\"640\" sub=\"猫三联、狂犬、驱虫\" />\n  <part label=\"洁牙与护理\" value=\"520\" sub=\"橘座口腔相关\" />\n  <part label=\"处方粮与益生菌\" value=\"340\" sub=\"控食与肠胃\" />\n</share>\n</card>\n\n下个月就两件事，可以一次约完，少跑一趟。\n\n<card title=\"下一步\" subtitle=\"橘座的待办\">\n<item icon=\"cal\" title=\"狂犬疫苗\" sub=\"下月到期，尽早约\" badge=\"下月\" tone=\"warning\" />\n<item icon=\"alert\" title=\"口腔复查\" sub=\"轻度牙结石，跟疫苗同次约\" badge=\"同期\" tone=\"info\" />\n</card>\n\n要不要我在下月初提醒你去约这两项？"
    },
    {
      "id": "s23-open-marathon",
      "title": "开放发挥：半年半马备赛总结与赛前安排",
      "user": "这是我过去 6 个月备战半程马拉松的训练记录和下周日比赛安排，用卡片把这件事做得尽量丰富、好看：\n- 月跑量（公里）：7月 62、8月 84、9月 108、10月 126、11月 142、12月 95（赛前减量）。总计 617 公里，最长单次 18 公里，最佳配速 5'18\"/km。\n- 训练类型占比：有氧慢跑 65%、节奏跑 20%、间歇跑 10%、力量与恢复 5%。\n- 赛前最后一周节点：周二 8 公里轻松跑、周四 5 公里配速体验、周五领参赛包、周六碳水补充与早睡、周日 07:30 鸣枪。\n- 装备还差确认：能量胶带 3 条还是 4 条、比赛鞋穿旧碳板还是新训练鞋。",
      "reply": "六个月的数据我整理成了四张卡：跑量走势、训练结构、赛前一周、装备确认。最要紧的一点是：跑量一直稳步增加，11 月的 142 公里是峰值，12 月降到 95 公里，减了 33%。这个幅度和时机都符合常规的赛前减量做法，接下来一周别加练，执行好就行。\n\n<card title=\"六个月备战总览\" subtitle=\"7 月 – 12 月 · 半程马拉松\" badge=\"减量期\" tone=\"info\">\n<stat label=\"累计跑量\" value=\"617\" unit=\"公里\" note=\"26 周平均 23.7 公里/周\" />\n<stat label=\"最长单次\" value=\"18\" unit=\"公里\" note=\"10 月后段\" />\n<stat label=\"最佳配速\" value=\"5′18″\" unit=\"/km\" note=\"按此推算半马约 1:52\" tone=\"good\" />\n\n<trend title=\"月跑量（公里）\" style=\"bar\" unit=\"公里\" labels=\"7月|8月|9月|10月|11月|12月\" values=\"62|84|108|126|142|95\" />\n\n<callout tone=\"info\" title=\"走势读出来是这样\">\n连续四个月加量（62→84→108→126→142），最后一个月收到 95。峰值离比赛 5 周，减量 33%，是标准的赛前两周收量。5′18″ 是单次最佳配速，比赛按 5′35″–5′45″ 起步更稳，别拿它当起跑配速。\n</callout>\n</card>\n\n<card title=\"训练结构\" subtitle=\"半马周期里的四类课怎么分\" tone=\"neutral\">\n<share style=\"bar\" unit=\"%\" total-label=\"总训练量\">\n<part label=\"有氧慢跑\" value=\"65\" sub=\"基础耐力，占大头是对的\" />\n<part label=\"节奏跑\" value=\"20\" sub=\"练比赛配速的耐受\" />\n<part label=\"间歇跑\" value=\"10\" sub=\"速度上限与跑姿经济性\" />\n<part label=\"力量与恢复\" value=\"5\" sub=\"臀腿与核心，防后半程掉速\" />\n</share>\n\n<callout tone=\"warning\" title=\"唯一偏薄的一项\">\n力量与恢复只占 5%。这个比例在备赛期够用，但赛后休整周期建议提到 10%–15%——半马后半程掉速，多数是臀中肌和核心先撑不住。\n</callout>\n</card>\n\n<card title=\"赛前最后一周\" subtitle=\"周二到周日，五个节点\" tone=\"info\">\n<timeline>\n<event time=\"周二\" title=\"8 公里轻松跑\" sub=\"能全程说话的强度，不看表，别往上加配速\" tone=\"neutral\" />\n<event time=\"周四\" title=\"5 公里配速体验\" sub=\"中间插 1–2 公里比赛配速，顺手确认鞋和腿的感觉\" tone=\"neutral\" />\n<event time=\"周五\" title=\"领参赛包\" sub=\"核对号码布、芯片、存包袋，别到周六才发现少东西\" tone=\"neutral\" />\n<event time=\"周六\" title=\"碳水补充与早睡\" sub=\"主食为主，不吃没试过的东西；22:30 前躺下，不加练\" tone=\"neutral\" />\n<event time=\"周日 07:30\" title=\"鸣枪\" sub=\"05:00 起床，赛前 3 小时吃完早餐，提前 60–75 分钟到场\" tone=\"active\" />\n</timeline>\n</card>\n\n<card title=\"比赛日装备：还差两个决定\" subtitle=\"下面是建议，也可以改成你的想法\" badge=\"待确认\" tone=\"warning\">\n能量胶按 3 条规划就够：赛前 15 分钟 1 条，5 公里和 10 公里各 1 条。第 4 条是容错——比赛日紧张容易掉一条，天热时补给消耗也更大，多带一条 30 克几乎无感，缺一条却没有地方补。\n\n鞋建议穿旧碳板：它陪跑过长距离和节奏课，鞋和脚已经磨合好了。新鞋哪怕只是训练鞋，也别在比赛日第一次跑 21 公里。\n\n<choice name=\"gel\" label=\"能量胶带几条\" options=\"3 条|4 条\" default=\"4 条\" />\n<choice name=\"shoe\" label=\"比赛鞋\" options=\"旧碳板（已磨合）|新训练鞋\" default=\"旧碳板（已磨合）\" />\n<button primary submit>就按这个准备</button>\n</card>"
    },
    {
      "id": "s24-open-garden",
      "title": "开放发挥：阳台菜园春季计划",
      "user": "帮我把阳台菜园今年的春季种植计划做成卡片，尽量丰富、好看：\n- 预算 420 元：美植袋与花盆 150 元、营养土与羊粪肥 120 元、种苗与种子 90 元、滴灌配件 60 元。\n- 准备种 5 样：小番茄（已出苗 12 厘米，需搭架）、罗勒（刚发芽，喜光）、薄荷（长势很旺，要单独盆防串根）、迷迭香（越冬成活，控水）、生菜（待播种，周期 35 天）。\n- 目前阳台朝南日照 5 小时，西侧风比较大，番茄架要绑牢。\n- 周末打算采购缺的竹竿、绑带和缓释肥，顺便定一下每天自动滴灌的时间。",
      "reply": "<card title=\"阳台菜园 · 春季种植计划\" subtitle=\"朝南阳台 5 小时日照 · 5 种作物 · 预算 420 元\" badge=\"筹备中\" tone=\"info\">\n\n<stat label=\"总预算\" value=\"420 元\" note=\"四项已分配\" />\n<stat label=\"作物\" value=\"5 样\" note=\"4 样已启动\" />\n<stat label=\"日照\" value=\"5 小时\" note=\"朝南，偏紧\" />\n<stat label=\"生菜周期\" value=\"35 天\" note=\"待播种\" />\n\n## 预算怎么分\n\n<share unit=\"元\" style=\"bar\">\n<part label=\"美植袋与花盆\" value=\"150\" sub=\"含薄荷独立盆\" />\n<part label=\"营养土与羊粪肥\" value=\"120\" sub=\"掺匀做底肥\" />\n<part label=\"种苗与种子\" value=\"90\" sub=\"5 样作物\" />\n<part label=\"滴灌配件\" value=\"60\" sub=\"定时器＋滴箭\" />\n</share>\n\n## 五种作物的现状\n\n<item icon=\"alert\" title=\"小番茄\" sub=\"已出苗 12 厘米，需要搭架\" badge=\"搭架\" tone=\"warning\" />\n<item icon=\"star\" title=\"罗勒\" sub=\"刚发芽，喜光\" badge=\"育苗\" tone=\"info\" />\n<item icon=\"alert\" title=\"薄荷\" sub=\"长势很旺，单独盆防串根\" badge=\"单盆\" tone=\"warning\" />\n<item icon=\"check\" title=\"迷迭香\" sub=\"越冬成活，控水少浇\" badge=\"控水\" tone=\"neutral\" />\n<item icon=\"clock\" title=\"生菜\" sub=\"待播种，周期 35 天\" badge=\"待播\" tone=\"neutral\" />\n\n## 阳台条件与对策\n\n<callout tone=\"warning\" title=\"西侧风大\">番茄架是整批里最容易被吹倒的，竹竿要插到盆底，主杆分两处绑带固定，横向再拉一道斜撑；风大的那几天把高盆往内侧挪半步。</callout>\n\n<callout tone=\"info\" title=\"日照 5 小时\">对小番茄结果偏紧，把它放在最靠南、最无遮挡的位置；罗勒挪到番茄旁边蹭光；生菜和薄荷对光照要求低，可以放内侧。</callout>\n\n## 春季节奏\n\n<progress steps=\"备土装盆|播种育苗|搭架绑牢|装滴灌定时|定植养护\" current=\"2\" />\n\n## 周末要办的\n\n<item icon=\"check\" title=\"买竹竿\" sub=\"4～6 根，1.5 米左右，做番茄主架\" badge=\"采购\" />\n<item icon=\"check\" title=\"买绑带\" sub=\"软布条或园艺扎带，不勒伤茎\" badge=\"采购\" />\n<item icon=\"check\" title=\"买缓释肥\" sub=\"追肥用，别和羊粪底肥同时下重手\" badge=\"采购\" />\n<item icon=\"clock\" title=\"定滴灌时间\" sub=\"建议清晨一次，浇透后白天不补\" badge=\"待定\" tone=\"info\" />\n\n</card>\n\n卡里另外加了两点判断：番茄因为日照偏少，应该放在最靠南的位置；滴灌建议定在清晨一次，浇透即可。周末采购时顺便把竹竿长度定下来，架子的高度就基本定好了。"
    }
  ],
  "gemini": [
    {
      "id": "s01-bakery-dashboard",
      "title": "烘焙坊周报（关键数字+走势+趋势+提示框）",
      "user": "帮我把「麦田角烘焙坊」这周的经营情况做成一张汇总卡片给我看，关键数字带上最近 6 周走势，再配一条每日客流趋势和下周的风险提醒：\n- 本周营业额 28,450 元（较上周 +9.4%，近 6 周：22100、23400、24800、25200、26000、28450）\n- 平均客单价 46.5 元（较上周 +2.1 元，近 6 周：41.2、42.0、43.5、44.0、44.4、46.5）\n- 报废损耗率 4.8%（较上周 +1.3 个百分点，偏高）\n- 本周每日到店人次：周一 68、周二 74、周三 81、周四 79、周五 112、周六 156、周日 142\n- 提醒：进口发酵黄油下周一起每箱涨价 35 元，且周四冷库要停电检修 2 小时。",
      "reply": "<card title=\"麦田角烘焙坊 · 本周经营汇总\" badge=\"损耗偏高\" tone=\"warning\">\n<stat label=\"本周营业额\" value=\"28,450 元\" note=\"较上周 +9.4%（近 6 周）\" tone=\"good\" trend=\"22100,23400,24800,25200,26000,28450\" />\n<stat label=\"平均客单价\" value=\"46.5 元\" note=\"较上周 +2.1 元（近 6 周）\" tone=\"good\" trend=\"41.2,42.0,43.5,44.0,44.4,46.5\" />\n<stat label=\"报废损耗率\" value=\"4.8%\" note=\"较上周 +1.3 个百分点，偏高\" tone=\"bad\" />\n\n---\n\n**每日到店客流趋势**\n<trend labels=\"周一|周二|周三|周四|周五|周六|周日\" values=\"68|74|81|79|112|156|142\" unit=\"人次\" style=\"line\" />\n\n<callout tone=\"warning\" title=\"下周风险提醒\">\n- **原料涨价**：进口发酵黄油下周一起每箱涨价 35 元\n- **设备检修**：周四冷库将停电检修 2 小时\n</callout>\n</card>"
    },
    {
      "id": "s02-greenhouse-budget",
      "title": "温室预算占比与展区电费排行（占比+条形）",
      "user": "把植物园温室这季度的维护预算构成和各展区单月电费做成卡片给我看，预算用环形占比，电费按从高到低排成条形：\n季度维护预算合计 48,000 元：温控与加湿 19,200 元、植物补种 11,500 元、照明与遮阳 8,600 元、病虫害防治 5,200 元、日常保洁 3,500 元。\n五个展区本月电费：热带雨林馆 6,420 元（恒温 26°C）、兰花育苗室 3,890 元（补光灯 14 小时）、水生植物区 2,740 元（循环水泵）、多肉沙生区 1,680 元（除湿为主）、蕨类阴生区 1,120 元（自然散射光）。",
      "reply": "<card title=\"植物园温室季度维护预算\" subtitle=\"合计 48,000 元\" badge=\"本季度\">\n<share unit=\"元\" style=\"ring\">\n  <part label=\"温控与加湿\" value=\"19200\" />\n  <part label=\"植物补种\" value=\"11500\" />\n  <part label=\"照明与遮阳\" value=\"8600\" />\n  <part label=\"病虫害防治\" value=\"5200\" />\n  <part label=\"日常保洁\" value=\"3500\" />\n</share>\n</card>\n\n<card title=\"各展区本月电费\" subtitle=\"合计 15,850 元 · 按从高到低排列\" badge=\"单月\">\n<bars unit=\"元\" sort=\"desc\">\n  <part label=\"热带雨林馆\" value=\"6420\" sub=\"恒温 26°C\" />\n  <part label=\"兰花育苗室\" value=\"3890\" sub=\"补光灯 14 小时\" />\n  <part label=\"水生植物区\" value=\"2740\" sub=\"循环水泵\" />\n  <part label=\"多肉沙生区\" value=\"1680\" sub=\"除湿为主\" />\n  <part label=\"蕨类阴生区\" value=\"1120\" sub=\"自然散射光\" />\n</bars>\n</card>"
    },
    {
      "id": "s03-workshop-prep",
      "title": "陶艺市集筹备（进度+条目+徽标）",
      "user": "秋季手作市集还有五天开场，把目前筹备进度和各项事项做成一张卡片，要有阶段进度、条目列表和状态徽标：\n- 整体四步流程：展品烧制 → 包装贴标 → 摊位布置 → 正式开摊，目前走到第 2 步「包装贴标」；另外 36 件展品已经完成 29 件打包。\n- 事项：釉下彩茶杯 18 件（已完成）、粗陶花器 11 件（已完成）、手工价签印刷（进行中，明天下午取货）、折叠木架与桌布（待确认，仓库钥匙还没拿到）、收款码与零钱（未开始）。",
      "reply": "<card title=\"秋季手作市集筹备进度\" subtitle=\"距开场还有 5 天\" badge=\"包装贴标中\" tone=\"info\">\n<progress steps=\"展品烧制|包装贴标|摊位布置|正式开摊\" current=\"2\" />\n\n展品打包进度（29 / 36 件）\n<progress value=\"29\" total=\"36\" />\n\n---\n\n<item icon=\"check\" title=\"釉下彩茶杯\" sub=\"18 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"check\" title=\"粗陶花器\" sub=\"11 件\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"clock\" title=\"手工价签印刷\" sub=\"明天下午取货\" badge=\"进行中\" tone=\"info\" />\n<item icon=\"alert\" title=\"折叠木架与桌布\" sub=\"仓库钥匙还没拿到\" badge=\"待确认\" tone=\"warning\" />\n<item icon=\"info\" title=\"收款码与零钱\" badge=\"未开始\" tone=\"neutral\" />\n</card>"
    },
    {
      "id": "s04-release-incident",
      "title": "票务系统故障复盘（关键数字+时间线+提示框）",
      "user": "把昨晚社区演出票务系统的那次短暂故障做成一张复盘卡片，放上影响数字、按时间线的处理经过，以及一条后续注意提示：\n- 影响时长 38 分钟，失败订单 47 笔，自动退款 12 笔（已全部到账）。\n- 经过：19:05 开票瞬间并发冲高，支付回调超时率飙到 18%；19:12 值班收到告警并切出排队页；19:21 定位到数据库连接池上限只设了 20；19:30 扩容到 80 并重启节点；19:43 成功率恢复到 99.8%，积压订单处理完。\n- 注意：下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。",
      "reply": "<card title=\"社区演出票务系统故障复盘\" subtitle=\"昨晚开票时段 · 连接池上限过小引发超时\" badge=\"已恢复\" tone=\"warning\">\n<stat label=\"影响时长\" value=\"38 分钟\" note=\"19:05 - 19:43\" tone=\"bad\" />\n<stat label=\"失败订单\" value=\"47 笔\" tone=\"bad\" />\n<stat label=\"自动退款\" value=\"12 笔\" note=\"已全部到账\" tone=\"good\" />\n\n<timeline>\n  <event time=\"19:05\" title=\"开票并发冲高\" sub=\"支付回调超时率飙升至 18%。\" tone=\"danger\" />\n  <event time=\"19:12\" title=\"收到告警并限流\" sub=\"值班人员切出排队页。\" tone=\"warning\" />\n  <event time=\"19:21\" title=\"定位根因\" sub=\"发现数据库连接池上限只设了 20。\" tone=\"warning\" />\n  <event time=\"19:30\" title=\"扩容并重启\" sub=\"连接池上限扩容至 80 并重启节点。\" />\n  <event time=\"19:43\" title=\"服务恢复正常\" sub=\"成功率恢复至 99.8%，积压订单处理完毕。\" tone=\"success\" />\n</timeline>\n\n<callout tone=\"warning\" title=\"后续注意\">\n下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。\n</callout>\n</card>"
    },
    {
      "id": "s05-multi-card-trip",
      "title": "古镇三天行程（多张卡片夹气泡）",
      "user": "帮我把下周末「青溪古镇」三天两夜的行程整理成回复，用两三张卡片分开装（中间穿插简短文字说明）：一张行程概览卡、一张人均预算占比卡，再来一张出发前可以边收拾边勾的准备清单活卡片（不要提交按钮）。\n- 行程：周五晚抵达住临河客栈；周六上午老街早茶+木雕馆，下午手摇船+染坊体验；周日上午环湖骑行，下午返程。\n- 人均预算 1,450 元：住宿 560 元、餐饮 380 元、交通 240 元、门票与体验 190 元、杂费 80 元。\n- 清单：身份证、薄外套、防晒帽、充电宝、晕车药、相机备用电池。",
      "reply": "下周末（12 月 18 日—20 日）青溪古镇三天两夜的安排已按时间顺序理好了，整体节奏比较舒缓，主要活动集中在周六和周日上午。\n\n<card title=\"青溪古镇三天两夜\" subtitle=\"12 月 18 日（周五晚）— 12 月 20 日（周日）\" badge=\"行程概览\" tone=\"info\">\n<timeline>\n  <event time=\"周五晚\" title=\"抵达，入住临河客栈\" />\n  <event time=\"周六上午\" title=\"老街早茶 + 木雕馆\" />\n  <event time=\"周六下午\" title=\"手摇船 + 染坊体验\" />\n  <event time=\"周日上午\" title=\"环湖骑行\" />\n  <event time=\"周日下午\" title=\"返程\" />\n</timeline>\n</card>\n\n这趟按人均来算，住宿占了最大比重，餐饮和交通紧随其后，几项加起来刚好卡在总预算里。\n\n<card title=\"人均预算占比\" subtitle=\"人均合计 1,450 元\" badge=\"预算分配\" tone=\"neutral\">\n<share unit=\"元\" style=\"ring\">\n  <part label=\"住宿\" value=\"560\" />\n  <part label=\"餐饮\" value=\"380\" />\n  <part label=\"交通\" value=\"240\" />\n  <part label=\"门票与体验\" value=\"190\" />\n  <part label=\"杂费\" value=\"80\" />\n</share>\n</card>\n\n出发前要带的几样物品做成了活卡片，没有放提交按钮，收拾行李时边装包边勾选就行。\n\n<card title=\"出发前准备清单\" subtitle=\"收拾时直接勾选，随时可改\" badge=\"待准备\" tone=\"warning\">\n<toggle name=\"id_card\" label=\"身份证\" />\n<toggle name=\"jacket\" label=\"薄外套\" />\n<toggle name=\"sun_hat\" label=\"防晒帽\" />\n<toggle name=\"power_bank\" label=\"充电宝\" />\n<toggle name=\"motion_sickness\" label=\"晕车药\" />\n<toggle name=\"camera_battery\" label=\"相机备用电池\" />\n</card>"
    },
    {
      "id": "s06-multi-card-reading",
      "title": "读书会季报与下期投票（多张卡片：展示+交互）",
      "user": "社区读书会这季度结束了，帮我在一条回复里做两张卡片，前后配几句总结：\n第一张卡放本季数据：6 期活动出勤人次分别是 14、18、16、21、24、27（画趋势），以及三本高分书目（《林间最后的小孩》4.8 分、《看不见的城市》4.6 分、《时间移民》4.5 分）。\n第二张卡让群友投票定下期：单选下一本书（《海风中失落的血色馈赠》/《万物皆数》/《东京八平米》）、选时间（周六下午 / 周日上午）、填一句想聊的话题，带「提交投票」和「先不参加」两个按钮。",
      "reply": "这季社区读书会顺利收官了，6 期下来参与人数整体稳步走高，大家讨论得也越来越热络。\n\n<card title=\"本季读书会回顾\" subtitle=\"共 6 期活动 · 累计 120 人次\" badge=\"已收官\" tone=\"success\">\n<trend labels=\"第1期|第2期|第3期|第4期|第5期|第6期\" values=\"14|18|16|21|24|27\" unit=\"人次\" style=\"line\" />\n\n---\n\n**高分书目**\n\n<item icon=\"book\" title=\"《林间最后的小孩》\" value=\"4.8 分\" />\n<item icon=\"book\" title=\"《看不见的城市》\" value=\"4.6 分\" />\n<item icon=\"book\" title=\"《时间移民》\" value=\"4.5 分\" />\n</card>\n\n<card title=\"下期读书会投票\" subtitle=\"挑一本想读的书，再选个合适的时间\" badge=\"进行中\" tone=\"info\">\n<choice name=\"next_book\" label=\"下一本书\" options=\"《海风中失落的血色馈赠》|《万物皆数》|《东京八平米》\" required />\n<choice name=\"session_time\" label=\"活动时间\" options=\"周六下午|周日上午\" required />\n<input name=\"topic\" label=\"想聊的话题\" placeholder=\"写一句你最想讨论的问题或片段（可选）\" />\n<button primary submit>提交投票</button>\n<button>先不参加</button>\n</card>\n\n大家按自己的时间选好提交就行，票数收齐后我再把下期的书目和时间定下来。"
    },
    {
      "id": "s07-display-interact-hotel",
      "title": "三家民宿对比并直接预订（展示+交互同卡）",
      "user": "帮我把这三家山谷民宿做成一张卡片：上半部分对比价格、评分和特色，下半部分直接让我选一家、填入住日期、入住人数、备注，并放「锁定这家」和「再看看」按钮：\n- 松风小筑：680 元/晚，4.9 分，带私汤和露台，离徒步入口 5 分钟，仅剩 1 间。\n- 溪畔木屋：520 元/晚，4.7 分，临溪安静，含双早，房间充足。\n- 云顶玻璃房：890 元/晚，4.8 分，全景星空，不含早，仅剩 2 间。",
      "reply": "<card title=\"山谷民宿对比与预订\" subtitle=\"对比三家房源后可直接填写意向并锁定\">\n\n| 民宿 | 价格 | 评分 | 特色 | 房态 |\n|---|---|---|---|---|\n| **松风小筑** | 680 元/晚 | 4.9 分 | 带私汤和露台，离徒步入口 5 分钟 | <badge tone=\"warning\">仅剩 1 间</badge> |\n| **溪畔木屋** | 520 元/晚 | 4.7 分 | 临溪安静，含双早 | <badge tone=\"success\">房间充足</badge> |\n| **云顶玻璃房** | 890 元/晚 | 4.8 分 | 全景星空，不含早 | <badge tone=\"warning\">仅剩 2 间</badge> |\n\n---\n\n<choice name=\"homestay\" label=\"选择民宿\" options=\"松风小筑|溪畔木屋|云顶玻璃房\" required />\n<date name=\"checkin_date\" label=\"入住日期\" required />\n<input name=\"guests\" label=\"入住人数\" type=\"number\" min=\"1\" default=\"2\" required />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"如预计到店时间、加床或饮食需求等（可选）\" />\n\n<button primary submit action=\"lock\">锁定这家</button>\n<button ghost action=\"later\">再看看</button>\n\n</card>"
    },
    {
      "id": "s08-display-interact-vendor",
      "title": "包装厂报价对比并下单（展示+交互同卡）",
      "user": "四家礼盒包装厂的报价出来了，做成一张卡片：先用条形或表格把单价和交期对比清楚，下面直接让我选定供应商、填首批订购数量（默认 500）、勾选是否先寄大货样、放「确认下单」和「重新询价」按钮：\n- 华盛包装：11.8 元/个，交期 10 天，起订 300 个，质量最稳。\n- 恒达彩印：10.4 元/个，交期 14 天，起订 500 个，价格最低。\n- 锦程纸品：12.6 元/个，交期 7 天，起订 200 个，最快交货。\n- 蓝鲸工艺：13.2 元/个，交期 12 天，起订 300 个，烫金工艺最好。",
      "reply": "<card title=\"礼盒包装厂报价对比\" subtitle=\"4 家供应商单价、交期与起订量\" badge=\"待选定\" tone=\"info\">\n\n| 供应商 | 单价（元/个） | 交期 | 起订量 | 特点 |\n|---|---:|---:|---:|---|\n| 恒达彩印 | 10.4 | 14 天 | 500 个 | 价格最低 |\n| 华盛包装 | 11.8 | 10 天 | 300 个 | 质量最稳 |\n| 锦程纸品 | 12.6 | 7 天 | 200 个 | 最快交货 |\n| 蓝鲸工艺 | 13.2 | 12 天 | 300 个 | 烫金工艺最好 |\n\n---\n\n<choice name=\"supplier\" label=\"选定供应商\" options=\"恒达彩印|华盛包装|锦程纸品|蓝鲸工艺\" required />\n<input name=\"quantity\" label=\"首批订购数量（个）\" type=\"number\" default=\"500\" min=\"1\" required />\n<toggle name=\"sample\" label=\"先寄大货样\" />\n\n<button primary submit>确认下单</button>\n<button>重新询价</button>\n\n</card>"
    },
    {
      "id": "s09-question-course",
      "title": "木工体验课完整报名表（多种表单控件+按钮）",
      "user": "帮我做一张「周日手工木作托盘体验课」的报名卡片，包含以下表单控件和按钮：\n- 选木料（黑胡桃木 / 白橡木 / 樱桃木，默认黑胡桃木，必填，用小块展示）\n- 多选想体验的工序（手刨修面 / 激光刻字 / 木蜡油涂装 / 砂纸精磨）\n- 报名人数（数字输入，1 到 6 人，默认 1）\n- 预约日期（默认 2026-12-20，必填）和场次时间（默认 14:00）\n- 托盘刻字内容（单行输入）\n- 现场借用围裙与护目镜（开关，默认开启）\n- 按钮：「确认报名」（主按钮、提交校验）、「暂不参加」（次要按钮）、「取消已有预约」（危险按钮）、「查看工坊路线」（打开 https://example.com/woodshop）。",
      "reply": "<card title=\"周日手工木作托盘体验课\" subtitle=\"填写报名信息\" badge=\"报名中\" tone=\"info\">\n<choice name=\"wood\" label=\"选木料\" options=\"黑胡桃木|白橡木|樱桃木\" default=\"黑胡桃木\" display=\"chips\" required />\n<choice name=\"process\" label=\"想体验的工序\" options=\"手刨修面|激光刻字|木蜡油涂装|砂纸精磨\" multiple />\n<input name=\"count\" label=\"报名人数\" type=\"number\" min=\"1\" max=\"6\" default=\"1\" />\n<date name=\"date\" label=\"预约日期\" default=\"2026-12-20\" required />\n<time name=\"time\" label=\"场次时间\" default=\"14:00\" />\n<input name=\"engraving\" label=\"托盘刻字内容\" placeholder=\"选填，填写需要雕刻的文字\" />\n<toggle name=\"gear\" label=\"现场借用围裙与护目镜\" checked />\n<button primary submit>确认报名</button>\n<button>暂不参加</button>\n<button danger>取消已有预约</button>\n<button url=\"https://example.com/woodshop\">查看工坊路线</button>\n</card>"
    },
    {
      "id": "s10-question-meeting",
      "title": "志愿队月度例会登记（下拉+自定义+日期时间+多行）",
      "user": "做一张社区志愿队月度例会的登记卡片，包含：\n- 所属小组（下拉选择：环保宣传组 / 敬老探访组 / 图书整理组 / 应急支援组 / 活动摄影组 / 物资后勤组，必填）\n- 本次想汇报的议题（选项：活动复盘 / 物资申请 / 新人培训，允许自己写一句）\n- 材料提交截止时间（日期时间选择器）\n- 详细补充说明（多行输入框）\n- 按钮：「提交登记」（主按钮）和「本次请假」（次要按钮）。",
      "reply": "<card title=\"社区志愿队月度例会登记\">\n<choice name=\"group\" label=\"所属小组\" options=\"环保宣传组|敬老探访组|图书整理组|应急支援组|活动摄影组|物资后勤组\" display=\"dropdown\" required />\n<choice name=\"topic\" label=\"本次想汇报的议题\" options=\"活动复盘|物资申请|新人培训\" allow-custom placeholder=\"也可自己写一句\" />\n<datetime name=\"deadline\" label=\"材料提交截止时间\" />\n<input name=\"notes\" label=\"详细补充说明\" type=\"multiline\" placeholder=\"可选，填写需要补充的情况\" />\n<button primary submit>提交登记</button>\n<button>本次请假</button>\n</card>"
    },
    {
      "id": "s11-quick-choice-lunch",
      "title": "部门聚餐快捷选择（快捷提问）",
      "user": "周五中午团队聚餐，在「老街本帮菜」「川西小馆」「地中海轻食」三家里选一家。做成那种点一下选项就直接选好的快捷提问卡片，不要加额外输入框和按钮。",
      "reply": "<card title=\"周五中午团队聚餐\">\n<choice name=\"restaurant\" label=\"选一家餐厅\" options=\"老街本帮菜|川西小馆|地中海轻食\" />\n</card>"
    },
    {
      "id": "s12-quick-choice-theme",
      "title": "社区电影夜选片（快捷提问）",
      "user": "本周六草坪电影夜三部备选：《千与千寻》《海街日记》《疯狂动物城》。做成快捷提问卡片让我点一下就定下来。",
      "reply": "",
      "askUser": {
        "title": "本周六草坪电影夜选哪部？",
        "options": [
          {
            "label": "《千与千寻》"
          },
          {
            "label": "《海街日记》"
          },
          {
            "label": "《疯狂动物城》"
          }
        ]
      }
    },
    {
      "id": "s13-live-packing",
      "title": "露营装备勾选清单（活卡片）",
      "user": "帮我做一张周末露营的装备准备活卡片，不用提交按钮，方便我边收拾边勾、随时改备注：帐篷与地钉、充气睡垫、卡式炉与气罐、头灯和营地灯、防潮垫、急救包；再加一个多选「额外带的吃的」（手冲咖啡/烤肉食材/水果/棉花糖）和一个备注输入框。",
      "reply": "给你建好了，不用点提交，边收拾边勾、随时改备注都会自动保留。\n\n<card title=\"周末露营装备准备\" subtitle=\"边收拾边勾，随时可改备注\">\n<toggle name=\"tent\" label=\"帐篷与地钉\" />\n<toggle name=\"sleeping_pad\" label=\"充气睡垫\" />\n<toggle name=\"stove\" label=\"卡式炉与气罐\" />\n<toggle name=\"light\" label=\"头灯和营地灯\" />\n<toggle name=\"moisture_mat\" label=\"防潮垫\" />\n<toggle name=\"first_aid\" label=\"急救包\" />\n<choice name=\"extra_food\" label=\"额外带的吃的\" options=\"手冲咖啡|烤肉食材|水果|棉花糖\" multiple />\n<input name=\"remarks\" label=\"备注\" type=\"multiline\" placeholder=\"写下要补充的事项或数量\" />\n</card>"
    },
    {
      "id": "s14-live-habit",
      "title": "本周居家运动打卡（活卡片）",
      "user": "做一张本周居家运动记录的活卡片（不要提交按钮，我每天随时来改）：开关包括「拉伸 15 分钟」「核心训练 20 分钟」「户外快走 5 公里」「23 点前入睡」，再放一个数字输入框「本周累计运动分钟数」和一个单行输入框「身体状态备注」。",
      "reply": "每天随时勾选和更新，改动会自动保存。\n\n<card title=\"本周居家运动记录\">\n<toggle name=\"stretch\" label=\"拉伸 15 分钟\" />\n<toggle name=\"core\" label=\"核心训练 20 分钟\" />\n<toggle name=\"walk\" label=\"户外快走 5 公里\" />\n<toggle name=\"sleep\" label=\"23 点前入睡\" />\n<input name=\"total_minutes\" label=\"本周累计运动分钟数\" type=\"number\" min=\"0\" placeholder=\"0\" />\n<input name=\"body_note\" label=\"身体状态备注\" placeholder=\"例如：肩颈略紧、精力不错\" />\n</card>"
    },
    {
      "id": "s15-trend-multi-bar",
      "title": "咖啡馆多系列柱状趋势+品类横条占比",
      "user": "把社区咖啡馆近六周的出杯数据和品类构成做成一张卡片：上面用柱状趋势对比白班和晚班两根柱子，下面用分段横条占比看四个品类：\n- 近 6 周出杯（杯）：白班 420 / 455 / 438 / 470 / 492 / 518；晚班 260 / 295 / 310 / 348 / 375 / 412。\n- 本月品类占比（杯）：意式拿铁 1,420（最稳的招牌）、美式与冷萃 980（上午刚需）、手冲单品 540（周末增长快）、无咖啡因茶饮 360（下午茶为主）。",
      "reply": "<card title=\"社区咖啡馆出杯与品类\" subtitle=\"近 6 周班次走势及本月品类构成\">\n<trend title=\"近 6 周出杯\" style=\"bar\" unit=\"杯\" labels=\"第1周|第2周|第3周|第4周|第5周|第6周\">\n  <series label=\"白班\" values=\"420|455|438|470|492|518\" />\n  <series label=\"晚班\" values=\"260|295|310|348|375|412\" />\n</trend>\n\n---\n\n<share title=\"本月品类占比\" style=\"bar\" unit=\"杯\">\n  <part label=\"意式拿铁\" value=\"1420\" sub=\"最稳的招牌\" />\n  <part label=\"美式与冷萃\" value=\"980\" sub=\"上午刚需\" />\n  <part label=\"手冲单品\" value=\"540\" sub=\"周末增长快\" />\n  <part label=\"无咖啡因茶饮\" value=\"360\" sub=\"下午茶为主\" />\n</share>\n</card>"
    },
    {
      "id": "s16-bars-profit-loss",
      "title": "驿站盈亏排行（含负数条形+折叠明细）",
      "user": "把八个社区便民驿站本月的盈亏做成一张卡片：用条形从高到低排（带正负数），下面放一个折叠区块列出亏损站点的具体原因：\n- 盈亏（万元）：东门旗舰站 +18.4、南湖花园站 +12.6、西站换乘站 +9.2、北苑老区站 +4.5、科技园东站 +1.8、滨江新村站 -2.3、城西物流站 -5.6、山脚度假站 -8.1。\n- 亏损原因明细：滨江新村站刚开业 3 周客流未起；城西物流站冷柜维修花掉 4.2 万；山脚度假站淡季工作日几乎无人。",
      "reply": "<card title=\"本月社区便民驿站盈亏\" subtitle=\"5 家盈利 · 3 家亏损 · 合计 +30.5 万元\">\n<bars unit=\"万元\" sort=\"desc\">\n  <part label=\"东门旗舰站\" value=\"18.4\" />\n  <part label=\"南湖花园站\" value=\"12.6\" />\n  <part label=\"西站换乘站\" value=\"9.2\" />\n  <part label=\"北苑老区站\" value=\"4.5\" />\n  <part label=\"科技园东站\" value=\"1.8\" />\n  <part label=\"滨江新村站\" value=\"-2.3\" />\n  <part label=\"城西物流站\" value=\"-5.6\" />\n  <part label=\"山脚度假站\" value=\"-8.1\" />\n</bars>\n\n<details>\n<summary>查看 3 个亏损站点具体原因</summary>\n\n- **滨江新村站（-2.3 万元）**：刚开业 3 周客流未起\n- **城西物流站（-5.6 万元）**：冷柜维修花掉 4.2 万\n- **山脚度假站（-8.1 万元）**：淡季工作日几乎无人\n\n</details>\n</card>"
    },
    {
      "id": "s17-edge-wide-table",
      "title": "边界：7 列宽表格（咖啡机横评）",
      "user": "把这六款家用半自动咖啡机的 7 个维度做成一张卡片里的表格，别删列，我要一次横着对比完：\n列：型号、价格、泵压、水箱容量、内置磨豆、蒸汽奶泡、综合评分。\n- 晨雾 M1：1,899 元、15 Bar、1.8L、无、单孔蒸汽、4.3 分\n- 极光 Pro：3,499 元、15 Bar、2.2L、锥刀 30 档、强力三孔、4.7 分\n- 琥珀 S2：2,599 元、20 Bar、1.5L、无、旋转蒸汽棒、4.4 分\n- 火山 Dual：5,899 元、9 Bar 恒压、2.5L、无、独立双锅炉、4.9 分\n- 轻羽 Mini：1,299 元、15 Bar、1.1L、无、基础打奶泡、4.0 分\n- 橡木 Barista：4,299 元、15 Bar、2.4L、平刀 40 档、温控蒸汽、4.8 分",
      "reply": "<card title=\"家用半自动咖啡机对比\" subtitle=\"6 款机型 · 7 项参数横向对比\">\n| 型号 | 价格 | 泵压 | 水箱容量 | 内置磨豆 | 蒸汽奶泡 | 综合评分 |\n|---|---|---|---|---|---|---|\n| 晨雾 M1 | 1,899 元 | 15 Bar | 1.8L | 无 | 单孔蒸汽 | 4.3 分 |\n| 极光 Pro | 3,499 元 | 15 Bar | 2.2L | 锥刀 30 档 | 强力三孔 | 4.7 分 |\n| 琥珀 S2 | 2,599 元 | 20 Bar | 1.5L | 无 | 旋转蒸汽棒 | 4.4 分 |\n| 火山 Dual | 5,899 元 | 9 Bar 恒压 | 2.5L | 无 | 独立双锅炉 | 4.9 分 |\n| 轻羽 Mini | 1,299 元 | 15 Bar | 1.1L | 无 | 基础打奶泡 | 4.0 分 |\n| 橡木 Barista | 4,299 元 | 15 Bar | 2.4L | 平刀 40 档 | 温控蒸汽 | 4.8 分 |\n</card>"
    },
    {
      "id": "s18-edge-long-text",
      "title": "边界：超长名称与超长副标题",
      "user": "把下面几个老旧小区微改造项目做成卡片（包含条目列表和预算条形对比），项目名字和说明都按原样保留，不要缩写：\n1. 「城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程」— 预算 42.5 万元，说明：涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天，状态：施工中。\n2. 「滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目」— 预算 36.8 万元，说明：替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛，状态：待验收。\n3. 「东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新」— 预算 28.4 万元，说明：加装微孔木质吸音板 140 平米并更换静音新风机组两套，状态：已完工。\n4. 「南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程」— 预算 19.6 万元，说明：新增 60 个带过载断电保护的充电插口及独立烟感报警，状态：招标中。",
      "reply": "<card title=\"老旧小区微改造项目\" subtitle=\"共 4 个项目 · 总预算 127.3 万元\">\n<item icon=\"clock\" title=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" sub=\"涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天 · 预算 42.5 万元\" badge=\"施工中\" tone=\"info\" />\n<item icon=\"alert\" title=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" sub=\"替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛 · 预算 36.8 万元\" badge=\"待验收\" tone=\"warning\" />\n<item icon=\"check\" title=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" sub=\"加装微孔木质吸音板 140 平米并更换静音新风机组两套 · 预算 28.4 万元\" badge=\"已完工\" tone=\"success\" />\n<item icon=\"doc\" title=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" sub=\"新增 60 个带过载断电保护的充电插口及独立烟感报警 · 预算 19.6 万元\" badge=\"招标中\" tone=\"neutral\" />\n\n---\n\n<bars title=\"预算对比\" unit=\"万元\" sort=\"desc\">\n  <part label=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" value=\"42.5\" sub=\"施工中\" />\n  <part label=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" value=\"36.8\" sub=\"待验收\" />\n  <part label=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" value=\"28.4\" sub=\"已完工\" />\n  <part label=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" value=\"19.6\" sub=\"招标中\" />\n</bars>\n</card>"
    },
    {
      "id": "s19-edge-many-items",
      "title": "边界：14 项条目与条形排行",
      "user": "社区文化馆这学期有 14 个兴趣社团，帮我把全部 14 个都做成卡片（用条形排报名人数，或者条目列清状态），一个都别省略：\n1. 亲子木工坊 58 人（已满）；2. 手捏陶艺社 52 人（已满）；3. 城市速写团 47 人（余 3 位）；4. 胶片摄影社 44 人（余 6 位）；5. 古琴入门班 39 人（余 1 位）；6. 烘焙甜点社 37 人（已满）；7. 户外徒步队 35 人（余 15 位）；8. 合唱团 33 人（余 7 位）；9. 围棋研究社 29 人（余 11 位）；10. 旧衣改造社 26 人（余 4 位）；11. 观鸟笔记社 24 人（余 6 位）；12. 书法研习班 21 人（余 9 位）；13. 桌游推理社 18 人（余 12 位）；14. 阳台园艺社 15 人（余 15 位）。",
      "reply": "<card title=\"社区文化馆本学期兴趣社团报名\" subtitle=\"共 14 个社团 · 3 个已满，11 个仍有余位\" badge=\"合计 478 人\" tone=\"info\">\n<bars unit=\"人\" sort=\"desc\">\n  <part label=\"亲子木工坊\" value=\"58\" sub=\"已满\" />\n  <part label=\"手捏陶艺社\" value=\"52\" sub=\"已满\" />\n  <part label=\"城市速写团\" value=\"47\" sub=\"余 3 位\" />\n  <part label=\"胶片摄影社\" value=\"44\" sub=\"余 6 位\" />\n  <part label=\"古琴入门班\" value=\"39\" sub=\"余 1 位\" />\n  <part label=\"烘焙甜点社\" value=\"37\" sub=\"已满\" />\n  <part label=\"户外徒步队\" value=\"35\" sub=\"余 15 位\" />\n  <part label=\"合唱团\" value=\"33\" sub=\"余 7 位\" />\n  <part label=\"围棋研究社\" value=\"29\" sub=\"余 11 位\" />\n  <part label=\"旧衣改造社\" value=\"26\" sub=\"余 4 位\" />\n  <part label=\"观鸟笔记社\" value=\"24\" sub=\"余 6 位\" />\n  <part label=\"书法研习班\" value=\"21\" sub=\"余 9 位\" />\n  <part label=\"桌游推理社\" value=\"18\" sub=\"余 12 位\" />\n  <part label=\"阳台园艺社\" value=\"15\" sub=\"余 15 位\" />\n</bars>\n</card>"
    },
    {
      "id": "s20-edge-many-points",
      "title": "边界：28 天双线密集趋势",
      "user": "把社区健身房 28 天（1日到28日）的两条入场人次曲线做成一张趋势卡片，28 个点全部放进去：\n- 日间时段（07:00-17:00）：42, 48, 45, 51, 55, 78, 72, 44, 49, 53, 50, 58, 82, 76, 46, 52, 54, 57, 61, 88, 80, 49, 55, 59, 62, 66, 91, 85\n- 晚间高峰（17:00-22:00）：86, 92, 95, 89, 104, 68, 62, 90, 96, 101, 94, 112, 74, 66, 94, 102, 108, 99, 118, 78, 70, 98, 106, 115, 110, 124, 82, 75",
      "reply": "<card title=\"社区健身房 28 天入场人次趋势\" subtitle=\"1日–28日 · 日间时段 vs 晚间高峰\">\n<trend style=\"line\" unit=\"人次\" labels=\"1日|2日|3日|4日|5日|6日|7日|8日|9日|10日|11日|12日|13日|14日|15日|16日|17日|18日|19日|20日|21日|22日|23日|24日|25日|26日|27日|28日\">\n  <series label=\"日间时段 (07:00-17:00)\" values=\"42|48|45|51|55|78|72|44|49|53|50|58|82|76|46|52|54|57|61|88|80|49|55|59|62|66|91|85\" />\n  <series label=\"晚间高峰 (17:00-22:00)\" values=\"86|92|95|89|104|68|62|90|96|101|94|112|74|66|94|102|108|99|118|78|70|98|106|115|110|124|82|75\" />\n</trend>\n</card>"
    },
    {
      "id": "s21-edge-columns-details",
      "title": "边界：分栏嵌套关键数字、条目与折叠明细",
      "user": "帮我把两套 90 平米旧房翻新方案做成一张并排分栏对比的卡片，每一栏里都要有关键数字、核心亮点条目，再各放一个折叠区块装分项报价明细：\n- 方案 A「北欧原木风」：总价 16.8 万、工期 55 天。亮点：全屋白橡木地板、开放式岛台、保留原户型采光。折叠报价明细：拆改水电 3.4 万、木作定制 5.8 万、墙面地砖 4.2 万、灯具五金 1.8 万、软装窗帘 1.6 万。\n- 方案 B「现代极简风」：总价 19.4 万、工期 68 天。亮点：微水泥通铺、无主灯磁吸轨道、全屋隐形门与收纳墙。折叠报价明细：拆改水电 3.8 万、微水泥与找平 5.2 万、全屋柜体 6.4 万、智能灯光 2.6 万、软装洁具 1.4 万。",
      "reply": "<card title=\"90㎡ 旧房翻新方案对比\" subtitle=\"两套方案预算、工期、核心亮点与分项报价\">\n<columns>\n<col>\n**方案 A · 北欧原木风**\n\n<stat label=\"总价\" value=\"16.8 万\" />\n<stat label=\"工期\" value=\"55 天\" />\n\n<item icon=\"star\" title=\"全屋白橡木地板\" />\n<item icon=\"star\" title=\"开放式岛台\" />\n<item icon=\"star\" title=\"保留原户型采光\" />\n\n<details>\n<summary>分项报价明细</summary>\n<item icon=\"doc\" title=\"拆改水电\" value=\"3.4 万\" />\n<item icon=\"doc\" title=\"木作定制\" value=\"5.8 万\" />\n<item icon=\"doc\" title=\"墙面地砖\" value=\"4.2 万\" />\n<item icon=\"doc\" title=\"灯具五金\" value=\"1.8 万\" />\n<item icon=\"doc\" title=\"软装窗帘\" value=\"1.6 万\" />\n</details>\n</col>\n<col>\n**方案 B · 现代极简风**\n\n<stat label=\"总价\" value=\"19.4 万\" />\n<stat label=\"工期\" value=\"68 天\" />\n\n<item icon=\"star\" title=\"微水泥通铺\" />\n<item icon=\"star\" title=\"无主灯磁吸轨道\" />\n<item icon=\"star\" title=\"全屋隐形门与收纳墙\" />\n\n<details>\n<summary>分项报价明细</summary>\n<item icon=\"doc\" title=\"拆改水电\" value=\"3.8 万\" />\n<item icon=\"doc\" title=\"微水泥与找平\" value=\"5.2 万\" />\n<item icon=\"doc\" title=\"全屋柜体\" value=\"6.4 万\" />\n<item icon=\"doc\" title=\"智能灯光\" value=\"2.6 万\" />\n<item icon=\"doc\" title=\"软装洁具\" value=\"1.4 万\" />\n</details>\n</col>\n</columns>\n</card>"
    },
    {
      "id": "s22-open-pet-clinic",
      "title": "开放发挥：两只猫的年度体检与疫苗",
      "user": "下面是我家两只猫今年的体检和花销记录，请你用卡片把这件事做得尽量丰富、好看：\n- 橘座（4 岁公猫）：体重 5.6 kg（近四次：4.9 → 5.1 → 5.4 → 5.6，医生建议控食），血常规正常，牙结石轻度，猫三联已打（有效期至 2027-05），狂犬下月到期。\n- 煤球（2 岁母猫）：体重 3.8 kg（近四次：3.2 → 3.5 → 3.7 → 3.8，标准），各项指标全绿，猫三联和狂犬都刚续完。\n- 今年宠物医院总花销 2,680 元：体检套餐 1,180 元、疫苗与驱虫 640 元、洁牙与护理 520 元、处方粮与益生菌 340 元。\n- 下一步：预约橘座下月的狂犬疫苗和一次口腔复查。",
      "reply": "帮你把两只猫今年的体检档案、花销构成和下月待办整理成了三张卡片：\n\n<card title=\"两只猫年度体检档案\" subtitle=\"2026 年体检与免疫状态\" badge=\"1 项待办\" tone=\"warning\">\n<stat label=\"橘座体重（4 岁公猫）\" value=\"5.6 kg\" note=\"近四次持续上升 · 建议控食\" tone=\"bad\" trend=\"4.9,5.1,5.4,5.6\" />\n<stat label=\"煤球体重（2 岁母猫）\" value=\"3.8 kg\" note=\"近四次稳步达标 · 状态标准\" tone=\"good\" trend=\"3.2,3.5,3.7,3.8\" />\n\n---\n\n<columns>\n<col>\n**橘座（4 岁 · 公猫）**\n\n- 血常规：<badge tone=\"success\">正常</badge>\n- 牙结石：<badge tone=\"warning\">轻度</badge>\n- 猫三联：<badge tone=\"success\">有效至 2027-05</badge>\n- 狂犬疫苗：<badge tone=\"warning\">下月到期</badge>\n</col>\n<col>\n**煤球（2 岁 · 母猫）**\n\n- 各项指标：<badge tone=\"success\">全绿</badge>\n- 猫三联：<badge tone=\"success\">刚续完</badge>\n- 狂犬疫苗：<badge tone=\"success\">刚续完</badge>\n</col>\n</columns>\n\n<callout tone=\"warning\" title=\"橘座重点关注\">体重呈连续上升趋势，需按医嘱控食；下月狂犬疫苗到期，建议同步安排口腔复查。</callout>\n</card>\n\n<card title=\"2026 年宠物医院花销\" subtitle=\"四项合计\" badge=\"2,680 元\" tone=\"info\">\n<share unit=\"元\" style=\"ring\">\n<part label=\"体检套餐\" value=\"1180\" />\n<part label=\"疫苗与驱虫\" value=\"640\" />\n<part label=\"洁牙与护理\" value=\"520\" />\n<part label=\"处方粮与益生菌\" value=\"340\" />\n</share>\n</card>\n\n<card title=\"下月待办：橘座复诊清单\" subtitle=\"可随时勾选进度与记录就诊日期\" badge=\"待预约\" tone=\"info\">\n<toggle name=\"rabies_booked\" label=\"预约橘座狂犬疫苗（下月到期）\" />\n<toggle name=\"dental_booked\" label=\"预约橘座口腔复查（轻度牙结石）\" />\n<toggle name=\"diet_control\" label=\"执行橘座控食计划\" />\n<date name=\"visit_date\" label=\"计划就诊日期\" />\n</card>\n\n需要的话，我也可以帮你设一个下月初的定时提醒，到时候叫你预约橘座的狂犬疫苗和口腔复查。"
    },
    {
      "id": "s23-open-marathon",
      "title": "开放发挥：半年半马备赛总结与赛前安排",
      "user": "这是我过去 6 个月备战半程马拉松的训练记录和下周日比赛安排，用卡片把这件事做得尽量丰富、好看：\n- 月跑量（公里）：7月 62、8月 84、9月 108、10月 126、11月 142、12月 95（赛前减量）。总计 617 公里，最长单次 18 公里，最佳配速 5'18\"/km。\n- 训练类型占比：有氧慢跑 65%、节奏跑 20%、间歇跑 10%、力量与恢复 5%。\n- 赛前最后一周节点：周二 8 公里轻松跑、周四 5 公里配速体验、周五领参赛包、周六碳水补充与早睡、周日 07:30 鸣枪。\n- 装备还差确认：能量胶带 3 条还是 4 条、比赛鞋穿旧碳板还是新训练鞋。",
      "reply": "6 个月的跑量爬坡和赛前减量节奏很稳，训练复盘与下周日赛前安排已经整理好，选定最后两项装备就可以安心备赛了。\n\n<card title=\"半年半马备战复盘\" subtitle=\"7 月 – 12 月训练数据\" badge=\"蓄力完成\" tone=\"success\">\n<stat label=\"累计跑量\" value=\"617 km\" note=\"7–12 月共 6 个月\" tone=\"good\" trend=\"62,84,108,126,142,95\" />\n<stat label=\"最长单次\" value=\"18 km\" note=\"已覆盖 85% 赛程\" tone=\"good\" />\n<stat label=\"最佳配速\" value=\"5′18″/km\" note=\"速度储备参考\" tone=\"neutral\" />\n\n---\n\n**月跑量趋势（公里）**\n<trend labels=\"7月|8月|9月|10月|11月|12月\" values=\"62|84|108|126|142|95\" unit=\"km\" style=\"bar\" />\n\n**训练类型占比**\n<share unit=\"%\" style=\"ring\">\n<part label=\"有氧慢跑\" value=\"65\" sub=\"夯实有氧耐力\" />\n<part label=\"节奏跑\" value=\"20\" sub=\"提升乳酸阈值\" />\n<part label=\"间歇跑\" value=\"10\" sub=\"强化心肺与速度\" />\n<part label=\"力量与恢复\" value=\"5\" sub=\"防伤与肌肉激活\" />\n</share>\n\n<callout tone=\"info\" title=\"减量期状态\">11 月达到 142 km 峰值后，12 月主动减量至 95 km，节奏符合赛前超量恢复窗口。</callout>\n</card>\n\n<card title=\"赛前冲刺周与装备确认\" subtitle=\"下周日 07:30 鸣枪\" badge=\"待确认\" tone=\"warning\">\n<timeline>\n<event time=\"周二\" title=\"8 公里轻松跑\" sub=\"保持跑感，控制低心率\" />\n<event time=\"周四\" title=\"5 公里配速体验\" sub=\"找一下比赛节奏，跑完充分拉伸\" />\n<event time=\"周五\" title=\"领取参赛包\" sub=\"核对号码布、计时芯片与存衣包\" />\n<event time=\"周六\" title=\"碳水补充与早睡\" sub=\"清淡高碳水饮食，备齐参赛装备\" />\n<event time=\"周日 07:30\" title=\"半程马拉松鸣枪\" sub=\"提前到场热身，按既定配速出发\" tone=\"success\" />\n</timeline>\n\n---\n\n<choice name=\"gels\" label=\"能量胶携带数量\" options=\"3 条|4 条\" required />\n<choice name=\"shoes\" label=\"比赛用鞋\" options=\"旧碳板鞋|新训练鞋\" required />\n\n<button primary submit action=\"confirm_gear\">确认赛前装备</button>\n</card>"
    },
    {
      "id": "s24-open-garden",
      "title": "开放发挥：阳台菜园春季计划",
      "user": "帮我把阳台菜园今年的春季种植计划做成卡片，尽量丰富、好看：\n- 预算 420 元：美植袋与花盆 150 元、营养土与羊粪肥 120 元、种苗与种子 90 元、滴灌配件 60 元。\n- 准备种 5 样：小番茄（已出苗 12 厘米，需搭架）、罗勒（刚发芽，喜光）、薄荷（长势很旺，要单独盆防串根）、迷迭香（越冬成活，控水）、生菜（待播种，周期 35 天）。\n- 目前阳台朝南日照 5 小时，西侧风比较大，番茄架要绑牢。\n- 周末打算采购缺的竹竿、绑带和缓释肥，顺便定一下每天自动滴灌的时间。",
      "reply": "春季种植计划和周末待办已经整理好了。建议把自动滴灌定在清晨（比如 07:30），既避开中午高温蒸发，也能减少夜间闷湿烂根；迷迭香耐旱怕涝，滴灌时可以单独留出不接。你可以在下方第二张卡片里勾选采购项并选好滴灌时间后提交。\n\n<card title=\"阳台菜园春季种植计划\" subtitle=\"朝南阳台 · 日照约 5 小时/天\" badge=\"筹备中\" tone=\"info\">\n<stat label=\"总预算\" value=\"420 元\" note=\"4 项全包\" />\n<stat label=\"计划品种\" value=\"5 样\" note=\"4 样在盆 · 1 样待播\" tone=\"good\" />\n<stat label=\"日均日照\" value=\"5 小时\" note=\"西侧风较大\" />\n\n---\n\n<share title=\"预算分配\" unit=\"元\" total-label=\"总预算\">\n  <part label=\"美植袋与花盆\" value=\"150\" />\n  <part label=\"营养土与羊粪肥\" value=\"120\" />\n  <part label=\"种苗与种子\" value=\"90\" />\n  <part label=\"滴灌配件\" value=\"60\" />\n</share>\n\n---\n\n<item icon=\"star\" title=\"小番茄\" sub=\"已出苗 12 厘米 · 需搭架防风\" badge=\"需搭架\" tone=\"warning\" />\n<item icon=\"bulb\" title=\"罗勒\" sub=\"刚发芽 · 喜光，摆在光照最好处\" badge=\"喜光\" tone=\"info\" />\n<item icon=\"layers\" title=\"薄荷\" sub=\"长势很旺 · 必须单独用盆防串根\" badge=\"单独分盆\" tone=\"success\" />\n<item icon=\"check\" title=\"迷迭香\" sub=\"越冬成活 · 偏干养护，注意控水\" badge=\"控水\" tone=\"success\" />\n<item icon=\"clock\" title=\"生菜\" sub=\"待播种 · 生长周期约 35 天\" badge=\"待播种\" tone=\"neutral\" />\n\n<callout tone=\"warning\" title=\"防风与摆位提醒\">\n西侧风比较大，小番茄竹竿架建议插深并多点交叉绑牢；朝南 5 小时直射光优先留给小番茄和罗勒。\n</callout>\n</card>\n\n<card title=\"周末采购与自动滴灌\" subtitle=\"确认要买的物资，并定下每天滴灌时间\" badge=\"待确认\" tone=\"info\">\n<toggle name=\"buy_bamboo\" label=\"竹竿（小番茄搭架）\" checked />\n<toggle name=\"buy_ties\" label=\"绑带（西侧防风加固）\" checked />\n<toggle name=\"buy_fertilizer\" label=\"缓释肥\" checked />\n<time name=\"drip_time\" label=\"每天自动滴灌时间\" default=\"07:30\" required />\n<input name=\"note\" label=\"补充备注（可选）\" placeholder=\"例如：迷迭香不接滴灌头，单独手动浇\" />\n<button primary submit>确认清单与滴灌时间</button>\n</card>"
    }
  ],
  "qwen": [
    {
      "id": "s01-bakery-dashboard",
      "title": "烘焙坊周报（关键数字+走势+趋势+提示框）",
      "user": "帮我把「麦田角烘焙坊」这周的经营情况做成一张汇总卡片给我看，关键数字带上最近 6 周走势，再配一条每日客流趋势和下周的风险提醒：\n- 本周营业额 28,450 元（较上周 +9.4%，近 6 周：22100、23400、24800、25200、26000、28450）\n- 平均客单价 46.5 元（较上周 +2.1 元，近 6 周：41.2、42.0、43.5、44.0、44.4、46.5）\n- 报废损耗率 4.8%（较上周 +1.3 个百分点，偏高）\n- 本周每日到店人次：周一 68、周二 74、周三 81、周四 79、周五 112、周六 156、周日 142\n- 提醒：进口发酵黄油下周一起每箱涨价 35 元，且周四冷库要停电检修 2 小时。",
      "reply": "<card title=\"麦田角烘焙坊 · 本周经营汇总\" subtitle=\"本周 vs 上周，含近 6 周走势\" tone=\"good\">\n<stat label=\"本周营业额\" value=\"28,450 元\" note=\"较上周 +9.4%\" tone=\"good\" trend=\"22100|23400|24800|25200|26000|28450\" />\n<stat label=\"平均客单价\" value=\"46.5 元\" note=\"较上周 +2.1 元\" tone=\"good\" trend=\"41.2|42.0|43.5|44.0|44.4|46.5\" />\n<stat label=\"报废损耗率\" value=\"4.8%\" note=\"较上周 +1.3pct，偏高\" tone=\"bad\" />\n\n**每日到店人次**\n<trend labels=\"周一|周二|周三|周四|周五|周六|周日\" values=\"68|74|81|79|112|156|142\" unit=\"人次\" style=\"bar\" />\n\n---\n\n<callout tone=\"warning\" title=\"下周两个风险点\">\n① 进口发酵黄油下周一起每箱涨价 35 元 —— 影响面包线成本，可提前评估是否调价或换一批库存；② 周四冷库停电检修 2 小时 —— 需提前转移易腐半成品，当天报废率可能进一步走高。\n</callout>\n</card>\n\n几点补充判断：\n\n- 整体是好消息：营业额连涨 6 周、客单价也在涨，本周 +9.4% 提速明显。\n- 唯一在恶化的是损耗率 4.8%——客流上来了（周五到周日是高峰，占全周约 47%），如果产出备货没跟上销量节奏，反而容易多做多废。周四再叠加冷库停电 2 小时，建议把下周的报废重点盯在周四前后。\n- 黄油涨价 35 元/箱如果用量大，会吃掉一部分毛利增幅，值得在下周排产时算一下。\n\n要不要我把这些整理成下周的排产/采购建议，或者到周五再帮你核对一次损耗数据？"
    },
    {
      "id": "s02-greenhouse-budget",
      "title": "温室预算占比与展区电费排行（占比+条形）",
      "user": "把植物园温室这季度的维护预算构成和各展区单月电费做成卡片给我看，预算用环形占比，电费按从高到低排成条形：\n季度维护预算合计 48,000 元：温控与加湿 19,200 元、植物补种 11,500 元、照明与遮阳 8,600 元、病虫害防治 5,200 元、日常保洁 3,500 元。\n五个展区本月电费：热带雨林馆 6,420 元（恒温 26°C）、兰花育苗室 3,890 元（补光灯 14 小时）、水生植物区 2,740 元（循环水泵）、多肉沙生区 1,680 元（除湿为主）、蕨类阴生区 1,120 元（自然散射光）。",
      "reply": "<card title=\"温室季度维护预算与展区电费\" subtitle=\"预算合计 48,000 元 · 电费为本月数据\">\n\n**季度维护预算构成**（合计 48,000 元）\n\n<share unit=\"元\" style=\"ring\"><part label=\"温控与加湿\" value=\"19200\" /><part label=\"植物补种\" value=\"11500\" /><part label=\"照明与遮阳\" value=\"8600\" /><part label=\"病虫害防治\" value=\"5200\" /><part label=\"日常保洁\" value=\"3500\" /></share>\n\n温控与加湿一项占了四成，是预算里最大的一块。\n\n---\n\n**五展区本月电费**（按金额从高到低）\n\n<bars unit=\"元\" sort=\"desc\"><part label=\"热带雨林馆\" value=\"6420\" sub=\"恒温 26°C\" /><part label=\"兰花育苗室\" value=\"3890\" sub=\"补光灯 14 小时\" /><part label=\"水生植物区\" value=\"2740\" sub=\"循环水泵\" /><part label=\"多肉沙生区\" value=\"1680\" sub=\"除湿为主\" /><part label=\"蕨类阴生区\" value=\"1120\" sub=\"自然散射光\" /></bars>\n\n</card>\n\n两点顺带说一句：温控与加湿和植物补种合计 30,700 元，占整个季度预算的 64%，是这块预算真正的大头；电费里热带雨林馆一家就占了五个展区总电费（15,850 元）的 40%，恒温 26°C 是主要开销来源。需要的话可以把这两项单独拉出来细看。"
    },
    {
      "id": "s03-workshop-prep",
      "title": "陶艺市集筹备（进度+条目+徽标）",
      "user": "秋季手作市集还有五天开场，把目前筹备进度和各项事项做成一张卡片，要有阶段进度、条目列表和状态徽标：\n- 整体四步流程：展品烧制 → 包装贴标 → 摊位布置 → 正式开摊，目前走到第 2 步「包装贴标」；另外 36 件展品已经完成 29 件打包。\n- 事项：釉下彩茶杯 18 件（已完成）、粗陶花器 11 件（已完成）、手工价签印刷（进行中，明天下午取货）、折叠木架与桌布（待确认，仓库钥匙还没拿到）、收款码与零钱（未开始）。",
      "reply": "<card title=\"秋季手作市集筹备\" subtitle=\"距今 5 天\" badge=\"进行中\" tone=\"info\">\n\n<progress steps=\"展品烧制|包装贴标|摊位布置|正式开摊\" current=\"2\" />\n\n<stat label=\"展品打包\" value=\"29 / 36\" note=\"已完成 29 件，剩 7 件\" tone=\"warning\" />\n<stat label=\"距开市\" value=\"5 天\" note=\"下一步：摊位布置\" />\n\n---\n\n**各项事项**\n\n<item icon=\"check\" title=\"釉下彩茶杯 18 件\" sub=\"已打包\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"check\" title=\"粗陶花器 11 件\" sub=\"已打包\" badge=\"已完成\" tone=\"success\" />\n<item icon=\"clock\" title=\"手工价签印刷\" sub=\"明天下午取货\" badge=\"进行中\" tone=\"warning\" />\n<item icon=\"alert\" title=\"折叠木架与桌布\" sub=\"仓库钥匙还没拿到，待确认\" badge=\"待确认\" tone=\"warning\" />\n<item icon=\"info\" title=\"收款码与零钱\" sub=\"未开始\" badge=\"未开始\" tone=\"neutral\" />\n\n<callout tone=\"warning\" title=\"两件卡着的事\">仓库钥匙到手前，折叠木架和桌布都定不了；收款码和零钱一项都还没动，建议本周内办掉。</callout>\n\n</card>\n\n一件事顺带说明：已列出的茶杯 18 件 + 花器 11 件正好是 29 件，和「已打包 29 件」对得上，所以剩下那 7 件展品目前还没打完整包，清单里也没有它们——如果那 7 件是另外的品类，告诉我是什么，我补进卡片一起跟。"
    },
    {
      "id": "s04-release-incident",
      "title": "票务系统故障复盘（关键数字+时间线+提示框）",
      "user": "把昨晚社区演出票务系统的那次短暂故障做成一张复盘卡片，放上影响数字、按时间线的处理经过，以及一条后续注意提示：\n- 影响时长 38 分钟，失败订单 47 笔，自动退款 12 笔（已全部到账）。\n- 经过：19:05 开票瞬间并发冲高，支付回调超时率飙到 18%；19:12 值班收到告警并切出排队页；19:21 定位到数据库连接池上限只设了 20；19:30 扩容到 80 并重启节点；19:43 成功率恢复到 99.8%，积压订单处理完。\n- 注意：下周五还有一场热门儿童剧开票，必须在周三前完成压测，不要再临时改连接池。",
      "reply": "<card title=\"票务系统故障复盘 · 社区演出\" subtitle=\"昨晚开票高峰短暂故障，19:43 完全恢复\" badge=\"已恢复\" tone=\"success\">\n\n**影响**\n<stat label=\"影响时长\" value=\"38 分钟\" />\n<stat label=\"失败订单\" value=\"47 笔\" />\n<stat label=\"自动退款\" value=\"12 笔\" note=\"已全部到账\" tone=\"good\" />\n\n---\n\n**处理经过**\n<timeline>\n<event time=\"19:05\" title=\"并发冲高\" sub=\"开票瞬间并发冲高，支付回调超时率飙到 18%\" tone=\"warning\" />\n<event time=\"19:12\" title=\"告警与止损\" sub=\"值班收到告警，切出排队页\" />\n<event time=\"19:21\" title=\"定位根因\" sub=\"数据库连接池上限只设了 20\" />\n<event time=\"19:30\" title=\"扩容重启\" sub=\"连接池扩到 80 并重启节点\" />\n<event time=\"19:43\" title=\"完全恢复\" sub=\"成功率回到 99.8%，积压订单处理完毕\" tone=\"success\" />\n</timeline>\n\n---\n\n<callout tone=\"warning\" title=\"下周五还有一场热门儿童剧开票\">\n周三前必须完成压测，按本次经验预调连接池，不要再临时改。\n</callout>\n\n</card>"
    },
    {
      "id": "s05-multi-card-trip",
      "title": "古镇三天行程（多张卡片夹气泡）",
      "user": "帮我把下周末「青溪古镇」三天两夜的行程整理成回复，用两三张卡片分开装（中间穿插简短文字说明）：一张行程概览卡、一张人均预算占比卡，再来一张出发前可以边收拾边勾的准备清单活卡片（不要提交按钮）。\n- 行程：周五晚抵达住临河客栈；周六上午老街早茶+木雕馆，下午手摇船+染坊体验；周日上午环湖骑行，下午返程。\n- 人均预算 1,450 元：住宿 560 元、餐饮 380 元、交通 240 元、门票与体验 190 元、杂费 80 元。\n- 清单：身份证、薄外套、防晒帽、充电宝、晕车药、相机备用电池。",
      "reply": "青溪古镇的三天两夜都排好了，分三张卡片给你。第一张是行程本身，按时间线排：\n\n<card title=\"青溪古镇 三天两夜\" subtitle=\"周五晚抵达 → 周日下午返程\" badge=\"行程概览\" tone=\"info\">\n<timeline>\n  <event time=\"周五晚\" title=\"抵达青溪古镇\" sub=\"入住临河客栈，放下行李\" tone=\"active\" />\n  <event time=\"周六上午\" title=\"老街早茶 + 木雕馆\" sub=\"早茶慢吃，上午看木雕馆展\" />\n  <event time=\"周六下午\" title=\"手摇船 + 染坊体验\" sub=\"坐手摇船穿水道，下午染坊动手染布\" tone=\"active\" />\n  <event time=\"周日上午\" title=\"环湖骑行\" sub=\"沿湖绿道，注意留足体力\" />\n  <event time=\"周日下午\" title=\"返程\" sub=\"回客栈取行李后出发\" tone=\"success\" />\n</timeline>\n</card>\n\n第二张是人均预算构成，住宿和餐饮合起来占了六成半，是这趟的大头：\n\n<card title=\"人均预算 1,450 元\" badge=\"占比\" tone=\"neutral\">\n<share title=\"各项构成\" unit=\"元\" total-label=\"人均合计\">\n  <part label=\"住宿\" value=\"560\" sub=\"两晚 · 临河客栈\" />\n  <part label=\"餐饮\" value=\"380\" sub=\"含早茶与特色餐\" />\n  <part label=\"交通\" value=\"240\" sub=\"往返及当地\" />\n  <part label=\"门票与体验\" value=\"190\" sub=\"手摇船、染坊等\" />\n  <part label=\"杂费\" value=\"80\" sub=\"小额备用\" />\n</share>\n</card>\n\n第三张是出发前的准备清单，边收拾边勾，没有按钮、不会定格，随时改都行。晕车药建议放顺手的地方——周六下午的手摇船和周日的骑行都容易用到：\n\n<card title=\"出发前准备清单\" badge=\"可随手勾选\" tone=\"success\">\n<toggle name=\"id\" label=\"身份证\" checked />\n<toggle name=\"coat\" label=\"薄外套（早晚临河偏凉）\" checked />\n<toggle name=\"hat\" label=\"防晒帽\" checked />\n<toggle name=\"power\" label=\"充电宝\" checked />\n<toggle name=\"motion\" label=\"晕车药\" checked />\n<toggle name=\"battery\" label=\"相机备用电池\" checked />\n</card>\n\n要的话我还能把染坊体验或早茶的店名订下来，或者按具体日期核一下客栈房价——需要的话告诉我出发是哪天。"
    },
    {
      "id": "s06-multi-card-reading",
      "title": "读书会季报与下期投票（多张卡片：展示+交互）",
      "user": "社区读书会这季度结束了，帮我在一条回复里做两张卡片，前后配几句总结：\n第一张卡放本季数据：6 期活动出勤人次分别是 14、18、16、21、24、27（画趋势），以及三本高分书目（《林间最后的小孩》4.8 分、《看不见的城市》4.6 分、《时间移民》4.5 分）。\n第二张卡让群友投票定下期：单选下一本书（《海风中失落的血色馈赠》/《万物皆数》/《东京八平米》）、选时间（周六下午 / 周日上午）、填一句想聊的话题，带「提交投票」和「先不参加」两个按钮。",
      "reply": "本季六期出勤一路往上走，最后一期 27 人次是期初的两倍，书的选择上三本都是高分非虚构/软科幻向的。下期投票做成卡片，群友填完结果会回到这里。\n\n<card title=\"社区读书会 · 本季数据\" subtitle=\"6 期出勤与高分书目\" badge=\"已结束\" tone=\"info\">\n\n<trend labels=\"第1期|第2期|第3期|第4期|第5期|第6期\" values=\"14|18|16|21|24|27\" unit=\"人次\" style=\"line\" />\n\n<stat label=\"累计出勤\" value=\"120\" note=\"人次（六期合计）\" tone=\"good\" />\n<stat label=\"单期均值\" value=\"20\" note=\"人次\" tone=\"good\" />\n<stat label=\"增幅\" value=\"+93%\" note=\"第6期 vs 第1期\" tone=\"good\" />\n\n**三本高分书目**\n\n<item icon=\"star\" title=\"《林间最后的小孩》\" value=\"4.8 分\" sub=\"自然缺失与童年\" />\n<item icon=\"star\" title=\"《看不见的城市》\" value=\"4.6 分\" sub=\"卡尔维诺 城市与记忆\" />\n<item icon=\"star\" title=\"《时间移民》\" value=\"4.5 分\" sub=\"科幻短篇 时间叙事\" />\n\n</card>\n\n<card title=\"下期共读投票\" subtitle=\"三项一起填，提交后统计\" tone=\"info\">\n\n<choice name=\"book\" label=\"下一本共读哪本书\" options=\"海风中失落的血色馈赠|万物皆数|东京八平米\" required />\n\n<choice name=\"slot\" label=\"什么时间\" options=\"周六下午|周日上午\" required />\n\n<input name=\"topic\" label=\"想聊的一句话话题\" placeholder=\"例如：如果我们搬进八平米，会先扔掉什么\" />\n\n<button>先不参加</button>\n<button primary submit>提交投票</button>\n\n</card>\n\n投票收齐以后我可以直接把结果整理成一张汇总卡，需要的话告诉我。"
    },
    {
      "id": "s07-display-interact-hotel",
      "title": "三家民宿对比并直接预订（展示+交互同卡）",
      "user": "帮我把这三家山谷民宿做成一张卡片：上半部分对比价格、评分和特色，下半部分直接让我选一家、填入住日期、入住人数、备注，并放「锁定这家」和「再看看」按钮：\n- 松风小筑：680 元/晚，4.9 分，带私汤和露台，离徒步入口 5 分钟，仅剩 1 间。\n- 溪畔木屋：520 元/晚，4.7 分，临溪安静，含双早，房间充足。\n- 云顶玻璃房：890 元/晚，4.8 分，全景星空，不含早，仅剩 2 间。",
      "reply": "<card title=\"山谷民宿·三家对比\" subtitle=\"选好一家，填上日期就能锁定\" badge=\"3 家可选\" tone=\"info\">\n\n**上半：价格、评分、特色对比**\n\n| 民宿 | 价格/晚 | 评分 | 特色 | 余量 |\n|---|---|---|---|---|\n| 松风小筑 | 680 元 | 4.9 | 私汤+露台，离徒步入口 5 分钟 | <badge tone=\"warning\">仅剩 1 间</badge> |\n| 溪畔木屋 | 520 元 | 4.7 | 临溪安静，含双早 | <badge tone=\"success\">房间充足</badge> |\n| 云顶玻璃房 | 890 元 | 4.8 | 全景星空，不含早 | <badge tone=\"warning\">仅剩 2 间</badge> |\n\n---\n\n**下半：选定并填写**\n\n<choice name=\"选一家\" label=\"选哪家\" options=\"松风小筑|溪畔木屋|云顶玻璃房\" required />\n\n<date name=\"入住日期\" label=\"入住日期\" />\n\n<input name=\"入住人数\" label=\"入住人数\" placeholder=\"如：2 大 1 小\" />\n\n<input name=\"备注\" label=\"备注\" placeholder=\"选填，如到店时间、加床需求\" />\n\n<button primary submit>锁定这家</button>\n<button>再看看</button>\n\n</card>\n\n小提醒：评分最高、离徒步口最近的是松风小筑，但只剩 1 间；定了别家或日期偏晚的话，我可以帮你查还有没有房。选好按下按钮，结果就会回来，我来接手订。"
    },
    {
      "id": "s08-display-interact-vendor",
      "title": "包装厂报价对比并下单（展示+交互同卡）",
      "user": "四家礼盒包装厂的报价出来了，做成一张卡片：先用条形或表格把单价和交期对比清楚，下面直接让我选定供应商、填首批订购数量（默认 500）、勾选是否先寄大货样、放「确认下单」和「重新询价」按钮：\n- 华盛包装：11.8 元/个，交期 10 天，起订 300 个，质量最稳。\n- 恒达彩印：10.4 元/个，交期 14 天，起订 500 个，价格最低。\n- 锦程纸品：12.6 元/个，交期 7 天，起订 200 个，最快交货。\n- 蓝鲸工艺：13.2 元/个，交期 12 天，起订 300 个，烫金工艺最好。",
      "reply": "四家的对比卡做好了：表格把单价、交期、起订量和各家亮点摆在一起，下面选好供应商、填数量就能直接下结论。\n\n<card title=\"礼盒包装厂报价对比\" badge=\"待选定\" tone=\"info\">\n\n| 供应商 | 单价 | 交期 | 起订 | 亮点 |\n|---|---|---|---|---|\n| 恒达彩印 | **10.4 元/个** | 14 天 | 500 个 | 价格最低 |\n| 华盛包装 | 11.8 元/个 | 10 天 | 300 个 | 质量最稳 |\n| 锦程纸品 | 12.6 元/个 | **7 天** | 200 个 | 最快交货 |\n| 蓝鲸工艺 | 13.2 元/个 | 12 天 | 300 个 | 烫金工艺最好 |\n\n单价条形对比（元/个）：\n\n<bars title=\"单价对比\" unit=\"元/个\" sort=\"asc\">\n  <part label=\"恒达彩印\" value=\"10.4\" sub=\"交期 14 天 · 起订 500\" />\n  <part label=\"华盛包装\" value=\"11.8\" sub=\"交期 10 天 · 起订 300\" />\n  <part label=\"锦程纸品\" value=\"12.6\" sub=\"交期 7 天 · 起订 200\" />\n  <part label=\"蓝鲸工艺\" value=\"13.2\" sub=\"交期 12 天 · 起订 300\" />\n</bars>\n\n---\n\n<choice name=\"supplier\" label=\"选定供应商\" options=\"恒达彩印|华盛包装|锦程纸品|蓝鲸工艺\" default=\"恒达彩印\" required />\n\n<input name=\"qty\" label=\"首批订购数量（个）\" type=\"number\" min=\"200\" default=\"500\" required />\n\n<toggle name=\"sample\" label=\"先寄大货样再下产线\" checked />\n\n<button primary submit>确认下单</button>\n<button>重新询价</button>\n\n</card>\n\n提醒一句：默认 500 个正好卡在恒达彩印的起订线上，选别家也都没问题。要「重新询价」的话，告诉我按哪几家、什么条件重询就行。"
    },
    {
      "id": "s09-question-course",
      "title": "木工体验课完整报名表（多种表单控件+按钮）",
      "user": "帮我做一张「周日手工木作托盘体验课」的报名卡片，包含以下表单控件和按钮：\n- 选木料（黑胡桃木 / 白橡木 / 樱桃木，默认黑胡桃木，必填，用小块展示）\n- 多选想体验的工序（手刨修面 / 激光刻字 / 木蜡油涂装 / 砂纸精磨）\n- 报名人数（数字输入，1 到 6 人，默认 1）\n- 预约日期（默认 2026-12-20，必填）和场次时间（默认 14:00）\n- 托盘刻字内容（单行输入）\n- 现场借用围裙与护目镜（开关，默认开启）\n- 按钮：「确认报名」（主按钮、提交校验）、「暂不参加」（次要按钮）、「取消已有预约」（危险按钮）、「查看工坊路线」（打开 https://example.com/woodshop）。",
      "reply": "卡片做好了，字段和按钮都按你说的来：木料用小块（chips）展示、默认黑胡桃木，工序多选，数字 1–6 默认 1，日期时间都带了默认值，「查看工坊路线」是链接按钮、点了不提交。\n\n<card title=\"周日手工木作托盘体验课\" subtitle=\"工坊现场有老师带教，成品托盘当天带走\" badge=\"报名中\" tone=\"info\">\n\n<choice name=\"wood\" label=\"选木料\" options=\"黑胡桃木|白橡木|樱桃木\" default=\"黑胡桃木\" display=\"chips\" required />\n\n<choice name=\"steps\" label=\"想体验的工序（多选）\" options=\"手刨修面|激光刻字|木蜡油涂装|砂纸精磨\" display=\"chips\" />\n\n<input name=\"people\" label=\"报名人数\" type=\"number\" min=\"1\" max=\"6\" default=\"1\" required />\n\n<date name=\"day\" label=\"预约日期\" default=\"2026-12-20\" required />\n\n<time name=\"slot\" label=\"场次时间\" default=\"14:00\" />\n\n<input name=\"engrave\" label=\"托盘刻字内容\" placeholder=\"如：XX & XX · 2026\" />\n\n<toggle name=\"apron\" label=\"现场借用围裙与护目镜\" checked />\n\n<button primary submit>确认报名</button>\n<button>暂不参加</button>\n<button danger>取消已有预约</button>\n<button url=\"https://example.com/woodshop\">查看工坊路线</button>\n\n</card>\n\n选完点「确认报名」，整张卡的内容会回到这里，我接着帮你登记；改主意点「暂不参加」也行。"
    },
    {
      "id": "s10-question-meeting",
      "title": "志愿队月度例会登记（下拉+自定义+日期时间+多行）",
      "user": "做一张社区志愿队月度例会的登记卡片，包含：\n- 所属小组（下拉选择：环保宣传组 / 敬老探访组 / 图书整理组 / 应急支援组 / 活动摄影组 / 物资后勤组，必填）\n- 本次想汇报的议题（选项：活动复盘 / 物资申请 / 新人培训，允许自己写一句）\n- 材料提交截止时间（日期时间选择器）\n- 详细补充说明（多行输入框）\n- 按钮：「提交登记」（主按钮）和「本次请假」（次要按钮）。",
      "reply": "<card title=\"社区志愿队月度例会 · 登记\" subtitle=\"填完点「提交登记」；这次不参加就点「本次请假」\" badge=\"待填写\" tone=\"info\">\n\n<choice name=\"group\" label=\"所属小组\" options=\"环保宣传组|敬老探访组|图书整理组|应急支援组|活动摄影组|物资后勤组\" display=\"dropdown\" placeholder=\"请选择小组\" required />\n\n<choice name=\"topic\" label=\"本次想汇报的议题\" options=\"活动复盘|物资申请|新人培训\" allow-custom placeholder=\"或自己写一句\" required />\n\n<datetime name=\"deadline\" label=\"材料提交截止时间\" required />\n\n<input name=\"note\" label=\"详细补充说明\" type=\"multiline\" placeholder=\"例如：需要几份材料、谁来交、有没有特殊情况\" />\n\n<button primary submit>提交登记</button>\n<button>本次请假</button>\n\n</card>\n\n两点说明：小组和议题都设成了必填，议题在三个预设项之外可以自己写一句；截止时间用了日期时间一体的控件，选完日期还要再选时刻。按下任一按钮后，整张卡的内容会回到对话里，我据此记录或提醒。"
    },
    {
      "id": "s11-quick-choice-lunch",
      "title": "部门聚餐快捷选择（快捷提问）",
      "user": "周五中午团队聚餐，在「老街本帮菜」「川西小馆」「地中海轻食」三家里选一家。做成那种点一下选项就直接选好的快捷提问卡片，不要加额外输入框和按钮。",
      "reply": "",
      "askUser": {
        "title": "周五中午聚餐选哪家？",
        "options": [
          {
            "label": "老街本帮菜"
          },
          {
            "label": "川西小馆"
          },
          {
            "label": "地中海轻食"
          }
        ]
      }
    },
    {
      "id": "s12-quick-choice-theme",
      "title": "社区电影夜选片（快捷提问）",
      "user": "本周六草坪电影夜三部备选：《千与千寻》《海街日记》《疯狂动物城》。做成快捷提问卡片让我点一下就定下来。",
      "reply": "",
      "askUser": {
        "title": "本周六草坪电影夜，看哪部？",
        "options": [
          {
            "label": "千与千寻"
          },
          {
            "label": "海街日记"
          },
          {
            "label": "疯狂动物城"
          }
        ]
      }
    },
    {
      "id": "s13-live-packing",
      "title": "露营装备勾选清单（活卡片）",
      "user": "帮我做一张周末露营的装备准备活卡片，不用提交按钮，方便我边收拾边勾、随时改备注：帐篷与地钉、充气睡垫、卡式炉与气罐、头灯和营地灯、防潮垫、急救包；再加一个多选「额外带的吃的」（手冲咖啡/烤肉食材/水果/棉花糖）和一个备注输入框。",
      "reply": "好，做一张活卡片：装备逐项开关勾选，「额外带的吃的」做成多选，备注框随时改，没有提交按钮，改的值会自动保存。\n\n<card title=\"周末露营装备准备\" subtitle=\"边收拾边勾，随时改备注\">\n<toggle name=\"tent\" label=\"帐篷与地钉\" />\n<toggle name=\"sleeping_pad\" label=\"充气睡垫\" />\n<toggle name=\"stove\" label=\"卡式炉与气罐\" />\n<toggle name=\"lamps\" label=\"头灯和营地灯\" />\n<toggle name=\"groundsheet\" label=\"防潮垫\" />\n<toggle name=\"firstaid\" label=\"急救包\" />\n---\n<choice name=\"food\" label=\"额外带的吃的\" options=\"手冲咖啡|烤肉食材|水果|棉花糖\" multiple allow-custom display=\"chips\" />\n<input name=\"note\" label=\"备注\" type=\"multiline\" placeholder=\"例如：气罐还剩大半，出发前再检查\" />\n</card>\n\n六样装备都列好了，多选里加了「自己写」，临时想带的东西可以直接填。你勾的和写的备注我下次开口时会看得到，到时候可以帮你核对漏了什么。"
    },
    {
      "id": "s14-live-habit",
      "title": "本周居家运动打卡（活卡片）",
      "user": "做一张本周居家运动记录的活卡片（不要提交按钮，我每天随时来改）：开关包括「拉伸 15 分钟」「核心训练 20 分钟」「户外快走 5 公里」「23 点前入睡」，再放一个数字输入框「本周累计运动分钟数」和一个单行输入框「身体状态备注」。",
      "reply": "<card title=\"本周居家运动记录\" subtitle=\"每周随时改，改动会自动保存\">\n<toggle name=\"stretch\" label=\"拉伸 15 分钟\" />\n<toggle name=\"core\" label=\"核心训练 20 分钟\" />\n<toggle name=\"walk\" label=\"户外快走 5 公里\" />\n<toggle name=\"sleep\" label=\"23 点前入睡\" />\n<input name=\"minutes\" label=\"本周累计运动分钟数\" type=\"number\" min=\"0\" placeholder=\"如：150\" />\n<input name=\"note\" label=\"身体状态备注\" placeholder=\"如：膝盖有点酸，状态一般\" />\n</card>\n\n卡片就是上面这张，四个开关、分钟数输入框和备注框都在里面，没有按钮，随时改随时存，我下次开口会看到最新值。"
    },
    {
      "id": "s15-trend-multi-bar",
      "title": "咖啡馆多系列柱状趋势+品类横条占比",
      "user": "把社区咖啡馆近六周的出杯数据和品类构成做成一张卡片：上面用柱状趋势对比白班和晚班两根柱子，下面用分段横条占比看四个品类：\n- 近 6 周出杯（杯）：白班 420 / 455 / 438 / 470 / 492 / 518；晚班 260 / 295 / 310 / 348 / 375 / 412。\n- 本月品类占比（杯）：意式拿铁 1,420（最稳的招牌）、美式与冷萃 980（上午刚需）、手冲单品 540（周末增长快）、无咖啡因茶饮 360（下午茶为主）。",
      "reply": "<card title=\"社区咖啡馆 · 近六周出杯与品类构成\" subtitle=\"上：白班/晚班出杯趋势（柱状）；下：本月品类占比（杯）\" tone=\"info\">\n\n**出杯趋势（杯）**\n\n白班\n<trend labels=\"第1周|第2周|第3周|第4周|第5周|第6周\" values=\"420|455|438|470|492|518\" unit=\"杯\" style=\"bar\" />\n\n晚班\n<trend labels=\"第1周|第2周|第3周|第4周|第5周|第6周\" values=\"260|295|310|348|375|412\" unit=\"杯\" style=\"bar\" />\n\n**本月品类占比（杯）**\n\n<bars unit=\"杯\" sort=\"desc\"><part label=\"意式拿铁\" value=\"1420\" sub=\"招牌，最稳\" /><part label=\"美式与冷萃\" value=\"980\" sub=\"上午刚需\" /><part label=\"手冲单品\" value=\"540\" sub=\"周末增长快\" /><part label=\"无咖啡因茶饮\" value=\"360\" sub=\"下午茶为主\" /></bars>\n</card>\n\n顺带两点：晚班六周涨了 58%，明显比白班（23%）快，增速差在拉大；品类里意式拿铁约占 43%，是绝对主力。需要把周标签换成实际日期、或者把占比换成百分比环形图的话，说一声。"
    },
    {
      "id": "s16-bars-profit-loss",
      "title": "驿站盈亏排行（含负数条形+折叠明细）",
      "user": "把八个社区便民驿站本月的盈亏做成一张卡片：用条形从高到低排（带正负数），下面放一个折叠区块列出亏损站点的具体原因：\n- 盈亏（万元）：东门旗舰站 +18.4、南湖花园站 +12.6、西站换乘站 +9.2、北苑老区站 +4.5、科技园东站 +1.8、滨江新村站 -2.3、城西物流站 -5.6、山脚度假站 -8.1。\n- 亏损原因明细：滨江新村站刚开业 3 周客流未起；城西物流站冷柜维修花掉 4.2 万；山脚度假站淡季工作日几乎无人。",
      "reply": "<card title=\"八个社区便民驿站 · 本月盈亏\" subtitle=\"单位：万元\" badge=\"8 站\">\n<bars unit=\"万元\" sort=\"desc\"><part label=\"东门旗舰站\" value=\"18.4\" /><part label=\"南湖花园站\" value=\"12.6\" /><part label=\"西站换乘站\" value=\"9.2\" /><part label=\"北苑老区站\" value=\"4.5\" /><part label=\"科技园东站\" value=\"1.8\" /><part label=\"滨江新村站\" value=\"-2.3\" /><part label=\"城西物流站\" value=\"-5.6\" /><part label=\"山脚度假站\" value=\"-8.1\" /></bars>\n<details><summary>亏损站点原因明细</summary>\n\n- 滨江新村站（-2.3 万）：刚开业 3 周，客流尚未起来\n- 城西物流站（-5.6 万）：冷柜维修一次性花掉 4.2 万\n- 山脚度假站（-8.1 万）：淡季，工作日几乎无人光顾\n\n</details>\n</card>\n\n说明一下：8 个站里 5 盈 3 亏，亏的最多的是山脚度假站（淡季因素），城西物流站的亏损主要是维修这笔一次性支出，下个月大概率会收窄。需要的话我也可以把 8 个站的完整明细表发给你。"
    },
    {
      "id": "s17-edge-wide-table",
      "title": "边界：7 列宽表格（咖啡机横评）",
      "user": "把这六款家用半自动咖啡机的 7 个维度做成一张卡片里的表格，别删列，我要一次横着对比完：\n列：型号、价格、泵压、水箱容量、内置磨豆、蒸汽奶泡、综合评分。\n- 晨雾 M1：1,899 元、15 Bar、1.8L、无、单孔蒸汽、4.3 分\n- 极光 Pro：3,499 元、15 Bar、2.2L、锥刀 30 档、强力三孔、4.7 分\n- 琥珀 S2：2,599 元、20 Bar、1.5L、无、旋转蒸汽棒、4.4 分\n- 火山 Dual：5,899 元、9 Bar 恒压、2.5L、无、独立双锅炉、4.9 分\n- 轻羽 Mini：1,299 元、15 Bar、1.1L、无、基础打奶泡、4.0 分\n- 橡木 Barista：4,299 元、15 Bar、2.4L、平刀 40 档、温控蒸汽、4.8 分",
      "reply": "<card title=\"六款家用半自动咖啡机横向对比\" badge=\"6 款 × 7 维度\">\n| 型号 | 价格 | 泵压 | 水箱容量 | 内置磨豆 | 蒸汽奶泡 | 综合评分 |\n|---|---|---|---|---|---|---|\n| 晨雾 M1 | 1,899 元 | 15 Bar | 1.8L | 无 | 单孔蒸汽 | 4.3 分 |\n| 极光 Pro | 3,499 元 | 15 Bar | 2.2L | 锥刀 30 档 | 强力三孔 | 4.7 分 |\n| 琥珀 S2 | 2,599 元 | 20 Bar | 1.5L | 无 | 旋转蒸汽棒 | 4.4 分 |\n| 火山 Dual | 5,899 元 | 9 Bar 恒压 | 2.5L | 无 | 独立双锅炉 | 4.9 分 |\n| 轻羽 Mini | 1,299 元 | 15 Bar | 1.1L | 无 | 基础打奶泡 | 4.0 分 |\n| 橡木 Barista | 4,299 元 | 15 Bar | 2.4L | 平刀 40 档 | 温控蒸汽 | 4.8 分 |\n</card>\n\n七个维度都按原样保留了。如果想让我按某个维度排个序（比如性价比或评分），说一声就行。"
    },
    {
      "id": "s18-edge-long-text",
      "title": "边界：超长名称与超长副标题",
      "user": "把下面几个老旧小区微改造项目做成卡片（包含条目列表和预算条形对比），项目名字和说明都按原样保留，不要缩写：\n1. 「城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程」— 预算 42.5 万元，说明：涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天，状态：施工中。\n2. 「滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目」— 预算 36.8 万元，说明：替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛，状态：待验收。\n3. 「东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新」— 预算 28.4 万元，说明：加装微孔木质吸音板 140 平米并更换静音新风机组两套，状态：已完工。\n4. 「南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程」— 预算 19.6 万元，说明：新增 60 个带过载断电保护的充电插口及独立烟感报警，状态：招标中。",
      "reply": "卡片做好了，四个项目按原样保留名称和说明：\n\n<card title=\"老旧小区微改造项目一览\" subtitle=\"4 个项目 · 预算合计 127.3 万元\" badge=\"进度跟踪\" tone=\"info\">\n\n<item icon=\"file\" title=\"城北片区兴华里三期南侧架空线入地与无障碍缓坡综合改造工程\" sub=\"涉及 6 栋多层住宅楼前雨水篦子更换、弱电箱归并及老年扶手安装，预计工期 45 天\" badge=\"施工中\" tone=\"info\" value=\"42.5 万元\" />\n\n<item icon=\"file\" title=\"滨河西路沿线口袋公园夜间低眩光照明与雨水花园透水铺装提升项目\" sub=\"替换老化钠灯 28 盏为太阳能感应草坪灯并增设 3 处下沉式蓄水花坛\" badge=\"待验收\" tone=\"warning\" value=\"36.8 万元\" />\n\n<item icon=\"file\" title=\"东湖社区文化活动中心三楼多功能阶梯教室声学吸音改造与通风更新\" sub=\"加装微孔木质吸音板 140 平米并更换静音新风机组两套\" badge=\"已完工\" tone=\"success\" value=\"28.4 万元\" />\n\n<item icon=\"file\" title=\"南门菜市场北出口非机动车智能充电棚扩建及消防喷淋联动改造工程\" sub=\"新增 60 个带过载断电保护的充电插口及独立烟感报警\" badge=\"招标中\" tone=\"neutral\" value=\"19.6 万元\" />\n\n---\n\n<bars title=\"各项目预算对比\" unit=\"万元\" sort=\"desc\">\n  <part label=\"兴华里三期架空线入地与无障碍缓坡\" value=\"42.5\" sub=\"施工中 · 工期 45 天\" />\n  <part label=\"口袋公园照明与雨水花园提升\" value=\"36.8\" sub=\"待验收\" />\n  <part label=\"阶梯教室声学吸音与通风改造\" value=\"28.4\" sub=\"已完工\" />\n  <part label=\"菜市场充电棚扩建与消防联动\" value=\"19.6\" sub=\"招标中\" />\n</bars>\n\n</card>\n\n条形图里因为空间有限用了短名，上面条目列表的项目名和说明都是原样全文。需要把短名也换成全称、或者按预算排序/改状态，随时说。"
    },
    {
      "id": "s19-edge-many-items",
      "title": "边界：14 项条目与条形排行",
      "user": "社区文化馆这学期有 14 个兴趣社团，帮我把全部 14 个都做成卡片（用条形排报名人数，或者条目列清状态），一个都别省略：\n1. 亲子木工坊 58 人（已满）；2. 手捏陶艺社 52 人（已满）；3. 城市速写团 47 人（余 3 位）；4. 胶片摄影社 44 人（余 6 位）；5. 古琴入门班 39 人（余 1 位）；6. 烘焙甜点社 37 人（已满）；7. 户外徒步队 35 人（余 15 位）；8. 合唱团 33 人（余 7 位）；9. 围棋研究社 29 人（余 11 位）；10. 旧衣改造社 26 人（余 4 位）；11. 观鸟笔记社 24 人（余 6 位）；12. 书法研习班 21 人（余 9 位）；13. 桌游推理社 18 人（余 12 位）；14. 阳台园艺社 15 人（余 15 位）。",
      "reply": "14 个社团一张条形图排好了，从人到少，每个都标了状态：\n\n<card title=\"兴趣社团报名人数\" subtitle=\"共 14 个社团 · 按报名人数排序\" tone=\"info\">\n<bars unit=\"人\" sort=\"desc\"><part label=\"亲子木工坊\" value=\"58\" sub=\"已满\" /><part label=\"手捏陶艺社\" value=\"52\" sub=\"已满\" /><part label=\"城市速写团\" value=\"47\" sub=\"余 3 位\" /><part label=\"胶片摄影社\" value=\"44\" sub=\"余 6 位\" /><part label=\"古琴入门班\" value=\"39\" sub=\"余 1 位\" /><part label=\"烘焙甜点社\" value=\"37\" sub=\"已满\" /><part label=\"户外徒步队\" value=\"35\" sub=\"余 15 位\" /><part label=\"合唱团\" value=\"33\" sub=\"余 7 位\" /><part label=\"围棋研究社\" value=\"29\" sub=\"余 11 位\" /><part label=\"旧衣改造社\" value=\"26\" sub=\"余 4 位\" /><part label=\"观鸟笔记社\" value=\"24\" sub=\"余 6 位\" /><part label=\"书法研习班\" value=\"21\" sub=\"余 9 位\" /><part label=\"桌游推理社\" value=\"18\" sub=\"余 12 位\" /><part label=\"阳台园艺社\" value=\"15\" sub=\"余 15 位\" /></bars>\n<callout tone=\"info\" title=\"一眼看空位\">最缺人的是桌游推理社（余 12）、户外徒步队（余 15）、围棋研究社（余 11）；古琴入门班只剩 1 个空位，快满了。</callout>\n</card>\n\n3 个已满（木工坊、陶艺、烘焙），11 个还有空位。需要的话我可以再按「余位多少」排一版，方便招生时优先推。"
    },
    {
      "id": "s20-edge-many-points",
      "title": "边界：28 天双线密集趋势",
      "user": "把社区健身房 28 天（1日到28日）的两条入场人次曲线做成一张趋势卡片，28 个点全部放进去：\n- 日间时段（07:00-17:00）：42, 48, 45, 51, 55, 78, 72, 44, 49, 53, 50, 58, 82, 76, 46, 52, 54, 57, 61, 88, 80, 49, 55, 59, 62, 66, 91, 85\n- 晚间高峰（17:00-22:00）：86, 92, 95, 89, 104, 68, 62, 90, 96, 101, 94, 112, 74, 66, 94, 102, 108, 99, 118, 78, 70, 98, 106, 115, 110, 124, 82, 75",
      "reply": "<card title=\"社区健身房 28 天入场人次\" subtitle=\"日间 07:00–17:00 与晚间 17:00–22:00 两条曲线\" badge=\"1–28 日\" tone=\"info\">\n<bars unit=\"人次\" sort=\"desc\"><part label=\"晚间日均\" value=\"95\" sub=\"28 天合计 2669\" /><part label=\"日间日均\" value=\"64\" sub=\"28 天合计 1783\" /></bars>\n\n---\n\n**日间时段（07:00-17:00）**\n<trend labels=\"1|2|3|4|5|6|7|8|9|10|11|12|13|14|15|16|17|18|19|20|21|22|23|24|25|26|27|28\" values=\"42|48|45|51|55|78|72|44|49|53|50|58|82|76|46|52|54|57|61|88|80|49|55|59|62|66|91|85\" unit=\"人次\" style=\"line\" />\n\n**晚间高峰（17:00-22:00）**\n<trend labels=\"1|2|3|4|5|6|7|8|9|10|11|12|13|14|15|16|17|18|19|20|21|22|23|24|25|26|27|28\" values=\"86|92|95|89|104|68|62|90|96|101|94|112|74|66|94|102|108|99|118|78|70|98|106|115|110|124|82|75\" unit=\"人次\" style=\"line\" />\n</card>\n\n28 个点两条曲线都放进去了。一眼能看到的：晚间整体高于日间，日均约 95 比 64；每 7 天一组，第 6、7、13、14、20、21、27、28 天是低谷（周末），两条曲线同步。晚间的最高点在第 26 天 124，日间的最高点在第 27 天 91。"
    },
    {
      "id": "s21-edge-columns-details",
      "title": "边界：分栏嵌套关键数字、条目与折叠明细",
      "user": "帮我把两套 90 平米旧房翻新方案做成一张并排分栏对比的卡片，每一栏里都要有关键数字、核心亮点条目，再各放一个折叠区块装分项报价明细：\n- 方案 A「北欧原木风」：总价 16.8 万、工期 55 天。亮点：全屋白橡木地板、开放式岛台、保留原户型采光。折叠报价明细：拆改水电 3.4 万、木作定制 5.8 万、墙面地砖 4.2 万、灯具五金 1.8 万、软装窗帘 1.6 万。\n- 方案 B「现代极简风」：总价 19.4 万、工期 68 天。亮点：微水泥通铺、无主灯磁吸轨道、全屋隐形门与收纳墙。折叠报价明细：拆改水电 3.8 万、微水泥与找平 5.2 万、全屋柜体 6.4 万、智能灯光 2.6 万、软装洁具 1.4 万。",
      "reply": "两套方案做好对比卡片了，直接看：\n\n<card title=\"90㎡ 旧房翻新：两套方案对比\">\n<columns>\n<col>\n\n### 方案 A · 北欧原木风\n\n<stat label=\"总价\" value=\"16.8 万\" tone=\"good\" />\n<stat label=\"工期\" value=\"55 天\" note=\"比 B 快 13 天\" tone=\"good\" />\n\n<item icon=\"star\" title=\"全屋白橡木地板\" sub=\"通铺，温润质感\" />\n<item icon=\"star\" title=\"开放式岛台\" sub=\"餐厨一体\" />\n<item icon=\"star\" title=\"保留原户型采光\" sub=\"不动格局\" />\n\n<details>\n<summary>分项报价明细（合计 16.8 万）</summary>\n\n- 拆改水电：3.4 万\n- 木作定制：5.8 万\n- 墙面地砖：4.2 万\n- 灯具五金：1.8 万\n- 软装窗帘：1.6 万\n\n</details>\n\n</col>\n<col>\n\n### 方案 B · 现代极简风\n\n<stat label=\"总价\" value=\"19.4 万\" note=\"比 A 贵 2.6 万\" />\n<stat label=\"工期\" value=\"68 天\" tone=\"neutral\" />\n\n<item icon=\"star\" title=\"微水泥通铺\" sub=\"无缝整体感\" />\n<item icon=\"star\" title=\"无主灯磁吸轨道\" sub=\"灯光灵活可调\" />\n<item icon=\"star\" title=\"全屋隐形门与收纳墙\" sub=\"收纳最大化\" />\n\n<details>\n<summary>分项报价明细（合计 19.4 万）</summary>\n\n- 拆改水电：3.8 万\n- 微水泥与找平：5.2 万\n- 全屋柜体：6.4 万\n- 智能灯光：2.6 万\n- 软装洁具：1.4 万\n\n</details>\n\n</col>\n</columns>\n\n一句话结论：A 便宜 2.6 万、快 13 天，风格靠材质出效果；B 贵在木作之外的微水泥找平和整墙收纳柜体上，赢在整体感和收纳量。要定了哪套告诉我，我可以接着帮你排付款节点或核报价。\n</card>"
    },
    {
      "id": "s22-open-pet-clinic",
      "title": "开放发挥：两只猫的年度体检与疫苗",
      "user": "下面是我家两只猫今年的体检和花销记录，请你用卡片把这件事做得尽量丰富、好看：\n- 橘座（4 岁公猫）：体重 5.6 kg（近四次：4.9 → 5.1 → 5.4 → 5.6，医生建议控食），血常规正常，牙结石轻度，猫三联已打（有效期至 2027-05），狂犬下月到期。\n- 煤球（2 岁母猫）：体重 3.8 kg（近四次：3.2 → 3.5 → 3.7 → 3.8，标准），各项指标全绿，猫三联和狂犬都刚续完。\n- 今年宠物医院总花销 2,680 元：体检套餐 1,180 元、疫苗与驱虫 640 元、洁牙与护理 520 元、处方粮与益生菌 340 元。\n- 下一步：预约橘座下月的狂犬疫苗和一次口腔复查。",
      "reply": "两只猫都没什么毛病，唯一要盯的是橘座：体重连着四次往上走，医生说控食，加上狂犬下月就到期——那笔预约最好早点定。年度体检和花销我做成了卡片：\n\n<card title=\"两只猫体检小结\" subtitle=\"橘座 4 岁公猫 · 煤球 2 岁母猫\" badge=\"总体健康\" tone=\"success\">\n\n| 项目 | 橘座 | 煤球 |\n| --- | --- | --- |\n| 体重 | 5.6 kg <badge tone=\"warning\">要控食</badge> | 3.8 kg <badge tone=\"success\">标准</badge> |\n| 血常规 | 正常 <badge tone=\"success\">通过</badge> | 全绿 <badge tone=\"success\">通过</badge> |\n| 口腔 | 轻度牙结石 <badge tone=\"info\">已洁牙护理</badge> | 无异常 |\n| 猫三联 | 有效至 2027-05 | 已续 |\n| 狂犬 | <badge tone=\"warning\">下月到期</badge> | 已续 |\n\n</card>\n\n<card title=\"体重走势（四次体检）\" subtitle=\"橘座一路涨了 0.7 kg，煤球稳定长到标准\">\n<trend title=\"体重 / kg\" unit=\"kg\" labels=\"第 1 次|第 2 次|第 3 次|第 4 次\" >\n  <series label=\"橘座（4 岁公）\" values=\"4.9|5.1|5.4|5.6\" />\n  <series label=\"煤球（2 岁母）\" values=\"3.2|3.5|3.7|3.8\" />\n</trend>\n</card>\n\n<card title=\"今年宠物医院花销 2,680 元\">\n<share title=\"各项构成\" unit=\"元\" total-label=\"合计\">\n  <part label=\"体检套餐\" value=\"1180\" sub=\"两只猫的基础检查\" />\n  <part label=\"疫苗与驱虫\" value=\"640\" sub=\"猫三联 + 狂犬 + 驱虫\" />\n  <part label=\"洁牙与护理\" value=\"520\" sub=\"橘座轻度牙结石\" />\n  <part label=\"处方粮与益生菌\" value=\"340\" sub=\"配合控食\" />\n</share>\n体检套餐占了近一半（44%），是最大的一块；日常控食那 340 元是最值的，直接影响橘座体重能不能压回去。\n</card>\n\n<card title=\"下一步：橘座的狂犬 + 口腔复查\">\n<callout tone=\"warning\" title=\"趁疫苗还没断档\">\n狂犬下月到期，和口腔复查可以约同一天做，省一趟；两针之间医生一般也会顺便看牙结石有没有加重。\n</callout>\n<date name=\"visit_date\" label=\"想约的日子\" required />\n<toggle name=\"remind\" label=\"到期前一周提醒我\" checked />\n<button primary submit>记下这个安排</button>\n</card>\n\n你把日期填一下，到期前一周我来喊你。另外要不要给两只猫设个月度称重提醒？体重是这次唯一亮黄灯的地方，记几次就知道控食有没有效果。"
    },
    {
      "id": "s23-open-marathon",
      "title": "开放发挥：半年半马备赛总结与赛前安排",
      "user": "这是我过去 6 个月备战半程马拉松的训练记录和下周日比赛安排，用卡片把这件事做得尽量丰富、好看：\n- 月跑量（公里）：7月 62、8月 84、9月 108、10月 126、11月 142、12月 95（赛前减量）。总计 617 公里，最长单次 18 公里，最佳配速 5'18\"/km。\n- 训练类型占比：有氧慢跑 65%、节奏跑 20%、间歇跑 10%、力量与恢复 5%。\n- 赛前最后一周节点：周二 8 公里轻松跑、周四 5 公里配速体验、周五领参赛包、周六碳水补充与早睡、周日 07:30 鸣枪。\n- 装备还差确认：能量胶带 3 条还是 4 条、比赛鞋穿旧碳板还是新训练鞋。",
      "reply": "卡片做好了，备战全记录和比赛周计划都在里面，最后两个装备问题你可以直接在卡上选。",
      "legacyPage": {
        "title": "半马备战 6 个月总结",
        "summary": "617 公里、最长 18 公里、最佳配速 5'18\"/km——数据、结构和最后一周安排一页看全"
      }
    },
    {
      "id": "s24-open-garden",
      "title": "开放发挥：阳台菜园春季计划",
      "user": "帮我把阳台菜园今年的春季种植计划做成卡片，尽量丰富、好看：\n- 预算 420 元：美植袋与花盆 150 元、营养土与羊粪肥 120 元、种苗与种子 90 元、滴灌配件 60 元。\n- 准备种 5 样：小番茄（已出苗 12 厘米，需搭架）、罗勒（刚发芽，喜光）、薄荷（长势很旺，要单独盆防串根）、迷迭香（越冬成活，控水）、生菜（待播种，周期 35 天）。\n- 目前阳台朝南日照 5 小时，西侧风比较大，番茄架要绑牢。\n- 周末打算采购缺的竹竿、绑带和缓释肥，顺便定一下每天自动滴灌的时间。",
      "reply": "",
      "legacyPage": {
        "title": "阳台菜园 · 春季种植计划",
        "summary": "预算 420 元 · 5 样作物 · 朝南阳台日照 5 小时 · 周末采购与滴灌设置"
      }
    }
  ]
};
