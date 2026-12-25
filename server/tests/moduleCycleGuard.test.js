const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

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

function unwrapParens(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isStaticMember(node) {
  return Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword));
}

function extractTopLevelRequireSpecifiers(fileName, sourceText) {
  const sourceFile = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers = new Set();

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (
        ts.isIdentifier(callee)
        && callee.text === "require"
        && node.arguments.length === 1
        && ts.isStringLiteralLike(node.arguments[0])
      ) {
        specifiers.add(node.arguments[0].text);
        return;
      }
      // Immediately-invoked function expressions execute at module load time.
      if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
        for (const arg of node.arguments) {
          visit(arg);
        }
        if (callee.body) {
          visit(callee.body);
        }
        return;
      }
    }

    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isConstructorDeclaration(node)
    ) {
      return;
    }

    if (
      ts.isMethodDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
    ) {
      if (node.name && ts.isComputedPropertyName(node.name)) {
        visit(node.name.expression);
      }
      return;
    }

    if (ts.isPropertyDeclaration(node)) {
      if (node.name && ts.isComputedPropertyName(node.name)) {
        visit(node.name.expression);
      }
      if (isStaticMember(node) && node.initializer) {
        visit(node.initializer);
      }
      return;
    }

    ts.forEachChild(node, visit);
  }

  ts.forEachChild(sourceFile, visit);
  return [...specifiers];
}

function findTopLevelRuntimeCycles(rootDir) {
  const files = walkFiles(rootDir, ".js");
  const fileSet = new Set(files);
  const graph = new Map();

  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const deps = [];
    for (const specifier of extractTopLevelRequireSpecifiers(file, source)) {
      const target = resolveRelativeModule(file, specifier, fileSet, ".js");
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
      if (component.length > 1 || (component.length === 1 && (graph.get(node) ?? []).includes(node))) {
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

test("AST extractor detects top-level requires including IIFEs, computed properties, static blocks, and ignores deferred scopes", () => {
  const sample = `
    "use strict";
    var bar_1 = require("./bar");
    const baz_1 = __importDefault(require("./baz"));
    __exportStar(require("./qux"), exports);
    (require)("./paren");
    require("./side-effect");
    (() => require("./iife-arrow"))();
    (function() { require("./iife-fn"); })();
    class Sample {
      static eager = require("./static-field");
      static { require("./static-block"); }
      [require("./computed-method")]() { return require("./lazy-method"); }
      instanceField = require("./instance-field-deferred");
    }
    function lazyLoader() {
      return require("./lazy-only");
    }
  `;
  const specifiers = extractTopLevelRequireSpecifiers("sample.js", sample).sort();
  assert.deepEqual(specifiers, [
    "./bar",
    "./baz",
    "./computed-method",
    "./iife-arrow",
    "./iife-fn",
    "./paren",
    "./qux",
    "./side-effect",
    "./static-block",
    "./static-field",
  ]);
});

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
