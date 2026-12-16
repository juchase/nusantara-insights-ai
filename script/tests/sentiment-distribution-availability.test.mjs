import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("SentimentDistribution accepts nullable availability and keeps loading first", async () => {
  const source = await readFile(new URL("../../components/dashboard/SentimentDistribution.tsx", import.meta.url), "utf8");
  assert.match(source, /available\?: boolean \| null/);
  assert.ok(source.indexOf("if (loading)") < source.indexOf("if (available === false)"));
});

test("false and unknown availability render separate explicit states", async () => {
  const source = await readFile(new URL("../../components/dashboard/SentimentDistribution.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(available === false\)[\s\S]*?sentiment belum tersedia/);
  assert.match(source, /if \(available === null\)[\s\S]*?Status sentiment belum diketahui/);
});

test("true availability can render valid zero values; undefined preserves legacy empty behavior", async () => {
  const source = await readFile(new URL("../../components/dashboard/SentimentDistribution.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(available !== true && positive === 0 && neutral === 0 && negative === 0\) return null/);
  assert.match(source, /available !== true/);
});
