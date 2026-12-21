import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../../app/dashboard/page.tsx', import.meta.url), 'utf8');
const insight = await readFile(new URL('../../app/dashboard/insight/page.tsx', import.meta.url), 'utf8');

test('dashboard root renders the overview rather than the AI Insight page', () => {
  assert.match(dashboard, /ComplaintsCard/);
  assert.match(dashboard, /SalesChart/);
  assert.match(dashboard, /ForecastChart/);
  assert.match(dashboard, /ProductRanking/);
  assert.doesNotMatch(dashboard, /AI Insight/);
});

test('AI Insight route retains the explicit generation button state', () => {
  assert.match(insight, /hasPersistedInsightContext/);
  assert.match(insight, /generateButtonLabel/);
  assert.match(insight, /Generate Insight/);
  assert.match(insight, /Generate Ulang/);
});

test('dashboard overview and AI Insight remain distinct route components', () => {
  assert.notEqual(dashboard, insight);
});
