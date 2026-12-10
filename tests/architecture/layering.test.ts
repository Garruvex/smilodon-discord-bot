import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// The layers point one way: domain ← application ← infrastructure ← bootstrap. Application code reaches
// infrastructure only through ports that bootstrap fills, and the domain knows nothing above it. Separately,
// no module may load a module that loads it back, except the combat ring listed below.

const root = path.resolve(__dirname, "../../src");

function sources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sources(full) : full.endsWith(".ts") && !full.endsWith(".d.ts") ? [full] : [];
  });
}

const relative = (file: string): string => path.relative(root, file).split(path.sep).join("/");
const files = sources(root);

// Every relative import or re-export, type-only ones included, as a path under src.
function imports(file: string, includeTypes: boolean): string[] {
  const text = fs.readFileSync(file, "utf8");
  return [...text.matchAll(/(?:import|export)\s+(type\s+)?[^;'"]*?from\s+["'](\.[^"']+)["']/g)]
    .filter((match) => includeTypes || match[1] === undefined)
    .map((match) => path.resolve(path.dirname(file), match[2] ?? "").replace(/\.js$/, ".ts"))
    .filter((target) => fs.existsSync(target));
}

function crossings(from: string, to: string): string[] {
  return files.filter((file) => relative(file).startsWith(`${from}/`))
    .flatMap((file) => imports(file, true).filter((target) => relative(target).startsWith(`${to}/`)).map((target) => `${relative(file)} -> ${relative(target)}`));
}

// Strongly connected groups of two or more files, following runtime imports only.
function cycles(): string[][] {
  const graph = new Map(files.map((file) => [file, imports(file, false)]));
  let counter = 0;
  const index = new Map<string, number>(); const low = new Map<string, number>();
  const stack: string[] = []; const onStack = new Set<string>(); const groups: string[][] = [];
  const visit = (node: string): void => {
    index.set(node, counter); low.set(node, counter); counter += 1; stack.push(node); onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) { visit(next); low.set(node, Math.min(low.get(node)!, low.get(next)!)); }
      else if (onStack.has(next)) low.set(node, Math.min(low.get(node)!, index.get(next)!));
    }
    if (low.get(node) !== index.get(node)) return;
    const group: string[] = [];
    let member: string;
    do { member = stack.pop()!; onStack.delete(member); group.push(relative(member)); } while (member !== node);
    if (group.length > 1) groups.push(group.sort());
  };
  for (const node of graph.keys()) if (!index.has(node)) visit(node);
  return groups;
}

// Combat resolves an attack, which deals damage, which can end a turn, which starts the next attack:
// the files call each other at runtime by design. This list may shrink; it may not grow.
const knownCombatRing = new Set([
  "combat-actions", "damage", "death-burst", "death-saves", "effect-triggers", "legendary", "movement",
  "reactions", "ready", "resolution", "retaliation", "smite", "turn-flow",
].map((name) => `domain/campaign/engine/combat/${name}.ts`));

describe("layering", () => {
  it("keeps application code off infrastructure", () => {
    expect(crossings("application", "infrastructure")).toEqual([]);
  });

  it("keeps the domain off application, infrastructure and bootstrap", () => {
    expect([...crossings("domain", "application"), ...crossings("domain", "infrastructure"), ...crossings("domain", "bootstrap")]).toEqual([]);
  });

  it("has no import cycles beyond the known combat ring", () => {
    const unexpected = cycles().filter((group) => !group.every((file) => knownCombatRing.has(file)));
    expect(unexpected).toEqual([]);
  });
});
