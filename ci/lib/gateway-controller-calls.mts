// PROJECT.md §11 Phase 17 "controller lint rule" (NFR-09, ADR-0002/0013): every gateway controller method calls at most
// ONE service-client action. A typed client is a constructor parameter whose type name ends in "Client"; a call is any
// `this.<client>.<method>(…)` inside the method body (nested callbacks included). Documented compositions (§11, FR-TXN-06)
// are listed below with their limit. Usage: node ci/lib/gateway-controller-calls.mts <root>   (exit 1 on a violation;
// Node 24 runs TypeScript directly by stripping the types).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import process from "node:process";
import ts from "typescript";

/** Documented compositions: `Class.method` → the most client calls it may make, and where it is documented. */
export const COMPOSITIONS: Record<string, { max: number; doc: string }> = {
  // FR-TXN-06: submission (ingestion) + evaluation (cases) + FAILED (events, owner decision 2026-12-14).
  "TransactionsController.get": { max: 3, doc: "PROJECT.md §2 FR-TXN-06, §11 Phase 17" },
};

function* controllers(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === "node_modules" || name === "dist") continue;
    if (statSync(path).isDirectory()) yield* controllers(path);
    else if (name.endsWith(".controller.ts")) yield path;
  }
}

function decoratorName(d: ts.Decorator): string | undefined {
  const e = d.expression;
  return ts.isCallExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : undefined;
}

function clientFields(cls: ts.ClassDeclaration): Set<string> {
  const fields = new Set<string>();
  for (const m of cls.members) {
    if (!ts.isConstructorDeclaration(m)) continue;
    for (const p of m.parameters) {
      const type = p.type?.getText() ?? "";
      if (ts.isIdentifier(p.name) && /Client$/.test(type)) fields.add(p.name.text);
    }
  }
  return fields;
}

function isClientCall(node: ts.Node, fields: Set<string>): string | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const target = node.expression.expression;
  return ts.isPropertyAccessExpression(target) &&
    target.expression.kind === ts.SyntaxKind.ThisKeyword &&
    fields.has(target.name.text)
    ? `${target.name.text}.${node.expression.name.text}`
    : undefined;
}

const longer = (a: string[], b: string[]): string[] => (a.length >= b.length ? a : b);

/**
 * The client calls on the worst single execution path through `node`: the branches of an `if`/`else` or a `?:` are
 * alternatives (one request takes one), everything else adds up (a route that picks one of two actions by its oneOf
 * body, like PATCH /v1/tenants/{id}, still makes one call).
 */
function clientCalls(node: ts.Node, fields: Set<string>): string[] {
  if (ts.isConditionalExpression(node)) {
    return [
      ...clientCalls(node.condition, fields),
      ...longer(clientCalls(node.whenTrue, fields), clientCalls(node.whenFalse, fields)),
    ];
  }
  if (ts.isIfStatement(node)) {
    const otherwise = node.elseStatement === undefined ? [] : clientCalls(node.elseStatement, fields);
    return [...clientCalls(node.expression, fields), ...longer(clientCalls(node.thenStatement, fields), otherwise)];
  }
  const own = isClientCall(node, fields);
  const found: string[] = own === undefined ? [] : [own];
  // forEachChild stops at the first callback returning a truthy value: the callback returns nothing.
  ts.forEachChild(node, (child) => {
    found.push(...clientCalls(child, fields));
  });
  return found;
}

export function check(root: string): { violations: string[]; methods: number } {
  const base = join(root, "gateway", "nest-http", "src");
  const violations: string[] = [];
  let methods = 0;
  const exists = (() => {
    try {
      return statSync(base).isDirectory();
    } catch {
      return false;
    }
  })();
  if (!exists) return { violations, methods };
  for (const file of controllers(base)) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const stmt of source.statements) {
      if (!ts.isClassDeclaration(stmt) || stmt.name === undefined) continue;
      const decorators = ts.getDecorators(stmt) ?? [];
      if (!decorators.some((d) => decoratorName(d) === "Controller")) continue;
      const fields = clientFields(stmt);
      for (const m of stmt.members) {
        if (!ts.isMethodDeclaration(m) || m.body === undefined || !ts.isIdentifier(m.name)) continue;
        methods += 1;
        const calls = clientCalls(m.body, fields);
        const key = `${stmt.name.text}.${m.name.text}`;
        const limit = COMPOSITIONS[key]?.max ?? 1;
        if (calls.length > limit) {
          const where = `${relative(root, file)}:${String(source.getLineAndCharacterOfPosition(m.getStart()).line + 1)}`;
          violations.push(
            `${where}: ${key} makes ${String(calls.length)} service-client calls (${calls.join(", ")}); at most ${String(limit)}` +
              (limit === 1
                ? " (a composition must be documented and listed in ci/lib/gateway-controller-calls.mts)"
                : ""),
          );
        }
      }
    }
  }
  return { violations, methods };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = process.argv[2] ?? ".";
  const { violations, methods } = check(root);
  for (const v of violations) process.stderr.write(`gateway-controllers: ${v}\n`);
  if (violations.length > 0) process.exit(1);
  process.stdout.write(
    `gateway-controllers: ${String(methods)} controller methods, at most one service-client call each (compositions as documented)\n`,
  );
}
