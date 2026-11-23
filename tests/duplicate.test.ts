import { expect, test } from 'vitest';
import { personalityFor } from '../src/shared/characterCopy';

test("a duplicate's personality speaks of the new name, whole words only", () => {
  expect(personalityFor("Amine is a careful dev. Amine's tests run first; ask amine.", 'Amine', 'Sam'))
    .toBe("Sam is a careful dev. Sam's tests run first; ask Sam.");
  expect(personalityFor('Kai checks the Kaiser roll and the kai-test.', 'Kai', 'Rio')).toBe('Rio checks the Kaiser roll and the kai-test.');
  expect(personalityFor('Nothing about them.', 'Amine', 'Sam')).toBe('Nothing about them.');
});

test('names next to accented letters are not cut into', () => {
  expect(personalityFor('Ana and Anaïs', 'Ana', 'Sam')).toBe('Sam and Anaïs');
  expect(personalityFor('Élia and Lia', 'Lia', 'Sam')).toBe('Élia and Sam');
  expect(personalityFor('LÉA reviews; léa approves', 'Léa', 'Ines')).toBe('Ines reviews; Ines approves');
});
