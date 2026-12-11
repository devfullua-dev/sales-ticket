import { applyDecorators, BadRequestException, type PipeTransform } from '@nestjs/common';
import { ApiBody, ApiQuery, ApiResponse } from '@nestjs/swagger';
import type { OpenAPIObject } from '@nestjs/swagger';
import { z, type ZodType } from 'zod';
import { AppError } from '@tickets/core';

/**
 * Zod is the single source of truth for both validation and the OpenAPI document:
 * named schemas are registered here and emitted into components/schemas, the web client
 * types are generated from that document (no hand-written response types).
 */
type Entry = { schema: ZodType; io: 'input' | 'output' };
const registry = new Map<string, Entry>();

function ref(name: string, schema: ZodType, io: 'input' | 'output') {
  const existing = registry.get(name);
  if (existing && existing.schema !== schema) throw new Error(`Schema name collision: ${name}`);
  registry.set(name, { schema, io });
  return { $ref: `#/components/schemas/${name}` };
}

export function toJsonSchema(schema: ZodType, io: 'input' | 'output'): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    io,
    target: 'draft-2020-12',
    unrepresentable: 'any',
    override: (ctx) => {
      const def = (ctx.zodSchema as { _zod?: { def?: { type?: string } } })._zod?.def;
      if (def?.type === 'date') {
        ctx.jsonSchema.type = 'string';
        ctx.jsonSchema.format = 'date-time';
      }
      if (def?.type === 'bigint') {
        ctx.jsonSchema.type = 'integer';
      }
    },
  }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export class ZodPipe<T extends ZodType> implements PipeTransform<unknown, z.output<T>> {
  constructor(private readonly schema: T) {}
  transform(value: unknown): z.output<T> {
    const parsed = this.schema.safeParse(value ?? {});
    if (parsed.success) return parsed.data;
    const fields: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.') || '_';
      if (!fields[key]) fields[key] = issue.message;
    }
    throw new AppError('VALIDATION_ERROR', 400, 'Request is invalid', { fields });
  }
}

export const ApiZodBody = (name: string, schema: ZodType) => ApiBody({ schema: ref(name, schema, 'input') });

export const ApiZodResponse = (name: string, schema: ZodType, status = 200, description = 'OK') =>
  ApiResponse({ status, description, schema: ref(name, schema, 'output') });

/** Documents every key of an object schema as a query parameter. */
export function ApiZodQuery(schema: z.ZodObject) {
  const decorators = Object.entries(schema.shape).map(([name, field]) => {
    const fieldSchema = toJsonSchema(field as ZodType, 'input');
    return ApiQuery({ name, required: !(field as ZodType).safeParse(undefined).success, schema: fieldSchema as never });
  });
  return applyDecorators(...decorators);
}

export function addZodSchemas(document: OpenAPIObject): OpenAPIObject {
  document.components ??= {};
  document.components.schemas ??= {};
  for (const [name, { schema, io }] of [...registry.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    document.components.schemas[name] = toJsonSchema(schema, io) as never;
  }
  return document;
}

/** Keeps BadRequestException import used for Nest's own parse errors (mapped by the filter). */
export type { BadRequestException };
