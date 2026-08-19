/* ------------------------------------------------------------------ *
 * workflow-llm-orchestrator -- live harness frontend
 *
 * No framework, no server. engine.js is the orchestrator itself -- planner,
 * plan validator, DAG executor, verifier, replanner and the eval harness --
 * bundled for the browser and running in this tab.
 *
 * Everything that could go stale (the tool list, the tasks, the baselines, the
 * planner prompt) is read out of the engine at load time rather than written
 * down again here, so there is no second copy of the truth to drift.
 * ------------------------------------------------------------------ */

import { meta, runHarnessTask, runGoal, tasksOf } from './engine.js';

const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Escape anything that came from a model, a tool, or a text field. */
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const pct  = (n) => `${(n * 100).toFixed(0)}%`;
const num  = (n, d = 1) => Number(n).toFixed(d);
const json = (v) => esc(JSON.stringify(v, null, 2));

const STORE_KEY = 'wfo.variants.v1';

const state = {
  meta: null,
  /** Variants the visitor built, from localStorage. */
  mine: [],
  /** variantId -> { outcomes: [], running: bool, error: string } */
  results: new Map(),
  apiKey: '',
  /** Rows in the "your own tasks" and "your own files" editors. */
  customTasks: [],
  fixtures: [],
};

/* ------------------------------------------------------------------ *
 * storage
 * ------------------------------------------------------------------ */

function loadMine() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    state.mine = Array.isArray(raw) ? raw : [];
  } catch {
    state.mine = [];
  }
}

function saveMine() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state.mine));
  } catch {
    /* private browsing, quota, whatever -- the variant still runs, it just
       will not survive a reload. Not worth interrupting anyone over. */
  }
}

const allVariants = () => [...(state.meta?.baselines ?? []), ...state.mine];
const findVariant = (id) => allVariants().find((v) => v.id === id);

/* ------------------------------------------------------------------ *
 * scheduling
 * ------------------------------------------------------------------ */

/**
 * Hand the browser a chance to paint.
 *
 * The engine is fast enough on the mock provider that a whole sweep finishes
 * inside a single frame, which would mean the progress counter never actually
 * appears -- the table would sit still and then be finished. Yielding between
 * tasks costs nothing and makes the run legible.
 */
const yieldToPaint = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

/** Run jobs one at a time, yielding between them. */
async function pool(items, _n, fn) {
  for (const item of items) {
    await fn(item);
    await yieldToPaint();
  }
}

/* ------------------------------------------------------------------ *
 * scorecard maths -- mirrors evals/harness.ts summarize()
 * ------------------------------------------------------------------ */

function summarize(outcomes) {
  const n = Math.max(1, outcomes.length);
  const sum = (f) => outcomes.reduce((a, o) => a + f(o), 0);
  const passed = outcomes.filter((o) => o.passed).length;
  return {
    tasks: outcomes.length,
    passed,
    successRate: passed / n,
    planValidity: outcomes.filter((o) => o.planValid).length / n,
    meanSteps: sum((o) => o.steps) / n,
    replanRate: sum((o) => o.replans) / n,
    verifierCaught: sum((o) => o.verifierCaught),
    llmCallsPerTask: sum((o) => o.llmCalls) / n,
    tokensPerTask: sum((o) => o.promptTokens + o.completionTokens) / n,
    msPerTask: sum((o) => o.ms) / n,
  };
}

/* ------------------------------------------------------------------ *
 * plan DAG
 *
 * Layered left-to-right: a step's column is the longest path from any root,
 * which puts every dependency strictly left of the thing that needs it. Steps
 * sharing a column are exactly the steps that may run at the same time -- the
 * picture and the scheduler agree because they use the same rule.
 * ------------------------------------------------------------------ */

const NODE_W = 168, NODE_H = 54, GAP_X = 58, GAP_Y = 16, PAD = 8;

/** graph uid -> the trace slice that graph can replay. */
const REPLAYS = new Map();

function layoutPlan(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const depth = new Map();

  const calc = (id, seen) => {
    if (depth.has(id)) return depth.get(id);
    if (seen.has(id)) return 0;              // validator rejects cycles; be safe anyway
    seen.add(id);
    const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
    const d = deps.length ? 1 + Math.max(...deps.map((x) => calc(x, seen))) : 0;
    seen.delete(id);
    depth.set(id, d);
    return d;
  };
  steps.forEach((s) => calc(s.id, new Set()));

  const columns = [];
  for (const s of steps) {
    const d = depth.get(s.id) ?? 0;
    (columns[d] ||= []).push(s);
  }

  const pos = new Map();
  columns.forEach((col, ci) => {
    col.forEach((s, ri) => {
      pos.set(s.id, { x: PAD + ci * (NODE_W + GAP_X), y: PAD + ri * (NODE_H + GAP_Y) });
    });
  });

  return {
    pos,
    width: PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * GAP_X,
    height: PAD * 2 + Math.max(1, ...columns.map((c) => c.length)) * (NODE_H + GAP_Y) - GAP_Y,
    parallel: Math.max(1, ...columns.map((c) => c.length)),
  };
}

function renderDag(plan, statusById, opts = {}) {
  const steps = plan.steps ?? [];
  if (!steps.length) return '<p class="empty">No plan was produced.</p>';

  const { pos, width, height, parallel } = layoutPlan(steps);
  const byId = new Map(steps.map((s) => [s.id, s]));

  const depthOf = (id) => Math.round((pos.get(id).x - PAD) / (NODE_W + GAP_X));

  const edges = steps.flatMap((s) => (s.dependsOn ?? [])
    .filter((d) => byId.has(d))
    .map((d) => {
      const a = pos.get(d), b = pos.get(s.id);
      const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
      const x2 = b.x,          y2 = b.y + NODE_H / 2;
      const mid = x1 + (x2 - x1) / 2;
      // pathLength=1 normalises every edge, so one dash rule animates them all
      // at the same visual speed regardless of how long the curve actually is.
      return `<path class="dag-edge" pathLength="1"
        data-from="${esc(d)}" data-to="${esc(s.id)}"
        style="--delay:${depthOf(d) * 0.14 + 0.1}s"
        d="M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}" marker-end="url(#arw)"/>`;
    }));

  const nodes = steps.map((s) => {
    const p = pos.get(s.id);
    const st = statusById?.get?.(s.id);
    const cls = ['dag-node', st?.status ?? '', s.id === plan.finalStep ? 'final' : ''].join(' ').trim();
    const ms = st?.ms !== undefined ? `${Math.round(st.ms)}ms` : '';
    const tip = [
      s.rationale ? `why: ${s.rationale}` : '',
      s.expects ? `expects: ${s.expects}` : '',
    ].filter(Boolean).join('\n');
    // Staggered by column, so the graph assembles in dependency order rather
    // than all at once -- the animation says the same thing the layout does.
    return `<g class="${esc(cls)}" data-step="${esc(s.id)}"
      style="--delay:${depthOf(s.id) * 0.14}s"
      transform="translate(${p.x},${p.y})">
      <title>${esc(tip || s.tool)}</title>
      <rect width="${NODE_W}" height="${NODE_H}" rx="8"/>
      <rect class="dag-glow" width="${NODE_W}" height="${NODE_H}" rx="8"/>
      <text class="dag-id" x="10" y="17">${esc(s.id)}${s.id === plan.finalStep ? ' &#9733; final' : ''}</text>
      <text class="dag-tool" x="10" y="34">${esc(s.tool)}</text>
      <text class="dag-ms" x="10" y="47">${esc(ms)}</text>
    </g>`;
  });

  const note = parallel > 1
    ? `${parallel} steps share a column, so they run at the same time`
    : 'every step depends on the one before it &mdash; nothing to overlap';

  // Markers can't inherit the stroke colour of the path that uses them, so each
  // graph gets its own with a unique id.
  const uid = `d${(renderDag.n = (renderDag.n ?? 0) + 1)}`;
  // The trace is handed over by reference rather than serialised into the
  // markup -- a run's events are far larger than the graph that shows them.
  if (opts.events) REPLAYS.set(uid, opts.events);

  return `
    <div class="dag-wrap" data-replay-id="${uid}">
      <div class="dag-scroll">
        <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img"
             aria-label="Plan dependency graph">
          <defs>
            <marker id="arw-${uid}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0 L8 4 L0 8 z" class="dag-arrow"/>
            </marker>
          </defs>
          ${edges.join('').replaceAll('url(#arw)', `url(#arw-${uid})`)}
          ${nodes.join('')}
        </svg>
      </div>
      <div class="dag-controls">
        ${opts.replay === false ? '' : `
          <button type="button" class="btn btn-sm dag-play" data-replay>&#9654;&nbsp; Replay this run</button>`}
        <span class="dag-status"></span>
      </div>
    </div>
    <div class="dag-legend">
      <span>${steps.length} step${steps.length === 1 ? '' : 's'} &middot; ${note}</span>
      ${opts.legend === false ? '' : `
        <span><i style="border-color:var(--pass)"></i>succeeded</span>
        <span><i style="border-color:var(--fail)"></i>failed</span>
        <span><i style="border-color:var(--ink-faint);border-style:dashed"></i>skipped</span>`}
    </div>`;
}

/* ------------------------------------------------------------------ *
 * replaying a run through the graph
 *
 * Every frame here is driven by a real trace event. The only thing invented is
 * the pacing -- a mock run finishes in single-digit milliseconds, which is not
 * a thing anybody can watch -- so events are spaced out evenly and the panel
 * says so. Nothing is reordered and nothing is fabricated.
 * ------------------------------------------------------------------ */

const STEP_MS = 620;

async function replayRun(wrap, events, opts = {}) {
  const svg = $('svg', wrap);
  const status = $('.dag-status', wrap);
  const btn = $('[data-replay]', wrap);
  if (!svg || wrap.dataset.playing === '1') return;

  wrap.dataset.playing = '1';
  if (btn) btn.disabled = true;

  const nodes = new Map($$('[data-step]', svg).map((g) => [g.dataset.step, g]));
  const edgesInto = (id) => $$(`[data-to="${CSS.escape(id)}"]`, svg);
  const settled = new Set();

  // Start from a blank slate: everything dim, nothing drawn yet.
  svg.classList.add('is-replaying');
  nodes.forEach((g) => g.classList.remove('is-running', 'is-done', 'is-bad', 'is-blocked'));
  $$('.dag-edge', svg).forEach((e) => e.classList.remove('is-live'));

  const say = (msg, level = 'info') => {
    if (!status) return;
    status.textContent = msg;
    status.className = `dag-status lvl-${level}`;
  };
  const beat = (ms) => new Promise((r) => setTimeout(r, ms * (SPEEDS[live.speed] ?? 1)));

  for (const e of events) {
    if (live.skip) break;
    let m;

    if (e.phase === 'execute' && (m = e.msg.match(/^->\s+(\S+)\s+(\S+)/))) {
      const g = nodes.get(m[1]);
      if (!g) continue;
      edgesInto(m[1]).forEach((edge) => edge.classList.add('is-live'));
      g.classList.add('is-running');
      say(`${m[1]} — running ${m[2]}`);
      await beat(STEP_MS);
      g.classList.remove('is-running');
      g.classList.add('is-done');
      settled.add(m[1]);

    } else if (e.phase === 'execute' && e.level === 'warn' && (m = e.msg.match(/^\s*(\S+)\s+failed\s+\((transient|semantic)\)/))) {
      // A step that threw. Distinct from a step that ran and was judged wrong.
      const g = nodes.get(m[1]);
      if (g) { g.classList.remove('is-running', 'is-done'); g.classList.add('is-bad'); }
      say(e.msg.trim(), 'warn');
      await beat(STEP_MS);

    } else if (e.phase === 'execute' && e.msg.includes('unsatisfiable dependencies')) {
      // Everything still un-run is stuck behind something that failed. Showing
      // that is the whole point of watching a run rather than reading a score.
      nodes.forEach((g, id) => {
        if (!settled.has(id) && !g.classList.contains('is-bad')) g.classList.add('is-blocked');
      });
      say('stuck: steps below are waiting on something that failed', 'error');
      await beat(STEP_MS * 1.4);

    } else if (e.phase === 'verify' && e.level === 'warn' && (m = e.msg.match(/^step\s+(\S+)\s/))) {
      const g = nodes.get(m[1]);
      if (g) { g.classList.remove('is-done'); g.classList.add('is-bad'); }
      say(e.msg, 'warn');
      await beat(STEP_MS);

    } else if (e.phase === 'verify' && e.msg.startsWith('goal verdict')) {
      say(e.msg, e.level === 'warn' ? 'warn' : 'ok');
      await beat(STEP_MS);

    } else if (e.phase === 'replan') {
      say(e.msg, 'warn');
      await beat(STEP_MS);

    } else if (e.phase === 'validate') {
      say(e.msg, 'warn');
      await beat(STEP_MS * 0.7);

    } else if (e.phase === 'plan' && e.level === 'error') {
      say(e.msg, 'error');
      await beat(STEP_MS);

    } else if (e.phase === 'finish') {
      say(e.msg, e.level === 'error' ? 'error' : 'ok');
      await beat(STEP_MS * 0.5);
    }
  }

  // On skip, jump straight to the end state rather than freezing mid-run.
  if (live.skip) {
    svg.classList.remove('is-replaying');
  } else if (!opts.auto) {
    svg.classList.remove('is-replaying');
  }
  if (btn) btn.disabled = false;
  wrap.dataset.playing = '0';
}
/* ------------------------------------------------------------------ *
 * live run theatre
 *
 * Watching a configuration run, one task at a time, with the plan graph
 * lighting up as each step executes and stopping visibly wherever it gets
 * stuck.
 *
 * The engine finishes a mock task in single-digit milliseconds, so this is a
 * paced playback rather than a literal frame-by-frame feed -- the run really
 * has already happened by the time you see the first node light up. Nothing is
 * reordered or invented: every frame comes from a trace event the run emitted,
 * and the header says as much. The alternative was a progress bar that fills
 * instantly and tells you nothing.
 * ------------------------------------------------------------------ */

const SPEEDS = { slow: 1.8, normal: 1, fast: 0.45 };

const live = {
  speed: 'normal',
  skip: false,
};

function taskRow(t, i) {
  return `<li class="live-task" data-task="${esc(t.id)}">
    <span class="live-dot"></span>
    <span class="live-name">${esc(t.id)}</span>
    <span class="live-goal">${esc(t.goal)}</span>
    <span class="live-result"></span>
  </li>`;
}

function theatreShell(variant, tasks) {
  return `
    <div class="live" id="live">
      <div class="live-head">
        <div>
          <b class="live-count">0 / ${tasks.length}</b>
          <span class="live-sub">tasks complete</span>
        </div>
        <div class="live-controls">
          <label class="live-speed">
            <span>Speed</span>
            <select data-speed>
              <option value="slow">Slow</option>
              <option value="normal" selected>Normal</option>
              <option value="fast">Fast</option>
            </select>
          </label>
          <button type="button" class="btn btn-sm btn-ghost" data-skip>Skip to results</button>
        </div>
      </div>
      <p class="note live-note">
        Each frame below is a trace event the run actually emitted. The run itself
        finished in milliseconds &mdash; the pacing is so you can watch it.
      </p>
      <ol class="live-tasks">${tasks.map(taskRow).join('')}</ol>
      <div class="live-stage" id="live-stage">
        <p class="empty">Starting&hellip;</p>
      </div>
    </div>`;
}

/**
 * Run every task in a configuration, animating each one as it lands.
 *
 * Returns the same shape runVariant does, so the leaderboard and the detail
 * drawer do not need to know which path produced the results.
 */
async function runVariantLive(variant, body) {
  const tasks = tasksOf(variant);
  const entry = { outcomes: [], running: true, error: '' };
  state.results.set(variant.id, entry);

  live.skip = false;
  body.innerHTML = theatreShell(variant, tasks);

  const stage = $('#live-stage', body);
  const count = $('.live-count', body);

  for (const task of tasks) {
    const row = $(`.live-task[data-task="${CSS.escape(task.id)}"]`, body);
    row?.classList.add('is-running');
    row?.scrollIntoView({ block: 'nearest' });

    let outcome;
    try {
      outcome = await runHarnessTask(
        variant,
        task.id,
        variant.provider === 'openrouter' ? state.apiKey : undefined,
      );
    } catch (err) {
      entry.error = err.message;
      row?.classList.remove('is-running');
      stage.innerHTML = `<p class="err">${esc(err.message)}</p>`;
      break;
    }

    entry.outcomes.push(outcome);
    count.textContent = `${entry.outcomes.length} / ${tasks.length}`;

    // Show the plan this task actually ran, then walk its trace through it.
    const attempts = outcome.run ? splitAttempts(outcome.run) : [];
    stage.innerHTML = `
      <div class="live-stage-head">
        <span class="task-id">${esc(task.id)}</span>
        <span class="live-goal">${esc(task.goal)}</span>
      </div>
      <div class="live-attempts"></div>`;

    const holder = $('.live-attempts', stage);
    for (const [i, attempt] of attempts.entries()) {
      if (live.skip) break;
      const statuses = attempt.final
        ? new Map((outcome.run.steps ?? []).map((s) => [s.stepId, s]))
        : statusFromTrace(attempt.events);

      holder.innerHTML = `
        ${attempts.length > 1
          ? `<div class="live-attempt-label">attempt ${i + 1} of ${attempts.length}${attempt.final ? ' — the one that stuck' : ' — discarded'}</div>`
          : ''}
        ${renderDag(attempt.plan, statuses, { events: attempt.events, replay: false, legend: false })}`;

      const wrap = $('.dag-wrap', holder);
      if (wrap) await replayRun(wrap, attempt.events, { auto: true });
    }

    row?.classList.remove('is-running');
    row?.classList.add(outcome.passed ? 'is-pass' : 'is-fail');
    const result = $('.live-result', row);
    if (result) {
      result.innerHTML = `<span class="verdict-pill ${outcome.passed ? 'pass' : 'fail'}">${outcome.passed ? 'PASS' : 'FAIL'}</span>`;
    }
  }

  entry.running = false;
  return entry;
}


/* ------------------------------------------------------------------ *
 * run detail: attempts, steps, trace, files
 * ------------------------------------------------------------------ */

/**
 * Slice one run into planning attempts.
 *
 * The RunResult only carries the FINAL plan, because that is the one whose step
 * results survived. Everything the first attempt did is in the trace, and the
 * trace carries whole plan objects, so the earlier attempts can be rebuilt from
 * it exactly rather than guessed at.
 */
function splitAttempts(run) {
  const attempts = [];
  let current = null;

  for (const e of run.events ?? []) {
    const plan = e.data && typeof e.data === 'object' ? e.data.plan : null;
    const startsAttempt = plan && (e.phase === 'plan' || (e.phase === 'replan' && e.level === 'info'));
    if (startsAttempt) {
      current = {
        plan,
        events: [],
        diagnosis: e.data.diagnosis ?? null,
        carried: e.data.carried ?? null,
      };
      attempts.push(current);
    }
    (current ? current.events : (attempts[0]?.events ?? [])).push(e);
  }

  if (!attempts.length) attempts.push({ plan: run.plan, events: run.events ?? [], diagnosis: null, carried: null });
  // The last attempt is the one whose step results are in run.steps.
  attempts[attempts.length - 1].final = true;
  return attempts;
}

/**
 * Rebuild what happened to each step of an abandoned attempt.
 *
 * Only the surviving attempt keeps structured StepResults. For the ones that
 * were thrown away, the trace is all there is -- but it is enough: every step
 * start, every failure and every rejected verdict is in there, so a discarded
 * attempt can still be shown in colour instead of greyed out.
 */
function statusFromTrace(events) {
  const map = new Map();
  for (const e of events) {
    let m;
    if (e.phase === 'execute' && (m = e.msg.match(/^->\s+(\S+)\s/))) {
      map.set(m[1], { status: 'ok' });
    } else if (e.phase === 'execute' && e.level === 'warn' && (m = e.msg.match(/^\s*(\S+)\s+failed\s+\((transient|semantic)\)/))) {
      map.set(m[1], { status: 'failed', why: e.msg.split(': ').slice(1).join(': ') });
    } else if (e.phase === 'verify' && e.level === 'warn' && (m = e.msg.match(/^step\s+(\S+)\s+failed verification:\s*(.*)$/))) {
      map.set(m[1], { status: 'failed', why: m[2] });
    }
  }
  return map;
}

function renderTrace(events) {
  if (!events?.length) return '<p class="empty">No trace events.</p>';
  return `<div class="trace">${events.map((e) => {
    const hasData = e.data !== undefined && e.data !== null;
    return `<div class="trace-row lvl-${esc(e.level)}">
      <span class="trace-t">${esc(e.t)}ms</span>
      <span class="trace-phase ph-${esc(e.phase)}">${esc(e.phase)}</span>
      <span class="trace-msg">${esc(e.msg)}${hasData ? `
        <details class="trace-data"><summary>data</summary><pre class="wrapbox">${json(e.data)}</pre></details>` : ''}</span>
    </div>`;
  }).join('')}</div>`;
}

function renderSteps(steps, plan) {
  if (!steps?.length) return '<p class="empty">Nothing ran.</p>';
  const byId = new Map((plan?.steps ?? []).map((s) => [s.id, s]));

  return steps.map((r) => {
    const spec = byId.get(r.stepId);
    const v = r.verdict;
    return `<div class="step">
      <div class="step-head">
        <span class="status-dot status-${esc(r.status)}"></span>
        <span class="step-id">${esc(r.stepId)}</span>
        <span class="step-tool">${esc(r.tool)}</span>
        <span class="step-meta">
          <span>${esc(r.status)}</span>
          <span>${Math.round(r.ms)}ms</span>
          <span>${esc(r.attempts)} attempt${r.attempts === 1 ? '' : 's'}</span>
        </span>
      </div>
      ${spec?.rationale ? `<div class="kv"><b>Why the planner chose this</b>${esc(spec.rationale)}</div>` : ''}
      ${spec ? `<div class="kv"><b>Arguments as planned</b><pre class="wrapbox">${json(spec.args)}</pre></div>` : ''}
      ${r.status === 'ok'
        ? `<div class="kv"><b>Output</b><pre class="wrapbox">${esc(renderValue(r.output))}</pre></div>`
        : `<div class="kv"><b>Error</b><pre class="wrapbox">${esc(r.error ?? 'no error recorded')}</pre></div>`}
      ${spec?.expects ? `<div class="kv"><b>Expected</b>${esc(spec.expects)}</div>` : ''}
      ${v ? `<div class="kv"><b>Verifier</b>
        <span class="verdict-line ${v.passed ? 'pass' : 'fail'}">
          <b>${v.passed ? 'pass' : 'fail'}</b>
          <span>${esc(v.reason)}</span>
          <span class="conf">confidence ${num(v.confidence, 2)}</span>
        </span></div>` : ''}
    </div>`;
  }).join('');
}

function renderValue(v) {
  if (v === undefined) return '(no output)';
  if (typeof v === 'string') return v.length > 4000 ? `${v.slice(0, 4000)}\n...[truncated]` : v;
  return JSON.stringify(v, null, 2);
}

function renderFiles(files, fixtureNames) {
  if (!files?.length) return '<p class="empty">The workspace is empty.</p>';
  return files.map((f) => {
    const isFixture = fixtureNames.includes(f.path);
    return `<div class="file">
      <div class="file-name">
        <span>${esc(f.path)}</span>
        <span class="file-tag ${isFixture ? 'fixture' : 'written'}">${isFixture ? 'fixture' : 'written by the run'}</span>
      </div>
      <pre>${esc(f.content)}</pre>
    </div>`;
  }).join('');
}

/**
 * One task's full result. This is the answer to "can I actually see the steps?"
 * -- plan graph per attempt, every step with args, output and verdict, the raw
 * trace, and the files left on disk.
 */
function renderTaskResult(o, idx) {
  const run = o.run;
  const uid = `t${idx}-${Math.random().toString(36).slice(2, 8)}`;
  const fixtures = (state.meta?.fixtures?.files ?? []).map((f) => f.path);
  const statusById = new Map((run?.steps ?? []).map((s) => [s.stepId, s]));
  const attempts = run ? splitAttempts(run) : [];
  const task = (state.meta?.tasks ?? []).find((t) => t.id === o.id);

  const planPanels = attempts.map((a, i) => {
    const derived = a.final ? statusById : statusFromTrace(a.events);
    const rejected = a.final ? [] : [...derived.entries()].filter(([, s]) => s.status === 'failed');
    return `
    <div class="plan-version ${i === attempts.length - 1 ? 'is-active' : ''}" data-version="${i}"
         ${i === attempts.length - 1 ? '' : 'hidden'}>
      ${a.diagnosis ? `<div class="diag"><b>Why this replan happened:</b> ${esc(a.diagnosis)}</div>` : ''}
      ${a.carried?.length ? `<div class="diag"><b>Reused without re-running:</b> ${esc(a.carried.join(', '))}</div>` : ''}
      ${renderDag(a.plan, derived, { events: a.events })}
      ${rejected.length ? rejected.map(([id, s]) =>
        `<div class="diag"><b>${esc(id)} was rejected:</b> ${esc(s.why || 'see the trace')}</div>`).join('') : ''}
      ${a.final ? '' : '<p class="note">This attempt was discarded, so it has no stored step results &mdash; the statuses above are read back off the trace. The raw events are in the Trace tab.</p>'}
    </div>`;
  }).join('');

  const versionBar = attempts.length > 1
    ? `<div class="plan-versions"><span class="label">Plan version</span>${attempts.map((a, i) =>
        `<button class="vbtn ${i === attempts.length - 1 ? 'is-active' : ''}" data-version="${i}">v${i + 1}${a.final ? ' &middot; final' : ''}</button>`
      ).join('')}</div>`
    : '';

  return `<details class="task-result" data-uid="${uid}">
    <summary>
      <span class="verdict-pill ${o.passed ? 'pass' : 'fail'}">${o.passed ? 'PASS' : 'FAIL'}</span>
      <span class="task-title">${esc(o.id)}</span>
      <span class="task-meta">
        <span>${esc(o.steps)} steps</span>
        <span>${esc(o.replans)} replan${o.replans === 1 ? '' : 's'}</span>
        <span>${esc(o.verifierCaught)} caught</span>
        <span>${esc(o.llmCalls)} calls</span>
        <span>${Math.round(o.ms)}ms</span>
      </span>
    </summary>

    <div class="task-why ${o.passed ? '' : 'bad'}"><b>${o.passed ? 'Graded correct' : 'Graded incorrect'}:</b> ${esc(o.reason)}</div>

    <div class="subtabs" role="tablist">
      <button class="subtab is-active" data-sub="plan">Plan${attempts.length > 1 ? ` (${attempts.length})` : ''}</button>
      <button class="subtab" data-sub="steps">Steps (${run?.steps?.length ?? 0})</button>
      <button class="subtab" data-sub="trace">Trace (${run?.events?.length ?? 0})</button>
      <button class="subtab" data-sub="files">Workspace (${o.workspace?.length ?? 0})</button>
      <button class="subtab" data-sub="grade">Grading</button>
    </div>

    <div class="subpanel is-active" data-sub="plan">${versionBar}${planPanels || '<p class="empty">No plan.</p>'}</div>
    <div class="subpanel" data-sub="steps">${renderSteps(run?.steps, run?.plan)}</div>
    <div class="subpanel" data-sub="trace">${renderTrace(run?.events)}</div>
    <div class="subpanel" data-sub="files">${renderFiles(o.workspace, fixtures)}</div>
    <div class="subpanel" data-sub="grade">
      <div class="kv"><b>Goal</b>${esc(o.goal)}</div>
      <div class="kv"><b>What this task probes</b><div class="probes">${(o.probes ?? []).map((p) => `<span class="probe">${esc(p)}</span>`).join('')}</div></div>
      ${task ? `<div class="kv"><b>Expected answer</b><pre class="wrapbox">${json(task.expect)}</pre></div>` : ''}
      ${task?.sideEffect ? `<div class="kv"><b>Required side effect</b><pre class="wrapbox">${json(task.sideEffect)}</pre></div>` : ''}
      ${o.expectedReplans !== undefined && o.expectedReplans !== null
        ? `<div class="kv"><b>Required replans</b>exactly ${esc(o.expectedReplans)} &mdash; observed ${esc(o.replans)}</div>` : ''}
      <div class="kv"><b>Answer the run produced</b><pre class="wrapbox">${esc(o.answer)}</pre></div>
      <div class="kv"><b>Final verdict from the verifier</b>${run?.verdict
        ? `<span class="verdict-line ${run.verdict.passed ? 'pass' : 'fail'}"><b>${run.verdict.passed ? 'pass' : 'fail'}</b><span>${esc(run.verdict.reason)}</span><span class="conf">confidence ${num(run.verdict.confidence, 2)}</span></span>`
        : '<span class="pending">the run never reached a goal-level verdict</span>'}</div>
      <div class="kv"><b>Tokens</b>${esc(o.promptTokens)} in / ${esc(o.completionTokens)} out across ${esc(o.llmCalls)} call${o.llmCalls === 1 ? '' : 's'}</div>
    </div>
  </details>`;
}

function renderScorecard(s) {
  const rateCls = s.successRate === 1 ? 'good' : s.successRate >= 0.6 ? 'warn' : 'bad';
  return `<div class="stats">
    <div class="stat ${rateCls}"><b>${s.passed}/${s.tasks}</b><span>tasks passed</span></div>
    <div class="stat"><b>${pct(s.planValidity)}</b><span>plan validity</span></div>
    <div class="stat"><b>${num(s.meanSteps, 2)}</b><span>steps / task</span></div>
    <div class="stat"><b>${num(s.replanRate, 2)}</b><span>replans / task</span></div>
    <div class="stat"><b>${s.verifierCaught}</b><span>verifier catches</span></div>
    <div class="stat"><b>${num(s.llmCallsPerTask, 1)}</b><span>llm calls / task</span></div>
    <div class="stat"><b>${Math.round(s.tokensPerTask)}</b><span>tokens / task</span></div>
    <div class="stat"><b>${Math.round(s.msPerTask)}ms</b><span>wall time / task</span></div>
  </div>`;
}

/* ------------------------------------------------------------------ *
 * running a variant
 * ------------------------------------------------------------------ */

async function runVariant(variant, onProgress) {
  const entry = { outcomes: [], running: true, error: '' };
  state.results.set(variant.id, entry);
  onProgress?.();

  // Asked of the engine rather than assembled here: it normalises and
  // de-duplicates ids, so a list computed in the page could name a task the
  // engine would not recognise.
  const taskIds = tasksOf(variant).map((t) => t.id);

  try {
    await pool(taskIds, 1, async (taskId) => {
      entry.outcomes.push(await runHarnessTask(
        variant,
        taskId,
        variant.provider === 'openrouter' ? state.apiKey : undefined,
      ));
      onProgress?.();
    });
  } catch (err) {
    entry.error = err.message;
  } finally {
    entry.running = false;
    onProgress?.();
  }
  return entry;
}

/* ------------------------------------------------------------------ *
 * leaderboard
 * ------------------------------------------------------------------ */

function renderBoard() {
  const body = $('#board-body');
  const rows = allVariants().map((v) => {
    const r = state.results.get(v.id);
    const done = r && !r.running && r.outcomes.length;
    const s = r?.outcomes.length ? summarize(r.outcomes) : null;
    const total = v.tasks?.length || state.meta.tasks.length;

    const cell = (val) => `<td class="num">${done ? val : '<span class="pending">&mdash;</span>'}</td>`;

    let scoreCell;
    if (r?.error) {
      scoreCell = `<td colspan="1"><span class="err">${esc(r.error)}</span></td>`;
    } else if (r?.running) {
      scoreCell = `<td><span class="spinner"></span> <span class="pending">${r.outcomes.length}/${total}</span></td>`;
    } else if (s) {
      const cls = s.successRate === 1 ? '' : s.successRate >= 0.6 ? 'is-partial' : 'is-bad';
      scoreCell = `<td><div class="score">
          <span class="bar ${cls}"><i style="width:${pct(s.successRate)}"></i></span>
          <span class="score-txt">${s.passed}/${s.tasks}</span>
        </div></td>`;
    } else {
      scoreCell = '<td><span class="pending">not run yet</span></td>';
    }

    return `<tr class="${v.builtin ? '' : 'is-mine'}" data-id="${esc(v.id)}">
      <td class="col-name">
        <span class="v-name">${esc(v.name)}${v.builtin ? '' : '<span class="badge badge-mine">yours</span>'}</span>
        <span class="v-tag">${esc(v.tagline || '')}</span>
      </td>
      ${scoreCell}
      ${cell(s ? pct(s.planValidity) : '')}
      ${cell(s ? num(s.replanRate, 2) : '')}
      ${cell(s ? s.verifierCaught : '')}
      ${cell(s ? num(s.llmCallsPerTask, 1) : '')}
      ${cell(s ? Math.round(s.tokensPerTask) : '')}
      ${cell(s ? Math.round(s.msPerTask) : '')}
      <td class="col-act"><div class="row-actions-cell">
        <button class="btn btn-sm" data-act="run" ${r?.running ? 'disabled' : ''}>${done ? 'Rerun' : 'Run'}</button>
        <button class="btn btn-sm btn-ghost" data-act="inspect" ${done ? '' : 'disabled'}>Inspect</button>
        ${v.builtin ? '' : '<button class="btn btn-sm btn-ghost" data-act="delete" title="Remove from your leaderboard">&times;</button>'}
      </div></td>
    </tr>`;
  });

  body.innerHTML = rows.join('');
  $('#clear-mine').hidden = state.mine.length === 0;

  const ran = allVariants().filter((v) => state.results.get(v.id)?.outcomes.length).length;
  $('#board-note').innerHTML = ran
    ? `Every number above came from running the suite just now, in this tab. Press <b>Inspect</b> on a row for the plan graph, every step and the full trace.`
    : `Nothing has been run yet. Under the mock provider the suite is deterministic, so these numbers are reproducible &mdash; the same configuration always scores the same, on any machine.`;
}

function openDrawer(variant, entry) {
  const s = summarize(entry.outcomes);
  $('#drawer-title').textContent = variant.name;
  $('#drawer-sub').textContent = variant.tagline || '';
  $('#drawer-body').innerHTML = `
    ${variant.claim ? `<p class="note" style="margin-bottom:1rem">${esc(variant.claim)}</p>` : ''}
    ${renderScorecard(s)}
    <div class="card" style="padding:.8rem .9rem">
      <div class="summary">${configSummaryRows(variant)}</div>
    </div>
    ${entry.outcomes.map((o, i) => renderTaskResult(o, i)).join('')}`;
  $('#drawer').hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeDrawer() {
  $('#drawer').hidden = true;
  document.body.style.overflow = '';
}

/* ------------------------------------------------------------------ *
 * builder
 * ------------------------------------------------------------------ */

function currentVariant() {
  const f = $('#builder-form');
  const d = state.meta.defaults;
  const get = (n) => f.elements[n];
  const int = (n) => Number(get(n).value);
  const name = get('name').value.trim() || 'Untitled variant';

  return {
    id: `mine-${name.toLowerCase().replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'variant'}`,
    name,
    tagline: get('tagline').value.trim(),
    builtin: false,
    provider: f.querySelector('input[name=provider]:checked').value,
    model: get('model').value.trim() || undefined,
    tools: $$('#tool-list input:checked').map((i) => i.value),
    maxReplans: int('maxReplans'),
    maxSteps: int('maxSteps'),
    maxStepRetries: int('maxStepRetries'),
    maxPlanRepairs: int('maxPlanRepairs'),
    stepTimeoutMs: int('stepTimeoutMs'),
    concurrency: int('concurrency'),
    verifySteps: get('verifySteps').checked,
    verifierMode: get('verifierMode').value,
    plannerSystemPrompt: promptOverride('planner'),
    verifierSystemPrompt: promptOverride('verifier'),
    replannerSystemPrompt: promptOverride('replanner'),
    tasks: $$('#task-list input:checked').map((i) => i.value),
    customTasks: readCustomTasks(),
    fixtures: readFixtures(),
    _d: d,
  };
}

const PROMPT_FIELD = {
  planner: 'plannerSystemPrompt',
  verifier: 'verifierSystemPrompt',
  replanner: 'replannerSystemPrompt',
};

// A prompt identical to the built-in one is not an override. Recording it as
// one would make every share link carry a kilobyte of unchanged text and report
// "custom" in the summary when nothing was customised.
function promptOverride(stage) {
  const el = $('#builder-form').elements[PROMPT_FIELD[stage]];
  const value = el?.value ?? '';
  return value.trim() === (state.meta.prompts[stage] ?? '').trim() ? '' : value;
}

/* ---------------------------- your own tasks ---------------------------- */

function readCustomTasks() {
  return $$('#custom-tasks .row-task').map((row) => {
    const val = (n) => $('[data-f="' + n + '"]', row)?.value.trim() ?? '';
    const kind = val('kind') || 'nonEmpty';
    const expect = { kind };
    if (kind === 'number') {
      expect.value = Number(val('value'));
      expect.tolerance = Number(val('tolerance')) || 0.001;
    } else if (kind !== 'nonEmpty') {
      expect.value = val('value');
    }
    const file = val('file');
    return {
      id: val('id') || val('goal'),
      goal: val('goal'),
      expect,
      ...(file ? { sideEffect: { file, matches: val('matches') || '.' } } : {}),
    };
  }).filter((t) => t.goal);
}

function readFixtures() {
  return $$('#custom-fixtures .row-fixture').map((row) => ({
    path: $('[data-f="path"]', row).value.trim(),
    content: $('[data-f="content"]', row).value,
  })).filter((f) => f.path);
}

const KINDS = [
  ['nonEmpty', 'is not empty'],
  ['number', 'is this number'],
  ['equals', 'exactly equals'],
  ['matches', 'matches this regex'],
];

function renderCustomTasks() {
  const box = $('#custom-tasks');
  if (!state.customTasks.length) {
    box.innerHTML = '<p class="empty">No tasks of your own yet. The suite above still runs.</p>';
    return;
  }
  box.innerHTML = state.customTasks.map((t, i) => `
    <div class="row-task" data-i="${i}">
      <div class="row-task-head">
        <span class="task-id">task ${i + 1}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-remove-task="${i}">Remove</button>
      </div>
      <label class="field">
        <span>Goal, in plain English</span>
        <input type="text" data-f="goal" maxlength="400" value="${esc(t.goal ?? '')}"
               placeholder="Read prices.csv and report the highest price">
      </label>
      <div class="grid-3">
        <label class="field">
          <span>A correct answer&hellip;</span>
          <select data-f="kind">
            ${KINDS.map(([k, label]) =>
              `<option value="${k}" ${t.expect?.kind === k ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </label>
        <label class="field" data-when="value">
          <span>Value</span>
          <input type="text" data-f="value" value="${esc(t.expect?.value ?? '')}">
        </label>
        <label class="field" data-when="tolerance">
          <span>Tolerance</span>
          <input type="text" data-f="tolerance" value="${esc(t.expect?.tolerance ?? '0.001')}">
        </label>
      </div>
      <div class="grid-2">
        <label class="field">
          <span>Must also write this file <em>optional</em></span>
          <input type="text" data-f="file" value="${esc(t.sideEffect?.file ?? '')}" placeholder="out.txt">
        </label>
        <label class="field">
          <span>&hellip;whose contents must match</span>
          <input type="text" data-f="matches" value="${esc(t.sideEffect?.matches ?? '')}" placeholder="^\\d+$">
        </label>
      </div>
    </div>`).join('');
  syncKindFields();
}

/** Only show the fields the chosen check actually uses. */
function syncKindFields() {
  for (const row of $('#custom-tasks .row-task')) {
    const kind = $('[data-f="kind"]', row).value;
    $('[data-when="value"]', row).hidden = kind === 'nonEmpty';
    $('[data-when="tolerance"]', row).hidden = kind !== 'number';
  }
}

function renderFixtures() {
  const box = $('#custom-fixtures');
  if (!state.fixtures.length) {
    box.innerHTML = '<p class="empty">No files of your own. The suite fixtures are still seeded.</p>';
    return;
  }
  box.innerHTML = state.fixtures.map((f, i) => `
    <div class="row-fixture" data-i="${i}">
      <div class="row-task-head">
        <input type="text" data-f="path" class="path-input" value="${esc(f.path ?? '')}" placeholder="prices.csv">
        <button type="button" class="btn btn-ghost btn-sm" data-remove-fixture="${i}">Remove</button>
      </div>
      <textarea data-f="content" rows="5" spellcheck="false" placeholder="file contents">${esc(f.content ?? '')}</textarea>
    </div>`).join('');
}


function configSummaryRows(v) {
  const rows = [
    ['provider', v.provider === 'openrouter' ? (v.model || 'openrouter') : 'mock'],
    ['tools', `${v.tools.length}/${state.meta.tools.length}`],
    ['verify steps', v.verifySteps ? 'yes' : 'no'],
    ['verifier', v.verifierMode],
    ['max steps', v.maxSteps],
    ['plan repairs', v.maxPlanRepairs],
    ['replan budget', v.maxReplans],
    ['step retries', v.maxStepRetries],
    ['concurrency', v.concurrency],
    ['step timeout', `${v.stepTimeoutMs}ms`],
    ['planner prompt', v.plannerSystemPrompt ? 'custom' : 'default'],
    ['verifier prompt', v.verifierSystemPrompt ? 'custom' : 'default'],
    ['replanner prompt', v.replannerSystemPrompt ? 'custom' : 'default'],
    ['suite tasks', `${v.tasks.length}/${state.meta.tasks.length}`],
    ['your tasks', (v.customTasks ?? []).length],
    ['your files', (v.fixtures ?? []).length],
  ];
  return rows.map(([k, val]) => `<div><span>${esc(k)}</span><b>${esc(val)}</b></div>`).join('');
}

function refreshSummary() {
  const v = currentVariant();
  $('#config-summary').innerHTML = configSummaryRows(v);
  $$('#builder-form input[type=range]').forEach((r) => {
    const out = $('#builder-form').elements[`${r.name}Out`];
    if (out) out.value = r.name === 'stepTimeoutMs' ? `${r.value / 1000}s` : r.value;
  });

  const notes = {
    full: 'The full pipeline: free checks, then a type check, then a model asked to judge the output against what the step said it would produce.',
    structural: 'Empty output and error-shaped output are still caught for nothing. What you give up is the judgement call on output that is well-formed but answers the wrong question.',
    off: 'Nothing is checked. A step that runs fine and returns the wrong answer will be reported as a success. This is the control group, not a speed setting.',
  };
  $('#verifier-note').textContent = notes[$('#builder-form').elements.verifierMode.value];
}

function applyVariant(v) {
  const f = $('#builder-form');
  const set = (n, val) => { if (f.elements[n]) f.elements[n].value = val; };
  set('name', v.name ?? '');
  set('tagline', v.tagline ?? '');
  set('model', v.model ?? '');
  set('maxReplans', v.maxReplans);
  set('maxSteps', v.maxSteps);
  set('maxStepRetries', v.maxStepRetries);
  set('maxPlanRepairs', v.maxPlanRepairs);
  set('stepTimeoutMs', v.stepTimeoutMs);
  set('concurrency', v.concurrency);
  set('verifierMode', v.verifierMode);
  f.elements.verifySteps.checked = v.verifySteps !== false;
  f.querySelector(`input[name=provider][value="${v.provider === 'openrouter' ? 'openrouter' : 'mock'}"]`).checked = true;
  for (const [stage, field] of Object.entries(PROMPT_FIELD)) {
    f.elements[field].value = v[field] || state.meta.prompts[stage];
  }
  $$('#tool-list input').forEach((i) => { i.checked = v.tools.includes(i.value); });
  $$('#task-list input').forEach((i) => { i.checked = v.tasks.includes(i.value); });
  state.customTasks = structuredClone(v.customTasks ?? []);
  state.fixtures = structuredClone(v.fixtures ?? []);
  renderCustomTasks();
  renderFixtures();
  $('#openrouter-fields').hidden = v.provider !== 'openrouter';
  refreshSummary();
}

function buildForm() {
  const m = state.meta;

  $('#tool-list').innerHTML = m.tools.map((t) => `
    <label class="tool">
      <input type="checkbox" value="${esc(t.name)}" checked>
      <span>
        <span class="tool-name">${esc(t.name)}</span>
        <span class="tool-flags">
          ${t.mutating ? '<span class="flag flag-mut">mutating</span>' : ''}
          ${t.costHint !== 'free' ? `<span class="flag flag-cost">${esc(t.costHint)}</span>` : ''}
        </span>
        <span class="tool-desc">${esc(t.description)}</span>
      </span>
    </label>`).join('');

  $('#task-list').innerHTML = m.tasks.map((t) => `
    <label class="task-pick">
      <input type="checkbox" value="${esc(t.id)}" checked>
      <span>
        <span class="task-id">${esc(t.id)}</span>
        <span class="task-goal">${esc(t.goal)}</span>
        <span class="probes">${t.probes.map((p) => `<span class="probe">${esc(p)}</span>`).join('')}</span>
      </span>
    </label>`).join('');

  $('#based-on').innerHTML = m.baselines
    .map((b) => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join('');

  for (const [stage, field] of Object.entries(PROMPT_FIELD)) {
    $('#builder-form').elements[field].value = m.prompts[stage];
  }
  applyVariant({ ...m.defaults, name: '', tagline: '' });
}

/* ------------------------------------------------------------------ *
 * playground
 * ------------------------------------------------------------------ */

function buildPlayground() {
  const m = state.meta;
  $('#play-variant').innerHTML = allVariants()
    .map((v) => `<option value="${esc(v.id)}">${esc(v.name)}</option>`).join('');
  $('#play-presets').innerHTML = m.tasks
    .map((t) => `<button class="chip" data-goal="${esc(t.goal)}">${esc(t.goal)}</button>`).join('');
  $('#play-note').innerHTML =
    'The mock provider only knows how to plan for goal shapes like the presets above &mdash; arithmetic, a URL, a file plus an aggregation, a file plus a summary. Anything else falls through to a single <code>llm_generate</code> step. Switch a variant to OpenRouter in the builder for open-ended goals.';
}

async function runPlayground() {
  const goal = $('#play-goal').value.trim();
  if (!goal) return;
  const variant = findVariant($('#play-variant').value) ?? state.meta.defaults;
  const out = $('#play-result');
  out.innerHTML = '<div class="card"><span class="spinner"></span> running&hellip;</div>';

  try {
    const data = await runGoal(
      variant,
      goal,
      variant.provider === 'openrouter' ? state.apiKey : undefined,
    );
    // Dress the ad-hoc run up as an outcome so it renders with the same code.
    const outcome = {
      id: goal.length > 52 ? `${goal.slice(0, 52)}...` : goal,
      goal,
      probes: [],
      passed: data.run.success,
      reason: data.run.success
        ? 'the run reported success and the verifier accepted the answer'
        : 'the run did not reach a verified answer',
      planValid: data.run.plan.steps.length > 0,
      steps: data.run.steps.length,
      replans: data.run.replans,
      verifierCaught: (data.run.events || []).filter((e) => e.phase === 'verify' && e.level === 'warn').length,
      ms: data.run.ms,
      promptTokens: data.run.usage.promptTokens,
      completionTokens: data.run.usage.completionTokens,
      llmCalls: data.run.usage.calls,
      answer: data.answer,
      workspace: data.workspace,
      run: data.run,
    };
    out.innerHTML = `
      <div class="card">
        <h3>Answer</h3>
        <pre class="wrapbox">${esc(data.answer)}</pre>
        <p class="note">No grading here &mdash; there is no expected answer for a goal you just typed.
        What the pipeline did is below.</p>
      </div>
      ${renderTaskResult(outcome, 0)}`;
    $('.task-result', out)?.setAttribute('open', '');
  } catch (err) {
    out.innerHTML = `<div class="card"><p class="err">${esc(err.message)}</p></div>`;
  }
}

/* ------------------------------------------------------------------ *
 * suite tab
 * ------------------------------------------------------------------ */

function buildSuiteTab() {
  const m = state.meta;
  $('#suite-tasks').innerHTML = m.tasks.map((t) => `
    <div class="card">
      <h3>${esc(t.id)}</h3>
      <p class="note" style="color:var(--ink)">${esc(t.goal)}</p>
      <div class="probes">${t.probes.map((p) => `<span class="probe">${esc(p)}</span>`).join('')}</div>
      <div class="grid-2" style="margin-top:.7rem">
        <div class="kv"><b>Graded on</b><pre class="wrapbox">${json(t.expect)}</pre></div>
        ${t.sideEffect ? `<div class="kv"><b>Must also write</b><pre class="wrapbox">${json(t.sideEffect)}</pre></div>` : ''}
        ${t.expectReplans !== null ? `<div class="kv"><b>Must take exactly</b>${esc(t.expectReplans)} replan(s)</div>` : ''}
      </div>
    </div>`).join('');

  $('#suite-fixtures').innerHTML = `
    ${m.fixtures.files.map((f) => `
      <div class="file"><div class="file-name"><span>${esc(f.path)}</span>
        <span class="file-tag fixture">seeded before every task</span></div>
        <pre>${esc(f.content)}</pre></div>`).join('')}
    <div class="kv"><b>HTTP responses served from fixtures</b>
      <pre class="wrapbox">${esc(m.fixtures.http.join('\n'))}</pre></div>`;
}

/* ------------------------------------------------------------------ *
 * share links
 * ------------------------------------------------------------------ */

const toB64 = (obj) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(obj))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const fromB64 = (s) => JSON.parse(new TextDecoder().decode(
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
));

function shareLink(v) {
  const { _d, ...clean } = v;
  return `${location.origin}${location.pathname}#v=${toB64(clean)}`;
}

async function copy(text, statusEl, label) {
  try {
    await navigator.clipboard.writeText(text);
    statusEl.textContent = `${label} copied to the clipboard.`;
  } catch {
    statusEl.textContent = 'Could not reach the clipboard. Here it is instead:';
    const box = document.createElement('pre');
    box.className = 'wrapbox';
    box.textContent = text;
    statusEl.after(box);
  }
}

/* ------------------------------------------------------------------ *
 * wiring
 * ------------------------------------------------------------------ */

function showTab(name) {
  $$('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('is-active', on);
    t.setAttribute('aria-selected', String(on));
  });
  $$('.panel').forEach((p) => p.classList.toggle('is-active', p.id === `panel-${name}`));
}

function wire() {
  $$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

  /* leaderboard ------------------------------------------------------ */
  $('#board-body').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    const variant = findVariant(id);
    if (!variant) return;

    if (btn.dataset.act === 'run') {
      await runVariant(variant, renderBoard);
      renderBoard();
    } else if (btn.dataset.act === 'inspect') {
      openDrawer(variant, state.results.get(id));
    } else if (btn.dataset.act === 'delete') {
      state.mine = state.mine.filter((v) => v.id !== id);
      state.results.delete(id);
      saveMine();
      renderBoard();
      buildPlayground();
    }
  });

  $('#run-all').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Running the suite…';
    const targets = allVariants().filter((v) => v.provider !== 'openrouter' || state.apiKey);
    await pool(targets, 2, (v) => runVariant(v, renderBoard));
    btn.disabled = false;
    btn.textContent = 'Run every variant';
    renderBoard();
  });

  $('#clear-mine').addEventListener('click', () => {
    state.mine.forEach((v) => state.results.delete(v.id));
    state.mine = [];
    saveMine();
    renderBoard();
    buildPlayground();
  });

  /* builder ---------------------------------------------------------- */
  const form = $('#builder-form');
  form.addEventListener('input', (e) => {
    if (e.target.name === 'provider') $('#openrouter-fields').hidden = e.target.value !== 'openrouter';
    if (e.target.name === 'apiKey') state.apiKey = e.target.value.trim();
    refreshSummary();
  });

  $('#based-on').addEventListener('change', (e) => {
    const base = state.meta.baselines.find((b) => b.id === e.target.value);
    if (!base) return;
    const name = form.elements.name.value;
    applyVariant({ ...base, name: name || `${base.name} (copy)`, tagline: base.tagline });
  });

  $('#reset-prompt').addEventListener('click', () => {
    const stage = $('.prompt-tabs .subtab.is-active').dataset.prompt;
    form.elements[PROMPT_FIELD[stage]].value = state.meta.prompts[stage];
    refreshSummary();
  });

  $('.prompt-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.subtab');
    if (!tab) return;
    $$('.prompt-tabs .subtab').forEach((b) => b.classList.toggle('is-active', b === tab));
    $$('.prompt-pane').forEach((pane) => { pane.hidden = pane.dataset.prompt !== tab.dataset.prompt; });
  });

  $('#add-task').addEventListener('click', () => {
    state.customTasks = [...readCustomTasks(), { goal: '', expect: { kind: 'nonEmpty' } }];
    renderCustomTasks();
    refreshSummary();
  });

  $('#add-fixture').addEventListener('click', () => {
    state.fixtures = [...readFixtures(), { path: '', content: '' }];
    renderFixtures();
    refreshSummary();
  });

  $('#custom-tasks').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-task]');
    if (!btn) return;
    const keep = readCustomTasks();
    keep.splice(Number(btn.dataset.removeTask), 1);
    state.customTasks = keep;
    renderCustomTasks();
    refreshSummary();
  });

  $('#custom-tasks').addEventListener('change', (e) => {
    if (e.target.dataset.f === 'kind') syncKindFields();
    refreshSummary();
  });

  $('#custom-fixtures').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-fixture]');
    if (!btn) return;
    const keep = readFixtures();
    keep.splice(Number(btn.dataset.removeFixture), 1);
    state.fixtures = keep;
    renderFixtures();
    refreshSummary();
  });

  $('#run-variant').addEventListener('click', async (e) => {
    const v = currentVariant();
    const status = $('#builder-status');
    if (v.provider === 'openrouter' && !state.apiKey) {
      status.innerHTML = '<span class="err">Add your OpenRouter key above, or switch back to mock.</span>';
      return;
    }
    // Hold the element, not the event: currentTarget is nulled once dispatch
    // ends, and everything below here happens after an await.
    const btn = e.currentTarget;
    btn.disabled = true;
    status.innerHTML = '<span class="spinner"></span> running…';

    // Open the drawer first and run inside it, so the graph is on screen while
    // it happens rather than after.
    $('#drawer-title').textContent = v.name;
    $('#drawer-sub').textContent = v.tagline || '';
    $('#drawer').hidden = false;
    document.body.style.overflow = 'hidden';

    const entry = await runVariantLive(v, $('#drawer-body'));

    btn.disabled = false;
    if (entry.error) {
      status.innerHTML = `<span class="err">${esc(entry.error)}</span>`;
      return;
    }
    const s = summarize(entry.outcomes);
    status.textContent = `${s.passed}/${s.tasks} tasks passed.`;
    openDrawer(v, entry);
    renderBoard();
  });

  $('#save-variant').addEventListener('click', () => {
    const v = currentVariant();
    delete v._d;
    if (state.meta.baselines.some((b) => b.id === v.id)) v.id = `${v.id}-mine`;
    state.mine = [...state.mine.filter((x) => x.id !== v.id), v];
    saveMine();
    renderBoard();
    buildPlayground();
    $('#builder-status').textContent =
      'Saved to your leaderboard. It lives in this browser only — use the share link to send it anywhere else.';
  });

  $('#share-variant').addEventListener('click', () => copy(shareLink(currentVariant()), $('#builder-status'), 'Share link'));
  $('#export-variant').addEventListener('click', () => {
    const { _d, ...clean } = currentVariant();
    copy(JSON.stringify(clean, null, 2), $('#builder-status'), 'Config JSON');
  });

  /* playground ------------------------------------------------------- */
  $('#play-run').addEventListener('click', runPlayground);
  $('#play-goal').addEventListener('keydown', (e) => { if (e.key === 'Enter') runPlayground(); });
  $('#play-presets').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) { $('#play-goal').value = chip.dataset.goal; runPlayground(); }
  });

  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-speed]')) live.speed = e.target.value;
  });

  /* drawer ----------------------------------------------------------- */
  $('#drawer').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeDrawer(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#drawer').hidden) closeDrawer(); });

  /* sub-tabs and plan versions, wherever they appear ------------------ */
  document.addEventListener('click', (e) => {
    const sub = e.target.closest('.subtab');
    if (sub) {
      const box = sub.closest('.task-result');
      $$('.subtab', box).forEach((b) => b.classList.toggle('is-active', b === sub));
      $$('.subpanel', box).forEach((p) => p.classList.toggle('is-active', p.dataset.sub === sub.dataset.sub));
      return;
    }
    if (e.target.closest('[data-skip]')) {
      live.skip = true;
      e.target.closest('[data-skip]').textContent = 'Skipping…';
      return;
    }
    const play = e.target.closest('[data-replay]');
    if (play) {
      const wrap = play.closest('.dag-wrap');
      replayRun(wrap, REPLAYS.get(wrap.dataset.replayId) ?? []);
      return;
    }
    const ver = e.target.closest('.vbtn');
    if (ver) {
      const box = ver.closest('.subpanel');
      $$('.vbtn', box).forEach((b) => b.classList.toggle('is-active', b === ver));
      $$('.plan-version', box).forEach((p) => { p.hidden = p.dataset.version !== ver.dataset.version; });
    }
  });
}

/* ------------------------------------------------------------------ *
 * boot
 * ------------------------------------------------------------------ */

async function boot() {
  try {
    state.meta = meta();
  } catch (err) {
    document.querySelector('main').innerHTML =
      `<div class="card"><h3>The engine failed to start</h3>
       <p class="err">${esc(err.message)}</p></div>`;
    return;
  }

  loadMine();
  buildForm();
  buildPlayground();
  buildSuiteTab();
  renderBoard();
  wire();

  // A shared variant arrives in the URL fragment, which never reaches a server.
  const m = location.hash.match(/[#&]v=([\w-]+)/);
  if (m) {
    try {
      applyVariant({ ...state.meta.defaults, ...fromB64(m[1]) });
      showTab('build');
      $('#builder-status').textContent = 'Loaded from a share link. Run it to reproduce the numbers.';
    } catch {
      /* a mangled link is not worth an error state */
    }
  }
}

boot();
