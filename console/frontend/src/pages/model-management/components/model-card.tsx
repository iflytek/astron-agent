import { shouldShowRequestError } from '@/utils/http-error';
import {
  useState,
  useMemo,
  useCallback,
  useEffect,
  useRef,
  JSX,
  Fragment,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Switch, message, Button } from 'antd';

import { DeleteModal, CreateModal } from './modal-component';
import StatusTag from './status-tag';
import { enabledModelAPI } from '@/services/model';
import { ModelInfo, CategoryNode, LLMSource } from '@/types/model';
import { ResponseBusinessError } from '@/types/global';
import styles from './model-card.module.scss';
import classNames from 'classnames';
import { getModelProviderLabel } from '../utils/provider';
import { defaultModelAvatar, getModelAvatar } from '../utils/model-avatar';
function collectNames(nodes: CategoryNode[] = []): string[] {
  const res: string[] = [];
  function dfs(list: CategoryNode[]): void {
    list.forEach(item => {
      res.push(item.name);
      if (item.children?.length) {
        dfs(item.children);
      }
    });
  }
  dfs(nodes);
  return res;
}

// 模型卡片头部组件
function ModelCardHeader({
  model,
  modelCategoryTags,
  modelScenarioTags,
  providerLabel,
  getModels,
}: {
  model: ModelInfo;
  modelCategoryTags: string[];
  modelScenarioTags: string[];
  providerLabel: string;
  getModels: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(model.enabled);
  const [updating, setUpdating] = useState(false);
  const confirmedEnabledRef = useRef(model.enabled);
  const pendingExpectedRef = useRef<boolean | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const prevModelRef = useRef(model);

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      submittingRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const prev = prevModelRef.current;
    prevModelRef.current = model;
    if (prev.id !== model.id || prev.llmSource !== model.llmSource) {
      requestSeqRef.current += 1;
      submittingRef.current = false;
      pendingExpectedRef.current = null;
      confirmedEnabledRef.current = model.enabled;
      setUpdating(false);
      setEnabled(model.enabled);
      return;
    }
    if (prev === model || submittingRef.current) return;
    if (pendingExpectedRef.current !== null) {
      if (model.enabled !== pendingExpectedRef.current) return;
      pendingExpectedRef.current = null;
    }
    confirmedEnabledRef.current = model.enabled;
    setEnabled(model.enabled);
  }, [model]);
  return (
    <div className={styles.identity}>
      <div className={`flex items-center ${styles.modelCardHeader}`}>
        <div className={styles.icon}>
          <img
            src={getModelAvatar(model)}
            alt=""
            className="w-9 h-9 object-contain"
            onError={event => {
              if (
                event.currentTarget.getAttribute('src') !== defaultModelAvatar
              ) {
                event.currentTarget.src = defaultModelAvatar;
              }
            }}
          />
        </div>
        <div className={styles.identityText}>
          <span className={styles.modelCardTitle}>{model.name}</span>
          <StatusTag status={model.shelfStatus} />
          <p className="text-sm text-gray-500 flex flex-wrap gap-x-2 gap-2 mt-2">
            <span className={classNames(styles.modelTag, styles.category)}>
              {providerLabel}
            </span>
            <span className={styles.modelTag}>
              {t('model.' + (model.operation || 'chat'))}
            </span>
            {modelCategoryTags
              .filter(name => name !== t('model.other'))
              .map(name => (
                <span
                  key={name}
                  className={classNames(styles.modelTag, styles.category)}
                >
                  {name}
                </span>
              ))}
            {modelScenarioTags
              .filter(name => name !== t('model.other'))
              .map(name => (
                <span
                  key={name}
                  className={styles.modelTag}
                  style={{ color: '#000000' }}
                >
                  {name}
                </span>
              ))}
          </p>
        </div>
      </div>
      {model.llmSource === LLMSource.CUSTOM && (
        <Switch
          aria-label={`启用模型 ${model.name}`}
          loading={updating}
          disabled={updating}
          size="small"
          checked={enabled}
          onChange={(checked, e) => {
            e.stopPropagation();
            if (submittingRef.current || updating) return;
            const seq = ++requestSeqRef.current;
            submittingRef.current = true;
            setEnabled(checked);
            setUpdating(true);
            enabledModelAPI(
              model.id,
              model.llmSource,
              checked ? 'enable' : 'disable'
            )
              .then(() => {
                getModels();
                if (!mountedRef.current || seq !== requestSeqRef.current)
                  return;
                confirmedEnabledRef.current = checked;
                pendingExpectedRef.current = checked;
                setEnabled(checked);
                message.success(
                  checked
                    ? t('model.modelEnableSuccess')
                    : t('model.modelDisableSuccess')
                );
              })
              .catch((error: ResponseBusinessError) => {
                if (!mountedRef.current || seq !== requestSeqRef.current)
                  return;
                setEnabled(confirmedEnabledRef.current);
                shouldShowRequestError(error) && message.error(error.message);
              })
              .finally(() => {
                if (!mountedRef.current || seq !== requestSeqRef.current)
                  return;
                submittingRef.current = false;
                setUpdating(false);
              });
          }}
        />
      )}
    </div>
  );
}

// 模型卡片底部组件
function ModelCardFooter({
  bottomTexts,
  model,
  setModelId,
  setCreateModal,
  setDeleteModal,
  createModal,
  deleteModal,
  modelId,
  categoryTree,
  getModels,
}: {
  bottomTexts: (string | false | undefined)[];
  model: ModelInfo;
  setModelId: (id: number | undefined) => void;
  setCreateModal: (show: boolean) => void;
  setDeleteModal: (show: boolean) => void;
  createModal: boolean;
  deleteModal: boolean;
  modelId: number | undefined;
  categoryTree?: CategoryNode[];
  getModels: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  return (
    <>
      <div className="flex justify-between items-center mt-auto pt-3">
        <span
          className={styles.modelInfo}
          title={bottomTexts.join(' \u00A0\u00A0|\u00A0\u00A0 ')}
        >
          {bottomTexts.map((t, index) => (
            <Fragment key={index}>
              <span>{t}</span>
              {index < bottomTexts.length - 1 && (
                <span className={styles.modelInfoDivider}></span>
              )}
            </Fragment>
          ))}
          {/* {bottomTexts.join(' \u00A0\u00A0|\u00A0\u00A0 ')} */}
        </span>
      </div>
      {model.llmSource === LLMSource.CUSTOM && (
        <div className={styles.actions}>
          <Button
            type="link"
            onClick={() => {
              setModelId(model.id);
              setCreateModal(true);
            }}
          >
            {t('model.editAction')}
          </Button>
          <Button type="text" danger onClick={() => setDeleteModal(true)}>
            {t('model.deleteAction')}
          </Button>
        </div>
      )}
      {createModal && (
        <CreateModal
          setCreateModal={setCreateModal}
          getModels={getModels}
          modelId={modelId?.toString() || ''}
          categoryTree={categoryTree}
        />
      )}
      {deleteModal && (
        <DeleteModal
          msg={t('model.deleteWarning')}
          setDeleteModal={setDeleteModal}
          currentModel={model}
          getModels={getModels}
        />
      )}
    </>
  );
}

interface ModelCardProps {
  model: ModelInfo;
  categoryTree?: CategoryNode[];
  getModels: () => void;
  showShelfOnly: boolean;
}
// 卡片组件
function ModelCard({
  model,
  categoryTree,
  getModels,
}: ModelCardProps): JSX.Element {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [createModal, setCreateModal] = useState(false);
  const [deleteModal, setDeleteModal] = useState(false);

  const [modelId, setModelId] = useState<number | undefined>();

  // 提取标签逻辑
  const getTags = useCallback(
    (keys: string[]): string[] => {
      const tags: string[] = [];
      keys.forEach(key => {
        const node = model.categoryTree?.find(
          (n: CategoryNode) => n.key === key
        );
        if (node) {
          tags.push(...collectNames(node.children));
        }
      });
      return tags.filter((v, i, arr) => arr.indexOf(v) === i);
    },
    [model.categoryTree]
  );

  const modelCategoryTags = useMemo(
    () => getTags(['modelCategory']),
    [getTags]
  );
  const modelScenarioTags = useMemo(
    () => getTags(['modelScenario']),
    [getTags]
  );
  const modelProvider = useMemo(() => getTags(['modelProvider']), [getTags]);
  const providerLabel = useMemo(() => {
    return model.provider
      ? getModelProviderLabel(model.provider)
      : getModelProviderLabel(modelProvider?.[0]);
  }, [model.provider, modelProvider]);
  const languageSupport = useMemo(
    () => getTags(['languageSupport']),
    [getTags]
  );
  const contextLengthTag = useMemo(
    () => getTags(['contextLengthTag']),
    [getTags]
  );

  const formatDate = (d: Date): string => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };

  const bottomTexts = [
    providerLabel,
    languageSupport?.[0] && `${t('model.language')}${languageSupport[0]}`,
    contextLengthTag?.[0] &&
      `${t('model.contextLengthLabel')}${contextLengthTag[0]}`,
    model.updateTime &&
      `${formatDate(new Date(model.updateTime))} ${t('model.updated')}`,
  ].filter(Boolean);

  const handleUse = (): void => {
    navigate(
      `/management/model/detail/${model.id}?llmSource=${model.llmSource}`,
      { state: { model, bottomTexts } }
    );
  };

  return (
    <article className={styles.modelCard}>
      <ModelCardHeader
        model={model}
        modelCategoryTags={modelCategoryTags}
        modelScenarioTags={modelScenarioTags}
        providerLabel={providerLabel}
        getModels={getModels}
      />

      {/* 描述 */}
      {model.desc?.trim() && (
        <p
          className={styles.modelDesc}
          title={model.desc} // 原生浏览器提示
        >
          {model.desc}
        </p>
      )}

      <Button type="link" className={styles.detailButton} onClick={handleUse}>
        查看详情
      </Button>
      <ModelCardFooter
        bottomTexts={bottomTexts}
        model={model}
        setModelId={setModelId}
        setCreateModal={setCreateModal}
        setDeleteModal={setDeleteModal}
        createModal={createModal}
        deleteModal={deleteModal}
        modelId={modelId}
        categoryTree={categoryTree}
        getModels={getModels}
      />
    </article>
  );
}

export default ModelCard;
