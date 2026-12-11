import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger, applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError, Prisma } from '@tickets/core';
import { ERROR_CODES, type ErrorCode } from '@tickets/shared';
import { ApiZodResponse } from './zod';

export const ErrorEnvelope = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  requestId: z.string(),
});

/** Documents the shared error envelope on every endpoint of a controller. */
export const ApiErrors = () =>
  applyDecorators(
    ApiZodResponse('ErrorEnvelope', ErrorEnvelope, 400, 'Validation error'),
    ApiResponse({ status: 401, description: 'Unauthorized', schema: { $ref: '#/components/schemas/ErrorEnvelope' } }),
    ApiResponse({ status: 403, description: 'Forbidden', schema: { $ref: '#/components/schemas/ErrorEnvelope' } }),
    ApiResponse({ status: 404, description: 'Not found', schema: { $ref: '#/components/schemas/ErrorEnvelope' } }),
    ApiResponse({ status: 409, description: 'Conflict with current state', schema: { $ref: '#/components/schemas/ErrorEnvelope' } }),
    ApiResponse({ status: 422, description: 'Unprocessable', schema: { $ref: '#/components/schemas/ErrorEnvelope' } }),
  );

const HTTP_CODES: Record<number, ErrorCode> = {
  400: 'VALIDATION_ERROR',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  413: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
};

/**
 * Every error leaves the API in one envelope: { error: { code, message, details? }, requestId }.
 * Unknown errors are logged with the request id and reported as INTERNAL_ERROR — never a bare
 * "Internal server error".
 */
@Catch()
export class AllErrorsFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') return;
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { id?: string }>();
    const res = ctx.getResponse<Response>();
    const requestId = req.id ?? 'n/a';
    let status = 500;
    let code: ErrorCode = 'INTERNAL_ERROR';
    let message = `Unexpected error. Reference: ${requestId}`;
    let details: Record<string, unknown> | undefined;

    if (exception instanceof AppError) {
      status = exception.status;
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code = HTTP_CODES[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'CONFLICT');
      const body = exception.getResponse();
      message = typeof body === 'string' ? body : ((body as { message?: string | string[] }).message?.toString() ?? exception.message);
      if (status === 404 && /Cannot (GET|POST|PUT|PATCH|DELETE)/.test(message)) message = 'Route not found';
      if (exception.name === 'PayloadTooLargeError' || status === 400) code = 'VALIDATION_ERROR';
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2023') {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = 'Malformed identifier';
    } else if (isBodyParserError(exception)) {
      status = 400;
      code = 'VALIDATION_ERROR';
      message = 'Malformed JSON body';
    } else if (isUuidCastError(exception)) {
      status = 404;
      code = 'NOT_FOUND';
      message = 'Resource not found';
    } else {
      this.log.error(`[${requestId}] ${(exception as Error)?.stack ?? String(exception)}`);
    }
    res.status(status).json({ error: { code, message, ...(details ? { details } : {}) }, requestId });
  }
}

function isBodyParserError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { type?: string }).type === 'entity.parse.failed';
}

/** invalid uuid text in a raw query ($1::uuid) → treat as "not found" rather than a 500 */
function isUuidCastError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  return /invalid input syntax for type uuid|22P02/.test(msg);
}
