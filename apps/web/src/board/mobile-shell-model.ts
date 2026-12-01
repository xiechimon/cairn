import type { To } from 'react-router';

export function shouldShowMobileEmptyNewProject(input: {
  narrow: boolean;
  fallbackOnly: boolean;
  setupEmpty: boolean;
  projectId: string | null;
  archived: boolean;
  shownProjectsCount: number;
}): boolean {
  return (
    input.narrow &&
    input.fallbackOnly &&
    !input.setupEmpty &&
    input.projectId === null &&
    !input.archived &&
    input.shownProjectsCount === 0
  );
}

export function mobileNewProjectHref(search: string): To {
  const params = new URLSearchParams(search);
  params.delete('project');
  params.delete('chat');
  params.delete('tab');
  const next = params.toString();
  return { pathname: '/app/project/new', search: next === '' ? '' : `?${next}` };
}
