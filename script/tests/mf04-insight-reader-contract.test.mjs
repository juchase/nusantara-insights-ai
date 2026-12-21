import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const route = await readFile(new URL('../../app/api/insights/[productId]/route.ts', import.meta.url), 'utf8');

test('successful Insight GET response exposes the persisted row id', () => {
  const getHandler = route.slice(0, route.indexOf('\nexport async function POST('));
  assert.match(getHandler, /return NextResponse\.json\(\{[\s\S]*?id:\s*insight\.id,/);
});

test('reader identity is emitted only after owner-scoped active Insight lookup', () => {
  const getHandler = route.slice(0, route.indexOf('\nexport async function POST('));
  assert.match(getHandler, /productId,[\s\S]*?product:\s*\{\s*userId:\s*session\.user\.id/);
  assert.match(getHandler, /isActive:\s*true,[\s\S]*?isStale:\s*false/);
  assert.match(getHandler, /if \(!insight\) return NextResponse\.json\(null, \{ status: 200 \}\);[\s\S]*?id:\s*insight\.id/);
});
