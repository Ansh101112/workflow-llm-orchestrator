// The eval suite: fixtures, tasks, and how an answer is judged correct.
//
// This used to be tasks.json read from disk. It is a module now because the
// same suite runs in three places -- the CLI, CI, and the web harness -- and a
// file read is the one of those three that does not survive being bundled into
// a serverless function. Same data, one definition, no drift.

export interface Expect {
  kind: 'number' | 'equals' | 'matches' | 'nonEmpty';
  value?: string | number;
  tolerance?: number;
}

export interface Task {
  id: string;
  goal: string;
  expect: Expect;
  // A file the task must have written, checked after the run.
  sideEffect?: { file: string; matches: string };
  // Exact number of replans the task must take. Present only where the replan
  // path is the thing under test -- elsewhere replanning is allowed but not
  // required.
  expectReplans?: number;
  // What this task is actually measuring. Shown in the UI, not used by the run.
  probes: string[];
}

export interface Suite {
  fixtures: { files: Record<string, string>; http: Record<string, string> };
  // Goals the mock provider deliberately gets wrong on the first attempt, so
  // the replan path is exercised for real instead of assumed to work.
  breakFirstAttempt: string[];
  tasks: Task[];
}

export const SUITE: Suite = {
  fixtures: {
    files: {
      'data.csv': 'item,qty\nwidget,12\ngadget,7\nsprocket,23\nflange,4\n',
      'notes.md':
        'The retro surfaced one theme. Deploys are slow because migrations run serially. Everything else was noise.\n',
    },
    http: {
      'https://example.com/user.json':
        '{"name": "Ada Lovelace", "role": "engineer", "id": 1815}',
    },
  },

  breakFirstAttempt: ['What is the average of the numbers in data.csv'],

  tasks: [
    {
      id: 'arith-percent',
      goal: 'Calculate 17% of 4820',
      expect: { kind: 'number', value: 819.4, tolerance: 0.001 },
      probes: ['single-step planning', 'tool selection over llm_generate'],
    },
    {
      id: 'http-json-path',
      goal: 'Fetch https://example.com/user.json and report the field name',
      expect: { kind: 'equals', value: 'Ada Lovelace' },
      probes: ['two-step dependency', 'cross-step data flow', 'path extraction'],
    },
    {
      id: 'file-aggregate-write',
      goal: 'Sum the numbers in data.csv and write the total to out.txt',
      expect: { kind: 'matches', value: 'wrote .* to out\.txt' },
      sideEffect: { file: 'out.txt', matches: '^46$' },
      probes: ['three-step chain', 'mutating tool', 'typed reference passing'],
    },
    {
      id: 'file-summarize',
      goal: 'Summarize notes.md in one sentence',
      expect: { kind: 'nonEmpty' },
      probes: ['read-then-generate', 'llm tool as a plan node'],
    },
    {
      id: 'replan-recovery',
      goal: 'What is the average of the numbers in data.csv',
      expect: { kind: 'number', value: 11.5, tolerance: 0.001 },
      expectReplans: 1,
      probes: [
        'verification catches a wrong-tool plan',
        'replan recovers',
        'budget respected',
      ],
    },
  ],
};

// Is this answer correct? Deliberately not an LLM call -- an eval that grades
// itself with a model measures the grader as much as the system.
export function checkAnswer(answer: unknown, expect: Expect): { ok: boolean; why: string } {
  switch (expect.kind) {
    case 'number': {
      const n = typeof answer === 'number'
        ? answer
        : Number(String(answer).match(/-?\d+(\.\d+)?/)?.[0]);
      if (!Number.isFinite(n)) return { ok: false, why: `expected a number, got ${JSON.stringify(answer)}` };
      const ok = Math.abs(n - Number(expect.value)) <= (expect.tolerance ?? 1e-9);
      return { ok, why: ok ? 'numeric match' : `expected ${expect.value}, got ${n}` };
    }
    case 'equals': {
      const ok = String(answer).trim() === String(expect.value);
      return { ok, why: ok ? 'exact match' : `expected "${expect.value}", got "${String(answer).slice(0, 80)}"` };
    }
    case 'matches': {
      const ok = new RegExp(String(expect.value)).test(String(answer));
      return { ok, why: ok ? 'pattern match' : `"${String(answer).slice(0, 80)}" does not match /${expect.value}/` };
    }
    case 'nonEmpty': {
      const ok = answer !== undefined && answer !== null && String(answer).trim().length > 0;
      return { ok, why: ok ? 'non-empty' : 'answer was empty' };
    }
  }
}
