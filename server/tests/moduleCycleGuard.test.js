const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const distRoot = path.resolve(__dirname, "..", "dist");
const srcRoot = path.resolve(__dirname, "..", "src");

function walkFiles(dir, extension, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, extension, out);
    } else if (entry.name.endsWith(extension) && !entry.name.endsWith(".d.ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

function resolveRelativeModule(fromFile, specifier, fileSet, extension) {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base + extension, path.join(base, `index${extension}`), base]) {
    if (fileSet.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findTopLevelRuntimeCycles(rootDir) {
  const files = walkFiles(rootDir, ".js");
  const fileSet = new Set(files);
  const graph = new Map();

  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const deps = [];
    for (const match of source.matchAll(/^const\s+\w+\s*=\s*require\(["'](\.[^"']+)["']\);/gm)) {
      const target = resolveRelativeModule(file, match[1], fileSet, ".js");
      if (target) {
        deps.push(target);
      }
    }
    for (const match of source.matchAll(/^__exportStar\(require\(["'](\.[^"']+)["']\)/gm)) {
      const target = resolveRelativeModule(file, match[1], fileSet, ".js");
      if (target) {
        deps.push(target);
      }
    }
    graph.set(file, deps);
  }

  let nextIndex = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const cycles = [];

  function strongConnect(node) {
    indices.set(node, nextIndex);
    lowlink.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of graph.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(neighbor)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      while (true) {
        const member = stack.pop();
        onStack.delete(member);
        component.push(member);
        if (member === node) {
          break;
        }
      }
      if (component.length > 1) {
        cycles.push(component.map((file) => path.relative(rootDir, file)));
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) {
      strongConnect(file);
    }
  }

  return { moduleCount: files.length, cycles };
}

test("compiled server runtime graph has zero top-level circular dependencies", () => {
  const { moduleCount, cycles } = findTopLevelRuntimeCycles(distRoot);
  assert.ok(moduleCount > 100, `expected > 100 compiled server modules, found ${moduleCount}`);
  assert.deepEqual(
    cycles,
    [],
    `Found top-level runtime circular dependencies:\n${cycles.map((c) => c.join(" <-> ")).join("\n")}`,
  );
});

test("domain services import novelEventBus from events/EventBus instead of the handler-registering events barrel", () => {
  const serviceFiles = walkFiles(path.join(srcRoot, "services"), ".ts");
  const offenders = [];

  for (const file of serviceFiles) {
    const source = fs.readFileSync(file, "utf8");
    if (/^import\s+(?!type\b)[^;]*\bnovelEventBus\b[^;]*from\s+["'][^"']*\/events["']/m.test(source)) {
      offenders.push(path.relative(srcRoot, file));
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `Services should import novelEventBus from events/EventBus to avoid loading registerNovelEventHandlers:\n${offenders.join("\n")}`,
  );
});
