import { useEffect, useState, type ReactElement } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Input,
  Pagination,
  Spin,
} from 'antd';
import { Link } from 'react-router-dom';
import { errorText } from '@/pages/agents/errors';
import {
  listCandidates,
  type Candidate,
  type Member,
} from '@/services/super-agents';
import styles from '../workspace.module.scss';

const candidatePageSize = 20;

export interface CandidatePickerProps {
  readonly members: readonly Member[];
  readonly onConfirm: (chosen: Candidate[]) => void;
  readonly onClosed: () => void;
}

export default function CandidatePicker({
  members,
  onConfirm,
  onClosed,
}: CandidatePickerProps): ReactElement {
  const [open, setOpen] = useState(true);
  const [input, setInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState<Candidate[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    listCandidates(search, page, candidatePageSize)
      .then(value => {
        if (!active) return;
        setCandidates(value.records);
        setTotal(value.total);
      })
      .catch(reason => {
        if (active) setError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [search, page, retry]);

  return (
    <Drawer
      title="添加成员 Agent"
      rootClassName={styles.superDrawer}
      open={open}
      width="min(500px, 100vw)"
      onClose={() => {
        setOpen(false);
      }}
      afterOpenChange={visible => {
        if (!visible) onClosed();
      }}
      footer={
        <div className={styles.pickerFooter}>
          <span className={styles.muted}>
            {selected.length
              ? `已选择 ${selected.length} 个成员`
              : '勾选当前空间可用的普通 Agent'}
          </span>
          <div className={styles.composerActions}>
            <Button
              onClick={() => {
                setOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              type="primary"
              disabled={!selected.length}
              onClick={() => {
                onConfirm(selected);
                setOpen(false);
              }}
            >
              添加{selected.length ? ' ' + selected.length + ' 个 Agent' : ''}
            </Button>
          </div>
        </div>
      }
    >
      <Input.Search
        allowClear
        aria-label="搜索可添加的 Agent"
        placeholder="搜索 Agent 名称"
        value={input}
        onChange={event => {
          setInput(event.target.value);
          if (!event.target.value) {
            setSearch('');
            setPage(1);
          }
        }}
        onSearch={value => {
          setSearch(value.trim());
          setPage(1);
        }}
      />
      {loading ? (
        <div className={styles.pickerState}>
          <Spin aria-label="正在读取候选 Agent" />
        </div>
      ) : error ? (
        <Alert
          className={styles.pickerState}
          type="error"
          showIcon
          message="无法读取候选 Agent"
          description={error}
          action={
            <Button onClick={() => setRetry(count => count + 1)}>重试</Button>
          }
        />
      ) : candidates.length ? (
        <ul className={styles.candidates}>
          {candidates.map(candidate => {
            const added = members.some(
              member => member.agentId === candidate.agentId
            );
            const checked =
              added ||
              selected.some(member => member.agentId === candidate.agentId);
            return (
              <li
                key={candidate.agentId}
                className={styles.candidateCard}
                data-selected={checked && !added ? 'true' : undefined}
                data-disabled={
                  added || !candidate.available ? 'true' : undefined
                }
              >
                <Checkbox
                  checked={checked}
                  disabled={added || !candidate.available}
                  onChange={event => {
                    const isChecked = event.target.checked;
                    setSelected(previous =>
                      isChecked
                        ? [...previous, candidate]
                        : previous.filter(
                            member => member.agentId !== candidate.agentId
                          )
                    );
                  }}
                >
                  <div className={styles.candidateMeta}>
                    <strong>{candidate.name}</strong>
                    {added ? (
                      <span className={styles.candidateTag}>已添加</span>
                    ) : !candidate.available ? (
                      <span className={styles.candidateWarnTag}>
                        {candidate.unavailableReason || '当前不可用'}
                      </span>
                    ) : (
                      <span className={styles.candidateReadyTag}>可添加</span>
                    )}
                  </div>
                </Checkbox>
                {candidate.description && (
                  <p className={styles.candidateDesc}>
                    {candidate.description}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <div className={styles.pickerState}>
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              search ? '未找到匹配的 Agent' : '当前空间还没有普通 Agent'
            }
          >
            <div className={styles.pickerEmptyActions}>
              <Link to="/space/agent">前往普通 Agent 目录</Link>
              <Button type="link" onClick={() => setRetry(count => count + 1)}>
                刷新候选
              </Button>
            </div>
          </Empty>
        </div>
      )}
      {!loading && !error && total > candidatePageSize && (
        <div className={styles.pickerPagination}>
          <Pagination
            current={page}
            pageSize={candidatePageSize}
            total={total}
            showSizeChanger={false}
            onChange={setPage}
          />
        </div>
      )}
    </Drawer>
  );
}
