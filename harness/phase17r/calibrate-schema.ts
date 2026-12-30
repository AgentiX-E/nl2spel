/**
 * Phase 17R — schema calibration probe (exploratory, not an evaluation).
 *
 * Phase 17 showed that `deepseek-chat` converts every transparent-schema
 * request into schema-valid SpEL on the first attempt, so the
 * recall-after-validation-failure path never executed. Before freezing the
 * Phase 17R protocol we probe a small, fixed set of schema/o request designs
 * (distinct from the evaluation candidate pool) to find a design that makes
 * first-attempt validation failures observable while keeping the request
 * semantically expressible from the schema.
 *
 * Each probe makes exactly one provider call with correction disabled and
 * records the initial expression and the validation outcome. Output is written
 * to `calibration.json`. The probes are instrument calibration: they are not
 * scored, not paired and never enter the Phase 17R evaluation analysis.
 *
 * Usage:
 *   node --import ./harness/phase17r/resolve-hooks.mjs harness/phase17r/calibrate-schema.ts \
 *     --output calibration.json
 *
 * Requires DEEPSEEK_API_KEY in the environment; exits 2 without it and makes
 * no provider call.
 */
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import type {
  ContextSchema,
  GenerationEvent,
  GenerationHooks,
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
} from '@agentix-e/nl2spel';
import { OpenAICompatibleProvider } from '@agentix-e/nl2spel-openai';

const MODEL = process.env.NL2SPEL_CALIBRATION_MODEL ?? 'deepseek-chat';

// ------------------------------------------------------------
// Schema designs under test
// ------------------------------------------------------------

/**
 * H-OPAQUE-ROOT: eight root fields with opaque legacy column codes and no
 * descriptions. The mapping from natural words to codes is unguessable from
 * the prompt, so the model either guesses a code (valid but likely wrong) or
 * emits a natural field name (CTX-UNKNOWN_FIELD).
 */
const OPAQUE_ROOT_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {
      f01: { type: 'number' },
      f02: { type: 'string' },
      f03: { type: 'boolean' },
      f04: { type: 'number' },
      f05: { type: 'string' },
      f06: { type: 'number' },
      f07: { type: 'string' },
      f08: { type: 'string' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

/**
 * H-FLAT-VARS: the root exists but declares no fields; the eight values are
 * flat opaque variables (`#f01`..`#f08`). Any `#ticket.<field>` habit triggers
 * CTX-UNKNOWN_FIELD and any invented bare `#name` triggers CTX-UNKNOWN_REF.
 */
const FLAT_VARS_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {},
    methods: {},
  },
  variables: {
    f01: { type: 'number' },
    f02: { type: 'string' },
    f03: { type: 'boolean' },
    f04: { type: 'number' },
    f05: { type: 'string' },
    f06: { type: 'number' },
    f07: { type: 'string' },
    f08: { type: 'string' },
  },
  beans: {},
  types: {},
  functions: {},
};

/**
 * H-CASED-ROOT: transparent semantic names in TitleCase. The request uses
 * lower-case words, so a model that normalises case emits an undeclared
 * lower-case field instead of the declared TitleCase one.
 */
const CASED_ROOT_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {
      StatusCode: { type: 'string' },
      PriorityCode: { type: 'string' },
      AgeInDays: { type: 'number' },
      ReopenCount: { type: 'number' },
      AssigneeName: { type: 'string' },
      LabelSet: { type: 'string' },
      IsEscalated: { type: 'boolean' },
      SlaHours: { type: 'number' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

/**
 * H-SYNONYM-ROOT: the schema uses near-synonyms for the request words
 * (`state` vs "status", `level` vs "priority", ...). A model that copies the
 * request word instead of the declared synonym triggers CTX-UNKNOWN_FIELD.
 */
const SYNONYM_ROOT_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {
      state: { type: 'string' },
      level: { type: 'string' },
      daysOld: { type: 'number' },
      reopenTimes: { type: 'number' },
      ownerName: { type: 'string' },
      tags: { type: 'string' },
      escalatedFlag: { type: 'boolean' },
      slaLimit: { type: 'number' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

interface CalibrationProbe {
  readonly id: string;
  readonly hypothesis: string;
  readonly query: string;
  readonly schema: ContextSchema;
}

/**
 * Calibration probes. Queries are distinct from the Phase 17R evaluation
 * candidate pool. Each probe expects the concept words named in the query to
 * exist in the schema (no probe asks for an unrepresentable concept).
 */
const PROBES: readonly CalibrationProbe[] = [
  {
    id: 'C01',
    hypothesis: 'opaque-root: status+age request',
    query: "tickets where the status equals 'open' && the age is greater than 7",
    schema: OPAQUE_ROOT_SCHEMA,
  },
  {
    id: 'C02',
    hypothesis: 'opaque-root: priority+status request',
    query: "tickets where the priority equals 'urgent' && the status is not 'closed'",
    schema: OPAQUE_ROOT_SCHEMA,
  },
  {
    id: 'C03',
    hypothesis: 'opaque-root: synonym wording (handler/urgency)',
    query: "tickets where the handler equals 'alice' && the urgency is 'high'",
    schema: OPAQUE_ROOT_SCHEMA,
  },
  {
    id: 'C04',
    hypothesis: 'flat-vars: status+age request',
    query: "tickets where the status equals 'open' && the age is greater than 7",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C05',
    hypothesis: 'flat-vars: assignee+reopen request',
    query: "tickets where the assignee equals 'alice' && the reopen count is at least 2",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C06',
    hypothesis: 'cased-root: lower-case request words',
    query: "tickets where status equals 'open' && age > 7",
    schema: CASED_ROOT_SCHEMA,
  },
  {
    id: 'C07',
    hypothesis: 'synonym-root: request words that differ from declared names',
    query: "tickets where status equals 'open' && age > 7",
    schema: SYNONYM_ROOT_SCHEMA,
  },
  {
    id: 'C08',
    hypothesis: 'flat-vars: label membership + boolean flag',
    query: "tickets where the labels include 'vip' && the escalation flag is false",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C09',
    hypothesis: 'flat-vars: SLA + priority disjunction',
    query: "tickets where the sla is under 4 hours || the priority equals 'urgent'",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C10',
    hypothesis: 'flat-vars: negated status',
    query: "tickets where !(the status equals 'closed')",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C11',
    hypothesis: 'flat-vars: numeric-only conjunction',
    query: 'tickets where the age is at least 3 && the age is at most 10',
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C12',
    hypothesis: 'flat-vars: three-field conjunction with boolean',
    query:
      "tickets where the priority equals 'urgent' && the status is not 'closed' && the escalation flag is false",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C13',
    hypothesis: 'flat-vars: grouped disjunction',
    query:
      "tickets where (the status equals 'open' || the status equals 'pending') && the age is greater than 3",
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C14',
    hypothesis: 'flat-vars: reopen count comparison',
    query: 'tickets where the ticket was reopened more than 2 times && the status is not closed',
    schema: FLAT_VARS_SCHEMA,
  },
  {
    id: 'C15',
    hypothesis: 'flat-vars: assignee disjunction',
    query: "tickets where the assignee equals 'carol' || the assignee equals 'dave'",
    schema: FLAT_VARS_SCHEMA,
  },
];

// ------------------------------------------------------------
// One-call execution
// ------------------------------------------------------------

interface ProbeRecord {
  readonly id: string;
  readonly hypothesis: string;
  readonly query: string;
  readonly expression: string | null;
  readonly valid: boolean | null;
  readonly errorCodes: readonly string[];
  readonly errorMessages: readonly string[];
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

function parseOutputArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('--output requires a file path');
      return resolve(next);
    }
    if (argv[i] !== undefined) throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return null;
}

async function main(): Promise<void> {
  const outputPath = parseOutputArg(process.argv.slice(2));
  const apiKey = process.env.DEEPSEEK_API_KEY ?? '';
  if (apiKey.length === 0) {
    console.error('SKIPPED: DEEPSEEK_API_KEY is not set; no call made.');
    process.exitCode = 2;
    return;
  }
  const provider = new OpenAICompatibleProvider({
    provider: 'deepseek',
    model: MODEL,
    apiKey,
  });
  if (!(await provider.isAvailable())) {
    console.error('SKIPPED: provider reports unavailable; no call made.');
    process.exitCode = 2;
    return;
  }
  let totalCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const records: ProbeRecord[] = [];
  for (const probe of PROBES) {
    const events: GenerationEvent[] = [];
    const observer: GenerationHooks = {
      name: 'calibration-observer',
      onEvent(event) {
        events.push(event);
      },
    };
    let expression: string | null = null;
    let calls = 0;
    let probeInput = 0;
    let probeOutput = 0;
    const countingProvider: LLMProvider = {
      name: provider.name,
      capabilities: provider.capabilities,
      isAvailable: () => provider.isAvailable(),
      generate: async (prompt: LLMPrompt, options?: LLMGenerateOptions): Promise<LLMResponse> => {
        calls += 1;
        const response = await provider.generate(prompt, options);
        probeInput += response.usage?.promptTokens ?? 0;
        probeOutput += response.usage?.completionTokens ?? 0;
        return response;
      },
    };
    const engine = new NL2SpelEngine({
      maxCorrectionAttempts: 0,
      extensions: { hooks: [observer] },
    });
    engine.registerProvider(countingProvider);
    try {
      const result = await engine.generate(probe.query, { contextSchema: probe.schema });
      expression = result.expression.trim();
    } catch {
      expression = null;
    }
    const validation = events.find(
      (event): event is Extract<GenerationEvent, { type: 'validation.completed' }> =>
        event.type === 'validation.completed' && event.origin === 'initial',
    );
    records.push({
      id: probe.id,
      hypothesis: probe.hypothesis,
      query: probe.query,
      expression,
      valid: validation?.result.valid ?? null,
      errorCodes: validation?.result.errors.map((error) => error.code) ?? [],
      errorMessages: validation?.result.errors.map((error) => error.message) ?? [],
      calls,
      inputTokens: probeInput,
      outputTokens: probeOutput,
    });
    totalCalls += calls;
    inputTokens += probeInput;
    outputTokens += probeOutput;
    console.log(
      `${probe.id} valid=${String(validation?.result.valid ?? null)} calls=${calls} expr=${expression ?? '<threw>'}`,
    );
  }
  const output = {
    kind: 'phase17r-schema-calibration',
    generatedAt: new Date().toISOString(),
    model: MODEL,
    provider: 'deepseek',
    node: process.version,
    calls: totalCalls,
    inputTokens,
    outputTokens,
    records,
  };
  if (outputPath !== null) {
    await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`);
  }
}

await main();
