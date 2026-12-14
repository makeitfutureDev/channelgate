// A skill library large enough that its catalog export is well over 60,000 characters, built
// deterministically so a test and a peer gateway in a child process derive the same bytes:
// `count` ordinary skills with long descriptions, plus one package over 60 KB holding an
// executable script and a binary file. Pure: no database, no import of the gateway.
export type LibraryFile = { path: string; content: Buffer; executable?: boolean };

export const BIG_PACKAGE_TEXT_BYTES = 150_000;
export const BIG_PACKAGE_BINARY_BYTES = 80_000;

const description = (prefix: string, i: number) =>
  `Skill ${i} of the ${prefix} library: ${"a deliberately long description so the manifest grows past one reply ".repeat(7)}`.trim();

export function librarySkills(prefix: string, count: number): LibraryFile[][] {
  const skills: LibraryFile[][] = [];
  for (let i = 0; i < count; i++) {
    const name = `${prefix} Skill ${i}`;
    skills.push([{ path: "SKILL.md", content: Buffer.from(`---\nname: ${name}\ndescription: ${description(prefix, i)}\n---\n\n# ${name}\n`) }]);
  }
  return skills;
}

// Deterministic bytes covering every value 0..255 (a seeded LCG), so a base64 or UTF-8 slip shows.
export function binaryBytes(size: number, seed = 7): Buffer {
  const out = Buffer.alloc(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export function scriptText(size: number): string {
  const lines = ["#!/bin/sh", "# a bundled script large enough to push the package past one reply"];
  for (let i = 0; lines.join("\n").length < size; i++) lines.push(`echo "line ${i}: ${"é—x".repeat(8)}"`);
  return `${lines.join("\n")}\n`;
}

export function bigPackage(prefix: string): LibraryFile[] {
  const name = `${prefix} Big Package`;
  return [
    { path: "SKILL.md", content: Buffer.from(`---\nname: ${name}\ndescription: one package over 60 KB with an executable script and a binary file\n---\n\n# ${name}\n`) },
    { path: "scripts/run.sh", content: Buffer.from(scriptText(BIG_PACKAGE_TEXT_BYTES)), executable: true },
    { path: "assets/blob.bin", content: binaryBytes(BIG_PACKAGE_BINARY_BYTES) },
  ];
}

export const slugOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
