import { describe, expect, test } from 'vitest';
import { daemonText, machineLocale, setMachineLocale } from '../src/machine-locale.js';

describe('daemon locale', () => {
  test('defaults to Chinese', () => {
    setMachineLocale(undefined);
    expect(machineLocale()).toBe('zh');
    expect(daemonText('daemon.browser.too_many_browsers')).toBe(
      '这台 Mac 上同时打开的浏览器太多了，请过半小时再试。',
    );
  });

  test('renders English after setMachineLocale', () => {
    setMachineLocale('en');
    expect(machineLocale()).toBe('en');
    expect(daemonText('daemon.browser.too_many_browsers')).toBe(
      'Too many browsers are open on this Mac at the same time; try again in half an hour.',
    );
    setMachineLocale('zh');
  });

  test('fills variables in the current language', () => {
    setMachineLocale('en');
    expect(daemonText('daemon.git.merge_result', { branch: 'main', output: 'OK' })).toBe(
      'git merge origin/main returned "OK"',
    );
    setMachineLocale('zh');
  });
});
