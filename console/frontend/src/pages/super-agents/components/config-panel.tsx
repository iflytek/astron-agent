import { GenerationBindings } from '@/components/model-generation-select';
import { type ReactElement, type RefObject } from 'react';
import { Alert, Button, Input, Select } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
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
  readonly onChange: (value: number | null) => void;
}

export function TimeoutField({
  label,
  accessibleLabel,
  value,
  defaultValue,
  disabled,
  onChange,
}: TimeoutFieldProps): ReactElement {
  const invalid = !validTimeout(value);
  return (
    <div className={styles.inlineSetting}>
      <label className={styles.inlineSettingRow}>
        <span className={styles.fieldLabel}>{label}（秒）</span>
        <Input
          type="number"
          min={1}
          step={1}
          className={styles.inlineNumberInput}
          aria-label={accessibleLabel ? accessibleLabel + '（秒）' : undefined}
          aria-invalid={invalid}
          status={invalid ? 'error' : undefined}
          placeholder={`默认 ${defaultValue}`}
          value={value ?? ''}
          disabled={disabled}
          onChange={event =>
            onChange(
              event.target.value === '' ? null : event.target.valueAsNumber
            )
          }
        />
      </label>
      {invalid && <small className={styles.fieldError}>请输入正整数</small>}
    </div>
  );
}

export interface ConfigPanelProps {
  readonly saved: SuperAgent;
  readonly draft: Draft;
  readonly dirty: boolean;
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
  readonly onSave: () => void;
}

export default function ConfigPanel({
  saved,
  draft,
  dirty,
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
  onSave,
}: ConfigPanelProps): ReactElement {
  return (
    <section className={styles.configPanel} aria-label="配置">
      <div className={styles.configScroll}>
        <div className={styles.configIntro}>
          <h2>
            配置
            <span className={styles.modeTag}>编排模式</span>
          </h2>
        </div>

        {saveError && (
          <Alert
            className={styles.configAlert}
            type="error"
            showIcon
            message={saveError}
            action={
              <Button
                size="small"
                onClick={onReadLatest}
                loading={readingRevision}
              >
                读取已保存的配置
              </Button>
            }
          />
        )}

        {latest && (
          <Alert
            className={styles.configAlert}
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
                  {latest.timeoutSeconds ?? latest.timeoutDefaults.runSeconds}{' '}
                  秒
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
                <Button size="small" onClick={onMergeLatest}>
                  将我的修改合并到最新配置
                </Button>
              </div>
            }
          />
        )}

        <div className={styles.formStack}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>名称</span>
            <Input
              className={styles.softInput}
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
              className={styles.softInput}
              value={draft.description}
              disabled={!saved.canEdit || saving}
              maxLength={255}
              autoSize={{ minRows: 2, maxRows: 4 }}
              placeholder="简要说明该 Super Agent 的适用场景"
              onChange={event => onUpdate({ description: event.target.value })}
            />
          </label>

          <label className={styles.field}>
            <span className={styles.fieldLabel}>路由模型</span>
            <Select
              className={styles.softSelect}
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

          <GenerationBindings
            value={draft.generationModels}
            disabled={!saved.canEdit || saving}
            onChange={generationModels => onUpdate({ generationModels })}
          />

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
              action={
                <Button size="small" onClick={onReloadModels}>
                  重试
                </Button>
              }
            />
          )}

          <TimeoutField
            label="整轮执行时限"
            value={draft.timeoutSeconds}
            defaultValue={saved.timeoutDefaults.runSeconds}
            disabled={!saved.canEdit || saving}
            onChange={timeoutSeconds => onUpdate({ timeoutSeconds })}
          />
        </div>

        <div className={styles.memberSection}>
          <div className={styles.memberSectionHeader}>
            <div className={styles.memberHeadingLine}>
              <h3>成员 Agent</h3>
              <span className={styles.memberCountChip}>
                {draft.members.length}
              </span>
            </div>
            {saved.canEdit && (
              <Button
                ref={addAgentRef}
                type="text"
                size="small"
                className={styles.addMemberBtn}
                icon={<PlusOutlined />}
                disabled={saving || adding}
                onClick={onOpenAddAgent}
              >
                添加
              </Button>
            )}
          </div>

          {draft.members.length ? (
            <ul className={styles.memberList}>
              {draft.members.map(member => (
                <li
                  key={member.agentId}
                  className={styles.memberRow}
                  data-unavailable={!member.available || undefined}
                >
                  <div className={styles.memberRowHead}>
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

                  <div className={styles.memberRowBody}>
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
          ) : saved.canEdit ? (
            <button
              type="button"
              className={styles.emptyMemberTrigger}
              disabled={saving || adding}
              onClick={onOpenAddAgent}
            >
              <span>未添加成员 Agent</span>
              <small>点击添加当前空间可用的普通 Agent</small>
            </button>
          ) : (
            <div className={styles.emptyMemberStatic}>未添加成员 Agent</div>
          )}
        </div>
      </div>

      {saved.canEdit && (
        <footer className={styles.configSaveBar}>
          <div className={styles.saveBarStatus} role="status">
            <strong>{dirty ? '有未保存更改' : '配置已保存'}</strong>
          </div>
          <Button
            type="primary"
            disabled={!dirty}
            loading={saving}
            onClick={onSave}
          >
            保存
          </Button>
        </footer>
      )}
    </section>
  );
}
