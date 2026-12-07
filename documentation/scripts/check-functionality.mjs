import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { guides } from './catalog.mjs';
import { handbookSlugs } from '../src/data/handbook.mjs';
import { controlPages } from '../src/data/control-reference.mjs';
import { functionalityAreas } from '../src/data/functionality-coverage.mjs';

export async function checkFunctionalityCoverage() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const sourceRoot = resolve(root, 'documentation/src/content/docs');
  const slugs = new Set(['', 'getting-started', ...handbookSlugs, ...guides.map((guide) => guide.slug)]);
  assert.equal(slugs.size, 2 + handbookSlugs.length + guides.length, 'Duplicate documentation route');
  assert.deepEqual(functionalityAreas.map((area) => area.id), Array.from({ length: 45 }, (_, index) => index + 1));
  for (const area of functionalityAreas) {
    assert.ok(area.topics.length, `Missing guides for ${area.label}`);
    for (const slug of area.topics) assert.ok(slugs.has(slug), `Unmapped guide ${slug} in ${area.label}`);
  }

  const expected = new Map();
  const toolsDirectory = resolve(root, 'src/mcp/tools');
  const files = (await readdir(toolsDirectory)).filter((name) => /\.(?:js|ts)$/.test(name)).map((name) => resolve(toolsDirectory, name));
  files.push(resolve(root, 'src/web/skills-mcp.js'));
  // Platform alternatives: modules that register the SAME controls for different chat surfaces,
  // each behind its own capability gate, so a conversation only ever sees one of them. Each
  // documented control is still one control. Any other repeated name is a real duplicate.
  const platformAlternatives = [['code-channels.js', 'code-spaces.ts']].map((pair) => pair.map((name) => resolve(toolsDirectory, name)));
  const areAlternatives = (a, b) => platformAlternatives.some(([x, y]) => (a === x && b === y) || (a === y && b === x));
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    // A tool is registered by name (registerTool) or as an action tool (actionTool's `name:`). The
    // same module may register one name twice for different toolsets (a chat turn and an SSH
    // session): that is still one control.
    const names = [...source.matchAll(/registerTool\(\s*["']([^"']+)["']/g), ...source.matchAll(/actionTool\(\s*server\s*,\s*ctx\s*,\s*\{\s*name:\s*["']([^"']+)["']/g)].map((match) => match[1]);
    for (const name of names) {
      if (expected.get(name) === file) continue;
      if (expected.has(name) && areAlternatives(expected.get(name), file)) continue;
      assert.ok(!expected.has(name), `Duplicate source tool ${name}`);
      expected.set(name, file);
    }
  }

  const documented = new Map();
  for (const page of controlPages) {
    const markdown = await readFile(resolve(sourceRoot, `controls/${page.slug}.md`), 'utf8');
    // A control name is lowercase with underscores; a tool with actions may be one word (`skill`).
    for (const [, name] of markdown.matchAll(/^##\s+`?([a-z][a-z0-9_]*)`?\s*$/gm)) {
      assert.ok(expected.has(name), `Unknown control heading ${name}`);
      assert.ok(!documented.has(name), `${name} is documented twice`);
      documented.set(name, page.slug);
    }
  }
  const missing = [...expected.keys()].filter((name) => !documented.has(name));
  assert.deepEqual(missing, [], `Missing control reference: ${missing.join(', ')}`);
  const libraryCount = [...expected.keys()].filter((name) => name.startsWith('library_')).length;
  const gatewayCount = expected.size - libraryCount;
  const directory = await readFile(resolve(sourceRoot, 'controls.mdx'), 'utf8');
  assert.ok(directory.includes(`**${gatewayCount} controls**`), 'Update gateway count in control directory');
  assert.ok(directory.includes(`**${libraryCount} more**`), 'Update library count in control directory');
  console.log(`Verified ${functionalityAreas.length} functionality areas and ${gatewayCount} gateway + ${libraryCount} library controls, each documented exactly once.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await checkFunctionalityCoverage();
