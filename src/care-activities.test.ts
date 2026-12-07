import assert from 'node:assert/strict';
import test from 'node:test';

import { careActivities, isCareActivity } from './care-activities.ts';
import { type PuppyEvent } from './domain.ts';
import { csvToEvents, eventsToCsv } from './export.ts';
import { languageChoices, translate } from './localization.ts';

test('recognizes localized care records after CSV recovery while excluding ordinary activities', () => {
  const records = languageChoices.flatMap((language) => {
    if (language === 'system') return [];
    return careActivities.map(({ id, label }, index): PuppyEvent => ({
      id: 'evt_' + language + '_' + id,
      type: 'custom',
      customLabel: translate(language, label),
      at: Date.UTC(2026, 11, 7) + index,
      note: 'Clinic record on file',
      source: 'app',
    }));
  });
  const walk: PuppyEvent = { id: 'evt_walk', type: 'walk', at: Date.UTC(2026, 11, 7), source: 'app' };
  const training: PuppyEvent = { ...walk, id: 'evt_training', type: 'custom', customLabel: 'Training' };
  const restored = csvToEvents(eventsToCsv([...records, walk, training]));
  assert.equal(restored.length, records.length + 2);
  assert.deepEqual(restored.filter(isCareActivity).sort((a, b) => a.id.localeCompare(b.id)),
    records.sort((a, b) => a.id.localeCompare(b.id)));
});
