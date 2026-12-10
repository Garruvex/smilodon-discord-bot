// Generates src/infrastructure/media-service/media-api.gen.ts (zod schemas
// and their types) from media/api/openapi.yaml, the one contract between
// the bots and the media service. The Go side is generated from the same
// file by oapi-codegen. `--check` fails when the committed file is stale.
//
// It supports exactly the schema features the contract uses (objects,
// strings, integers, booleans, arrays, enums, nullable, $ref and the
// numeric/length limits) and fails on anything else, so a new feature in
// the contract can't be silently dropped from validation.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { parse } from "yaml";

interface Schema {
  type?: string;
  $ref?: string;
  enum?: string[];
  nullable?: boolean;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  description?: string;
}

const allowedKeys = new Set(["type", "$ref", "enum", "nullable", "properties", "required", "items", "minLength", "maxLength", "minimum", "maximum", "maxItems", "description"]);

function expression(schema: Schema, where: string): string {
  for (const key of Object.keys(schema)) {
    if (!allowedKeys.has(key)) throw new Error(`${where}: unsupported schema keyword "${key}"`);
  }
  let result: string;
  if (schema.$ref) {
    result = `${schema.$ref.replace("#/components/schemas/", "")}Schema`;
  } else if (schema.enum) {
    result = `z.enum([${schema.enum.map((value) => JSON.stringify(value)).join(", ")}])`;
  } else {
    switch (schema.type) {
      case "string":
        result = "z.string()";
        if (schema.minLength !== undefined) result += `.min(${schema.minLength})`;
        if (schema.maxLength !== undefined) result += `.max(${schema.maxLength})`;
        break;
      case "integer":
        result = "z.number().int()";
        if (schema.minimum !== undefined) result += `.min(${schema.minimum})`;
        if (schema.maximum !== undefined) result += `.max(${schema.maximum})`;
        break;
      case "boolean":
        result = "z.boolean()";
        break;
      case "array":
        if (!schema.items) throw new Error(`${where}: array without items`);
        result = `z.array(${expression(schema.items, `${where}[]`)})`;
        if (schema.maxItems !== undefined) result += `.max(${schema.maxItems})`;
        break;
      case "object": {
        const required = new Set(schema.required ?? []);
        const fields = Object.entries(schema.properties ?? {}).map(([name, property]) => {
          const value = expression(property, `${where}.${name}`);
          return `  ${name}: ${required.has(name) ? value : `${value}.optional()`},`;
        });
        result = `z.object({\n${fields.join("\n")}\n})`;
        break;
      }
      default:
        throw new Error(`${where}: unsupported type "${String(schema.type)}"`);
    }
  }
  return schema.nullable ? `${result}.nullable()` : result;
}

// Emits schemas so that every $ref points at one already declared.
function ordered(schemas: Record<string, Schema>): string[] {
  const done = new Set<string>();
  const order: string[] = [];
  const visit = (name: string, schema: Schema): void => {
    if (done.has(name)) return;
    done.add(name);
    const refs = JSON.stringify(schema).matchAll(/#\/components\/schemas\/(\w+)/g);
    for (const [, ref] of refs) {
      const target = schemas[ref!];
      if (!target) throw new Error(`${name}: unknown $ref ${ref}`);
      visit(ref!, target);
    }
    order.push(name);
  };
  for (const [name, schema] of Object.entries(schemas)) visit(name, schema);
  return order;
}

export function generateMediaApi(openApiYaml: string): string {
  const document = parse(openApiYaml) as { info: { version: string }; components: { schemas: Record<string, Schema> } };
  const schemas = document.components.schemas;
  const lines = [
    "// Generated from media/api/openapi.yaml by src/scripts/generate-media-api.ts.",
    "// Do not edit: change the contract and run `npm run media:generate`.",
    'import { z } from "zod";',
    "",
    `export const mediaApiVersion = ${JSON.stringify(document.info.version)};`,
  ];
  for (const name of ordered(schemas)) {
    lines.push("", `export const ${name}Schema = ${expression(schemas[name]!, name)};`, `export type ${name} = z.infer<typeof ${name}Schema>;`);
  }
  return `${lines.join("\n")}\n`;
}

const root = resolve(import.meta.dirname, "../..");
const contractPath = resolve(root, "media/api/openapi.yaml");
const outputPath = resolve(root, "src/infrastructure/media-service/media-api.gen.ts");

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const generated = generateMediaApi(readFileSync(contractPath, "utf8"));
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(outputPath, "utf8");
    } catch {
      // Missing counts as stale.
    }
    if (current !== generated) {
      console.error("media-api.gen.ts is out of date with media/api/openapi.yaml. Run `npm run media:generate`.");
      process.exit(1);
    }
  } else {
    writeFileSync(outputPath, generated);
  }
}
