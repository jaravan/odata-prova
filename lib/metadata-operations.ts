// Actions, functions and V2 function imports in metadata.xml, read into the Model with
// their parameters' and return types.

import type { Model, Operation, TypedElement } from "./model.ts";
import { own } from "./query.ts";
import { normalizeProperty, resolveTypeRef } from "./metadata-types.ts";
import type { Xml } from "./metadata.ts";

// Operations, the same shape for both protocols:
//   { name, fullName, kind: "action" | "function", isBound, binding, parameters, returnType,
//     entitySet, httpMethod, actionFor }
// binding, parameters and returnType are shaped like properties (normalizeProperty).
// V4: bound operations go to operations.bound, imports (by import name) to operations.imports.
// V2 has only function imports; m:HttpMethod POST makes one an action, GET a function.
function parseOperations(model: Model, schemas: Xml[], isV4: boolean): void {
  const typeRef = (name: string, type: string | undefined) =>
    type ? normalizeProperty({ Name: name, Type: type }, isV4) : undefined;
  const unbound: Record<string, Operation> = {};
  for (const schema of schemas) {
    const ns = schema.Namespace;
    if (isV4) {
      for (const kind of ["Action", "Function"] as const) {
        for (const o of schema[kind] || []) {
          const params: TypedElement[] = (o.Parameter || []).map((p: Xml) =>
            normalizeProperty(p, true),
          );
          const isBound = o.IsBound === "true";
          if (isBound && params.length === 0) {
            model.warnings.push(
              `operation disabled: ${kind} ${o.Name} is bound but has no binding parameter`,
            );
            continue;
          }
          const op: Operation = {
            name: o.Name,
            fullName: `${ns}.${o.Name}`,
            kind: kind === "Action" ? "action" : "function",
            isBound,
            binding: isBound ? params[0] : undefined,
            parameters: isBound ? params.slice(1) : params,
            returnType: typeRef("", o.ReturnType?.Type),
          };
          if (isBound) model.operations.bound.push(op);
          else if (unbound[op.fullName])
            (unbound[op.fullName].overloads ??= []).push(op);
          else unbound[op.fullName] = op;
        }
      }
    }
    for (const container of schema.EntityContainer || []) {
      if (isV4) {
        for (const [tag, attr] of [
          ["ActionImport", "Action"],
          ["FunctionImport", "Function"],
        ]) {
          for (const imp of container[tag] || []) {
            const op = own(unbound, imp[attr]);
            if (!op) {
              model.warnings.push(
                `operation disabled: ${tag} ${
                  imp.Name
                }: unknown ${attr.toLowerCase()} ${imp[attr]}`,
              );
              continue;
            }
            model.operations.imports[imp.Name] = {
              ...op,
              name: imp.Name,
              entitySet: imp.EntitySet,
            };
          }
        }
        continue;
      }
      for (const fi of container.FunctionImport || []) {
        const httpMethod = String(fi.HttpMethod || "GET").toUpperCase();
        model.operations.imports[fi.Name] = {
          name: fi.Name,
          fullName: `${ns}.${fi.Name}`,
          kind: httpMethod === "GET" ? "function" : "action",
          isBound: false,
          parameters: (fi.Parameter || []).map((p: Xml) =>
            normalizeProperty(p, false),
          ),
          returnType: typeRef("", fi.ReturnType),
          entitySet: fi.EntitySet,
          httpMethod,
          // sap:action-for: the entity type the import acts on
          actionFor: fi["sap__action-for"],
        };
      }
    }
  }
}

function resolveOperationTypes(model: Model): void {
  const ops = [
    ...model.operations.bound,
    ...Object.values(model.operations.imports),
  ];
  for (const op of ops.flatMap((op) => [op, ...(op.overloads ?? [])])) {
    for (const p of [op.binding, ...op.parameters, op.returnType]) {
      if (!p) continue;
      resolveTypeRef(model, p);
      p.entityType = model.entityTypes[p.elementType];
    }
  }
}

export { parseOperations, resolveOperationTypes };
