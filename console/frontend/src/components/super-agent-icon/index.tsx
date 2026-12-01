import type { ReactElement } from 'react';
import superAgentSvg from '@/components/resource-navigation/icons/builder/super-agent.svg';
import styles from './index.module.scss';

export interface SuperAgentIconProps {
  readonly size?: 'sm' | 'md' | 'lg';
  readonly variant?: 'badge' | 'plain';
  readonly className?: string;
}

export default function SuperAgentIcon({
  size = 'md',
  variant = 'badge',
  className,
}: SuperAgentIconProps): ReactElement {
  const classes = [
    variant === 'badge' ? styles.badge : styles.plain,
    styles[size],
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <span className={classes} aria-hidden="true">
      <img src={superAgentSvg} alt="" />
    </span>
  );
}
