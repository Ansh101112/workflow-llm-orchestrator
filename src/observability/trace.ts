import type { RunResult, TraceEvent } from '../types.ts';

// Collects the run log and formats it for printing.
//
// A run that only tells you "success: false" is impossible to debug. So every
// stage change, tool call, retry and verdict gets recorded here with a
// timestamp, and you can read back exactly what happened and in what order.
export class Tracer {
  private events: TraceEvent[] = [];
  private readonly t0 = performance.now();

  private readonly onEvent?: (e: TraceEvent) => void;

  constructor(onEvent?: (e: TraceEvent) => void) {
    this.onEvent = onEvent;
  }

  emit(e: Omit<TraceEvent, 't'>): void {
    const full: TraceEvent = { ...e, t: Math.round(performance.now() - this.t0) };
    this.events.push(full);
    this.onEvent?.(full);
  }

  all(): TraceEvent[] {
    return this.events;
  }

  elapsed(): number {
    return performance.now() - this.t0;
  }
}

const ICON = { info: ' ', warn: '!', error: 'x' } as const;

export function formatTrace(events: TraceEvent[]): string {
  return events
    .map((e) => `${String(e.t).padStart(6)}ms ${ICON[e.level]} [${e.phase.padEnd(8)}] ${e.msg}`)
    .join('\n');
}

export function formatRun(run: RunResult): string {
  const lines: string[] = [];
  lines.push(`goal      : ${run.goal}`);
  lines.push(`outcome   : ${run.success ? 'SUCCESS' : 'FAILED'}${run.replans ? ` (after ${run.replans} replan${run.replans > 1 ? 's' : ''})` : ''}`);
  if (run.verdict) lines.push(`verdict   : ${run.verdict.passed ? 'pass' : 'fail'} -- ${run.verdict.reason} (conf ${run.verdict.confidence.toFixed(2)})`);
  lines.push(`answer    : ${render(run.answer)}`);
  lines.push(`llm       : ${run.usage.calls} calls, ${run.usage.promptTokens} in / ${run.usage.completionTokens} out`);
  lines.push(`wall time : ${run.ms.toFixed(0)}ms`);
  lines.push('');
  lines.push('steps:');
  for (const s of run.steps) {
    const mark = s.status === 'ok' ? 'ok  ' : s.status === 'failed' ? 'FAIL' : s.status.slice(0, 4);
    const v = s.verdict ? ` | verify ${s.verdict.passed ? 'pass' : 'FAIL'}: ${s.verdict.reason}` : '';
    const detail = s.status === 'ok' ? render(s.output, 80) : s.error ?? '';
    lines.push(`  [${mark}] ${s.stepId.padEnd(4)} ${s.tool.padEnd(16)} ${String(Math.round(s.ms)).padStart(5)}ms  ${detail}${v}`);
  }
  return lines.join('\n');
}

function render(v: unknown, max = 200): string {
  if (v === undefined) return '(none)';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const flat = s.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}
