import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  api2,
  api3,
  apiCockpit,
  apiExperiments,
  apiW,
  type ChecklistPayloadLoose,
  type CockpitExtrasLoose,
  type CockpitHabitStripLoose,
  type ExperimentViewLoose,
  type FeedPayloadLoose,
  type HabitGridComputedLoose,
  type MetricComputedLoose,
  type MetricPayloadLoose,
  type NotePayloadLoose,
  type ProgressPayloadLoose,
  type TodayPlanView,
  type TodayView,
  type TopItemLoose,
  type WidgetLoose,
} from "../api";
import { catColor } from "../catcolor";
import { daysUntil } from "../days";
import { CheckSolidIcon } from "../icons";
import { Markdown } from "../markdown";

function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const SCOPE_LABEL: Record<string, string> = {
  day: "今天",
  week: "本周",
  month: "本月",
  year: "今年",
  ndays: "最近N天",
  deadline: "截止",
};

const TOP_KIND_LABEL: Record<TopItemLoose["kind"], string> = {
  overdue: "逾期",
  dueToday: "今日截止",
  today: "今日",
};

/** 本地日期串（习惯打卡"今天是否已计入"的判断，2026-09-30 习惯化） */
function localYmd(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 计划行（2026-09-29 提取为组件以承载行内交互）：打卡/撤销 + 编辑（标题/due，planId 稳定）+ 周期补卡（date ≤ 今天） */
function PlanRow({
  plan,
  viewDate,
  strip,
  onChanged,
}: {
  plan: TodayPlanView;
  viewDate: string;
  strip?: CockpitHabitStripLoose;
  onChanged: () => void | Promise<void>;
}) {
  const state = plan.state ?? (plan.done ? "done" : "todo");
  const daysTo = plan.due !== undefined ? daysUntil(plan.due, viewDate) : null;
  // 撤销降级（评审 2026-09-29 簇 A）：无 seq（旧服务端）时完成态不可交互，不给"可取消"的假象——与计划页 MilestoneRow 同规
  const undoable = plan.done && (plan.doneSeqs ?? []).length > 0;
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState(plan.title);
  const [dueDraft, setDueDraft] = useState(plan.due ?? "");
  // 执行内容（2026-10-17）：编辑稿 + 展开态；保存时没动就不传（三态：不传=保持，空串=清除，非空=设置）
  const [detailsDraft, setDetailsDraft] = useState(plan.details ?? "");
  const [showDetails, setShowDetails] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const [backfillDate, setBackfillDate] = useState("");
  const [busy, setBusy] = useState(false);
  // 打卡即显（2026-10-01）：点击先乐观翻转到 done，请求+刷新落地前 toggling 锁吃掉二击——
  // 慢网下旧行为要等「打卡往返 + today 整页重拉」才变样，用户以为没点上再点一次就会误发撤销/重复打卡
  const [toggling, setToggling] = useState(false);
  const [optimisticDone, setOptimisticDone] = useState<boolean | null>(null);
  const done = optimisticDone ?? plan.done; // 显示口径（勾选圈/划线/徽标全走它）；点击分支判断仍用 plan.done 真值
  const canBackfill = plan.scope !== "deadline" && !done;
  // 习惯计划（2026-09-30 习惯化）：进度芯片 + 按天计数（week/month/year）的同日二击防护
  const habit = plan.timesPerPeriod !== undefined;
  const progressText = habit ? `${SCOPE_LABEL[plan.scope] ?? "本期"} ${plan.periodCount ?? 0}/${plan.timesPerPeriod}` : null;

  const stateLabel =
    done
      ? "已完成"
      : state === "overdue"
        ? daysTo !== null && daysTo < 0
          ? `已过期 ${-daysTo} 天`
          : "已过期"
        : state === "dueToday"
          ? "今天截止"
          : state === "doing"
            ? "进行中"
            : state === "upcoming"
              ? daysTo === 1
                ? "明天"
                : daysTo !== null && daysTo > 1 && daysTo <= 30
                  ? `${daysTo} 天后`
                  : (plan.due ?? "未开始")
              : "待做";
  const stateCls = done ? "text-ink3" : state === "overdue" ? "text-warm" : state === "dueToday" ? "text-accent" : "text-ink3";
  const skip = async () => {
    if (plan.seq === undefined || !window.confirm(`跳过「${plan.title}」？= 作废这条计划（留痕可审计）。`)) return;
    try {
      await api.voidRecord(plan.seq);
    } catch (e) {
      window.alert(String((e as Error).message));
    }
    onChanged();
  };
  const save = async () => {
    if (titleDraft.trim() === "") {
      window.alert("标题不能为空");
      return;
    }
    setBusy(true);
    try {
      // due 只对 deadline 型生效（周期/习惯计划没有截止日概念，mergePlanUpdate 本就不收）——非 deadline 不带该键
      const detailsChanged = detailsDraft.trim() !== (plan.details ?? "");
      await api.updatePlan(plan.planId, {
        title: titleDraft.trim(),
        ...(plan.scope === "deadline" && dueDraft !== "" ? { due: dueDraft } : {}),
        ...(detailsChanged ? { details: detailsDraft.trim() } : {}),
      });
      setEditing(false);
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
    onChanged();
  };
  const backfill = async () => {
    if (backfillDate === "") {
      window.alert("先选补卡日期");
      return;
    }
    setBusy(true);
    try {
      await api.checkin(plan.planId, true, backfillDate);
      setBackfilling(false);
      setBackfillDate("");
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
    onChanged();
  };

  const field = "min-w-0 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent";
  if (editing) {
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <input className={`${field} min-w-40 flex-1`} value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} placeholder="标题" />
          {plan.scope === "deadline" && (
            <input className={field} type="date" value={dueDraft} onChange={(e) => setDueDraft(e.target.value)} title="修改截止日" aria-label="截止日" />
          )}
          <button className="rounded bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50" disabled={busy} onClick={() => void save()}>
            保存
          </button>
          <button
            className="text-xs text-ink3 transition hover:text-ink"
            onClick={() => {
              setEditing(false);
              setTitleDraft(plan.title);
              setDueDraft(plan.due ?? "");
              setDetailsDraft(plan.details ?? "");
            }}
          >
            取消
          </button>
        </div>
        <textarea
          className={`${field} mt-2 w-full resize-y text-[13px] leading-relaxed`}
          rows={5}
          maxLength={8000}
          value={detailsDraft}
          onChange={(e) => setDetailsDraft(e.target.value)}
          placeholder="执行内容（可选，≤8000 字）：组数×次数 / 动作要点 / 步骤——AI 会按它指导执行。清空保存 = 删除"
          aria-label="执行内容"
        />
      </div>
    );
  }
  if (backfilling) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-surface px-4 py-3">
        <span className="text-sm text-ink2">补卡（{plan.title}）：</span>
        <input className={field} type="date" value={backfillDate} max={viewDate} onChange={(e) => setBackfillDate(e.target.value)} />
        <button className="rounded bg-accent2 px-3 py-1.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50" disabled={busy} onClick={() => void backfill()}>
          记为当天已做
        </button>
        <button className="text-xs text-ink3 transition hover:text-ink" onClick={() => setBackfilling(false)}>
          取消
        </button>
      </div>
    );
  }
  return (
    <>
    <div
      className={`flex w-full items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-left transition ${
        undoable || !done ? "cursor-pointer hover:bg-surface2/60" : "opacity-90"
      }`}
      onClick={async () => {
        if (toggling || (plan.done && !undoable)) return; // 请求在途的二击 = 在旧数据上误发撤销/重复打卡，直接忽略
        setToggling(true);
        try {
          if (plan.done) {
            setOptimisticDone(false);
            // 撤销 = 作废打卡（deadline=全部存活 done 打卡；周期/习惯=今日打卡），追加 done:false 对两者都无效
            for (const seq of plan.doneSeqs!) await api.voidRecord(seq);
          } else if (habit && plan.scope !== "day" && plan.checkinTs !== undefined) {
            // 按天计数的习惯（每周/月/年 N 天）今天已计入：第二击 = 撤销今天的卡（不新增一天）——confirm 弹窗即反馈，不乐观翻转
            const seqs = (plan.checkins ?? []).filter((c) => localYmd(c.at) === viewDate).map((c) => c.seq);
            if (seqs.length === 0 || !window.confirm(`今天这一卡已经算进${progressText}了。撤销今天的打卡吗？`)) return;
            for (const seq of seqs) await api.voidRecord(seq);
          } else {
            setOptimisticDone(true);
            await api.checkin(plan.planId, true);
          }
          await onChanged(); // 等新数据落地再解锁：解锁时组件已持有新 props，后续点击才落在真状态上
        } catch (e) {
          window.alert(String((e as Error).message));
          await onChanged(); // 撤销是逐条作废的循环，可能部分成功——失败也重拉一次对齐服务器真相
        } finally {
          setOptimisticDone(null);
          setToggling(false);
        }
      }}
      title={
        done
          ? undoable
            ? "点击撤销打卡（作废该打卡记录，历史留痕）"
            : "已完成"
          : habit && plan.scope !== "day" && plan.checkinTs !== undefined
            ? `今天已计入 ${progressText}——点击可撤销今天的卡（按天计数）`
            : "点击打卡（逾期项 = 现在补做）"
      }
    >
      {done ? (
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent2 text-white">
          <CheckSolidIcon className="h-3.5 w-3.5" />
        </span>
      ) : (
        <span className="h-5 w-5 shrink-0 rounded-full border-2 border-line" />
      )}
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-[15px] ${done ? "text-ink3 line-through" : "text-ink"}`}>{plan.title}</span>
        {strip && (
          <span className="mt-1 flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1" title="近 7 天打卡记录">
              {strip.days.map((d) => (
                <span
                  key={d.date}
                  title={`${d.date}：${d.done ? "已达标" : d.count > 0 ? `打卡 ${d.count}` : d.scheduled ? "未打" : "非执行日"}`}
                  className={`h-2 w-2 rounded-full ${
                    d.done
                      ? "bg-accent"
                      : d.count > 0
                        ? "bg-accent/45"
                        : d.scheduled
                          ? "bg-surface2 ring-1 ring-line"
                          : "bg-transparent ring-1 ring-dashed ring-line"
                  }`}
                />
              ))}
            </span>
            {strip.currentStreak > 0 && (
              <span className="num text-[10px] font-medium text-accent">
                连 {strip.currentStreak}
                {strip.streakUnit === "day" ? "天" : "周"}
              </span>
            )}
          </span>
        )}
      </span>
      {plan.due !== undefined && !done && <span className="num shrink-0 text-xs text-ink3">{plan.due.slice(5)}</span>}
      {habit && <span className={`num shrink-0 text-xs ${done ? "text-accent" : "text-ink3"}`}>{progressText}</span>}
      {(!habit || done) && <span className={`num shrink-0 text-xs ${stateCls}`}>{stateLabel}</span>}
      {canBackfill && (
        <button
          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-ink3 transition hover:bg-accent/10 hover:text-accent"
          title="之前做了忘了打：选过去的日期补卡"
          onClick={(e) => {
            e.stopPropagation();
            setBackfilling(true);
          }}
        >
          补卡
        </button>
      )}
      {plan.hasDetails && (
        <button
          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] transition hover:bg-accent/10 ${showDetails ? "text-accent" : "text-ink3 hover:text-accent"}`}
          title="展开执行内容（组数×次数 / 要点）"
          onClick={(e) => {
            e.stopPropagation();
            setShowDetails((v) => !v);
          }}
        >
          {showDetails ? "收起" : "详情"}
        </button>
      )}
      <button
        className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-ink3 transition hover:bg-surface2 hover:text-ink"
        title="编辑标题/截止日/执行内容（planId 不变，历史打卡保留）"
        onClick={(e) => {
          e.stopPropagation();
          // 进编辑态时重置草稿（评审 m8）：AI 可能在对话侧改过 details——挂载时的一次性 useState 快照会拿旧值静默覆盖
          setDetailsDraft(plan.details ?? "");
          setEditing(true);
        }}
      >
        编辑
      </button>
      {(state === "overdue" || (state === "upcoming" && plan.scope === "deadline")) && (
        <button
          className="shrink-0 rounded px-1.5 py-0.5 text-[10px] text-ink3 transition hover:bg-warm/10 hover:text-warm"
          title="这事不做了：作废该计划（留痕可审计）——未来的独立待办/孤儿打卡点也可在此取消"
          onClick={(e) => {
            e.stopPropagation();
            void skip();
          }}
        >
          跳过
        </button>
      )}
    </div>
    {showDetails && plan.details !== undefined && (
      <div className="min-w-0 break-words rounded-xl border border-line bg-surface2/40 px-4 py-3 text-[13px] leading-relaxed text-ink2">
        <Markdown text={plan.details} />
      </div>
    )}
    </>
  );
}

/** 今日必做（B3）：确定性折叠的 Top3；可点项打卡后刷新（习惯项带进度、按天计数做同日防护；打卡在途降透明度防二击） */
function Top3Card({ items, pendingPlanId, onCheckin }: { items: TopItemLoose[]; pendingPlanId: string | null; onCheckin: (item: TopItemLoose) => void }) {
  if (items.length === 0) {
    return (
      <div className="mb-5 rounded-xl border border-dashed border-line bg-surface px-4 py-3.5 text-sm text-ink3">
        今天没有必须推进的事——跟助手说一句想做的事，或往下看看待办
      </div>
    );
  }
  return (
    <section className="mb-5 rounded-xl border border-line bg-surface p-4">
      <h2 className="mb-2 text-sm font-semibold text-ink">今日必做</h2>
      <div className="space-y-1.5">
        {items.map((item, index) => (
          <button
            key={`${item.kind}-${item.planId ?? item.title}-${index}`}
            className={`flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left transition hover:bg-surface2/60 ${
              item.planId !== undefined && item.planId === pendingPlanId ? "opacity-60" : ""
            }`}
            onClick={() => onCheckin(item)}
            title="点击打卡"
          >
            <span className="num flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface2 text-[11px] font-semibold text-ink2">
              {index + 1}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] text-ink">{item.title}</span>
            </span>
            {item.progress !== undefined && (
              <span className="num shrink-0 rounded bg-surface2 px-1.5 py-0.5 text-[10px] text-ink2">{item.progress}</span>
            )}
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                item.kind === "overdue" ? "bg-warm/10 text-warm" : item.kind === "dueToday" ? "bg-accent3 text-accent" : "bg-surface2 text-ink3"
              }`}
            >
              {TOP_KIND_LABEL[item.kind]}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** 我的卡片（2026-10-12 工作台化一期）：Agent/对话里建的配置驱动小卡——note 便签 | progress 进度。
 *  就地编辑/删除（Agent 工具之外的另一更新通道，手机 web 上不必开对话就能推进度）。 */
function WidgetCard({ widget, onChanged }: { widget: WidgetLoose; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (e) {
      window.alert(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const actions = (
    <div className="flex shrink-0 items-center gap-2 text-xs text-ink3">
      <button className="transition hover:text-accent" onClick={() => setEditing(!editing)}>
        {editing ? "收起" : "编辑"}
      </button>
      <button
        className="transition hover:text-warm"
        onClick={() => {
          if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id));
        }}
      >
        删除
      </button>
    </div>
  );

  if (widget.kind === "note") {
    const payload = widget.payload as NotePayloadLoose;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          {actions}
        </div>
        {editing ? (
          <NoteEdit
            initial={payload.text}
            busy={busy}
            onSave={(text) => void run(async () => {
              await apiW.updateWidget(widget.id, { payload: { text } });
              setEditing(false);
            })}
          />
        ) : (
          <p className="mt-1.5 whitespace-pre-wrap break-words text-[15px] text-ink2">{payload.text}</p>
        )}
      </div>
    );
  }

  if (widget.kind === "metric") {
    const payload = widget.payload as MetricPayloadLoose;
    const comp = widget.computed?.kind === "metric" ? (widget.computed as MetricComputedLoose) : null;
    const maxSpark = Math.max(1, ...(comp?.sparkline ?? []).map((s) => Math.abs(s.value)));
    const pct = comp?.target && comp.current !== null ? Math.max(0, Math.min(100, Math.round((comp.current / comp.target) * 100))) : null;
    const u = comp?.unit ?? payload.unit ?? "";
    const periodLabel = payload.period === "today" ? "今日" : payload.period === "week" ? "本周" : payload.period === "month" ? "本月" : "今年";
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          <div className="flex shrink-0 items-center gap-2 text-xs text-ink3">
            <span className="rounded bg-surface2 px-1.5 py-0.5 text-[10px]">{periodLabel} · {payload.category}</span>
            <button className="transition hover:text-warm" onClick={() => { if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id)); }}>删除</button>
          </div>
        </div>
        <div className="mt-2 flex items-baseline justify-between gap-2">
          <div className="num text-xl font-semibold text-ink">
            {comp?.current !== null && comp?.current !== undefined ? `${comp.current}${u ? ` ${u}` : ""}` : "—"}
          </div>
          {comp?.paceForecast !== null && comp?.paceForecast !== undefined && (
            <span className="num text-[11px] text-ink3">预计期末 {comp.paceForecast}{u ? ` ${u}` : ""}</span>
          )}
        </div>
        {pct !== null && (
          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface2">
            <div className={`h-full rounded-full transition-all ${pct >= 100 ? "bg-warm" : "bg-accent"}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        {comp && comp.sparkline.length > 0 && (
          <div className="mt-2.5 flex h-8 items-end gap-0.5" title="近 14 天走势">
            {comp.sparkline.map((pt) => (
              <div
                key={pt.date}
                title={`${pt.date}: ${pt.value}${u}`}
                className="flex-1 rounded-t bg-accent/60"
                style={{ height: `${pt.value !== 0 ? Math.max(12, Math.round((Math.abs(pt.value) / maxSpark) * 100)) : 4}%`, opacity: pt.value !== 0 ? 1 : 0.25 }}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  if (widget.kind === "habit_grid") {
    const comp = widget.computed?.kind === "habit_grid" ? (widget.computed as HabitGridComputedLoose) : null;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3 md:col-span-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
          <button className="shrink-0 text-xs text-ink3 transition hover:text-warm" onClick={() => { if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id)); }}>删除</button>
        </div>
        {!comp || comp.rows.length === 0 ? (
          <p className="text-xs text-ink3">暂无匹配的习惯计划</p>
        ) : (
          <div className="space-y-2">
            {comp.rows.map((row) => (
              <div key={row.planId} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="w-28 shrink-0 truncate font-medium text-ink" title={row.title}>{row.title}</span>
                <div className="flex flex-1 flex-wrap items-center gap-1">
                  {row.days.map((d) => (
                    <span
                      key={d.date}
                      title={`${d.date}：${d.done ? "已达标" : d.count > 0 ? `打卡 ${d.count}` : d.scheduled ? "未打" : "非执行日"}`}
                      className={`h-2.5 w-2.5 rounded-[3px] ${d.done ? "bg-accent" : d.count > 0 ? "bg-accent/45" : d.scheduled ? "bg-surface2 ring-1 ring-line" : "bg-transparent ring-1 ring-dashed ring-line"}`}
                    />
                  ))}
                </div>
                <span className="num w-12 shrink-0 text-right text-[11px] text-ink3">
                  {row.currentStreak > 0 ? `${row.currentStreak}${row.streakUnit === "day" ? "天" : "周"}` : "—"}
                </span>
                <button
                  type="button"
                  disabled={busy || row.doneToday}
                  onClick={() => void run(() => api.checkin(row.planId, true))}
                  className={`shrink-0 rounded px-2 py-0.5 text-[11px] transition ${row.doneToday ? "bg-accent3 text-accent" : "bg-accent2 text-white hover:opacity-90 disabled:opacity-50"}`}
                >
                  {row.doneToday ? "已打" : "打卡"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (widget.kind === "feed") {
    const payload = widget.payload as FeedPayloadLoose;
    return (
      <div className="rounded-xl border border-line bg-surface px-4 py-3 md:col-span-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-ink">{widget.title}</span>
            {payload.updatedTs && <span className="num text-[10px] text-ink3">更新 {hhmm(payload.updatedTs)}</span>}
          </div>
          <button className="shrink-0 text-xs text-ink3 transition hover:text-warm" onClick={() => { if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id)); }}>删除</button>
        </div>
        {payload.items.length === 0 ? (
          <p className="text-xs text-ink3">等待 AI 简报任务刷新…</p>
        ) : (
          <div className="space-y-2 text-xs">
            {payload.items.map((it, idx) => {
              const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : null;
              return (
                <div key={`${it.title}-${idx}`} className="rounded-lg bg-surface2/55 px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    {safeUrl ? (
                      <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-accent hover:underline">
                        {it.title} ↗
                      </a>
                    ) : (
                      <span className="font-medium text-ink">{it.title}</span>
                    )}
                    {it.tag && <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-[10px] text-ink3">{it.tag}</span>}
                  </div>
                  {it.summary && <p className="mt-1 text-ink2">{it.summary}</p>}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (widget.kind === "checklist") {
    const payload = widget.payload as ChecklistPayloadLoose;
    return (
      <ChecklistWidgetCard
        widget={widget}
        payload={payload}
        busy={busy}
        onUpdate={(items) => void run(() => apiW.updateWidget(widget.id, { payload: { items } }))}
        onDelete={() => { if (window.confirm(`删除卡片「${widget.title}」？`)) void run(() => apiW.deleteWidget(widget.id)); }}
      />
    );
  }

  const payload = widget.payload as ProgressPayloadLoose;
  const pct = Math.max(0, Math.min(100, Math.round((payload.value / payload.target) * 100)));
  // 大目标给大步长（300 页的书 ±1 太磨人）；改具体数值走编辑
  const step = payload.target >= 100 ? 5 : 1;
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 truncate text-sm font-medium text-ink">{widget.title}</div>
        {actions}
      </div>
      <div className="mt-2 flex items-center gap-3">
        <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-surface2">
          <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
        <span className="num shrink-0 text-sm font-medium text-ink">
          {payload.value}
          <span className="text-ink3">
            /{payload.target}
            {payload.unit ?? ""}
          </span>
        </span>
      </div>
      {!editing && (
        <div className="mt-2 flex items-center gap-2">
          <button
            disabled={busy}
            className="num h-7 w-7 rounded-full border border-line text-sm text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
            onClick={() => void run(() => apiW.updateWidget(widget.id, { payload: { value: Math.max(0, payload.value - step) } }))}
          >
            −
          </button>
          <button
            disabled={busy}
            className="num h-7 w-7 rounded-full border border-line text-sm text-ink transition hover:border-accent hover:text-accent disabled:opacity-50"
            onClick={() => void run(() => apiW.updateWidget(widget.id, { payload: { value: payload.value + step } }))}
          >
            ＋
          </button>
          <span className="num text-xs text-ink3">{pct}%</span>
        </div>
      )}
      {editing && (
        <ProgressEdit
          initial={payload}
          busy={busy}
          onSave={(patch) => void run(async () => {
            await apiW.updateWidget(widget.id, { payload: patch });
            setEditing(false);
          })}
        />
      )}
    </div>
  );
}

function NoteEdit({ initial, busy, onSave }: { initial: string; busy: boolean; onSave: (text: string) => void }) {
  const [text, setText] = useState(initial);
  return (
    <div className="mt-2">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        maxLength={2000}
        className="w-full rounded-lg border border-line bg-surface2 px-3 py-2 text-sm text-ink outline-none focus:border-accent"
      />
      <button
        disabled={busy || text.trim() === ""}
        className="mt-1.5 rounded-md bg-accent px-3 py-1.5 text-xs text-white transition hover:bg-accent2 disabled:opacity-50"
        onClick={() => onSave(text.trim())}
      >
        保存
      </button>
    </div>
  );
}

function ProgressEdit({ initial, busy, onSave }: { initial: ProgressPayloadLoose; busy: boolean; onSave: (patch: { value?: number; target?: number; unit?: string }) => void }) {
  const [value, setValue] = useState(String(initial.value));
  const [target, setTarget] = useState(String(initial.target));
  const [unit, setUnit] = useState(initial.unit ?? "");
  const valid = Number.isFinite(Number(value)) && Number(value) >= 0 && Number.isFinite(Number(target)) && Number(target) > 0;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input value={value} onChange={(e) => setValue(e.target.value)} className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent" />
      <span className="text-sm text-ink3">/</span>
      <input value={target} onChange={(e) => setTarget(e.target.value)} className="num w-20 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent" />
      <input value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="单位" maxLength={20} className="w-16 rounded-md border border-line bg-surface2 px-2 py-1 text-sm text-ink outline-none focus:border-accent" />
      <button
        disabled={busy || !valid}
        className="rounded-md bg-accent px-3 py-1.5 text-xs text-white transition hover:bg-accent2 disabled:opacity-50"
        onClick={() => onSave({ value: Number(value), target: Number(target), unit: unit.trim() })}
      >
        保存
      </button>
    </div>
  );
}

function ChecklistWidgetCard({
  widget,
  payload,
  busy,
  onUpdate,
  onDelete,
}: {
  widget: WidgetLoose;
  payload: ChecklistPayloadLoose;
  busy: boolean;
  onUpdate: (items: ChecklistPayloadLoose["items"]) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState("");
  const doneCount = payload.items.filter((i) => i.done).length;
  const addItem = () => {
    const text = draft.trim();
    if (!text) return;
    const newId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().slice(0, 8)
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    onUpdate([...payload.items, { id: newId, text, done: false }]);
    setDraft("");
  };
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-ink">{widget.title}</span>
          <span className="num text-[11px] text-ink3">
            {doneCount}/{payload.items.length}
          </span>
        </div>
        <button className="shrink-0 text-xs text-ink3 transition hover:text-warm" onClick={onDelete}>
          删除
        </button>
      </div>
      <div className="mt-2 space-y-1.5">
        {payload.items.map((item) => (
          <div key={item.id} className="group flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={item.done}
              disabled={busy}
              onChange={() => onUpdate(payload.items.map((it) => (it.id === item.id ? { ...it, done: !it.done } : it)))}
              className="accent-[var(--accent)]"
            />
            <span className={`min-w-0 flex-1 break-words ${item.done ? "text-ink3 line-through" : "text-ink"}`}>{item.text}</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => onUpdate(payload.items.filter((it) => it.id !== item.id))}
              className="text-ink3 opacity-0 transition group-hover:opacity-100 hover:text-warm"
              aria-label="删除条目"
            >
              ×
            </button>
          </div>
        ))}
      </div>
      <div className="mt-2.5 flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") addItem();
          }}
          placeholder="添加一项…"
          className="min-w-0 flex-1 rounded-md border border-line bg-surface2 px-2 py-1 text-xs text-ink outline-none focus:border-accent"
        />
        <button
          type="button"
          disabled={busy || draft.trim() === ""}
          onClick={addItem}
          className="rounded-md bg-accent2 px-2.5 py-1 text-xs text-white disabled:opacity-50"
        >
          加
        </button>
      </div>
    </div>
  );
}

/** 今天页：Top3 + 快速记录/新建计划 + 三统计卡 + 我的卡片 + 计划四段范围切换 */
export function Today({ onOpenExperiments }: { onOpenExperiments?: () => void } = {}) {
  const [view, setView] = useState<TodayView | null>(null);
  const [quickOpen, setQuickOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [category, setCategory] = useState("");
  const [note, setNote] = useState("");
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState("");
  // 新建计划/习惯表单（2026-12-26 P0：接通服务端既有 POST /api/plans）
  const [planTitle, setPlanTitle] = useState("");
  const [planKind, setPlanKind] = useState<"day" | "habit" | "deadline" | "week" | "month">("day");
  const [habitScope, setHabitScope] = useState<"day" | "week" | "month">("week");
  const [habitTimes, setHabitTimes] = useState("3");
  const [planDue, setPlanDue] = useState("");
  const [planWeekdays, setPlanWeekdays] = useState<number[]>([]);
  const [planDetails, setPlanDetails] = useState("");
  const [planBusy, setPlanBusy] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [planTab, setPlanTab] = useState<"today" | "week" | "all" | "done">("today");
  const [pendingTop, setPendingTop] = useState<string | null>(null); // Top3 打卡在途的 planId（防二击重复落账）
  const [widgets, setWidgets] = useState<WidgetLoose[]>([]);
  const [widgetsError, setWidgetsError] = useState(false);
  const [addWidgetOpen, setAddWidgetOpen] = useState(false);
  const [wKind, setWKind] = useState<WidgetLoose["kind"]>("note");
  const [wTitle, setWTitle] = useState("");
  const [wText, setWText] = useState("");
  const [wTarget, setWTarget] = useState("100");
  const [wUnit, setWUnit] = useState("");
  const [wCategory, setWCategory] = useState("");
  const [wPeriod, setWPeriod] = useState<"today" | "week" | "month" | "year">("month");
  const [wBusy, setWBusy] = useState(false);
  const [wErr, setWErr] = useState<string | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);
  const [voidingSeq, setVoidingSeq] = useState<number | null>(null);
  const todayReqRef = useRef(0);
  const cockpitReqRef = useRef(0);
  const [cockpit, setCockpit] = useState<CockpitExtrasLoose | null>(null);
  const [cockpitError, setCockpitError] = useState(false);
  const [activeExp, setActiveExp] = useState<ExperimentViewLoose | null>(null);
  const [briefExpanded, setBriefExpanded] = useState(false);
  const [dismissedMissed, setDismissedMissed] = useState<string[]>(() => {
    try {
      const raw = sessionStorage.getItem("op-dismiss-missed");
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const [inboxBusy, setInboxBusy] = useState<string | null>(null);
  const lastRefreshRef = useRef<number>(0);

  // 返回 Promise（2026-10-01 打卡即显）：行内乐观翻转后要等新数据落地再解锁，避免解锁瞬间仍在旧 props 上吃到二击
  const reload = useCallback(async () => {
    const reqId = ++todayReqRef.current;
    lastRefreshRef.current = Date.now();
    try {
      const next = await api.today();
      if (reqId === todayReqRef.current) setView(next);
    } catch (e) {
      if (reqId === todayReqRef.current) setError(String((e as Error).message));
    }
  }, []);

  const reloadCockpit = useCallback(async () => {
    const reqId = ++cockpitReqRef.current;
    try {
      const data = await apiCockpit.get();
      if (reqId === cockpitReqRef.current) {
        setCockpit(data);
        setCockpitError(false);
      }
    } catch {
      if (reqId === cockpitReqRef.current) setCockpitError(true);
    }
    void apiExperiments
      .list()
      .then((list) => {
        if (reqId === cockpitReqRef.current) setActiveExp(list.find((e) => e.status === "active") ?? null);
      })
      .catch(() => undefined);
  }, []);

  const reloadWidgets = useCallback(() => {
    // 失败不覆盖已有卡片、也不伪装成空态引导（评审 P2）：单独的失败行，下次挂载/操作自然重试
    void apiW
      .listWidgets()
      .then((list) => {
        setWidgets(list);
        setWidgetsError(false);
      })
      .catch(() => setWidgetsError(true));
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.all([reload(), reloadCockpit()]);
    reloadWidgets();
  }, [reload, reloadCockpit, reloadWidgets]);

  useEffect(() => void reload(), [reload]);
  useEffect(() => void reloadCockpit(), [reloadCockpit]);
  useEffect(reloadWidgets, [reloadWidgets]);

  // 切回标签页静默刷新（>15s 节流，保证微信端打卡后回到网页即刻同步）
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible" && Date.now() - lastRefreshRef.current > 15000) {
        void refreshAll();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refreshAll]);

  const quickRecord = async () => {
    if (quickBusy) return;
    if (category.trim() === "") {
      setError("分类必填（如：餐饮 / 运动 / 心情）");
      return;
    }
    const rawVal = value.trim();
    const numVal = rawVal === "" ? undefined : Number(rawVal);
    if (numVal !== undefined && !Number.isFinite(numVal)) {
      setError("数值需为有效数字");
      return;
    }
    setQuickBusy(true);
    setError(null);
    try {
      await api.quickFlow({
        category: category.trim(),
        ...(note.trim() !== "" ? { note: note.trim() } : {}),
        ...(numVal !== undefined ? { value: numVal } : {}),
        ...(unit.trim() !== "" ? { unit: unit.trim() } : {}),
      });
      setCategory("");
      setNote("");
      setValue("");
      setUnit("");
      setQuickOpen(false);
      await refreshAll();
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setQuickBusy(false);
    }
  };

  const createWidget = async () => {
    if (wBusy) return;
    const title = wTitle.trim();
    if (!title) {
      setWErr("卡片标题必填");
      return;
    }
    let payload: unknown;
    if (wKind === "note") {
      if (wText.trim() === "") {
        setWErr("便签正文必填");
        return;
      }
      payload = { text: wText.trim() };
    } else if (wKind === "progress") {
      const targetNum = Number(wTarget);
      if (wTarget.trim() === "" || !Number.isFinite(targetNum) || targetNum <= 0) {
        setWErr("进度目标需为大于 0 的数字");
        return;
      }
      payload = { value: 0, target: targetNum, ...(wUnit.trim() ? { unit: wUnit.trim() } : {}) };
    } else if (wKind === "metric") {
      const targetNum = wTarget.trim() === "" ? undefined : Number(wTarget);
      if (targetNum !== undefined && (!Number.isFinite(targetNum) || targetNum <= 0)) {
        setWErr("目标值需为大于 0 的数字");
        return;
      }
      payload = { category: wCategory.trim(), period: wPeriod, ...(targetNum !== undefined ? { target: targetNum } : {}), ...(wUnit.trim() ? { unit: wUnit.trim() } : {}) };
    } else if (wKind === "habit_grid") payload = { days: 14 };
    else if (wKind === "feed") payload = { items: [] };
    else payload = { items: wText.trim() ? [{ id: "i1", text: wText.trim(), done: false }] : [] };
    setWBusy(true);
    setWErr(null);
    try {
      await apiW.createWidget({ kind: wKind, title, payload });
      setWTitle("");
      setWText("");
      setWCategory("");
      setAddWidgetOpen(false);
      reloadWidgets();
    } catch (e) {
      setWErr(String((e as Error).message));
    } finally {
      setWBusy(false);
    }
  };

  const createPlan = async () => {
    const title = planTitle.trim();
    if (title === "") {
      setPlanError("计划标题必填");
      return;
    }
    if (planKind === "deadline" && planDue === "") {
      setPlanError("截止日期必填");
      return;
    }
    const times = Number(habitTimes);
    const maxHabitTimes = habitScope === "week" ? 7 : habitScope === "month" ? 31 : 99;
    if (planKind === "habit" && (!Number.isInteger(times) || times < 1 || times > maxHabitTimes)) {
      setPlanError(`每期目标数需为 1–${maxHabitTimes} 的整数`);
      return;
    }
    setPlanBusy(true);
    setPlanError(null);
    try {
      await api.createPlan({
        title,
        scope: planKind === "habit" ? habitScope : planKind,
        ...(planKind === "deadline" ? { due: planDue } : {}),
        ...(planKind === "habit" ? { timesPerPeriod: times } : {}),
        ...(planKind !== "deadline" && planWeekdays.length > 0 ? { weekdays: [...planWeekdays].sort((a, b) => a - b) } : {}),
        ...(planDetails.trim() !== "" ? { details: planDetails.trim() } : {}),
      });
      setPlanTitle("");
      setPlanDue("");
      setPlanWeekdays([]);
      setPlanDetails("");
      setPlanOpen(false);
      await refreshAll();
    } catch (e) {
      setPlanError(String((e as Error).message));
    } finally {
      setPlanBusy(false);
    }
  };

  if (!view) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-6">
        <p className="text-sm text-ink3">{error ?? "加载中…"}</p>
      </div>
    );
  }

  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date().getDay()];

  // 计划四段范围（2026-09-29 B4 + 评审 M1 谓词单源）：复用模块级 localYmd
  const dow = new Date(`${view.date}T00:00:00`).getDay();
  const sunday = new Date(`${view.date}T00:00:00`);
  sunday.setDate(sunday.getDate() + ((7 - dow) % 7)); // 周一起算的本周日（今天就是周日则为今天）
  const sundayStr = localYmd(sunday.getTime());
  const doneToday = (p: TodayView["plans"][number]): boolean => p.doneAt !== undefined && localYmd(p.doneAt) === view.date;
  const inToday = (p: TodayView["plans"][number]): boolean => (p.state !== "upcoming" && p.state !== "done") || doneToday(p);
  const done30d = (p: TodayView["plans"][number]): boolean =>
    p.state === "done" && p.doneAt !== undefined && p.doneAt >= Date.now() - 30 * 86400000;
  // 谓词表 = 角标计数与列表过滤的唯一来源（评审 M1：双份维护必漂移）
  const TAB_PRED: Record<typeof planTab, (p: TodayView["plans"][number]) => boolean> = {
    today: inToday,
    week: (p) => inToday(p) || (p.state === "upcoming" && p.due !== undefined && p.due <= sundayStr),
    all: (p) => inToday(p) || p.state === "upcoming",
    done: done30d,
  };
  const tabPlans =
    planTab === "done"
      ? [...view.plans.filter(TAB_PRED.done)].sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
      : view.plans.filter(TAB_PRED[planTab]);
  const todayPlans = view.plans.filter(TAB_PRED.today); // 统计卡口径 = 今天视图（全量收编后不宜直接用 view.plans）
  const doneCount = todayPlans.filter((p) => p.done).length;
  // Top3 打卡（2026-09-30 习惯化）：按天计数的习惯今天已计入 → 不再记账（行内可撤销/明天再来）；在途锁防二击重复落账
  const top3Checkin = async (item: TopItemLoose) => {
    if (item.planId === undefined || pendingTop !== null) return;
    const plan = view.plans.find((p) => p.planId === item.planId);
    if (plan !== undefined && plan.timesPerPeriod !== undefined && plan.scope !== "day" && plan.checkinTs !== undefined) {
      window.alert("今天这一卡已经算进进度了（按天计数）——明天再来，或在下面计划行里撤销今天的卡");
      return;
    }
    setPendingTop(item.planId);
    try {
      await api.checkin(item.planId);
    } catch (e) {
      window.alert(String((e as Error).message));
    }
    await refreshAll();
    setPendingTop(null);
  };
  const PLAN_TABS = (
    [
      { key: "today", label: "今天" },
      { key: "week", label: "本周" },
      { key: "all", label: "全部" },
      { key: "done", label: "已完成" },
    ] as { key: typeof planTab; label: string }[]
  ).map((t) => ({ ...t, count: view.plans.filter(TAB_PRED[t.key]).length }));

  return (
    <div className="mx-auto max-w-2xl px-4 py-6">
      {/* 头部 */}
      <header className="mb-5 flex flex-wrap items-end justify-between gap-2">
        <div>
          <div className="text-xs text-ink3">
            {new Date().getFullYear()} 年 {new Date().getMonth() + 1} 月 {new Date().getDate()} 日 · 星期{weekday}
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">今天</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-ink transition hover:border-accent hover:text-accent active:scale-[0.98]"
            onClick={() => {
              setPlanOpen(!planOpen);
              setQuickOpen(false);
            }}
          >
            ＋ 新建计划
          </button>
          <button
            className="rounded-lg bg-accent2 px-3.5 py-2 text-sm font-semibold text-white transition hover:opacity-90 active:scale-[0.98]"
            onClick={() => {
              setQuickOpen(!quickOpen);
              setPlanOpen(false);
            }}
          >
            ＋ 快速记录
          </button>
        </div>
      </header>

      {/* 新建计划/习惯（不经模型直接落账，复用 POST /api/plans） */}
      {planOpen && (
        <div className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-2.5 text-sm text-ink2">新建计划 / 习惯 · 直接落账，支持 Markdown 执行步骤</div>
          <input
            className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
            placeholder="标题（如：每周力量训练 / 周五前交周报 / 每天背单词）"
            value={planTitle}
            onChange={(e) => setPlanTitle(e.target.value)}
          />
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {(
              [
                ["day", "今日待办"],
                ["habit", "周期习惯"],
                ["deadline", "带截止日"],
                ["week", "本周一次"],
                ["month", "本月一次"],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setPlanKind(k);
                  if (k === "deadline") setPlanWeekdays([]);
                }}
                className={`rounded-full px-3 py-1 text-xs transition ${planKind === k ? "bg-accent2 font-medium text-white" : "border border-line text-ink2 hover:text-ink"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {planKind === "habit" && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-sm text-ink2">
              <select
                className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink"
                value={habitScope}
                onChange={(e) => setHabitScope(e.target.value as "day" | "week" | "month")}
              >
                <option value="day">每天</option>
                <option value="week">每周</option>
                <option value="month">每月</option>
              </select>
              <input
                type="number"
                min={1}
                max={habitScope === "week" ? 7 : habitScope === "month" ? 31 : 99}
                className="num w-20 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                value={habitTimes}
                onChange={(e) => setHabitTimes(e.target.value)}
              />
              <span>{habitScope === "day" ? "次" : "天"}</span>
            </div>
          )}
          {planKind === "deadline" && (
            <div className="mt-2.5 flex items-center gap-2 text-sm text-ink2">
              <span>截止日期</span>
              <input
                type="date"
                className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                value={planDue}
                onChange={(e) => setPlanDue(e.target.value)}
              />
            </div>
          )}
          {planKind !== "deadline" && (
            <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-ink3">限定星期（可选）：</span>
              {[
                [1, "一"],
                [2, "二"],
                [3, "三"],
                [4, "四"],
                [5, "五"],
                [6, "六"],
                [7, "日"],
              ].map(([d, label]) => {
                const day = d as number;
                const active = planWeekdays.includes(day);
                return (
                  <button
                    key={day}
                    type="button"
                    onClick={() => setPlanWeekdays((prev) => (prev.includes(day) ? prev.filter((x) => x !== day) : [...prev, day]))}
                    className={`h-6 w-6 rounded-full text-xs transition ${active ? "bg-accent text-white" : "border border-line text-ink3 hover:text-ink"}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}
          <textarea
            className="mt-2.5 w-full resize-y rounded-lg border border-line bg-surface px-3 py-2 text-[13px] leading-relaxed text-ink outline-none placeholder:text-ink3 focus:border-accent"
            rows={3}
            maxLength={8000}
            placeholder="执行内容（可选，支持 Markdown）：训练动作、步骤清单或要点"
            value={planDetails}
            onChange={(e) => setPlanDetails(e.target.value)}
          />
          <div className="mt-3 flex items-center gap-3">
            <button
              disabled={planBusy}
              className="rounded-lg bg-accent2 px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              onClick={() => void createPlan()}
            >
              {planBusy ? "创建中…" : "创建计划"}
            </button>
            <button className="text-sm text-ink3 transition hover:text-ink" onClick={() => setPlanOpen(false)}>
              收起
            </button>
            {planError && <span className="text-sm text-warm">{planError}</span>}
          </div>
        </div>
      )}

      {/* 快速记录（按钮展开；不经模型直接落账） */}
      {quickOpen && (
        <div className="mb-5 rounded-xl border border-line bg-surface p-4">
          <div className="mb-2 text-sm text-ink2">快速记录 · 不经模型，直接落账</div>
          <div className="grid grid-cols-2 gap-2">
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="分类（必填，如：餐饮）"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="备注（如：午餐）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="数值"
              inputMode="decimal"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <input
              className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[15px] text-ink outline-none transition placeholder:text-ink3 focus:border-accent focus:ring-2 focus:ring-accent3"
              placeholder="单位（¥/分钟…）"
              value={unit}
              onChange={(e) => setUnit(e.target.value)}
            />
          </div>
          <div className="mt-3 flex items-center gap-3">
            <button
              disabled={quickBusy}
              className="rounded-lg bg-accent2 px-4 py-2 text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              onClick={() => void quickRecord()}
            >
              {quickBusy ? "记录中…" : "记一笔"}
            </button>
            <button className="text-sm text-ink3 transition hover:text-ink" onClick={() => setQuickOpen(false)}>
              收起
            </button>
            {error && <span className="text-sm text-warm">{error}</span>}
          </div>
        </div>
      )}

      {/* 进行中的 7 天实验（有才显示，一键跳洞察-节律与我） */}
      {activeExp && (
        <button
          type="button"
          onClick={() => onOpenExperiments?.()}
          className="mb-4 flex w-full items-center justify-between gap-2 rounded-xl border border-accent/30 bg-accent3/40 px-4 py-2 text-left text-xs transition hover:border-accent"
        >
          <span className="min-w-0 truncate text-ink">
            <span className="mr-1.5 font-medium text-accent">实验 {activeExp.elapsedDays}/{activeExp.totalDays}天</span>
            {activeExp.title}
          </span>
          <span className={`num shrink-0 font-medium ${activeExp.deltaAbs >= 0 ? "text-accent" : "text-warm"}`}>
            {activeExp.current.value} {activeExp.current.unit ?? ""} ({activeExp.deltaAbs >= 0 ? "+" : ""}{activeExp.deltaAbs}) →
          </span>
        </button>
      )}

      {/* 今日简报 / 下一提醒 */}
      {cockpitError && (
        <div className="mb-4 flex items-center justify-between rounded-xl border border-line bg-surface px-4 py-2.5 text-xs text-ink3">
          <span>驾驶舱摘要加载失败</span>
          <button type="button" className="text-accent hover:underline" onClick={() => void reloadCockpit()}>
            重试
          </button>
        </div>
      )}
      {cockpit?.brief && (
        <section className="mb-4 rounded-xl border border-line bg-surface px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="rounded bg-accent3 px-1.5 py-0.5 text-[10px] font-medium text-accent">{cockpit.brief.title}</span>
              <span className="num text-[11px] text-ink3">{hhmm(cockpit.brief.ts)}</span>
              {!cockpit.brief.read && <span className="h-1.5 w-1.5 rounded-full bg-warm" title="未读" />}
            </div>
            <div className="flex shrink-0 items-center gap-2 text-xs text-ink3">
              {cockpit.brief.text.length > 220 && (
                <button type="button" className="transition hover:text-ink" onClick={() => setBriefExpanded((v) => !v)}>
                  {briefExpanded ? "收起" : "展开"}
                </button>
              )}
              {!cockpit.brief.read && (
                <button
                  type="button"
                  className="text-accent transition hover:underline"
                  onClick={async () => {
                    try {
                      await api3.markRead(cockpit.brief!.seq);
                      await reloadCockpit();
                    } catch (e) {
                      window.alert(String((e as Error).message));
                    }
                  }}
                >
                  已读
                </button>
              )}
            </div>
          </div>
          <div
            className={`mt-2 min-w-0 break-words text-[13px] leading-relaxed text-ink2 ${
              !briefExpanded && cockpit.brief.text.length > 220 ? "max-h-28 overflow-hidden" : ""
            }`}
          >
            <Markdown text={cockpit.brief.text} />
          </div>
        </section>
      )}
      {!cockpit?.brief && cockpit?.nextTask && (
        <div className="mb-4 flex items-center justify-between rounded-xl border border-line bg-surface px-4 py-2.5 text-xs text-ink2">
          <span className="truncate">下一条提醒：{cockpit.nextTask.title}</span>
          <span className="num shrink-0 text-ink3">
            {new Date(cockpit.nextTask.dueTs).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
          </span>
        </div>
      )}

      {/* 30 秒待整理箱（有事项才出现） */}
      {(() => {
        const pendingMems = cockpit?.inbox.pendingMemories ?? [];
        const missed = (cockpit?.inbox.yesterdayMissed ?? []).filter((m) => !dismissedMissed.includes(`${m.planId}:${m.date}`));
        const topics = cockpit?.inbox.candidateTopics ?? [];
        const total = pendingMems.length + missed.length + topics.length;
        if (total === 0) return null;
        const dismissMissed = (key: string) => {
          const next = [...dismissedMissed, key];
          setDismissedMissed(next);
          try {
            sessionStorage.setItem("op-dismiss-missed", JSON.stringify(next));
          } catch {
            /* ignore */
          }
        };
        const runInbox = async (id: string, fn: () => Promise<unknown>) => {
          if (inboxBusy) return;
          setInboxBusy(id);
          try {
            await fn();
            await refreshAll();
          } catch (e) {
            window.alert(String((e as Error).message));
          } finally {
            setInboxBusy(null);
          }
        };
        return (
          <section className="mb-5 rounded-xl border border-warm/30 bg-warm2/25 p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-ink">30 秒整理箱</h2>
              <span className="num rounded-full bg-warm2 px-2 py-0.5 text-[10px] font-medium text-warm">{total} 项</span>
            </div>
            <div className="space-y-2 text-xs">
              {missed.map((m) => {
                const key = `${m.planId}:${m.date}`;
                return (
                  <div key={key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2">
                    <span className="min-w-0 flex-1 truncate text-ink">
                      <span className="mr-1.5 rounded bg-warm2 px-1.5 py-0.5 text-[10px] text-warm">昨日漏卡</span>
                      {m.title}
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      <button
                        type="button"
                        disabled={inboxBusy !== null}
                        onClick={() => void runInbox(key, () => api.checkin(m.planId, true, m.date))}
                        className="rounded bg-accent2 px-2 py-0.5 text-white transition hover:opacity-90 disabled:opacity-50"
                      >
                        补卡
                      </button>
                      <button type="button" onClick={() => dismissMissed(key)} className="text-ink3 hover:text-ink">
                        忽略
                      </button>
                    </div>
                  </div>
                );
              })}
              {pendingMems.map((m) => (
                <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2">
                  <span className="min-w-0 flex-1 truncate text-ink" title={m.content}>
                    <span className="mr-1.5 rounded bg-accent3 px-1.5 py-0.5 text-[10px] text-accent">待确认记忆</span>
                    {m.content}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={inboxBusy !== null}
                      onClick={() => void runInbox(`mc-${m.id}`, () => api2.confirmMemoryItem(m.id))}
                      className="rounded bg-accent2 px-2 py-0.5 text-white transition hover:opacity-90 disabled:opacity-50"
                    >
                      记住
                    </button>
                    <button
                      type="button"
                      disabled={inboxBusy !== null}
                      onClick={() => void runInbox(`mr-${m.id}`, () => api2.rejectMemoryItem(m.id))}
                      className="text-ink3 hover:text-warm"
                    >
                      丢弃
                    </button>
                  </div>
                </div>
              ))}
              {topics.map((t) => (
                <div key={t.key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2">
                  <span className="min-w-0 flex-1 truncate text-ink">
                    <span className="mr-1.5 rounded bg-surface2 px-1.5 py-0.5 text-[10px] text-ink2">候选兴趣 · {t.hits}次</span>
                    {t.topic}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      disabled={inboxBusy !== null}
                      onClick={() => void runInbox(`tp-${t.key}`, () => api2.promoteMemoryTopic(t.key))}
                      className="rounded bg-accent2 px-2 py-0.5 text-white transition hover:opacity-90 disabled:opacity-50"
                    >
                      加为兴趣
                    </button>
                    <button
                      type="button"
                      disabled={inboxBusy !== null}
                      onClick={() => void runInbox(`tf-${t.key}`, () => api2.forgetMemoryTopic(t.key))}
                      className="text-ink3 hover:text-warm"
                    >
                      忽略
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        );
      })()}

      {/* 今日必做：先看要做什么，再看记了什么 */}
      <Top3Card items={view.top3 ?? []} pendingPlanId={pendingTop} onCheckin={top3Checkin} />

      {/* 三统计卡（窄屏两列，第三张跨满行） */}
      <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3">
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">今日笔数</div>
          <div className="num mt-1 text-xl font-semibold text-ink">{view.flows.length}</div>
        </div>
        <div className="rounded-xl border border-line bg-surface px-4 py-3">
          <div className="text-xs text-ink2">计划完成</div>
          <div className="num mt-1 text-xl font-semibold text-ink">
            {doneCount}
            <span className="text-sm font-normal text-ink3">/{todayPlans.length}</span>
          </div>
        </div>
        <div className="col-span-2 rounded-xl border border-line bg-surface px-4 py-3 md:col-span-1">
          <div className="text-xs text-ink2">连续活跃</div>
          <div className="num mt-1 text-xl font-semibold text-warm">{view.streakDays} 天</div>
          {(view.checkinStreakDays ?? 0) > 0 && (
            <div className="num mt-0.5 text-[11px] text-ink3">其中打卡连胜 {view.checkinStreakDays} 天</div>
          )}
        </div>
      </div>

      {/* 我的卡片（2026-10-12 工作台化一期；2026-12-26 P2 6 类活卡片 + Web 端直接创建） */}
      <section className="mb-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-ink">我的卡片</h2>
          <button
            type="button"
            onClick={() => setAddWidgetOpen((v) => !v)}
            className="text-xs text-accent transition hover:underline"
          >
            {addWidgetOpen ? "收起" : "＋ 添加卡片"}
          </button>
        </div>
        {addWidgetOpen && (
          <div className="mb-3 rounded-xl border border-line bg-surface p-3.5 text-xs">
            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  ["note", "便签"],
                  ["progress", "进度"],
                  ["metric", "账本指标"],
                  ["habit_grid", "习惯点阵"],
                  ["checklist", "清单"],
                  ["feed", "简报动态"],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setWKind(k)}
                  className={`rounded-full px-2.5 py-1 transition ${wKind === k ? "bg-accent2 font-medium text-white" : "border border-line text-ink2"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                value={wTitle}
                onChange={(e) => setWTitle(e.target.value)}
                placeholder="卡片标题"
                className="rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
              />
              {wKind === "metric" && (
                <>
                  <input
                    value={wCategory}
                    onChange={(e) => setWCategory(e.target.value)}
                    placeholder="账本分类（如：餐饮）"
                    className="rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                  />
                  <select
                    value={wPeriod}
                    onChange={(e) => setWPeriod(e.target.value as "today" | "week" | "month" | "year")}
                    className="rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink"
                  >
                    <option value="today">今日</option>
                    <option value="week">本周</option>
                    <option value="month">本月</option>
                    <option value="year">今年</option>
                  </select>
                </>
              )}
              {(wKind === "progress" || wKind === "metric") && (
                <div className="flex gap-2">
                  <input
                    value={wTarget}
                    onChange={(e) => setWTarget(e.target.value)}
                    placeholder={wKind === "metric" ? "目标/预算（可选）" : "目标值"}
                    inputMode="decimal"
                    className="num min-w-0 flex-1 rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                  />
                  <input
                    value={wUnit}
                    onChange={(e) => setWUnit(e.target.value)}
                    placeholder="单位"
                    className="w-20 rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent"
                  />
                </div>
              )}
              {(wKind === "note" || wKind === "checklist") && (
                <input
                  value={wText}
                  onChange={(e) => setWText(e.target.value)}
                  placeholder={wKind === "note" ? "正文内容" : "第一项待办（可选）"}
                  className="rounded-lg border border-line bg-surface2 px-2.5 py-1.5 text-sm text-ink outline-none focus:border-accent sm:col-span-2"
                />
              )}
            </div>
            <div className="mt-2.5 flex items-center gap-3">
              <button
                type="button"
                disabled={wBusy}
                onClick={() => void createWidget()}
                className="rounded-lg bg-accent2 px-3 py-1.5 font-medium text-white disabled:opacity-50"
              >
                {wBusy ? "创建中…" : "创建卡片"}
              </button>
              {wErr && <span className="text-warm">{wErr}</span>}
            </div>
          </div>
        )}
        {widgetsError ? (
          <div className="rounded-xl border border-line bg-surface px-4 py-3 text-sm text-ink3">卡片加载失败，稍后重试</div>
        ) : widgets.length > 0 ? (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {widgets.map((w) => (
              <WidgetCard key={w.id} widget={w} onChanged={() => { reloadWidgets(); void reload(); void reloadCockpit(); }} />
            ))}
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-3 text-sm text-ink3">
            还没有自定义卡片——点右上角「＋ 添加卡片」，或在对话里让助手帮你创建活卡片
          </div>
        )}
      </section>

      {/* 计划四段范围切换（2026-09-29 B4）：今天=今日应做（未来项移出）｜本周=+截止≤周日｜全部=+远期｜已完成=近 30 天存档 */}
      <section className="mb-6">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-ink">计划</h2>
          <div className="flex gap-1">
            {PLAN_TABS.map((t) => (
              <button
                key={t.key}
                className={`rounded-full px-2.5 py-1 text-xs transition ${planTab === t.key ? "bg-accent2 font-medium text-white" : "text-ink3 transition hover:text-ink"}`}
                onClick={() => setPlanTab(t.key)}
              >
                {t.label}
                {t.count > 0 && <span className="num ml-0.5 opacity-70">{t.count}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          {tabPlans.length === 0 && planTab === "today" && (
            <button
              type="button"
              onClick={() => {
                setPlanOpen(true);
                setQuickOpen(false);
              }}
              className="w-full rounded-xl border border-dashed border-line bg-surface px-4 py-3.5 text-left text-sm text-accent transition hover:border-accent hover:text-accent2"
            >
              ＋ 今天还没有计划——点这里直接建一条，或在微信/对话里随口说一句
            </button>
          )}
          {tabPlans.length === 0 && planTab !== "today" && (
            <div className="rounded-xl border border-dashed border-line bg-surface px-4 py-3.5 text-sm text-ink3">
              {planTab === "done" ? "最近 30 天还没有完成的计划" : "这个范围没有计划"}
            </div>
          )}
          {tabPlans.map((plan) => (
            <PlanRow
              key={plan.planId}
              plan={plan}
              viewDate={view.date}
              strip={cockpit?.habitStrips.find((s) => s.planId === plan.planId)}
              onChanged={refreshAll}
            />
          ))}
        </div>
      </section>

      {/* 今日记录 */}
      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink">今日记录</h2>
        <div className="divide-y divide-line rounded-xl border border-line bg-surface">
          {view.flows.length === 0 && (
            <button
              className="w-full px-4 py-3.5 text-left text-sm text-accent transition hover:text-accent2"
              onClick={() => setQuickOpen(true)}
            >
              今天还没有记录——记第一笔，哪怕只是一句心情
            </button>
          )}
          {view.flows.map((flow) => (
            <div key={flow.seq} className="group flex items-center gap-3 px-4 py-3">
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: catColor(flow.category) }}
                title={flow.category}
              />
              <div className="min-w-0 flex-1">
                <div className="whitespace-pre-wrap break-words text-[15px] text-ink">{flow.note ?? flow.category}</div>
                <div className="text-xs text-ink3">
                  {flow.category} · {hhmm(flow.time)}
                </div>
              </div>
              {flow.value !== undefined && (
                <span className="num text-[15px] font-medium text-ink">
                  {flow.value}
                  {flow.unit ?? ""}
                </span>
              )}
              <button
                disabled={voidingSeq === flow.seq}
                className="shrink-0 text-xs text-ink3 opacity-0 transition group-hover:opacity-100 hover:text-warm disabled:opacity-50"
                title="作废这一笔（留痕可审计）"
                onClick={async () => {
                  if (voidingSeq !== null) return;
                  setVoidingSeq(flow.seq);
                  try {
                    await api.voidRecord(flow.seq);
                    await refreshAll();
                  } catch (e) {
                    window.alert(String((e as Error).message));
                  } finally {
                    setVoidingSeq(null);
                  }
                }}
              >
                作废
              </button>
            </div>
          ))}
        </div>
        {view.totalByCategory.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2 text-xs text-ink3">
            {view.totalByCategory.map((c) => (
              <span key={c.category} className="rounded-md bg-surface2 px-2 py-1">
                {c.category} 合计 <b className="num">{c.total}</b> · {c.count} 笔
              </span>
            ))}
          </div>
        )}
      </section>

      {/* 往日回声（7 / 30 / 90 / 365 天前有痕迹才出现） */}
      {cockpit && cockpit.onThisDay.length > 0 && (
        <section className="mt-6">
          <h2 className="mb-2 text-sm font-semibold text-ink">往日回声</h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {cockpit.onThisDay.map((echo) => (
              <div key={echo.daysAgo} className="rounded-xl border border-line bg-surface px-4 py-3 text-xs">
                <div className="flex items-center justify-between text-ink3">
                  <span className="font-medium text-ink2">{echo.label}</span>
                  <span className="num">{echo.date}</span>
                </div>
                {echo.checkins.length > 0 && (
                  <div className="mt-2 text-ink2">完成：{echo.checkins.join("、")}</div>
                )}
                {echo.flows.length > 0 && (
                  <div className="mt-1.5 space-y-1 text-ink2">
                    {echo.flows.map((f, idx) => (
                      <div key={idx} className="truncate">
                        {f.category}
                        {f.note ? ` · ${f.note}` : ""}
                        {f.value !== undefined ? ` ${f.value}${f.unit ?? ""}` : ""}
                      </div>
                    ))}
                  </div>
                )}
                {echo.memoryNote && (
                  <div className="mt-2 rounded-md bg-surface2/70 px-2.5 py-1.5 text-ink3">“{echo.memoryNote}”</div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
