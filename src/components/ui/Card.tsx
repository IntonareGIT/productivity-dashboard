import React from 'react';

interface CardProps {
  children: React.ReactNode;
  className?: string;
  title?: string;
  subtitle?: string;
  action?: React.ReactNode;
  /**
   * The card is folded down to its header.
   *
   * Only the header's bottom margin changes, so a collapsed card is exactly its
   * header with the card's own padding around it — no empty band where the body
   * used to be. The body itself is the caller's to hide.
   */
  collapsed?: boolean;
}

export const Card: React.FC<CardProps> = ({
  children,
  className = '',
  title,
  subtitle,
  action,
  collapsed = false,
}) => {
  return (
    <div
      className={`card-enter bg-bg-surface border border-border rounded-xl p-5 sm:p-6 ${className}`}
    >
      {(title || action) && (
        <div className={`flex flex-wrap items-start justify-between gap-x-3 gap-y-1 ${collapsed ? '' : 'mb-4'}`}>
          <div className="min-w-0 flex-1 basis-40">
            {title && <h3 className="font-semibold text-base text-content-primary">{title}</h3>}
            {subtitle && <p className="text-xs text-content-tertiary mt-0.5">{subtitle}</p>}
          </div>
          {action && <div>{action}</div>}
        </div>
      )}
      {children}
    </div>
  );
};
