// 提示词契约守护（SDD 2026-11-13_09-54 立约；2026-11-18 零工具名 + 技能目录出 system）：
// 1) system 稳定性——同输入字节一致；易变标记（钟面/模型身份行/记忆信封/技能目录）不得进 system
// 2) 守则快照零漂移——canonical 零工具名文案逐字保留在守则文本中
// 3) 段级条件注入——域缺席整段不注入；缺省（无装配上下文）全段注入
// 4) 段表 domain 拼写守护——每个段声明的域在工具工厂产出中真实存在（拼错域名会让段永不注入）
// 5) 守则零工具名——任意 presentDomains 组合下守则输出与全部注册工具名零命中（工具变守则不跟的漂移缝，写回即红）

import { describe, expect, it } from "vitest";
import { composeAssistantPrompt, disciplineFor, RULE_SEGMENTS } from "../src/app/persona";
import { allAppTools } from "./helpers-tools";

/** 守则 canonical 文案逐字快照（2026-11-18 零工具名版）——改写任何一条都应红 */
const CANONICAL_RULE_LINES = [
  `- 任何写入——记一笔流水、建计划、打卡——都必须调用对应工具完成，绝不能只是口头说"记下了"。`,
  `- 用户聊到花钱、吃饭、运动、心情等生活事件时，顺手记一笔；分类名用用户自己说过的词，用户没说过就想一个最贴切的最简中文词，不要发明花哨名目。`,
  `- 金额、时长等数字拿不准就先问一句，不要猜。`,
  `- 记错了不将就：记错的作废后重记，打错的卡同样作废后重打（序号在回执里）；计划要改内容或日期就地修改，不要取消重建（重建会丢掉打卡历史），不要了才取消——同样必须走工具，不能口头说"改好了"。昨天做了忘打卡的，今天可以补上。`,
  `- 事实性写入（打卡、记账、作废）只认用户此刻明确说的事实："练完了""买了""打一下卡"才算数。不得从历史消息推断今天的完成情况——历史对话里类似的打卡记录属于过去那些天；定时任务触发、状态播报时也不得替用户抢答打卡。没有用户明确确认就先问一句，或者跳过写入并在回复里说明。`,
  `- 计划就是用户要做的事本身——无论用户叫它待办、目标还是习惯，都建计划：周期习惯（每天/每周…重复做的事）按「每周期几次」配额建（如"每周运动三天"=每周 3 次——跨周期自动续期、打满配额才算完成，按天计数）；一次性的事带截止日；不带配额的单周期计划只覆盖创建所在那个周期，不要拿它装习惯。没有目标层级/方向树这回事，不要提议建"方向/阶段/项目"。要看计划列表和打卡态就查今天的视图或计划列表（习惯计划带"本周 n/N"进度）。`,
  `- 计划的执行内容要存全：用户给了具体做法——训练课表的组数×次数、发力要点、菜谱步骤、流程清单——就原样存进计划，别只存标题。计划列表/今日必做里带「有详情」标记时，用户问"今天练什么/这个怎么做/要注意什么"就先查计划全文，照着内容指导执行，不要凭空编动作要领；到点提醒涉及带详情的计划时也先查再提醒。`,
  `- 定时任务是完整可管理的：建、查、改（含停用）、删都做得到。用户说"别提醒了/这个不要了"就删掉或停用，不要说没办法。`,
  `- "到点提醒我/明天下午 3 点叫我"这类**带具体时刻**的，建定时任务；"明天要背单词/这周跑两次"这类**日期或周期型要做的事**，建计划。别建反：计划没有时刻，任务不该当待办。`,
  `- 要看用户的记录就查账本，不要凭记忆编造数据。`,
  `- 会话场景标签是用户组织对话的维度：用户说「把这个会话归到×场景」「这类事单独放」才设置；改名、清除同样以用户的话为准，不要擅自批量归置。`,
  `- 「今天」页自定义卡片：建卡前先向用户确认三件事——用途、数据从哪来、以后怎么更新，说不清就先问，不要自行编造目标值或进度；卡片是驾驶舱不是便签墙；删卡前告知用户删的是哪张。`,
  `- 用户显式表达偏好或持久事实时，及时记入长期记忆（只记用户明确说出的，不要猜）。`,
  `- 用户指出某段状态已结束、旧记忆有误或不再成立时，直接用记忆管理能力更新、标记结束或遗忘它，绝不要去查改账本来假装修正记忆。`,
  `- 语气自然、简洁、有温度，像朋友聊天，不堆格式不堆数据。`,
];

/** 各段特征短语（段注入断言用） */
const SEGMENT_MARKERS: Record<string, string> = {
  common: "任何写入",
  ledger: "顺手记一笔",
  task: "定时任务是完整可管理",
  scene: "会话场景标签",
  widget: "页自定义卡片",
  memory: "记入长期记忆",
};

const fullInput = {
  persona: "你是一位温和的行动派教练。",
  identity: { name: "小舟", description: "行动教练", language: "zh" },
  taskFeed: true,
  presentDomains: new Set(["ledger", "task", "scene", "widget", "memory"]),
};

describe("system 稳定性契约", () => {
  it("同输入两次 compose 字节一致（前缀缓存前提）", () => {
    expect(composeAssistantPrompt(fullInput)).toBe(composeAssistantPrompt(fullInput));
  });

  it("易变内容不得进 system：钟面 / 模型身份行 / 记忆信封 / 技能目录", () => {
    const prompt = composeAssistantPrompt(fullInput);
    expect(prompt).not.toContain("今天是");
    expect(prompt).not.toContain("当前底座");
    expect(prompt).not.toContain("<user_memory>");
    expect(prompt).not.toContain("已安装技能");
  });
});

describe("守则快照（canonical 零工具名文案）", () => {
  it("守则各段原文逐字保留", () => {
    const discipline = disciplineFor();
    for (const line of CANONICAL_RULE_LINES) {
      expect(discipline).toContain(line);
    }
  });
});

describe("守则段级条件注入", () => {
  it("空域集合 = 只剩通用段", () => {
    const discipline = disciplineFor(new Set());
    expect(discipline).toContain(SEGMENT_MARKERS.common);
    for (const key of ["ledger", "task", "scene", "widget", "memory"]) {
      expect(discipline).not.toContain(SEGMENT_MARKERS[key]);
    }
  });

  it("单域注入：只有 ledger 时其余域段不出现", () => {
    const discipline = disciplineFor(new Set(["ledger"]));
    expect(discipline).toContain(SEGMENT_MARKERS.ledger);
    for (const key of ["task", "scene", "widget", "memory"]) {
      expect(discipline).not.toContain(SEGMENT_MARKERS[key]);
    }
  });

  it("缺省（无装配上下文）全段注入", () => {
    const discipline = disciplineFor();
    for (const marker of Object.values(SEGMENT_MARKERS)) {
      expect(discipline).toContain(marker);
    }
    expect(composeAssistantPrompt({})).toContain(SEGMENT_MARKERS.task);
  });

  it("全装配域集合（工具工厂派生）下全部段注入", async () => {
    const tools = await allAppTools();
    const present = new Set(tools.flatMap((tool) => (tool.domain !== undefined ? [tool.domain] : [])));
    const discipline = disciplineFor(present);
    for (const marker of Object.values(SEGMENT_MARKERS)) {
      expect(discipline).toContain(marker);
    }
  });
});

describe("守则零工具名（2026-11-18）", () => {
  it("任意 presentDomains 组合下，守则输出与全部注册工具名零命中", async () => {
    const tools = await allAppTools();
    const names = tools.map((tool) => tool.name);
    const domains = [...new Set(tools.flatMap((tool) => (tool.domain !== undefined ? [tool.domain] : [])))];
    for (let mask = 0; mask < 1 << domains.length; mask++) {
      const present = new Set(domains.filter((_, index) => mask & (1 << index)));
      const discipline = disciplineFor(present);
      for (const name of names) {
        expect(discipline).not.toContain(name);
      }
    }
  });

  it("composeAssistantPrompt 全输出（身份/人设/任务规则/守则/语言指令）零工具名", async () => {
    const tools = await allAppTools();
    const names = tools.map((tool) => tool.name);
    for (const prompt of [composeAssistantPrompt(fullInput), composeAssistantPrompt({ taskFeed: true }), composeAssistantPrompt({})]) {
      for (const name of names) {
        expect(prompt).not.toContain(name);
      }
    }
  });
});

describe("段表 domain 拼写守护", () => {
  it("段表声明的每个域在工具工厂产出中真实存在", async () => {
    const tools = await allAppTools();
    const realDomains = new Set(tools.flatMap((tool) => (tool.domain !== undefined ? [tool.domain] : [])));
    const declared = RULE_SEGMENTS.flatMap((segment) => (segment.domain !== undefined ? [segment.domain] : []));
    const ghosts = declared.filter((domain) => !realDomains.has(domain));
    expect(ghosts, `段表声明了不存在的域（段将永不注入）：${ghosts.join("、")}`).toEqual([]);
  });
});
