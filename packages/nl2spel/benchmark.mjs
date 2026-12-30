#!/usr/bin/env node
/**
 * Quick performance benchmark for NL2SpEL core.
 * Used by CI workflow to verify SLO targets; exits non-zero when one fails.
 */
import {
  PatternMatcher,
  BUILTIN_PATTERNS,
  IntentClassifier,
  TemplateEngine,
  ValidationPipeline,
} from './dist/index.js';

let failed = false;

function report(label, iterations, elapsed, avg, slo) {
  const pass = avg <= slo;
  if (!pass) failed = true;
  console.log(`${label}: ${iterations} runs in ${elapsed}ms`);
  console.log(`Average: ${avg.toFixed(3)}ms`);
  console.log(`SLO target: <= ${slo}ms — ${pass ? 'PASS' : 'FAIL'}`);
}

const inputs = ['订单金额大于1000', 'amount > 500', '备注为空', '用户是VIP'];

// ===== Pattern matching =====
console.log('Pattern Matching Benchmarks:');
console.log('');

const matcher = new PatternMatcher(BUILTIN_PATTERNS);
for (const input of inputs) matcher.match(input);

let start = Date.now();
for (let i = 0; i < 1000; i++) {
  for (const input of inputs) {
    matcher.match(input);
  }
}
let elapsed = Date.now() - start;
report('Pattern matching', 4000, elapsed, elapsed / 4000, 1);

// ===== Intent classification =====
console.log('');
console.log('Intent Classification Benchmarks:');
console.log('');

const classifier = new IntentClassifier();
for (const input of inputs) classifier.classify(input);

start = Date.now();
for (let i = 0; i < 500; i++) {
  for (const input of inputs) {
    classifier.classify(input);
  }
}
elapsed = Date.now() - start;
report('Intent classification', 2000, elapsed, elapsed / 2000, 5);

// ===== Template generation =====
console.log('');
console.log('Template Generation Benchmarks:');
console.log('');

const templateEngine = new TemplateEngine();
const classified = inputs.map((input) => [input, classifier.classify(input)]);
for (const [input, intent] of classified) templateEngine.generate(input, intent);

start = Date.now();
for (let i = 0; i < 500; i++) {
  for (const [input, intent] of classified) {
    templateEngine.generate(input, intent);
  }
}
elapsed = Date.now() - start;
report('Template generation', 2000, elapsed, elapsed / 2000, 10);

// ===== Validation pipeline =====
console.log('');
console.log('Validation Pipeline Benchmarks:');
console.log('');

const pipeline = new ValidationPipeline();
const expressions = ['#amount > 1000', '#remark == null', '#age between {18, 60}', 'hasRole(\'VIP\')'];
for (const expression of expressions) await pipeline.validate(expression);

start = Date.now();
for (let i = 0; i < 200; i++) {
  for (const expression of expressions) {
    await pipeline.validate(expression);
  }
}
elapsed = Date.now() - start;
report('Validation pipeline', 800, elapsed, elapsed / 800, 5);

if (failed) {
  console.error('\nOne or more performance SLO targets were missed.');
  process.exitCode = 1;
}
