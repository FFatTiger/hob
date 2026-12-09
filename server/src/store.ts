import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  archiveAssistantsDir,
  archiveGroupsDir,
  assistantDir,
  assistantJobsDir,
  assistantTopicFile,
  assistantTopicRouterPath,
  assistantTopicRuleOverridesPath,
  assistantTopicsDir,
  assistantTopicStatePath,
  groupDir,
  groupFilesDir,
  groupsDir,
} from "./config.ts";
import { newId } from "./ids.ts";
import type { GroupHeadInfo, SessionHeadInfo } from "./session-tail.ts";
import { memoryRegistry, type MemoryRegistry } from "./memory/registry.ts";
import { isValidTopicId } from "./place.ts";
import {
  effectiveRules,
  emptyRuleOverrides,
  layerOverrides,
  normalizeRuleOverrides,
  normalizeRules,
  type TopicConfigHost,
} from "./topic-config.ts";
import { readGroupDefaultModel, readGroupMemberModel } from "../../shared/group-models.ts";
import type { Locale } from "../../shared/i18n.ts";
import { t } from "../../shared/i18n.ts";
import type {
  Approval,
  Assistant,
  AssistantTopic,
  CardRecord,
  Delegation,
  Draft,
  EffectiveRule,
  Group,
  GroupItem,
  GroupReplyMode,
  Job,
  ModelPick,
  Place,
  Routine,
  Rule,
  RuleOverrides,
  TopicOverrides,
  WorklogEntry,
  StarredMessage,
  ConversationRef,
} from "../../shared/types.ts";

function cleanRule(rule: Rule): Rule {
  return { id: rule.id, text: rule.text, changedAt: rule.changedAt };
}

function cleanRuleOverrides(overrides: RuleOverrides): RuleOverrides {
  return {
    own: overrides.own.map(cleanRule),
    changed: Object.fromEntries(
      Object.entries(overrides.changed).map(([id, entry]) => [id, { text: entry.text, changedAt: entry.changedAt }]),
    ),
    hidden: { ...overrides.hidden },
  };
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw new Error(`读取 ${path} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

type StoredRecord<T> = T & { _hobRevision?: number };
function withoutRevision<T>(item: StoredRecord<T>): T {
  const { _hobRevision: _revision, ...value } = item;
  return value as T;
}

function withoutRoutineFields(item: StoredRecord<Routine>): Routine {
  const { _hobRevision: _revision, skill: _skill, userWords: _userWords, ...value } = item as StoredRecord<Routine> & { skill?: unknown; userWords?: unknown };
  return value as Routine;
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (error) {
      console.error(`跳过 ${path} 中损坏的记录：`, error);
    }
  }
  return out;
}

export type StoredDelegation = Delegation & {
  pendingResult?: string;
  resultFiles?: string[];
  topics?: Record<string, "pending" | "done" | "failed">;
};
export function publicDelegation(record: StoredDelegation): Delegation {
  const { pendingResult: _pending, resultFiles: _files, topics: _topics, ...visible } = record;
  return visible;
}

export type StoredReactions = Record<string, Record<string, string>>;

export function reactionsList(map: Record<string, string> | undefined): { by: string; emoji: string }[] | undefined {
  if (!map) return undefined;
  const list = Object.entries(map).map(([by, emoji]) => ({ by, emoji }));
  return list.length ? list : undefined;
}

/** 助手的本地状态（不属于前后端契约，存未读位置、单聊表情回应、尾部摘要和进行中标记）。 */
export interface AssistantState {
  readAt?: string;
  reactions?: StoredReactions;
  head?: SessionHeadInfo;
  inFlight?: boolean;
}

/** 群的本地状态：已读到哪条；每个成员上一轮给到时间线的哪一条（assistantId → 条目 id）；表情回应；尾部摘要；进行中成员。 */
export interface GroupState {
  readAt?: string;
  seen?: Record<string, string>;
  reactions?: StoredReactions;
  head?: GroupHeadInfo;
  inFlight?: Record<string, boolean>;
}

/**
 * HOB_HOME 下的全部 JSON / JSONL 数据。文件都小，直接同步读写，写入走临时文件 + rename。
 *
 * v2 布局里任务和审批、定时都跟着所属助手放（assistants/<id>/jobs|approvals.json|routines.json），
 * 进不到目录的地方要知道 jobId 落在哪个助手下面，所以这里维护一份内存索引，启动时扫一遍、
 * 新建任务时登记；不存索引文件，免得和实际目录对不上。
 */
/** 从指定会话（单聊主对话或助手话题）交给群、尚未关闭的话题，供 nowBlock / hasPendingWork / todosBusy 共用。 */
export function openHandedOverTopics(store: { groups?: () => Group[] }, assistantId: string, place?: Place): Group[] {
  if (place?.groupId) return [];
  const topicId = place?.topicId || undefined;
  return (store.groups?.() ?? [])
    .filter(
      (group) =>
        group.parentId !== undefined &&
        !group.closedAt &&
        group.handover?.by === assistantId &&
        (group.handover.fromTopicId || undefined) === topicId,
    )
    .sort((a, b) => (a.handover?.at ?? a.createdAt).localeCompare(b.handover?.at ?? b.createdAt));
}

export class Store {
  /** jobId → 任务目录（含归档助手目录里的） */
  private jobIndex: Map<string, string> | null = null;
  /** status === "pending" 的审批内存索引（首次读取或 saveApproval 时维护，免得 bootstrap 每次扫全部文件） */
  private pendingApprovalMap: Map<string, Approval> | null = null;
  /** 任务保存后的回调，供 JobManager 同步维护内存活动任务表。 */
  onJobChange?: (job: Job) => void;

  constructor(
    readonly home: string,
    private readonly memory: MemoryRegistry = memoryRegistry,
  ) {}

  init(locale?: Locale): void {
    mkdirSync(join(this.home, "assistants"), { recursive: true });
    if (!locale || existsSync(join(this.home, "rules.json"))) return;
    const changedAt = new Date().toISOString();
    const defaults = [
      "删除或覆盖文件、数据和备份之前，先问我。",
      "对外发消息、发邮件、发布内容，或者付费、充值、改计费之前，先问我。",
      "停止或重启别人正在用的服务和设备之前，先问我。",
      "改网络、防火墙、登录方式这类可能让我连不上的设置之前，先问我。",
      "过去的记录是线索不是现状：动手前先核实实际状态。",
      "改配置、改数据前先留好退路（备份或记下原值）；改完用实际效果验证，不只看命令返回。",
      "凭据（密码、密钥、令牌、Cookie）只在用的时候读取，不回显，不写进文件和报告，也不存起来。",
    ];
    this.saveGlobalRules(defaults.map((text) => ({ id: newId("r-"), text: t(text, {}, locale), changedAt })));
  }

  /** Apply the defaults that depend on the first interface language. */
  initializeDefaults(locale: Locale): void {
    if (existsSync(join(this.home, "rules.json"))) return;
    this.init(locale);
    const primary = this.assistant("hob");
    if (primary && ((locale === "en" && primary.duty === "主助手") || (locale === "zh-CN" && primary.duty === "Main assistant"))) {
      this.saveAssistant({ ...primary, duty: t("主助手", {}, locale) });
    }
  }

  /** 启动时先检查系统数据；单条任务和日志记录在各自列表中跳过并记录。 */
  validate(): void {
    this.globalRules();
    for (const file of ["config.json", "settings.json", "secrets.json", "push.json", "seeded.json", "moves.json", "stars.json"]) {
      readJson(join(this.home, "system", file), null);
    }
    for (const path of ["knowledge/entries.json", "knowledge/collections.json", ...this.memory.allConfigFiles()]) readJson(join(this.home, path), null);
    for (const root of [join(this.home, "assistants"), archiveAssistantsDir(this.home)]) {
      if (existsSync(root)) for (const id of readdirSync(root)) {
        for (const name of ["profile.json", "rules.json", "state.json", "approvals.json", "cards.json", "routines.json", "drafts.json", "delegations.json"]) {
          readJson(join(root, id, name), null);
        }
        const topics = join(root, id, "topics");
        if (existsSync(topics)) for (const topic of readdirSync(topics, { withFileTypes: true })) {
          if (!topic.isDirectory()) continue;
          for (const name of ["topic.json", "rule-overrides.json", "state.json"]) readJson(join(topics, topic.name, name), null);
        }
      }
    }
    const archivedGroups = archiveGroupsDir(this.home);
    if (existsSync(archivedGroups)) for (const folder of readdirSync(archivedGroups)) {
      const dir = join(archivedGroups, folder);
      for (const name of ["group.json", "rules.json", "state.json", "cards.json", "routines.json"]) readJson(join(dir, name), null);
      const topics = join(dir, "topics");
      if (existsSync(topics)) for (const topic of readdirSync(topics)) {
        for (const name of ["group.json", "rule-overrides.json", "state.json"]) readJson(join(topics, topic, name), null);
      }
    }
    for (const id of this.groupIds()) {
      for (const name of ["group.json", "rules.json", "rule-overrides.json", "state.json", "cards.json", "routines.json"]) readJson(join(groupDir(this.home, id), name), null);
    }
  }

  stars(): StarredMessage[] {
    const stars = readJson<unknown>(join(this.home, "system", "stars.json"), []);
    if (!Array.isArray(stars)) throw new Error("收藏文件格式无效");
    return stars as StarredMessage[];
  }

  saveStar(star: StarredMessage): StarredMessage {
    const all = this.stars();
    const existing = all.find((item) => item.conversation.kind === star.conversation.kind && item.conversation.id === star.conversation.id && item.itemId === star.itemId);
    if (existing) return existing;
    writeJsonAtomic(join(this.home, "system", "stars.json"), [...all, star]);
    return star;
  }

  deleteStar(conversation: ConversationRef, itemId: string): void {
    const all = this.stars();
    const next = all.filter((item) => item.conversation.kind !== conversation.kind || item.conversation.id !== conversation.id || item.itemId !== itemId);
    if (next.length !== all.length) writeJsonAtomic(join(this.home, "system", "stars.json"), next);
  }

  globalRules(): Rule[] {
    const path = join(this.home, "rules.json");
    const rules = readJson<unknown>(path, []);
    if (!Array.isArray(rules)) throw new Error(`全局规则文件格式无效：${path}`);
    return normalizeRules(rules);
  }

  saveGlobalRules(rules: Rule[]): void {
    writeJsonAtomic(join(this.home, "rules.json"), rules.map(cleanRule));
  }

  // ---------- 助手 ----------
  private assistantDir(id: string): string {
    return assistantDir(this.home, id);
  }

  assistants(): Assistant[] {
    const root = join(this.home, "assistants");
    if (!existsSync(root)) return [];
    const out: Assistant[] = [];
    for (const id of readdirSync(root)) {
      const profile = this.assistant(id);
      if (profile) out.push(profile);
    }
    // 主助手永远在最前：新装时自带的助手和它同一毫秒建出来，按时间排会被目录顺序排到前面
    return out.sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)) || a.createdAt.localeCompare(b.createdAt));
  }

  assistant(id: string): Assistant | undefined {
    const profile = readJson<Assistant | null>(join(this.assistantDir(id), "profile.json"), null);
    if (!profile) return undefined;
    return profile;
  }

  /** 从归档目录查已归档助手的名字，给「对方已经不在了」的提示用。 */
  archivedAssistantName(id: string): string | undefined {
    const root = archiveAssistantsDir(this.home);
    if (!existsSync(root)) return undefined;
    for (const folder of readdirSync(root)) {
      const profile = readJson<{ id?: unknown; name?: unknown }>(join(root, folder, "profile.json"), {});
      if (profile.id === id && typeof profile.name === "string" && profile.name.trim()) return profile.name;
    }
    return undefined;
  }

  saveAssistant(assistant: Assistant): void {
    writeJsonAtomic(join(this.assistantDir(assistant.id), "profile.json"), assistant);
  }

  deleteAssistant(id: string): void {
    rmSync(this.assistantDir(id), { recursive: true, force: true });
    this.jobIndex = null;
    this.pendingApprovalMap = null;
  }

  /**
   * 归档助手：整个助手目录（含自己的任务、定时、审批、文件）移进 archive/assistants/<id>-<时间>/。
   * 同盘 rename，不复制也不删数据。
   */
  archiveAssistant(id: string, name: string, routines: Routine[] = []): string {
    if (routines.length) writeJsonAtomic(join(this.assistantDir(id), "routines.json"), routines);
    const target = join(archiveAssistantsDir(this.home), name);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(this.assistantDir(id), target);
    // 任务跟着搬走了，索引要重建
    this.jobIndex = null;
    this.pendingApprovalMap = null;
    return target;
  }

  state(id: string): AssistantState {
    return readJson<AssistantState>(join(this.assistantDir(id), "state.json"), {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveState(id: string, patch: AssistantState): void {
    writeJsonAtomic(join(this.assistantDir(id), "state.json"), { ...this.state(id), ...patch });
  }

  routerFile(id: string): string {
    return join(this.assistantDir(id), "router.jsonl");
  }

  assistantTopics(aid: string): AssistantTopic[] {
    const root = assistantTopicsDir(this.home, aid);
    if (!existsSync(root)) return [];
    const out: AssistantTopic[] = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const topic = this.assistantTopic(aid, entry.name);
        if (topic) out.push(topic);
      } catch (error) {
        console.error(`跳过损坏的话题目录 ${aid}/${entry.name}：`, error);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  assistantTopic(aid: string, tid: string): AssistantTopic | undefined {
    if (!isValidTopicId(tid)) return undefined;
    const file = assistantTopicFile(this.home, aid, tid);
    const raw = readJson<unknown>(file, null);
    if (raw === null) return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`话题文件格式无效：${file}`);
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.assistantId !== "string" || typeof obj.name !== "string" || typeof obj.createdAt !== "string") {
      throw new Error(`话题文件格式无效：${file}`);
    }
    return raw as AssistantTopic;
  }

  saveAssistantTopic(topic: AssistantTopic): void {
    writeJsonAtomic(assistantTopicFile(this.home, topic.assistantId, topic.id), topic);
  }

  assistantTopicById(tid: string): AssistantTopic | undefined {
    if (!isValidTopicId(tid)) return undefined;
    for (const assistant of this.assistants()) {
      const topic = this.assistantTopic(assistant.id, tid);
      if (topic && topic.assistantId === assistant.id && topic.id === tid) return topic;
    }
    return undefined;
  }

  assistantTopicRouterFile(aid: string, tid: string): string {
    return assistantTopicRouterPath(this.home, aid, tid);
  }

  assistantTopicState(aid: string, tid: string): AssistantState {
    return readJson<AssistantState>(assistantTopicStatePath(this.home, aid, tid), {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveAssistantTopicState(aid: string, tid: string, patch: AssistantState): void {
    writeJsonAtomic(assistantTopicStatePath(this.home, aid, tid), { ...this.assistantTopicState(aid, tid), ...patch });
  }

  rules(id: string): Rule[] {
    return normalizeRules(readJson<unknown>(join(this.assistantDir(id), "rules.json"), []));
  }

  saveRules(id: string, rules: Rule[]): void {
    writeJsonAtomic(join(this.assistantDir(id), "rules.json"), rules.map(cleanRule));
  }

  groupMatches(filter: string, groupId?: string, exact = false): boolean {
    if (filter === "none") return !groupId;
    if (!groupId) return false;
    const target = this.group(filter), actual = this.group(groupId);
    if (!target || !actual) return false;
    if (exact) return target.id === actual.id;
    return (target.parentId ?? target.id) === (actual.parentId ?? actual.id);
  }

  groupParentRules(id: string): Rule[] {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    return normalizeRules(readJson<unknown>(join(groupDir(this.home, group.parentId ?? group.id), "rules.json"), []));
  }

  private parseRuleOverrides(path: string, rawParent: unknown): RuleOverrides {
    const raw = readJson<unknown>(path, null);
    if (raw === null) return emptyRuleOverrides();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`话题规则覆盖文件格式无效：${path}`);
    }
    return normalizeRuleOverrides(raw, rawParent);
  }

  assistantTopicRuleOverrides(aid: string, tid: string): RuleOverrides {
    if (!isValidTopicId(tid)) throw new Error("话题不存在");
    const rawParent = readJson<unknown>(join(this.assistantDir(aid), "rules.json"), []);
    return this.parseRuleOverrides(assistantTopicRuleOverridesPath(this.home, aid, tid), rawParent);
  }

  saveAssistantTopicRuleOverrides(aid: string, tid: string, overrides: RuleOverrides): void {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    writeJsonAtomic(assistantTopicRuleOverridesPath(this.home, aid, tid), cleanRuleOverrides(overrides));
  }

  assistantTopicConfigHost(aid: string, tid: string): TopicConfigHost {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    return {
      parentRules: () => this.rules(aid),
      readOverrides: () => {
        const cur = this.assistantTopic(aid, tid);
        if (!cur || cur.assistantId !== aid || cur.id !== tid) throw new Error("话题不存在");
        return cur.overrides ?? {};
      },
      writeOverrides: (next) => {
        const cur = this.assistantTopic(aid, tid);
        if (!cur || cur.assistantId !== aid || cur.id !== tid) throw new Error("话题不存在");
        const { overrides: _old, ...rest } = cur;
        const cleanOverrides: TopicOverrides = {};
        if (next.models && (next.models.conversation || next.models.work)) {
          cleanOverrides.models = {
            ...(next.models.conversation ? { conversation: next.models.conversation } : {}),
            ...(next.models.work ? { work: next.models.work } : {}),
          };
        }
        const updated: AssistantTopic = {
          ...rest,
          ...(cleanOverrides.models ? { overrides: cleanOverrides } : {}),
        };
        this.saveAssistantTopic(updated);
      },
      readRuleOverrides: () => this.assistantTopicRuleOverrides(aid, tid),
      writeRuleOverrides: (next) => this.saveAssistantTopicRuleOverrides(aid, tid, next),
    };
  }

  topicRules(aid: string, tid: string): EffectiveRule[] {
    const topic = this.assistantTopic(aid, tid);
    if (!topic || topic.assistantId !== aid || topic.id !== tid) throw new Error("话题不存在");
    return effectiveRules(this.rules(aid), this.assistantTopicRuleOverrides(aid, tid));
  }

  groupRuleOverrides(id: string): RuleOverrides {
    const group = this.group(id);
    const rawParent = group
      ? readJson<unknown>(join(groupDir(this.home, group.parentId ?? group.id), "rules.json"), [])
      : [];
    return this.parseRuleOverrides(join(groupDir(this.home, id), "rule-overrides.json"), rawParent);
  }

  saveGroupRuleOverrides(id: string, overrides: RuleOverrides): void {
    const group = this.group(id);
    if (!group?.parentId) throw new Error("话题不存在");
    writeJsonAtomic(join(groupDir(this.home, id), "rule-overrides.json"), cleanRuleOverrides(overrides));
  }

  groupTopicConfigHost(tid: string): TopicConfigHost {
    const own = readJson<Group | null>(join(groupDir(this.home, tid), "group.json"), null);
    if (!own?.parentId) throw new Error("话题不存在");
    const parentId = own.parentId;
    return {
      parentRules: () => this.groupParentRules(parentId),
      readOverrides: () => {
        const cur = readJson<Group | null>(join(groupDir(this.home, tid), "group.json"), null);
        return cur?.overrides ?? {};
      },
      writeOverrides: (next) => {
        const cur = this.group(tid);
        if (!cur) throw new Error("话题不存在");
        this.saveGroup({ ...cur, overrides: next });
      },
      readRuleOverrides: () => this.groupRuleOverrides(tid),
      writeRuleOverrides: (next) => this.saveGroupRuleOverrides(tid, next),
    };
  }

  groupRules(id: string): EffectiveRule[] {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    const parent = this.groupParentRules(group.parentId ?? group.id);
    if (!group.parentId) return parent.map((rule) => ({ ...rule, from: "parent" as const }));
    return effectiveRules(parent, this.groupRuleOverrides(group.id));
  }

  saveGroupRules(id: string, rules: Rule[]): void {
    const group = this.group(id);
    if (!group) throw new Error("群不存在");
    writeJsonAtomic(join(groupDir(this.home, group.parentId ?? group.id), "rules.json"), rules.map(cleanRule));
  }

  worklog(id: string, limit = 30): WorklogEntry[] {
    return readJsonl<WorklogEntry>(join(this.assistantDir(id), "worklog.jsonl")).slice(-limit).reverse();
  }

  addWorklog(id: string, entry: WorklogEntry): void {
    const dir = this.assistantDir(id);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "worklog.jsonl"), `${JSON.stringify(entry)}\n`);
  }

  // ---------- 群 ----------
  /** 群目录名（只认有 group.json 的）。 */
  private groupIds(): string[] {
    const root = groupsDir(this.home);
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((id) => existsSync(join(root, id, "group.json")));
  }

  groups(): Group[] {
    return this.groupIds()
      .flatMap((id) => { const group = this.group(id); return group ? [group] : []; })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * 读一个群。话题带 parentId，读出来时补上所属群的成员、群主和负责什么，
   * 再把话题的 overrides 叠上去；视图另外保留 overrides 原值。旧 workflow 字段保留在文件里但不进入视图。
   */
  group(id: string): Group | undefined {
    const own = readJson<Group | null>(join(groupDir(this.home, id), "group.json"), null);
    if (!own) return undefined;
    if (!own.parentId) return own;
    const parent = readJson<Group | null>(join(groupDir(this.home, own.parentId), "group.json"), null);
    // 所属的群不在了（目录坏了）：当这个话题不存在，别处拿不到缺成员、缺群主的数据
    if (!parent) return undefined;
    const overrides: TopicOverrides = own.overrides ?? (own.replyMode ? { replyMode: own.replyMode } : {});
    const layered = layerOverrides(parent, overrides);
    return {
      id: own.id,
      name: own.name,
      purpose: parent.purpose,
      ownerId: parent.ownerId,
      members: parent.members,
      ...(layered.models ? { models: layered.models } : {}),
      ...(layered.memberModels ? { memberModels: layered.memberModels } : {}),
      ...(layered.replyMode ? { replyMode: layered.replyMode } : {}),
      ...(own.overrides !== undefined ? { overrides: own.overrides } : {}),
      createdAt: own.createdAt,
      parentId: own.parentId,
      ...(own.cwd ? { cwd: own.cwd } : {}),
      ...(own.createdBy ? { createdBy: own.createdBy } : {}),
      ...(own.pinnedAt ? { pinnedAt: own.pinnedAt } : {}),
      ...(own.closedAt ? { closedAt: own.closedAt } : {}),
      ...(own.closeNote ? { closeNote: own.closeNote } : {}),
      ...(own.handover ? { handover: own.handover } : {}),
    };
  }

  /**
   * 存一个群。话题只写自己的字段和 overrides 原值，不把视图上叠好的 replyMode/models/memberModels 固化回去；
   * 写群文件时顺手把 models/memberModels 规整成新形状（models.default / memberModels[*].model）。旧 workflow 若已经存在，原样保留。
   */
  saveGroup(group: Group): void {
    const cleanModels = (raw: unknown): { default?: ModelPick } | undefined => {
      const pick = readGroupDefaultModel(raw);
      return pick ? { default: pick } : undefined;
    };
    const cleanMemberModels = (raw: unknown): Record<string, { model?: ModelPick }> | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const cleaned: Record<string, { model?: ModelPick }> = {};
      for (const [aid, entry] of Object.entries(raw)) {
        const pick = readGroupMemberModel(entry);
        if (pick) cleaned[aid] = { model: pick };
      }
      return Object.keys(cleaned).length ? cleaned : undefined;
    };
    const path = join(groupDir(this.home, group.id), "group.json");
    if (!group.parentId) {
      const out = { ...group };
      const models = cleanModels(out.models);
      if (models) out.models = models;
      else delete out.models;
      const memberModels = cleanMemberModels(out.memberModels);
      if (memberModels) out.memberModels = memberModels;
      else delete out.memberModels;
      writeJsonAtomic(path, out);
      return;
    }
    const existing = readJson<Record<string, unknown> | null>(path, null);
    const legacyReplyMode = existing
      ? existing.replyMode === "owner" || existing.replyMode === "all"
        ? existing.replyMode
        : undefined
      : group.replyMode === "owner" || group.replyMode === "all"
        ? group.replyMode
        : undefined;
    const rawOverrides =
      group.overrides ??
      (existing && Object.prototype.hasOwnProperty.call(existing, "overrides")
        ? (existing.overrides as TopicOverrides)
        : legacyReplyMode
          ? { replyMode: legacyReplyMode }
          : {});
    const overrides: TopicOverrides = {
      ...(rawOverrides.replyMode !== undefined ? { replyMode: rawOverrides.replyMode } : {}),
    };
    const ovModels = cleanModels(rawOverrides.models);
    if (ovModels) overrides.models = ovModels;
    const ovMemberModels = cleanMemberModels(rawOverrides.memberModels);
    if (ovMemberModels) overrides.memberModels = ovMemberModels;
    writeJsonAtomic(path, {
      id: group.id,
      parentId: group.parentId,
      name: group.name,
      overrides,
      createdAt: group.createdAt,
      ...(group.cwd ? { cwd: group.cwd } : {}),
      ...(existing && Object.prototype.hasOwnProperty.call(existing, "workflow") ? { workflow: existing.workflow } : {}),
      ...(group.createdBy ? { createdBy: group.createdBy } : {}),
      ...(group.pinnedAt ? { pinnedAt: group.pinnedAt } : {}),
      ...(group.closedAt ? { closedAt: group.closedAt } : {}),
      ...(group.closeNote ? { closeNote: group.closeNote } : {}),
      ...(group.handover ? { handover: group.handover } : {}),
    });
  }

  /** 老数据里的群话题补一次 overrides（已经有 overrides 键的不再处理）。 */
  migrateTopicOverrides(): void {
    for (const id of this.groupIds()) {
      const path = join(groupDir(this.home, id), "group.json");
      const own = readJson<Record<string, unknown> | null>(path, null);
      if (!own || typeof own.parentId !== "string" || !own.parentId) continue;
      if (Object.prototype.hasOwnProperty.call(own, "overrides")) continue;
      const parent = readJson<Record<string, unknown> | null>(
        join(groupDir(this.home, own.parentId), "group.json"),
        null,
      );
      if (!parent) continue;
      const parentReplyMode = parent.replyMode ?? "owner";
      const overrides: TopicOverrides = {};
      if (own.replyMode !== undefined && own.replyMode !== parentReplyMode) {
        overrides.replyMode = own.replyMode as GroupReplyMode;
      }
      const { replyMode: _removed, ...rest } = own;
      writeJsonAtomic(path, { ...rest, overrides });
    }
  }

  /**
   * 归档群：整个群目录（时间线、成员会话、文件）同盘 rename 进 archive/groups/<gid>-<时间>/，
   * 话题跟着放进去，各自一个目录。
   */
  archiveGroup(id: string, name: string, topics: string[] = []): string {
    const target = join(archiveGroupsDir(this.home), name);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(groupDir(this.home, id), target);
    if (topics.length) {
      const root = join(target, "topics");
      mkdirSync(root, { recursive: true });
      for (const topic of topics) renameSync(groupDir(this.home, topic), join(root, topic));
    }
    return target;
  }

  groupState(id: string): GroupState {
    return readJson<GroupState>(join(groupDir(this.home, id), "state.json"), {});
  }

  /** 只改给出的字段，别的照旧。 */
  saveGroupState(id: string, patch: GroupState): void {
    writeJsonAtomic(join(groupDir(this.home, id), "state.json"), { ...this.groupState(id), ...patch });
  }

  groupTimelineFile(id: string): string {
    return join(groupDir(this.home, id), "timeline.jsonl");
  }

  /** 一个成员在这个群里的会话文件。 */
  groupMemberFile(id: string, assistantId: string): string {
    return join(groupDir(this.home, id), "members", `${assistantId}.jsonl`);
  }

  /** 这个群里所有成员的会话文件。 */
  groupMemberFiles(id: string): { assistantId: string; file: string }[] {
    const root = join(groupDir(this.home, id), "members");
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .map((name) => ({ assistantId: name.slice(0, -".jsonl".length), file: join(root, name) }));
  }

  groupFiles(id: string, kind?: "uploads" | "images"): string {
    return groupFilesDir(this.home, id, kind);
  }

  /**
   * 群的时间线：追加写，同 id 后写的覆盖前面的（条目更新），顺序按第一次出现的先后。
   */
  groupItems(id: string): GroupItem[] {
    const items = new Map<string, GroupItem>();
    for (const line of readJsonl<GroupItem>(this.groupTimelineFile(id))) {
      if (typeof line?.id !== "string" || !line.id) continue;
      items.set(line.id, line);
    }
    return [...items.values()];
  }

  appendGroupItem(id: string, item: GroupItem): void {
    const file = this.groupTimelineFile(id);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(item)}\n`);
  }

  // ---------- 定时和审批：跟着所属助手 ----------
  /** 每个助手目录下的一份记录文件（含归档目录里的），有就给路径。 */
  private recordFiles(name: string, archived: boolean): string[] {
    const out: string[] = [];
    const live = join(this.home, "assistants");
    if (existsSync(live)) {
      for (const id of readdirSync(live)) {
        const file = join(live, id, name);
        if (existsSync(file)) out.push(file);
      }
    }
    if (!archived) return out;
    const root = archiveAssistantsDir(this.home);
    if (existsSync(root)) {
      for (const folder of readdirSync(root)) {
        const file = join(root, folder, name);
        if (existsSync(file)) out.push(file);
      }
    }
    return out;
  }

  /** 写这个助手的记录文件：助手归档了就跟到归档目录，不然就地建。 */
  private ownerFile(assistantId: string, name: string): string {
    const live = this.assistantDir(assistantId);
    if (existsSync(join(live, "profile.json"))) return join(live, name);
    const root = archiveAssistantsDir(this.home);
    if (existsSync(root)) {
      for (const folder of readdirSync(root)) {
        const dir = join(root, folder);
        const profile = readJson<{ id?: unknown }>(join(dir, "profile.json"), {});
        if (profile.id === assistantId) return join(dir, name);
      }
    }
    return join(live, name);
  }

  routines(): Routine[] {
    const files = [...this.recordFiles("routines.json", false), ...this.groupIds().flatMap((id) => {
      const group = this.group(id);
      return group && !group.parentId ? [join(groupDir(this.home, id), "routines.json")] : [];
    })];
    const found = new Map<string, { item: StoredRecord<Routine>; modified: bigint }>();
    for (const file of files) for (const item of readJson<StoredRecord<Routine>[]>(file, [])) {
      const modified = statSync(file, { bigint: true }).mtimeNs;
      const old = found.get(item.id);
      if (!old || (item._hobRevision ?? 0) > (old.item._hobRevision ?? 0) || ((item._hobRevision ?? 0) === (old.item._hobRevision ?? 0) && modified > old.modified)) found.set(item.id, { item, modified });
    }
    return [...found.values()].map(({ item }) => withoutRoutineFields(item));
  }

  routine(id: string): Routine | undefined {
    return this.routines().find((r) => r.id === id);
  }

  saveRoutine(routine: Routine): void {
    const group = routine.groupId ? this.group(routine.groupId) : undefined;
    if (routine.groupId && !group) throw new Error("群不存在");
    const target = group ? join(groupDir(this.home, group.parentId ?? group.id), "routines.json") : this.ownerFile(routine.assistantId, "routines.json");
    const files = [...new Set([target, ...this.recordFiles("routines.json", true), ...this.groupIds().map((id) => join(groupDir(this.home, id), "routines.json"))])];
    const records = files.map((file) => ({ file, list: readJson<StoredRecord<Routine>[]>(file, []) }));
    const revision = 1 + Math.max(0, ...records.flatMap(({ list }) => list.filter((item) => item.id === routine.id).map((item) => item._hobRevision ?? 0)));
    const list = records.find(({ file }) => file === target)!.list.filter((r) => r.id !== routine.id);
    const clean = routine as Routine & { skill?: unknown; userWords?: unknown };
    const { skill: _skill, userWords: _userWords, ...withoutRemovedFields } = clean;
    list.push({ ...withoutRemovedFields, _hobRevision: revision });
    writeJsonAtomic(target, list);
    for (const { file, list: old } of records) {
      if (file === target) continue;
      const next = old.filter((r) => r.id !== routine.id);
      if (next.length !== old.length) writeJsonAtomic(file, next);
    }
  }

  /** 只从还在的助手里拿掉；归档目录里那份是历史，留着。 */
  deleteRoutine(id: string): void {
    for (const file of [...this.recordFiles("routines.json", false), ...this.groupIds().map((gid) => join(groupDir(this.home, gid), "routines.json"))]) {
      const list = readJson<Routine[]>(file, []);
      const next = list.filter((r) => r.id !== id);
      if (next.length !== list.length) writeJsonAtomic(file, next);
    }
  }

  // ---------- 通用卡片 ----------
  private cardFiles(): string[] {
    const assistants = this.recordFiles("cards.json", true);
    const groups = this.groupIds().map((id) => join(groupDir(this.home, id), "cards.json"));
    return [...new Set([...assistants, ...groups])];
  }

  private cardOwnerFile(card: CardRecord): string {
    if (card.groupId && this.group(card.groupId)) return join(groupDir(this.home, card.groupId), "cards.json");
    return this.ownerFile(card.owner.assistantId, "cards.json");
  }

  cards(): CardRecord[] {
    const found = new Map<string, { item: StoredRecord<CardRecord>; modified: bigint }>();
    for (const file of this.cardFiles()) for (const item of readJson<StoredRecord<CardRecord>[]>(file, [])) {
      if (!item || typeof item.id !== "string") continue;
      const modified = statSync(file, { bigint: true }).mtimeNs;
      const old = found.get(item.id);
      if (!old || (item._hobRevision ?? 0) > (old.item._hobRevision ?? 0) || ((item._hobRevision ?? 0) === (old.item._hobRevision ?? 0) && modified > old.modified)) found.set(item.id, { item, modified });
    }
    return [...found.values()].map(({ item }) => withoutRevision(item));
  }

  card(id: string): CardRecord | undefined {
    return this.cards().find((item) => item.id === id);
  }

  saveCard(card: CardRecord): void {
    const target = this.cardOwnerFile(card);
    const files = [...new Set([...this.cardFiles(), target])];
    const records = files.map((file) => ({ file, list: readJson<StoredRecord<CardRecord>[]>(file, []) }));
    const revision = 1 + Math.max(0, ...records.flatMap(({ list }) => list.filter((item) => item.id === card.id).map((item) => item._hobRevision ?? 0)));
    const owner = records.find(({ file }) => file === target)!;
    const list = owner.list.filter((item) => item.id !== card.id);
    list.push({ ...card, _hobRevision: revision });
    writeJsonAtomic(target, list);
    for (const { file, list: old } of records) {
      if (file === target) continue;
      const next = old.filter((item) => item.id !== card.id);
      if (next.length !== old.length) writeJsonAtomic(file, next);
    }
  }

  // ---------- 审批 ----------
  approvals(): Approval[] {
    const found = new Map<string, { item: StoredRecord<Approval>; modified: bigint }>();
    for (const file of this.recordFiles("approvals.json", true)) for (const item of readJson<StoredRecord<Approval>[]>(file, [])) {
      const modified = statSync(file, { bigint: true }).mtimeNs;
      const old = found.get(item.id);
      if (!old || (item._hobRevision ?? 0) > (old.item._hobRevision ?? 0) || ((item._hobRevision ?? 0) === (old.item._hobRevision ?? 0) && modified > old.modified)) found.set(item.id, { item, modified });
    }
    return [...found.values()].map(({ item }) => withoutRevision(item));
  }

  pendingApprovals(): Approval[] {
    if (!this.pendingApprovalMap) {
      const next = new Map<string, Approval>();
      for (const approval of this.approvals()) {
        if (approval.status === "pending") next.set(approval.id, approval);
      }
      this.pendingApprovalMap = next;
    }
    return [...this.pendingApprovalMap.values()];
  }

  approval(id: string): Approval | undefined {
    return this.approvals().find((a) => a.id === id);
  }

  saveApproval(approval: Approval): void {
    const target = this.ownerFile(approval.assistantId, "approvals.json");
    const files = [...new Set([target, ...this.recordFiles("approvals.json", true)])];
    const records = files.map((file) => ({ file, list: readJson<StoredRecord<Approval>[]>(file, []) }));
    const revision = 1 + Math.max(0, ...records.flatMap(({ list }) => list.filter((item) => item.id === approval.id).map((item) => item._hobRevision ?? 0)));
    const list = records.find(({ file }) => file === target)!.list.filter((a) => a.id !== approval.id);
    list.push({ ...approval, _hobRevision: revision });
    writeJsonAtomic(target, list);
    if (this.pendingApprovalMap) {
      if (approval.status === "pending") this.pendingApprovalMap.set(approval.id, approval);
      else this.pendingApprovalMap.delete(approval.id);
    }
    for (const { file, list: old } of records) {
      if (file === target) continue;
      const next = old.filter((a) => a.id !== approval.id);
      if (next.length !== old.length) writeJsonAtomic(file, next);
    }
  }

  // ---------- 委派 ----------
  private hobFile(name: string): string {
    return join(this.assistantDir("hob"), name);
  }

  internalDelegations(): StoredDelegation[] {
    return readJson<StoredDelegation[]>(this.hobFile("delegations.json"), []);
  }

  delegations(): Delegation[] {
    return this.internalDelegations().map(publicDelegation);
  }

  delegation(id: string): Delegation | undefined {
    return this.delegations().find((item) => item.id === id);
  }

  internalDelegation(id: string): StoredDelegation | undefined {
    return this.internalDelegations().find((item) => item.id === id);
  }

  saveDelegation(delegation: StoredDelegation): void {
    const all = this.internalDelegations().filter((item) => item.id !== delegation.id);
    all.push(delegation);
    writeJsonAtomic(this.hobFile("delegations.json"), all);
  }

  // ---------- 草稿 ----------
  drafts(): Draft[] {
    return readJson<Draft[]>(this.hobFile("drafts.json"), []);
  }

  draft(id: string): Draft | undefined {
    return this.drafts().find((d) => d.id === id);
  }

  saveDraft(draft: Draft): void {
    const all = this.drafts().filter((d) => d.id !== draft.id);
    all.push(draft);
    writeJsonAtomic(this.hobFile("drafts.json"), all);
  }

  // ---------- 任务 ----------
  /** 所有任务目录的根：在的助手和归档的助手都算。 */
  private jobRoots(): string[] {
    const out: string[] = [];
    const live = join(this.home, "assistants");
    if (existsSync(live)) for (const id of readdirSync(live)) out.push(assistantJobsDir(this.home, id));
    const archived = archiveAssistantsDir(this.home);
    if (existsSync(archived)) for (const folder of readdirSync(archived)) out.push(join(archived, folder, "jobs"));
    return out.filter((dir) => existsSync(dir));
  }

  private rebuildJobIndex(): Map<string, string> {
    const index = new Map<string, string>();
    for (const root of this.jobRoots()) {
      for (const id of readdirSync(root).sort()) {
        const dir = join(root, id);
        if (existsSync(join(dir, "job.json"))) index.set(id, dir);
      }
    }
    this.jobIndex = index;
    return index;
  }

  private findJobDir(id: string): string | undefined {
    const hit = (this.jobIndex ?? this.rebuildJobIndex()).get(id);
    if (hit) return hit;
    return this.rebuildJobIndex().get(id);
  }

  jobDir(id: string): string {
    return this.findJobDir(id) ?? join(this.home, "assistants", "hob", "jobs", id);
  }

  jobs(): Job[] {
    const out: Job[] = [];
    for (const dir of this.rebuildJobIndex().values()) {
      try {
        const job = readJson<Job | null>(join(dir, "job.json"), null);
        if (job) out.push(job);
      } catch (error) {
        console.error(error);
      }
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  job(id: string): Job | undefined {
    const dir = this.findJobDir(id);
    return dir ? readJson<Job | null>(join(dir, "job.json"), null) ?? undefined : undefined;
  }

  saveJob(job: Job): void {
    const dir = this.findJobDir(job.id) ?? join(assistantJobsDir(this.home, job.assistantId), job.id);
    writeJsonAtomic(join(dir, "job.json"), job);
    this.jobIndex ??= new Map();
    this.jobIndex.set(job.id, dir);
    this.onJobChange?.(job);
  }

  writeReport(jobId: string, text: string): string {
    const path = join(this.jobDir(jobId), "report.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  workerFile(jobId: string): string {
    return join(this.jobDir(jobId), "worker.jsonl");
  }

  /** 任务过程里超长输出的全文：落在任务目录下，页面按路径去拉。 */
  writeStepOutput(jobId: string, stepId: string, text: string): string {
    const safe = stepId.replace(/[^A-Za-z0-9._-]/g, "_");
    const path = join(this.jobDir(jobId), "steps", `${safe}.txt`);
    if (existsSync(path)) return path;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  }

  /** 只返回任务工作目录路径，不创建目录（列文件、清理扫描用）。 */
  workDirPath(jobId: string, assistantId = "hob"): string {
    return join(this.findJobDir(jobId) ?? join(assistantJobsDir(this.home, assistantId), jobId), "work");
  }

  /**
   * 本机任务的默认工作目录：产出文件只能落在这里。
   * 建任务时 job.json 还没写，任务目录还找不到，用 assistantId 定归属（不然会落到主助手名下）。
   */
  workDir(jobId: string, assistantId = "hob"): string {
    const path = this.workDirPath(jobId, assistantId);
    mkdirSync(path, { recursive: true });
    return path;
  }

  /** 旧群补充说明归档；助手和草稿的说明保留。 */
  migrateInstructions(): void {
    const archive = (path: string): void => {
      const record = readJson<Record<string, unknown> | null>(path, null);
      if (!record || !Object.prototype.hasOwnProperty.call(record, "instructions")) return;
      const instructions = record.instructions;
      const { instructions: _instructions, ...rest } = record;
      if (typeof instructions === "string" && instructions.trim()) {
        const archived = join(dirname(path), "instructions.archived.md");
        if (!existsSync(archived)) writeFileSync(archived, instructions);
      }
      writeJsonAtomic(path, rest);
    };
    const groupRoots = [groupsDir(this.home), archiveGroupsDir(this.home)];
    for (const root of groupRoots) {
      if (!existsSync(root)) continue;
      for (const folder of readdirSync(root)) {
        const dir = join(root, folder);
        archive(join(dir, "group.json"));
        const topics = join(dir, "topics");
        if (!existsSync(topics)) continue;
        for (const topic of readdirSync(topics)) archive(join(topics, topic, "group.json"));
      }
    }
    const draftPath = this.hobFile("drafts.json");
    const drafts = readJson<Record<string, unknown>[]>(draftPath, []);
    if (drafts.some((draft) => draft.instructions !== undefined && typeof draft.instructions !== "string")) {
      writeJsonAtomic(draftPath, drafts.map((draft) => {
        if (draft.instructions === undefined || typeof draft.instructions === "string") return draft;
        const { instructions: _instructions, ...rest } = draft;
        return rest;
      }));
    }
  }


  /** 从已创建的草稿补全旧助手的详细职责，不覆盖已有值。 */
  migrateAssistantDuties(): void {
    const drafts = this.drafts();
    for (const assistant of this.assistants()) {
      if (assistant.dutyLong !== undefined) continue;
      const draft = drafts.find((item) => item.status === "created" && item.createdAssistantId === assistant.id && item.dutyLong);
      if (draft) this.saveAssistant({ ...assistant, dutyLong: draft.dutyLong });
    }
  }

  // ---------- 首次启动 ----------
  ensurePrimary(): Assistant {
    const existing = this.assistant("hob");
    if (existing) return existing;
    const hob: Assistant = {
      id: "hob",
      name: "Hob",
      duty: "主助手",
      sprite: "hob",
      primary: true,
      pinned: true,
      hidden: false,
      notify: true,
      createdAt: new Date().toISOString(),
    };
    this.saveAssistant(hob);
    return hob;
  }
}
