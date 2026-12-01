import { describe, expect, test } from 'vitest';
import { OWN_COMPUTER_TOOLS } from '../src/protocol/own-computer.js';

describe('the own-computer tools and the user own Chrome', () => {
  test.each(['user_computer_observe', 'user_computer_act'])(
    '%s says Chrome is for an explicit own-browser request and never takes the keyboard without consent',
    (name) => {
      const description = OWN_COMPUTER_TOOLS.find((tool) => tool.name === name)?.description ?? '';
      expect(description).toContain('Google Chrome');
      expect(description).toContain('explicitly asks for their own browser');
      expect(description).toContain('agent-browser stays the default');
      expect(description).toContain('allowForeground true');
    },
  );
});
