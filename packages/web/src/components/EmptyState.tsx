import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon.tsx";

/** Minimal empty state card used across pages when a list has nothing to show. */
export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: IconName;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-card">
      <span className="empty-icon">
        <Icon name={icon} size={18} />
      </span>
      <div className="empty-copy">
        <b>{title}</b>
        {description && <span className="muted small">{description}</span>}
      </div>
      {action && <div className="empty-action">{action}</div>}
    </div>
  );
}
