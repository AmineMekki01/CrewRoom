import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { swarmHome, dbPath, charactersDir } from '../src/core/data/paths';

test('swarmHome honours CREWROOM_HOME and creates dirs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-'));
  process.env.CREWROOM_HOME = path.join(tmp, 'home');
  expect(swarmHome()).toBe(path.join(tmp, 'home'));
  expect(fs.existsSync(swarmHome())).toBe(true);
  expect(dbPath()).toBe(path.join(tmp, 'home', 'swarm.db'));
  expect(fs.existsSync(charactersDir())).toBe(true);
});
