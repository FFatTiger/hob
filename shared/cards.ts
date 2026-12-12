/** Hob card JSON 2.0 subset shared by the server and web client. */

export type CardText = string | { tag: "plain_text" | "lark_md"; content: string };
export type CardButtonType = "primary_filled" | "default" | "danger" | "text";
export type CardInputType = "text" | "multiline_text" | "password" | "number";
export type CardBadgeTone = "success" | "active" | "warning" | "danger" | "neutral";
export type CardStatTone = "good" | "bad" | "neutral";
export type CardCalloutTone = "info" | "warning" | "danger";
export type CardProgressStepStatus = "done" | "current" | "todo";
export type CardShareStyle = "ring" | "bar";
export type CardTrendStyle = "line" | "bar";
export type CardBarsSort = "asc" | "desc";
export type CardBehavior =
  | { type: "callback"; value?: Record<string, unknown> }
  | { type: "open_url"; default_url: string };

export interface CardConfirm {
  title: CardText;
  text: CardText;
}

export interface CardElementBase {
  tag: string;
  element_id?: string;
}

export interface CardMarkdown extends CardElementBase {
  tag: "markdown";
  content: CardText;
}

export interface CardDiv extends CardElementBase {
  tag: "div";
  text: CardText;
  /** Hob 扩展：file / doc 画成文件行，check 画成结果行（勾 + 灰字）。 */
  icon?: "file" | "doc" | "check";
}

export interface CardHr extends CardElementBase {
  tag: "hr";
}

export interface CardImg extends CardElementBase {
  tag: "img";
  src: string;
  alt: CardText;
}

export interface CardTableColumn {
  name: string;
  display_name: CardText;
}

export interface CardTable extends CardElementBase {
  tag: "table";
  columns: CardTableColumn[];
  rows: Record<string, unknown>[];
}

export interface CardForm extends CardElementBase {
  tag: "form";
  name: string;
  elements: CardElement[];
}

export interface CardColumn {
  weight: number;
  elements: CardElement[];
}

export interface CardColumnSet extends CardElementBase {
  tag: "column_set";
  columns: CardColumn[];
  background_style?: string;
}

export interface CardCollapsiblePanel extends CardElementBase {
  tag: "collapsible_panel";
  header: { title: CardText | { content: CardText } };
  expanded?: boolean;
  elements: CardElement[];
}

export interface CardInteractiveContainer extends CardElementBase {
  tag: "interactive_container";
  elements: CardElement[];
  background_style?: string;
  behaviors?: CardBehavior[];
}

export interface CardInput extends CardElementBase {
  tag: "input";
  name?: string;
  label?: CardText;
  /** Hob 扩展：字段标签下方的小号灰字说明（如多问题提问卡里的 why）。 */
  hint?: CardText;
  placeholder?: CardText;
  default_value?: string | number;
  required?: boolean;
  max_length?: number;
  min_length?: number;
  min?: number;
  max?: number;
  input_type?: CardInputType;
  generate?: boolean;
}

export interface CardSelectOption {
  text: CardText;
  value: string;
  /** 建记录时由服务端分配的稳定动作标识（快捷提问用）。 */
  action_id?: string;
}

export interface CardSelectStatic extends CardElementBase {
  tag: "select_static";
  name?: string;
  label?: CardText;
  /** Hob 扩展：字段标签下方的小号灰字说明。 */
  hint?: CardText;
  options: CardSelectOption[];
  initial_option?: string;
  placeholder?: CardText;
  required?: boolean;
  /** Hob 扩展：画成下拉还是圆角小块；不写时选项不超过 5 个全部摆出来，超过才用下拉。 */
  display?: "dropdown" | "chips";
  /** Hob 扩展：允许不选预设项、改为自己写一句（提问卡用）。 */
  allow_custom?: boolean;
  custom_placeholder?: CardText;
  /** 快捷提问开启 allow_custom 时，自定义项的稳定动作标识。 */
  custom_action_id?: string;
}

export interface CardMultiSelectStatic extends CardElementBase {
  tag: "multi_select_static";
  name?: string;
  label?: CardText;
  hint?: CardText;
  options: CardSelectOption[];
  initial_options?: string[];
  placeholder?: CardText;
  required?: boolean;
}

export interface CardDatePicker extends CardElementBase {
  tag: "date_picker";
  name?: string;
  label?: CardText;
  hint?: CardText;
  placeholder?: CardText;
  initial_date?: string;
  required?: boolean;
}

export interface CardTimePicker extends CardElementBase {
  tag: "picker_time";
  name?: string;
  label?: CardText;
  hint?: CardText;
  placeholder?: CardText;
  initial_time?: string;
  required?: boolean;
}

export interface CardDateTimePicker extends CardElementBase {
  tag: "picker_datetime";
  name?: string;
  label?: CardText;
  hint?: CardText;
  initial_datetime?: string;
  required?: boolean;
}

export interface CardChecker extends CardElementBase {
  tag: "checker";
  name?: string;
  label?: CardText;
  text: CardText;
  checked?: boolean;
}

export interface CardButton extends CardElementBase {
  tag: "button";
  text: CardText;
  type?: CardButtonType;
  form_action_type?: "submit" | "reset";
  behaviors?: CardBehavior[];
  confirm?: CardConfirm;
  /** 链接按钮写了无效地址（如缺协议）：保留链接意图，只显示成不能点的文字，不当作回话动作。 */
  invalid_url?: string;
  /** 建记录时由服务端分配的稳定动作标识。 */
  action_id?: string;
}

export interface CardOverflowOption {
  text: CardText;
  value: string;
}

export interface CardOverflow extends CardElementBase {
  tag: "overflow";
  name?: string;
  label?: CardText;
  options: CardOverflowOption[];
}

export interface CardBadgeValue {
  text: CardText;
  tone?: CardBadgeTone;
}

export interface CardBadge extends CardElementBase {
  tag: "badge";
  text: CardText;
  tone?: CardBadgeTone;
}

/** Hob 扩展：表格单元格里文字和徽标混写（`5.6 kg <badge tone="warning">建议控食</badge>`），按写的先后排。 */
export interface CardTextWithBadges {
  tag: "text_with_badges";
  parts: Array<string | CardBadge>;
}

export interface CardStat extends CardElementBase {
  tag: "stat";
  label: CardText;
  value: CardText;
  unit?: CardText;
  note?: CardText;
  tone?: CardStatTone;
  /** Hob 扩展：近几期的数，数字下面画一条小走势线（少于 3 个点不画）。 */
  trend?: number[];
}

export interface CardItem extends CardElementBase {
  tag: "item";
  title: CardText;
  description?: CardText;
  icon?: string;
  thumb?: string;
  badge?: CardBadgeValue;
  value?: CardText;
  button?: CardButton;
  behaviors?: CardBehavior[];
}

export interface CardProgressStep {
  label: CardText;
  status: CardProgressStepStatus;
}

export interface CardProgress extends CardElementBase {
  tag: "progress";
  label?: CardText;
  steps?: CardProgressStep[];
  current?: number;
  total?: number;
  unit?: CardText;
}

export interface CardCallout extends CardElementBase {
  tag: "callout";
  tone?: CardCalloutTone;
  title?: CardText;
  content: CardText;
}

export interface CardShareItem {
  label: CardText;
  value: number;
  /** 模型写的原始数值文本（如 "90"、"60%"），原样显示 */
  raw_value?: string;
  note?: CardText;
}

export interface CardShare extends CardElementBase {
  tag: "share";
  title?: CardText;
  unit?: CardText;
  total_label?: CardText;
  style?: CardShareStyle;
  items: CardShareItem[];
}

export interface CardTrendPoint {
  label: CardText;
  value: number | null;
  /** 模型写的原始数值文本（如 "21.5"、"22℃"），原样显示 */
  raw_value?: string;
}

export interface CardTrendSeries {
  label?: CardText;
  points: CardTrendPoint[];
}

export interface CardTrend extends CardElementBase {
  tag: "trend";
  title?: CardText;
  unit?: CardText;
  style?: CardTrendStyle;
  series: CardTrendSeries[];
}

export interface CardBarItem {
  label: CardText;
  value: number;
  /** 模型写的原始数值文本（如 "128"、"-12"、"32%"），原样显示 */
  raw_value?: string;
  note?: CardText;
}

export interface CardBars extends CardElementBase {
  tag: "bars";
  title?: CardText;
  unit?: CardText;
  /** 按数值大小排序；不写时保持模型写的顺序 */
  sort?: CardBarsSort;
  items: CardBarItem[];
}

export interface CardTimelineEvent {
  time: CardText;
  title: CardText;
  note?: CardText;
  tone?: CardBadgeTone;
}

export interface CardTimeline extends CardElementBase {
  tag: "timeline";
  title?: CardText;
  events: CardTimelineEvent[];
}

export type CardElement =
  | CardMarkdown
  | CardDiv
  | CardHr
  | CardImg
  | CardTable
  | CardForm
  | CardColumnSet
  | CardCollapsiblePanel
  | CardInteractiveContainer
  | CardInput
  | CardSelectStatic
  | CardMultiSelectStatic
  | CardDatePicker
  | CardTimePicker
  | CardDateTimePicker
  | CardChecker
  | CardButton
  | CardOverflow
  | CardBadge
  | CardStat
  | CardItem
  | CardProgress
  | CardCallout
  | CardShare
  | CardTrend
  | CardBars
  | CardTimeline;

export interface CardHeader {
  title: CardText | { content: CardText };
  subtitle?: CardText | { content: CardText };
  badge?: CardBadgeValue;
}

export interface Card {
  schema?: "2.0";
  config?: { summary?: { content: CardText }; callback_tool?: string };
  header?: CardHeader;
  body: { elements: CardElement[] };
}

export type CardValidationMode = "assistant" | "plugin";

export interface ValidatedCard {
  card: Card;
  title: string;
  interactive: boolean;
  componentCount: number;
  unsupportedCount: number;
}

export interface CardValidationError {
  error: string;
  path?: string;
}

export type CardValidationResult =
  | { ok: true; value: ValidatedCard }
  | { ok: false; error: CardValidationError };

export interface CardOwnerAssistant {
  type: "assistant";
  assistantId: string;
}

export interface CardOwnerPlugin {
  type: "plugin";
  pluginId: string;
  assistantId: string;
}

export type CardOwner = CardOwnerAssistant | CardOwnerPlugin;

/** 回复正文里建出的卡片记录的来源定位：核对页面解析出来的卡和记录是不是同一张，对不上就只读。 */
export interface CardInlineSource {
  /** 来源助手消息的条目 id（单聊 a-N、群聊 g-N） */
  itemId: string;
  /** 这张卡在该条回复里的卡片序号（从 0 开始） */
  cardIndex: number;
  /** 这张卡在回复里的原文摘要 */
  digest: string;
}

/** 建记录时为卡片上每个按钮或快捷提问选项分配的稳定动作描述。 */
export interface CardActionDescriptor {
  id: string;
  kind: "button" | "choice";
  /** 按钮或选项的可见文字。 */
  label: string;
  /** 按钮声明的 action 名（如有）。 */
  actionName?: string;
  /** 所属 item 的标题（按钮挂在条目上时）。 */
  itemTitle?: string;
  /** 按钮是否声明了 submit（提交前校验必填与范围）。 */
  submit?: boolean;
  /** 快捷提问的字段名。 */
  fieldName?: string;
  /** 快捷提问的选项值（自定义项为 "__custom__"）。 */
  optionValue?: string;
  /** 按钮声明的 element_id（如有）。 */
  elementId?: string;
}

/** 卡片答案已保存、等待确认进入目标助手会话的待投递事件。 */
export interface CardPendingDelivery {
  id: string;
  text: string;
  createdAt: string;
}

export interface CardRecord {
  id: string;
  owner: CardOwner;
  /** 插件卡的回调目标，只在服务端使用，不展示给模型。 */
  plugin?: { service: string; callbackTool?: string; pluginName: string; elicitation?: true };
  /** 密钥填写卡（request_secret）：用户输入直接写进服务端凭据，不进入对话。 */
  secret?: { area: string; field: string; label: string };
  /** 回复正文里建出的卡片来源定位（消息 id、位置、原文摘要）；旧记录可能没有。 */
  source?: CardInlineSource;
  groupId?: string;
  topicId?: string;
  card: Card;
  /** 建记录时由服务端生成的合法动作列表（旧记录可能没有）。 */
  actions?: CardActionDescriptor[];
  /** 单调递增的版本号：每发生一次用户可见的状态或字段改动加 1（旧记录可能没有）。 */
  version?: number;
  status: "open" | "done";
  /** 助手卡片的当前字段值（用户改字段时随时保存，刷新和跨设备同步都读它）。 */
  values?: Record<string, unknown>;
  /** 卡片字段值最后一次被用户修改的时间。 */
  valuesUpdatedAt?: string;
  /** 每个字段最后一次被用户修改的时间（用于判断哪些字段自助手上一轮以后被改过）。 */
  valuesEditedAt?: Record<string, string>;
  /** 助手最近一次在对话里看到字段改动的时间（发给模型后推进，保证每次改动只告诉一次）。 */
  valuesSeenAt?: string;
  result?: CardActionResult;
  /** 答案已保存但尚未确认进入目标会话的待投递事件（确认送达后由服务端清掉）。 */
  pendingDelivery?: CardPendingDelivery;
  feedback?: CardFeedback;
  /** 插件回调进行中时由服务端设置，其他页面据此暂时禁用操作。 */
  processing?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface CardActionResult {
  action: Record<string, unknown>;
  /** 触发动作的稳定标识（旧记录可能没有）。 */
  actionId?: string;
  buttonText?: string;
  /** 触发按钮所属的条目标题（如有）。 */
  itemTitle?: string;
  /** 触发按钮声明的动作名（如有）。 */
  actionName?: string;
  fields?: Record<string, unknown>;
  /** 控件原始值（如选项 value、自定义输入）；旧数据没有时回退用 fields 匹配。 */
  values?: Record<string, unknown>;
}

export interface CardActionRequest {
  action: Record<string, unknown>;
  /** 触发按钮或快捷选项的稳定标识。 */
  action_id?: string;
  /** 客户端提交时所看到的卡片版本号，用于防止覆盖其他设备的较新改动。 */
  version?: number;
  /** 发起请求的页面实例标识，用于区分本页在途保存与其他设备的改动。 */
  clientId?: string;
  form_value?: Record<string, unknown>;
  button_text?: string;
}

export interface CardValuesRequest {
  values: Record<string, unknown>;
  /** 发起请求的页面实例标识。 */
  clientId?: string;
}

export interface CardFeedback {
  toast?: { type: "info" | "success" | "error" | "warning"; content: string };
  errors?: Record<string, string>;
  unavailable?: string;
}
