import { useId, useState, type ReactElement } from 'react';
import { Button } from 'antd';
import {
  ApartmentOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  DatabaseOutlined,
  ExclamationCircleFilled,
  FolderOpenOutlined,
  LoadingOutlined,
  RightOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import MarkdownRender from '@/components/markdown-render';
import SuperAgentIcon from '@/components/super-agent-icon';
import type { Dispatch, MemberActivity } from '@/services/super-agents';
import styles from '../workspace.module.scss';

export const RUN_STATUS_LABELS: Record<string, string> = {
  queued: '待执行',
  pending: '待执行',
  running: '执行中',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  timeout: '已超时',
  unavailable: '不可用',
  blocked: '前置任务未完成',
  cancelled: '已停止',
  interrupted: '连接已中断，请核对本轮结果',
};

export function isPendingTaskStatus(status: string): boolean {
  return status === 'queued' || status === 'pending' || status === 'running';
}

export interface ExecutionSummary {
  readonly total: number;
  readonly completed: number;
  readonly running: number;
  readonly queued: number;
  readonly issues: number;
  readonly tone: 'running' | 'completed' | 'warning';
}

export function summarizeMemberExecution(
  tasks: readonly Dispatch[],
  active: boolean
): ExecutionSummary {
  let completed = 0;
  let running = 0;
  let queued = 0;
  let issues = 0;
  for (const task of tasks) {
    if (task.status === 'completed') completed += 1;
    else if (task.status === 'running') running += 1;
    else if (task.status === 'queued' || task.status === 'pending') queued += 1;
    else issues += 1;
  }
  const incomplete = issues > 0 || running > 0 || queued > 0;
  const tone: ExecutionSummary['tone'] = active
    ? 'running'
    : incomplete
      ? 'warning'
      : 'completed';
  return {
    total: tasks.length,
    completed,
    running,
    queued,
    issues,
    tone,
  };
}

function statusCategory(
  status: string
): 'running' | 'completed' | 'queued' | 'warning' | 'error' {
  if (status === 'completed') return 'completed';
  if (status === 'running') return 'running';
  if (status === 'queued' || status === 'pending') return 'queued';
  if (status === 'failed') return 'error';
  return 'warning';
}

function StatusNodeIcon({ status }: { readonly status: string }): ReactElement {
  if (status === 'completed') return <CheckCircleFilled />;
  if (status === 'running') return <LoadingOutlined />;
  if (status === 'queued' || status === 'pending')
    return <ClockCircleOutlined />;
  return <ExclamationCircleFilled />;
}

function memberInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'A';
  return Array.from(trimmed).slice(0, 2).join('').toUpperCase();
}

interface MemberNodeProps {
  readonly task: Dispatch;
  readonly index: number;
  readonly members: ReadonlyMap<string, Dispatch>;
  readonly activity: readonly MemberActivity[];
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly openFiles: (task: Dispatch) => void;
}

function MemberExecutionNode({
  task,
  index,
  members,
  activity,
  expanded,
  onToggle,
  openFiles,
}: MemberNodeProps): ReactElement {
  const dependencies = task.dependsOn || [];
  const waitingForInput = dependencies.some(depId => {
    const source = members.get(depId);
    return !source || isPendingTaskStatus(source.status);
  });
  const result = activity.find(item => item.kind === 'result');
  const steps = activity.filter(item => item.kind !== 'result');
  const toolCount = steps.filter(step => step.kind === 'tool').length;
  const knowledgeCount = steps.filter(step => step.kind === 'knowledge').length;
  const statusLabel =
    task.status === 'queued' && waitingForInput
      ? '等待前置任务'
      : task.status === 'interrupted'
        ? '已中断'
        : RUN_STATUS_LABELS[task.status] || task.status;
  const category = statusCategory(task.status);
  const detailsId = useId();

  return (
    <li className={styles.timelineNode} data-category={category}>
      <span
        className={styles.timelineDot}
        data-category={category}
        aria-hidden="true"
      >
        <StatusNodeIcon status={task.status} />
      </span>
      <div
        className={styles.timelineCard}
        data-expanded={expanded || undefined}
        data-category={category}
      >
        <button
          type="button"
          className={styles.timelineTrigger}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={onToggle}
        >
          <span className={styles.memberAvatar} aria-hidden="true">
            {memberInitials(task.name)}
          </span>
          <div className={styles.timelineMain}>
            <div className={styles.timelineTitleRow}>
              <strong className={styles.memberTitle}>{task.name}</strong>
              <span className={styles.stepOrder}>#{index + 1}</span>
              {dependencies.length > 0 && (
                <span className={styles.metaPill}>
                  <ApartmentOutlined />
                  {waitingForInput ? '等待依赖' : '承接上游'}
                </span>
              )}
              {toolCount > 0 && (
                <span className={styles.metaPill}>
                  <ToolOutlined />
                  {toolCount} 次工具
                </span>
              )}
              {knowledgeCount > 0 && (
                <span className={styles.metaPill}>
                  <DatabaseOutlined />
                  知识检索
                </span>
              )}
            </div>
            {task.task && <p className={styles.timelinePreview}>{task.task}</p>}
          </div>
          <div className={styles.timelineRight}>
            <span className={styles.statusPill} data-category={category}>
              <StatusNodeIcon status={task.status} />
              {statusLabel}
            </span>
            <RightOutlined
              className={styles.chevron}
              data-expanded={expanded || undefined}
            />
          </div>
        </button>

        {expanded && (
          <div id={detailsId} className={styles.timelineBody}>
            {dependencies.length > 0 && (
              <div className={styles.dependencyBar}>
                <span className={styles.dependencyLabel}>
                  <ApartmentOutlined />
                  {waitingForInput ? '前置依赖' : '结果来源'}
                </span>
                <div className={styles.dependencyChips}>
                  {dependencies.map(depId => (
                    <span key={depId} className={styles.dependencyChip}>
                      {members.get(depId)?.name || depId}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(task.task || task.reason) && (
              <div className={styles.assignmentBox}>
                {task.task && (
                  <div className={styles.assignmentRow}>
                    <span className={styles.detailLabel}>委派任务</span>
                    <p className={styles.assignment}>{task.task}</p>
                  </div>
                )}
                {task.reason && (
                  <div className={styles.assignmentRow}>
                    <span className={styles.detailLabel}>调度说明</span>
                    <p className={styles.muted}>{task.reason}</p>
                  </div>
                )}
              </div>
            )}

            {steps.length > 0 && (
              <div className={styles.activitySection}>
                <span className={styles.detailLabel}>执行轨迹</span>
                <ol className={styles.activityTimeline} aria-label="工具活动">
                  {steps.map((step, stepIndex) => (
                    <li key={stepIndex} className={styles.activityStep}>
                      <span
                        className={styles.activityMarker}
                        aria-hidden="true"
                      />
                      {step.kind === 'tool' ? (
                        <span>
                          调用工具{' '}
                          {step.name && (
                            <code className={styles.toolCode}>{step.name}</code>
                          )}
                        </span>
                      ) : step.kind === 'knowledge' ? (
                        <span>检索知识库</span>
                      ) : (
                        <span className={styles.muted}>
                          已达到工具活动显示上限
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {result?.kind === 'result' && (
              <div className={styles.memberResult}>
                <h4 className={styles.detailLabel}>成员输出</h4>
                <div className={styles.memberResultContent}>
                  <MarkdownRender content={result.content} isSending={false} />
                </div>
              </div>
            )}

            {task.hasWorkspace && (
              <div className={styles.workspaceAction}>
                <Button
                  size="small"
                  icon={<FolderOpenOutlined />}
                  onClick={() => openFiles(task)}
                >
                  打开成员工作区
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

export interface MemberExecutionPanelProps {
  readonly tasks: readonly Dispatch[];
  readonly members: ReadonlyMap<string, Dispatch>;
  readonly activityMap: ReadonlyMap<string, MemberActivity[]>;
  readonly active: boolean;
  readonly progressText: string;
  readonly defaultExpanded?: boolean;
  readonly openFiles: (task: Dispatch) => void;
}

export default function MemberExecutionPanel({
  tasks,
  members,
  activityMap,
  active,
  progressText,
  defaultExpanded = false,
  openFiles,
}: MemberExecutionPanelProps): ReactElement {
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>(() =>
    defaultExpanded
      ? Object.fromEntries(tasks.map(task => [task.taskId, true]))
      : {}
  );
  const summary = summarizeMemberExecution(tasks, active);
  const allExpanded =
    tasks.length > 0 && tasks.every(task => Boolean(expandedMap[task.taskId]));

  const toggleAll = () => {
    if (allExpanded) {
      setExpandedMap({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const task of tasks) next[task.taskId] = true;
    setExpandedMap(next);
  };

  const toggleOne = (taskId: string) => {
    setExpandedMap(previous => ({
      ...previous,
      [taskId]: !previous[taskId],
    }));
  };

  const headline = active
    ? progressText
    : summary.completed < summary.total
      ? `成员执行 · ${summary.completed}/${summary.total} 已完成`
      : `成员执行完成 · 共 ${summary.total} 项任务`;

  return (
    <section
      className={styles.orchestrationCard}
      aria-label="成员执行"
      data-tone={summary.tone}
    >
      <header className={styles.orchestrationHeader}>
        <div className={styles.orchestrationTitle}>
          <SuperAgentIcon size="sm" variant="plain" />
          <span
            className={styles.pulseDot}
            data-tone={summary.tone}
            aria-hidden="true"
          />
          <h3 aria-live={active ? 'polite' : undefined}>{headline}</h3>
        </div>
        <div className={styles.orchestrationMeta}>
          {summary.running > 0 && (
            <span className={styles.summaryChip} data-category="running">
              {summary.running} 执行中
            </span>
          )}
          {summary.queued > 0 && (
            <span className={styles.summaryChip} data-category="queued">
              {summary.queued} 待执行
            </span>
          )}
          {summary.completed > 0 && (
            <span className={styles.summaryChip} data-category="completed">
              {summary.completed} 已完成
            </span>
          )}
          {summary.issues > 0 && (
            <span className={styles.summaryChip} data-category="warning">
              {summary.issues} 异常
            </span>
          )}
          <button
            type="button"
            className={styles.expandToggle}
            onClick={toggleAll}
          >
            {allExpanded ? '全部收起' : '全部展开'}
          </button>
        </div>
      </header>
      <ol className={styles.timelineList}>
        {tasks.map((task, index) => (
          <MemberExecutionNode
            key={task.taskId}
            task={task}
            index={index}
            members={members}
            activity={activityMap.get(task.taskId) || []}
            expanded={Boolean(expandedMap[task.taskId])}
            onToggle={() => toggleOne(task.taskId)}
            openFiles={openFiles}
          />
        ))}
      </ol>
    </section>
  );
}
