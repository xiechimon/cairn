import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProfileHeader } from '../src/components/profile-card.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { CommitInput } from '../src/resources/provider-editors.js';
import { descendants, type ElementNode, installDom, TestEvent } from './mini-dom.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function findByAriaLabel(root: ElementNode, label: string): ElementNode | undefined {
  return descendants(root).find((node) => node.attributes.get('aria-label') === label);
}

function fireInputChange(node: ElementNode, nextValue: string): void {
  node.value = nextValue;
  const record = node as unknown as Record<string, unknown>;
  const propsKey = Object.keys(record).find((key) => key.startsWith('__reactProps$'));
  const props = propsKey !== undefined ? (record[propsKey] as Record<string, unknown>) : undefined;
  const onChange = props?.onChange;
  if (typeof onChange === 'function') {
    onChange({ target: node, currentTarget: node });
  }
}

let activeRoot: Root | null = null;

afterEach(async () => {
  if (activeRoot !== null) {
    await act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
});

describe('ProfileHeader inline rename Escape handling (#5598)', () => {
  it('stops Escape propagation after clearing the input and restores focus to edit button', async () => {
    const { host } = installDom();
    const doc = globalThis.document as unknown as ElementNode & {
      activeElement: ElementNode | null;
    };
    const onParentKeyDown = vi.fn();
    const onDocumentKeyDown = vi.fn();
    doc.addEventListener('keydown', onDocumentKeyDown);

    activeRoot = createRoot(host as unknown as HTMLElement);
    await act(() => {
      activeRoot?.render(
        <I18nProvider initialLocale="zh">
          <div onKeyDown={onParentKeyDown}>
            <ProfileHeader avatar={<span>A</span>} name="Xmon" onRename={vi.fn()} />
          </div>
        </I18nProvider>,
      );
    });

    const editButton = findByAriaLabel(host, '编辑名称');
    expect(editButton).toBeDefined();
    await act(() => {
      editButton?.dispatchEvent(new TestEvent('click'));
    });

    const input = findByAriaLabel(host, '名称');
    expect(input).toBeDefined();
    await act(() => {
      if (input !== undefined) fireInputChange(input, '');
    });
    expect(input?.value).toBe('');

    await act(() => {
      input?.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    });

    expect(findByAriaLabel(host, '名称')).toBeUndefined();
    const restoredEditButton = findByAriaLabel(host, '编辑名称');
    expect(restoredEditButton).toBeDefined();
    expect(doc.activeElement).toBe(restoredEditButton);
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(onDocumentKeyDown).not.toHaveBeenCalled();
  });

  it('stops Escape propagation when input is non-empty and restores focus to edit button', async () => {
    const { host } = installDom();
    const doc = globalThis.document as unknown as ElementNode & {
      activeElement: ElementNode | null;
    };
    const onParentKeyDown = vi.fn();
    const onDocumentKeyDown = vi.fn();
    doc.addEventListener('keydown', onDocumentKeyDown);

    activeRoot = createRoot(host as unknown as HTMLElement);
    await act(() => {
      activeRoot?.render(
        <I18nProvider initialLocale="zh">
          <div onKeyDown={onParentKeyDown}>
            <ProfileHeader avatar={<span>A</span>} name="Xmon" onRename={vi.fn()} />
          </div>
        </I18nProvider>,
      );
    });

    const editButton = findByAriaLabel(host, '编辑名称');
    await act(() => {
      editButton?.dispatchEvent(new TestEvent('click'));
    });

    const input = findByAriaLabel(host, '名称');
    expect(input).toBeDefined();
    await act(() => {
      input?.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    });

    expect(findByAriaLabel(host, '名称')).toBeUndefined();
    expect(doc.activeElement).toBe(findByAriaLabel(host, '编辑名称'));
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(onDocumentKeyDown).not.toHaveBeenCalled();
  });

  it('stops Escape propagation in sibling CommitInput only while discarding an active draft', async () => {
    const { host } = installDom();
    const doc = globalThis.document as unknown as ElementNode & {
      activeElement: ElementNode | null;
    };
    const onParentKeyDown = vi.fn();
    const onDocumentKeyDown = vi.fn();
    doc.addEventListener('keydown', onDocumentKeyDown);

    activeRoot = createRoot(host as unknown as HTMLElement);
    await act(() => {
      activeRoot?.render(
        <I18nProvider initialLocale="zh">
          <div onKeyDown={onParentKeyDown}>
            <CommitInput label="名称" value="OpenAI" onCommit={vi.fn()} />
          </div>
        </I18nProvider>,
      );
    });

    const input = findByAriaLabel(host, '名称');
    expect(input).toBeDefined();
    await act(() => {
      if (input !== undefined) fireInputChange(input, '');
    });
    expect(input?.value).toBe('');

    await act(() => {
      input?.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    });

    expect(input?.value).toBe('OpenAI');
    expect(onParentKeyDown).not.toHaveBeenCalled();
    expect(onDocumentKeyDown).not.toHaveBeenCalled();

    await act(() => {
      input?.dispatchEvent(new TestEvent('keydown', { key: 'Escape' }));
    });

    expect(onParentKeyDown).toHaveBeenCalledTimes(1);
    expect(onDocumentKeyDown).toHaveBeenCalledTimes(1);
  });
});
