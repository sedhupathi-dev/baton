import type { ReactNode } from "react";

/** Consistent page header: optional breadcrumb above, title + subtitle on the left, actions on the right. */
export function PageHeader({
  breadcrumb,
  title,
  subtitle,
  actions,
}: {
  breadcrumb?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      {breadcrumb}
      <div className="page-head">
        <div className="title-block">
          <h1>{title}</h1>
          {subtitle && <p className="muted small page-subtitle">{subtitle}</p>}
        </div>
        {actions && <div className="row">{actions}</div>}
      </div>
    </header>
  );
}
