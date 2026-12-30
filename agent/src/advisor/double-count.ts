import { columnName, isNode, items, label, outputName, type AstNode } from "./sql-ast.js";

/**
 * An account's market_value is the whole account: its positions plus its cash.
 * Adding cash_balance or position values to it is valid SQL that overstates
 * assets, so Postgres cannot catch it. Follow each amount through aliases,
 * aggregates, subqueries and CTEs, and report a sum that counts money twice.
 *
 * Only a finished sum is judged. Subtracting cash, dividing by the account
 * value, adding cash to positions and selecting both amounts side by side are
 * ordinary questions and stay available.
 */

/** How many times an expression counts each amount. */
interface Amounts { account: number; cash: number; positions: number }

/** CASE, COALESCE and UNION choose between amounts, so keep each possibility.
 * UNION also stacks them as rows, which a later SUM adds together. */
interface Lineage { options: Amounts[]; stacked?: boolean }
interface Column { name?: string; lineage: Lineage }
interface Scope {
  sources: { name: string; columns: Column[] }[];
  ctes: Map<string, Column[]>;
  grouped: boolean;
  outer?: Scope;
}

const amount = (key?: keyof Amounts): Lineage =>
  ({ options: [{ account: 0, cash: 0, positions: 0, ...(key && { [key]: 1 }) }] });
const POSITION_COLUMNS: Column[] = [{ name: "market_value", lineage: amount("positions") }];
const VIEWS = new Map<string, Column[]>([
  ["v_accounts", [{ name: "market_value", lineage: amount("account") }, { name: "cash_balance", lineage: amount("cash") }]],
  ["v_positions", POSITION_COLUMNS],
  ["v_position_history", POSITION_COLUMNS],
]);

function add(a: Amounts, b: Amounts, factor = 1): Amounts {
  return { account: a.account + factor * b.account, cash: a.cash + factor * b.cash, positions: a.positions + factor * b.positions };
}

// Distinct possibilities only. The bound keeps a long expression linear.
function choose(lineages: Lineage[]): Lineage {
  const options = new Map(lineages.flatMap(l => l.options).map(o => [[o.account, o.cash, o.positions].join(), o]));
  return { options: [...options.values()].slice(0, 32), stacked: lineages.some(l => l.stacked) };
}

function combine(a: Lineage, b: Lineage, factor: number): Lineage {
  return { ...choose(a.options.map(x => ({ options: b.options.map(y => add(x, y, factor)) }))), stacked: a.stacked || b.stacked };
}

const tracked = (l: Lineage) => l.options.some(o => o.account || o.cash || o.positions);
// Scaling by a decimal can leave a remainder where two amounts cancel out.
const sameSign = (a: number, b: number) => Math.min(Math.abs(a), Math.abs(b)) > 1e-9 && a * b > 0;

export function countsAssetsTwice(root: AstNode): boolean {
  let twice = false;

  /** The expression is complete here, so judge what it adds up. */
  function settle(lineage: Lineage): Lineage {
    twice ||= lineage.options.some(o => sameSign(o.account, o.cash) || sameSign(o.account, o.positions));
    return lineage;
  }

  function resolve(node: AstNode, from: Scope): Lineage {
    const name = columnName(node);
    const owner = label(node.table);
    for (let scope: Scope | undefined = from; scope; scope = scope.outer) {
      const sources = scope.sources.filter(s => !owner || s.name === owner);
      for (const source of sources) {
        const column = source.columns.find(c => c.name === name);
        if (column) return column.lineage;
      }
      if (owner && sources.length) break;
    }
    return amount();
  }

  function arithmetic(node: AstNode, scope: Scope): Lineage {
    const left = evaluate(node.left, scope);
    const right = evaluate(node.right, scope);
    if (node.operator === "+" || node.operator === "-") return combine(left, right, node.operator === "+" ? 1 : -1);
    // A constant or an unrelated factor scales an amount. Two tracked amounts
    // form a ratio or a product, which is no longer a sum of either.
    const divide = node.operator === "/";
    if ((divide || node.operator === "*") && !(tracked(left) && tracked(right)) && !(divide && tracked(right))) {
      const [value, other] = tracked(right) ? [right, node.left] : [left, node.right];
      const constant = isNode(other) && other.type === "number" ? Number(other.value) : 1;
      return combine(amount(), value, divide ? 1 / (constant || 1) : constant);
    }
    settle(left);
    settle(right);
    return amount();
  }

  function call(node: AstNode, scope: Scope): Lineage {
    const name = label(node.name) ?? "";
    // FILTER and OVER decide which rows count, never what is added.
    evaluate(node.filter, scope);
    evaluate(node.over, scope);
    const args = isNode(node.args) ? node.args.type === "expr_list" ? items(node.args.value) : [node.args.expr] : [];
    const values = args.map(arg => evaluate(arg, scope));
    if (/^(?:coalesce|greatest|least)$/.test(name)) return choose(values);
    if (/^(?:sum|avg|min|max|round|floor|ceil|ceiling|abs|nullif|numeric|decimal|lag|lead)$/.test(name)) {
      values.slice(1).forEach(settle);
      const value = values[0] ?? amount();
      return name === "sum" && value.stacked && !scope.grouped && !node.over
        ? { options: [value.options.reduce((total, option) => add(total, option), { account: 0, cash: 0, positions: 0 })] } : value;
    }
    values.forEach(settle);
    return amount();
  }

  function evaluate(node: unknown, scope: Scope): Lineage {
    if (Array.isArray(node)) {
      node.forEach(child => settle(evaluate(child, scope)));
      return amount();
    }
    if (!isNode(node)) return amount();
    if (isNode(node.ast)) return statement(node.ast, scope.ctes, scope)[0]?.lineage ?? amount();
    switch (node.type) {
      case "column_ref": return resolve(node, scope);
      case "binary_expr": return arithmetic(node, scope);
      case "cast": return evaluate(node.expr, scope);
      case "function": case "aggr_func": case "window_func": return call(node, scope);
      case "unary_expr": {
        const value = evaluate(node.expr, scope);
        return node.operator === "-" ? combine(amount(), value, -1) : value;
      }
      case "case": {
        settle(evaluate(node.expr, scope));
        return choose(items(node.args).filter(isNode).map(branch => {
          settle(evaluate(branch.cond, scope));
          return evaluate(branch.result, scope);
        }));
      }
      default: return evaluate(Object.values(node).filter(child => typeof child === "object"), scope);
    }
  }

  /** The columns a SELECT returns, after judging every expression inside it. */
  function statement(stmt: AstNode, visible: Map<string, Column[]>, outer?: Scope): Column[] {
    const groups = isNode(stmt.groupby) ? stmt.groupby.columns : stmt.groupby;
    const scope: Scope = { sources: [], ctes: new Map(visible), grouped: items(groups).length > 0, outer };
    for (const cte of items(stmt.with).filter(isNode)) {
      const body = isNode(cte.stmt) && isNode(cte.stmt.ast) ? cte.stmt.ast : cte.stmt;
      const names = items(cte.columns).map(columnName);
      const columns = isNode(body) ? statement(body, scope.ctes, outer) : [];
      scope.ctes.set(label(cte.name) ?? "", columns.map((c, i) => ({ ...c, name: names[i] ?? c.name })));
    }
    for (const ref of items(stmt.from).filter(isNode)) {
      const table = label(ref.table);
      const columns = table ? scope.ctes.get(table) ?? VIEWS.get(table) ?? []
        : isNode(ref.expr) && isNode(ref.expr.ast) ? statement(ref.expr.ast, scope.ctes, scope) : [];
      scope.sources.push({ name: label(ref.as) ?? table ?? "", columns });
    }
    for (const ref of items(stmt.from).filter(isNode)) settle(evaluate(ref.on, scope));
    const columns = items(stmt.columns).filter(isNode).flatMap((item): Column[] => {
      if (columnName(item.expr) === "*") {
        const owner = isNode(item.expr) ? label(item.expr.table) : undefined;
        return scope.sources.filter(s => !owner || s.name === owner).flatMap(s => s.columns);
      }
      const lineage = settle(evaluate(item.expr, scope));
      return [{ name: label(item.as) ?? outputName(item.expr), lineage }];
    });
    for (const clause of [stmt.where, stmt.groupby, stmt.having, stmt.orderby, stmt.window]) settle(evaluate(clause, scope));
    if (!isNode(stmt._next)) return columns;
    const next = statement(stmt._next, scope.ctes, outer);
    return /^union/i.test(String(stmt.set_op)) ? columns.map((column, i) => ({ name: column.name,
      lineage: { ...choose([column.lineage, next[i]?.lineage ?? amount()]), stacked: true } })) : columns;
  }

  statement(root, new Map());
  return twice;
}
