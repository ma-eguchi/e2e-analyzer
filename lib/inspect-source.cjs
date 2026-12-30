'use strict';
const { parse } = require('@babel/parser');

const member = n => ['MemberExpression', 'OptionalMemberExpression'].includes(n?.type);
const call = n => ['CallExpression', 'OptionalCallExpression'].includes(n?.type);
const action = new Set(['click', 'dblclick', 'tap', 'hover', 'fill', 'clear', 'check', 'uncheck',
  'setChecked', 'selectOption', 'dragTo', 'dragAndDrop']);
const navigation = new Set(['goto', 'reload', 'goBack', 'goForward', 'waitForURL', 'waitForNavigation', 'setContent']);
const agentMethods = new Set(['act', 'assert', 'waitFor', 'extract']);

function literal(node) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
}

function name(node) {
  const key = node.property ?? node.key;
  return (!node.computed && key?.name) || literal(key);
}

function chain(node) {
  if (node?.type === 'Identifier') return node.name;
  if (member(node)) return chain(node.object) + '.' + name(node);
  return '';
}

function registerAlias({ id, init }, tests, namespaces, playwright) {
  if (id.type !== 'Identifier') return;
  const factory = call(init) ? chain(init.callee) : '';
  const base = factory.endsWith('.extend') ? factory.slice(0, -7) : chain(init);
  if (tests.has(base) || (base.endsWith('.test') && namespaces.has(base.slice(0, -5))) ||
      (factory === 'mergeTests' && playwright)) tests.add(id.name);
}

// Only follow literal declarations. Never evaluate a file, dynamic property, or import.
function bindings(body, result, e2eHint) {
  const values = new Map(), tests = new Set(['test']), namespaces = new Set();
  const expects = new Set(['expect']);
  const groups = new Set();
  const configs = new Set(['defineConfig']), exports = [];
  let otherRunner = false;
  function bind(source, original, local) {
    if (['vitest', '@jest/globals', 'mocha', 'node:test', 'bun:test'].includes(source)) otherRunner = true;
    if (local === 'test') tests.delete(local);
    if (local === 'expect') expects.delete(local);
    const e2e = /^(?:e2e|@e2e-dev\/(?:web|mobile|desktop|electron))$/.test(source);
    const direct = e2e || /^(?:@?playwright\/test|@playwright\/experimental-ct-[\w-]+)$/.test(source);
    const fixture = /^(?:\.|~\/|@\/|#)/.test(source) || /(?:^|\/)fixtures?(?:[./-]|$)/.test(source);
    if (!direct && !fixture) return;
    if (e2e) result.e2e = true;
    else if (direct) result.playwright = true;
    if (e2e && original === 'describe') groups.add(local);
    if (original === '*' || original === 'default') namespaces.add(local);
    // A fixture can be exported under any name, so also accept one that is imported as test.
    if (original === 'test' || (original === 'default' && direct) ||
        (local === 'test' && (original !== '*' || direct))) {
      if (!e2e && (direct || !e2eHint)) result.playwright = true;
      tests.add(local);
    }
    if (original === 'defineConfig') configs.add(local);
    if (original === 'expect') expects.add(local);
  }
  for (const statement of body) {
    const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (!node) continue;
    if (node.type === 'ExportDefaultDeclaration') exports.push(node.declaration);
    if (node.type === 'TSExportAssignment') exports.push(node.expression);
    const assign = node.expression;
    if (assign?.type === 'AssignmentExpression' && ['module.exports', 'exports.default'].includes(chain(assign.left)))
      exports.push(assign.right);
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      if (!node.specifiers.length) bind(node.source.value);
      for (const part of node.specifiers) {
        if (part.importKind === 'type') continue;
        const original = part.imported?.name ?? (part.type === 'ImportDefaultSpecifier' ? 'default' : '*');
        bind(node.source.value, original, part.local.name);
      }
    }
    if (call(assign) && assign.callee.name === 'require' && literal(assign.arguments[0]))
      bind(literal(assign.arguments[0]));
    if (node.type !== 'VariableDeclaration') continue;
    for (const { id, init } of node.declarations) {
      if (id.type === 'Identifier' && node.kind === 'const') values.set(id.name, init);
      const req = member(init) ? init.object : init;
      if (call(req) && req.callee.name === 'require' && literal(req.arguments[0])) {
        const source = literal(req.arguments[0]);
        if (id.type === 'Identifier') bind(source, member(init) ? name(init) : '*', id.name);
        for (const prop of id.properties ?? []) {
          if (prop.value?.type === 'Identifier') bind(source, name(prop), prop.value.name);
        }
      }
    }
  }
  function resolve(node) {
    for (let depth = 0; depth < 16; depth++) {
      if (node?.type === 'Identifier' && values.has(node.name)) node = values.get(node.name);
      else if (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'TSTypeAssertion'].includes(node?.type))
        node = node.expression;
      else return node;
    }
  }
  if (otherRunner && !result.playwright && !result.e2e) result.otherRunner = true;
  return { tests, configs, exports, resolve, namespaces, expects, groups };
}

function inspectConfig({ exports, configs, resolve }, result) {
  const seen = new Map();
  let inherited = false;
  // Returns whether the value sets testDir. A value that cannot be read counts as setting it,
  // because the file selection is already reported as approximate in that case.
  function visit(arg) {
    const node = resolve(arg);
    if (!node) return true;
    if (seen.has(node)) return seen.get(node);
    seen.set(node, false);
    if (call(node) && configs.has(node.callee.name ?? name(node.callee)))
      return node.arguments.map(value => visit(value)).includes(true);
    if (node.type === 'ArrayExpression') {
      for (const item of node.elements) {
        if (item?.type === 'SpreadElement') visit(item.argument);
        else if (item && !visit(item)) inherited = true;
      }
      return false;
    }
    if (node.type !== 'ObjectExpression') {
      result.dynamic = true;
      seen.set(node, true);
      return true;
    }
    let own = false;
    for (const prop of node.properties) {
      if (prop.type === 'SpreadElement') { own = visit(prop.argument) || own; continue; }
      const key = name(prop), value = resolve(prop.value);
      if (result.e2e && key === 'tests') {
        const entries = value?.type === 'ArrayExpression' ? value.elements : [value];
        const globs = entries.map(item => literal(resolve(item)));
        if (globs.length && globs.every(Boolean)) result.testGlobs = globs;
        else result.dynamic = true;
      }
      if (result.e2e && key === 'output') {
        const dir = literal(value);
        if (dir) result.reportFiles.push(dir + '/report.json');
        else result.dynamic = true;
      }
      if (key === 'testDir') {
        own = true;
        const dir = literal(value);
        if (dir) result.testDirs.push(dir);
        else result.dynamic = true;
      }
      if (key === 'projects') visit(value);
      if (key === 'testMatch' || key === 'testIgnore' || !key) result.dynamic = true;
      if (key === 'reporter') {
        for (const entry of value?.elements ?? []) {
          const pair = resolve(entry)?.elements;
          if (literal(resolve(pair?.[0])) !== 'json') continue;
          const output = resolve(pair[1])?.properties?.find(p => name(p) === 'outputFile');
          const file = literal(resolve(output?.value));
          if (file) result.reportFiles.push(file);
        }
      }
    }
    seen.set(node, own);
    return own;
  }
  if (!exports.length) result.dynamic = true;
  const own = exports.map(value => visit(value)).includes(true);
  // A project without testDir uses the directory of the config file when the config sets none.
  if (inherited && !own) result.testDirs.push('.');
  result.testDirs = [...new Set(result.testDirs)];
  result.reportFiles = [...new Set(result.reportFiles)];
}

// Keep the vocabulary closed. Only file/line/column point to the local code.
// Do not copy test titles, expected values, selectors, URLs or unknown matchers.
const checks = new Map([['CHECK_TOTAL','total'], ['CHECK_STATUS','status'],
  ['CHECK_COUNT','count'], ['CHECK_CART','cart']]);
const domMatchers = new Set([
  'toBeAttached', 'toBeChecked', 'toBeDisabled', 'toBeEditable', 'toBeEmpty', 'toBeEnabled',
  'toBeFocused', 'toBeHidden', 'toBeInViewport', 'toBeVisible', 'toContainClass', 'toContainText',
  'toHaveAccessibleDescription', 'toHaveAccessibleErrorMessage', 'toHaveAccessibleName', 'toHaveAttribute',
  'toHaveClass', 'toHaveCount', 'toHaveCSS', 'toHaveId', 'toHaveJSProperty', 'toHaveRole',
  'toHaveScreenshot', 'toHaveText', 'toHaveTitle', 'toHaveURL', 'toHaveValue', 'toHaveValues', 'toMatchAriaSnapshot',
]);
const matchers = new Set([...checks.keys(), ...domMatchers, 'other', 'toBeOK', 'toBe', 'toBeCloseTo',
  'toBeDefined', 'toBeUndefined', 'toBeFalsy', 'toBeTruthy', 'toBeNull', 'toBeNaN', 'toBeGreaterThan',
  'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeInstanceOf', 'toContain',
  'toContainEqual', 'toEqual', 'toHaveLength', 'toHaveProperty', 'toMatch', 'toMatchObject',
  'toStrictEqual', 'toThrow', 'toThrowError', 'toPass', 'toMatchSnapshot']);
const topics = new Set(['total', 'count', 'status', 'quantity', 'discount', 'shipping', 'payment', 'order', 'cart']);
const signals = new Set([...topics, 'navigation', 'click', 'fill', 'select', 'uiAction', 'request',
  'dom', 'http', 'calculation', 'input', 'url', 'visual', 'visibility', 'negated', 'parameterized']);
const isLayerSignal = value => signals.has(value);
const isLayerMatcher = value => matchers.has(value);

function addTopics(text, facts) {
  for (const word of text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)) {
    if (topics.has(word)) facts.add(word);
    if (word === 'orders') facts.add('order');
    if (word === 'qty') facts.add('quantity');
    if (word === 'coupon') facts.add('discount');
    if (['calculate','compute','sum','round'].includes(word)) facts.add('calculation');
  }
}

function assertion(node, names) {
  const { callee, arguments: args } = node;
  if (callee.name === 'verify' && checks.has(literal(args[0]))) {
    return { matcher: literal(args[0]), actual: args[2] };
  }
  if (!member(callee)) return;
  let base = callee.object, negated = false;
  while (member(base) && ['not','resolves','rejects'].includes(name(base))) {
    if (name(base) === 'not') negated = true;
    base = base.object;
  }
  if (!call(base)) return;
  const root = chain(base.callee).replace(/\.(soft|poll)$/, '');
  if (!names.expects.has(root) && !(root.endsWith('.expect') && names.namespaces.has(root.slice(0,-7)))) return;
  const matcher = name(callee);
  return { matcher: isLayerMatcher(matcher) ? matcher : 'other', actual: base.arguments[0], negated };
}

// Approximate source order, not execution order. Keep prior activity separate
// from the value being checked, so a click doesn't turn later arithmetic into a DOM read.
function collectAssertions(fn, repeated, names, file, output) {
  const prior = new Set(repeated ? ['parameterized'] : []);
  const reads = new Set(['locator','innerText','innerHTML','textContent','inputValue','getAttribute',
    'isVisible','isHidden','isChecked','isEnabled','count','allTextContents','allInnerTexts']);
  function visit(node, locals) {
    if (!node?.type || node.type === 'FunctionDeclaration') return;
    if (node.type === 'BlockStatement' || node.params) locals = new Map(locals);
    const facts = new Set();
    if (node.type === 'Identifier') {
      addTopics(node.name, facts);
      for (const fact of locals.get(node.name) ?? []) facts.add(fact);
    }
    if (node.type === 'BinaryExpression' && ['+','-','*','/','%','**'].includes(node.operator)) facts.add('calculation');
    const check = call(node) && assertion(node, names);
    // Don't inspect an assertion's expected values or any custom error message.
    if (check) {
      const { matcher, actual, negated } = check;
      const value = visit(actual, locals);
      const evidence = new Set([...prior, ...(value ?? [])]);
      if (checks.has(matcher)) evidence.add(checks.get(matcher));
      if (domMatchers.has(matcher)) evidence.add('dom');
      if (matcher === 'toBeOK') evidence.add('http');
      if (matcher === 'toHaveURL') evidence.add('url');
      if (matcher === 'toHaveScreenshot') evidence.add('visual');
      if (['toHaveValue','toHaveValues','toBeChecked'].includes(matcher)) evidence.add('input');
      if (['toBeVisible','toBeHidden','toBeInViewport'].includes(matcher)) evidence.add('visibility');
      if (['toHaveCount','toHaveLength'].includes(matcher)) evidence.add('count');
      if (negated) evidence.add('negated');
      const {line, column} = node.loc.start;
      output.push({file, line, column: column + 1, matcher, signals: [...evidence]});
      return facts;
    }
    if (node.type === 'VariableDeclarator') {
      const value = visit(node.init, locals);
      if (node.id.type === 'Identifier') locals.set(node.id.name, value);
      for (const prop of node.id.properties ?? []) {
        if (prop.value?.type === 'Identifier') locals.set(prop.value.name, value);
      }
      return;
    }
    if (node.type === 'ForOfStatement' && node.left.type === 'VariableDeclaration') {
      const element = node.left.declarations[0].id;
      const loop = new Map(locals);
      const source = visit(node.right, locals);
      if (element.type === 'Identifier') loop.set(element.name, source);
      visit(node.body, loop);
      return;
    }
    function merge(child) {
      for (const fact of visit(child, locals) ?? []) facts.add(fact);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'property' && member(node) && !node.computed) addTopics(value.name ?? '', facts);
      else if (Array.isArray(value)) value.forEach(merge);
      else if (value?.type) merge(value);
    }
    if (call(node) && member(node.callee)) {
      const method = name(node.callee);
      if (navigation.has(method) || chain(node.callee) === 'app.open') prior.add('navigation');
      if (action.has(method)) {
        prior.add(method === 'selectOption' ? 'select' : ['click','fill'].includes(method) ? method : 'uiAction');
      }
      if (reads.has(method) || method?.startsWith('getBy')) {
        facts.add('dom');
        if (method === 'getByTestId') addTopics(literal(node.arguments[0]) ?? '', facts);
      }
      if (method === 'url') facts.add('url');
      if (['get','post','put','patch','delete','fetch','head'].includes(method) &&
          /(^|\.)(api|request)$/.test(chain(node.callee.object))) {
        prior.add('request');
        facts.add('http');
      }
    }
    return facts;
  }
  visit(fn.body, new Map());
}

function inspectSource(source, relativeFile, { config = false, layers = false, e2e = false } = {}) {
  const plugins = ['decorators-legacy'];
  if (/\.[cm]?tsx?$/i.test(relativeFile)) plugins.push('typescript');
  if (!/\.[cm]?ts$/i.test(relativeFile)) plugins.push('jsx');
  const { program } = parse(source, { sourceType: 'unambiguous', plugins, attachComment: false });
  const result = { playwright: false, testDirs: [], reportFiles: [], declarations: 0, findings: [], dynamic: false };
  if (layers) result.assertions = [];
  const callbacks = new Map();
  const names = bindings(program.body, result, e2e);
  if ((config && /(?:^|\/)e2e\.config\./i.test(relativeFile)) || (e2e && !result.playwright)) result.e2e = true;
  if (config) {
    inspectConfig(names, result);
    return result;
  }
  const { namespaces, resolve } = names;
  const functions = new Map();
  if (layers) for (const node of program.body) {
    if (node.type === 'FunctionDeclaration' && node.id) functions.set(node.id.name, node);
  }
  if (result.e2e) result.agentSteps = [];
  function inspectCall(node, tests, agent) {
    const { callee, arguments: args, loc } = node;
    const report = (rule, extra) => result.findings.push({ rule, line: loc.start.line, column: loc.start.column + 1, ...extra });
    const method = member(callee) && name(callee);
    if (result.e2e && agentMethods.has(method) && agent && callee.object.name === agent) {
      result.agentSteps.push({ method, line: loc.start.line, column: loc.start.column + 1 });
    }
    const first = resolve(args[0]);
    function option(key) {
      const options = resolve(args.at(-1));
      const prop = options?.properties?.findLast(p => name(p) === key);
      return resolve(prop?.value);
    }
    if (method === 'waitForTimeout') {
      const ms = first?.type === 'NumericLiteral' ? first.value : null;
      report('fixed-wait', Number.isFinite(ms) ? { ms } : {});
    }
    if ((method === 'waitForLoadState' && literal(first) === 'networkidle') ||
        (navigation.has(method) && literal(option('waitUntil')) === 'networkidle')) report('network-idle');
    if (action.has(method)) {
      const force = option('force');
      if (force?.type === 'BooleanLiteral' && force.value) report('forced-action');
    }
    // test.each(rows)(title, fn) declares one static site, however many rows there are.
    const registrar = result.e2e && call(callee) && member(callee.callee) &&
      ['each', 'for', 'skipIf', 'runIf'].includes(name(callee.callee));
    const [root, ...parts] = chain(registrar ? callee.callee.object : callee).split('.');
    if (names.groups.has(root) && parts[0] === 'only') report('focused-test');
    if (!tests.has(root) || parts[0] === 'test') {
      if (!namespaces.has(root) || parts.shift() !== 'test') return;
    }
    const path = parts.join('.');
    const modifier = parts.at(-1);
    if (path === 'describe.configure' && literal(option('mode')) === 'serial') report('serial-suite');
    if (parts[0] === 'describe' && parts[1] === 'serial') report('serial-suite');
    if (modifier === 'only') report('focused-test');
    if (result.e2e && path === 'todo' && args.length) {
      report('skipped-test');
      result.declarations++;
      return;
    }
    if (args.length < 2) return;
    if (['skip', 'fixme', 'fail'].includes(modifier)) {
      // test.skip(condition, description) and fixture predicates are guards, not declarations.
      const body = args.at(-1);
      if (!['ArrowFunctionExpression', 'FunctionExpression'].includes(body.type) &&
          !(body.type === 'Identifier' && (literal(first) != null || first?.type === 'TemplateLiteral'))) return;
      if (modifier !== 'fail') report('skipped-test');
    }
    if (['', 'only', 'skip', 'fixme', 'fail'].includes(path) || (result.e2e && path === 'setup')) {
      result.declarations++;
      if (layers) {
        const fn = resolve(args.at(-1));
        return fn?.type === 'Identifier' ? functions.get(fn.name) : fn;
      }
    }
  }
  function visit(node, tests, repeated = false, agent = 'agent') {
    if (!node?.type) return;
    if (node.type === 'BlockStatement' || node.type === 'ForOfStatement' || node.params) {
      tests = new Set(tests);
      for (const param of node.params ?? []) {
        tests.delete(param.name);
        if (result.e2e && param.type === 'ObjectPattern') {
          const fixture = param.properties.find(p => name(p) === 'agent');
          if (fixture) agent = fixture.value?.name;
        }
      }
    }
    if (node.type === 'VariableDeclarator') registerAlias(node, tests, namespaces, result.playwright);
    if (call(node)) {
      const callback = inspectCall(node, tests, agent);
      if (callback?.body) {
        const each = call(node.callee) && ['each','for'].includes(name(node.callee.callee));
        callbacks.set(callback, repeated || each || callbacks.get(callback) || false);
      }
    }
    if (layers && (['ForOfStatement', 'ForInStatement', 'ForStatement'].includes(node.type) ||
        (call(node) && member(node.callee) && ['forEach', 'map'].includes(name(node.callee))))) repeated = true;
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, tests, repeated, agent));
      else if (value?.type) visit(value, tests, repeated, agent);
    }
  }
  visit(program, names.tests);
  for (const [fn, repeated] of callbacks) collectAssertions(fn, repeated, names, relativeFile, result.assertions);
  result.findings.sort((a, b) => a.line - b.line || a.column - b.column);
  return result;
}

module.exports = { inspectSource, isLayerMatcher, isLayerSignal };
