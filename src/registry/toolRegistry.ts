import type { ParamSpec, ToolSpec } from '../types.ts';

// The list of everything the orchestrator is allowed to do. Two jobs:
//
// 1. Print the tool list into the planner prompt. What the model can see is
//    exactly what it can call -- there are no hidden tools.
//
// 2. Check every argument BEFORE the tool runs. Models regularly guess wrong
//    parameter names or pass a string where a number belongs. We want that to
//    be a validation error we can send back for a fix, not a crash halfway
//    through something that already wrote a file.
export class ToolRegistry {
  private tools = new Map<string, ToolSpec>();

  register(tool: ToolSpec): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool registration: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: ToolSpec[]): this {
    for (const t of tools) this.register(t);
    return this;
  }

  get(name: string): ToolSpec | undefined {
    return this.tools.get(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  list(): ToolSpec[] {
    return [...this.tools.values()];
  }

  // Builds the tool list for the planner prompt.
  // Kept short on purpose: this text is sent again on every single planning
  // call, so extra words here cost tokens every time.
  describe(): string {
    return this.list()
      .map((t) => {
        const params = Object.entries(t.parameters)
          .map(([k, p]: [string, ParamSpec]) =>
            `${k}:${p.type}${p.required === false ? '?' : ''} -- ${p.description}`)
          .join('; ');
        const flags = [
          t.mutating ? 'MUTATING' : null,
          t.costHint && t.costHint !== 'free' ? t.costHint.toUpperCase() : null,
        ].filter(Boolean).join(',');
        return `- ${t.name}(${params || 'no args'})${flags ? ` [${flags}]` : ''}\n    ${t.description}`;
      })
      .join('\n');
  }

  // Returns a list of problems in plain English. Empty list = args are fine.
  validateArgs(toolName: string, args: Record<string, unknown>): string[] {
    const tool = this.get(toolName);
    if (!tool) return [`unknown tool "${toolName}"; available: ${this.names().join(', ')}`];

    const problems: string[] = [];
    for (const [key, spec] of Object.entries(tool.parameters)) {
      const val = args[key];
      if (val === undefined || val === null) {
        if (spec.required !== false) problems.push(`${toolName}: missing required arg "${key}"`);
        continue;
      }
      // A template ref resolves at execution time, so its type is unknowable now.
      if (typeof val === 'string' && /\{\{[\w.[\]]+\}\}/.test(val)) continue;
      if (!matchesType(val, spec.type)) {
        problems.push(`${toolName}: arg "${key}" should be ${spec.type}, got ${typeName(val)}`);
      }
    }
    for (const key of Object.keys(args)) {
      if (!(key in tool.parameters)) {
        problems.push(
          `${toolName}: unknown arg "${key}"; expected one of ${Object.keys(tool.parameters).join(', ')}`,
        );
      }
    }
    return problems;
  }
}

function matchesType(val: unknown, type: ParamSpec['type']): boolean {
  switch (type) {
    case 'array': return Array.isArray(val);
    case 'object': return typeof val === 'object' && val !== null && !Array.isArray(val);
    case 'number': return typeof val === 'number' && Number.isFinite(val);
    default: return typeof val === type;
  }
}

function typeName(val: unknown): string {
  return Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
}
