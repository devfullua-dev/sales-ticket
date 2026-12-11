import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AppError, hashPassword, loadConfig, signToken, verifyPassword } from '@tickets/core';
import { LoginInput, RegisterInput, type Role } from '@tickets/shared';
import { z } from 'zod';
import { CurrentUser, Public, Roles, type AuthUser } from '../http/auth';
import { ApiErrors } from '../http/errors';
import { AuthOut, UserOut } from '../http/schemas';
import { ApiZodBody, ApiZodResponse, ZodPipe } from '../http/zod';
import { PrismaService } from '../infra/prisma.service';

@ApiTags('auth')
@ApiErrors()
@Controller('auth')
export class AuthController {
  constructor(private readonly prisma: PrismaService) {}

  private issue(user: { id: string; email: string; name: string; role: Role }): z.infer<typeof AuthOut> {
    return { token: signToken(loadConfig().JWT_SECRET, { sub: user.id, role: user.role, email: user.email }), user };
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  @ApiZodBody('LoginInput', LoginInput)
  @ApiZodResponse('AuthOut', AuthOut)
  async login(@Body(new ZodPipe(LoginInput)) body: z.infer<typeof LoginInput>) {
    const user = await this.prisma.user.findUnique({ where: { email: body.email } });
    if (!user || !verifyPassword(body.password, user.passwordHash)) {
      throw new AppError('INVALID_CREDENTIALS', 401, 'Wrong e-mail or password');
    }
    return this.issue(user);
  }

  @Public()
  @Post('register')
  @ApiZodBody('RegisterInput', RegisterInput)
  @ApiZodResponse('AuthOut', AuthOut, 201)
  async register(@Body(new ZodPipe(RegisterInput)) body: z.infer<typeof RegisterInput>) {
    const exists = await this.prisma.user.findUnique({ where: { email: body.email } });
    if (exists) throw new AppError('EMAIL_TAKEN', 409, 'This e-mail is already registered', { fields: { email: 'taken' } });
    const user = await this.prisma.user.create({
      data: { email: body.email, name: body.name, passwordHash: hashPassword(body.password), role: 'buyer' },
    });
    return this.issue(user);
  }

  @Get('me')
  @Roles('buyer', 'organizer', 'controller', 'finance')
  @ApiZodResponse('UserOut', UserOut)
  async me(@CurrentUser() me: AuthUser) {
    const user = await this.prisma.user.findUnique({ where: { id: me.id } });
    if (!user) throw new AppError('UNAUTHORIZED', 401, 'Account no longer exists');
    return { id: user.id, email: user.email, name: user.name, role: user.role };
  }
}
