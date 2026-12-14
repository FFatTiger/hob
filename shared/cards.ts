/** Hob-specific card record types extending the generic card schema from simple-intelligent-ui. */
import type { CardState } from "../packages/simple-intelligent-ui/src/index.ts";

export type {
  Card,
  CardActionDescriptor,
  CardActionRequest,
  CardActionResult,
  CardBadge,
  CardBadgeTone,
  CardBadgeValue,
  CardBarItem,
  CardBars,
  CardBarsSort,
  CardBehavior,
  CardButton,
  CardButtonType,
  CardCallout,
  CardCalloutTone,
  CardChecker,
  CardCollapsiblePanel,
  CardColumn,
  CardColumnSet,
  CardConfirm,
  CardDatePicker,
  CardDateTimePicker,
  CardDiv,
  CardElement,
  CardElementBase,
  CardFeedback,
  CardForm,
  CardHeader,
  CardHr,
  CardImg,
  CardInlineSource,
  CardInput,
  CardInputType,
  CardInteractiveContainer,
  CardItem,
  CardMarkdown,
  CardMultiSelectStatic,
  CardOverflow,
  CardOverflowOption,
  CardProgress,
  CardProgressStep,
  CardProgressStepStatus,
  CardSelectOption,
  CardSelectStatic,
  CardShare,
  CardShareItem,
  CardShareStyle,
  CardStat,
  CardStatTone,
  CardState,
  CardTable,
  CardTableColumn,
  CardText,
  CardTextWithBadges,
  CardTimePicker,
  CardTimeline,
  CardTimelineEvent,
  CardTrend,
  CardTrendPoint,
  CardTrendSeries,
  CardTrendStyle,
  CardValidationError,
  CardValidationMode,
  CardValidationResult,
  CardValuesRequest,
  ValidatedCard,
} from "../packages/simple-intelligent-ui/src/index.ts";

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

/** 卡片答案已保存、等待确认进入目标助手会话的待投递事件。 */
export interface CardPendingDelivery {
  id: string;
  text: string;
  createdAt: string;
}

export interface CardRecord extends CardState {
  id: string;
  owner: CardOwner;
  /** 插件卡的回调目标，只在服务端使用，不展示给模型。 */
  plugin?: { service: string; callbackTool?: string; pluginName: string; elicitation?: true };
  /** 密钥填写卡（request_secret）：用户输入直接写进服务端凭据，不进入对话。 */
  secret?: { area: string; field: string; label: string };
  groupId?: string;
  topicId?: string;
  /** 答案已保存但尚未确认进入目标会话的待投递事件（确认送达后由服务端清掉）。 */
  pendingDelivery?: CardPendingDelivery;
  createdAt: string;
}
