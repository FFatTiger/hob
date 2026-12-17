export {
  applyCompactionPolicyToSettings,
  computeCompactionSettings,
  computeCompactionThreshold,
  computeEffectiveInputWindow,
  computeTailBudget,
  computeTailSoftCeiling,
  DEFAULT_COMPACTION_IDLE_TIMEOUT_MS,
  DEFAULT_COMPACTION_TOTAL_TIMEOUT_MS,
  DEFAULT_MIN_TAIL_USER_MESSAGES,
  DEFAULT_THRESHOLD_RATIO,
  MAX_TRIGGER_RATIO,
  MIN_CONTEXT_FLOOR,
  shouldTriggerCompaction,
  SMALL_WINDOW_BOUNDARY,
  SMALL_WINDOW_MIN_RATIO,
  TAIL_MAX_CONTEXT_FRACTION,
  TAIL_MAX_THRESHOLD_FRACTION,
  TAIL_MAX_TOKENS,
  TAIL_MIN_TOKENS,
  TAIL_SOFT_CEILING_MULTIPLIER,
  TAIL_WINDOW_RATIO,
  type CompactionModelLimits,
  type CompactionPolicyOptions,
  type ResolvedCompactionPolicy,
} from "./policy.ts";

export {
  estimateSummaryTokens,
  findPendingToolRoundStart,
  findTailCutPoint,
  isRealUserEntry,
  prepareHobCompaction,
  type CompactionPreparation,
  type HobCompactionPreparation,
  type TailCutOptions,
} from "./tail.ts";

export {
  CIRCUIT_BREAKER_COOLDOWN_MS,
  COMPACTION_BREAKER_ENTRY_TYPE,
  CompactionGuard,
  createCompactionExtension,
  DEFAULT_MAX_ATTEMPTS_PER_TURN,
  DEFAULT_PRE_COMPACT_HOOK_TIMEOUT_MS,
  getRealInputTokens,
  MAX_INEFFECTIVE_COMPACTIONS,
  MIN_PROGRESS_REDUCTION_RATIO,
  modelKeyOf,
  runCompactWithTimeout,
  STRUCTURAL_NO_OP_BACKOFF_MS,
  type CompactionExtensionDeps,
  type CompactionFailureInfo,
  type CompactionGateDecision,
  type CompactionGuardOptions,
  type CompactionGuardSnapshot,
  type CompactionPreHookPayload,
  type CompactionReason,
  type RunCompactWithTimeoutOutcome,
  type RunCompactWithTimeoutParams,
} from "./guard.ts";

export {
  formatSpillTrailer,
  PRUNED_TOOL_PREFIX,
  SPILL_PREVIEW_CHARS,
  spillFilePath,
} from "./prune-summary.ts";

export {
  ContextPruneController,
  planContextPrune,
  type ContextPruneOptions,
  type PruneDecision,
  type PrunePlanOptions,
  type PrunePlanResult,
  type PrunePlanStats,
} from "./prune.ts";

export {
  buildOriginalToolOutputMap,
  createReadToolOutputTool,
  READ_TOOL_OUTPUT_TOOL_NAME,
  resolveOriginalToolResult,
  type ListedToolCall,
  type OriginalToolOutput,
} from "./tool-output.ts";

export {
  ANCHOR_CATEGORY_LIMITS,
  ANCHOR_INDEX_HEADING,
  ANCHOR_INDEX_MAX_CHARS,
  collectRecoverableToolCalls,
  extractAnchorIndex,
  formatAnchorIndexSection,
  formatRecoverableToolsSection,
  formatRecoveryNoteSection,
  RECOVERABLE_TOOLS_HEADING,
  RECOVERABLE_TOOLS_MAX_CHARS,
  RECOVERABLE_TOOLS_MAX_ITEMS,
  RECOVERY_NOTE_HEADING,
  type AnchorIndexData,
  type CompactionRecoveryTools,
  type RecoverableToolList,
} from "./anchors.ts";

export {
  buildFallbackCompactionResult,
  classifyCompactOutcome,
  detectInvalidModelSummary,
  extractCompactionAnchors,
  FALLBACK_MAX_ACTIONS,
  FALLBACK_MAX_ERRORS,
  FALLBACK_MAX_USER_REQUESTS,
  FALLBACK_PREVIOUS_SUMMARY_MAX_CHARS,
  FALLBACK_SUMMARY_BANNER,
  FALLBACK_SUMMARY_MAX_CHARS,
  isTransientProviderError,
  stripCompactionFileTags,
  tagModelCompactionResult,
  type BuildFallbackOptions,
  type CompactionDirectAbortReason,
  type CompactionFailureDecision,
  type CompactionFallbackReason,
  type CompactOutcomeLike,
  type ExtractCompactionAnchorsOptions,
  type ExtractedCompactionAnchors,
  type HobCompactionMeta,
} from "./fallback.ts";

export {
  appendCompactionRecord,
  appendCompactionVerification,
  compactionLogPath,
  createCompactionRecordId,
  type CompactionEffectiveness,
  type CompactionRecord,
  type CompactionRecordFailureKind,
  type CompactionRecordOutcome,
  type CompactionSummaryKind,
  type CompactionVerificationUpdate,
} from "./record.ts";

export {
  briefCompactionError,
  compactionStartActivityLabel,
  decideCompactionNotice,
  type CompactionNoticeInput,
} from "./notice.ts";
