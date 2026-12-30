import { ClockCircleOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import { ModelInfo, LLMSource, ShelfStatus } from '@/types/model';
import React from 'react';
import styles from '../../model-workspace.module.scss';
import i18next from 'i18next';
import { getModelProviderLabel } from '../../utils/provider';
import { defaultModelAvatar, getModelAvatar } from '../../utils/model-avatar';

interface ModelInfoDisplayProps {
  modelDetail: ModelInfo | null;
  modelIcon: string | null;
  modelCategoryTags: string[];
  modelScenarioTags: string[];
  bottomTexts: string[];
  llmSource: string | null;
}

const getShelfStatusText = (shelfStatus?: number): string => {
  if (shelfStatus === ShelfStatus.WAIT_OFF_SHELF)
    return i18next.t('model.toBeOffShelf');
  if (shelfStatus === ShelfStatus.OFF_SHELF) return i18next.t('model.offShelf');
  return '';
};

const renderModelIcon = (modelDetail: ModelInfo | null): React.JSX.Element => {
  return (
    <div className={styles.detailAvatar}>
      <img
        src={getModelAvatar(modelDetail)}
        alt=""
        onError={event => {
          if (event.currentTarget.getAttribute('src') !== defaultModelAvatar) {
            event.currentTarget.src = defaultModelAvatar;
          }
        }}
      />
    </div>
  );
};

const ModelInfoDisplay: React.FC<ModelInfoDisplayProps> = ({
  modelDetail,
  modelCategoryTags,
  modelScenarioTags,
  bottomTexts,
}) => {
  const { t } = useTranslation();
  const providerLabel =
    modelDetail?.llmSource === LLMSource.CUSTOM
      ? getModelProviderLabel(modelDetail?.provider)
      : null;
  const shelfText = getShelfStatusText(modelDetail?.shelfStatus);
  const extraTags = [...modelCategoryTags, ...modelScenarioTags].filter(
    name => name !== t('model.other')
  );
  const detailMeta = bottomTexts.filter(
    item =>
      item &&
      item !== providerLabel &&
      !item.includes(t('model.updated')) &&
      !/^\d{4}-\d{2}-\d{2}\b/.test(item)
  );

  return (
    <section className={styles.detailHeroCard}>
      <div className={styles.detailHeroTop}>
        <div className={styles.detailIdentity}>
          {renderModelIcon(modelDetail)}
          <div className="min-w-0 flex-1">
            <div className={styles.detailTitleRow}>
              <h1>{modelDetail?.name}</h1>
              <div className={styles.detailTags}>
                <span className={styles.tagPrimary}>
                  {t('model.' + (modelDetail?.operation || 'chat'))}
                </span>
                {providerLabel && (
                  <span className={styles.tag}>{providerLabel}</span>
                )}
                {modelDetail?.llmSource === LLMSource.CUSTOM && (
                  <span
                    className={
                      modelDetail.enabled
                        ? styles.statusPillSuccess
                        : styles.statusPillNeutral
                    }
                  >
                    <span className={styles.statusDot} aria-hidden="true" />
                    {modelDetail.enabled
                      ? t('model.statusEnabled')
                      : t('model.statusDisabled')}
                  </span>
                )}
                {extraTags.map(name => (
                  <span key={name} className={styles.tag}>
                    {name}
                  </span>
                ))}
                {shelfText && (
                  <span className={styles.statusPillWarn}>{shelfText}</span>
                )}
              </div>
            </div>
            {modelDetail?.desc?.trim() && (
              <p className={styles.detailDescription}>{modelDetail.desc}</p>
            )}
            {detailMeta.length > 0 && (
              <p className={styles.detailSubMeta}>{detailMeta.join(' · ')}</p>
            )}
          </div>
        </div>

        {modelDetail?.updateTime && (
          <div className={styles.detailUpdatedAt}>
            <ClockCircleOutlined />
            <span>
              {t('model.updatedAt')} {modelDetail.updateTime}
            </span>
          </div>
        )}
      </div>
    </section>
  );
};

export default ModelInfoDisplay;
