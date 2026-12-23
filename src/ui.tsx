import { createContext, useContext, useCallback, useState, useId, useLayoutEffect, useRef, useImperativeHandle, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Search, X, ChevronDown, GripVertical, Circle, Check } from 'lucide-react';

const classes = (...values: (string | false | undefined)[]) => values.filter(Boolean).join(' ');

export function PageHeader({ eyebrow, title, count, description, actions }: {
  eyebrow?: string; title: ReactNode; count?: number; description?: ReactNode; actions?: ReactNode;
}) {
  return <div className="page-heading page-header"><div className="page-header-copy">
    {eyebrow && <div className="eyebrow">{eyebrow}</div>}
    <h1>{title}{count !== undefined && <> <span className="heading-count">{count}</span></>}</h1>
    {description && <p>{description}</p>}
  </div>{actions && <div className="page-header-actions">{actions}</div>}</div>;
}

type ButtonVariant = 'default' | 'primary' | 'quiet' | 'danger';
const buttonClass = (variant: ButtonVariant) => variant === 'default' ? undefined : `${variant}-button`;
export function Button({ variant = 'default', className, type = 'button', ...props }: ComponentProps<'button'> & { variant?: ButtonVariant }) {
  return <button {...props} type={type} className={classes('ui-button', buttonClass(variant), className)}/>;
}
export function ButtonLink({ variant = 'default', className, ...props }: ComponentProps<'a'> & { variant?: ButtonVariant }) {
  return <a {...props} className={classes('ui-button', buttonClass(variant), className)}/>;
}
export function IconButton({ className, ...props }: ComponentProps<typeof Button> & { 'aria-label': string }) {
  return <Button {...props} className={classes('icon-button', className)}/>;
}

export function DragHandle({ className, ...props }: ComponentProps<typeof IconButton>) {
  return <IconButton {...props} className={classes('list-drag-handle', className)}><GripVertical size={18} aria-hidden="true"/></IconButton>;
}

export function SearchField({ label, value, onChange, placeholder = label, disabled = false }: { label: string; value: string; onChange(value: string): void; placeholder?: string; disabled?: boolean }) {
  return <div className="search-field"><Search size={19} aria-hidden="true"/><input type="search" aria-label={label} placeholder={placeholder} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}/>{value && <IconButton aria-label={`Clear ${label.toLowerCase()}`} disabled={disabled} onClick={() => onChange('')}><X size={16}/></IconButton>}</div>;
}

export function DialogHeading({ id, children, close, busy = false, description }: { id: string; children: ReactNode; close(): void; busy?: boolean; description?: ReactNode }) {
  return <div className="dialog-heading"><div className="dialog-heading-copy"><h2 id={id}>{children}</h2>{description && <p>{description}</p>}</div><IconButton aria-label="Close dialog" disabled={busy} onClick={close}><X size={20}/></IconButton></div>;
}

export function FormDialog({ id, title, close, busy, onSubmit, children, footer, error }: { id:string; title:ReactNode;close():void;busy?:boolean;onSubmit:ComponentProps<'form'>['onSubmit'];children:ReactNode;footer:ReactNode;error?:string }) {
  const alert = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if(error) alert.current?.focus(); }, [error]);
  return <DialogFrame className="form-dialog" size="wide" close={close} busy={busy} aria-labelledby={id}>
    <form onSubmit={onSubmit}><DialogHeading id={id} close={close} busy={busy}>{title}</DialogHeading>
      <div className="form-dialog-body">{children}</div>
      <div className="form-dialog-footer">{error && <div ref={alert} tabIndex={-1} role="alert" className="inline-error">{error}</div>}{footer}</div>
    </form>
  </DialogFrame>;
}

function revealNavItem(nav: HTMLElement, item: Element | null) {
  if (!item || nav.scrollWidth <= nav.clientWidth) return;
  const bounds = nav.getBoundingClientRect(), target = item.getBoundingClientRect();
  if (target.left < bounds.left + 4) nav.scrollLeft += target.left - bounds.left - 4;
  else if (target.right > bounds.right - 4) nav.scrollLeft += target.right - bounds.right + 4;
}
export function SectionNav({ variant = 'filters', className, onFocusCapture, ref, ...props }: ComponentProps<'nav'> & { variant?: 'filters' | 'sections'; 'aria-label': string }) {
  const nav = useRef<HTMLElement>(null), selectedHref = useRef<string | null>(null);
  useImperativeHandle(ref, () => nav.current!);
  useLayoutEffect(() => {
    const selected = nav.current?.querySelector('[aria-current="page"]'), href = selected?.getAttribute('href') || null;
    if (nav.current && href !== selectedHref.current) revealNavItem(nav.current, selected || null);
    selectedHref.current = href;
  });
  return <nav {...props} ref={nav} className={classes('section-nav', `section-nav--${variant}`, className)} onFocusCapture={event => {
    revealNavItem(event.currentTarget, (event.target as HTMLElement).closest('a'));
    onFocusCapture?.(event);
  }}/>;
}
export function SectionLink({ active, className, ...props }: ComponentProps<'a'> & { active?: boolean }) {
  return <a {...props} aria-current={active ? 'page' : undefined} className={classes(active && 'active', className)}/>;
}

export function ItemList({ divided, className, ...props }: ComponentProps<'div'> & { divided?: boolean }) {
  return <div {...props} className={classes('item-list', divided && 'item-list--divided', className)}/>;
}
type RowSlots = { leading?: ReactNode; trailing?: ReactNode; children: ReactNode; variant?: 'card' | 'preview' };
type ItemRowProps = RowSlots & (ComponentProps<'div'> & { href?: never } | ComponentProps<'a'> & { href: string });
export function ItemRow({ leading, trailing, children, variant = 'card', className, ...props }: ItemRowProps) {
  const rowClass = classes('item-row', `item-row--${variant}`, className);
  const content = <>{leading && <div className="item-row-leading">{leading}</div>}<div className="item-row-body">{children}</div>{trailing && <div className="item-row-actions">{trailing}</div>}</>;
  if (props.href !== undefined) return <a {...props as ComponentProps<'a'>} className={rowClass}>{content}</a>;
  return <div {...props as ComponentProps<'div'>} className={rowClass}>{content}</div>;
}
export function DragPreview({ children, complete = false, metadata }: { children: ReactNode; complete?: boolean; metadata?: ReactNode }) {
  return <ItemRow className="task-drag-overlay" aria-hidden="true" leading={complete ? <Check size={18}/> : <Circle size={21}/>} trailing={<GripVertical size={18}/>}><span className="task-title">{children}</span>{metadata}</ItemRow>;
}

export function ItemMeta({ className, ...props }: ComponentProps<'div'>) {
  return <div {...props} className={classes('item-meta', 'task-meta', className)}/>;
}

const SettingsDepth = createContext(0);
export function SettingsSection({ title, icon, description, actions, headingId, className, children, collapsible = false, ...props }: Omit<ComponentProps<'section'>, 'title'> & {
  title: ReactNode; icon?: ReactNode; description?: ReactNode; actions?: ReactNode; headingId?: string; collapsible?: boolean;
}) {
  const depth = useContext(SettingsDepth), generatedId = useId(), id = headingId || generatedId;
  const [expanded, setExpanded] = useState(true);
  return <section {...props} aria-labelledby={id} className={classes('settings-card', 'settings-section', depth > 0 && 'settings-subsection', className)}>
    <div className="settings-section-heading">{icon && <div className="settings-icon" aria-hidden="true">{icon}</div>}<h2 id={id}>{collapsible ? <button type="button" className="settings-section-toggle" aria-expanded={expanded} aria-controls={`${id}-body`} onClick={() => setExpanded(!expanded)}>{title}<ChevronDown size={18} aria-hidden="true"/></button> : title}</h2>{actions && <div className="settings-section-actions">{actions}</div>}</div>
    <div id={`${id}-body`} hidden={collapsible && !expanded} className="settings-section-body">{description && <p>{description}</p>}<SettingsDepth.Provider value={depth + 1}>{children}</SettingsDepth.Provider></div>
  </section>;
}
export function SettingRow({ label, htmlFor, description, control }: { label: ReactNode; htmlFor: string; description?: ReactNode; control: ReactNode }) {
  return <div className="setting-row"><div><label htmlFor={htmlFor}>{label}</label>{description && <p>{description}</p>}</div><div className="setting-row-control">{control}</div></div>;
}
export function FormField({ label, htmlFor, className, children, ...props }: ComponentProps<'label'> & { label: ReactNode }) {
  if (htmlFor) return <div className={classes('form-field', className)}><label {...props} htmlFor={htmlFor}>{label}</label>{children}</div>;
  return <label {...props} className={classes('form-field', className)}><span>{label}</span>{children}</label>;
}
export function EmptyState({ icon, title, description, children, className }: { icon: ReactNode; title: string; description: ReactNode; children?: ReactNode; className?: string }) {
  return <div className={classes('empty', className)}><div className="empty-icon" aria-hidden="true">{icon}</div><h2>{title}</h2><p>{description}</p>{children}</div>;
}
export function StatusMessage({ tone = 'error', className, ...props }: ComponentProps<'div'> & { tone?: 'error' | 'notice' | 'warning' }) {
  return <div role={tone === 'error' ? 'alert' : 'status'} {...props} className={classes('status-message', tone === 'error' ? 'inline-error' : `status-message--${tone}`, className)}/>;
}

const openActionMenus = new Set<() => void>();
const ClosePageActions = createContext<(() => void) | null>(null);

// The native dialog owns focus trapping and restoration. Domain components keep
// their submit/validation logic and decide whether backdrop dismissal is safe.
export function DialogFrame({ close, busy = false, dismissOnBackdrop = false, size = 'compact', className, children, ...props }: Omit<ComponentProps<'dialog'>, 'ref' | 'open' | 'onCancel' | 'onClick'> & {
  close: () => void; busy?: boolean; dismissOnBackdrop?: boolean; size?: 'compact' | 'wide'; 'aria-labelledby': string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closePageActions = useContext(ClosePageActions);
  useLayoutEffect(() => {
    for (const closeMenu of openActionMenus) closeMenu();
    const node = dialog.current!;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, [closePageActions]);
  const content = <dialog {...props} ref={dialog} className={classes('dialog-frame', `dialog-frame--${size}`, className)} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) close(); }} onClick={event => {
    if (!dismissOnBackdrop || busy || event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) close();
  }}>{children}</dialog>;
  return closePageActions ? createPortal(content, document.body) : content;
}

export function ActionMenu({ children, label = 'Actions', title = 'Page actions', icon }: {
  children: ReactNode | ((close: () => void) => ReactNode); label?: string; title?: string; icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false), id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useCallback(() => { dialog.current?.close(); setOpen(false); }, []);
  useLayoutEffect(() => {
    if (open) { dialog.current?.showModal(); openActionMenus.add(close); }
    else dialog.current?.close();
    return () => { openActionMenus.delete(close); };
  }, [open, close]);
  const trigger = { 'aria-haspopup': 'dialog' as const, 'aria-expanded': open, 'aria-controls': id, onClick: () => setOpen(true) };
  return <>{icon ? <IconButton aria-label={label} {...trigger}>{icon}</IconButton> : <Button className="detail-more" {...trigger}>{label}</Button>}
    <dialog ref={dialog} id={id} className="dialog-frame detail-action-menu" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); event.stopPropagation(); setOpen(false); }} onClick={event => { if (event.target !== event.currentTarget) return; const bounds = event.currentTarget.getBoundingClientRect(); if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setOpen(false); }}>
      <DialogHeading id={`${id}-title`} close={close}>{title}</DialogHeading><ClosePageActions.Provider value={close}>{typeof children === 'function' ? children(close) : children}</ClosePageActions.Provider>
    </dialog></>;
}

export function ActionRow({ icon, value, separated = false, children, className, ...props }: ComponentProps<typeof Button> & { icon: ReactNode; value?: ReactNode; separated?: boolean }) {
  return <Button {...props} className={classes('action-row', separated && 'action-row--separated', className)}><span className="action-row-icon" aria-hidden="true">{icon}</span><span className="action-row-label">{children}</span>{value && <span className="action-row-value">{value}</span>}</Button>;
}
export function ActionRowLink({ icon, children, className, ...props }: ComponentProps<typeof ButtonLink> & { icon: ReactNode }) {
  return <ButtonLink {...props} className={classes('action-row', className)}><span className="action-row-icon" aria-hidden="true">{icon}</span><span className="action-row-label">{children}</span></ButtonLink>;
}
export function SettingsGroup({ title, children }: { title: string; children: ReactNode }) {
  return <details className="settings-group"><summary>{title}<ChevronDown size={18} aria-hidden="true"/></summary><div>{children}</div></details>;
}

export function ListPlaceholder({ label }: { label: string }) {
  return <div role="status" className="list-placeholder"><span>{label}</span><div aria-hidden="true">{[0, 1, 2].map(index => <div className="placeholder-row" key={index}><span/><span/></div>)}</div></div>;
}

export function SessionBar({ title, status, children }: { title?: string; status: ReactNode; children: ReactNode }) {
  return <section className="session-bar" aria-label="Current call">
    <div className="session-bar-copy">{title && <div className="session-bar-title" title={title}>{title}</div>}<div role="status">{status}</div></div>
    <div className="session-bar-actions">{children}</div>
  </section>;
}
