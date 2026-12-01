import { type ReactElement, type RefObject } from 'react';
import { Alert, Button, Empty, Input, Select } from 'antd';
import {
  ClockCircleOutlined,
  DeleteOutlined,
  PlusOutlined,
  RobotOutlined,
  SlidersOutlined,
  TeamOutlined,
} from '@ant-design/icons';
import type { Draft, SuperAgent } from '@/services/super-agents';
import styles from '../workspace.module.scss';

export function validTimeout(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 1);
}

interface TimeoutFieldProps {
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly value: number | null;
  readonly defaultValue: number;
  readonly disabled: boolean;
  readonly compact?: boolean;
  readonly onChange: (value: number | null) => void;
}

export function TimeoutField({
  label,
  accessibleLabel,
  value,
  defaultValue,
  disabled,
  compact = false,
  onChange,
}: TimeoutFieldProps): ReactElement {
  const invalid = !validTimeout(value);
  return (
    <label className={compact ? styles.compactField : styles.field}>
      <span className={styles.fieldLabel}>
        <ClockCircleOutlined className={styles.fieldIcon} />
        {label}（秒）
      </span>
      <Input
        type="number"
        min={1}
        step={1}
        aria-label={accessibleLabel ? accessibleLabel + '（秒）' : undefined}
        aria-invalid={invalid}
        status={invalid ? 'error' : undefined}
        placeholder={`默认 ${defaultValue} 秒`}
        value={value ?? ''}
        disabled={disabled}
        onChange={event =>
          onChange(
            event.target.value === '' ? null : event.target.valueAsNumber
          )
        }
      />
      <small className={invalid ? styles.fieldError : styles.muted}>
        {invalid ? '请输入正整数' : `留空使用默认值 ${defaultValue} 秒`}
      </small>
    </label>
  );
}

export interface ConfigPanelProps {
  readonly saved: SuperAgent;
  readonly draft: Draft;
  readonly models: readonly { id: number; name: string }[];
  readonly latest: SuperAgent | null;
  readonly saveError: string;
  readonly modelError: string;
  readonly nameError: boolean;
  readonly saving: boolean;
  readonly adding: boolean;
  readonly readingRevision: boolean;
  readonly addAgentRef: RefObject<HTMLButtonElement>;
  readonly onUpdate: (changes: Partial<Draft>) => void;
  readonly onClearNameError: () => void;
  readonly onOpenAddAgent: () => void;
  readonly onReloadModels: () => void;
  readonly onReadLatest: () => void;
  readonly onMergeLatest: () => void;
}

export default function ConfigPanel({
  saved,
  draft,
  models,
  latest,
  saveError,
  modelError,
  nameError,
  saving,
  adding,
  readingRevision,
  addAgentRef,
  onUpdate,
  onClearNameError,
  onOpenAddAgent,
  onReloadModels,
  onReadLatest,
  onMergeLatest,
}: ConfigPanelProps): ReactElement {
  return (
    <section className={styles.configuration} aria-label="配置">
      {saveError && (
        <Alert
          type="error"
          showIcon
          message={saveError}
          action={
            <Button onClick={onReadLatest} loading={readingRevision}>
              读取已保存的配置
            </Button>
          }
        />
      )}

      {latest && (
        <Alert
          type="info"
          showIcon
          message="已保存的配置"
          description={
            <div className={styles.conflictDetail}>
              <p>
                {latest.name}
                {latest.description ? ' · ' + latest.description : ''}
              </p>
              <p>
                路由模型 ·{' '}
                {models.find(model => model.id === latest.modelId)?.name ||
                  '未配置'}
              </p>
              <p>
                整轮执行时限 ·{' '}
                {latest.timeoutSeconds ?? latest.timeoutDefaults.runSeconds} 秒
              </p>
              <ul>
                {latest.members.map(member => (
                  <li key={member.agentId}>
                    {member.name} · {member.responsibility || '未填写分工'} ·{' '}
                    {member.timeoutSeconds ??
                      latest.timeoutDefaults.memberSeconds}{' '}
                    秒
                  </li>
                ))}
              </ul>
              <p>
                仅合并你编辑过的字段。若同一字段也被别人修改，将保留你的值。请核对后再保存。
              </p>
              <Button onClick={onMergeLatest}>将我的修改合并到最新配置</Button>
            </div>
          }
        />
      )}

      <div className={styles.configCard}>
        <div className={styles.configCardHeader}>
          <span className={styles.sectionBadge} aria-hidden="true">
            <RobotOutlined />
          </span>
          <div>
            <h2>基础信息</h2>
            <p className={styles.cardHint}>
              定义 Super Agent 的名称与核心职责定位
            </p>
          </div>
        </div>
        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>名称</span>
            <Input
              required
              value={draft.name}
              disabled={!saved.canEdit || saving}
              maxLength={48}
              status={nameError ? 'error' : undefined}
              aria-invalid={nameError}
              onChange={event => {
                onUpdate({ name: event.target.value });
                onClearNameError();
              }}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>用途描述（选填）</span>
            <Input.TextArea
              value={draft.description}
              disabled={!saved.canEdit || saving}
              maxLength={255}
              rows={2}
              placeholder="简要说明该 Super Agent 的适用场景和协作目标"
              onChange={event => onUpdate({ description: event.target.value })}
            />
          </label>
        </div>
      </div>

      <div className={styles.configCard}>
        <div className={styles.configCardHeader}>
          <span className={styles.sectionBadge} aria-hidden="true">
            <SlidersOutlined />
          </span>
          <div>
            <h2>路由与执行时限</h2>
            <p className={styles.cardHint}>
              选择负责意图拆解、任务委派与汇总答复的零工具路由模型
            </p>
          </div>
        </div>
        <div className={styles.fields}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>路由模型</span>
            <Select
              aria-label="路由模型"
              value={draft.modelId ?? undefined}
              options={models.map(model => ({
                label: model.name,
                value: model.id,
              }))}
              placeholder="选择路由模型"
              disabled={!saved.canEdit || saving || Boolean(modelError)}
              allowClear
              onChange={value => onUpdate({ modelId: value ?? null })}
            />
          </label>
          {saved.modelUnavailableReason &&
            saved.modelId &&
            draft.modelId === saved.modelId && (
              <Alert
                type="warning"
                showIcon
                message={saved.modelUnavailableReason}
              />
            )}
          {modelError && (
            <Alert
              type="error"
              message="无法读取模型"
              description={modelError}
              action={<Button onClick={onReloadModels}>重试</Button>}
            />
          )}
          <TimeoutField
            label="整轮执行时限"
            value={draft.timeoutSeconds}
            defaultValue={saved.timeoutDefaults.runSeconds}
            disabled={!saved.canEdit || saving}
            onChange={timeoutSeconds => onUpdate({ timeoutSeconds })}
          />
          <p className={styles.policyNote}>
            整轮时限包含路由和排队。成员从启动时计时，最多使用整轮剩余时间。
          </p>
        </div>
      </div>

      <div className={styles.configCard}>
        <div className={styles.membersHeader}>
          <div className={styles.configCardHeader}>
            <span className={styles.sectionBadge} aria-hidden="true">
              <TeamOutlined />
            </span>
            <div>
              <div className={styles.memberHeadingLine}>
                <h2>成员 Agent</h2>
                <span className={styles.memberCountPill}>
                  {draft.members.length} 个成员
                </span>
              </div>
              <p className={styles.cardHint}>
                Super Agent 按成员分工分配任务。普通 Agent
                保存后，下一轮使用最新配置。
              </p>
            </div>
          </div>
          {saved.canEdit && (
            <Button
              ref={addAgentRef}
              icon={<PlusOutlined />}
              disabled={saving || adding}
              onClick={onOpenAddAgent}
            >
              添加 Agent
            </Button>
          )}
        </div>

        {draft.members.length ? (
          <ul className={styles.memberCards}>
            {draft.members.map(member => (
              <li
                key={member.agentId}
                className={styles.memberCard}
                data-unavailable={!member.available || undefined}
              >
                <div className={styles.memberCardHead}>
                  <div className={styles.memberTitleGroup}>
                    <span className={styles.memberBadge} aria-hidden="true">
                      {Array.from(member.name.trim())
                        .slice(0, 2)
                        .join('')
                        .toUpperCase() || 'A'}
                    </span>
                    <div className={styles.memberTitleText}>
                      <div className={styles.memberNameRow}>
                        <strong>{member.name}</strong>
                        <span
                          className={`${styles.memberAvailability} ${
                            member.available
                              ? styles.availabilityOk
                              : styles.availabilityWarn
                          }`}
                        >
                          {member.available ? '可用' : '不可用'}
                        </span>
                      </div>
                      {member.description && (
                        <p className={styles.memberDesc}>
                          {member.description}
                        </p>
                      )}
                    </div>
                  </div>
                  {saved.canEdit && (
                    <Button
                      type="text"
                      size="small"
                      danger
                      icon={<DeleteOutlined />}
                      disabled={saving}
                      onClick={() =>
                        onUpdate({
                          members: draft.members.filter(
                            item => item.agentId !== member.agentId
                          ),
                        })
                      }
                      aria-label={'移除 ' + member.name}
                    >
                      移除
                    </Button>
                  )}
                </div>

                {!member.available && (
                  <p role="status" className={styles.unavailableBanner}>
                    {member.unavailableReason || '成员不可用'}
                  </p>
                )}

                <div className={styles.memberCardBody}>
                  <label className={styles.field}>
                    <span className={styles.fieldLabel}>负责的任务</span>
                    <Input.TextArea
                      value={member.responsibility}
                      placeholder="例如，查找报销政策和对应条款"
                      aria-label={member.name + ' 负责的任务'}
                      disabled={!saved.canEdit || saving}
                      maxLength={500}
                      autoSize={{ minRows: 2, maxRows: 5 }}
                      onChange={event => {
                        const responsibility = event.target.value;
                        onUpdate({
                          members: draft.members.map(item =>
                            item.agentId === member.agentId
                              ? { ...item, responsibility }
                              : item
                          ),
                        });
                      }}
                    />
                  </label>
                  <TimeoutField
                    label="成员执行时限"
                    accessibleLabel={member.name + ' 执行时限'}
                    value={member.timeoutSeconds}
                    defaultValue={saved.timeoutDefaults.memberSeconds}
                    disabled={!saved.canEdit || saving}
                    compact
                    onChange={timeoutSeconds =>
                      onUpdate({
                        members: draft.members.map(item =>
                          item.agentId === member.agentId
                            ? { ...item, timeoutSeconds }
                            : item
                        ),
                      })
                    }
                  />
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className={styles.emptyMembers}>
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="还没有成员 Agent，点击右上角添加可用成员"
            />
          </div>
        )}
      </div>
    </section>
  );
}
