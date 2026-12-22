import type { NextFunction, Request, Response } from 'express'
import { UnauthorizedError, ValidationError } from '@/common/errors'
import { terminalWebhookService } from '../terminal-webhook.instance'

export async function handleTerminalWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const result = await terminalWebhookService.receive(req.body as Buffer, req.get('x-terminal-signature'))
    if (result === 'INVALID_SIGNATURE') throw new UnauthorizedError()
    if (result === 'MALFORMED') throw new ValidationError('Malformed webhook payload', {})
    res.status(200).json({ success: true })
  } catch (err) {
    next(err)
  }
}
