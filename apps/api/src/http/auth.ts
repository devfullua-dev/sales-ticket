import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Request } from 'express';
import { AppError, loadConfig, verifyToken, type TokenClaims } from '@tickets/core';
import type { Role } from '@tickets/shared';

const PUBLIC = 'auth:public';
const ROLES = 'auth:roles';
const OPTIONAL = 'auth:optional';

export const Public = () => SetMetadata(PUBLIC, true);
/** Public endpoint that also reads the user when a token is sent. */
export const OptionalAuth = () => applyDecorators(SetMetadata(PUBLIC, true), SetMetadata(OPTIONAL, true));
export const Roles = (...roles: Role[]) => applyDecorators(SetMetadata(ROLES, roles), ApiBearerAuth());

export type AuthUser = { id: string; role: Role; email: string };
type AuthedRequest = Request & { user?: AuthUser };

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.user) throw new AppError('UNAUTHORIZED', 401, 'Sign in required');
  return req.user;
});

export const MaybeUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser | null => {
  return ctx.switchToHttp().getRequest<AuthedRequest>().user ?? null;
});

export function userFromToken(token: string | undefined | null): AuthUser | null {
  if (!token) return null;
  const claims: TokenClaims | null = verifyToken(loadConfig().JWT_SECRET, token);
  return claims ? { id: claims.sub, role: claims.role, email: claims.email } : null;
}

/** Global guard: every endpoint needs a valid token unless marked @Public; @Roles narrows further. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (ctx.getType() !== 'http') return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const user = userFromToken(token);
    if (user) req.user = user;
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    if (!user) throw new AppError('UNAUTHORIZED', 401, token ? 'Session expired, sign in again' : 'Sign in required');
    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES, targets);
    if (roles && !roles.includes(user.role)) throw new AppError('FORBIDDEN', 403, 'Your role cannot do this');
    return true;
  }
}
