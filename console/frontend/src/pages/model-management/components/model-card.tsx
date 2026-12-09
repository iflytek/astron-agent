import { useState, useMemo, useCallback, JSX, Fragment } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Switch, Button } from 'antd';

import { DeleteModal, CreateModal } from './modal-component';
import StatusTag from './status-tag';
import { ModelInfo, CategoryNode, LLMSource } from '@/types/model';
import styles from './model-card.module.scss';
import classNames from 'classnames';
import { getModelProviderLabel } from '../utils/provider';
import { defaultModelAvatar, getModelAvatar } from '../utils/model-avatar';
import type { ModelEnabledIdentity } from '../context/model-context';
import type { ToggleModelEnabledOptions } from '../hooks/use-model-operations';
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
  pendingEnabled,
  onToggleEnabled,
}: {
  model: ModelInfo;
  modelCategoryTags: string[];
  modelScenarioTags: string[];
  providerLabel: string;
  pendingEnabled?: boolean;
  onToggleEnabled?: (
    model: ModelEnabledIdentity,
    enabled: boolean,
    options?: ToggleModelEnabledOptions
  ) => Promise<boolean>;
}): JSX.Element {
  const { t } = useTranslation();
  const isUpdating = pendingEnabled !== undefined;
  const displayedEnabled = pendingEnabled ?? model.enabled;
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
          loading={isUpdating}
          size="small"
          checked={displayedEnabled}
          onChange={(checked, e) => {
            e.stopPropagation();
            if (isUpdating || !onToggleEnabled) {
              return;
            }
            void onToggleEnabled(
              {
                id: model.id,
                modelId: model.modelId,
                llmSource: model.llmSource,
              },
              checked,
              {
                successMessage: checked
                  ? t('model.modelEnableSuccess')
                  : t('model.modelDisableSuccess'),
              }
            );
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
  pendingEnabled?: boolean;
  onToggleEnabled?: (
    model: ModelEnabledIdentity,
    enabled: boolean,
    options?: ToggleModelEnabledOptions
  ) => Promise<boolean>;
  showShelfOnly: boolean;
}
// 卡片组件
function ModelCard({
  model,
  categoryTree,
  getModels,
  pendingEnabled,
  onToggleEnabled,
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
        pendingEnabled={pendingEnabled}
        onToggleEnabled={onToggleEnabled}
      />

      {/* 描述 */}
      {model.desc?.trim() && (
        <p className={styles.modelDesc} title={model.desc}>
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
