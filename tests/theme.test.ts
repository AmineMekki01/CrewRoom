import { nextChoice, parseChoice, resolveTheme } from '../src/renderer/src/theme';

test('system follows the Mac setting', () => {
  expect(resolveTheme('system', true)).toBe('night');
  expect(resolveTheme('system', false)).toBe('light');
});

test('a manual choice wins over the Mac setting', () => {
  expect(resolveTheme('light', true)).toBe('light');
  expect(resolveTheme('night', false)).toBe('night');
});

test('the switch cycles system, light, night', () => {
  expect(nextChoice('system')).toBe('light');
  expect(nextChoice('light')).toBe('night');
  expect(nextChoice('night')).toBe('system');
});

test('a missing or unknown saved value means system', () => {
  expect(parseChoice(null)).toBe('system');
  expect(parseChoice('purple')).toBe('system');
  expect(parseChoice('night')).toBe('night');
});
