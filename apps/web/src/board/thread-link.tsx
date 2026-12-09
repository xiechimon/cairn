import { Link, type LinkProps, useLocation } from 'react-router';
import { useOpenTaskClick } from './open-task-context.js';
import { threadHref, threadHrefFrom } from './thread-copy.js';

export function useThreadHref(): (todoId: string) => string {
  const location = useLocation();
  return (todoId) =>
    location.pathname === '/app'
      ? threadHref(todoId, location.search)
      : threadHrefFrom(todoId, location.search);
}

export function ThreadLink({
  todoId,
  onClick,
  ...props
}: Omit<LinkProps, 'to'> & { todoId: string; 'data-phase'?: string | undefined }) {
  const href = useThreadHref();
  const openTaskClick = useOpenTaskClick(todoId);
  return (
    <Link
      to={href(todoId)}
      {...props}
      onClick={(event) => {
        onClick?.(event);
        openTaskClick(event);
      }}
    />
  );
}
